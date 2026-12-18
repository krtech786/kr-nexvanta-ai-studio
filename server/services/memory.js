import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, now, parseJson, tx } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, redact } from '../security.js';

/**
 * Durable project memory.
 *
 * SQLite is the authoritative store; every change is also written to the append-only journal.
 * Snapshots capture the complete project context so it can be restored after process death,
 * device restart or an APK update (the app's private database survives updates). Memory is
 * workspace-scoped, never contains credentials, and is only deleted with explicit confirmation.
 */

export const KINDS = ['requirement', 'decision', 'preference', 'constraint', 'fact', 'question', 'blocker', 'profile'];
export const STATUSES = ['active', 'superseded', 'resolved', 'rejected'];

const MAX_TITLE = 200;
const MAX_CONTENT = 20_000;
const MAX_TAGS = 10;

function hydrate(row) {
  return {
    id: row.id, workspace_id: row.workspace_id, kind: row.kind, status: row.status,
    title: row.title, content: row.content, source: row.source, session_id: row.session_id,
    supersedes_id: row.supersedes_id, importance: Number(row.importance),
    tags: parseJson(row.tags_json, []), created_at: row.created_at, updated_at: row.updated_at,
  };
}

/**
 * Credentials must never become project memory. redact() detects the known key/token shapes, so
 * any content it would change is rejected instead of being stored.
 */
function assertNoSecrets(...values) {
  for (const value of values) {
    const text = String(value ?? '');
    if (redact(text) !== text) {
      throw new HttpError(400, 'Memory must not contain credentials or tokens. Remove the secret and record only a reference.');
    }
  }
}

function normalizeKind(kind) {
  const value = String(kind || 'fact').toLowerCase();
  if (!KINDS.includes(value)) throw new HttpError(400, `Invalid memory kind. Use one of: ${KINDS.join(', ')}`);
  return value;
}

function normalizeStatus(status) {
  const value = String(status || 'active').toLowerCase();
  if (!STATUSES.includes(value)) throw new HttpError(400, `Invalid memory status. Use one of: ${STATUSES.join(', ')}`);
  return value;
}

function cleanTags(tags) {
  if (!tags) return [];
  if (!Array.isArray(tags)) throw new HttpError(400, 'tags must be an array of strings');
  return tags.map((tag) => String(tag).trim().slice(0, 40)).filter(Boolean).slice(0, MAX_TAGS);
}

export function summary(workspaceId) {
  const db = getDb();
  const rows = db.prepare("SELECT kind, COUNT(*) AS count FROM project_memory WHERE workspace_id = ? AND status = 'active' GROUP BY kind").all(workspaceId);
  const counts = Object.fromEntries(rows.map((row) => [row.kind, Number(row.count)]));
  const snapshots = db.prepare('SELECT COUNT(*) AS count FROM memory_snapshots WHERE workspace_id = ?').get(workspaceId);
  return {
    active: Object.values(counts).reduce((sum, count) => sum + count, 0),
    counts,
    snapshots: Number(snapshots.count),
    has_profile: Boolean(counts.profile),
  };
}

