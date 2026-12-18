#!/usr/bin/env node
/**
 * Builds the native Android shell APK without Gradle.
 *
 * Uses the Android SDK command-line tools that are actually available on this platform:
 *   aapt2, javac, d8, zipalign, apksigner, zip, keytool
 * plus android.jar from the official Android platform 35 archive (downloaded once, free).
 *
 * Output: android/app/build/outputs/apk/debug/app-debug.apk (debug-signed).
 * A release build needs the owner's own keystore; this script never creates or invents one.
 *
 * Exit codes: 0 built · 1 build error · 2 missing toolchain (with the exact missing list).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.join(ROOT, 'android');
const APP = path.join(ANDROID, 'app');
const SRC = path.join(APP, 'src', 'main');
const BUILD = path.join(APP, 'build');
const CACHE = path.join(ANDROID, '.cache');
const RUNTIME = path.join(ANDROID, 'runtime');
const KEYSTORE_DIR = path.join(ANDROID, '.keystore');
const SDK_JAR = process.env.ANDROID_JAR || path.join(CACHE, 'android.jar');
const PLATFORM_URL = process.env.ANDROID_PLATFORM_URL || 'https://dl.google.com/android/repository/platform-35_r01.zip';
const WITH_ENGINE = process.argv.includes('--with-engine') || process.env.NEXVANTA_EMBED_ENGINE === '1';

function tool(name) {
  const result = spawnSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function run(command, args, { cwd = ROOT, quiet = false } = {}) {
  if (!quiet) console.log(`  $ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 600_000 });
  if (result.status !== 0) {
    console.error(`${command} failed (exit ${result.status ?? result.signal})`);
    if (result.stdout) console.error(result.stdout.slice(-3000));
    if (result.stderr) console.error(result.stderr.slice(-3000));
    process.exit(1);
  }
  return result;
}

function walk(dir, extension, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, extension, out);
    else if (entry.name.endsWith(extension)) out.push(abs);
  }
  return out;
}

const TOOLS = ['aapt2', 'javac', 'd8', 'apksigner', 'zip', 'keytool', 'unzip'];
const missing = TOOLS.filter((name) => !tool(name));
if (missing.length) {
  console.error('Android build is blocked: missing tools');
  for (const name of missing) console.error(`  MISSING ${name}`);
  console.error('\nOn this Termux-style device:');
  console.error('  pkg install openjdk-21 aapt2 d8 apksigner');
  process.exit(2);
}
const hasZipalign = Boolean(tool('zipalign'));

if (WITH_ENGINE && !fs.existsSync(path.join(RUNTIME, 'manifest.json'))) {
  console.error('Standalone build requested, but the engine runtime is not staged.');
  console.error('Run: pnpm android:runtime');
  process.exit(2);
}

fs.mkdirSync(BUILD, { recursive: true });
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(KEYSTORE_DIR, { recursive: true });

/* ------------------------- android.jar (platform 35) ------------------------ */
if (!fs.existsSync(SDK_JAR)) {
  console.log(`android.jar not found; downloading the official platform archive:\n  ${PLATFORM_URL}`);
  const response = await fetch(PLATFORM_URL);
  if (!response.ok) {
    console.error(`Download failed: HTTP ${response.status}. Set ANDROID_JAR to an existing android.jar.`);
    process.exit(1);
  }
  const archive = path.join(CACHE, 'platform-35.zip');
  fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  fs.mkdirSync(path.join(CACHE, 'extract'), { recursive: true });
  run('unzip', ['-o', archive, 'android-35/android.jar', '-d', path.join(CACHE, 'extract')], { quiet: true });
  fs.copyFileSync(path.join(CACHE, 'extract', 'android-35', 'android.jar'), SDK_JAR);
  fs.rmSync(archive, { force: true });
  console.log(`  saved ${path.relative(ROOT, SDK_JAR)} (${Math.round(fs.statSync(SDK_JAR).size / 1024 / 1024)} MB)`);
}

/* --------------------------------- compile --------------------------------- */
const gen = path.join(BUILD, 'gen');
const classes = path.join(BUILD, 'classes');
const dex = path.join(BUILD, 'dex');
for (const dir of [gen, classes, dex]) fs.rmSync(dir, { recursive: true, force: true });
for (const dir of [gen, classes, dex]) fs.mkdirSync(dir, { recursive: true });

const compiled = path.join(BUILD, 'compiled.zip');
const unsigned = path.join(BUILD, 'unsigned.apk');
const aligned = path.join(BUILD, 'aligned.apk');
const signed = path.join(BUILD, 'app-debug.apk');
for (const file of [compiled, unsigned, aligned, signed]) fs.rmSync(file, { force: true });

console.log('[1/6] aapt2 compile');
run('aapt2', ['compile', '--dir', path.join(SRC, 'res'), '-o', compiled], { quiet: true });

console.log('[2/6] aapt2 link');
run('aapt2', [
  'link', '-o', unsigned, '--manifest', path.join(SRC, 'AndroidManifest.xml'),
  '-I', SDK_JAR, '--java', gen, '--min-sdk-version', '26', '--target-sdk-version', '35',
  '--auto-add-overlay', compiled,
], { quiet: true });

