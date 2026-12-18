import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { ROOT, VERSION, config, paths } from '../config.js';
import { runCommand } from '../security.js';
import { masterKeySource } from './secrets.js';

let cachedBuildId = null;

export function engineVersion() {
  try {
    const file = path.join(ROOT, 'version.txt');
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim() || null;
  } catch { /* workspace dev layout has no version.txt */ }
  return null;
}

export function buildId() {
  if (process.env.NEXVANTA_BUILD_ID) return process.env.NEXVANTA_BUILD_ID;
  if (cachedBuildId) return cachedBuildId;
  try {
    cachedBuildId = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    cachedBuildId = `v${VERSION}`;
  }
  return cachedBuildId;
}

let cachedBuildHash = null;
let cachedBuildHashAt = 0;

export function buildHash() {
  const dist = path.join(ROOT, 'dist');
  if (!fs.existsSync(dist)) return null;
  if (cachedBuildHash && Date.now() - cachedBuildHashAt < 60_000) return cachedBuildHash;
  const hash = crypto.createHash('sha256');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) { hash.update(path.relative(dist, abs)); hash.update(fs.readFileSync(abs)); }
    }
  };
  try {
    walk(dist);
    cachedBuildHash = hash.digest('hex').slice(0, 24);
    cachedBuildHashAt = Date.now();
    return cachedBuildHash;
  } catch { return null; }
}

let cached = null;
let cachedAt = 0;

export async function systemInfo() {
  if (cached && Date.now() - cachedAt < 60_000) return cached;
  const probe = (cmd) => runCommand(cmd, { timeoutMs: 8000 });
  const [git, gh, ffprobe, java, adb, gradle] = await Promise.all([
    probe('git --version'), probe('gh --version'), probe('command -v ffprobe'),
    probe('command -v java && java -version 2>&1 | head -1'), probe('command -v adb'), probe('command -v gradle'),
  ]);
  const androidSdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || null;
  cached = {
    app: { version: VERSION, build: buildId(), build_hash: buildHash(), root: ROOT },
    runtime: { node: process.version, platform: process.platform, arch: process.arch, pid: process.pid, uptime_s: Math.round(process.uptime()) },
    data_dir: config.dataDir,
    security: {
      secrets_encryption: 'AES-256-GCM',
      master_key_source: masterKeySource(),
      hardware_backed_key: false,
      note: 'Android Keystore wrapping is not implemented; see docs/SECURITY.md.',
    },
    limits: {
      max_parallel: config.maxParallel, max_tool_steps: config.maxToolSteps,
      command_timeout_ms: config.commandTimeoutMs, max_upload_bytes: config.maxUploadBytes,
    },
    tools: {
      git: git.code === 0 ? git.stdout.trim() : null,
      gh: gh.code === 0 ? gh.stdout.split('\n')[0] : null,
      ffprobe: ffprobe.code === 0 ? ffprobe.stdout.trim() : null,
      java: java.code === 0 ? java.stdout.trim() : null,
      adb: adb.code === 0 ? adb.stdout.trim() : null,
      gradle: gradle.code === 0 ? gradle.stdout.trim() : null,
      android_sdk: androidSdk && fs.existsSync(androidSdk) ? androidSdk : null,
    },
    capabilities: {
      ANDROID_APK_BUILD: !!((androidSdk && fs.existsSync(androidSdk)) && java.code === 0),
      PLAYWRIGHT_BROWSER: fs.existsSync(path.join(ROOT, 'node_modules', 'playwright')),
      GIT: git.code === 0,
      GITHUB_CLI: gh.code === 0,
      FFMPEG: ffprobe.code === 0,
    },
    paths: { db: paths.db, projects: paths.projects },
  };
  cachedAt = Date.now();
  return cached;
}
