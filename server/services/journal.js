import crypto from 'node:crypto';
import { getDb, now, tx } from '../db.js';
import { stableStringify, redact } from '../security.js';
import { emitWorkspaceEvent } from '../events.js';

const GENESIS = '0'.repeat(64);

export function appendJournal(workspaceId, type, actor, payload = {}) {
  const cleanPayload = JSON.parse(redact(JSON.stringify(payload ?? {})));
  const payloadJson = stableStringify(cleanPayload);
  return tx((db) => {
    const last = db.prepare('SELECT seq, hash FROM journal WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1').get(workspaceId);
    const seq = (last ? Number(last.seq) : 0) + 1;
    const prevHash = last ? last.hash : GENESIS;
    const hash = crypto.createHash('sha256')
      .update(`${prevHash}|${type}|${actor}|${payloadJson}`)
      .digest('hex');
    const createdAt = now();
    const info = db.prepare(
      `INSERT INTO journal (workspace_id, seq, type, actor, payload_json, prev_hash, hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspaceId, seq, type, actor, payloadJson, prevHash, hash, createdAt);
    const record = {
      id: Number(info.lastInsertRowid), workspace_id: workspaceId, seq, type, actor,
      payload: cleanPayload, prev_hash: prevHash, hash, created_at: createdAt,
    };
    setImmediate(() => emitWorkspaceEvent(workspaceId, 'journal', { seq, type }));
    return record;
  });
}

export function listJournal(workspaceId, { after = 0, limit = 100, type } = {}) {
  const db = getDb();
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const rows = type
    ? db.prepare('SELECT * FROM journal WHERE workspace_id = ? AND seq > ? AND type = ? ORDER BY seq ASC LIMIT ?')
      .all(workspaceId, after, type, capped)
    : db.prepare('SELECT * FROM journal WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(workspaceId, after, capped);
  return rows.map(hydrate);
}

export function verifyJournal(workspaceId) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM journal WHERE workspace_id = ? ORDER BY seq ASC').all(workspaceId);
  let prev = GENESIS;
  let expectedSeq = 1;
  for (const row of rows) {
    if (Number(row.seq) !== expectedSeq) {
      return { ok: false, checked: rows.length, brokenAt: Number(row.seq), reason: `sequence gap: expected ${expectedSeq}` };
    }
    if (row.prev_hash !== prev) {
      return { ok: false, checked: rows.length, brokenAt: Number(row.seq), reason: 'prev_hash mismatch' };
    }
    const expected = crypto.createHash('sha256')
      .update(`${row.prev_hash}|${row.type}|${row.actor}|${row.payload_json}`)
      .digest('hex');
    if (expected !== row.hash) {
      return { ok: false, checked: rows.length, brokenAt: Number(row.seq), reason: 'hash mismatch (record modified)' };
    }
    prev = row.hash;
    expectedSeq += 1;
  }
  return { ok: true, checked: rows.length, head: prev };
}

function hydrate(row) {
  let payload = {};
  try { payload = JSON.parse(row.payload_json); } catch { payload = { raw: row.payload_json }; }
  return {
    id: Number(row.id), workspace_id: row.workspace_id, seq: Number(row.seq), type: row.type,
    actor: row.actor, payload, prev_hash: row.prev_hash, hash: row.hash, created_at: row.created_at,
  };
}

export { GENESIS };
