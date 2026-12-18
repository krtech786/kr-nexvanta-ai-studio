import crypto from 'node:crypto';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { getSecret, setSecret, hasSecret, deleteSecret, secretRef } from './secrets.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, ApprovalRequired, assertPublicUrl, fetchLimited, redact } from '../security.js';
import { config } from '../config.js';
import {
  BLOCKED_READ_ONLY_POLICY, extractExplicitPath, hasWriteIntent, hasVerifyIntent, resolveExecutionMode,
} from './intent.js';
import { freeModelsForBaseUrl, isApprovedFreeOpenRouterModel, catalogEntryForModel } from './model-catalog.js';
export { OPENROUTER_FREE_MODELS, OPENCODE_SCREENSHOT_MODELS, GROQ_FREE_MODELS, CATALOG_CHECKED_AT } from './model-catalog.js';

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
  const provider = {
    id: row.id, name: row.name, kind: row.kind, base_url: row.base_url, model: row.model,
    priority: Number(row.priority), enabled: !!row.enabled, paid: !!row.paid,
    supports_tools: !!row.supports_tools, daily_requests: Number(row.daily_requests),
    daily_tokens: Number(row.daily_tokens), health,
    has_key: hasSecret(secretRef(row.id)), usage,
    created_at: row.created_at, updated_at: row.updated_at,
  };
  // Verified catalog metadata for the model selector (no secrets; no network).
  provider.capabilities = providerCapabilities(provider);
  provider.catalog_models = freeModelsForBaseUrl(row.base_url).map((m) => ({
    id: m.modelId, name: m.name, context_limit: m.contextLimit,
    output_limit: m.outputLimit ?? null, tools: m.tools, free: m.free,
  }));
  return provider;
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
  const retryAfterMs = Number(extra.retry_after_ms);
  if (!ok) {
    // Respect an upstream Retry-After (e.g. HTTP 429) when present, capped at the existing
    // 30-minute maximum; otherwise use the existing exponential backoff.
    const backoff = Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(30 * 60_000, retryAfterMs)
      : Math.min(30 * 60_000, 30_000 * 2 ** Math.min(health.failures, 6));
    health.cooldown_until = new Date(Date.now() + backoff).toISOString();
    health.retry_after_ms = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.round(retryAfterMs) : null;
  } else {
    health.cooldown_until = null;
    health.retry_after_ms = null;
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

export function quotaInfo(provider) {
  const usage = getUsage(provider.id);
  const dailyRequests = Number(provider.daily_requests) || 0;
  const dailyTokens = Number(provider.daily_tokens) || 0;
  return {
    day: usage.day,
    requests: usage.requests,
    tokens: usage.tokens,
    daily_requests: dailyRequests,
    daily_tokens: dailyTokens,
    remaining_requests: dailyRequests > 0 ? Math.max(0, dailyRequests - usage.requests) : null,
    remaining_tokens: dailyTokens > 0 ? Math.max(0, dailyTokens - usage.tokens) : null,
    source: 'local-configured',
  };
}

// 0 = healthy headroom, 1 = low headroom (proactively deprioritize before exhaustion).
function quotaHeadroomBucket(provider) {
  const q = quotaInfo(provider);
  if (q.remaining_requests !== null && (q.remaining_requests <= 2 || q.remaining_requests / Math.max(1, q.daily_requests) <= 0.15)) return 1;
  if (q.remaining_tokens !== null && q.remaining_tokens < 8192) return 1;
  return 0;
}

function sortByQuotaHeadroom(providers) {
  const prio = (p) => { const n = Number(p.priority); return Number.isFinite(n) ? n : 100; };
  return [...providers].sort((a, b) => {
    const bucketDiff = quotaHeadroomBucket(a) - quotaHeadroomBucket(b);
    if (bucketDiff !== 0) return bucketDiff;
    return prio(a) - prio(b);
  });
}

export function paidAllowed(workspace, approvalId) {
  if (!workspace?.settings?.allow_paid) return false;
  if (!approvalId) return false;
  const row = getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
  return !!row && row.workspace_id === workspace.id && row.status === 'approved' && row.action === 'paid_provider';
}

/**
 * Capability-aware task requirements derived from the actual request payload.
 * Hard requirements only block a candidate when the capability is *known* (catalog);
 * unknown capabilities are never assumed to be supported or unsupported.
 */
export function deriveTaskRequirements(payload = {}) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  let chars = 0;
  let needsVision = false;
  for (const message of messages) {
    if (typeof message?.content === 'string') {
      chars += message.content.length;
      if (/!\[[^\]]*\]\(data:image\//.test(message.content)) needsVision = true;
    } else if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        if (part?.type === 'image_url' || part?.type === 'input_image') needsVision = true;
        else if (typeof part?.text === 'string') chars += part.text.length;
        else if (typeof part?.content === 'string') chars += part.content.length;
      }
    }
    if (Array.isArray(message?.parts)) {
      for (const part of message.parts) {
        if (/^image\//.test(String(part?.mime || part?.type || ''))) needsVision = true;
        if (typeof part?.text === 'string') chars += part.text.length;
      }
    }
  }
  const estimatedTokens = Math.ceil(chars / 4) + Math.max(0, Number(payload?.maxTokens) || 0);
  const goal = String(payload?.taskIntent?.goal || '');
  const kind = String(payload?.taskIntent?.kind || '');
  let taskType = 'general';
  if (payload?.intent === 'plan') taskType = 'planning';
  else if (kind === 'write') taskType = 'code_generation';
  else if (kind === 'verify') taskType = 'qa_verification';
  else if (kind === 'inspect') taskType = 'research';
  if (/\b(repo|repository|codebase|architecture)\b/i.test(goal)) taskType = 'repository_analysis';
  if (/\b(debug|bug|error|fix|failing|traceback)\b/i.test(goal)) taskType = 'debugging';
  if (estimatedTokens > 32_000) taskType = 'long_context';
  return {
    taskType,
    needsTools: Array.isArray(payload?.tools) && payload.tools.length > 0,
    needsVision,
    estimatedTokens,
  };
}