function ftsQuery(query) {
  return String(query).split(/\s+/).map((term) => term.replace(/["'*:^()-]/g, '')).filter(Boolean)
    .map((term) => `"${term}"`).join(' ');
}

export function listMemory(workspaceId, { kind, status = 'active', query, limit = 100 } = {}) {
  const db = getDb();
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const where = ['m.workspace_id = ?'];
  const values = [workspaceId];
  if (kind) { where.push('m.kind = ?'); values.push(normalizeKind(kind)); }
  if (status) { where.push('m.status = ?'); values.push(normalizeStatus(status)); }

  if (query && String(query).trim()) {
    const match = ftsQuery(query);
    if (match) {
      try {
        const rows = db.prepare(
          `SELECT m.* FROM project_memory_fts f JOIN project_memory m ON m.id = f.memory_id
           WHERE project_memory_fts MATCH ? AND ${where.join(' AND ')}
           ORDER BY m.importance DESC, m.updated_at DESC LIMIT ?`,
        ).all(match, ...values, capped);
        return rows.map(hydrate);
      } catch {
        // Fall through to LIKE for malformed FTS input.
      }
    }
    where.push('(m.title LIKE ? OR m.content LIKE ?)');
    values.push(`%${String(query).slice(0, 100)}%`, `%${String(query).slice(0, 100)}%`);
  }
  const rows = db.prepare(
    `SELECT m.* FROM project_memory m WHERE ${where.join(' AND ')}
     ORDER BY m.importance DESC, m.updated_at DESC LIMIT ?`,
  ).all(...values, capped);
  return rows.map(hydrate);
}

export function getMemory(workspaceId, id) {
  const row = getDb().prepare('SELECT * FROM project_memory WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Memory not found');
  if (workspaceId && row.workspace_id !== workspaceId) throw new HttpError(403, 'Memory belongs to another workspace');
  return hydrate(row);
}

export function addMemory(workspace, data, { actor = 'user' } = {}) {
  const kind = normalizeKind(data.kind);
  const title = String(data.title || '').trim();
  const content = String(data.content || '').trim();
  if (!title || title.length > MAX_TITLE) throw new HttpError(400, `Memory title is required (max ${MAX_TITLE} chars)`);
  if (!content || content.length > MAX_CONTENT) throw new HttpError(400, `Memory content is required (max ${MAX_CONTENT} chars)`);
  assertNoSecrets(title, content, ...(data.tags || []));
  if (kind === 'profile') throw new HttpError(400, 'Use the project profile endpoint for profile memory');

  const id = crypto.randomUUID();
  const at = now();
  getDb().prepare(
    `INSERT INTO project_memory (id, workspace_id, kind, status, title, content, source, session_id, supersedes_id, importance, tags_json, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, workspace.id, kind, title.slice(0, MAX_TITLE), content, String(data.source || actor).slice(0, 20),
    data.sessionId || null, null, Math.min(Math.max(Number(data.importance) || 2, 1), 3), JSON.stringify(cleanTags(data.tags)), at, at);
  appendJournal(workspace.id, 'memory.added', actor, { memory_id: id, kind, title: title.slice(0, 120) });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'added', id, kind });
  return getMemory(workspace.id, id);
}

export function updateMemory(workspace, id, patch = {}, { actor = 'user' } = {}) {
  const current = getMemory(workspace.id, id);
  const title = patch.title != null ? String(patch.title).trim() : current.title;
  const content = patch.content != null ? String(patch.content).trim() : current.content;
  const status = patch.status != null ? normalizeStatus(patch.status) : current.status;
  if (!title || title.length > MAX_TITLE) throw new HttpError(400, 'Invalid title');
  if (!content || content.length > MAX_CONTENT) throw new HttpError(400, 'Invalid content');
  assertNoSecrets(title, content);
  getDb().prepare('UPDATE project_memory SET title=?, content=?, status=?, importance=?, tags_json=?, updated_at=? WHERE id=?')
    .run(title, content, status, patch.importance != null ? Math.min(Math.max(Number(patch.importance) || 2, 1), 3) : current.importance,
      patch.tags != null ? JSON.stringify(cleanTags(patch.tags)) : JSON.stringify(current.tags), now(), id);
  appendJournal(workspace.id, 'memory.updated', actor, { memory_id: id, status, title: title.slice(0, 120) });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'updated', id });
  return getMemory(workspace.id, id);
}

export function supersedeMemory(workspace, id, data = {}, { actor = 'user' } = {}) {
  const previous = getMemory(workspace.id, id);
  if (previous.status !== 'active') throw new HttpError(409, `Memory is already ${previous.status}`);
  if (previous.kind === 'profile') throw new HttpError(400, 'Use the project profile endpoint for profile memory');
  const kind = normalizeKind(data.kind || previous.kind);
  const title = String(data.title || previous.title).trim();
  const content = String(data.content || '').trim();
  if (!content) throw new HttpError(400, 'New memory content is required');
  assertNoSecrets(title, content);
  const newId = crypto.randomUUID();
  const at = now();
  tx((db) => {
    db.prepare(
      `INSERT INTO project_memory (id, workspace_id, kind, status, title, content, source, session_id, supersedes_id, importance, tags_json, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(newId, workspace.id, kind, title.slice(0, MAX_TITLE), content, String(data.source || actor).slice(0, 20),
      data.sessionId || previous.session_id, id, Number(data.importance) || previous.importance,
      JSON.stringify(cleanTags(data.tags ?? previous.tags)), at, at);
    db.prepare("UPDATE project_memory SET status='superseded', updated_at=? WHERE id=?").run(at, id);
  });
  appendJournal(workspace.id, 'memory.superseded', actor, { memory_id: id, new_memory_id: newId, title: title.slice(0, 120) });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'superseded', id, newId });
  return { previous: getMemory(workspace.id, id), current: getMemory(workspace.id, newId) };
}

export function deleteMemory(workspace, id, { actor = 'user' } = {}) {
  const memory = getMemory(workspace.id, id);
  getDb().prepare('DELETE FROM project_memory WHERE id = ?').run(id);
  appendJournal(workspace.id, 'memory.deleted', actor, { memory_id: id, kind: memory.kind, title: memory.title.slice(0, 120) });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'deleted', id });
  return { deleted: true, id };
}

