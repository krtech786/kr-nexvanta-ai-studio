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

const MAX_TOOL_RESULT = 24_000;

export async function executeTool(context, name, rawArgs, { approvalId = null, actor = 'agent' } = {}) {
  const { workspace } = context;
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { throw new HttpError(400, `Arguments for ${name} are not valid JSON`); }
  }
  args = args || {};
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
  appendJournal(workspace.id, 'tool.call', actor, {
    tool: name,
    args: summarizeArgs(args),
    result_sha256: sha256(serialized),
    result_bytes: serialized.length,
    duration_ms: Date.now() - started,
    ...(result.approval_id ? { approval_id: result.approval_id } : {}),
  });
  const text = serialized.length > MAX_TOOL_RESULT
    ? `${serialized.slice(0, MAX_TOOL_RESULT)}\n… truncated (${serialized.length} bytes total)`
    : serialized;
  return { result, text };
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
