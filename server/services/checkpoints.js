import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths, config } from '../config.js';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, safeJoin, sha256 } from '../security.js';

const SKIP = new Set(['.git', '.nexvanta', 'node_modules', 'dist', '.vite', 'coverage']);

function walkFiles(root, { maxFiles = config.maxCheckpointFiles, maxBytes = config.maxCheckpointBytes } = {}) {
  const files = [];
  let total = 0;
  const visit = (absDir, relDir) => {
    if (files.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (SKIP.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { visit(abs, rel); continue; }
      if (!entry.isFile()) continue;
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (total + stat.size > maxBytes) continue;
      total += stat.size;
      files.push({ rel, abs, size: stat.size, sha256: sha256(fs.readFileSync(abs)) });
    }
  };
  visit(root, '');
  return { files, total, truncated: files.length >= maxFiles };
}

export function createCheckpoint(workspace, label = 'manual', actor = 'user') {
  const id = crypto.randomUUID();
  const dir = path.join(paths.checkpoints, id);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const { files, total, truncated } = walkFiles(workspace.path);
  for (const file of files) {
    const target = path.join(dir, 'files', file.rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file.abs, target);
  }
  const manifest = {
    files: files.map(({ rel, size, sha256 }) => ({ path: rel, size, sha256 })),
    total_bytes: total, truncated, created_at: now(),
  };
  getDb().prepare(
    `INSERT INTO checkpoints (id, workspace_id, label, kind, ref, manifest_json, file_count, total_bytes, created_at)
     VALUES (?, ?, ?, 'files', ?, ?, ?, ?, ?)`,
  ).run(id, workspace.id, String(label).slice(0, 120), dir, JSON.stringify(manifest), files.length, total, manifest.created_at);
  appendJournal(workspace.id, 'checkpoint.created', actor, { checkpoint_id: id, label, file_count: files.length, total_bytes: total, truncated });
  emitWorkspaceEvent(workspace.id, 'checkpoint.created', { id, label });
  return { ...manifest, id, label, workspace_id: workspace.id, file_count: files.length };
}

export function listCheckpoints(workspaceId) {
  return getDb().prepare('SELECT * FROM checkpoints WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId)
    .map((row) => ({
      id: row.id, label: row.label, kind: row.kind, file_count: Number(row.file_count),
      total_bytes: Number(row.total_bytes), created_at: row.created_at,
    }));
}

export function getCheckpoint(id) {
  const row = getDb().prepare('SELECT * FROM checkpoints WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Checkpoint not found');
  return { ...row, manifest: parseJson(row.manifest_json, { files: [] }) };
}

export function diffCheckpoint(checkpointId, workspace) {
  const row = getCheckpoint(checkpointId);
  if (row.workspace_id !== workspace.id) throw new HttpError(403, 'Checkpoint belongs to another workspace');
  const current = walkFiles(workspace.path);
  const oldMap = new Map(row.manifest.files.map((f) => [f.path, f]));
  const newMap = new Map(current.files.map((f) => [f.rel, f]));
  const added = [];
  const removed = [];
  const modified = [];
  for (const [rel, file] of newMap) {
    const old = oldMap.get(rel);
    if (!old) { added.push({ path: rel, size: file.size }); continue; }
    if (old.sha256 !== file.sha256) {
      const entry = { path: rel, old_size: old.size, size: file.size };
      if (old.size < 200_000 && file.size < 200_000) {
        entry.patch = lineDiff(
          fs.readFileSync(path.join(row.ref, 'files', rel), 'utf8'),
          fs.readFileSync(file.abs, 'utf8'),
          rel,
        );
      }
      modified.push(entry);
    }
  }
  for (const [rel, file] of oldMap) if (!newMap.has(rel)) removed.push({ path: rel, size: file.size });
  return { checkpoint: { id: row.id, label: row.label, created_at: row.created_at }, added, removed, modified, truncated: current.truncated };
}

export function restoreCheckpoint(checkpointId, workspace, actor = 'user') {
  const row = getCheckpoint(checkpointId);
  if (row.workspace_id !== workspace.id) throw new HttpError(403, 'Checkpoint belongs to another workspace');
  const safety = createCheckpoint(workspace, `pre-restore ${row.label}`.slice(0, 120), actor);
  const manifestPaths = new Set(row.manifest.files.map((f) => f.path));
  const current = walkFiles(workspace.path);
  for (const file of current.files) {
    if (!manifestPaths.has(file.rel)) {
      try { fs.unlinkSync(file.abs); } catch { /* ignore */ }
    }
  }
  for (const file of row.manifest.files) {
    const target = safeJoin(workspace.path, file.path);
    const source = path.join(row.ref, 'files', file.path);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  appendJournal(workspace.id, 'checkpoint.restored', actor, {
    checkpoint_id: row.id, label: row.label, safety_checkpoint_id: safety.id, files: row.manifest.files.length,
  });
  emitWorkspaceEvent(workspace.id, 'checkpoint.restored', { id: row.id });
  return { restored: row.id, safety_checkpoint_id: safety.id, files: row.manifest.files.length };
}

/** Compact line diff: common prefix/suffix with removed/added middle. */
export function lineDiff(oldText, newText, filename = 'file') {
  const a = String(oldText).replace(/\r\n/g, '\n').split('\n');
  const b = String(newText).replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA -= 1; endB -= 1; }
  let oldStart = Math.max(0, start - 3);
  let newStart = Math.max(0, start - 3);
  const contextBefore = a.slice(oldStart, start);
  const removed = a.slice(start, endA + 1);
  const added = b.slice(start, endB + 1);
  const contextAfter = a.slice(endA + 1, Math.min(a.length, endA + 4));
  const out = [`--- a/${filename}`, `+++ b/${filename}`, `@@ -${oldStart + 1},${removed.length + contextBefore.length + contextAfter.length} +${newStart + 1},${added.length + contextBefore.length + contextAfter.length} @@`];
  for (const line of contextBefore) out.push(` ${line}`);
  for (const line of removed) out.push(`-${line}`);
  for (const line of added) out.push(`+${line}`);
  for (const line of contextAfter) out.push(` ${line}`);
  if (removed.length === 0 && added.length === 0) out.push(' (no textual change)');
  return out.join('\n');
}