/* -------------------------------- profile --------------------------------- */

export function getProfile(workspaceId) {
  const row = getDb().prepare("SELECT * FROM project_memory WHERE workspace_id=? AND kind='profile' AND status='active' ORDER BY updated_at DESC LIMIT 1").get(workspaceId);
  if (!row) return null;
  return { id: row.id, ...parseJson(row.content, {}), updated_at: row.updated_at };
}

export function detectStack(workspace) {
  const stack = [];
  const markers = [
    ['package.json', 'Node.js'], ['vite.config.ts', 'Vite'], ['server/index.js', 'Express'],
    ['android/app/src/main/AndroidManifest.xml', 'Android'], ['android/app/build.gradle', 'Gradle'],
    ['Cargo.toml', 'Rust'], ['go.mod', 'Go'], ['requirements.txt', 'Python'], ['pyproject.toml', 'Python'],
    ['pom.xml', 'Java/Maven'], ['index.html', 'Web'],
  ];
  for (const [file, label] of markers) {
    if (fs.existsSync(path.join(workspace.path, file)) && !stack.includes(label)) stack.push(label);
  }
  if (stack.length === 0) stack.push('Unknown');
  return stack;
}

export function setProfile(workspace, patch = {}, { actor = 'user' } = {}) {
  const current = getProfile(workspace.id);
  const merged = {
    stack: Array.isArray(patch.stack) ? patch.stack.map(String).slice(0, 20) : current?.stack || detectStack(workspace),
    architecture: patch.architecture != null ? String(patch.architecture).slice(0, 4000) : current?.architecture || '',
    repository: patch.repository != null ? String(patch.repository).slice(0, 300) : current?.repository || '',
    branch: patch.branch != null ? String(patch.branch).slice(0, 200) : current?.branch || '',
    notes: patch.notes != null ? String(patch.notes).slice(0, 4000) : current?.notes || '',
  };
  assertNoSecrets(merged.architecture, merged.repository, merged.branch, merged.notes);
  const content = JSON.stringify(merged);
  if (current) {
    getDb().prepare("UPDATE project_memory SET content=?, updated_at=? WHERE id=?").run(content, now(), current.id);
    appendJournal(workspace.id, 'memory.profile_updated', actor, { memory_id: current.id });
    emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'profile' });
    return getProfile(workspace.id);
  }
  const id = crypto.randomUUID();
  const at = now();
  getDb().prepare(
    `INSERT INTO project_memory (id, workspace_id, kind, status, title, content, source, importance, tags_json, created_at, updated_at)
     VALUES (?, ?, 'profile', 'active', 'Project profile', ?, ?, 3, '[]', ?, ?)`,
  ).run(id, workspace.id, content, actor, at, at);
  appendJournal(workspace.id, 'memory.added', actor, { memory_id: id, kind: 'profile', title: 'Project profile' });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'profile' });
  return getProfile(workspace.id);
}

export function ensureProfile(workspace) {
  return getProfile(workspace.id) || setProfile(workspace, {}, { actor: 'system' });
}

/* -------------------------------- snapshots -------------------------------- */

