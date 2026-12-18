import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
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
  // Block access when either the requested path or the resolved real path
  // points into internal control directories (.git/.nexvanta), including via symlinks.
  if (!allowInternal && (isInternalRelative(relTarget) || isInternalRelative(relFromRoot))) {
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
const BLOCKED_HOSTNAMES = new Set([
  'localhost', '127.0.0.1', '0.0.0.0', '::1',    // loopback
  'metadata.google.internal', 'metadata', 'instance-data',    // GCE/AWS metadata
  'bridge', 'docker', 'host', 'none', 'null',    // container/internal
]);

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    if (PRIVATE_V4.some((re) => re.test(address))) return true;
    // 192.0.0.0/24 (IETF protocol assignments) and multicast/reserved space.
    if (address.startsWith('192.0.0.')) return true;
    // Multicast: 224.0.0.0/4
    if (Number(address.slice(0, 3)) >= 224 && Number(address.slice(0, 3)) <= 239) return true;
    // 0.0.0.0/8 is this host
    if (address === '0.0.0.0') return true;
    return false;
  }
  if (family === 6) {
    const a = address.toLowerCase();
    // Loopback
    if (a === '::1' || a === '::') return true;
    // Link-local: fe80::/10
    if (/^fe80::/.test(a)) return true;
    // Unique local: fc00::/7 (fd00::/8 is the well-known subset)
    if (/^fc/.test(a) || /^fd/.test(a)) return true;
    // IPv4-mapped IPv6: ::ffff:w.x.y.z /96 (dotted or hex form)
    if (a.startsWith('::ffff:')) {
      const tail = a.slice('::ffff:'.length);
      // dotted-decimal form
      if (net.isIP(tail) === 4) {
        return isPrivateAddress4(tail);
      }
      // hex form: ::ffff:7f00:1 or ::ffff:7f00:0001
      const m = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (m) {
        const hi = parseInt(m[1], 16);
        const lo = parseInt(m[2], 16);
        const ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isPrivateAddress4(ip);
      }
      // Unknown mapped form - be safe
      return true;
    }
    // IPv4-compatible: ::5c0a:0/96 (deprecated, but still check)
    if (/^::0:/.test(a)) return true;
    // NAT64 well-known prefix 64:ff9b::/96 - check embedded IPv4
    if (a.startsWith('64:ff9b::')) {
      const tail = a.slice('64:ff9b::'.length);
      // tail can be dotted-decimal (x.x.x.x) or hex (xxxx:xxxx)
      if (net.isIP(tail) === 4) return isPrivateAddress4(tail);
      const m = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (m) {
        const hi = parseInt(m[1], 16);
        const lo = parseInt(m[2], 16);
        const ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isPrivateAddress4(ip);
      }
      // If we can't parse, be safe and block (NAT64 can map to private ranges)
      return true;
    }
    // Multicast IPv6: ff00::/8
    if (a.startsWith('ff')) return true;
    return false;
  }
  return false;
}

function isPrivateAddress4(address) {
  if (PRIVATE_V4.some((re) => re.test(address))) return true;
  if (address.startsWith('192.0.0.')) return true;
  // Multicast: 224.0.0.0/4
  if (Number(address.slice(0, 3)) >= 224 && Number(address.slice(0, 3)) <= 239) return true;
  if (address === '0.0.0.0') return true;
  return false;
}

export async function resolvePublicUrl(raw, { allowLocal = false } = {}) {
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
    return { url, hostname: host, addresses: [{ address: host, family: net.isIP(host) }] };
  }
  let resolved;
  try {
    resolved = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new HttpError(400, 'Host could not be resolved');
  }
  if (!resolved.length) throw new HttpError(400, 'Host could not be resolved');
  if (!allowLocal) {
    for (const entry of resolved) {
      if (isPrivateAddress(entry.address)) throw new HttpError(403, 'Host resolves to a private address');
    }
  }
  // Pin to the validated addresses. Callers must use these addresses for the actual
  // connection (see secureRequest) to prevent DNS rebinding/TOCTOU.
  return { url, hostname: host, addresses: resolved.map((e) => ({ address: e.address, family: e.family })) };
}

export async function assertPublicUrl(raw, { allowLocal = false } = {}) {
  const { url } = await resolvePublicUrl(raw, { allowLocal });
  return url;
}

