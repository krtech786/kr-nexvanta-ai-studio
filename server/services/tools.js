import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb, now } from '../db.js';
import { appendJournal } from './journal.js';
import { createCheckpoint } from './checkpoints.js';
import { requestApproval, getApproval } from './approvals.js';
import * as git from './git.js';
import { listFiles, readWorkspaceFile, writeWorkspaceFile } from './files.js';
import {
  HttpError, ApprovalRequired, checkCommand, runCommand, fetchLimited,
  safeJoin, redact, sha256, stableStringify,
} from '../security.js';
import {
  BLOCKED_READ_ONLY_POLICY, SHELL_COMMANDS_DISABLED, WORKSPACE_UNAVAILABLE,
  isSafeReadOnlyCommand, resolveExecutionMode,
} from './intent.js';

export const READ_ONLY_TOOL_NAMES = new Set(['list_files', 'read_file', 'git_status', 'git_diff', 'fetch_url']);

export const TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in the project workspace. Use before editing unfamiliar code.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative directory, default "."' },
          depth: { type: 'integer', description: 'Recursion depth 1-5', minimum: 1, maximum: 5 },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 text file in the workspace. Parent directories are created.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the workspace. Destructive commands and external actions require user approval.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Show git status for the workspace.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Show the current unstaged git diff.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_commit',
      description: 'Stage all changes and create a local git commit.',
      parameters: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_checkpoint',
      description: 'Snapshot the workspace so changes can be reviewed and rolled back.',
      parameters: {
        type: 'object',
        properties: { label: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch a public http(s) URL and return readable text. Local/private addresses are blocked.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
    },
  },
];

/** Exact names advertised to providers and accepted by the dispatcher. Never fuzzy-matched. */
export const REGISTERED_TOOL_NAMES = new Set(TOOL_SPECS.map((spec) => spec.function.name));
const TOOL_SCHEMAS = new Map(TOOL_SPECS.map((spec) => [spec.function.name, spec.function.parameters || {}]));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value);
}

function argumentTypeError(def, value) {
  const type = def?.type;
  if (type === 'string') return typeof value === 'string' ? null : 'must be a string';
  if (type === 'integer') return Number.isInteger(value) ? null : 'must be an integer';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value) ? null : 'must be a number';
  if (type === 'boolean') return typeof value === 'boolean' ? null : 'must be a boolean';
  if (type === 'array') return Array.isArray(value) ? null : 'must be an array';
  if (type === 'object') return isPlainObject(value) ? null : 'must be an object';
  return null;
}

/**
 * Strictly validate provider-supplied tool arguments against the advertised JSON schema.
 * Unknown keys are rejected so a model cannot smuggle instructions past the dispatcher.
 */
export function validateToolArguments(name, rawArgs) {
  const schema = TOOL_SCHEMAS.get(name);
  if (!schema) return { ok: false, reason: `Tool "${name}" is not registered` };
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return { ok: false, reason: `Arguments for ${name} are not valid JSON` }; }
  }
  if (!isPlainObject(args)) return { ok: false, reason: `Arguments for ${name} must be a JSON object` };
  const properties = schema.properties || {};
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      return { ok: false, reason: `Argument "${key}" is not allowed for ${name}` };
    }
  }
  for (const key of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === '' || args[key] === null) {
      return { ok: false, reason: `Argument "${key}" is required for ${name}` };
    }
  }
  for (const [key, def] of Object.entries(properties)) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
    const problem = argumentTypeError(def, args[key]);
    if (problem) return { ok: false, reason: `Argument "${key}" for ${name} ${problem}` };
    if (def.type === 'integer' || def.type === 'number') {
      if (Number.isFinite(def.minimum) && args[key] < def.minimum) {
        return { ok: false, reason: `Argument "${key}" for ${name} must be >= ${def.minimum}` };
      }
      if (Number.isFinite(def.maximum) && args[key] > def.maximum) {
        return { ok: false, reason: `Argument "${key}" for ${name} must be <= ${def.maximum}` };
      }
    }
  }
  return { ok: true, args, arguments: JSON.stringify(args) };
}

