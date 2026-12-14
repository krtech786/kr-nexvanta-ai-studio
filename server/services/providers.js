import crypto from 'node:crypto';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { getSecret, setSecret, hasSecret, deleteSecret, secretRef } from './secrets.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, ApprovalRequired, assertPublicUrl, fetchLimited, redact } from '../security.js';
import { config } from '../config.js';

const KINDS = new Set(['offline', 'openai', 'ollama']);

const OFFLINE_PLAN_MARKER = 'NEXVANTA_PLAN_V1';

export function listProviders() {
  const rows = getDb().prepare('SELECT * FROM providers ORDER BY priority ASC, name ASC').all();
  return rows.map(hydrate);
}

export function getProvider(id) {
  const row = getDb().prepare('SELECT * FROM providers WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Provider not found');
  return hydrate(row);
}

function hydrate(row) {
  const health = parseJson(row.health_json, {});
  const usage = getUsage(row.id);
  return {
    id: row.id, name: row.name, kind: row.kind, base_url: row.base_url, model: row.model,
    priority: Number(row.priority), enabled: !!row.enabled, paid: !!row.paid,
    supports_tools: !!row.supports_tools, daily_requests: Number(row.daily_requests),
    daily_tokens: Number(row.daily_tokens), health,
    has_key: hasSecret(secretRef(row.id)), usage,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

export function createProvider(input = {}) {
  const kind = String(input.kind || 'openai');
  if (!KINDS.has(kind)) throw new HttpError(400, 'Unsupported provider kind');
  const name = String(input.name || kind).trim().slice(0, 80);
  const baseUrl = normalizeBaseUrl(input.base_url, kind);
  const model = String(input.model || (kind === 'offline' ? 'offline-demo' : '')).trim();
  if (kind !== 'offline' && !model) throw new HttpError(400, 'Model is required');
  const id = crypto.randomUUID();
  const createdAt = now();
  getDb().prepare(
    `INSERT INTO providers (id, name, kind, base_url, model, priority, enabled, paid, supports_tools, daily_requests, daily_tokens, health_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, name, kind, baseUrl, model,
    Number.isFinite(Number(input.priority)) ? Number(input.priority) : 100,
    input.enabled === false ? 0 : 1, input.paid ? 1 : 0, input.supports_tools === false ? 0 : 1,
    Math.max(0, Number(input.daily_requests) || 0), Math.max(0, Number(input.daily_tokens) || 0),
    '{}', createdAt, createdAt,
  );
  if (input.api_key) setSecret(secretRef(id), String(input.api_key));
  emitWorkspaceEvent('*', 'provider.created', { id });
  return getProvider(id);
}

export function updateProvider(id, patch = {}) {
  const existing = getProvider(id);
  const db = getDb();
  if (patch.api_key !== undefined) {
    if (patch.api_key === null || patch.api_key === '') deleteSecret(secretRef(id));
    else setSecret(secretRef(id), String(patch.api_key));
  }
  const kind = patch.kind && KINDS.has(patch.kind) ? patch.kind : existing.kind;
  const baseUrl = patch.base_url !== undefined ? normalizeBaseUrl(patch.base_url, kind) : existing.base_url;
  db.prepare(
    `UPDATE providers SET name=?, kind=?, base_url=?, model=?, priority=?, enabled=?, paid=?, supports_tools=?,
      daily_requests=?, daily_tokens=?, updated_at=? WHERE id=?`,
  ).run(
    patch.name ? String(patch.name).slice(0, 80) : existing.name,
    kind, baseUrl,
    patch.model !== undefined ? String(patch.model) : existing.model,
    patch.priority !== undefined ? Number(patch.priority) : existing.priority,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
    patch.paid !== undefined ? (patch.paid ? 1 : 0) : (existing.paid ? 1 : 0),
    patch.supports_tools !== undefined ? (patch.supports_tools ? 1 : 0) : (existing.supports_tools ? 1 : 0),
    patch.daily_requests !== undefined ? Math.max(0, Number(patch.daily_requests) || 0) : existing.daily_requests,
    patch.daily_tokens !== undefined ? Math.max(0, Number(patch.daily_tokens) || 0) : existing.daily_tokens,
    now(), id,
  );
  return getProvider(id);
}

export function deleteProvider(id) {
  getProvider(id);
  deleteSecret(secretRef(id));
  getDb().prepare('DELETE FROM providers WHERE id = ?').run(id);
  return { deleted: true };
}

function normalizeBaseUrl(raw, kind) {
  if (kind === 'offline') return '';
  const fallback = kind === 'ollama' ? 'http://127.0.0.1:11434' : '';
  const value = String(raw || fallback).trim().replace(/\/+$/, '');
  if (!value) throw new HttpError(400, 'Base URL is required');
  let url;
  try { url = new URL(value); } catch { throw new HttpError(400, 'Invalid base URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Base URL must be http(s)');
  return value;
}

export function getUsage(providerId, day = utcDay()) {
  const row = getDb().prepare('SELECT requests, tokens FROM provider_usage WHERE provider_id = ? AND day = ?').get(providerId, day);
  return { day, requests: Number(row?.requests || 0), tokens: Number(row?.tokens || 0) };
}

export function recordUsage(providerId, tokens = 0) {
  const day = utcDay();
  getDb().prepare(
    `INSERT INTO provider_usage (provider_id, day, requests, tokens) VALUES (?, ?, 1, ?)
     ON CONFLICT(provider_id, day) DO UPDATE SET requests = requests + 1, tokens = tokens + excluded.tokens`,
  ).run(providerId, day, Math.max(0, Math.round(tokens)));
}

function utcDay() { return new Date().toISOString().slice(0, 10); }

function recordHealth(provider, ok, extra = {}) {
  const health = {
    ...provider.health,
    status: ok ? 'ok' : 'error',
    checked_at: now(),
    latency_ms: extra.latency_ms ?? provider.health.latency_ms ?? null,
    error: ok ? null : String(extra.error || 'unknown error').slice(0, 500),
    failures: ok ? 0 : Math.min(10, (provider.health.failures || 0) + 1),
  };
  if (!ok) {
    const backoff = Math.min(30 * 60_000, 30_000 * 2 ** Math.min(health.failures, 6));
    health.cooldown_until = new Date(Date.now() + backoff).toISOString();
  } else {
    health.cooldown_until = null;
  }
  getDb().prepare('UPDATE providers SET health_json=?, updated_at=? WHERE id=?')
    .run(JSON.stringify(health), now(), provider.id);
}

function isCoolingDown(provider) {
  const until = provider.health?.cooldown_until;
  return typeof until === 'string' && Date.parse(until) > Date.now();
}

function withinQuota(provider) {
  const usage = getUsage(provider.id);
  if (provider.daily_requests > 0 && usage.requests >= provider.daily_requests) return false;
  if (provider.daily_tokens > 0 && usage.tokens >= provider.daily_tokens) return false;
  return true;
}

export function paidAllowed(workspace, approvalId) {
  if (!workspace?.settings?.allow_paid) return false;
  if (!approvalId) return false;
  const row = getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
  return !!row && row.workspace_id === workspace.id && row.status === 'approved' && row.action === 'paid_provider';
}

export function eligibleProviders(workspace, { requireTools = false, approvalId = null } = {}) {
  return listProviders().filter((p) => {
    if (!p.enabled) return false;
    if (requireTools && !p.supports_tools) return false;
    if (isCoolingDown(p)) return false;
    if (!withinQuota(p)) return false;
    if (p.paid && !paidAllowed(workspace, approvalId)) return false;
    return true;
  });
}

function providerConfig(provider) {
  return { ...provider, apiKey: provider.kind === 'offline' ? '' : (getSecret(secretRef(provider.id)) || ''), timeoutMs: 120_000 };
}

export async function chatRouted(workspace, payload, opts = {}) {
  const candidates = eligibleProviders(workspace, opts);
  const skippedPaid = listProviders().filter((p) => p.enabled && p.paid && !paidAllowed(workspace, opts.approvalId));
  if (candidates.length === 0) {
    if (skippedPaid.length > 0 && !workspace.settings?.allow_paid) {
      throw new ApprovalRequired('paid_provider', {
        reason: 'Only paid providers are configured. Enable paid usage for this workspace and approve the run.',
        providers: skippedPaid.map((p) => p.name),
      });
    }
    if (skippedPaid.length > 0) {
      throw new ApprovalRequired('paid_provider', {
        providers: skippedPaid.map((p) => p.name),
        reason: 'A paid provider is available but this run has no approved paid-usage record.',
      });
    }
    throw new HttpError(503, 'No eligible AI provider is available', { reason: 'all providers disabled, cooling down, or over quota' });
  }
  const errors = [];
  let paidError = null;
  for (const candidate of candidates) {
    try {
      const started = Date.now();
      const result = await chatWithProvider(providerConfig(candidate), payload);
      recordUsage(candidate.id, result.usage?.total_tokens || 0);
      recordHealth(candidate, true, { latency_ms: Date.now() - started });
      if (workspace?.id) {
        appendJournal(workspace.id, 'provider.response', 'provider', {
          provider: candidate.name, model: candidate.model, tokens: result.usage?.total_tokens || 0,
          latency_ms: Date.now() - started,
        });
      }
      return { ...result, provider: { id: candidate.id, name: candidate.name, model: candidate.model, kind: candidate.kind } };
    } catch (err) {
      if (err instanceof ApprovalRequired) { paidError = err; continue; }
      recordHealth(candidate, false, { error: redact(err.message) });
      errors.push({ provider: candidate.name, error: redact(err.message) });
    }
  }
  if (paidError) throw paidError;
  throw new HttpError(503, 'All eligible AI providers failed', { errors });
}

export async function chatWithProvider(provider, payload) {
  switch (provider.kind) {
    case 'offline': return offlineChat(payload);
    case 'openai': return openAiChat(provider, payload);
    case 'ollama': return ollamaChat(provider, payload);
    default: throw new HttpError(400, `Unsupported provider kind: ${provider.kind}`);
  }
}

function openAiUrl(base, suffix) {
  const b = base.replace(/\/+$/, '');
  if (b.endsWith(suffix)) return b;
  if (/\/v\d+$/.test(b)) return `${b}${suffix}`;
  return `${b}/v1${suffix}`;
}

async function openAiChat(provider, { messages, tools, temperature = 0.2, maxTokens = 2048, responseFormat }) {
  if (!provider.apiKey) throw new HttpError(401, 'Provider API key is not configured');
  const body = {
    model: provider.model,
    messages: messages.map(toOpenAiMessage),
    temperature,
    max_tokens: maxTokens,
  };
  if (tools?.length) { body.tools = tools; body.tool_choice = 'auto'; }
  if (responseFormat === 'json') body.response_format = { type: 'json_object' };
  const res = await fetch(openAiUrl(provider.base_url, '/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(provider.timeoutMs || 120_000),
  });
  if (!res.ok) throw new HttpError(502, `Provider HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const choice = data.choices?.[0];
  if (!choice) throw new HttpError(502, 'Provider returned no choices');
  const msg = choice.message || {};
  return {
    content: msg.content || '',
    toolCalls: (msg.tool_calls || []).map((tc) => ({
      id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments || '{}',
    })),
    usage: data.usage || {},
    finishReason: choice.finish_reason || 'stop',
  };
}

function toOpenAiMessage(m) {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content ?? '') };
  if (m.role === 'assistant' && m.tool_calls) {
    return { role: 'assistant', content: m.content || null, tool_calls: m.tool_calls };
  }
  if (m.parts) return { role: m.role, content: m.parts };
  return { role: m.role, content: String(m.content ?? '') };
}

async function ollamaChat(provider, { messages, tools, temperature = 0.2 }) {
  const base = provider.base_url.replace(/\/+$/, '');
  const body = {
    model: provider.model,
    messages: messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', content: String(m.content ?? '') };
      return { role: m.role, content: String(m.content ?? '') };
    }),
    stream: false,
    options: { temperature },
  };
  if (tools?.length) body.tools = tools;
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(provider.timeoutMs || 120_000),
  });
  if (!res.ok) throw new HttpError(502, `Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const msg = data.message || {};
  return {
    content: msg.content || '',
    toolCalls: (msg.tool_calls || []).map((tc, i) => ({
      id: tc.id || `ollama-${i}`, name: tc.function?.name,
      arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {}),
    })),
    usage: { prompt_tokens: data.prompt_eval_count || 0, completion_tokens: data.eval_count || 0, total_tokens: (data.prompt_eval_count || 0) + (data.eval_count || 0) },
    finishReason: data.done ? 'stop' : 'length',
  };
}

/* ------------------------------- offline demo ------------------------------ */

function estimateTokens(text) { return Math.ceil(String(text || '').length / 4); }

function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].role === 'user') return String(messages[i].content || '');
  return '';
}

function offlineChat({ messages }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');
  const user = lastUser(messages);
  const promptTokens = estimateTokens(system + user);

  if (system.includes(OFFLINE_PLAN_MARKER)) {
    const plan = offlinePlan(user);
    const content = JSON.stringify(plan, null, 2);
    return Promise.resolve({
      content, toolCalls: [], usage: { prompt_tokens: promptTokens, completion_tokens: estimateTokens(content), total_tokens: promptTokens + estimateTokens(content) }, finishReason: 'stop',
    });
  }

  const toolMessages = messages.filter((m) => m.role === 'tool');
  const lastTool = toolMessages[toolMessages.length - 1];
  const lower = user.toLowerCase();

  if (!lastTool) {
    // Notes/write intent must win over "inspect" mentions in prior-task summaries.
    if (lower.includes('notes') || lower.includes('notes.md') || lower.includes('readme')) {
      const goal = extractGoal(messages);
      const content = `# Project notes\n\n## Goal\n${goal}\n\n## Status\nCreated by the deterministic offline demo provider. Configure a real provider to let the agent reason about the code.\n`;
      return Promise.resolve(toolResponse('write_file', { path: 'NOTES.md', content }, promptTokens));
    }
    if (lower.includes('inspect') || lower.includes('list the workspace') || lower.includes('summar')) {
      return Promise.resolve(toolResponse('list_files', { path: '.', depth: 2 }, promptTokens));
    }
    return Promise.resolve(toolResponse('list_files', { path: '.', depth: 2 }, promptTokens));
  }

  let summary = 'Task completed.';
  try {
    const parsed = JSON.parse(String(lastTool.content));
    if (parsed.entries) summary = `Workspace inspected: ${parsed.entries.length} entries found.`;
    else if (parsed.bytes || parsed.size) summary = `File written (${parsed.path || 'file'}, ${parsed.bytes || parsed.size} bytes).`;
    else if (parsed.stdout !== undefined) summary = `Command exited with code ${parsed.code}.`;
  } catch { /* keep default */ }
  return Promise.resolve({
    content: summary, toolCalls: [], usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20 }, finishReason: 'stop',
  });
}

