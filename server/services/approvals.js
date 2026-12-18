import crypto from 'node:crypto';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError } from '../security.js';

export function listApprovals(workspaceId, { status } = {}) {
  const rows = status
    ? getDb().prepare('SELECT * FROM approvals WHERE workspace_id = ? AND status = ? ORDER BY requested_at DESC').all(workspaceId, status)
    : getDb().prepare('SELECT * FROM approvals WHERE workspace_id = ? ORDER BY requested_at DESC LIMIT 200').all(workspaceId);
  return rows.map(hydrate);
}

export function getApproval(id) {
  const row = getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Approval not found');
  return hydrate(row);
}

function hydrate(row) {
  return {
    id: row.id, workspace_id: row.workspace_id, session_id: row.session_id, task_id: row.task_id,
    action: row.action, payload: parseJson(row.payload_json, {}), status: row.status,
    requested_at: row.requested_at, decided_at: row.decided_at, note: row.note,
  };
}

export function requestApproval({ workspaceId, sessionId = null, taskId = null, action, payload = {} }) {
  const existing = getDb().prepare(
    "SELECT * FROM approvals WHERE workspace_id=? AND action=? AND status='pending' AND COALESCE(session_id,'')=COALESCE(?,'') ORDER BY requested_at DESC LIMIT 1",
  ).get(workspaceId, action, sessionId);
  if (existing) return hydrate(existing);
  const id = crypto.randomUUID();
  const at = now();
  getDb().prepare(
    `INSERT INTO approvals (id, workspace_id, session_id, task_id, action, payload_json, status, requested_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(id, workspaceId, sessionId, taskId, action, JSON.stringify(payload), at);
  appendJournal(workspaceId, 'approval.requested', 'system', { approval_id: id, action, session_id: sessionId });
  emitWorkspaceEvent(workspaceId, 'approval.requested', { id, action });
  return getApproval(id);
}

export function decideApproval(id, { approve, note = '' } = {}) {
  const approval = getApproval(id);
  if (approval.status !== 'pending') throw new HttpError(409, `Approval already ${approval.status}`);
  const status = approve ? 'approved' : 'denied';
  getDb().prepare('UPDATE approvals SET status=?, decided_at=?, note=? WHERE id=?').run(status, now(), String(note).slice(0, 500), id);
  appendJournal(approval.workspace_id, 'approval.decided', 'user', { approval_id: id, action: approval.action, status });
  emitWorkspaceEvent(approval.workspace_id, 'approval.decided', { id, status });
  return getApproval(id);
}

export function assertApproved(workspaceId, approvalId, action) {
  const approval = getApproval(approvalId);
  if (approval.workspace_id !== workspaceId) throw new HttpError(403, 'Approval belongs to another workspace');
  if (approval.action !== action) throw new HttpError(403, 'Approval action mismatch');
  if (approval.status !== 'approved') throw new HttpError(403, `Approval is ${approval.status}`);
  return approval;
}

/**
 * Mark an approval as used, atomically. An approval authorizes exactly one action; replaying it
 * must fail even if the process crashed between the action and the bookkeeping.
 */
export function consumeApproval(id, action) {
  const approval = getApproval(id);
  if (approval.action !== action) throw new HttpError(403, 'Approval action mismatch');
  const info = getDb().prepare("UPDATE approvals SET status='consumed' WHERE id=? AND status='approved'").run(id);
  if (Number(info.changes) !== 1) throw new HttpError(409, `Approval is not usable (${approval.status})`);
  appendJournal(approval.workspace_id, 'approval.consumed', 'system', { approval_id: id, action });
  return getApproval(id);
}

export function hasApproval(workspaceId, approvalId, action) {
  if (!approvalId) return false;
  try { assertApproved(workspaceId, approvalId, action); return true; } catch { return false; }
}
