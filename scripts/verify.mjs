#!/usr/bin/env node
/**
 * End-to-end verification gate. Runs the test suite, builds the PWA, boots the real server with a
 * throwaway data directory, and exercises the HTTP API. Every claim printed here comes from an
 * executed command or HTTP response, not from assumptions.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
let failed = false;

function step(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed = true;
}

function run(label, command, args, opts = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: opts.timeout ?? 300_000,
    env: { ...process.env, ...(opts.env || {}) },
  });
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim().split('\n').slice(-12).join('\n');
    step(label, false, `exit ${result.status ?? result.signal}\n${output}`);
    return false;
  }
  step(label, true);
  return result;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs = 25_000) {
  const began = Date.now();
  let lastError;
  while (Date.now() - began < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError?.message || 'no response'}`);
}

async function main() {
  console.log('\x1b[36mKR Nexvanta AI Studio — verification\x1b[0m\n');

  const major = Number(process.versions.node.split('.')[0]);
  step('Node version >= 22', major >= 22, process.version);

  for (const file of ['package.json', 'index.html', 'vite.config.ts', 'server/index.js', 'server/app.js', 'docs/COMPLETION.md']) {
    step(`Required file: ${file}`, fs.existsSync(path.join(ROOT, file)));
  }

  if (fs.existsSync(path.join(ROOT, '.git'))) {
    const branch = spawnSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
    step('Git branch is development', branch === 'development', branch || '(detached)');
    const refs = spawnSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'], { cwd: ROOT, encoding: 'utf8' }).stdout;
    step('No main branch exists', !/\bmain\b/.test(refs), 'local and origin refs');
  } else {
    step('Git repository present', false, 'verify must run inside the project repository');
  }

  run('Backend test suite', process.execPath, ['--test', '--test-reporter=spec', ...fs.readdirSync(path.join(ROOT, 'server/test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('server/test', f))]);
  run('TypeScript typecheck', 'npm', ['run', 'typecheck']);
  run('Production build', 'npm', ['run', 'build']);

  const dist = path.join(ROOT, 'dist');
  step('Build output exists', fs.existsSync(path.join(dist, 'index.html')) && fs.existsSync(path.join(dist, 'sw.js')));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-verify-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let server;
  let workspaceId;
  try {
    server = spawn(process.execPath, ['server/index.js'], {
      cwd: ROOT,
      env: { ...process.env, NEXVANTA_PORT: String(port), NEXVANTA_HOST: '127.0.0.1', NEXVANTA_DATA_DIR: dataDir, NEXVANTA_MASTER_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    server.stdout.on('data', (d) => { logs += d; });
    server.stderr.on('data', (d) => { logs += d; });

    const health = await (await waitFor(`${base}/api/health`)).json();
    step('Server boots and reports healthy', health.ok === true, `v${health.version} · build ${health.build}`);
    step('Build hash is exposed for deploy verification', typeof health.build_hash === 'string' && health.build_hash.length >= 12, health.build_hash || 'missing');

    const html = await (await waitFor(`${base}/`)).text();
    step('Web UI is served from dist', html.includes('<div id="root">') || html.includes('id="root"'));

    const system = await (await fetch(`${base}/api/system`)).json();
    step('System info enumerates capabilities', typeof system.capabilities === 'object' && system.capabilities.GIT === true);

    const created = await fetch(`${base}/api/workspaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Verify ${Date.now()}`, template: 'demo' }),
    });
    const workspace = await created.json();
    step('Workspace creation', created.ok && !!workspace.id, workspace.name || workspace.error);
    workspaceId = workspace.id;

    const write = await fetch(`${base}/api/workspaces/${workspaceId}/file`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'verify.txt', content: 'verified\n' }),
    });
    step('File write inside sandbox', write.ok);

    const read = await (await fetch(`${base}/api/workspaces/${workspaceId}/file?path=verify.txt`)).json();
    step('File read round-trip', read.content === 'verified\n');

    const traversal = await fetch(`${base}/api/workspaces/${workspaceId}/file?path=${encodeURIComponent('../nexvanta.db')}`);
    step('Sandbox rejects traversal', traversal.status === 400, `HTTP ${traversal.status}`);

    const checkpoint = await fetch(`${base}/api/workspaces/${workspaceId}/checkpoints`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'verify checkpoint' }),
    });
    step('Checkpoint creation', checkpoint.ok);

    const verifyJournal = await (await fetch(`${base}/api/workspaces/${workspaceId}/journal/verify`)).json();
    step('Journal hash chain verifies', verifyJournal.ok === true, `${verifyJournal.checked} entries`);

    const sessionRes = await fetch(`${base}/api/workspaces/${workspaceId}/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Create project notes for the launch checklist' }),
    });
    const session = await sessionRes.json();
    step('Agent session starts', sessionRes.ok && !!session.id);

    let finished = null;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      const current = await (await fetch(`${base}/api/sessions/${session.id}`)).json();
      if (['completed', 'failed', 'awaiting_approval', 'interrupted'].includes(current.status)) { finished = current; break; }
    }
    step('Agent run reaches a terminal state', finished?.status === 'completed', finished?.status || 'timeout');
    step('Agent wrote its report', !!finished?.report);

    const notes = await fetch(`${base}/api/workspaces/${workspaceId}/file?path=NOTES.md`);
    step('Agent wrote NOTES.md to disk', notes.ok, `HTTP ${notes.status}`);

    const preview = await fetch(`${base}/preview/${workspaceId}/index.html`);
    step('Preview server responds', preview.status === 200 || preview.status === 404, `HTTP ${preview.status}`);

    step('Server produced no crash output', !/unhandled|UnhandledPromiseRejection|EADDRINUSE/.test(logs));
  } catch (err) {
    step('Smoke test', false, err.message);
  } finally {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 500));
    }
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }

  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed.`);
  if (failed) {
    console.error('\x1b[31mVerification failed.\x1b[0m');
    process.exit(1);
  }
  console.log('\x1b[32mVerification passed.\x1b[0m');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
