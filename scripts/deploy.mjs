#!/usr/bin/env node
/**
 * Deployment gate. This script never claims a deployment succeeded unless it can independently
 * prove it: after the deploy command finishes it polls the target's /api/health and compares the
 * reported build_hash with the hash of the locally built dist/ directory. A mismatch is a failure.
 *
 * Required to do anything:
 *   NEXVANTA_DEPLOY_CONFIRM=deploy-development     explicit operator authorization
 *   NEXVANTA_DEPLOY_URL=https://studio.example     public base URL of the deployed service
 *   NEXVANTA_DEPLOY_TOKEN=...                      bearer token, only if bound beyond loopback
 *   NEXVANTA_DEPLOY_CMD="..."                      optional command that performs the upload/restart
 *
 * With no target configured the script exits 2 and states the blocker. It does not silently
 * pretend to deploy, and it never pushes to main.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(ROOT, 'dist');

function localBuildHash() {
  if (!fs.existsSync(dist)) return null;
  const hash = crypto.createHash('sha256');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) { hash.update(path.relative(dist, abs)); hash.update(fs.readFileSync(abs)); }
    }
  };
  try { walk(dist); return hash.digest('hex').slice(0, 24); } catch { return null; }
}

async function probe(url, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/api/health`, { headers, signal: controller.signal });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, body: await res.json() };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

function gate(condition, message) {
  if (!condition) {
    console.error(`BLOCKED: ${message}`);
    process.exit(2);
  }
}

async function main() {
  console.log('KR Nexvanta AI Studio — deployment gate\n');

  const confirm = process.env.NEXVANTA_DEPLOY_CONFIRM;
  const target = process.env.NEXVANTA_DEPLOY_URL;
  const token = process.env.NEXVANTA_DEPLOY_TOKEN;
  const command = process.env.NEXVANTA_DEPLOY_CMD;

  gate(confirm === 'deploy-development', 'set NEXVANTA_DEPLOY_CONFIRM=deploy-development to authorize a deployment.');
  gate(Boolean(target), 'no deployment infrastructure is configured. Set NEXVANTA_DEPLOY_URL to the real service URL. Nothing has been deployed.');
  gate(Boolean(command), 'no deploy mechanism is configured. Set NEXVANTA_DEPLOY_CMD to the upload/restart command. Nothing has been deployed.');

  const targetUrl = new URL(target);
  gate(['https:', 'http:'].includes(targetUrl.protocol), 'NEXVANTA_DEPLOY_URL must be an http(s) URL.');
  if (targetUrl.protocol === 'http:' && !['localhost', '127.0.0.1', '::1'].includes(targetUrl.hostname)) {
    gate(false, 'refusing to send a bearer token over plain HTTP to a non-loopback host.');
  }

  const branch = spawnSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  gate(branch === 'development', `deployments must come from the development branch (current: ${branch || 'detached'}).`);
  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  gate(dirty === '', 'working tree has uncommitted changes; commit them so the deployed build is reproducible.');

  console.log('Running full verification before deploy…');
  const verify = spawnSync(process.execPath, ['scripts/verify.mjs'], { cwd: ROOT, stdio: 'inherit', timeout: 600_000 });
  gate(verify.status === 0, 'verification failed; refusing to deploy.');

  const local = localBuildHash();
  gate(Boolean(local), 'dist/ is missing after build; refusing to deploy an unverifiable artifact.');
  console.log(`Local build hash: ${local}`);

  const before = await probe(target, token);
  if (before.ok) console.log(`Target reachable before deploy: build ${before.body.build_hash ?? 'unknown'}`);
  else console.log(`Target not reachable before deploy (${before.error}); the deploy command is expected to create it.`);

  console.log(`\nExecuting deploy command: ${command}\n`);
  const child = spawn('/bin/sh', ['-lc', command], { cwd: ROOT, stdio: 'inherit', env: process.env });
  const code = await new Promise((resolve) => child.on('exit', (c, s) => resolve(s ? 1 : c ?? 1)));
  gate(code === 0, `deploy command exited with ${code}. Deployment is not claimed.`);

  console.log('\nVerifying the deployed artifact independently…');
  const deadline = Date.now() + 90_000;
  let last;
  while (Date.now() < deadline) {
    last = await probe(target, token);
    if (last.ok && last.body.build_hash === local) {
      console.log(`VERIFIED: ${target}/api/health reports build_hash ${last.body.build_hash}, matching the local dist.`);
      console.log('Deployment succeeded and was independently verified.');
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }

  console.error(`FAILED: target did not report the local build hash within 90s.`);
  console.error(`  expected: ${local}`);
  console.error(`  observed: ${last?.ok ? last.body.build_hash ?? 'missing' : last?.error}`);
  console.error('The deploy command may have run, but deployment is NOT verified and must not be reported as successful.');
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