export function providerCapabilities(provider) {
  const entry = provider && provider.kind === 'openai' ? catalogEntryForModel(provider.base_url, provider.model) : null;
  return {
    tools: entry ? entry.tools === true : null,
    contextLimit: entry?.contextLimit ?? null,
    outputLimit: entry?.outputLimit ?? null,
    modalities: entry?.modalities ?? null,
    free: provider?.kind === 'offline' ? true : entry ? entry.free === true : null,
    local: provider?.kind === 'ollama' || provider?.kind === 'offline',
    paid: Boolean(provider?.paid),
  };
}

function capabilityReasons(provider, requirements) {
  if (!requirements) return [];
  const caps = providerCapabilities(provider);
  const reasons = [];
  if (requirements.needsTools && caps.tools === false) reasons.push('model_tools_unsupported');
  if (requirements.needsVision && Array.isArray(caps.modalities) && !caps.modalities.some((m) => String(m).startsWith('image'))) {
    reasons.push('vision_not_supported');
  }
  if (caps.contextLimit && requirements.estimatedTokens > caps.contextLimit * 0.95) reasons.push('context_limit_exceeded');
  return reasons;
}

export function capabilityScore(provider, requirements) {
  if (!requirements) return 0;
  const caps = providerCapabilities(provider);
  let score = 0;
  if (requirements.needsTools && caps.tools) score += 3;
  if (requirements.needsVision && Array.isArray(caps.modalities) && caps.modalities.some((m) => String(m).startsWith('image'))) score += 3;
  if (requirements.taskType === 'long_context' && caps.contextLimit) score += Math.min(3, Math.max(0, Math.log10(caps.contextLimit) - 5));
  if (['code_generation', 'planning', 'debugging'].includes(requirements.taskType) && caps.tools) score += 1;
  return score;
}