console.log('[3/6] javac');
const javaFiles = [
  ...walk(path.join(SRC, 'java'), '.java'),
  ...walk(gen, '.java'),
];
run('javac', ['--release', '11', '-cp', SDK_JAR, '-d', classes, ...javaFiles], { quiet: true });

console.log('[4/6] d8 → classes.dex');
const classFiles = walk(classes, '.class');
run('d8', ['--release', '--lib', SDK_JAR, '--min-api', '26', '--output', dex, ...classFiles], { quiet: true });

console.log('[5/6] package' + (hasZipalign ? ' + zipalign' : ''));
run('zip', ['-q', '-j', unsigned, 'classes.dex'], { cwd: dex, quiet: true });
if (WITH_ENGINE) {
  const runtime = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'manifest.json'), 'utf8'));
  console.log(`  embedding engine runtime: node ${(runtime.node.bytes / 1024 / 1024).toFixed(1)} MB + ${runtime.engine_files} engine files (${(runtime.runtime_bytes / 1024 / 1024).toFixed(1)} MB total)`);
  // cwd MUST be RUNTIME so zip stores entries as lib/<abi>/… and assets/engine/…,
  // which is exactly where Android extracts native libs and the app reads assets.
  run('zip', ['-q', '-r', unsigned, 'assets', 'lib'], { cwd: RUNTIME, quiet: true });
  // Fail fast: an incomplete standalone APK must never be produced silently.
  const listing = run('unzip', ['-l', unsigned], { cwd: ROOT, quiet: true }).stdout;
  if (!listing.includes('lib/arm64-v8a/libnodeexec.so')) {
    console.error('  ERROR: lib/arm64-v8a/libnodeexec.so missing from unsigned.apk after packaging');
    process.exit(1);
  }
  console.log('  verified: lib/arm64-v8a/libnodeexec.so present in unsigned.apk');
}
let signTarget = unsigned;
if (hasZipalign) {
  run('zipalign', ['-f', '4', unsigned, aligned], { quiet: true });
  signTarget = aligned;
} else {
  console.warn('  zipalign is not installed: producing an unaligned debug APK (installable; not Play-ready).');
}

console.log('[6/6] sign (debug keystore)');
const keystore = path.join(KEYSTORE_DIR, 'debug.keystore');
if (!fs.existsSync(keystore)) {
  run('keytool', [
    '-genkeypair', '-keystore', keystore, '-storepass', 'android', '-alias', 'androiddebugkey',
    '-keypass', 'android', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
    '-dname', 'CN=Android Debug,O=Android,C=US',
  ], { quiet: true });
}
run('apksigner', [
  'sign', '--ks', keystore, '--ks-key-alias', 'androiddebugkey',
  '--ks-pass', 'pass:android', '--key-pass', 'pass:android',
  '--out', signed, signTarget,
], { quiet: true });

const verify = run('apksigner', ['verify', '--verbose', '--print-certs', signed], { quiet: true });
const badging = run('aapt2', ['dump', 'badging', signed], { quiet: true });
if (WITH_ENGINE) {
  const signedListing = run('unzip', ['-l', signed], { cwd: ROOT, quiet: true }).stdout;
  const abiLibs = ['libnodeexec.so', 'libc++_shared.so', 'libicuuc.so.79', 'libicui18n.so.79'];
  const missingLibs = abiLibs.filter((so) => !signedListing.includes(`lib/arm64-v8a/${so}`));
  if (missingLibs.length) {
    console.error(`  ERROR: native runtime libraries missing from signed APK: ${missingLibs.join(', ')}`);
    process.exit(1);
  }
  console.log(`  verified: ${abiLibs.length} core native libs present in signed APK at lib/arm64-v8a/`);
}

const output = path.join(APP, 'build', 'outputs', 'apk', 'debug');
fs.mkdirSync(output, { recursive: true });
const finalApk = path.join(output, WITH_ENGINE ? 'app-standalone-debug.apk' : 'app-debug.apk');
if (fs.existsSync(finalApk)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(output, `${path.basename(finalApk, '.apk')}.before-${stamp}.apk`);
  fs.copyFileSync(finalApk, backup);
  console.log(`  backup: ${path.relative(ROOT, backup)}`);
}
fs.copyFileSync(signed, finalApk);

const packageLine = badging.stdout.split('\n').find((line) => line.startsWith('package:'));
console.log('\nAPK built' + (WITH_ENGINE ? ' (standalone engine included)' : ' (shell only)'));
console.log(`  path:   ${path.relative(ROOT, finalApk)}`);
console.log(`  size:   ${(fs.statSync(finalApk).size / 1024).toFixed(1)} KiB`);
console.log(`  badging: ${packageLine || 'see aapt2 dump badging'}`);
console.log(`  verify: ${verify.stdout.split('\n').find((line) => line.includes('Verified using')) || 'apksigner verify passed'}`);
console.log('\nThis is a debug-signed shell, not a release artifact. It was not installed on a device');
console.log('(no adb/device in this environment). A release APK requires your own keystore.');
