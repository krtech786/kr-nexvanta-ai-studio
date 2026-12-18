import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { assertApproved, consumeApproval } from './approvals.js';
import { createCheckpoint } from './checkpoints.js';
import { getOAuthConnection, getOAuthAccessToken } from './oauth.js';
import { secureRequest, parseJsonBody } from './http-client.js';
import { runGit, shellQuote } from './git-auth.js';
import { HttpError, ApprovalRequired, safeJoin, redact, sha256 } from '../security.js';

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.lock$)(?!.*[~^:?*[\\\s])[A-Za-z0-9._/-]{1,200}$/;
const INTERNAL_SKIP = new Set(['.git', '.nexvanta', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.vite', 'coverage', '.gradle', '.idea', '.DS_Store']);
const MAX_FILES = 2000;
const MAX_READ_FILE = 128 * 1024;
const MAX_TOTAL_READ = 4 * 1024 * 1024;
const MAX_FINDINGS = 200;
const MAX_APIS = 120;

const LANGUAGE_BY_EXT = {
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript',
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.py': 'Python', '.go': 'Go', '.rs': 'Rust',
  '.java': 'Java', '.kt': 'Kotlin', '.kts': 'Kotlin', '.swift': 'Swift', '.c': 'C', '.h': 'C',
  '.cc': 'C++', '.cpp': 'C++', '.hpp': 'C++', '.cs': 'C#', '.rb': 'Ruby', '.php': 'PHP',
  '.sql': 'SQL', '.html': 'HTML', '.htm': 'HTML', '.css': 'CSS', '.scss': 'SCSS',
  '.json': 'JSON', '.yml': 'YAML', '.yaml': 'YAML', '.md': 'Markdown', '.sh': 'Shell',
  '.dart': 'Dart', '.vue': 'Vue', '.svelte': 'Svelte',
};

const TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.kt', '.kts',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sql', '.html', '.htm', '.css',
  '.scss', '.json', '.yml', '.yaml', '.md', '.txt', '.sh', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.gradle', '.properties', '.env', '.gitignore', '.lock', '.svelte', '.vue',
]);

function githubHeaders(token) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'NexvantaStudio/0.1 (+local)',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function githubJson(url, { token = null, transport = secureRequest, method = 'GET', body, timeoutMs = 15_000 } = {}) {
  const result = await transport({
    method,
    url,
    headers: {
      ...githubHeaders(token),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    maxBytes: 1024 * 1024,
    timeoutMs,
  });
  if (result.status === 403 || result.status === 429) {
    const remaining = result.headers?.get?.('x-ratelimit-remaining');
    if (remaining === '0' || result.status === 429) {
      const reset = result.headers?.get?.('x-ratelimit-reset');
      throw new HttpError(429, 'GitHub API rate limit reached' + (reset ? `; retry after ${new Date(Number(reset) * 1000).toISOString()}` : ''), { provider: 'github', rate_limited: true });
    }
  }
  if (result.status === 401) throw new HttpError(401, 'GitHub authentication failed; connect OAuth or check token');
  if (result.status === 404) throw new HttpError(404, 'Repository not found or not accessible');
  if (result.status < 200 || result.status >= 300) {
    throw new HttpError(502, `GitHub API returned HTTP ${result.status}`);
  }
  const parsed = parseJsonBody(result.text);
  if (parsed == null) throw new HttpError(502, 'GitHub API returned an invalid JSON response');
  return parsed;
}

export function parseRepositoryFullName(input) {
  let raw = String(input || '').trim();
  if (/^https:\/\/github\.com\//i.test(raw)) {
    let url;
    try { url = new URL(raw); } catch { throw new HttpError(400, 'Invalid repository URL'); }
    if (url.username || url.password || url.search || url.hash) throw new HttpError(400, 'Repository URL must not contain credentials, query or fragment');
    raw = url.pathname.replace(/^\/+/, '').replace(/\.git$/i, '');
  }
  const parts = raw.split('/').filter(Boolean);
  if (parts.length !== 2 || !REPO_NAME.test(parts[0]) || !REPO_NAME.test(parts[1]) || parts[0] === '.' || parts[0] === '..' || parts[1] === '.' || parts[1] === '..') {
    throw new HttpError(400, 'Repository must be in owner/name form (or a public GitHub repository URL)');
  }
  const owner = parts[0];
  const name = parts[1];
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}`,
    cloneUrl: `https://github.com/${owner}/${name}.git`,
  };
}

function sanitizeRepoItem(item) {
  return {
    full_name: String(item.full_name || ''),
    owner: String(item.owner?.login || item.full_name?.split('/')[0] || ''),
    name: String(item.name || ''),
    description: item.description ? String(item.description).slice(0, 1000) : '',
    html_url: String(item.html_url || ''),
    default_branch: String(item.default_branch || 'main'),
    private: Boolean(item.private),
    fork: Boolean(item.fork),
    archived: Boolean(item.archived),
    stars: Number(item.stargazers_count || 0),
    language: item.language || null,
    license: item.license?.spdx_id || item.license?.name || null,
    updated_at: item.updated_at || null,
  };
}

export async function searchRepositories({ query, limit = 10, token = null, transport = secureRequest } = {}) {
  const q = String(query || '').trim();
  if (q.length < 2) throw new HttpError(400, 'Search query must be at least 2 characters');
  if (q.length > 200) throw new HttpError(400, 'Search query is too long');
  const perPage = Math.min(Math.max(Number(limit) || 10, 1), 20);
  // Public discovery never asks for private repositories. Authenticated listing uses /user/repos.
  const searchQuery = token ? q : `${q} is:public`;
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(searchQuery)}&per_page=${perPage}&sort=stars&order=desc`;
  const data = await githubJson(url, { token, transport });
  const items = Array.isArray(data.items) ? data.items : [];
  return {
    query: q,
    authenticated: Boolean(token),
    public_only: !token,
    total_count: Number(data.total_count || items.length),
    items: items.filter((item) => token || !item.private).map(sanitizeRepoItem),
    source: 'github',
  };
}

export async function listAuthenticatedRepositories({ token, limit = 20, transport = secureRequest } = {}) {
  if (!token) throw new HttpError(401, 'Authentication required to list private repositories');
  const perPage = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const url = `https://api.github.com/user/repos?per_page=${perPage}&sort=updated&affiliation=owner,collaborator,organization_member`;
  const data = await githubJson(url, { token, transport });
  if (!Array.isArray(data)) throw new HttpError(502, 'GitHub returned an unexpected repository list');
  return {
    authenticated: true,
    public_only: false,
    items: data.map(sanitizeRepoItem),
  };
}

