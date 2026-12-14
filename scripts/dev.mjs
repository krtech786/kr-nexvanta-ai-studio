#!/usr/bin/env node
/**
 * Development entrypoint: starts the API (watch mode) and the Vite dev server together.
 * The Vite server proxies /api and /preview to the API, so the UI and API share an origin.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error(`Node ${process.version} is too old. Nexvanta requires Node >= 22 (26 recommended).`);
  process.exit(1);
}

const children = [];
let shuttingDown = false;

function run(name, command, args, color) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '1' },
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  children.push(child);

  const prefix = `\x1b[${color}m[${name}]\x1b[0m`;
  const relay = (stream, target) => {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) target.write(`${prefix} ${line}\n`);
    });
  };
  relay(child.stdout, process.stdout);
  relay(child.stderr, process.stderr);

  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    console.error(`${prefix} exited (${signal || code}). Shutting down the other process.`);
    shutdown(code ?? 1);
  });
  child.on('error', (err) => {
    console.error(`${prefix} failed to start: ${err.message}`);
    shutdown(1);
  });
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 400).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log('\x1b[36mKR Nexvanta AI Studio — development mode\x1b[0m');
console.log('  UI:  http://127.0.0.1:5173');
console.log('  API: http://127.0.0.1:7777/api/health');
console.log('  Local-first: data is written under NEXVANTA_DATA_DIR (default ./data).\n');

run('api', node, ['--env-file-if-exists=.env', 'server/index.js'], '32');
run('web', node, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')], '35');
