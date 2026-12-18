import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { config, paths, ensureDataDirs } from '../config.js';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, slugify, assertWorkspaceRoot } from '../security.js';
import { WORKSPACE_UNAVAILABLE } from './intent.js';

const DEFAULT_SETTINGS = {
  allow_paid: false,
  auto_checkpoint: true,
  preview_entry: 'index.html',
  agent_mode: 'autonomous',
};

export function listWorkspaces() {
  const rows = getDb().prepare('SELECT * FROM workspaces ORDER BY updated_at DESC').all();
  return rows.map(hydrate);
}

export function getWorkspace(id) {
  const row = getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, WORKSPACE_UNAVAILABLE);
  return hydrate(row);
}

function hydrate(row) {
  return {
    id: row.id, name: row.name, slug: row.slug, path: row.path, description: row.description,
    status: row.status, settings: parseJson(row.settings_json, {}),
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

export function createWorkspace({ name, description = '', customPath, template = 'blank', settings = {} } = {}) {
  ensureDataDirs();
  const cleanName = String(name || '').trim();
  if (cleanName.length < 2 || cleanName.length > 80) throw new HttpError(400, 'Name must be 2-80 characters');
  const db = getDb();
  let slug = slugify(cleanName);
  let suffix = 1;
  while (db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(slug)) {
    suffix += 1;
    slug = `${slugify(cleanName)}-${suffix}`;
  }
  let root;
  if (customPath) {
    root = path.resolve(String(customPath));
    if (root === '/' || root === path.resolve(process.env.HOME || '/')) throw new HttpError(400, 'Refusing to use root or home as a workspace');
    if (db.prepare('SELECT 1 FROM workspaces WHERE path = ?').get(root)) throw new HttpError(409, 'A workspace already uses this path');
  } else {
    root = path.join(paths.projects, slug);
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, '.nexvanta'), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(path.join(root, '.gitignore'))) {
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\ndist/\n.nexvanta/\n.env\n*.log\n', 'utf8');
  }
  const id = crypto.randomUUID();
  const createdAt = now();
  const mergedSettings = { ...DEFAULT_SETTINGS, ...settings };
  db.prepare(
    `INSERT INTO workspaces (id, name, slug, path, description, status, settings_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  ).run(id, cleanName, slug, root, String(description || ''), JSON.stringify(mergedSettings), createdAt, createdAt);

  if (template === 'demo') seedDemo(root);
  initGit(root);
  appendJournal(id, 'workspace.created', 'user', { name: cleanName, path: root, template });
  emitWorkspaceEvent(id, 'workspace.created', { id });

  const ws = getWorkspace(id);
  return ws;
}

function initGit(root) {
  if (fs.existsSync(path.join(root, '.git'))) return;
  // Git is optional; workspace creation must not fail when it is unavailable.
  try {
    execFileSync('/bin/sh', ['-lc', 'git init -q && git add -A && git -c user.name="Nexvanta" -c user.email="nexvanta@local" commit -q -m "chore: workspace initialized"'], {
      cwd: root, timeout: 15_000, stdio: 'ignore',
    });
  } catch { /* no git, or nothing to commit */ }
}

function seedDemo(root) {
  const files = {
    'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KK Build</title>
  <link rel="stylesheet" href="styles.css" />
</head>
<body>
  <main>
    <p class="eyebrow">KK BUILD · AI STUDIO</p>
    <h1>Your studio is alive.</h1>
    <p>This workspace is a real project folder. Edit the files, run a command, or ask the agent to change it.</p>
    <button id="ping">Test the app shell</button>
    <p id="out" aria-live="polite"></p>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
    'styles.css': `:root { color-scheme: dark; --bg:#0b0e14; --fg:#e6edf7; --accent:#56f2c6; --muted:#8b98ab; }
* { box-sizing: border-box; }
body { margin:0; min-height:100vh; display:grid; place-items:center; background:radial-gradient(80% 80% at 20% 0%,#142033 0%,var(--bg) 65%); color:var(--fg); font:16px/1.6 system-ui,sans-serif; }
main { width:min(640px,90vw); padding:2rem; }
.eyebrow { letter-spacing:.22em; font-size:.72rem; color:var(--accent); }
h1 { font-size:clamp(2rem,8vw,3.4rem); line-height:1.05; margin:.4rem 0 1rem; }
button { background:var(--accent); color:#05201a; border:0; border-radius:10px; padding:.7rem 1.1rem; font-weight:700; }
#out { color:var(--muted); }
`,
    'app.js': `document.getElementById('ping').addEventListener('click', () => {
  document.getElementById('out').textContent = 'Shell OK — ' + new Date().toLocaleTimeString();
});
`,
    'README.md': `# KK Build Workspace

A tiny static app used to verify the editor, terminal, preview and agent loop.
`,
    'NOTES.md': `# Project memory

Durable notes live in the repository, not in model conversation memory.
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content, 'utf8');
  }
}

export function updateWorkspace(id, patch = {}) {
  const ws = getWorkspace(id);
  const db = getDb();
  const name = patch.name != null ? String(patch.name).trim() : ws.name;
  const description = patch.description != null ? String(patch.description) : ws.description;
  const status = patch.status != null ? String(patch.status) : ws.status;
  if (name.length < 2 || name.length > 80) throw new HttpError(400, 'Name must be 2-80 characters');
  if (!['active', 'archived'].includes(status)) throw new HttpError(400, 'Invalid status');
  const settings = patch.settings ? { ...ws.settings, ...patch.settings } : ws.settings;
  db.prepare('UPDATE workspaces SET name=?, description=?, status=?, settings_json=?, updated_at=? WHERE id=?')
    .run(name, description, status, JSON.stringify(settings), now(), id);
  appendJournal(id, 'workspace.updated', 'user', { fields: Object.keys(patch) });
  emitWorkspaceEvent(id, 'workspace.updated', { id });
  return getWorkspace(id);
}

export function deleteWorkspace(id, { confirm, purge = false } = {}) {
  const ws = getWorkspace(id);
  if (confirm !== ws.name) throw new HttpError(400, 'Confirmation must match the workspace name');
  // Validate every destructive precondition before unregistering, so a refusal changes nothing.
  let purgeRoot = null;
  if (purge) {
    const rootReal = assertWorkspaceRoot(ws.path);
    const projectsReal = fs.realpathSync(paths.projects);
    if (!rootReal.startsWith(projectsReal + path.sep)) {
      throw new HttpError(400, 'Refusing to purge a custom-path workspace; remove it manually');
    }
    purgeRoot = rootReal;
  }
  getDb().prepare('DELETE FROM workspaces WHERE id = ?').run(id);
  let purged = false;
  if (purgeRoot) {
    fs.rmSync(purgeRoot, { recursive: true, force: true });
    purged = true;
  }
  emitWorkspaceEvent(id, 'workspace.deleted', { id });
  return { deleted: true, purged };
}

export function bootstrapDefaultWorkspace() {
  if (listWorkspaces().length > 0) return null;
  return createWorkspace({
    name: 'KK Build',
    description: 'Starter workspace with a static app to verify editor, terminal, preview and agents.',
    template: 'demo',
  });
}

export { config };
