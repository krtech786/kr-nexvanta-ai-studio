import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const env = process.env;

export const config = {
  host: env.NEXVANTA_HOST || '127.0.0.1',
  port: Number(env.NEXVANTA_PORT || 7777),
  dataDir: path.resolve(env.NEXVANTA_DATA_DIR || path.join(ROOT, 'data')),
  devOrigins: (env.NEXVANTA_DEV_ORIGINS || 'http://127.0.0.1:5173,http://localhost:5173')
    .split(',').map((s) => s.trim()).filter(Boolean),
  authToken: env.NEXVANTA_AUTH_TOKEN || '',
  maxParallel: clampInt(env.NEXVANTA_MAX_PARALLEL, 3, 1, 8),
  maxToolSteps: clampInt(env.NEXVANTA_MAX_TOOL_STEPS, 8, 1, 24),
  commandTimeoutMs: clampInt(env.NEXVANTA_COMMAND_TIMEOUT_MS, 30_000, 1_000, 300_000),
  allowLocalProviders: env.NEXVANTA_ALLOW_LOCAL_PROVIDERS !== 'false',
  maxUploadBytes: 50 * 1024 * 1024,
  maxReadBytes: 1 * 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxFileTreeEntries: 2000,
  maxCheckpointBytes: 64 * 1024 * 1024,
  maxCheckpointFiles: 4000,
};

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export const paths = {
  db: path.join(config.dataDir, 'nexvanta.db'),
  projects: path.join(config.dataDir, 'projects'),
  checkpoints: path.join(config.dataDir, 'checkpoints'),
  inputs: path.join(config.dataDir, 'inputs'),
  masterKey: path.join(config.dataDir, 'master.key'),
  accessToken: path.join(config.dataDir, 'access-token'),
};

export function ensureDataDirs() {
  for (const dir of [config.dataDir, paths.projects, paths.checkpoints, paths.inputs]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function ensureAccessToken() {
  ensureDataDirs();
  if (fs.existsSync(paths.accessToken)) {
    return fs.readFileSync(paths.accessToken, 'utf8').trim();
  }
  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(paths.accessToken, token + '\n', { mode: 0o600 });
  return token;
}

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function runtimeEnvLabel() {
  return `${process.platform}/${process.arch} node ${process.version}`;
}