/**
 * Parse one OpenAI-compatible tool call (the shape Groq returns) without guessing or
 * rewriting tool names. An unregistered name is always rejected, never mapped.
 */
export function validateToolCall(call) {
  const fn = call?.function && typeof call.function === 'object' ? call.function : call;
  const name = fn?.name;
  if (typeof name !== 'string' || !name || name !== name.trim()) {
    return { ok: false, name: typeof name === 'string' ? name : '', reason: 'Tool call is missing a valid name' };
  }
  if (!REGISTERED_TOOL_NAMES.has(name)) {
    return { ok: false, name, reason: `Tool "${name}" is not registered` };
  }
  const checked = validateToolArguments(name, fn.arguments ?? {});
  if (!checked.ok) return { ok: false, name, reason: checked.reason };
  return {
    ok: true, name, args: checked.args, arguments: checked.arguments,
    id: typeof call?.id === 'string' && call.id ? call.id : null,
  };
}

const MAX_TOOL_RESULT = 24_000;

function toolResultText(serialized) {
  return serialized.length > MAX_TOOL_RESULT
    ? `${serialized.slice(0, MAX_TOOL_RESULT)}\n… truncated (${serialized.length} bytes total)`
    : serialized;
}

function workspaceUnavailableError() {
  return new HttpError(404, WORKSPACE_UNAVAILABLE);
}

function resolveToolExecutionMode(context) {
  const workspace = context?.workspace;
  if (!workspace?.id || !workspace?.path) throw workspaceUnavailableError();

  let workspaceRow;
  try {
    workspaceRow = getDb().prepare('SELECT id, path FROM workspaces WHERE id = ?').get(workspace.id);
  } catch {
    throw workspaceUnavailableError();
  }
  if (!workspaceRow) throw workspaceUnavailableError();
  // Always execute against the durable workspace path for this ID, never a caller-substituted path.
  context.workspace = { ...workspace, path: workspaceRow.path };

  let sessionRow = null;
  if (context.sessionId) {
    try {
      sessionRow = getDb().prepare('SELECT id, workspace_id, mode, goal FROM sessions WHERE id = ?').get(context.sessionId) || null;
    } catch {
      sessionRow = null;
    }
    if (sessionRow && sessionRow.workspace_id !== workspace.id) throw workspaceUnavailableError();
  }

  const databaseExecution = sessionRow
    ? resolveExecutionMode({ mode: sessionRow.mode, goal: sessionRow.goal })
    : null;
  const explicitMode = context.readOnly === true
    ? 'readonly'
    : context.executionMode || context.mode || '';
  const explicitExecution = resolveExecutionMode({ mode: explicitMode, goal: context.goal || context.intent || '' });

  const noShell = Boolean(databaseExecution?.noShell || explicitExecution?.noShell);
  if (databaseExecution?.restricted || explicitExecution.restricted) {
    return {
      kind: databaseExecution?.kind && databaseExecution.kind !== 'write' ? databaseExecution.kind : explicitExecution.kind,
      restricted: true,
      requestedMode: explicitExecution.requestedMode,
      noShell,
    };
  }
  if (databaseExecution) return { ...databaseExecution, noShell };
  if (explicitExecution.kind !== 'write') return { ...explicitExecution, noShell };
  return { kind: 'write', restricted: false, requestedMode: explicitExecution.requestedMode || 'autonomous', noShell };
}