export function createSnapshot(workspace, { label, reason = 'manual' } = {}) {
  const db = getDb();
  const profile = getProfile(workspace.id);
  const memory = listMemory(workspace.id, { status: null, limit: 300 });
  const sessions = db.prepare(
    'SELECT id, title, goal, status, created_at, updated_at FROM sessions WHERE workspace_id=? ORDER BY updated_at DESC LIMIT 20',
  ).all(workspace.id);
  const tasks = db.prepare(
    `SELECT t.id, t.session_id, t.seq, t.title, t.status, t.attempts, t.error
     FROM tasks t JOIN sessions s ON s.id=t.session_id
     WHERE s.workspace_id=? AND t.status IN ('pending','running','awaiting_approval','interrupted','failed')
     ORDER BY t.seq ASC LIMIT 100`,
  ).all(workspace.id);
  const approvals = db.prepare(
    "SELECT id, session_id, action, status, requested_at FROM approvals WHERE workspace_id=? AND status='pending' ORDER BY requested_at DESC LIMIT 50",
  ).all(workspace.id);
  const journalHead = db.prepare('SELECT seq, hash FROM journal WHERE workspace_id=? ORDER BY seq DESC LIMIT 1').get(workspace.id);

  const payload = {
    version: 1,
    created_at: now(),
    project: { id: workspace.id, name: workspace.name, slug: workspace.slug, description: workspace.description, path: workspace.path },
    profile,
    memory,
    sessions,
    pending_tasks: tasks,
    pending_approvals: approvals,
    journal_head: journalHead || null,
  };
  const id = crypto.randomUUID();
  const at = now();
  db.prepare('INSERT INTO memory_snapshots (id, workspace_id, label, reason, memory_count, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, workspace.id, String(label || `snapshot ${at}`).slice(0, 200), String(reason).slice(0, 40), memory.length, JSON.stringify(payload), at);
  appendJournal(workspace.id, 'memory.snapshot', 'system', { snapshot_id: id, reason, memory_count: memory.length });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'snapshot', id });
  return { id, workspace_id: workspace.id, label: String(label || `snapshot ${at}`), reason, memory_count: memory.length, created_at: at };
}

export function listSnapshots(workspaceId, { limit = 50 } = {}) {
  return getDb().prepare('SELECT id, workspace_id, label, reason, memory_count, created_at FROM memory_snapshots WHERE workspace_id=? ORDER BY created_at DESC LIMIT ?')
    .all(workspaceId, Math.min(Math.max(Number(limit) || 50, 1), 200))
    .map((row) => ({ ...row, memory_count: Number(row.memory_count) }));
}

export function getSnapshot(workspaceId, id) {
  const row = getDb().prepare('SELECT * FROM memory_snapshots WHERE id=?').get(id);
  if (!row) throw new HttpError(404, 'Snapshot not found');
  if (row.workspace_id !== workspaceId) throw new HttpError(403, 'Snapshot belongs to another workspace');
  return { id: row.id, workspace_id: row.workspace_id, label: row.label, reason: row.reason, memory_count: Number(row.memory_count), created_at: row.created_at, payload: parseJson(row.payload_json, {}) };
}