function sortByCapabilityThenHeadroom(providers, requirements) {
  const byHeadroom = sortByQuotaHeadroom(providers);
  if (!requirements) return byHeadroom;
  return byHeadroom
    .map((provider, index) => ({ provider, index, score: capabilityScore(provider, requirements) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .map((entry) => entry.provider);
}

function providerSkipReasons(provider, workspace, { requireTools = false, approvalId = null, requirements = null } = {}) {
  const reasons = [];
  if (!provider.enabled) reasons.push('disabled');
  // supports_tools is metadata only. Do not block routing on it: many OpenAI-compatible
  // providers/models (including OpenRouter free models) can handle tool calls even if the
  // flag was not set, and blocking here caused silent offline fallback. Runtime errors are
  // reported honestly by chatRouted.
  if (isCoolingDown(provider)) reasons.push('cooldown');
  if (!withinQuota(provider)) reasons.push('quota_exhausted');
  if (provider.paid && !paidAllowed(workspace, approvalId)) reasons.push('paid_approval_required');
  if (provider.kind === 'openai' && !hasSecret(secretRef(provider.id))) reasons.push('missing_api_key');
  // Keep the flag visible to callers/diagnostics.
  if (requireTools && !provider.supports_tools) reasons._toolsNotSupportedWarning = true;
  // Capability gating for *known* catalog models: a model documented as not supporting
  // tool calls must never enter a coding-agent tool loop. Unknown models are not blocked
  // here (the supports_tools flag alone stays non-blocking); runtime errors are honest.
  if (requireTools && provider.kind === 'openai') {
    const entry = catalogEntryForModel(provider.base_url, provider.model);
    if (entry && entry.tools === false) reasons.push('model_tools_unsupported');
  }
  for (const reason of capabilityReasons(provider, requirements)) {
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  return reasons;
}

function publicProvider(provider) {
  return {
    id: provider.id, name: provider.name, model: provider.model, kind: provider.kind,
  };
}

export function eligibleProviders(workspace, opts = {}) {
  return listProviders().filter((p) => providerSkipReasons(p, workspace, opts).length === 0);
}

export function ineligibleProviders(workspace, opts = {}) {
  return listProviders()
    .map((provider) => ({
      provider_id: provider.id,
      provider_name: provider.name,
      provider: provider.name,
      model: provider.model,
      provider_kind: provider.kind,
      reasons: providerSkipReasons(provider, workspace, opts),
      quota: quotaInfo(provider),
    }))
    .filter((entry) => entry.reasons.length > 0);
}

/**
 * Inference candidate order: eligible real providers first (in configured priority order),
 * then offline demo providers as a last resort. Offline must never be selected ahead of an
 * eligible real provider merely because its stored priority number is lower.
 */
export function orderedChatCandidates(workspace, opts = {}) {
  const eligible = eligibleProviders(workspace, opts);
  return [
    ...sortByQuotaHeadroom(eligible.filter((p) => p.kind !== 'offline')),
    ...eligible.filter((p) => p.kind === 'offline'),
  ];
}

export function nextChatProvider(workspace, opts = {}) {
  const candidate = orderedChatCandidates(workspace, opts)[0] || null;
  return {
    provider: candidate ? publicProvider(candidate) : null,
    skipped_providers: ineligibleProviders(workspace, opts).filter((p) => p.provider_kind !== 'offline'),
  };
}

function providerConfig(provider) {
  return { ...provider, apiKey: provider.kind === 'offline' ? '' : (getSecret(secretRef(provider.id)) || ''), timeoutMs: 120_000 };
}

// Expand an eligible free OpenAI-compatible provider into per-model candidates using the
// verified free catalog (OpenRouter only). Configured model stays first; strict/manual
// routing never expands. Paid providers never expand. No extra network/catalog calls:
// the catalog is a checked-in snapshot (see model-catalog.js), and later candidates are
// only contacted after an earlier candidate actually fails.
function expandProviderModels(provider) {
  if (provider.kind !== 'openai' || provider.paid) return [provider];
  const pool = freeModelsForBaseUrl(provider.base_url);
  if (!pool.length) return [provider];
  const rest = pool
    .filter((m) => m.modelId !== provider.model)
    .map((m) => ({ ...provider, model: m.modelId, catalogModelId: m.modelId }));
  return [provider, ...rest];
}

function buildAutoCandidates(workspace, opts) {
  const all = listProviders();
  const realConfigured = all.filter((p) => p.kind !== 'offline');
  const enabledReal = realConfigured.filter((p) => p.enabled);
  const requirements = opts.requirements || null;
  const eligibleProvidersOnly = sortByCapabilityThenHeadroom(realConfigured.filter((p) => providerSkipReasons(p, workspace, opts).length === 0), requirements);
  const eligibleReal = eligibleProvidersOnly.flatMap(expandProviderModels);
  const eligibleOffline = all.filter((p) => p.kind === 'offline' && providerSkipReasons(p, workspace, opts).length === 0);
  const skippedProviders = ineligibleProviders(workspace, opts).filter((p) => p.provider_kind !== 'offline');
  if (eligibleReal.length > 0) {
    return { candidates: [...eligibleReal, ...eligibleOffline], skippedProviders, eligibleReal, eligibleOffline };
  }
  if (enabledReal.length > 0) {
    const skippedPaid = listProviders().filter((p) => p.enabled && p.paid && !paidAllowed(workspace, opts.approvalId));
    if (skippedPaid.length > 0 && !workspace.settings?.allow_paid) {
      throw new ApprovalRequired('paid_provider', {
        reason: 'Only paid providers are configured. Enable paid usage for this workspace and approve the run.',
        providers: skippedPaid.map((p) => p.name),
        skipped_providers: skippedProviders,
      });
    }
    if (skippedPaid.length > 0) {
      throw new ApprovalRequired('paid_provider', {
        providers: skippedPaid.map((p) => p.name),
        reason: 'A paid provider is available but this run has no approved paid-usage record.',
        skipped_providers: skippedProviders,
      });
    }
    const reasons = ineligibleProviders(workspace, opts).filter((p) => p.provider_kind !== 'offline' && p.reasons.length > 0);
    const transientOnly = reasons.length > 0 && reasons.every((p) => p.reasons.every((r) => r === 'cooldown' || r === 'quota_exhausted'));
    if (transientOnly && eligibleOffline.length > 0) {
      return { candidates: eligibleOffline, skippedProviders, eligibleReal, eligibleOffline };
    }
    throw new HttpError(503, 'No eligible real AI provider is available. Offline fallback was not used because enabled real providers are configured but ineligible.', {
      reason: 'real_providers_ineligible',
      skipped_providers: reasons,
      hint: 'Fix provider settings (API key, cooldown/quota, paid approval). If you want Offline Demo, disable real providers or select Offline Demo explicitly.',
    });
  }
  return { candidates: eligibleOffline, skippedProviders, eligibleReal, eligibleOffline };
}

export async function chatRouted(workspace, payload, opts = {}) {
  // Capability-aware routing: hard requirements come from the actual payload.
  const requirements = opts.requirements || deriveTaskRequirements(payload);
  const routeOpts = { ...opts, requirements };
  const explicitProviderId = routeOpts.providerId ? String(routeOpts.providerId) : null;
  // Back-compat: providerId alone is a strict user lock. Agent passes strictProvider:false
  // only for an auto-selected (planning-persisted) preference, never for a user lock.
  const strictProvider = Boolean(explicitProviderId && opts.strictProvider !== false);
  let candidates;
  let skippedProviders;
  if (strictProvider) {
    // Explicit provider selection: never silently fall back to offline/another provider.
    const selected = getProvider(explicitProviderId);
    const reasons = providerSkipReasons(selected, workspace, routeOpts);
    if (reasons.length > 0) {
      throw new HttpError(409, `Selected provider "${selected.name}" is not eligible: ${reasons.join(', ')}`, {
        provider_id: selected.id,
        provider_name: selected.name,
        provider_kind: selected.kind,
        reasons,
        quota: quotaInfo(selected),
        skipped_providers: ineligibleProviders(workspace, routeOpts).filter((p) => p.provider_id !== selected.id),
      });
    }
    candidates = [selected];
    skippedProviders = ineligibleProviders(workspace, routeOpts).filter((p) => p.provider_id !== selected.id && p.provider_kind !== 'offline');
  } else if (explicitProviderId) {
    // Preferred (auto-selected) provider: try it first when eligible, otherwise fall through
    // to other eligible free providers (proactive quota-aware switching). Never lock to it.
    let preferred = null;
    try { preferred = getProvider(explicitProviderId); } catch { preferred = null; }
    const built = buildAutoCandidates(workspace, routeOpts);
    skippedProviders = built.skippedProviders;
    if (preferred && providerSkipReasons(preferred, workspace, routeOpts).length === 0 && preferred.kind !== 'offline') {
      const restReal = built.eligibleReal.filter((p) => !(p.id === preferred.id && p.model === preferred.model));
      candidates = [preferred, ...restReal, ...built.eligibleOffline];
    } else {
      candidates = built.candidates;
    }
  } else {
    const built = buildAutoCandidates(workspace, routeOpts);
    candidates = built.candidates;
    skippedProviders = built.skippedProviders;
  }
  const skippedPaid = listProviders().filter((p) => p.enabled && p.paid && !paidAllowed(workspace, opts.approvalId));
  if (candidates.length === 0) {
    if (skippedPaid.length > 0 && !workspace.settings?.allow_paid) {
      throw new ApprovalRequired('paid_provider', {
        reason: 'Only paid providers are configured. Enable paid usage for this workspace and approve the run.',
        providers: skippedPaid.map((p) => p.name),
        skipped_providers: skippedProviders,
      });
    }
    if (skippedPaid.length > 0) {
      throw new ApprovalRequired('paid_provider', {
        providers: skippedPaid.map((p) => p.name),
        reason: 'A paid provider is available but this run has no approved paid-usage record.',
        skipped_providers: skippedProviders,
      });
    }
    throw new HttpError(503, 'No eligible AI provider is available', {
      reason: 'all providers disabled, cooling down, or over quota',
      skipped_providers: skippedProviders,
    });
  }
  const errors = [];
  const providerFailures = [];
  let paidError = null;
  let contextError = null;
  for (const candidate of candidates) {
    try {
      const started = Date.now();
      const result = await chatWithProvider(providerConfig(candidate), payload);
      recordUsage(candidate.id, result.usage?.total_tokens || 0);
      recordHealth(candidate, true, { latency_ms: Date.now() - started });
      if (workspace?.id) {
        appendJournal(workspace.id, 'provider.response', 'provider', {
          provider: candidate.name, provider_id: candidate.id, provider_kind: candidate.kind,
          model: candidate.model, tokens: result.usage?.total_tokens || 0,
          latency_ms: Date.now() - started,
          http_status: result.httpStatus || 200,
          request_success: true,
          fallback: candidate.kind === 'offline' && (providerFailures.length > 0 || skippedProviders.length > 0),
          explicit_provider: strictProvider,
          preferred_provider: Boolean(explicitProviderId && !strictProvider),
          selection_reason: strictProvider ? 'explicit_user_lock'
            : explicitProviderId ? 'preferred_auto_selected'
              : 'automatic_routing',
          model_free_classification: candidate.paid ? 'paid_approved'
            : candidate.kind === 'offline' ? 'offline_local'
              : isApprovedFreeOpenRouterModel(candidate.model) ? 'free_verified'
                : 'unclassified',
          failed_providers: providerFailures.map((f) => f.provider_name),
          skipped_providers: skippedProviders.map((p) => p.provider_name),
        });
      }
      return {
        ...result,
        httpStatus: result.httpStatus || 200,
        provider: publicProvider(candidate),
        provider_failures: providerFailures,
        fallback_errors: providerFailures,
        skipped_providers: skippedProviders,
      };
    } catch (err) {
      if (err instanceof ApprovalRequired) { paidError = err; continue; }
      const failure = describeProviderFailure(candidate, err);
      recordHealth(candidate, false, {
        error: failure.message,
        retry_after_ms: failure.retry_after_ms ?? failure.details?.retry_after_ms ?? err.details?.retry_after_ms,
      });
      if (workspace?.id) {
        try {
          appendJournal(workspace.id, 'provider.request_failed', 'provider', {
            provider: candidate.name, provider_id: candidate.id, provider_kind: candidate.kind,
            model: candidate.model, http_status: failure.details?.upstream_status ?? failure.status ?? null,
            request_success: false, error_kind: failure.kind || 'unknown',
            retry_after_ms: failure.retry_after_ms ?? null,
            selection_reason: strictProvider ? 'explicit_user_lock'
              : explicitProviderId ? 'preferred_auto_selected'
                : 'automatic_routing',
            model_free_classification: candidate.paid ? 'paid_approved'
              : candidate.kind === 'offline' ? 'offline_local'
                : isApprovedFreeOpenRouterModel(candidate.model) ? 'free_verified'
                  : 'unclassified',
            error: String(failure.message || '').slice(0, 300),
          });
        } catch { /* diagnostics best-effort */ }
      }
      errors.push({ provider: candidate.name, error: failure.message });
      providerFailures.push({
        provider_id: candidate.id,
        provider_name: candidate.name,
        provider: candidate.name,
        model: candidate.model,
        provider_kind: candidate.kind,
        status: failure.status,
        error_kind: failure.kind,
        retry_after_ms: failure.retry_after_ms ?? null,
        message: failure.message,
        error: failure.message,
      });
      if (strictProvider) {
        // User explicitly locked this provider: surface the real error, no silent fallback.
        throw new HttpError(failure.status || 502, failure.message, {
          ...(failure.details || {}),
          provider_id: candidate.id,
          provider_name: candidate.name,
          model: candidate.model,
          explicit_provider: true,
          provider_failures: providerFailures,
          skipped_providers: skippedProviders,
        });
      }
      if ((err.status === 413 || failure.status === 413) && !contextError) contextError = err;
    }
  }
  if (paidError) throw paidError;
  if (contextError) throw contextError;
  throw new HttpError(503, 'All eligible AI providers failed', {
    errors, provider_failures: providerFailures, skipped_providers: skippedProviders,
  });
}

export async function chatWithProvider(provider, payload) {
  switch (provider.kind) {
    case 'offline': return offlineChat(payload);
    case 'openai': return openAiChat(provider, payload);
    case 'ollama': return ollamaChat(provider, payload);
    default: throw new HttpError(400, `Unsupported provider kind: ${provider.kind}`);
  }
}

const CONTEXT_LIMIT_TEXT = /\b(context|token|length|maximum|max_|too\s+long|too\s+large|exceeded|prompt is too long)\b/i;

function retryAfterMsFromHeaders(headers) {
  try {
    const raw = headers?.get?.('retry-after');
    if (!raw) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
    const when = Date.parse(raw);
    return Number.isFinite(when) ? Math.max(0, when - Date.now()) : null;
  } catch {
    return null;
  }
}

function providerHttpError(provider, status, text, headers) {
  const clean = redact(String(text || '')).slice(0, 300);
  const retryAfterMs = retryAfterMsFromHeaders(headers);
  const looksLikeContextLimit = [400, 413, 422].includes(status) && CONTEXT_LIMIT_TEXT.test(clean);
  if (looksLikeContextLimit) {
    return new HttpError(
      413,
      `Provider ${provider.name} (${provider.model || 'unknown model'}) rejected the prompt as exceeding its context/token limit: ${clean}. Shorten or split the prompt into smaller runs, or attach the long text as a document/input and refer to it in a shorter prompt.`,
      { provider: provider.name, model: provider.model, status, retry_after_ms: retryAfterMs },
    );
  }
  return new HttpError(status, `Provider ${provider.name} (${provider.model}) HTTP ${status}: ${clean}`, {
    provider: provider.name, model: provider.model, upstream_status: status, retry_after_ms: retryAfterMs,
  });
}

function describeProviderFailure(provider, err) {
  const base = { provider: provider.name, model: provider.model, provider_diagnostic: true };
  if (err instanceof HttpError) {
    const status = Number(err.status) || 502;
    const message = redact(String(err.message || 'Provider request failed')).slice(0, 500);
    let kind = err.details?.kind;
    if (!kind) {
      if (/non-JSON response|no choices/i.test(message)) kind = 'malformed_response';
      else if (status === 413) kind = 'context_limit';
      else if (status === 401) kind = 'authentication';
      else if (status === 402) kind = 'credits';
      else if (status === 403) kind = 'forbidden_or_budget';
      else if (status === 404) kind = 'model_or_endpoint';
      else if (status === 429) kind = 'rate_limit';
      else if (status >= 500) kind = 'upstream_error';
      else kind = 'provider_http_error';
    }
    return {
      status,
      kind,
      message,
      retry_after_ms: err.details?.retry_after_ms ?? null,
      details: { ...base, ...(err.details || {}), kind, upstream_status: err.details?.upstream_status || status },
    };
  }
  const cause = err?.cause || err;
  const code = String(cause?.code || err?.code || '');
  const name = String(err?.name || cause?.name || '');
  const raw = redact(String(cause?.message || err?.message || 'Provider request failed')).slice(0, 300);
  const TLS_TRUST_CODES = /^(UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID)$/;
  const tlsTrustFailure = TLS_TRUST_CODES.test(code)
    || /unable to get local issuer|unable to verify the first certificate|self[- ]signed certificate|certificate has expired|unable to get certificate CRL/i.test(raw);
  const tlsHint = tlsTrustFailure
    ? ' Hint: TLS certificate verification failed. The bundled CA bundle may be missing or outdated for this endpoint (or the certificate is expired); do not disable certificate verification.'
    : '';
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT') {
    return {
      status: 504,
      kind: 'timeout',
      message: `Provider ${provider.name} (${provider.model}) request timed out: ${raw}`,
      details: { ...base, kind: 'timeout' },
    };
  }
  return {
    status: 502,
    kind: tlsTrustFailure ? 'tls' : 'network',
    message: `Provider ${provider.name} (${provider.model}) network/DNS/TLS failure${code ? ` (${code})` : ''}: ${raw}${tlsHint}`,
    details: { ...base, kind: tlsTrustFailure ? 'tls' : 'network', tls_trust_failure: tlsTrustFailure, upstream_status: 502 },
  };
}

async function fetchProvider(provider, url, init) {
  try {
    return await fetch(url, init);
  } catch (err) {
    const failure = describeProviderFailure(provider, err);
    throw new HttpError(failure.status, failure.message, failure.details);
  }
}

function openAiUrl(base, suffix) {
  const b = base.replace(/\/+$/, '');
  if (b.endsWith(suffix)) return b;
  if (/\/v\d+$/.test(b)) return `${b}${suffix}`;
  return `${b}/v1${suffix}`;
}

async function openAiChat(provider, { messages, tools, temperature = 0.2, maxTokens = 2048, responseFormat, noToolCalls = false }) {
  if (!provider.apiKey) throw new HttpError(401, 'Provider API key is not configured');
  const attempt = async (maxTokensValue) => {
    const body = {
      model: provider.model,
      messages: messages.map(toOpenAiMessage),
      temperature,
      max_tokens: maxTokensValue,
    };
    // Keep tools present even when new calls are forbidden: Groq validates historical
    // assistant tool_calls against request.tools. "none" blocks new calls without removing
    // the schema, so the final summary turn cannot trigger a tool-validation HTTP 400.
    if (tools?.length) { body.tools = tools; body.tool_choice = noToolCalls ? 'none' : 'auto'; }
    if (responseFormat === 'json') body.response_format = { type: 'json_object' };
    const res = await fetchProvider(provider, openAiUrl(provider.base_url, '/chat/completions'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(provider.timeoutMs || 120_000),
    });
    return { res, responseText: await res.text() };
  };
  let { res, responseText } = await attempt(maxTokens);
  // Routed chat/planning requests use a much larger output budget than Provider Test
  // (default 2048 vs 8). Some free/small-context models reject that budget while accepting
  // the tiny test request. Retry exactly once with a bounded output budget for
  // context/max-token rejections only; all other failures keep existing handling/cooldown.
  if (!res.ok && maxTokens > 512 && [400, 413, 422].includes(res.status) && CONTEXT_LIMIT_TEXT.test(responseText)) {
    ({ res, responseText } = await attempt(512));
  }
  if (!res.ok) throw providerHttpError(provider, res.status, responseText, res.headers);
  let data;
  try { data = JSON.parse(responseText); } catch { throw new HttpError(502, 'Provider returned a non-JSON response'); }
  const choice = data.choices?.[0];
  if (!choice) throw new HttpError(502, 'Provider returned no choices');
  const msg = choice.message || {};
  return {
    httpStatus: res.status,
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
  const res = await fetchProvider(provider, `${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(provider.timeoutMs || 120_000),
  });
  const responseText = await res.text();
  if (!res.ok) throw providerHttpError(provider, res.status, responseText, res.headers);
  let data;
  try { data = JSON.parse(responseText); } catch { throw new HttpError(502, 'Provider returned a non-JSON response'); }
  const msg = data.message || {};
  return {
    httpStatus: res.status,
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

function offlineChat({ messages = [], intent, taskIntent } = {}) {
  const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');
  const user = lastUser(messages);
  const promptTokens = estimateTokens(system + user);

  if (intent === 'plan' || system.includes(OFFLINE_PLAN_MARKER)) {
    const plan = offlinePlan(taskIntent?.goal || extractGoal(messages), taskIntent || {});
    const content = JSON.stringify(plan, null, 2);
    return textResponse(content, promptTokens);
  }

  if (intent === 'chat') {
    const language = taskIntent?.language || 'te-IN';
    const userText = lastUser(messages).trim();
    const excerpt = userText.slice(0, 300);
    const attachmentNote = taskIntent?.attachmentSummary
      ? `\n${taskIntent.attachmentSummary}`
      : '';
    const reply = language === 'en-IN'
      ? `I received your message${excerpt ? `: ${excerpt}` : '.'}${attachmentNote}\n\nConfigure a conversational provider for a full model reply in this chat.`
      : language === 'hi-IN'
        ? `आपका संदेश मिला${excerpt ? `: ${excerpt}` : '।'}${attachmentNote}\n\nपूरे मॉडल उत्तर के लिए कोई वार्तालाप प्रदाता कॉन्फ़िगर करें।`
        : `మీ సందేశం అందింది${excerpt ? `: ${excerpt}` : '।'}${attachmentNote}\n\nపూర్తి మోడల్ సమాధానం కోసం సంభాషణ ప్రొవైడర్‌ను కాన్ఫిగర్ చేయండి.`;
    return textResponse(reply, promptTokens);
  }

  const toolMessages = messages.filter((m) => m.role === 'tool');
  const lastTool = toolMessages[toolMessages.length - 1];

  // Route ONLY on the current task instructions. Prior tool results and memory context are
  // deliberately excluded: they previously caused the QA task to write NOTES.md again.
  // Strip the embedded "Goal:" line: a write verb in the overall goal must not turn a
  // research/inspection task into a write. Routing uses the explicit phase-derived kind.
  const instructions = taskIntent
    ? `${taskIntent.title || ''} ${String(taskIntent.prompt || '').split(/\n\s*Goal:/i)[0]}`
    : '';
  const goal = taskIntent?.goal || extractGoal(messages);
  const target = extractExplicitPath(`${instructions} ${goal}`);
  const kind = taskIntent?.kind
    || (taskIntent?.phase === 'qa' ? 'verify'
      : hasVerifyIntent(instructions) ? 'verify'
        : hasWriteIntent(instructions) ? 'write' : 'inspect');
  const execution = resolveExecutionMode({
    mode: taskIntent?.executionMode || taskIntent?.mode || '',
    goal,
  });
  if (execution.restricted && kind === 'write' && !lastTool) {
    return textResponse(BLOCKED_READ_ONLY_POLICY, promptTokens);
  }

  if (!lastTool) {
    if (kind === 'verify') {
      if (!target) return toolResponse('list_files', { path: '.', depth: 2 }, promptTokens);
      return toolResponse('read_file', { path: target }, promptTokens);
    }
    if (kind === 'write') {
      if (!target) return textResponse('A write was requested but no explicit workspace-relative filename was provided; nothing was written.', promptTokens);
      const content = `# ${taskIntent?.title || 'Requested file'}\n\nGoal: ${goal}\n\nCreated by the deterministic offline demo provider. Configure a real provider for model-driven implementation.\n`;
      return toolResponse('write_file', { path: target, content }, promptTokens);
    }
    return toolResponse('list_files', { path: '.', depth: 2 }, promptTokens);
  }

  // Summarize only what the tool actually returned. Never claim an unexecuted command.
  let summary = 'Tool returned an unreadable result; nothing was verified.';
  try {
    const parsed = JSON.parse(String(lastTool.content));
    if (parsed.error) summary = `Tool failed: ${parsed.error}`;
    else if (parsed.path && parsed.content !== undefined) summary = `Verified ${parsed.path} exists (${parsed.size} bytes) and its content is readable.`;
    else if (parsed.path && parsed.created !== undefined) summary = `File written (${parsed.path}, ${parsed.size} bytes).`;
    else if (parsed.entries) summary = `Workspace inspected: ${parsed.entries.length} entries found.`;
    else if (parsed.stdout !== undefined) summary = `Command exited with code ${parsed.code}.`;
  } catch { /* keep truthful default */ }
  return textResponse(summary, promptTokens);
}

function textResponse(content, promptTokens) {
  return Promise.resolve({
    content, toolCalls: [],
    usage: { prompt_tokens: promptTokens, completion_tokens: estimateTokens(content), total_tokens: promptTokens + estimateTokens(content) },
    finishReason: 'stop',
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
      if (match) return match[1].trim().split('\n')[0];
    }
  }
  return lastUser(messages) || 'Build the requested project.';
}

function offlinePlan(goal, taskIntent = {}) {
  const cleanGoal = String(goal || '').replace(/^[\s\S]*?Goal:\s*/i, '').trim() || 'Work on the project';
  const execution = resolveExecutionMode({
    mode: taskIntent.executionMode || taskIntent.mode || '',
    goal: cleanGoal,
  });
  const target = extractExplicitPath(cleanGoal);
  const inspectTask = {
    id: 'inspect',
    title: '[Research] Inspect workspace',
    prompt: 'Inspect the workspace files for the overall goal recorded for this session and summarize the structure.',
    deps: [],
  };
  if (execution.restricted && execution.kind !== 'mixed') {
    return {
      title: cleanGoal.slice(0, 80),
      tasks: [
        inspectTask,
        {
          id: 'verify',
          title: '[QA] Verify existing workspace output',
          prompt: target
            ? `Read and verify that the existing file ${target} is present. Report only operations that actually occurred.`
            : 'Inspect the existing workspace/output for the overall goal recorded in this session. Report only operations that actually occurred and do not create or modify anything.',
          deps: ['inspect'],
        },
      ],
    };
  }
  return {
    title: cleanGoal.slice(0, 80),
    tasks: [
      inspectTask,
      {
        id: 'implement',
        title: '[Development] Implement the requested file',
        prompt: "Create the file named in the user's overall goal using that exact workspace-relative filename. If no explicit filename is given, say so instead of inventing one.",
        deps: ['inspect'],
      },
      {
        id: 'verify',
        title: '[QA] Verify the requested file',
        prompt: 'Verify that the exact file requested by the user exists and report its real path, size and readable content. Do not claim a command ran unless you actually ran one.',
        deps: ['implement'],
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
  try {
    const result = await chatWithProvider(providerConfig(provider), {
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      maxTokens: 8,
    });
    recordHealth(provider, true, { latency_ms: Date.now() - started });
    return { ok: true, reply: redact(result.content).slice(0, 200), latency_ms: Date.now() - started };
  } catch (err) {
    const failure = describeProviderFailure(provider, err);
    recordHealth(provider, false, {
      error: failure.message,
      retry_after_ms: failure.retry_after_ms ?? failure.details?.retry_after_ms ?? err.details?.retry_after_ms,
    });
    throw new HttpError(failure.status, failure.message, failure.details);
  }
}

export function ensureOfflineProvider() {
  const exists = getDb().prepare("SELECT 1 FROM providers WHERE kind = 'offline'").get();
  if (exists) return;
  createProvider({
    name: 'Offline demo (zero budget)', kind: 'offline', model: 'offline-demo', priority: 1000,
    supports_tools: true,
  });
}

const CONFIG_EXPORT_FORMAT = 'nexvanta-provider-config-v1';

/** Non-secret, portable provider configuration. API keys are never exported. */
export function exportProviderConfig() {
  const rows = getDb().prepare(
    'SELECT id, name, kind, base_url, model, priority, enabled, paid, supports_tools, daily_requests, daily_tokens FROM providers ORDER BY priority ASC, name ASC',
  ).all();
  return {
    format: CONFIG_EXPORT_FORMAT,
    exported_at: now(),
    providers: rows.map((row) => ({
      name: row.name,
      kind: row.kind,
      base_url: row.base_url,
      model: row.model,
      priority: Number(row.priority),
      enabled: !!row.enabled,
      paid: !!row.paid,
      supports_tools: !!row.supports_tools,
      daily_requests: Number(row.daily_requests),
      daily_tokens: Number(row.daily_tokens),
      key_configured: hasSecret(secretRef(row.id)),
    })),
  };
}

/**
 * Idempotent merge import. Matches by kind+name+base_url, never writes secrets,
 * and reports providers that still need a locally entered API key.
 */
export function importProviderConfig(payload = {}) {
  const list = Array.isArray(payload?.providers) ? payload.providers : [];
  if (!list.length) throw new HttpError(400, 'No providers found in import');
  if (list.length > 200) throw new HttpError(400, 'Import contains too many providers');
  const byKey = new Map(listProviders().map((p) => [`${p.kind}|${p.name}|${p.base_url}`, p]));
  const result = { format: CONFIG_EXPORT_FORMAT, created: 0, updated: 0, skipped: 0, needs_key: [], paid: 0 };
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { result.skipped += 1; continue; }
    if (entry.api_key !== undefined || entry.key !== undefined || entry.secret !== undefined) {
      throw new HttpError(400, 'API keys are never imported; enter your own key on this device after import');
    }
    const kind = String(entry.kind || 'openai');
    if (!KINDS.has(kind)) { result.skipped += 1; continue; }
    const name = String(entry.name || '').trim().slice(0, 80);
    const baseUrl = String(entry.base_url || (kind === 'ollama' ? 'http://127.0.0.1:11434' : '')).trim();
    const model = String(entry.model || (kind === 'offline' ? 'offline-demo' : '')).trim();
    if (!name || (kind !== 'offline' && (!baseUrl || !model))) { result.skipped += 1; continue; }
    const patch = {
      name, kind, base_url: baseUrl, model,
      priority: Number.isFinite(Number(entry.priority)) ? Number(entry.priority) : 100,
      enabled: entry.enabled !== false,
      paid: entry.paid === true,
      supports_tools: entry.supports_tools !== false,
      daily_requests: Math.max(0, Number(entry.daily_requests) || 0),
      daily_tokens: Math.max(0, Number(entry.daily_tokens) || 0),
    };
    if (patch.paid) result.paid += 1;
    const key = `${kind}|${name}|${baseUrl}`;
    try {
      const existing = byKey.get(key);
      if (existing) {
        updateProvider(existing.id, patch);
        result.updated += 1;
        if (patch.kind === 'openai' && !hasSecret(secretRef(existing.id))) result.needs_key.push({ id: existing.id, name });
      } else {
        const created = createProvider(patch);
        byKey.set(key, created);
        result.created += 1;
        if (!created.has_key && patch.kind === 'openai') result.needs_key.push({ id: created.id, name });
      }
    } catch (err) {
      if (err instanceof HttpError) { result.skipped += 1; continue; }
      throw err;
    }
  }
  return result;
}