function publicConnection(row) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    provider: row.provider,
    owner: row.owner,
    name: row.name,
    full_name: row.full_name,
    url: row.url,
    default_branch: row.default_branch,
    private: Boolean(row.private),
    auth_mode: row.auth_mode,
    oauth_connection_id: row.oauth_connection_id || null,
    local_path: row.local_path || '.',
    status: row.status,
    last_synced_commit: row.last_synced_commit || null,
    last_synced_at: row.last_synced_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listRepositoryConnections(workspaceId) {
  return getDb().prepare('SELECT * FROM repository_connections WHERE workspace_id = ? ORDER BY updated_at DESC').all(workspaceId)
    .map(publicConnection);
}

export function getRepositoryConnection(workspaceId, connectionId) {
  const row = getDb().prepare('SELECT * FROM repository_connections WHERE id = ?').get(String(connectionId || ''));
  if (!row) throw new HttpError(404, 'Repository connection not found');
  if (row.workspace_id !== workspaceId) throw new HttpError(403, 'Repository connection belongs to another workspace');
  return row;
}

function safeBranch(branch, fallback = 'main') {
  const value = String(branch || fallback).trim();
  if (!BRANCH_NAME.test(value)) throw new HttpError(400, 'Invalid branch name');
  return value;
}

export function addRepositoryConnection(workspace, {
  provider = 'github', fullName, defaultBranch = 'main', privateRepo = false,
  authConnectionId = null, localPath = '.', status = 'connected',
} = {}) {
  const providerId = String(provider || 'github').toLowerCase();
  if (!['github', 'gitlab'].includes(providerId)) throw new HttpError(400, 'Unsupported repository provider');
  let owner, name, full, canonicalUrl;
  if (providerId === 'github') {
    ({ owner, name, fullName: full, url: canonicalUrl } = parseRepositoryFullName(fullName));
  } else {
    const raw = String(fullName || '').trim().replace(/^https:\/\/gitlab\.com\//i, '').replace(/\.git$/i, '');
    const parts = raw.split('/').filter(Boolean);
    if (parts.length !== 2 || !REPO_NAME.test(parts[0]) || !REPO_NAME.test(parts[1])) throw new HttpError(400, 'GitLab repository must be owner/name');
    [owner, name] = parts;
    full = `${owner}/${name}`;
    canonicalUrl = `https://gitlab.com/${full}`;
  }
  const branch = safeBranch(defaultBranch || 'main');
  let authMode = 'none';
  let oauthId = null;
  if (authConnectionId) {
    const oauth = getOAuthConnection(workspace.id, authConnectionId);
    if (oauth.provider !== providerId) throw new HttpError(400, 'OAuth connection provider does not match repository provider');
    if (oauth.status !== 'connected') throw new HttpError(400, 'OAuth connection is not active');
    authMode = 'oauth';
    oauthId = oauth.id;
  }
  const targetLocal = String(localPath || '.').trim() || '.';
  if (targetLocal !== '.') {
    const abs = safeJoin(workspace.path, targetLocal);
    const rel = path.relative(path.resolve(workspace.path), abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) throw new HttpError(400, 'Invalid local repository path');
  }
  const db = getDb();
  const existing = db.prepare('SELECT * FROM repository_connections WHERE workspace_id = ? AND provider = ? AND full_name = ?')
    .get(workspace.id, providerId, full);
  const at = now();
  if (existing) {
    const nextLocal = localPath ? targetLocal : existing.local_path;
    db.prepare(
      `UPDATE repository_connections SET default_branch=?, private=?, auth_mode=?, oauth_connection_id=?,
        local_path=?, status=?, updated_at=? WHERE id=?`,
    ).run(branch, privateRepo ? 1 : 0, authMode, oauthId, nextLocal, status, at, existing.id);
    appendJournal(workspace.id, 'repository.connected', 'user', {
      connection_id: existing.id, provider: providerId, full_name: full, default_branch: branch, auth_mode: authMode,
    });
    return publicConnection(getRepositoryConnection(workspace.id, existing.id));
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO repository_connections (id, workspace_id, provider, owner, name, full_name, url, default_branch,
      private, auth_mode, oauth_connection_id, local_path, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, workspace.id, providerId, owner, name, full, canonicalUrl, branch, privateRepo ? 1 : 0, authMode, oauthId, targetLocal, status, at, at);
  appendJournal(workspace.id, 'repository.connected', 'user', {
    connection_id: id, provider: providerId, full_name: full, default_branch: branch, private: Boolean(privateRepo), auth_mode: authMode,
  });
  return publicConnection(getRepositoryConnection(workspace.id, id));
}

export function removeRepositoryConnection(workspaceId, connectionId) {
  const row = getRepositoryConnection(workspaceId, connectionId);
  getDb().prepare('DELETE FROM repository_connections WHERE id = ?').run(row.id);
  appendJournal(workspaceId, 'repository.disconnected', 'user', { connection_id: row.id, full_name: row.full_name });
  return { deleted: true, id: row.id, full_name: row.full_name };
}

function pathHasContent(absDir) {
  if (!fs.existsSync(absDir)) return false;
  const stat = fs.lstatSync(absDir);
  if (!stat.isDirectory()) return true;
  return fs.readdirSync(absDir).length > 0;
}

/**
 * Import a public (or OAuth-authorized) repository into a new empty subdirectory.
 * Existing files and working-tree changes are never overwritten: the destination must be
 * absent or empty, an explicit approval is required, and a safety checkpoint is created.
 */
export async function importRepository(workspace, {
  fullName, sourceUrl = null, branch = null, targetDir = null, approvalId = null,
  oauthConnectionId = null, transport = secureRequest, allowLocal = false, defaultBranch = 'main',
} = {}) {
  const parsed = parseRepositoryFullName(fullName);
  const branchValue = branch ? safeBranch(branch) : null;
  if (!targetDir) throw new HttpError(400, 'targetDir is required so import never overwrites workspace files');
  const targetAbs = safeJoin(workspace.path, targetDir);
  const rel = path.relative(path.resolve(workspace.path), targetAbs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(400, 'targetDir must be a workspace-relative subdirectory');
  if (pathHasContent(targetAbs)) throw new HttpError(409, 'Import destination already exists and is not empty; refusing to overwrite local files');
  let cloneUrl = parsed.cloneUrl;
  if (sourceUrl) {
    if (!allowLocal) throw new HttpError(400, 'Custom source URLs are not allowed; use an official GitHub repository');
    if (!/^(file:\/\/|\/)/.test(sourceUrl)) throw new HttpError(400, 'Invalid local test source');
    cloneUrl = sourceUrl;
  }
  let token = null;
  let authMode = 'none';
  let oauthId = null;
  if (oauthConnectionId) {
    const oauth = getOAuthConnection(workspace.id, oauthConnectionId);
    if (oauth.provider !== 'github') throw new HttpError(400, 'OAuth connection provider does not match GitHub repository');
    token = await getOAuthAccessToken(workspace.id, oauth.id, { transport });
    authMode = 'oauth';
    oauthId = oauth.id;
  }
  if (!approvalId) {
    throw new ApprovalRequired('repository_import', {
      full_name: parsed.fullName, branch: branchValue, target_dir: rel,
      reason: 'Imports external repository contents into the workspace.',
    });
  }
  const approval = assertApproved(workspace.id, approvalId, 'repository_import');
  if (approval.payload?.full_name && approval.payload.full_name !== parsed.fullName) throw new HttpError(403, 'Approval was issued for a different repository');
  if (approval.payload?.target_dir && approval.payload.target_dir !== rel) throw new HttpError(403, 'Approval was issued for a different destination');
  if (approval.payload?.branch && approval.payload.branch !== branchValue) throw new HttpError(403, 'Approval was issued for a different branch');
  // Re-check just before writing in case the tree changed after approval.
  if (pathHasContent(targetAbs)) throw new HttpError(409, 'Import destination became non-empty; refusing to overwrite');

  const checkpoint = createCheckpoint(workspace, `pre-import ${parsed.fullName}`, 'system');
  consumeApproval(approval.id, 'repository_import');
  const args = [
    '-c', 'core.hooksPath=/dev/null', 'clone', '--depth', '1', '--no-tags', '--single-branch',
    '--no-recurse-submodules',
    ...(branchValue ? ['--branch', shellQuote(branchValue)] : []),
    '--', shellQuote(cloneUrl), shellQuote(targetAbs),
  ].join(' ');
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  const result = await runGit(workspace.path, args, { token, timeoutMs: 180_000 });
  if (result.code !== 0) {
    if (fs.existsSync(targetAbs)) {
      try { fs.rmSync(targetAbs, { recursive: true, force: true }); } catch { /* best effort cleanup of new dir */ }
    }
    throw new HttpError(502, `Repository clone failed: ${redact(result.stderr || result.stdout).slice(0, 500)}`);
  }
  let commitSha = '';
  let detectedBranch = branchValue || defaultBranch;
  const head = await runGit(targetAbs, 'rev-parse HEAD', { timeoutMs: 15_000 });
  if (head.code === 0) commitSha = head.stdout.trim();
  const branchResult = await runGit(targetAbs, 'rev-parse --abbrev-ref HEAD', { timeoutMs: 15_000 });
  if (branchResult.code === 0 && branchResult.stdout.trim() && branchResult.stdout.trim() !== 'HEAD') detectedBranch = branchResult.stdout.trim();
  const connection = addRepositoryConnection(workspace, {
    provider: 'github', fullName: parsed.fullName, defaultBranch: detectedBranch,
    privateRepo: false, authConnectionId: oauthId, localPath: rel, status: 'connected',
  });
  if (commitSha) {
    getDb().prepare('UPDATE repository_connections SET last_synced_commit=?, last_synced_at=?, updated_at=? WHERE id=?')
      .run(commitSha, now(), now(), connection.id);
  }
  appendJournal(workspace.id, 'repository.imported', 'user', {
    connection_id: connection.id, full_name: parsed.fullName, branch: detectedBranch,
    commit_sha: commitSha, target_dir: rel, approval_id: approval.id,
    checkpoint_id: checkpoint.id, auth_mode: authMode, transport: allowLocal ? 'local-test' : 'https',
  });
  return {
    imported: true,
    connection: getRepositoryConnection(workspace.id, connection.id) && publicConnection(getRepositoryConnection(workspace.id, connection.id)),
    target_dir: rel,
    commit_sha: commitSha,
    branch: detectedBranch,
    checkpoint_id: checkpoint.id,
  };
}

function isProbablyText(ext, buffer) {
  if (buffer.includes(0)) return false;
  if (TEXT_EXTS.has(ext)) return true;
  return false;
}

function safeReadText(abs, size) {
  if (size > MAX_READ_FILE) return null;
  try {
    const buffer = fs.readFileSync(abs);
    if (!isProbablyText(path.extname(abs).toLowerCase(), buffer) && !path.basename(abs).startsWith('.')) return null;
    return buffer.toString('utf8');
  } catch { return null; }
}

function detectLicense(root, files, packageLicense) {
  const candidates = files.filter((file) => /^(licen[cs]e|copying)(\.[a-z0-9]+)?$/i.test(path.basename(file.rel)));
  for (const file of candidates) {
    if (file.size > 200_000) continue;
    let text = '';
    try { text = fs.readFileSync(file.abs, 'utf8').slice(0, 20_000); } catch { continue; }
    const lower = text.toLowerCase();
    let spdx = null;
    let name = null;
    let family = 'unknown';
    if (/gnu affero general public license/.test(lower) || /\bagpl-3\.0\b/.test(lower)) { spdx = 'AGPL-3.0'; name = 'GNU Affero General Public License v3'; family = 'strong_copyleft'; }
    else if (/gnu lesser general public license/.test(lower) || /gnu library general public license/.test(lower)) { spdx = 'LGPL'; name = 'GNU Lesser General Public License'; family = 'weak_copyleft'; }
    else if (/gnu general public license/.test(lower) || /\bgpl-[23]\.0\b/.test(lower)) { spdx = 'GPL'; name = 'GNU General Public License'; family = 'strong_copyleft'; }
    else if (/mozilla public license/.test(lower) || /\bmpl-2\.0\b/.test(lower)) { spdx = 'MPL-2.0'; name = 'Mozilla Public License 2.0'; family = 'weak_copyleft'; }
    else if (/apache license/.test(lower) && /version 2\.0/.test(lower)) { spdx = 'Apache-2.0'; name = 'Apache License 2.0'; family = 'permissive'; }
    else if (/permission is hereby granted, free of charge/.test(lower) || /\bmit license\b/.test(lower)) { spdx = 'MIT'; name = 'MIT License'; family = 'permissive'; }
    else if (/permission to use, copy, modify, and\/or distribute/.test(lower) || /\bisc license\b/.test(lower)) { spdx = 'ISC'; name = 'ISC License'; family = 'permissive'; }
    else if (/redistribution and use in source and binary forms/.test(lower)) {
      const bsd3 = /neither the name of|may not be used to endorse or promote/.test(lower);
      spdx = bsd3 ? 'BSD-3-Clause' : 'BSD-2-Clause';
      name = bsd3 ? 'BSD 3-Clause License' : 'BSD 2-Clause License';
      family = 'permissive';
    } else if (/this is free and unencumbered software released into the public domain/.test(lower)) { spdx = 'Unlicense'; name = 'The Unlicense'; family = 'permissive'; }
    else if (/boost software license/.test(lower)) { spdx = 'BSL-1.0'; name = 'Boost Software License 1.0'; family = 'permissive'; }
    return {
      detected: Boolean(spdx), spdx, name, family, source: file.rel,
      compatible: family === 'permissive',
      note: spdx ? null : 'License file was found but could not be identified; review manually.',
    };
  }
  const declared = String(packageLicense || '').trim();
  if (declared) {
    const lower = declared.toLowerCase();
    const permissive = ['mit', 'apache-2.0', 'isc', 'bsd-2-clause', 'bsd-3-clause', '0bsd', 'unlicense', 'bsl-1.0'];
    const weak = ['mpl-2.0', 'lgpl-2.1', 'lgpl-3.0', 'lgpl'];
    const strong = ['gpl-2.0', 'gpl-3.0', 'agpl-3.0', 'gpl'];
    let family = 'unknown';
    if (permissive.includes(lower)) family = 'permissive';
    else if (weak.some((v) => lower === v || lower.startsWith(v))) family = 'weak_copyleft';
    else if (strong.some((v) => lower === v || lower.startsWith(v))) family = 'strong_copyleft';
    if (family !== 'unknown') {
      return {
        detected: true, spdx: declared, name: declared, family, source: 'package.json',
        compatible: family === 'permissive', note: 'Detected from package.json manifest; no license file was found.',
      };
    }
  }
  return {
    detected: false, spdx: null, name: null, family: 'unknown', source: null,
    compatible: false,
    note: 'No license file or recognized manifest license found. Code without a clear license must not be copied.',
  };
}

function collectDependencies(files, texts) {
  const production = new Map();
  const development = new Set();
  const ecosystems = new Set();
  let lastUpdated = null;
  const add = (name, version, dev = false) => {
    const key = `${name}@${version || '*'}`;
    if (!production.has(key)) production.set(key, { name: String(name).slice(0, 160), version: String(version || '*').slice(0, 80), dev });
    else if (!dev) production.get(key).dev = false;
    if (dev) development.add(key);
  };
  for (const file of files) {
    if (path.basename(file.rel) === 'package.json' && !file.rel.includes('/node_modules/')) {
      const text = texts.get(file.rel);
      if (!text) continue;
      try {
        const pkg = JSON.parse(text);
        ecosystems.add('npm');
        for (const [name, version] of Object.entries(pkg.dependencies || {})) add(name, version);
        for (const [name, version] of Object.entries(pkg.devDependencies || {})) add(name, version, true);
        for (const [name, version] of Object.entries(pkg.peerDependencies || {})) add(name, version);
        lastUpdated = pkg.version ? `package ${pkg.name || '?'}@${pkg.version}` : lastUpdated;
      } catch { /* malformed manifest reported elsewhere */ }
    }
    if (path.basename(file.rel) === 'requirements.txt') {
      ecosystems.add('pip');
      const text = texts.get(file.rel) || '';
      for (const line of text.split('\n').slice(0, 500)) {
        const clean = line.trim();
        if (!clean || clean.startsWith('#')) continue;
        const match = clean.match(/^([A-Za-z0-9_.-]+)\s*(.*)$/);
        if (match) add(match[1], match[2] || '');
      }
    }
    if (path.basename(file.rel) === 'go.mod') {
      ecosystems.add('go');
      const text = texts.get(file.rel) || '';
      for (const match of text.matchAll(/^\s*require\s+(\S+)\s+(\S+)/gm)) add(match[1], match[2]);
    }
  }
  return {
    ecosystems: [...ecosystems],
    last_updated: lastUpdated,
    count: production.size,
    dev_count: [...production.values()].filter((item) => item.dev).length,
    dependencies: [...production.values()].slice(0, 200),
    truncated: production.size > 200,
    vulnerability_audit: 'not_run',
    vulnerability_note: 'No package audit command was executed (untrusted scripts/network are not run during analysis). Review advisories separately.',
  };
}

function detectArchitecture(files, texts, deps) {
  const topLevel = new Map();
  let entrypoints = [];
  let scripts = {};
  let frameworks = [];
  const knownFrameworks = {
    express: 'Express', react: 'React', next: 'Next.js', vue: 'Vue', angular: 'Angular',
    fastify: 'Fastify', koa: 'Koa', django: 'Django', flask: 'Flask', fastapi: 'FastAPI',
    spring: 'Spring', rails: 'Rails', laravel: 'Laravel', 'react-native': 'React Native',
    '@nestjs/core': 'NestJS', svelte: 'Svelte', vite: 'Vite',
  };
  for (const file of files) {
    const first = file.rel.includes('/') ? file.rel.split('/')[0] : '(root)';
    topLevel.set(first, (topLevel.get(first) || 0) + 1);
  }
  for (const [rel, text] of texts) {
    if (path.basename(rel) === 'package.json' && !rel.includes('node_modules')) {
      try {
        const pkg = JSON.parse(text);
        scripts = Object.fromEntries(Object.entries(pkg.scripts || {}).map(([k, v]) => [k, String(v).slice(0, 240)]));
        if (typeof pkg.main === 'string') entrypoints.push(pkg.main);
        if (typeof pkg.module === 'string') entrypoints.push(pkg.module);
        if (pkg.bin && typeof pkg.bin === 'string') entrypoints.push(pkg.bin);
        for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
          if (knownFrameworks[name]) frameworks.push(knownFrameworks[name]);
        }
      } catch { /* ignore */ }
    }
  }
  entrypoints = [...new Set(entrypoints)].slice(0, 20);
  const candidates = files.filter((file) => /(^|\/)(index|main|app|server|cli|manage)\.[a-z]+$/i.test(file.rel)).map((file) => file.rel);
  entrypoints = [...new Set([...entrypoints, ...candidates])].slice(0, 20);
  return {
    frameworks: [...new Set(frameworks)],
    entrypoints,
    scripts,
    top_level: [...topLevel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([name, files]) => ({ name, files })),
    dependency_count: deps.count,
  };
}

function detectApis(files, texts) {
  const endpoints = [];
  const patterns = [
    /\b(?:app|router|server)\.(get|post|put|patch|delete|options|head)\s*\(\s*['"`]([^'"`\s]{1,160})['"`]/g,
    /@(?:app|router|bp|blueprint)\.(get|post|put|patch|delete|route|websocket)\(\s*['"]([^'"]{1,160})['"]/g,
    /\b(?:HandleFunc|Handle)\(\s*"([^"]{1,160})"/g,
  ];
  for (const [rel, text] of texts) {
    if (!/\.(js|mjs|cjs|ts|tsx|py|go|java|kt|rb|php|cs)$/i.test(rel)) continue;
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        if (endpoints.length >= MAX_APIS) return { count: endpoints.length, endpoints, truncated: true };
        endpoints.push({ file: rel, method: String(match[1] || 'ROUTE').toUpperCase(), path: String(match[match.length - 1]).slice(0, 160) });
      }
    }
  }
  return { count: endpoints.length, endpoints, truncated: false };
}

function detectAuth(texts) {
  const signals = new Set();
  const files = new Set();
  const checks = [
    ['jwt', /\bjsonwebtoken\b|\bjwt\s*\(|\bJWT\b/i],
    ['oauth', /\boauth2?\b/i],
    ['session', /\bexpress-session\b|\bsession\s*\(/i],
    ['password_hashing', /\bbcrypt\b|\bargon2\b|\bscrypt\b|\bpbkdf2\b/i],
    ['passport', /\bpassport\b/i],
    ['http_basic', /\bbasic\s+auth\b|\bauthorization\s*:\s*['"]basic/i],
    ['api_key', /\bapi[_-]?key\b|\bx-api-key\b/i],
  ];
  for (const [rel, text] of texts) {
    if (!/\.(js|mjs|cjs|ts|tsx|py|go|java|kt|rb|php|cs|json|yml|yaml)$/i.test(rel)) continue;
    for (const [name, re] of checks) {
      if (re.test(text)) { signals.add(name); files.add(rel); }
    }
  }
  return { signals: [...signals], files: [...files].slice(0, 30) };
}

function detectDatabase(files, texts, deps) {
  const orms = [];
  const names = deps.dependencies.map((d) => d.name);
  for (const name of names) {
    if (/^(prisma|@prisma\/client|sequelize|typeorm|drizzle-orm|knex|mongoose|sqlalchemy|psycopg2|pymongo|mysql2|pg|better-sqlite3|sqlite3|redis|ioredis)$/i.test(name)) orms.push(name);
  }
  const migrationFiles = files.filter((file) => /(^|\/)(migrations?|schema|seeders?)(\/|\.)/i.test(file.rel) || /\.sql$/i.test(file.rel)).map((file) => file.rel);
  const models = files.filter((file) => /(^|\/)models?(\/|\.)/i.test(file.rel)).map((file) => file.rel);
  const engines = new Set();
  for (const [rel, text] of texts) {
    if (/\.sql$/i.test(rel)) engines.add('sql');
    if (/schema\.prisma$/i.test(rel)) engines.add('prisma');
    if (/\b(?:postgres|postgresql|mysql|sqlite|mongodb|redis)\b/i.test(text)) {
      for (const match of text.matchAll(/\b(postgres(?:ql)?|mysql|sqlite|mongodb|redis)\b/gi)) engines.add(match[1].toLowerCase());
    }
  }
  return {
    detected: orms.length > 0 || migrationFiles.length > 0 || models.length > 0 || engines.has('sql') || engines.has('prisma'),
    orms: [...new Set(orms)],
    engines: [...engines].slice(0, 10),
    migrations: migrationFiles.slice(0, 50),
    models: models.slice(0, 50),
    migration_count: migrationFiles.length,
  };
}

function scanSecurity(files, texts) {
  const findings = [];
  const push = (kind, severity, file, line, message) => {
    if (findings.length >= MAX_FINDINGS) return;
    findings.push({ kind, severity, file, line, message });
  };
  const rules = [
    { kind: 'private_key', severity: 'high', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, message: 'Private key material appears to be committed' },
    { kind: 'committed_env_file', severity: 'medium', re: null, envFile: true },
    { kind: 'eval_usage', severity: 'medium', re: /\beval\s*\(/, message: 'Dynamic code evaluation (eval)' },
    { kind: 'shell_true', severity: 'high', re: /\bshell\s*=\s*True\b/, message: 'Subprocess call with shell=True' },
    { kind: 'pickle_loads', severity: 'high', re: /\bpickle\.loads?\s*\(/, message: 'Unsafe pickle deserialization' },
    { kind: 'yaml_load', severity: 'medium', re: /\byaml\.load\s*\(/, message: 'yaml.load may be unsafe without SafeLoader' },
    { kind: 'inner_html', severity: 'low', re: /\b(?:dangerouslySetInnerHTML|innerHTML\s*=|document\.write\s*\()/, message: 'Unsanitized HTML injection sink' },
    { kind: 'hardcoded_secret', severity: 'high', re: /(?:api[_-]?key|secret|password|access[_-]?token)\s*[:=]\s*['"][A-Za-z0-9_\-./+=]{12,}['"]/i, message: 'Possible hard-coded credential' },
  ];
  const skipNames = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'composer.lock']);
  for (const file of files) {
    const base = path.basename(file.rel);
    if (skipNames.has(base)) continue;
    if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/i.test(base)) {
      const text = texts.get(file.rel);
      if (text && /=\s*\S+/.test(text)) push('committed_env_file', 'medium', file.rel, 0, 'Environment file with values appears to be committed');
      continue;
    }
    const text = texts.get(file.rel);
    if (text == null) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 1000) continue;
      for (const rule of rules) {
        if (!rule.re) continue;
        if (rule.re.test(line)) push(rule.kind, rule.severity, file.rel, i + 1, rule.message);
      }
      if (findings.length >= MAX_FINDINGS) break;
    }
    if (findings.length >= MAX_FINDINGS) break;
  }
  // A private key is severe enough to surface even when many low findings exist.
  const counts = { high: 0, medium: 0, low: 0 };
  for (const finding of findings) counts[finding.severity] = (counts[finding.severity] || 0) + 1;
  return {
    scanned_files: texts.size,
    findings,
    counts,
    truncated: findings.length >= MAX_FINDINGS,
    note: 'Static heuristic scan only; it is not a substitute for a full security audit. Secret values are never included in the report.',
  };
}

function detectBuildAndTests(files, texts, scripts) {
  const buildFiles = files.filter((file) => /(^|\/)(Makefile|Dockerfile|docker-compose\.ya?ml|build\.gradle(?:\.kts)?|pom\.xml|Cargo\.toml|go\.mod|requirements\.txt|pyproject\.toml|setup\.py|tsconfig\.json|vite\.config\.[a-z]+|webpack\.config\.[a-z]+|rollup\.config\.[a-z]+|\.github\/workflows\/)/i.test(file.rel)).map((file) => file.rel).slice(0, 50);
  const testFiles = files.filter((file) => /(^|\/)(tests?|__tests__|specs?)(\/|\.)|\.(test|spec)\.[a-z0-9]+$/i.test(file.rel));
  const ciFiles = files.filter((file) => /(^|\/)\.github\/workflows\/|(^|\/)\.gitlab-ci\.ya?ml$|(^|\/)azure-pipelines\.ya?ml$/i.test(file.rel)).map((file) => file.rel);
  const scriptsOfInterest = {};
  for (const name of ['install', 'build', 'test', 'lint', 'typecheck', 'start', 'dev']) {
    if (scripts[name]) scriptsOfInterest[name] = scripts[name];
  }
  return {
    build: {
      config_files: buildFiles,
      ci_files: ciFiles,
      scripts: Object.fromEntries(Object.entries(scripts).filter(([k]) => ['build', 'start', 'dev', 'prepare', 'release'].includes(k))),
      has_build_config: buildFiles.length > 0,
      run_safe_note: 'Build scripts and dependency install hooks were NOT executed during analysis.',
    },
    tests: {
      test_files: testFiles.slice(0, 50),
      test_file_count: testFiles.length,
      test_scripts: Object.fromEntries(Object.entries(scripts).filter(([k]) => /test|spec|check|lint/i.test(k))),
      has_tests: testFiles.length > 0 || Object.keys(scripts).some((k) => /test|spec/i.test(k)),
    },
  };
}

function decideIntegration(report) {
  const conditions = [];
  const rationale = [];
  const license = report.license;
  if (!license.detected || license.family === 'unknown') {
    rationale.push('License could not be confirmed as compatible; copying code without a clear license is not permitted.');
    return { decision: 'REJECT', rationale, conditions: ['Obtain an explicit license before reusing any code.'], license_ok: false };
  }
  if (license.family === 'strong_copyleft') {
    rationale.push(`${license.spdx} is a strong copyleft license that is incompatible with this permissive/closed integration policy.`);
    return { decision: 'REJECT', rationale, conditions: ['Do not copy code from this repository.'], license_ok: false };
  }
  if (license.family === 'weak_copyleft') {
    rationale.push(`${license.spdx} is weak copyleft: file-level separation, attribution and legal review are required.`);
    conditions.push(`Keep ${license.spdx}-licensed files separate and preserve notices.`);
    conditions.push('Review obligations with a legal owner before distribution.');
    rationale.push('Source may be adapted as a reference with strict isolation rather than copied wholesale.');
    return { decision: 'ADAPT', rationale, conditions, license_ok: true };
  }
  rationale.push(`${license.spdx} is a permissive license; preserve copyright and license notices when reusing.`);
  conditions.push(`Preserve the ${license.spdx} LICENSE text and copyright notices.`);
  const high = report.security?.counts?.high || 0;
  const medium = report.security?.counts?.medium || 0;
  if (high > 0) {
    rationale.push(`${high} high-severity static security finding(s) require review before reuse.`);
    conditions.push('Resolve or isolate high-severity security findings before integrating code.');
    return { decision: 'ADAPT', rationale, conditions, license_ok: true };
  }
  if (medium > 0) {
    rationale.push(`${medium} medium-severity finding(s) and/or missing tests suggest adapting rather than copying as-is.`);
    conditions.push('Review medium-severity findings and add tests for the integrated subset.');
    return { decision: 'ADAPT', rationale, conditions, license_ok: true };
  }
  if (!report.tests?.has_tests || report.tree?.file_count > 400 || (report.dependencies?.count || 0) > 80) {
    rationale.push('Repository is large, lacks tests, or has many dependencies; adapt the needed modules instead of importing wholesale.');
    if (!report.tests?.has_tests) conditions.push('Add tests around any reused logic.');
    if (report.tree?.file_count > 400) conditions.push('Extract only the minimal required files.');
    if ((report.dependencies?.count || 0) > 80) conditions.push('Review the dependency footprint before reuse.');
    return { decision: 'ADAPT', rationale, conditions, license_ok: true };
  }
  rationale.push('Permissive license, small scope, tests present and no high/medium security findings: reuse with attribution.');
  conditions.push('Run the repository tests/checks inside a sandbox before relying on the code.');
  return { decision: 'REUSE', rationale, conditions, license_ok: true };
}

function markdownReport(report) {
  const lines = [];
  lines.push(`# Repository Intelligence Report`);
  lines.push('');
  lines.push(`- Repository: **${report.source.full_name || report.source.local_path || 'workspace'}**`);
  lines.push(`- Generated: ${report.generated_at}`);
  if (report.source.commit_sha) lines.push(`- Commit: \`${report.source.commit_sha}\``);
  lines.push(`- Decision: **${report.decision.decision}**`);
  lines.push('');
  lines.push(`## Summary`);
  lines.push(`Files scanned: ${report.tree.file_count} (${report.tree.total_bytes} bytes, truncated: ${report.tree.truncated}). Languages: ${report.languages.map((l) => `${l.language} (${l.files})`).join(', ') || 'none detected'}.`);
  lines.push('');
  lines.push(`## License & integration decision`);
  lines.push(`- Detected: ${report.license.detected ? `${report.license.name || report.license.spdx} (${report.license.spdx || 'unknown'})` : 'No license detected'}`);
  lines.push(`- Family: ${report.license.family}${report.license.source ? ` · source: ${report.license.source}` : ''}`);
  if (report.license.note) lines.push(`- Note: ${report.license.note}`);
  for (const reason of report.decision.rationale) lines.push(`- Rationale: ${reason}`);
  for (const condition of report.decision.conditions) lines.push(`- Condition: ${condition}`);
  lines.push('');
  lines.push(`## Architecture`);
  lines.push(`- Frameworks: ${report.architecture.frameworks.join(', ') || 'none detected'}`);
  lines.push(`- Entrypoints: ${report.architecture.entrypoints.join(', ') || 'none detected'}`);
  lines.push(`- Scripts: ${Object.keys(report.architecture.scripts).join(', ') || 'none'}`);
  lines.push('');
  lines.push(`## Dependencies`);
  lines.push(`- Ecosystems: ${report.dependencies.ecosystems.join(', ') || 'none detected'}`);
  lines.push(`- Direct dependencies: ${report.dependencies.count}`);
  lines.push(`- Vulnerability audit: ${report.dependencies.vulnerability_audit} — ${report.dependencies.vulnerability_note}`);
  if (report.dependencies.dependencies.length) {
    lines.push('');
    lines.push('| Dependency | Version | Dev |');
    lines.push('| --- | --- | --- |');
    for (const dep of report.dependencies.dependencies.slice(0, 60)) lines.push(`| ${dep.name} | ${dep.version} | ${dep.dev ? 'yes' : 'no'} |`);
  }
  lines.push('');
  lines.push(`## Database`);
  lines.push(`- Detected: ${report.database.detected}`);
  lines.push(`- ORMs: ${report.database.orms.join(', ') || 'none detected'}`);
  lines.push(`- Engines: ${report.database.engines.join(', ') || 'none detected'}`);
  lines.push(`- Migrations: ${report.database.migration_count}`);
  lines.push('');
  lines.push(`## APIs & authentication`);
  lines.push(`- API endpoints detected: ${report.apis.count}${report.apis.truncated ? ' (truncated)' : ''}`);
  for (const endpoint of report.apis.endpoints.slice(0, 40)) lines.push(`  - ${endpoint.method} ${endpoint.path} (${endpoint.file})`);
  lines.push(`- Auth signals: ${report.auth.signals.join(', ') || 'none detected'}`);
  lines.push('');
  lines.push(`## Security`);
  lines.push(`- Findings: high ${report.security.counts.high || 0}, medium ${report.security.counts.medium || 0}, low ${report.security.counts.low || 0}`);
  lines.push(`- ${report.security.note}`);
  for (const finding of report.security.findings.slice(0, 40)) lines.push(`  - [${finding.severity}] ${finding.kind} at ${finding.file}${finding.line ? `:${finding.line}` : ''} — ${finding.message}`);
  lines.push('');
  lines.push(`## Build & tests`);
  lines.push(`- Build config files: ${report.build.config_files.join(', ') || 'none'}`);
  lines.push(`- CI files: ${report.build.ci_files.join(', ') || 'none'}`);
  lines.push(`- Test files: ${report.tests.test_file_count}`);
  lines.push(`- ${report.build.run_safe_note}`);
  lines.push('');
  lines.push(`## Limits`);
  lines.push(`- Walk truncated: ${report.tree.truncated}; read truncated: ${report.limits.read_truncated}; skipped entries: ${report.limits.skipped_entries}`);
  lines.push(`- ${report.limits.note}`);
  lines.push('');
  return lines.join('\n');
}

export async function analyzeWorkspaceRepository(workspace, { connectionId = null, targetDir = null, fullName = null } = {}) {
  return analyzeRepository(workspace, { connectionId, targetDir, fullName });
}

export async function analyzeRepository(workspace, opts = {}) {
  let connection = null;
  let rootRel = opts.targetDir || '.';
  if (opts.connectionId) {
    connection = getRepositoryConnection(workspace.id, opts.connectionId);
    rootRel = opts.targetDir || connection.local_path || '.';
  }
  const root = safeJoin(workspace.path, rootRel);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new HttpError(404, 'Repository directory not found');
  let commitSha = '';
  let branch = '';
  const head = await runGit(root, 'rev-parse HEAD', { timeoutMs: 10_000 });
  if (head.code === 0) commitSha = head.stdout.trim();
  const branchResult = await runGit(root, 'rev-parse --abbrev-ref HEAD', { timeoutMs: 10_000 });
  if (branchResult.code === 0 && branchResult.stdout.trim() && branchResult.stdout.trim() !== 'HEAD') branch = branchResult.stdout.trim();
  return analyzeRepositorySync(workspace, opts, { commitSha, branch });
}

export function analyzeRepositorySync(workspace, { connectionId = null, targetDir = null, fullName = null } = {}, gitMeta = {}) {
  let connection = null;
  let rootRel = targetDir || '.';
  if (connectionId) {
    connection = getRepositoryConnection(workspace.id, connectionId);
    rootRel = targetDir || connection.local_path || '.';
  }
  const root = safeJoin(workspace.path, rootRel);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new HttpError(404, 'Repository directory not found');
  const files = [];
  const texts = new Map();
  let totalBytes = 0;
  let totalRead = 0;
  let skippedEntries = 0;
  let readTruncated = false;
  let walkTruncated = false;
  let symlinks = 0;
  const walk = (absDir, relDir, depth) => {
    if (files.length >= MAX_FILES || depth > 12) { walkTruncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { skippedEntries += 1; return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_FILES) { walkTruncated = true; break; }
      if (INTERNAL_SKIP.has(entry.name)) { skippedEntries += 1; continue; }
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) { symlinks += 1; skippedEntries += 1; continue; }
      if (entry.isDirectory()) { walk(abs, rel, depth + 1); continue; }
      if (!entry.isFile()) { skippedEntries += 1; continue; }
      let stat;
      try { stat = fs.statSync(abs); } catch { skippedEntries += 1; continue; }
      totalBytes += stat.size;
      files.push({ rel, abs, size: stat.size });
      const ext = path.extname(entry.name).toLowerCase();
      if (stat.size <= MAX_READ_FILE && TEXT_EXTS.has(ext)) {
        if (totalRead + stat.size > MAX_TOTAL_READ) { readTruncated = true; continue; }
        const text = safeReadText(abs, stat.size);
        if (text != null) { texts.set(rel, text); totalRead += stat.size; }
      }
    }
  };
  walk(root, '', 0);

  const languagesMap = new Map();
  for (const file of files) {
    const language = LANGUAGE_BY_EXT[path.extname(file.rel).toLowerCase()];
    if (!language) continue;
    const prev = languagesMap.get(language) || { language, files: 0, bytes: 0 };
    prev.files += 1;
    prev.bytes += file.size;
    languagesMap.set(language, prev);
  }
  const languages = [...languagesMap.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 20);

  const docs = files.filter((file) => /(^|\/)readme(\.[a-z0-9]+)?$/i.test(file.rel) || /(^|\/)docs?\//i.test(file.rel) || /(^|\/)(changelog|contributing|architecture|security)\.(md|txt)$/i.test(file.rel));
  const readme = files.find((file) => /(^|\/)readme(\.[a-z0-9]+)?$/i.test(file.rel));
  let readmeTitle = null;
  if (readme && texts.has(readme.rel)) {
    const heading = texts.get(readme.rel).split('\n').find((line) => /^#\s+/.test(line.trim()));
    if (heading) readmeTitle = heading.trim().replace(/^#\s+/, '').slice(0, 160);
  }
  let packageLicense = null;
  let packageJson = null;
  const rootPkg = files.find((file) => file.rel === 'package.json');
  if (rootPkg && texts.has('package.json')) {
    try {
      packageJson = JSON.parse(texts.get('package.json'));
      packageLicense = packageJson.license || null;
    } catch { packageJson = null; }
  }
  const dependencies = collectDependencies(files, texts);
  const architecture = detectArchitecture(files, texts, dependencies);
  const apis = detectApis(files, texts);
  const auth = detectAuth(texts);
  const database = detectDatabase(files, texts, dependencies);
  const security = scanSecurity(files, texts);
  const { build, tests } = detectBuildAndTests(files, texts, architecture.scripts);
  const license = detectLicense(root, files, packageLicense);

  let commitSha = gitMeta.commitSha || (connection?.last_synced_commit ? String(connection.last_synced_commit) : '');
  const branch = gitMeta.branch || (connection?.default_branch ? String(connection.default_branch) : '');
  const report = {
    version: 1,
    generated_at: now(),
    source: {
      kind: connection ? 'repository_connection' : 'workspace_tree',
      connection_id: connection?.id || null,
      full_name: connection?.full_name || fullName || '',
      url: connection?.url || null,
      local_path: rootRel,
      commit_sha: commitSha,
      branch: branch || connection?.default_branch || null,
    },
    tree: {
      file_count: files.length,
      total_bytes: totalBytes,
      truncated: walkTruncated,
      symlinks_skipped: symlinks,
      files_sample: files.slice(0, 200).map((file) => ({ path: file.rel, size: file.size })),
    },
    languages,
    docs: { count: docs.length, files: docs.slice(0, 50).map((file) => file.rel), readme_title: readmeTitle },
    architecture,
    dependencies,
    database,
    apis,
    auth,
    security,
    build,
    tests,
    license,
    limits: {
      max_files: MAX_FILES,
      max_read_file_bytes: MAX_READ_FILE,
      max_total_read_bytes: MAX_TOTAL_READ,
      read_truncated: readTruncated,
      skipped_entries: skippedEntries,
      note: 'Heuristic static analysis only. Repository scripts, hooks and dependency installs were not executed.',
    },
  };
  report.decision = decideIntegration(report);
  const markdown = markdownReport(report);
  const id = crypto.randomUUID();
  const ts = now();
  getDb().prepare(
    `INSERT INTO repository_analyses (id, workspace_id, connection_id, source_url, full_name, ref, commit_sha, status, report_json, markdown, coverage_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?)`,
  ).run(
    id, workspace.id, connection?.id || null, connection?.url || report.source.url || '', report.source.full_name,
    report.source.branch || '', commitSha, JSON.stringify(report), markdown,
    JSON.stringify({
      files_scanned: files.length, files_read: texts.size, truncated: walkTruncated || readTruncated,
      scripts_executed: false,
    }), ts,
  );
  appendJournal(workspace.id, 'repository.analyzed', 'user', {
    analysis_id: id, connection_id: connection?.id || null, full_name: report.source.full_name,
    files: files.length, decision: report.decision.decision, license: license.spdx || 'unknown',
    security_high: security.counts.high || 0,
  });
  return getAnalysis(workspace.id, id);
}

function hydrateAnalysis(row) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    connection_id: row.connection_id || null,
    source_url: row.source_url || '',
    full_name: row.full_name || '',
    ref: row.ref || '',
    commit_sha: row.commit_sha || '',
    status: row.status,
    report: parseJson(row.report_json, {}),
    markdown: row.markdown || '',
    coverage: parseJson(row.coverage_json, {}),
    created_at: row.created_at,
  };
}

export function listAnalyses(workspaceId, { limit = 30 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 30, 1), 100);
  return getDb().prepare(
    'SELECT id, workspace_id, connection_id, source_url, full_name, ref, commit_sha, status, report_json, coverage_json, created_at FROM repository_analyses WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?',
  ).all(workspaceId, capped).map((row) => {
    const item = hydrateAnalysis({ ...row, markdown: '' });
    return {
      ...item,
      report: {
        decision: item.report.decision,
        license: item.report.license,
        tree: item.report.tree,
        languages: item.report.languages,
        security: { counts: item.report.security?.counts || {} },
      },
      markdown: undefined,
    };
  });
}

export function getAnalysis(workspaceId, analysisId) {
  const row = getDb().prepare('SELECT * FROM repository_analyses WHERE id = ?').get(String(analysisId || ''));
  if (!row) throw new HttpError(404, 'Repository analysis not found');
  if (row.workspace_id !== workspaceId) throw new HttpError(403, 'Repository analysis belongs to another workspace');
  return hydrateAnalysis(row);
}

export function updateAnalysisAiInsights(workspaceId, analysisId, insights) {
  const analysis = getAnalysis(workspaceId, analysisId);
  const updated = { ...analysis.report, ai_insights: insights };
  const markdown = analysis.markdown + '\n## AI insights\n\n' +
    (insights.ok
      ? `${insights.summary || ''}\n\n${(insights.recommendations || []).map((r) => `- ${r}`).join('\n')}\n`
      : `AI insight generation did not complete: ${insights.error || 'provider unavailable'}. The local report above is unchanged.\n`);
  getDb().prepare('UPDATE repository_analyses SET report_json = ?, markdown = ?, status = ? WHERE id = ? AND workspace_id = ?')
    .run(JSON.stringify(updated), markdown, insights.ok ? 'complete' : 'ai_failed', analysis.id, workspaceId);
  return getAnalysis(workspaceId, analysisId);
}

export { decideIntegration, detectLicense, markdownReport };