function toolResponse(name, args, promptTokens) {
  const argsJson = JSON.stringify(args);
  const call = { id: `offline-${crypto.randomUUID().slice(0, 8)}`, name, arguments: argsJson };
  return {
    content: '', toolCalls: [call],
    usage: { prompt_tokens: promptTokens, completion_tokens: estimateTokens(argsJson), total_tokens: promptTokens + estimateTokens(argsJson) },
    finishReason: 'tool_calls',
  };
}

function extractGoal(messages) {
  for (const m of messages) {
    if (m.role === 'user') {
      const match = String(m.content || '').match(/Goal:\s*([\s\S]+)/i);
      if (match) return match[1].trim().split('\n')[0].slice(0, 300);
    }
  }
  return lastUser(messages).slice(0, 300) || 'Build the requested project.';
}

function offlinePlan(goal) {
  const cleanGoal = String(goal || '').replace(/^[\s\S]*?Goal:\s*/i, '').trim().slice(0, 400) || 'Work on the project';
  return {
    title: cleanGoal.slice(0, 80),
    tasks: [
      {
        id: 'inspect',
        title: '[Research] Inspect workspace',
        prompt: `Inspect the workspace files for this goal and summarize the structure.\nGoal: ${cleanGoal}`,
        deps: [],
      },
      {
        id: 'notes',
        title: '[Development] Write project notes',
        prompt: `Create or update NOTES.md with the goal and current status.\nGoal: ${cleanGoal}`,
        deps: ['inspect'],
      },
      {
        id: 'verify',
        title: '[QA] Verify workspace state',
        prompt: `List the workspace and confirm the expected files exist. Report exactly what was observed.\nGoal: ${cleanGoal}`,
        deps: ['notes'],
      },
    ],
  };
}

