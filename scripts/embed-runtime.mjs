#!/usr/bin/env node
/**
 * Stages the standalone Android engine runtime into android/runtime/ (gitignored):
 *
 *   lib/arm64-v8a/libnodeexec.so   Android aarch64 Node executable
 *   lib/arm64-v8a/*.so            every shared library it needs (RUNPATH patched to $ORIGIN)
 *   assets/engine/server/         the studio server
 *   assets/engine/dist/           the built web UI
 *   assets/engine/node_modules/   production dependencies (Express closure)
 *   assets/engine/version.txt     extraction marker for the Android app
 *   manifest.json                 what was packaged, sizes and hashes
 *
 * Everything is free and local: the Node runtime comes from the installed Termux node,
 * libraries from the Termux prefix, and dependencies from the existing pnpm store/lockfile.
 *
 * Then build the standalone APK:  pnpm android:build:standalone
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'android', 'runtime');
const LIB_DIR = path.join(RUNTIME, 'lib', 'arm64-v8a');
const ENGINE = path.join(RUNTIME, 'assets', 'engine');
const PREFIX = process.env.PREFIX || '/data/data/ai.antigem/files/usr';
const SYSTEM_LIBS = new Set(['libc.so', 'libm.so', 'libdl.so', 'liblog.so', 'libandroid.so']);
const NODE = process.execPath;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 600_000, ...options });
  if (result.status !== 0) {
    console.error(`${command} ${args.join(' ')} failed (exit ${result.status})`);
    if (result.stdout) console.error(result.stdout.slice(-2000));
    if (result.stderr) console.error(result.stderr.slice(-2000));
    process.exit(1);
  }
  return result;
}

function needed(file) {
  try {
    const out = execFileSync('readelf', ['-d', file], { encoding: 'utf8' });
    return [...out.matchAll(/\(NEEDED\).*Shared library: \[([^\]]+)\]/g)].map((match) => match[1]);
  } catch {
    return [];
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const abs = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(abs) : fs.statSync(abs).size;
  }
  return total;
}

function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    count += entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1;
  }
  return count;
}

console.log('KR Nexvanta AI Studio — staging the standalone Android engine\n');
if (spawnSync('/bin/sh', ['-lc', 'command -v patchelf'], { encoding: 'utf8' }).status !== 0) {
  console.error('patchelf is required to make the bundled libraries self-contained: pkg install patchelf');
  process.exit(2);
}
fs.rmSync(RUNTIME, { recursive: true, force: true });
fs.mkdirSync(LIB_DIR, { recursive: true });
fs.mkdirSync(ENGINE, { recursive: true });

/* ------------------------------- node runtime ------------------------------ */
console.log(`[1/4] node runtime: ${NODE}`);
const nodeTarget = path.join(LIB_DIR, 'libnodeexec.so');
fs.copyFileSync(NODE, nodeTarget);
fs.chmodSync(nodeTarget, 0o755);
run('patchelf', ['--set-rpath', '$ORIGIN', nodeTarget]);

const libraries = [];
const queue = [nodeTarget];
const seen = new Set();
while (queue.length) {
  const file = queue.shift();
  for (const name of needed(file)) {
    if (seen.has(name) || SYSTEM_LIBS.has(name)) continue;
    seen.add(name);
    const source = path.join(PREFIX, 'lib', name);
    if (!fs.existsSync(source)) {
      console.error(`Missing shared library: ${name} (needed by ${path.basename(file)}) not found in ${PREFIX}/lib`);
      process.exit(2);
    }
    const target = path.join(LIB_DIR, name);
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o755);
    run('patchelf', ['--set-rpath', '$ORIGIN', target]);
    libraries.push(name);
    queue.push(target);
  }
}
console.log(`      bundled ${libraries.length} shared librar(ies)`);

// Prove the runtime works with no Termux environment at all.
const smokeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-engine-home-'));
const smoke = spawnSync(nodeTarget, ['-v'], {
  encoding: 'utf8',
  env: { PATH: '/system/bin', HOME: smokeHome, TMPDIR: smokeHome },
});
fs.rmSync(smokeHome, { recursive: true, force: true });
if (smoke.status !== 0) {
  console.error('The staged node runtime does not run standalone:');
  console.error(smoke.stderr || smoke.stdout);
  process.exit(1);
}
console.log(`      standalone check: ${(smoke.stdout || '').trim()} runs with an empty environment`);

