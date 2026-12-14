import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config } from './config.js';

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export class ApprovalRequired extends Error {
  constructor(action, payload) {
    super(`Approval required for ${action}`);
    this.action = action;
    this.payload = payload || {};
  }
}

const INTERNAL_NAMES = new Set(['.git', '.nexvanta']);

export function canonicalRoot(root) {
  const real = fs.realpathSync(root);
  return real;
}

function isInternalRelative(rel) {
  return rel.split(/[\\/]+/).some((part) => INTERNAL_NAMES.has(part));
}

/**
 * Resolve a workspace-relative path, rejecting traversal, absolute paths,
 * symlink escapes and internal control directories (.git/.nexvanta).
 */
export function safeJoin(root, relative, { allowInternal = false, mustExist = false } = {}) {
  if (typeof relative !== 'string' || relative.length === 0) relative = '.';
  if (relative.includes('\0')) throw new HttpError(400, 'Invalid path');
  if (path.isAbsolute(relative)) throw new HttpError(400, 'Path must be workspace-relative');
  const rootReal = canonicalRoot(root);
  const target = path.resolve(rootReal, relative);
  let probe = target;
  // Resolve the nearest existing ancestor so symlinks cannot escape.
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const probeReal = fs.realpathSync(probe);
  const relFromRoot = path.relative(rootReal, probeReal);
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new HttpError(400, 'Path escapes the workspace');
  }
  const relTarget = path.relative(rootReal, target);
  if (!allowInternal && isInternalRelative(relTarget)) {
    throw new HttpError(403, 'Internal workspace files are not accessible');
  }
  if (mustExist && !fs.existsSync(target)) throw new HttpError(404, 'File not found');
  return target;
}

export function assertWorkspaceRoot(root) {
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new HttpError(400, 'Workspace directory does not exist');
  }
  return canonicalRoot(root);
}

const PRIVATE_V4 = [
  /^10\./, /^127\./, /^169\.254\./, /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];
const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'metadata', 'instance-data']);

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    if (PRIVATE_V4.some((re) => re.test(address))) return true;
    return false;
  }
  if (family === 6) {
    const a = address.toLowerCase();
    return a === '::1' || a === '::' || a.startsWith('fe80:') || a.startsWith('fc') || a.startsWith('fd') ||
      a.startsWith('::ffff:127.') || a.startsWith('::ffff:10.') || a.startsWith('::ffff:192.168.');
  }
  return false;
}

export async function assertPublicUrl(raw, { allowLocal = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw new HttpError(400, 'Invalid URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Only http(s) URLs are allowed');
  if (url.username || url.password) throw new HttpError(400, 'Credentials in URLs are not allowed');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.has(host)) {
    if (!allowLocal) throw new HttpError(403, 'Local/private addresses are blocked');
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host) && !allowLocal) throw new HttpError(403, 'Local/private addresses are blocked');
    return url;
  }
  let resolved;
  try {
    resolved = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new HttpError(400, 'Host could not be resolved');
  }
  if (!allowLocal && resolved.some((entry) => isPrivateAddress(entry.address))) {
    throw new HttpError(403, 'Host resolves to a private address');
  }
  return url;
}