export const providerPlanMarker = OFFLINE_PLAN_MARKER;

/* -------------------------------- discovery ------------------------------- */

export async function discoverProvider(id) {
  const provider = getProvider(id);
  const started = Date.now();
  try {
    let models = [];
    if (provider.kind === 'offline') models = ['offline-demo'];
    else if (provider.kind === 'ollama') {
      const url = new URL('/api/tags', provider.base_url);
      await assertPublicUrl(url.href, { allowLocal: config.allowLocalProviders });
      const res = await fetchLimited(url.href, { allowLocal: config.allowLocalProviders, maxBytes: 256 * 1024 });
      const data = JSON.parse(res.buffer.toString('utf8'));
      models = (data.models || []).map((m) => m.name).filter(Boolean);
    } else {
      const key = getSecret(secretRef(id));
      if (!key) throw new HttpError(401, 'API key not configured');
      const url = openAiUrl(provider.base_url, '/models');
      await assertPublicUrl(url, { allowLocal: config.allowLocalProviders });
      const res = await fetchLimited(url, {
        allowLocal: config.allowLocalProviders, maxBytes: 512 * 1024,
        headers: { authorization: `Bearer ${key}` },
      });
      const data = JSON.parse(res.buffer.toString('utf8'));
      models = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
    }
    const db = getDb();
    db.prepare('DELETE FROM provider_models WHERE provider_id = ?').run(id);
    const insert = db.prepare('INSERT OR IGNORE INTO provider_models (provider_id, model_id, discovered_at) VALUES (?, ?, ?)');
    for (const model of models.slice(0, 500)) insert.run(id, String(model), now());
    recordHealth(provider, true, { latency_ms: Date.now() - started });
    return { provider: getProvider(id), models: models.slice(0, 500), latency_ms: Date.now() - started };
  } catch (err) {
    recordHealth(provider, false, { error: redact(err.message) });
    throw err instanceof HttpError ? err : new HttpError(502, `Discovery failed: ${redact(err.message)}`);
  }
}

export async function testProvider(id) {
  const provider = getProvider(id);
  const started = Date.now();
  const result = await chatWithProvider(providerConfig(provider), {
    messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
    maxTokens: 8,
  });
  recordHealth(provider, true, { latency_ms: Date.now() - started });
  return { ok: true, reply: redact(result.content).slice(0, 200), latency_ms: Date.now() - started };
}

export function ensureOfflineProvider() {
  const exists = getDb().prepare("SELECT 1 FROM providers WHERE kind = 'offline'").get();
  if (exists) return;
  createProvider({
    name: 'Offline demo (zero budget)', kind: 'offline', model: 'offline-demo', priority: 1000,
    supports_tools: true,
  });
}
