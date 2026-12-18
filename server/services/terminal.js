import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { getApproval, consumeApproval } from './approvals.js';
import { config } from '../config.js';
import { ApprovalRequired, HttpError, checkCommand, runCommand, safeJoin, redact, sha256 } from '../security.js';

/**
 * Validate a shell command against policy and (when required) a matching approved approval.
 * Shared by the synchronous runner and the streaming job service so both enforce identical rules.
 */
export function authorizeCommand(workspace, { command, approvalId = null, actor = 'user' } = {}) {
  const clean = String(command || '').trim();
  if (!clean) throw new HttpError(400, 'Command is required');
  const policy = checkCommand(clean);
  if (policy.allowed === false) throw new HttpError(403, `Command blocked: ${policy.reason}`);
  if (policy.requiresApproval) {
    if (!approvalId) throw new ApprovalRequired('run_command', { command: clean, reason: policy.reason });
    const approval = getApproval(approvalId);
    if (approval.workspace_id !== workspace.id || approval.action !== 'run_command') {
      throw new HttpError(403, 'Approval does not cover this command');
    }
    if (approval.status !== 'approved') throw new HttpError(403, `Approval is ${approval.status}`);
    if (approval.payload?.command !== clean) throw new HttpError(403, 'Approval was issued for a different command');
    consumeApproval(approval.id, 'run_command');
    appendJournal(workspace.id, 'approval.used', actor, { approval_id: approval.id, action: 'run_command' });
  }
  return clean;
}

export async function execTerminal(workspace, { command, cwd = '.', approvalId = null, actor = 'user' } = {}) {
  const clean = authorizeCommand(workspace, { command, approvalId, actor });
  const dir = safeJoin(workspace.path, cwd || '.');
  const res = await runCommand(clean, { cwd: dir, timeoutMs: config.commandTimeoutMs });
  appendJournal(workspace.id, 'command.executed', actor, {
    source: 'terminal', command: clean.slice(0, 1000), exit_code: res.code, timed_out: res.timedOut,
    duration_ms: res.durationMs, stdout_sha256: sha256(res.stdout), stderr_sha256: sha256(res.stderr),
  });
  emitWorkspaceEvent(workspace.id, 'terminal.executed', { command: clean.slice(0, 200), code: res.code });
  return {
    command: clean, code: res.code, stdout: res.stdout, stderr: redact(res.stderr), timedOut: res.timedOut,
    durationMs: res.durationMs, truncated: res.truncated,
  };
}
