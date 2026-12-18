#!/usr/bin/env node
/**
 * Android readiness check. Reports exactly what is present and what is missing for the native APK.
 * Exit codes: 0 = APK build prerequisites satisfied, 1 = project problem, 2 = environment blocked.
 * ADB/device is reported separately: it is needed to install, not to build.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tool(name) {
  const res = spawnSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}
function version(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 });
  if (res.status !== 0) return null;
  return `${res.stdout || ''}${res.stderr || ''}`.trim().split('\n').find((line) => line.trim()) || null;
}
function check(ok, label, detail) {
  console.log(`${ok ? '\x1b[32mREADY\x1b[0m ' : '\x1b[33mMISSING\x1b[0m'} ${label}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

console.log('KR Nexvanta AI Studio — Android readiness\n');

console.log('PWA shell:');
const manifest = fs.existsSync(path.join(ROOT, 'public', 'manifest.webmanifest'));
const serviceWorker = fs.existsSync(path.join(ROOT, 'public', 'sw.js'));
check(manifest, 'Web app manifest', 'public/manifest.webmanifest');
check(serviceWorker, 'Service worker', 'public/sw.js');
check(fs.existsSync(path.join(ROOT, 'dist')), 'Production bundle', fs.existsSync(path.join(ROOT, 'dist')) ? 'dist/' : 'run pnpm build');

console.log('\nNative APK build (pnpm android:build):');
const java = tool('java');
const javac = tool('javac');
const sdkJar = process.env.ANDROID_JAR || path.join(ROOT, 'android', '.cache', 'android.jar');
const apk = path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const javaOk = check(Boolean(java) && Boolean(javac), 'Java JDK', java ? version('java', ['-version']) || 'installed' : 'install openjdk-21');
const aapt2Ok = check(Boolean(tool('aapt2')), 'aapt2', tool('aapt2') || 'Android asset packaging');
const d8Ok = check(Boolean(tool('d8')), 'd8', tool('d8') || 'DEX compiler');
const apksignerOk = check(Boolean(tool('apksigner')), 'apksigner', tool('apksigner') || 'APK signing');
check(Boolean(tool('zipalign')), 'zipalign (optional)', tool('zipalign') || 'debug APKs install unaligned; Play requires it');
const sdkJarOk = check(fs.existsSync(sdkJar), 'android.jar (platform 35)', fs.existsSync(sdkJar) ? path.relative(ROOT, sdkJar) : 'downloaded automatically by pnpm android:build');
const buildReady = [javaOk, aapt2Ok, d8Ok, apksignerOk, sdkJarOk].every(Boolean);

console.log('\nStandalone engine (optional):');
const runtimeStaged = fs.existsSync(path.join(ROOT, 'android', 'runtime', 'manifest.json'));
check(runtimeStaged, 'Staged engine runtime', runtimeStaged ? 'android/runtime/ (gitignored)' : 'run pnpm android:runtime');
const standaloneApk = path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-standalone-debug.apk');
check(fs.existsSync(standaloneApk), 'Standalone APK',
  fs.existsSync(standaloneApk) ? `${(fs.statSync(standaloneApk).size / 1024 / 1024).toFixed(1)} MB` : 'run pnpm android:build:standalone');

console.log('\nDevice install (optional):');
const adb = tool('adb');
check(Boolean(adb), 'ADB', adb || 'platform-tools; needed only to install on a device');

console.log('\nBuilt artifact:');
if (fs.existsSync(apk)) {
  const stat = fs.statSync(apk);
  console.log(`  \x1b[32mPRESENT\x1b[0m ${path.relative(ROOT, apk)} (${(stat.size / 1024).toFixed(1)} KiB, built ${stat.mtime.toISOString()})`);
} else {
  console.log('  absent — no APK has been built yet in this checkout');
}

console.log('\nDelivery status:');
console.log('  • Installable PWA: available in a secure context now.');
if (buildReady) {
  console.log('  • Native APK: build prerequisites satisfied. Run `pnpm android:build`.');
  if (!adb) console.log('  • Install/launch on a device: still blocked without adb/platform-tools and a connected device.');
  process.exit(0);
}
console.log('  • Native APK: BLOCKED by missing tools above. No APK is claimed.');
console.log('\nOn this Termux-style device:');
console.log('  pkg install openjdk-21 aapt2 d8 apksigner');
console.log('Then: pnpm android:build && pnpm android:check');
console.log('See docs/ANDROID.md for the full pipeline and remaining limitations.');
process.exit(2);