export function restoreSnapshot(workspace, snapshotId, { actor = 'user' } = {}) {
  const snapshot = getSnapshot(workspace.id, snapshotId);
  if (!Array.isArray(snapshot.payload.memory)) throw new HttpError(422, 'Snapshot has no memory payload');
  // Never discard current memory silently: keep a pre-restore snapshot.
  const safety = createSnapshot(workspace, { label: `before restore ${snapshotId.slice(0, 8)}`, reason: 'pre_restore' });
  const db = getDb();
  tx((txDb) => {
    txDb.prepare('DELETE FROM project_memory WHERE workspace_id=?').run(workspace.id);
    const insert = txDb.prepare(
      `INSERT INTO project_memory (id, workspace_id, kind, status, title, content, source, session_id, supersedes_id, importance, tags_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of snapshot.payload.memory.slice(0, 300)) {
      insert.run(item.id, workspace.id, item.kind, item.status || 'active', String(item.title).slice(0, MAX_TITLE), String(item.content).slice(0, MAX_CONTENT),
        item.source || 'import', item.session_id || null, item.supersedes_id || null, Number(item.importance) || 2,
        JSON.stringify(Array.isArray(item.tags) ? item.tags : []), item.created_at || now(), item.updated_at || now());
    }
  });
  appendJournal(workspace.id, 'memory.restored', actor, { snapshot_id: snapshotId, memory_count: snapshot.memory_count, safety_snapshot_id: safety.id });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'restored', id: snapshotId });
  return { restored: snapshot.memory_count, safety_snapshot_id: safety.id, snapshot_id: snapshotId };
}

/* ------------------------------ export/import ------------------------------ */

export function exportMemory(workspace) {
  const db = getDb();
  const memory = listMemory(workspace.id, { status: null, limit: 300 });
  const snapshots = db.prepare('SELECT * FROM memory_snapshots WHERE workspace_id=? ORDER BY created_at DESC LIMIT 20').all(workspace.id)
    .map((row) => ({ id: row.id, label: row.label, reason: row.reason, memory_count: Number(row.memory_count), created_at: row.created_at, payload: parseJson(row.payload_json, {}) }));
  return {
    version: 1,
    exported_at: now(),
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug, description: workspace.description, path: workspace.path },
    profile: getProfile(workspace.id),
    memory,
    snapshots,
  };
}

export function importMemory(workspace, payload, { actor = 'user' } = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.memory)) throw new HttpError(400, 'Invalid memory export');
  if (payload.memory.length > 500) throw new HttpError(413, 'Too many memory entries');
  const safety = createSnapshot(workspace, { label: 'before import', reason: 'pre_import' });
  const db = getDb();
  tx((txDb) => {
    txDb.prepare('DELETE FROM project_memory WHERE workspace_id=?').run(workspace.id);
    const insert = txDb.prepare(
      `INSERT INTO project_memory (id, workspace_id, kind, status, title, content, source, session_id, supersedes_id, importance, tags_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of payload.memory) {
      if (!KINDS.includes(item.kind)) continue;
      assertNoSecrets(item.title, item.content);
      insert.run(crypto.randomUUID(), workspace.id, item.kind, STATUSES.includes(item.status) ? item.status : 'active',
        String(item.title || '').slice(0, MAX_TITLE), String(item.content || '').slice(0, MAX_CONTENT),
        'import', null, null, Number(item.importance) || 2, JSON.stringify(Array.isArray(item.tags) ? item.tags.slice(0, MAX_TAGS) : []),
        item.created_at || now(), item.updated_at || now());
    }
  });
  appendJournal(workspace.id, 'memory.imported', actor, { imported: payload.memory.length, safety_snapshot_id: safety.id });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'imported' });
  return { imported: payload.memory.length, safety_snapshot_id: safety.id };
}

export function deleteAllMemory(workspace, { confirm, purgeSnapshots = false, actor = 'user' } = {}) {
  if (confirm !== workspace.name) throw new HttpError(400, 'Confirmation must match the workspace name');
  const safety = purgeSnapshots ? null : createSnapshot(workspace, { label: 'before delete all', reason: 'pre_delete' });
  const db = getDb();
  tx((txDb) => {
    txDb.prepare('DELETE FROM project_memory WHERE workspace_id=?').run(workspace.id);
    if (purgeSnapshots) txDb.prepare('DELETE FROM memory_snapshots WHERE workspace_id=?').run(workspace.id);
  });
  appendJournal(workspace.id, 'memory.deleted_all', actor, { purged_snapshots: purgeSnapshots, safety_snapshot_id: safety?.id || null });
  emitWorkspaceEvent(workspace.id, 'memory.changed', { action: 'deleted_all' });
  return { deleted: true, purged_snapshots: purgeSnapshots, safety_snapshot_id: safety?.id || null };
}

/* ------------------------------- retrieval -------------------------------- */

/**
 * Compact durable context injected before planning/executing a prompt. Includes the project
 * profile, active memory (FTS-ranked around the prompt plus high-importance items), current run
 * progress and the last completed run summary.
 */