function requestOncePinned(url, { method='GET', headers={}, body, timeoutMs=15_000, maxBytes=512*1024, pinned }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const port = url.port ? Number(url.port) : (isHttps ? 443 : 80);
    const options = {
      protocol: url.protocol,
      hostname: url.hostname, // keep original hostname for TLS SNI/cert verification
      port,
      path: `${url.pathname || '/'}${url.search || ''}`,
      method,
      headers,
      timeout: timeoutMs,
      lookup: (_hostname, _opts, cb) => cb(null, pinned.address, pinned.family),
    };
    if (isHttps) {
      options.servername = url.hostname;
      options.rejectUnauthorized = true;
    }
    const req = lib.request(options, (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new HttpError(413, `Response exceeds ${maxBytes} bytes`));
          res.destroy();
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      res.on('end', () => resolve({ status, headers: res.headers, buffer: Buffer.concat(chunks), url: url.href }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new HttpError(504, 'Upstream request timed out')));
    req.on('error', reject);
    if (body && method !== 'GET' && method !== 'HEAD') req.write(body);
    req.end();
  });
}

export async function fetchLimited(rawUrl, { maxBytes = 512 * 1024, timeoutMs = 15_000, allowLocal = false, headers = {}, method = 'GET', body, maxRedirects = 3 } = {}) {
  const upper = String(method || 'GET').toUpperCase();
  let current = await resolvePublicUrl(rawUrl, { allowLocal });
  let currentMethod = upper;
  let currentBody = body;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const pinned = current.addresses[0];
    if (!pinned?.address) throw new HttpError(502, 'No validated address for host');
    const res = await requestOncePinned(current.url, {
      method: currentMethod,
      headers: { 'user-agent': 'NexvantaStudio/0.1 (+local)', accept: '*/*', ...headers },
      body: currentBody,
      timeoutMs,
      maxBytes,
      pinned,
    });
    if ([301,302,303,307,308].includes(res.status)) {
      const location = res.headers.location || res.headers.Location;
      if (!location) throw new HttpError(502, 'Redirect without a Location header');
      if (hop >= maxRedirects) throw new HttpError(502, 'Too many redirects');
      const nextUrl = new URL(String(location), current.url).href;
      current = await resolvePublicUrl(nextUrl, { allowLocal }); // validate each redirect hop before connect
      if (res.status === 303) { currentMethod = 'GET'; currentBody = undefined; }
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new HttpError(502, `Upstream returned ${res.status}`);
    return { url: res.url, status: res.status, contentType: res.headers['content-type'] || '', buffer: res.buffer };
  }
  throw new HttpError(502, 'Too many redirects');
}

const DESTRUCTIVE = [
  { re: /(^|\s)rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME)(\s|$)/, reason: 'recursive delete of root/home' },
  { re: /\bmkfs(\.|\s)/, reason: 'filesystem formatting' },
  { re: /\bdd\s+.*of=\/dev\//, reason: 'raw device write' },
  { re: /:\s*\(\s*\)\s*\{.*\|.*&/, reason: 'fork bomb' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/, reason: 'system power control' },
  { re: />\s*\/dev\/(sd|mmcblk|block)/, reason: 'raw device write' },
  { re: /\bchmod\s+-R\s+777\s+\/(\s|$)/, reason: 'permission change on root' },
  { re: /\b(curl|wget)\b[^\n]*\b(openrouter\.ai|api\.openrouter\.ai|\/api\/v1\/chat\/completions|\/api\/v1\/models)\b/i, reason: 'direct provider HTTP probing is not allowed; use the configured provider adapter' },
  { re: /\b(python3?|node|ruby|php)\b[^\n]*\b(openrouter\.ai|api\.openrouter\.ai|chat\/completions|OPENROUTER_API_KEY)\b/i, reason: 'direct provider HTTP probing is not allowed; use the configured provider adapter' },
];

const NEEDS_APPROVAL = [
  { re: /\bsudo\b/, reason: 'privileged command' },
  { re: /\bgit\b.*\bpush\b/, reason: 'external git push' },
  { re: /\bgit\b.*\breset\b.*\B--hard\b|\bgit\b.*\breset\s+--hard\b/, reason: 'discards uncommitted work' },
  { re: /\bgit\b.*\bclean\b.*\s-[a-zA-Z]*f/, reason: 'deletes untracked files' },
  { re: /\b(npm|pnpm)\b.*\bpublish\b/, reason: 'package publication' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/, reason: 'piping remote script to shell' },
  { re: /\b(docker|podman|kubectl|terraform)\b/, reason: 'infrastructure control' },
  { re: /\brm\s+-[a-zA-Z]*[rR]/, reason: 'recursive file deletion' },
  { re: /\bfind\b.*\s-delete\b/, reason: 'find delete action' },
  { re: /\bgh\s+repo\s+delete\b/, reason: 'repository deletion' },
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
    const child = spawn('/bin/sh', ['-c', command], {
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
