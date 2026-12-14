#!/usr/bin/env node
/**
 * Android readiness check. Reports exactly what is present and what is missing for a native APK.
 * Exit codes: 0 = native build prerequisites satisfied, 1 = project problem, 2 = environment blocked.
 * The installable PWA is a separate, already-available delivery target.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function which(cmd) {
  const res = spawnSync('/bin/sh', ['-lc', `command -v ${cmd}`], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}

function version(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 });
  if (res.status !== 0) return null;
  const out = `${res.stdout || ''}${res.stderr || ''}`.trim();
  return out.split('\n').find((line) => line.trim()) || out;
}

function check(ok, label, detail) {
  console.log(`${ok ? '\x1b[32mREADY\x1b[0m ' : '\x1b[33mMISSING\x1b[0m'} ${label}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

console.log('KR Nexvanta AI Studio — Android readiness\n');

console.log('PWA shell (works today):');
const manifest = fs.existsSync(path.join(ROOT, 'public', 'manifest.webmanifest'));
const serviceWorker = fs.existsSync(path.join(ROOT, 'public', 'sw.js'));
const icons = ['public/icon.svg', 'public/icon-maskable.svg'].every((f) => fs.existsSync(path.join(ROOT, f)));
check(manifest, 'Web app manifest', 'public/manifest.webmanifest');
check(serviceWorker, 'Service worker', 'public/sw.js');
check(icons, 'Maskable + standard icons', 'public/icon*.svg');
check(fs.existsSync(path.join(ROOT, 'dist')), 'Production bundle', fs.existsSync(path.join(ROOT, 'dist')) ? 'dist/' : 'run pnpm build');

console.log('\nNative prerequisites (needed for a signed APK):');
const java = which('java');
const javaVersion = java ? version('java', ['-version']) : null;
const gradle = which('gradle');
const adb = which('adb');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || null;
const sdkExists = Boolean(sdk && fs.existsSync(sdk));
const capacitorConfig = fs.existsSync(path.join(ROOT, 'capacitor.config.json'));
const capacitorInstalled = fs.existsSync(path.join(ROOT, 'node_modules', '@capacitor', 'core'));

const ready = [
  check(Boolean(java), 'Java JDK', javaVersion || 'install a JDK 21'),
  check(Boolean(gradle), 'Gradle', gradle || 'usually provided by the Android Gradle plugin'),
  check(sdkExists, 'Android SDK', sdkExists ? sdk : 'set ANDROID_HOME to an installed SDK'),
  check(Boolean(adb), 'ADB', adb || 'platform-tools'),
  check(capacitorInstalled, 'Capacitor core', capacitorInstalled ? 'installed' : 'not installed'),
  check(capacitorConfig, 'Capacitor config', capacitorConfig ? 'capacitor.config.json' : 'see docs/ANDROID.md'),
];

console.log('\nDelivery status:');
console.log('  • Installable PWA: available now via the browser ("Add to Home screen").');
if (ready.every(Boolean)) {
  console.log('  • Native APK: prerequisites present. Follow docs/ANDROID.md to add the android/ project and build.');
  console.log('\nNative build is unblocked; this check does not itself build or sign an APK.');
  process.exit(0);
}
console.log('  • Native APK: BLOCKED by missing toolchain. No APK was built and none is claimed.');
console.log('\nThis is an environment limitation, not a code result. Install a JDK, Android SDK and platform-tools,');
console.log('then run pnpm android:check again. See docs/ANDROID.md for the exact steps.');
process.exit(2);