/* ------------------------------ server bundle ------------------------------ */
console.log('[2/4] server code + built UI');
fs.cpSync(path.join(ROOT, 'server'), path.join(ENGINE, 'server'), {
  recursive: true,
  filter: (source) => !source.includes(`${path.sep}server${path.sep}test`) && !source.endsWith('.test.js'),
});
if (fs.existsSync(path.join(ROOT, 'dist'))) fs.cpSync(path.join(ROOT, 'dist'), path.join(ENGINE, 'dist'), { recursive: true });
const caBundle = path.join(ROOT, 'certs', 'cacert.pem');
if (!fs.existsSync(caBundle)) {
  console.error('Missing maintained CA bundle at certs/cacert.pem; refusing to stage a TLS-incapable runtime.');
  process.exit(1);
}
fs.mkdirSync(path.join(ENGINE, 'certs'), { recursive: true });
fs.copyFileSync(caBundle, path.join(ENGINE, 'certs', 'cacert.pem'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(ENGINE, 'package.json'), JSON.stringify({
  name: 'nexvanta-engine', version: pkg.version, private: true, type: 'module',
}, null, 2));

/* --------------------------- production deps ------------------------------- */
console.log('[3/4] production dependencies (offline, from the existing lockfile)');
const depsDir = path.join(RUNTIME, '.deps');
fs.mkdirSync(depsDir, { recursive: true });
for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
  fs.copyFileSync(path.join(ROOT, file), path.join(depsDir, file));
}
// APK assets cannot represent symlinks: install a flat, real-file node_modules.
fs.appendFileSync(path.join(depsDir, 'pnpm-workspace.yaml'), '\nnodeLinker: hoisted\n');
run('pnpm', ['install', '--prod', '--frozen-lockfile', '--offline', '--ignore-scripts'], { cwd: depsDir });
for (const unused of ['react', 'react-dom', 'scheduler', '.pnpm', '.bin', '.modules.yaml']) {
  fs.rmSync(path.join(depsDir, 'node_modules', unused), { recursive: true, force: true });
}
fs.cpSync(path.join(depsDir, 'node_modules'), path.join(ENGINE, 'node_modules'), { recursive: true });
fs.rmSync(depsDir, { recursive: true, force: true });

const head = spawnSync('git', ['-C', ROOT, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).stdout.trim() || 'nogit';
const version = `${pkg.version}-${head}-${Date.now()}`;
fs.writeFileSync(path.join(ENGINE, 'version.txt'), version);

/* --------------------------------- verify --------------------------------- */
console.log('[4/4] verifying the staged bundle boots');
const verifyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-engine-verify-'));
const expressCheck = spawnSync(nodeTarget, ['--input-type=module', '-e', "import('express').then(() => console.log('express ok'))"], {
  cwd: ENGINE,
  encoding: 'utf8',
  env: { PATH: '/system/bin', HOME: verifyHome, TMPDIR: verifyHome },
});
fs.rmSync(verifyHome, { recursive: true, force: true });
if (expressCheck.status !== 0) {
  console.error('Staged engine cannot load express:');
  console.error(expressCheck.stderr || expressCheck.stdout);
  process.exit(1);
}
console.log(`      ${(expressCheck.stdout || '').trim()}`);

// Build-time consistency: staged engine must be byte-identical to workspace sources for
// the agent/provider stack, and must contain the file-discovery implementation. Failing
// here prevents silently packaging stale Agent code into the standalone APK.
for (const rel of ['server/services/agent.js', 'server/services/intent.js', 'server/services/providers.js', 'server/services/model-catalog.js']) {
  const sourceHash = sha256(path.join(ROOT, rel));
  const stagedHash = sha256(path.join(ENGINE, rel));
  if (sourceHash !== stagedHash) {
    console.error(`Staged engine is stale for ${rel}: workspace ${sourceHash} != staged ${stagedHash}`);
    process.exit(1);
  }
}
{
  const agentCode = fs.readFileSync(path.join(ENGINE, 'server/services/agent.js'), 'utf8');
  const intentCode = fs.readFileSync(path.join(ENGINE, 'server/services/intent.js'), 'utf8');
  for (const needle of ['discoverFileTarget', 'file_written_or_modified', 'file_discovery_result']) {
    if (!agentCode.includes(needle) && !intentCode.includes(needle)) {
      console.error(`Staged engine is missing required marker: ${needle}`);
      process.exit(1);
    }
  }
  console.log('      consistency: staged agent/intent/providers match workspace sources');
}

const manifest = {
  version,
  agent_sha256: sha256(path.join(ENGINE, 'server/services/agent.js')),
  intent_sha256: sha256(path.join(ENGINE, 'server/services/intent.js')),
  staged_at: new Date().toISOString(),
  // path must point at the staged runtime node (libnodeexec.so), not the host node;
  // the recorded sha256/bytes already describe the staged file.
  node: { path: nodeTarget, version: process.version, sha256: sha256(nodeTarget), bytes: fs.statSync(nodeTarget).size },
  libraries: libraries.map((name) => ({ name, bytes: fs.statSync(path.join(LIB_DIR, name)).size })),
  engine_files: countFiles(ENGINE),
  engine_bytes: dirSize(ENGINE),
  runtime_bytes: dirSize(RUNTIME),
};
// runtime_bytes must count manifest.json itself (it lives under RUNTIME).
manifest.runtime_bytes = dirSize(RUNTIME);
let manifestText = JSON.stringify(manifest, null, 2) + '\n';
for (let attempt = 0; attempt < 3; attempt++) {
  fs.writeFileSync(path.join(RUNTIME, 'manifest.json'), manifestText);
  const total = dirSize(RUNTIME);
  if (total === manifest.runtime_bytes) break;
  manifest.runtime_bytes = total;
  manifestText = JSON.stringify(manifest, null, 2) + '\n';
}

console.log('\nRuntime staged');
console.log(`  dir:      ${path.relative(ROOT, RUNTIME)} (gitignored)`);
console.log(`  node:     ${(manifest.node.bytes / 1024 / 1024).toFixed(1)} MB · ${libraries.length} libs`);
console.log(`  engine:   ${(manifest.engine_bytes / 1024 / 1024).toFixed(1)} MB · ${manifest.engine_files} files`);
console.log(`  total:    ${(manifest.runtime_bytes / 1024 / 1024).toFixed(1)} MB`);
console.log('\nNext: pnpm android:build:standalone');