export function buildMemoryContext(workspace, { query = '', maxChars = 6000 } = {}) {
  const db = getDb();
  const profile = getProfile(workspace.id);
  const matched = query ? listMemory(workspace.id, { query, limit: 20 }) : [];
  const important = listMemory(workspace.id, { limit: 20 });
  const seen = new Set();
  const merged = [...matched, ...important].filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return item.kind !== 'profile';
  }).sort((a, b) => b.importance - a.importance).slice(0, 24);

  const active = db.prepare("SELECT * FROM sessions WHERE workspace_id=? AND status NOT IN ('completed','failed','cancelled') ORDER BY updated_at DESC LIMIT 1").get(workspace.id);
  const lastDone = db.prepare("SELECT * FROM sessions WHERE workspace_id=? AND status='completed' ORDER BY updated_at DESC LIMIT 1").get(workspace.id);

  const lines = ['## Durable project memory (KK Build)'];
  lines.push(`Project: ${workspace.name}${workspace.description ? ` — ${workspace.description}` : ''}`);
  lines.push(`Workspace: ${workspace.path}`);
  if (profile) {
    if (profile.stack?.length) lines.push(`Stack: ${profile.stack.join(', ')}`);
    if (profile.architecture) lines.push(`Architecture: ${String(profile.architecture).slice(0, 800)}`);
    if (profile.repository) lines.push(`Repository: ${profile.repository}${profile.branch ? ` (branch ${profile.branch})` : ''}`);
  }
  if (active) {
    const tasks = db.prepare('SELECT status, COUNT(*) AS count FROM tasks WHERE session_id=? GROUP BY status').all(active.id);
    const done = tasks.find((task) => task.status === 'completed')?.count || 0;
    const total = tasks.reduce((sum, task) => sum + Number(task.count), 0);
    const current = db.prepare("SELECT title FROM tasks WHERE session_id=? AND status='running' LIMIT 1").get(active.id);
    lines.push(`Active run: "${active.title}" [${active.status}] ${done}/${total} tasks${current ? ` · running: ${current.title}` : ''} (session ${active.id})`);
  }
  if (lastDone) {
    const summary = String(lastDone.report || '').split('\n').filter((line) => line.startsWith('- **Status:**') || line.startsWith('- **Goal:**')).join(' ');
    lines.push(`Last completed run: "${lastDone.title}"${summary ? ` (${summary.slice(0, 300)})` : ''}`);
  }

  const groups = { requirement: 'Requirements', decision: 'Decisions', constraint: 'Constraints', preference: 'Preferences', question: 'Open questions', blocker: 'Blockers', fact: 'Facts' };
  for (const [kind, heading] of Object.entries(groups)) {
    const items = merged.filter((item) => item.kind === kind);
    if (!items.length) continue;
    lines.push(`### ${heading}`);
    for (const item of items) {
      lines.push(`- [${item.status}] ${item.title}: ${String(item.content).replace(/\s+/g, ' ').slice(0, 500)}`);
    }
  }
  lines.push('Use this memory as established context. Do not ask the user to repeat it. If a new instruction conflicts with a recorded decision, record the superseding decision instead of guessing.');

  let text = lines.join('\n');
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n… (memory context truncated)`;
  return { text, memoryIds: merged.map((item) => item.id), matched: matched.length, included: merged.length };
}

/** Snapshot of what the Memory panel and the "Resumed Project" chip show. */
export function projectState(workspace, { git = null } = {}) {
  const db = getDb();
  const profile = getProfile(workspace.id);
  const active = db.prepare(
    `SELECT id, title, status, updated_at,
       (SELECT COUNT(*) FROM tasks t WHERE t.session_id=s.id) AS task_count,
       (SELECT COUNT(*) FROM tasks t WHERE t.session_id=s.id AND t.status='completed') AS task_done
     FROM sessions s WHERE s.workspace_id=? AND s.status NOT IN ('completed','failed','cancelled') ORDER BY s.updated_at DESC LIMIT 5`,
  ).all(workspace.id);
  const lastCompleted = db.prepare("SELECT id, title, updated_at FROM sessions WHERE workspace_id=? AND status='completed' ORDER BY updated_at DESC LIMIT 1").get(workspace.id);
  const lastSnapshot = db.prepare('SELECT id, label, reason, memory_count, created_at FROM memory_snapshots WHERE workspace_id=? ORDER BY created_at DESC LIMIT 1').get(workspace.id);
  const pendingTasks = db.prepare(
    `SELECT t.id, t.title, t.status FROM tasks t JOIN sessions s ON s.id=t.session_id
     WHERE s.workspace_id=? AND t.status IN ('pending','running','awaiting_approval','interrupted') ORDER BY t.seq LIMIT 20`,
  ).all(workspace.id);
  const pendingApprovals = db.prepare("SELECT COUNT(*) AS count FROM approvals WHERE workspace_id=? AND status='pending'").get(workspace.id);
  return {
    workspace: { id: workspace.id, name: workspace.name, description: workspace.description, path: workspace.path },
    profile,
    git,
    memory: summary(workspace.id),
    active_sessions: active,
    last_completed_session: lastCompleted || null,
    pending_tasks: pendingTasks,
    pending_approvals: Number(pendingApprovals.count),
    last_snapshot: lastSnapshot ? { ...lastSnapshot, memory_count: Number(lastSnapshot.memory_count) } : null,
  };
}