function assertReadOnlyToolAllowed(workspace, execution, name, args, context) {
  if (execution?.noShell && name === 'run_command') {
    appendJournal(workspace.id, 'tool.blocked_shell', 'agent', {
      tool: name,
      reason: 'user forbade shell commands',
      session_id: context.sessionId || null,
      task_id: context.taskId || null,
      command: String(args.command || '').slice(0, 300),
    });
    throw new HttpError(403, SHELL_COMMANDS_DISABLED);
  }
  if (!execution?.restricted) return;
  const command = name === 'run_command' ? String(args.command || '') : '';
  const allowed = READ_ONLY_TOOL_NAMES.has(name)
    || (name === 'run_command' && isSafeReadOnlyCommand(command));
  if (allowed) return;
  appendJournal(workspace.id, 'tool.blocked_read_only', 'agent', {
    tool: name,
    session_id: context.sessionId || null,
    task_id: context.taskId || null,
    intent_kind: execution.kind,
    ...(name === 'run_command' ? { command: command.slice(0, 300) } : {}),
  });
  throw new HttpError(403, BLOCKED_READ_ONLY_POLICY);
}

export async function executeTool(context, name, rawArgs, { approvalId = null, actor = 'agent' } = {}) {
  const { workspace } = context;
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { throw new HttpError(400, `Arguments for ${name} are not valid JSON`); }
  }
  args = args || {};
  const sessionId = context.sessionId;
  const execution = resolveToolExecutionMode(context);
  assertReadOnlyToolAllowed(workspace, execution, name, args, context);
  if (REGISTERED_TOOL_NAMES.has(name)) {
    const checked = validateToolArguments(name, args);
    if (!checked.ok) throw new HttpError(400, checked.reason);
    args = checked.args;
  }
  const argsJson = stableStringify(args);
  const argsHash = sha256(argsJson);

  // Idempotency: a previously successful identical tool call in this session is replayed from
  // the durable ledger instead of executed a second time. This covers both repeated tasks and
  // resume/recovery. Failed calls are never recorded, so genuine retries still work.
  if (sessionId && workspace?.id) {
    const prior = getDb().prepare(
      "SELECT result_json FROM tool_executions WHERE workspace_id=? AND session_id=? AND tool=? AND args_hash=? AND status='ok'",
    ).get(workspace.id, sessionId, name, argsHash);
    if (prior) {
      appendJournal(workspace.id, 'tool.duplicate_skipped', actor, {
        tool: name, args_hash: argsHash, session_id: sessionId, task_id: context.taskId || null,
      });
      return { result: JSON.parse(prior.result_json), text: toolResultText(prior.result_json), skipped: true };
    }
  }

  const started = Date.now();
  let result;
  try {
    result = await dispatch(context, name, args, { approvalId, actor });
  } catch (err) {
    if (err instanceof ApprovalRequired) {
      const approval = requestApproval({
        workspaceId: workspace.id, sessionId: context.sessionId, taskId: context.taskId,
        action: err.action, payload: err.payload,
      });
      const wrapped = new ApprovalRequired(err.action, { ...err.payload, approval_id: approval.id, message: err.message });
      wrapped.approvalId = approval.id;
      throw wrapped;
    }
    appendJournal(workspace.id, 'tool.error', actor, { tool: name, error: redact(err.message), duration_ms: Date.now() - started });
    throw err;
  }
  const serialized = stableStringify(result);
  if (sessionId && workspace?.id) {
    getDb().prepare(
      `INSERT OR IGNORE INTO tool_executions
         (id, workspace_id, session_id, task_id, tool, args_hash, args_json, result_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)`,
    ).run(crypto.randomUUID(), workspace.id, sessionId, context.taskId || null,
      name, argsHash, argsJson, serialized, now());
  }
  appendJournal(workspace.id, 'tool.call', actor, {
    tool: name,
    args: summarizeArgs(args),
    result_sha256: sha256(serialized),
    result_bytes: serialized.length,
    duration_ms: Date.now() - started,
    ...(result.approval_id ? { approval_id: result.approval_id } : {}),
  });
  return { result, text: toolResultText(serialized) };
}

