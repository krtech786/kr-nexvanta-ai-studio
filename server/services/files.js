import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, safeJoin, sha256 } from '../security.js';

const ALWAYS_SKIP = new Set(['.git', '.nexvanta', 'node_modules']);
const ROOT_SKIP = new Set(['dist', '.vite', 'coverage']);

export function listFiles(workspace, { dir = '.', depth = 4 } = {}) {
  const root = workspace.path;
  const start = safeJoin(root, dir);
  if (!fs.existsSync(start)) throw new HttpError(404, 'Directory not found');
  if (!fs.statSync(start).isDirectory()) throw new HttpError(400, 'Not a directory');
  const out = [];
  const maxDepth = Math.min(Math.max(Number(depth) || 4, 1), 8);
  walk(start, '', 0);
  function walk(absDir, relDir, level) {
    if (out.length >= config.maxFileTreeEntries) return;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const entry of entries) {
      if (out.length >= config.maxFileTreeEntries) break;
      if (ALWAYS_SKIP.has(entry.name)) continue;
      if (level === 0 && ROOT_SKIP.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        out.push({ path: rel, type: 'symlink', size: 0 });
        continue;
      }
      if (entry.isDirectory()) {
        out.push({ path: rel, type: 'dir', size: 0 });
        if (level + 1 < maxDepth) walk(abs, rel, level + 1);
      } else if (entry.isFile()) {
        let size = 0;
        try { size = fs.statSync(abs).size; } catch { /* raced */ }
        out.push({ path: rel, type: 'file', size });
      }
    }
  }
  return { dir, entries: out, truncated: out.length >= config.maxFileTreeEntries };
}

export function readWorkspaceFile(workspace, rel) {
  const abs = safeJoin(workspace.path, rel, { mustExist: true });
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new HttpError(400, 'Not a file');
  if (stat.size > config.maxReadBytes) throw new HttpError(413, `File exceeds ${config.maxReadBytes} bytes`);
  const buffer = fs.readFileSync(abs);
  if (buffer.includes(0)) throw new HttpError(415, 'Binary file preview is not supported');
  return { path: rel, content: buffer.toString('utf8'), size: stat.size, modified: stat.mtime.toISOString() };
}

export function writeWorkspaceFile(workspace, rel, content, actor = 'user') {
  if (typeof content !== 'string') throw new HttpError(400, 'Content must be a string');
  if (Buffer.byteLength(content) > config.maxReadBytes) throw new HttpError(413, 'File too large');
  const abs = safeJoin(workspace.path, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const existed = fs.existsSync(abs);
  fs.writeFileSync(abs, content, 'utf8');
  appendJournal(workspace.id, existed ? 'file.updated' : 'file.created', actor, {
    path: rel, bytes: Buffer.byteLength(content), sha256: sha256(content),
  });
  emitWorkspaceEvent(workspace.id, 'file.changed', { path: rel, action: existed ? 'updated' : 'created' });
  return { path: rel, size: Buffer.byteLength(content), created: !existed };
}

export function deleteWorkspaceFile(workspace, rel, actor = 'user') {
  const abs = safeJoin(workspace.path, rel, { mustExist: true });
  if (!fs.statSync(abs).isFile()) throw new HttpError(400, 'Only files can be deleted through the API');
  fs.unlinkSync(abs);
  appendJournal(workspace.id, 'file.deleted', actor, { path: rel });
  emitWorkspaceEvent(workspace.id, 'file.changed', { path: rel, action: 'deleted' });
  return { path: rel, deleted: true };
}

export function workspaceSummary(workspace, limit = 60) {
  const { entries } = listFiles(workspace, { depth: 3 });
  const files = entries.filter((e) => e.type === 'file').slice(0, limit).map((e) => e.path);
  return `Workspace: ${workspace.name}\nPath: ${workspace.path}\nFiles:\n${files.map((f) => `- ${f}`).join('\n') || '(empty)'}`;
}