export async function fetchLimited(rawUrl, { maxBytes = 512 * 1024, timeoutMs = 15_000, allowLocal = false, headers = {} } = {}) {
  const url = await assertPublicUrl(rawUrl, { allowLocal });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'NexvantaStudio/0.1 (+local)', accept: '*/*', ...headers },
    });
    if (res.url && res.url !== url.href) {
      // Re-validate the final hop after redirects.
      await assertPublicUrl(res.url, { allowLocal });
    }
    if (!res.ok) throw new HttpError(502, `Upstream returned ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) throw new HttpError(413, `Response exceeds ${maxBytes} bytes`);
    return { url: res.url || url.href, status: res.status, contentType: res.headers.get('content-type') || '', buffer };
  } catch (err) {
    if (err.name === 'AbortError') throw new HttpError(504, 'Upstream request timed out');
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `Upstream request failed: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

const DESTRUCTIVE = [
  { re: /(^|\s)rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME)(\s|$)/, reason: 'recursive delete of root/home' },
  { re: /\bmkfs(\.|\s)/, reason: 'filesystem formatting' },
  { re: /\bdd\s+.*of=\/dev\//, reason: 'raw device write' },
  { re: /:\s*\(\s*\)\s*\{.*\|.*&/, reason: 'fork bomb' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/, reason: 'system power control' },
  { re: />\s*\/dev\/(sd|mmcblk|block)/, reason: 'raw device write' },
  { re: /\bchmod\s+-R\s+777\s+\/(\s|$)/, reason: 'permission change on root' },
];

const NEEDS_APPROVAL = [
  { re: /\bsudo\b/, reason: 'privileged command' },
  { re: /\bgit\s+push\b/, reason: 'external git push' },
  { re: /\bgit\s+reset\s+--hard\b/, reason: 'discards uncommitted work' },
  { re: /\bgit\s+clean\s+-[a-zA-Z]*f/, reason: 'deletes untracked files' },
  { re: /\bnpm\s+publish\b|\bpnpm\s+publish\b/, reason: 'package publication' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/, reason: 'piping remote script to shell' },
  { re: /\b(docker|podman|kubectl|terraform)\b/, reason: 'infrastructure control' },
  { re: /\brm\s+-[a-zA-Z]*[rf]/, reason: 'recursive file deletion' },
  { re: /\b(deploy|release)\b/, reason: 'deployment action' },
];

export function checkCommand(command) {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { allowed: false, requiresApproval: false, reason: 'Empty command' };
  }
  if (command.length > 4000) return { allowed: false, requiresApproval: false, reason: 'Command too long' };
  for (const rule of DESTRUCTIVE) {
    if (rule.re.test(command)) return { allowed: false, requiresApproval: false, reason: rule.reason };
  }
  for (const rule of NEEDS_APPROVAL) {
    if (rule.re.test(command)) return { allowed: true, requiresApproval: true, reason: rule.reason };
  }
  return { allowed: true, requiresApproval: false, reason: '' };
}

/**
 * Environment for child processes. Secrets held by this process are never inherited implicitly:
 * NEXVANTA_MASTER_KEY / NEXVANTA_AUTH_TOKEN are always removed, and TOKEN/SECRET/PASSWORD/API_KEY
 * style variables are removed unless the caller passes them explicitly for a specific command.
 * This keeps shell tools, git hooks and MCP-adjacent processes from reading studio credentials.
 */
const ALWAYS_SECRET_ENV = /^NEXVANTA_(MASTER_KEY|AUTH_TOKEN)$/i;
const INHERITED_SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIALS?)$/i;

export function childEnv(extra = {}) {
  const base = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ALWAYS_SECRET_ENV.test(key)) continue;
    if (INHERITED_SECRET_ENV.test(key) && !(key in extra)) continue;
    base[key] = value;
  }
  const merged = { ...base, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', ...extra };
  for (const key of Object.keys(merged)) if (ALWAYS_SECRET_ENV.test(key)) delete merged[key];
  return merged;
}

export function runCommand(command, { cwd, timeoutMs = config.commandTimeoutMs, maxBytes = config.maxOutputBytes, env = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('/bin/sh', ['-lc', command], {
      cwd,
      detached: true,
      env: childEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let killed = false;

    const append = (which, chunk) => {
      const text = chunk.toString('utf8');
      if (which === 'out') {
        if (stdout.length + text.length > maxBytes) { stdout += text.slice(0, maxBytes - stdout.length); truncated = true; } else stdout += text;
      } else if (stderr.length + text.length > maxBytes) { stderr += text.slice(0, maxBytes - stderr.length); truncated = true; } else stderr += text;
    };
    child.stdout.on('data', (c) => append('out', c));
    child.stderr.on('data', (c) => append('err', c));

    const killTree = () => {
      if (killed) return;
      killed = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err.message), truncated, timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal ? 124 : -1), stdout, stderr, truncated, timedOut, durationMs: Date.now() - started, signal });
    });
  });
}

export function redact(text) {
  if (!text) return '';
  return String(text)
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, 'gh*_***')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, 'AKIA***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1***')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)["']?[^\s"',;]{8,}/gi, '$1***');
}

const SENSITIVE_KEYS = /^(api[_-]?key|token|secret|password|passwd|authorization|credentials?|private[_-]?key|access[_-]?token|refresh[_-]?token)$/i;

/**
 * Redact a structured value without corrupting it. Never regex a serialized JSON string:
 * the generic secret pattern can consume escaped quotes and produce invalid JSON.
 */
export function redactDeep(value, depth = 0) {
  if (depth > 8) return '[depth limited]';
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEYS.test(key) && item ? '***' : redactDeep(item, depth + 1);
    }
    return out;
  }
  return value;
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function slugify(input, fallback = 'workspace') {
  const slug = String(input || '').toLowerCase().normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || fallback;
}