function summarizeArgs(args) {
  const copy = { ...args };
  if (typeof copy.content === 'string') copy.content = `[${copy.content.length} chars]`;
  if (typeof copy.command === 'string') copy.command = copy.command.slice(0, 500);
  return copy;
}

async function dispatch(context, name, args, { approvalId, actor }) {
  const { workspace } = context;
  switch (name) {
    case 'list_files': {
      const data = listFiles(workspace, { dir: args.path || '.', depth: args.depth || 3 });
      return { dir: data.dir, entries: data.entries.slice(0, 400), count: data.entries.length, truncated: data.truncated };
    }
    case 'read_file': {
      const file = readWorkspaceFile(workspace, args.path);
      return { path: file.path, size: file.size, content: file.content };
    }
    case 'write_file': {
      if (!context.agentWrites) context.agentWrites = 0;
      const info = writeWorkspaceFile(workspace, args.path, String(args.content ?? ''), actor);
      return { ...info, note: 'written' };
    }
    case 'run_command': {
      const command = String(args.command || '');
      const policy = checkCommand(command);
      if (!policy.allowed) throw new HttpError(403, `Command blocked: ${policy.reason}`);
      if (policy.requiresApproval) {
        let resolvedId = approvalId;
        if (!resolvedId) {
          // Resume case: reuse an already-approved record for this exact command.
          const matching = getDb()
            .prepare("SELECT id, payload_json FROM approvals WHERE workspace_id=? AND action='run_command' AND status='approved' ORDER BY decided_at DESC LIMIT 50")
            .all(workspace.id)
            .find((row) => {
              try { return JSON.parse(row.payload_json).command === command; } catch { return false; }
            });
          if (matching) resolvedId = matching.id;
        }
        if (!resolvedId) throw new ApprovalRequired('run_command', { command, reason: policy.reason });
        const approval = getApproval(resolvedId);
        if (approval.workspace_id !== workspace.id || approval.status !== 'approved' || approval.action !== 'run_command') {
          throw new ApprovalRequired('run_command', { command, reason: policy.reason });
        }
        if (approval.payload?.command !== command) throw new HttpError(403, 'Approval was issued for a different command');
        approvalId = resolvedId;
        appendJournal(workspace.id, 'approval.used', actor, { approval_id: approvalId, action: 'run_command', command: command.slice(0, 300) });
      }
      const res = await runCommand(command, { cwd: workspace.path, timeoutMs: config.commandTimeoutMs });
      appendJournal(workspace.id, 'command.executed', actor, {
        command: command.slice(0, 1000), exit_code: res.code, timed_out: res.timedOut,
        duration_ms: res.durationMs, stdout_sha256: sha256(res.stdout), stderr_sha256: sha256(res.stderr),
        approval_id: approvalId || null,
      });
      return {
        code: res.code, timed_out: res.timedOut, duration_ms: res.durationMs,
        stdout: res.stdout.slice(0, 12_000), stderr: res.stderr.slice(0, 6_000), truncated: res.truncated,
      };
    }
    case 'git_status': return git.gitStatus(workspace);
    case 'git_diff': {
      const data = await git.gitDiff(workspace);
      return { stat: data.stat, diff: data.diff.slice(0, 16_000) };
    }
    case 'git_commit': return git.gitCommit(workspace, String(args.message || 'chore: agent checkpoint'), actor);
    case 'create_checkpoint': return createCheckpoint(workspace, String(args.label || 'agent checkpoint'), actor);
    case 'fetch_url': {
      const res = await fetchLimited(String(args.url || ''), { maxBytes: 400_000, allowLocal: false });
      let text = res.buffer.toString('utf8');
      if (/html/i.test(res.contentType)) text = stripHtml(text);
      return { url: res.url, content_type: res.contentType, text: text.slice(0, 20_000) };
    }
    default:
      throw new HttpError(400, `Unknown tool: ${name}`);
  }
}

export function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function resolveWorkspacePath(workspace, rel) {
  return safeJoin(workspace.path, rel);
}
