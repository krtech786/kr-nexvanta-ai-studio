#!/usr/bin/env node
/**
 * Local performance check. Boots the real server on a throwaway data directory and measures the
 * operations a mobile client performs most. Thresholds are deliberately generous for phone-class
 * CPUs; a failure means something regressed badly, not that the machine is slow.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THRESHOLDS = {
  health_p95_ms: 100,
  list_files_p95_ms: 250,
  file_write_p95_ms: 200,
  file_read_p95_ms: 120,
  journal_p95_ms: 200,
  concurrent_20_ms: 1500,
  checkpoint_ms: 2500,
  journal_verify_ms: 2000,
  agent_run_ms: 30_000,
};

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
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { const res = await fetch(url); if (res.ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not become healthy at ${url}`);
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return { n: samples.length, mean: Math.round(mean * 10) / 10, p50: Math.round(at(0.5) * 10) / 10, p95: Math.round(at(0.95) * 10) / 10, max: Math.round(sorted[sorted.length - 1] * 10) / 10 };
}

async function timed(fn) {
  const started = performance.now();
  await fn();
  return performance.now() - started;
}

async function main() {
  console.log('KR Nexvanta AI Studio — local performance check\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-perf-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}/api`;
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, NEXVANTA_PORT: String(port), NEXVANTA_HOST: '127.0.0.1', NEXVANTA_DATA_DIR: dataDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr.on('data', (d) => { stderr += d; });

  const metrics = {};
  try {
    await waitFor(`${base}/health`);

    const workspaceRes = await fetch(`${base}/workspaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Perf ${Date.now()}` }),
    });
    const workspace = await workspaceRes.json();
    if (!workspace.id) throw new Error(`workspace creation failed: ${JSON.stringify(workspace)}`);
    const wsBase = `${base}/workspaces/${workspace.id}`;

    const health = [];
    for (let i = 0; i < 100; i += 1) health.push(await timed(async () => { await fetch(`${base}/health`); }));
    metrics.health = stats(health);

    const list = [];
    for (let i = 0; i < 50; i += 1) list.push(await timed(async () => { await fetch(`${wsBase}/files?dir=.&depth=4`); }));
    metrics.list_files = stats(list);

    const writes = [];
    for (let i = 0; i < 60; i += 1) {
      writes.push(await timed(async () => {
        await fetch(`${wsBase}/file`, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: `perf/file-${i}.txt`, content: `line ${i}\n`.repeat(20) }),
        });
      }));
    }
    metrics.file_write = stats(writes);

    const reads = [];
    for (let i = 0; i < 60; i += 1) reads.push(await timed(async () => { await fetch(`${wsBase}/file?path=perf/file-${i}.txt`); }));
    metrics.file_read = stats(reads);

    const journal = [];
    for (let i = 0; i < 40; i += 1) journal.push(await timed(async () => { await fetch(`${wsBase}/journal?after=0&limit=200`); }));
    metrics.journal = stats(journal);

    const concurrent = await timed(() => Promise.all(Array.from({ length: 20 }, (_, i) => fetch(`${wsBase}/file`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `perf/concurrent-${i}.txt`, content: 'x'.repeat(2048) }),
    }))));
    metrics.concurrent_20 = concurrent;

    metrics.checkpoint_ms = await timed(async () => {
      const res = await fetch(`${wsBase}/checkpoints`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'perf' }),
      });
      if (!res.ok) throw new Error(`checkpoint failed: HTTP ${res.status}`);
    });

    metrics.journal_verify_ms = await timed(async () => {
      const res = await fetch(`${wsBase}/journal/verify`);
      const body = await res.json();
      if (!body.ok) throw new Error('journal verification failed');
    });

    const sessionRes = await fetch(`${wsBase}/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Create project notes for the launch checklist' }),
    });
    const session = await sessionRes.json();
    metrics.agent_run_ms = await timed(async () => {
      for (let i = 0; i < 240; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        const current = await (await fetch(`${base}/sessions/${session.id}`)).json();
        if (current.status === 'completed') return;
        if (['failed', 'interrupted'].includes(current.status)) throw new Error(`agent ended ${current.status}: ${current.error || ''}`);
      }
      throw new Error('agent run timed out');
    });
  } catch (err) {
    console.error(`Performance check failed to execute: ${err.message}`);
    if (stderr) console.error(stderr.split('\n').slice(-10).join('\n'));
    process.exitCode = 1;
    return;
  } finally {
    if (server.exitCode === null) {
      server.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 400));
    }
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }

  const agentStats = { mean: Math.round(metrics.agent_run_ms * 10) / 10, p50: Math.round(metrics.agent_run_ms * 10) / 10, p95: Math.round(metrics.agent_run_ms * 10) / 10, max: Math.round(metrics.agent_run_ms * 10) / 10 };
  const checks = [
    ['health', metrics.health, THRESHOLDS.health_p95_ms],
    ['list_files', metrics.list_files, THRESHOLDS.list_files_p95_ms],
    ['file_write', metrics.file_write, THRESHOLDS.file_write_p95_ms],
    ['file_read', metrics.file_read, THRESHOLDS.file_read_p95_ms],
    ['journal', metrics.journal, THRESHOLDS.journal_p95_ms],
    ['concurrent_20', { mean: Math.round(metrics.concurrent_20 * 10) / 10, p50: Math.round(metrics.concurrent_20 * 10) / 10, p95: Math.round(metrics.concurrent_20 * 10) / 10, max: Math.round(metrics.concurrent_20 * 10) / 10 }, THRESHOLDS.concurrent_20_ms],
    ['checkpoint', { mean: Math.round(metrics.checkpoint_ms * 10) / 10, p50: Math.round(metrics.checkpoint_ms * 10) / 10, p95: Math.round(metrics.checkpoint_ms * 10) / 10, max: Math.round(metrics.checkpoint_ms * 10) / 10 }, THRESHOLDS.checkpoint_ms],
    ['journal_verify', { mean: Math.round(metrics.journal_verify_ms * 10) / 10, p50: Math.round(metrics.journal_verify_ms * 10) / 10, p95: Math.round(metrics.journal_verify_ms * 10) / 10, max: Math.round(metrics.journal_verify_ms * 10) / 10 }, THRESHOLDS.journal_verify_ms],
    ['agent_run', agentStats, THRESHOLDS.agent_run_ms],
  ];

  console.log('| Operation | mean | p50 | p95 | max | budget | result |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  let failed = 0;
  for (const [name, sample, budget] of checks) {
    const s = sample;
    const ok = s.p95 <= budget;
    if (!ok) failed += 1;
    console.log(`| ${name} | ${s.mean}ms | ${s.p50}ms | ${s.p95}ms | ${s.max}ms | ${budget}ms | ${ok ? 'PASS' : 'FAIL'} |`);
  }

  const summary = [
    '# Performance evidence',
    '',
    `Measured by \`pnpm test:perf\` on ${new Date().toISOString()} with Node ${process.version} on ${process.platform}/${process.arch}.`,
    'These are local loopback measurements on the machine that ran the check; they are not claims about a specific phone model.',
    '',
    '| Operation | mean | p50 | p95 | max | budget | result |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...checks.map(([name, sample, budget]) => {
      const s = typeof sample === 'number' ? { mean: sample, p50: sample, p95: sample, max: sample } : sample;
      return `| ${name} | ${s.mean}ms | ${s.p50}ms | ${s.p95}ms | ${s.max}ms | ${budget}ms | ${s.p95 <= budget ? 'PASS' : 'FAIL'} |`;
    }),
    '',
    `Result: **${failed === 0 ? 'all budgets met' : `${failed} budget(s) exceeded`}**.`,
    '',
  ];
  fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'docs', 'PERF.md'), `${summary.join('\n')}\n`);
  console.log(`\nWrote docs/PERF.md · ${failed === 0 ? 'all budgets met' : `${failed} budget(s) exceeded`}`);
  if (failed) process.exitCode = 1;
}

main();
