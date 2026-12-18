import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { assertApproved, consumeApproval } from './approvals.js';
import { createCheckpoint, restoreCheckpoint } from './checkpoints.js';
import { getRepositoryConnection, listRepositoryConnections } from './repository-intelligence.js';
import { getOAuthAccessToken } from './oauth.js';
import { secureRequest, parseJsonBody } from './http-client.js';
import { runGit, shellQuote } from './git-auth.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, ApprovalRequired, safeJoin, redact, sha256 } from '../security.js';

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.lock$)(?!.*[~^:?*[\\\s])[A-Za-z0-9._/-]{1,200}$/;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$|^[0-9a-f]{7,64}$/;
const MERGE_MAX_LINES = 1200;
const MERGE_MAX_CHARS = 160_000;
const PREVIEW_DIFF_CAP = 200_000;

function safeBranch(branch, fallback = 'main') {
  const value = String(branch || fallback).trim();
  if (!BRANCH_RE.test(value)) throw new HttpError(400, `Invalid branch name: ${value.slice(0, 80)}`);
  return value;
}

function isProtected(branch) {
  const short = String(branch || '').replace(/^refs\/heads\//, '');
  return PROTECTED_BRANCHES.has(short) || PROTECTED_BRANCHES.has(short.split('/').pop());
}

function assertWritableBranch(branch) {
  const value = safeBranch(branch);
  if (isProtected(value)) throw new HttpError(403, `Branch "${value}" is protected: this studio never modifies main/master.`);
  return value;
}

function safeRevision(ref) {
  const value = String(ref || '').trim();
  if (!value || value.startsWith('-') || !REVISION_RE.test(value) || value.includes('..') || value.includes('@{')) {
    throw new HttpError(400, 'Invalid revision/branch reference');
  }
  return value;
}

function safePath(rel) {
  const value = String(rel || '');
  if (!value || value.length > 400 || value.includes('\0') || value.includes('\n') || value.includes('\r') || value.includes('\\')) {
    throw new HttpError(400, 'Invalid repository path');
  }
  if (value.startsWith('/') || path.isAbsolute(value)) throw new HttpError(400, 'Path must be relative');
  const segments = value.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s === '.git' || s === '.nexvanta')) {
    throw new HttpError(400, 'Path traverses protected locations');
  }
  return value;
}

function repoRoot(workspace, connection) {
  const root = safeJoin(workspace.path, connection.local_path || '.');
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new HttpError(404, 'Repository directory not found');
  return root;
}

async function requireGitRepo(root) {
  const probe = await runGit(root, 'rev-parse --is-inside-work-tree', { timeoutMs: 10_000 });
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') {
    throw new HttpError(409, 'Repository directory is not a git working tree');
  }
  const top = await runGit(root, 'rev-parse --show-toplevel', { timeoutMs: 10_000 });
  if (top.code !== 0) throw new HttpError(409, 'Unable to resolve git repository root');
  return fs.realpathSync(top.stdout.trim());
}

function remoteUrl(connection) {
  const url = String(connection.url || '').trim();
  if (/^https:\/\//i.test(url)) return url.endsWith('.git') ? url : `${url}.git`;
  if (/^(file:\/\/|\/)/.test(url)) return url;
  throw new HttpError(400, 'Unsupported repository remote URL');
}

async function remoteToken(workspace, connection, { transport = secureRequest } = {}) {
  if (connection.auth_mode === 'oauth' && connection.oauth_connection_id) {
    return getOAuthAccessToken(workspace.id, connection.oauth_connection_id, { transport });
  }
  if (connection.private) throw new HttpError(401, 'Private repository requires an authorized OAuth connection');
  return null;
}

async function localStatus(root) {
  const result = await runGit(root, 'status --porcelain=v1 -b', { timeoutMs: 15_000 });
  if (result.code !== 0) throw new HttpError(409, `git status failed: ${redact(result.stderr).slice(0, 300)}`);
  const lines = result.stdout.split('\n').filter(Boolean);
  const head = lines.shift() || '';
  const branch = head.replace(/^##\s*/, '').split('...')[0].trim() || null;
  const changes = lines.map((line) => ({ code: line.slice(0, 2), path: line.slice(3) }));
  return { branch, clean: changes.length === 0, changes };
}

async function revParse(root, ref) {
  const res = await runGit(root, `rev-parse ${shellQuote(safeRevision(ref))}`, { timeoutMs: 10_000 });
  if (res.code !== 0) return null;
  return res.stdout.trim() || null;
}

function syncRunRow(row) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    connection_id: row.connection_id,
    direction: row.direction,
    branch: row.branch,
    base_commit: row.base_commit || '',
    target_commit: row.target_commit || '',
    status: row.status,
    preview: parseJson(row.preview_json, {}),
    approval_id: row.approval_id || null,
    checkpoint_id: row.checkpoint_id || null,
    result: parseJson(row.result_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getSyncRun(workspaceId, runId) {
  return syncRunRow(getSyncRunRow(workspaceId, runId));
}

function getSyncRunRow(workspaceId, runId) {
  const row = getDb().prepare('SELECT * FROM repo_sync_runs WHERE id = ?').get(String(runId || ''));
  if (!row) throw new HttpError(404, 'Sync run not found');
  if (row.workspace_id !== workspaceId) throw new HttpError(403, 'Sync run belongs to another workspace');
  return row;
}

export async function repositorySyncStatus(workspace, connectionId) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const status = await localStatus(root);
  const head = await revParse(root, 'HEAD');
  return {
    connection: {
      id: connection.id, full_name: connection.full_name, provider: connection.provider,
      url: connection.url, default_branch: connection.default_branch, local_path: connection.local_path,
      private: Boolean(connection.private), auth_mode: connection.auth_mode,
    },
    repo_path: path.relative(path.resolve(workspace.path), root).replace(/\\/g, '/') || '.',
    branch: status.branch,
    clean: status.clean,
    changes: status.changes,
    head,
    uncommitted_changes: !status.clean,
    protected_branches: [...PROTECTED_BRANCHES],
  };
}

export async function listBranches(workspace, connectionId) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const res = await runGit(root, `for-each-ref --format=${shellQuote('%(refname:short)')} refs/heads`, { timeoutMs: 10_000 });
  const local = res.code === 0 ? res.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  const status = await localStatus(root);
  return {
    connection_id: connection.id,
    current_branch: status.branch,
    remote_default_branch: connection.default_branch,
    local_branches: local,
    protected_branches: [...PROTECTED_BRANCHES],
    can_push_branch: (branch) => !isProtected(branch),
  };
}

export async function listCommits(workspace, { connectionId, branch = null, limit = 20 } = {}) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const ref = branch ? safeRevision(branch) : 'HEAD';
  const capped = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const res = await runGit(root, `log --pretty=format:%H%x09%h%x09%an%x09%ad%x09%s -n ${capped} --date=short ${shellQuote(ref)}`, { timeoutMs: 15_000 });
  if (res.code !== 0) throw new HttpError(400, `Unable to read commit history: ${redact(res.stderr).slice(0, 300)}`);
  return res.stdout.split('\n').filter(Boolean).map((line) => {
    const [hash, short, author, date, ...subject] = line.split('\t');
    return { hash, short_hash: short, author, date, subject: subject.join('\t') };
  });
}

export async function compareBranches(workspace, { connectionId, base, head, includeDiff = true } = {}) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const baseRef = safeRevision(base);
  const headRef = safeRevision(head);
  const baseSha = await revParse(root, baseRef);
  const headSha = await revParse(root, headRef);
  if (!baseSha || !headSha) throw new HttpError(404, 'One or both branches/revisions were not found');
  const mergeBaseRes = await runGit(root, `merge-base ${shellQuote(baseSha)} ${shellQuote(headSha)}`, { timeoutMs: 10_000 });
  const mergeBase = mergeBaseRes.code === 0 ? mergeBaseRes.stdout.trim() : null;
  const counts = await runGit(root, `rev-list --left-right --count ${shellQuote(baseSha)}...${shellQuote(headSha)}`, { timeoutMs: 15_000 });
  let behind = 0;
  let ahead = 0;
  if (counts.code === 0) {
    const [left, right] = counts.stdout.trim().split(/\s+/).map(Number);
    behind = left || 0;
    ahead = right || 0;
  }
  const nameStatus = await runGit(root, `diff --name-status ${shellQuote(baseSha)}...${shellQuote(headSha)}`, { timeoutMs: 20_000 });
  const files = nameStatus.code === 0
    ? nameStatus.stdout.split('\n').filter(Boolean).map((line) => {
      const parts = line.split('\t');
      return { status: parts[0], path: parts.slice(1).join('\t') };
    })
    : [];
  const log = await runGit(root, `log --pretty=format:%H%x09%h%x09%an%x09%ad%x09%s --date=short ${shellQuote(baseSha)}..${shellQuote(headSha)}`, { timeoutMs: 15_000 });
  const commits = log.code === 0 ? log.stdout.split('\n').filter(Boolean).map((line) => {
    const [hash, short, author, date, ...subject] = line.split('\t');
    return { hash, short_hash: short, author, date, subject: subject.join('\t') };
  }) : [];
  let diff = '';
  let truncated = false;
  if (includeDiff) {
    const diffRes = await runGit(root, `diff --no-color ${shellQuote(baseSha)}...${shellQuote(headSha)}`, { timeoutMs: 20_000, maxBytes: PREVIEW_DIFF_CAP });
    diff = diffRes.stdout;
    truncated = Boolean(diffRes.truncated);
  }
  return {
    connection_id: connection.id,
    base: baseRef, head: headRef, base_sha: baseSha, head_sha: headSha,
    merge_base: mergeBase, behind, ahead, commits, files, diff, diff_truncated: truncated,
    same: baseSha === headSha,
  };
}

export async function getFileDiff(workspace, { connectionId, base, head, path: relPath }) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const baseRef = safeRevision(base);
  const headRef = safeRevision(head);
  const validPath = safePath(relPath);
  const result = await runGit(root, `diff --no-color ${shellQuote(baseRef)}...${shellQuote(headRef)} -- ${shellQuote(validPath)}`, { timeoutMs: 20_000, maxBytes: PREVIEW_DIFF_CAP });
  if (result.code !== 0) throw new HttpError(400, `Unable to compute file diff: ${redact(result.stderr).slice(0, 300)}`);
  return {
    path: validPath, base: baseRef, head: headRef, diff: result.stdout, truncated: Boolean(result.truncated),
    binary: /Binary files? .* differ/.test(result.stdout),
  };
}

/* --------------------------- three-way merge ------------------------------ */

function splitLines(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n');
}

function diffHunks(baseLines, targetLines) {
  const m = baseLines.length;
  const n = targetLines.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = baseLines[i] === targetLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const hunks = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && baseLines[i] === targetLines[j]) { i += 1; j += 1; continue; }
    const start = i;
    const replacement = [];
    while (i < m || j < n) {
      if (i < m && j < n && baseLines[i] === targetLines[j]) break;
      if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) { replacement.push(targetLines[j]); j += 1; }
      else { i += 1; }
    }
    hunks.push({ start, end: i, replacement });
  }
  return hunks;
}

function rangesOverlap(a, b) {
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  if (a.start === a.end) return b.start <= a.start && a.start <= b.end;
  if (b.start === b.end) return a.start <= b.start && b.start <= a.end;
  return a.start < b.end && b.start < a.end;
}

function applyHunks(baseLines, start, end, hunks, replacement) {
  let cursor = start;
  for (const hunk of hunks) {
    replacement.push(...baseLines.slice(cursor, hunk.start));
    replacement.push(...hunk.replacement);
    cursor = hunk.end;
  }
  replacement.push(...baseLines.slice(cursor, end));
}

/**
 * Pure line-level three-way merge. Non-overlapping edits are merged; overlapping edits produce
 * standard conflict markers. Oversized or binary inputs are reported as conflicts.
 */
export function threeWayMergeText(baseText, localText, remoteText) {
  if (localText === remoteText) return { clean: true, content: localText, conflicts: [] };
  if (localText === baseText) return { clean: true, content: remoteText, conflicts: [] };
  if (remoteText === baseText) return { clean: true, content: localText, conflicts: [] };
  if (localText.includes('\0') || remoteText.includes('\0') || baseText.includes('\0')) {
    return { clean: false, content: null, conflicts: [{ type: 'binary' }] };
  }
  if (baseText.length + localText.length + remoteText.length > MERGE_MAX_CHARS) {
    return { clean: false, content: null, conflicts: [{ type: 'too_large' }] };
  }
  const baseLines = splitLines(baseText);
  const localLines = splitLines(localText);
  const remoteLines = splitLines(remoteText);
  if (baseLines.length > MERGE_MAX_LINES || localLines.length > MERGE_MAX_LINES || remoteLines.length > MERGE_MAX_LINES) {
    return { clean: false, content: null, conflicts: [{ type: 'too_many_lines' }] };
  }
  const localHunks = diffHunks(baseLines, localLines).map((h) => ({ ...h, side: 'local' }));
  const remoteHunks = diffHunks(baseLines, remoteLines).map((h) => ({ ...h, side: 'remote' }));
  const all = [...localHunks, ...remoteHunks].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const output = [];
  const conflictRanges = [];
  let pos = 0;
  let i = 0;
  while (i < all.length) {
    if (all[i].start < pos) {
      // Should be impossible with disjoint hunks per side; fall back to whole-file conflict.
      return { clean: false, content: null, conflicts: [{ type: 'overlap_internal' }] };
    }
    const group = [all[i]];
    let groupStart = all[i].start;
    let groupEnd = all[i].end;
    let j = i + 1;
    let changed = true;
    while (changed) {
      changed = false;
      while (j < all.length && all[j].start <= groupEnd) {
        const candidate = all[j];
        if (group.some((member) => member.side !== candidate.side && rangesOverlap(member, candidate))) {
          group.push(candidate);
          groupStart = Math.min(groupStart, candidate.start);
          groupEnd = Math.max(groupEnd, candidate.end);
          j += 1;
          changed = true;
        } else if (candidate.start === candidate.end && groupEnd === candidate.start && group.some((member) => member.side !== candidate.side)) {
          // Insertion exactly at edit boundary: keep conservative and treat as conflict.
          group.push(candidate);
          groupStart = Math.min(groupStart, candidate.start);
          groupEnd = Math.max(groupEnd, candidate.end);
          j += 1;
          changed = true;
        } else if (candidate.start < groupEnd) {
          // Same-side hunks never overlap; different side touching inside range is conflict.
          group.push(candidate);
          groupStart = Math.min(groupStart, candidate.start);
          groupEnd = Math.max(groupEnd, candidate.end);
          j += 1;
          changed = true;
        } else {
          break;
        }
      }
    }
    const localGroup = group.filter((h) => h.side === 'local');
    const remoteGroup = group.filter((h) => h.side === 'remote');
    if (localGroup.length && remoteGroup.length) {
      const localChunk = [];
      applyHunks(baseLines, groupStart, groupEnd, localGroup, localChunk);
      const remoteChunk = [];
      applyHunks(baseLines, groupStart, groupEnd, remoteGroup, remoteChunk);
      const localStr = localChunk.join('\n');
      const remoteStr = remoteChunk.join('\n');
      if (localStr === remoteStr) {
        output.push(...baseLines.slice(pos, groupStart), ...localChunk);
      } else {
        conflictRanges.push({ start: groupStart, end: groupEnd });
        output.push(
          ...baseLines.slice(pos, groupStart),
          '<<<<<<< local', localStr, '=======', remoteStr, '>>>>>>> remote',
        );
      }
    } else {
      const sideGroup = localGroup.length ? localGroup : remoteGroup;
      for (const hunk of sideGroup) {
        output.push(...baseLines.slice(pos, hunk.start), ...hunk.replacement);
        pos = hunk.end;
      }
      // pos already advanced for single-side hunks; skip generic base slice below.
      i = j;
      continue;
    }
    pos = groupEnd;
    i = j;
  }
  output.push(...baseLines.slice(pos));
  return {
    clean: conflictRanges.length === 0,
    content: conflictRanges.length === 0 ? output.join('\n') : null,
    conflict_markers: conflictRanges.length ? output.join('\n') : null,
    conflicts: conflictRanges.map((range) => ({ type: 'content', base_start: range.start, base_end: range.end })),
  };
}

async function readBlob(root, ref, relPath) {
  const res = await runGit(root, `show ${shellQuote(`${ref}:${relPath}`)}`, { timeoutMs: 15_000, maxBytes: 400_000 });
  if (res.code !== 0) return { exists: false, content: null, binary: false, truncated: false, sha: null };
  if (res.truncated) return { exists: true, content: null, binary: true, truncated: true, sha: sha256(res.stdout) };
  if (res.stdout.includes('\0')) return { exists: true, content: null, binary: true, truncated: false, sha: sha256(res.stdout) };
  return { exists: true, content: res.stdout, binary: false, truncated: false, sha: sha256(res.stdout) };
}

async function changedPaths(root, fromSha, toSha) {
  const res = await runGit(root, `diff --name-only ${shellQuote(fromSha)} ${shellQuote(toSha)}`, { timeoutMs: 20_000 });
  if (res.code !== 0) throw new HttpError(500, `Unable to list changed files: ${redact(res.stderr).slice(0, 200)}`);
  return res.stdout.split('\n').filter(Boolean).map(safePath);
}

async function fetchRemoteRef(workspace, connection, root, branch, { transport, url }) {
  const token = await remoteToken(workspace, connection, { transport });
  const refName = `refs/nexvanta/remotes/${connection.id}/${branch}`;
  const fetchRes = await runGit(
    root,
    `fetch --no-tags --no-recurse-submodules -- ${shellQuote(url)} ${shellQuote(`refs/heads/${branch}:${refName}`)}`,
    { token, timeoutMs: 120_000 },
  );
  if (fetchRes.code !== 0) {
    throw new HttpError(502, `Fetch failed for ${connection.full_name}@${branch}: ${redact(fetchRes.stderr || fetchRes.stdout).slice(0, 400)}`);
  }
  const sha = await revParse(root, refName);
  if (!sha) throw new HttpError(502, 'Fetched remote ref could not be resolved');
  return { refName, sha };
}

async function lsRemoteSha(workspace, connection, root, branch, { transport, url }) {
  const token = await remoteToken(workspace, connection, { transport });
  const res = await runGit(root, `ls-remote -- ${shellQuote(url)} ${shellQuote(`refs/heads/${branch}`)}`, { token, timeoutMs: 60_000 });
  if (res.code !== 0) throw new HttpError(502, `Unable to query remote branch: ${redact(res.stderr).slice(0, 300)}`);
  const line = res.stdout.split('\n').find((item) => item.trim());
  return line ? line.split(/\s+/)[0] : null;
}

async function buildPullPlan(root, localHead, remoteRef, baseSha) {
  const localChanges = await changedPaths(root, baseSha, localHead);
  const remoteChanges = await changedPaths(root, baseSha, remoteRef);
  const paths = [...new Set([...localChanges, ...remoteChanges])].sort();
  const files = [];
  const conflicts = [];
  const writes = [];
  const deletes = [];
  let totalPreviewChars = 0;
  const localChangedSet = new Set(localChanges);
  const remoteChangedSet = new Set(remoteChanges);
  for (const rel of paths) {
    const base = await readBlob(root, baseSha, rel);
    const local = await readBlob(root, localHead, rel);
    const remote = await readBlob(root, remoteRef, rel);
    const baseKey = base.exists ? (base.sha || (base.binary ? `bin` : null)) : null;
    const localKey = local.exists ? (local.sha || 'bin') : null;
    const remoteKey = remote.exists ? (remote.sha || 'bin') : null;
    const entry = {
      path: rel,
      local_changed: localChangedSet.has(rel),
      remote_changed: remoteChangedSet.has(rel),
      base: base.exists, local: local.exists, remote: remote.exists,
      binary: base.binary || local.binary || remote.binary,
      status: 'unchanged',
      action: 'none',
    };
    if (localKey === remoteKey) {
      entry.status = localChangedSet.has(rel) ? 'same_change' : 'unchanged';
    } else if (localKey === baseKey) {
      entry.status = remote.exists ? (base.exists || local.exists ? 'remote_modified' : 'remote_added') : 'remote_deleted';
      entry.action = remote.exists ? 'write' : 'delete';
      if (remote.exists) writes.push({ path: rel, content: remote.content, binary: remote.binary });
      else deletes.push(rel);
    } else if (remoteKey === baseKey) {
      entry.status = 'local_unchanged_remote';
      entry.action = 'keep_local';
    } else if (local.binary || remote.binary || base.binary) {
      entry.status = 'conflict';
      entry.conflict_type = 'binary';
      entry.action = 'conflict';
      conflicts.push({ path: rel, type: 'binary' });
    } else if (local.exists !== remote.exists) {
      entry.status = 'conflict';
      entry.conflict_type = local.exists ? 'delete_modify_local' : 'delete_modify_remote';
      entry.action = 'conflict';
      conflicts.push({
        path: rel, type: 'delete_modify',
        local_present: local.exists, remote_present: remote.exists,
        preview: local.exists ? 'Local keeps the file; remote deleted it.' : 'Remote keeps the file; local deleted it.',
      });
    } else {
      const merged = threeWayMergeText(base.content ?? '', local.content ?? '', remote.content ?? '');
      if (merged.clean && merged.content != null) {
        entry.status = 'auto_merged';
        entry.action = 'write';
        writes.push({ path: rel, content: merged.content, binary: false });
        if (totalPreviewChars < 20_000) {
          entry.preview = merged.content.slice(0, 2000);
          totalPreviewChars += entry.preview.length;
        }
      } else {
        entry.status = 'conflict';
        entry.conflict_type = merged.conflicts?.[0]?.type || 'content';
        entry.action = 'conflict';
        const markerPreview = merged.conflict_markers ? merged.conflict_markers.slice(0, 4000) : null;
        conflicts.push({
          path: rel, type: entry.conflict_type,
          local_preview: (local.content || '').slice(0, 2000),
          remote_preview: (remote.content || '').slice(0, 2000),
          conflict_preview: markerPreview,
        });
        if (markerPreview) entry.preview = markerPreview;
      }
    }
    files.push(entry);
  }
  const diffRes = await runGit(root, `diff --no-color ${shellQuote(baseSha)}...${shellQuote(remoteRef)}`, { timeoutMs: 20_000, maxBytes: PREVIEW_DIFF_CAP });
  const previewHash = sha256(JSON.stringify({
    base: baseSha, local: localHead, remote: remoteRef,
    files: files.map((f) => ({ path: f.path, status: f.status })),
  }));
  return {
    files,
    conflicts,
    writes,
    deletes,
    preview_hash: previewHash,
    summary: {
      total: files.length,
      remote_changes: files.filter((f) => f.remote_changed).length,
      local_changes: files.filter((f) => f.local_changed).length,
      writes: files.filter((f) => f.action === 'write').length,
      deletes: files.filter((f) => f.action === 'delete').length,
      conflicts: conflicts.length,
      auto_merged: files.filter((f) => f.status === 'auto_merged').length,
    },
    remote_diff: diffRes.code === 0 ? diffRes.stdout.slice(0, PREVIEW_DIFF_CAP) : '',
    remote_diff_truncated: Boolean(diffRes.truncated),
    truncated: totalPreviewChars >= 20_000,
  };
}

function persistRun({ workspaceId, connectionId, direction, branch, baseCommit, targetCommit, status, preview }) {
  const id = crypto.randomUUID();
  const at = now();
  getDb().prepare(
    `INSERT INTO repo_sync_runs (id, workspace_id, connection_id, direction, branch, base_commit, target_commit, status, preview_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, workspaceId, connectionId, direction, branch, baseCommit || '', targetCommit || '', status, JSON.stringify(preview), at, at);
  return id;
}

export async function createPullPreview(workspace, { connectionId, branch = null, transport = secureRequest } = {}) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const remoteBranch = safeBranch(branch || connection.default_branch);
  const url = remoteUrl(connection);
  const status = await localStatus(root);
  if (status.branch && isProtected(status.branch)) {
    throw new HttpError(403, `Current branch "${status.branch}" is protected; switch to a working branch before syncing.`);
  }
  const localHead = await revParse(root, 'HEAD');
  if (!localHead) throw new HttpError(409, 'Local repository has no commits');
  const fetched = await fetchRemoteRef(workspace, connection, root, remoteBranch, { transport, url });
  const mergeBaseRes = await runGit(root, `merge-base ${shellQuote(localHead)} ${shellQuote(fetched.refName)}`, { timeoutMs: 10_000 });
  if (mergeBaseRes.code !== 0) {
    throw new HttpError(409, 'Local and remote branches have no common history; manual merge required');
  }
  const baseSha = mergeBaseRes.stdout.trim();
  const plan = await buildPullPlan(root, localHead, fetched.refName, baseSha);
  const preview = {
    ...plan,
    branch: remoteBranch,
    local_branch: status.branch,
    local_commit: localHead,
    remote_commit: fetched.sha,
    merge_base: baseSha,
    working_tree: { clean: status.clean, changes: status.changes },
    approval_action: 'repository_sync_pull',
    resolution_options: ['ours', 'theirs', 'content'],
    note: 'Preview only. Applying requires explicit approval, clean working tree, and resolutions for all conflicts.',
  };
  const runId = persistRun({
    workspaceId: workspace.id, connectionId: connection.id, direction: 'pull', branch: remoteBranch,
    baseCommit: baseSha, targetCommit: fetched.sha, status: 'preview', preview,
  });
  appendJournal(workspace.id, 'repo_sync.preview', 'user', {
    run_id: runId, connection_id: connection.id, direction: 'pull', branch: remoteBranch,
    local_commit: localHead, remote_commit: fetched.sha, conflicts: plan.summary.conflicts,
    changes: plan.summary.remote_changes, clean_tree: status.clean,
  });
  return syncRunRow(getSyncRunRow(workspace.id, runId));
}

export async function createPushPreview(workspace, { connectionId, branch = null, transport = secureRequest } = {}) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const status = await localStatus(root);
  const targetBranch = assertWritableBranch(branch || status.branch || connection.default_branch);
  const url = remoteUrl(connection);
  const localHead = await revParse(root, 'HEAD');
  if (!localHead) throw new HttpError(409, 'Local repository has no commits to push');
  const sourceBranch = status.branch;
  const sourceRef = targetBranch === sourceBranch ? 'HEAD' : `refs/heads/${safeBranch(targetBranch)}`;
  const sourceSha = await revParse(root, sourceRef);
  if (!sourceSha) throw new HttpError(404, `Local branch "${targetBranch}" not found`);
  const remoteSha = await lsRemoteSha(workspace, connection, root, targetBranch, { transport, url });
  let aheadCommits = [];
  let behindCount = 0;
  let files = [];
  let diff = '';
  let diffTruncated = false;
  if (remoteSha) {
    const fetched = await fetchRemoteRef(workspace, connection, root, targetBranch, { transport, url });
    if (fetched.sha !== remoteSha) {
      // Refresh sha in case branch moved during fetch.
    }
    const counts = await runGit(root, `rev-list --left-right --count ${shellQuote(remoteSha)}...${shellQuote(sourceSha)}`, { timeoutMs: 15_000 });
    if (counts.code === 0) {
      const [left, right] = counts.stdout.trim().split(/\s+/).map(Number);
      behindCount = left || 0;
      aheadCommits = [];
    }
    const log = await runGit(root, `log --pretty=format:%H%x09%h%x09%an%x09%ad%x09%s --date=short ${shellQuote(remoteSha)}..${shellQuote(sourceSha)}`, { timeoutMs: 15_000 });
    if (log.code === 0) {
      aheadCommits = log.stdout.split('\n').filter(Boolean).map((line) => {
        const [hash, short, author, date, ...subject] = line.split('\t');
        return { hash, short_hash: short, author, date, subject: subject.join('\t') };
      });
    }
    const ns = await runGit(root, `diff --name-status ${shellQuote(remoteSha)}...${shellQuote(sourceSha)}`, { timeoutMs: 20_000 });
    if (ns.code === 0) files = ns.stdout.split('\n').filter(Boolean).map((line) => {
      const parts = line.split('\t');
      return { status: parts[0], path: parts.slice(1).join('\t') };
    });
    const diffRes = await runGit(root, `diff --no-color ${shellQuote(remoteSha)}...${shellQuote(sourceSha)}`, { timeoutMs: 20_000, maxBytes: PREVIEW_DIFF_CAP });
    diff = diffRes.stdout;
    diffTruncated = Boolean(diffRes.truncated);
  } else {
    // New remote branch: all commits on local branch are ahead.
    const log = await runGit(root, `log --pretty=format:%H%x09%h%x09%an%x09%ad%x09%s -n 50 --date=short ${shellQuote(sourceSha)}`, { timeoutMs: 15_000 });
    if (log.code === 0) {
      aheadCommits = log.stdout.split('\n').filter(Boolean).map((line) => {
        const [hash, short, author, date, ...subject] = line.split('\t');
        return { hash, short_hash: short, author, date, subject: subject.join('\t') };
      });
    }
  }
  const cleanForPush = status.clean;
  const canApply = cleanForPush && aheadCommits.length > 0 && behindCount === 0 && !isProtected(targetBranch);
  const blockers = [];
  if (!cleanForPush) blockers.push('Uncommitted working-tree changes must be committed first (never auto-stashed or overwritten).');
  if (aheadCommits.length === 0) blockers.push('No local commits ahead of the remote branch.');
  if (behindCount > 0) blockers.push(`Remote branch has ${behindCount} commit(s) not in local branch; pull and resolve first.`);
  if (isProtected(targetBranch)) blockers.push('main/master are protected and never pushed to.');
  const preview = {
    branch: targetBranch,
    local_branch: sourceBranch,
    local_commit: sourceSha,
    remote_commit: remoteSha,
    ahead: aheadCommits.length,
    behind: behindCount,
    commits: aheadCommits,
    files,
    diff,
    diff_truncated: diffTruncated,
    working_tree: { clean: status.clean, changes: status.changes },
    can_apply: canApply,
    blockers,
    approval_action: 'repository_sync_push',
    preview_hash: sha256(JSON.stringify({ branch: targetBranch, source: sourceSha, remote: remoteSha, files })),
    note: 'Preview only. Pushing requires explicit approval, a clean working tree, and never force-pushes.',
  };
  const runId = persistRun({
    workspaceId: workspace.id, connectionId: connection.id, direction: 'push', branch: targetBranch,
    baseCommit: remoteSha || '', targetCommit: sourceSha, status: 'preview', preview,
  });
  appendJournal(workspace.id, 'repo_sync.preview', 'user', {
    run_id: runId, connection_id: connection.id, direction: 'push', branch: targetBranch,
    head: sourceSha, remote_commit: remoteSha, ahead: aheadCommits.length, behind: behindCount,
    can_apply: canApply, clean_tree: status.clean,
  });
  return syncRunRow(getSyncRunRow(workspace.id, runId));
}

function normalizeResolution(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const choice = raw.toLowerCase();
    if (['ours', 'local', 'keep_local'].includes(choice)) return { choice: 'ours' };
    if (['theirs', 'remote', 'take_remote'].includes(choice)) return { choice: 'theirs' };
    throw new HttpError(400, 'Resolution must be "ours", "theirs" or {choice:"content",content:"..."}');
  }
  if (typeof raw !== 'object') throw new HttpError(400, 'Invalid conflict resolution');
  const choice = String(raw.choice || '').toLowerCase();
  if (['ours', 'local', 'keep_local'].includes(choice)) return { choice: 'ours' };
  if (['theirs', 'remote', 'take_remote'].includes(choice)) return { choice: 'theirs' };
  if (choice === 'content' || choice === 'custom') {
    if (typeof raw.content !== 'string') throw new HttpError(400, 'Custom resolution requires content string');
    if (Buffer.byteLength(raw.content) > 1024 * 1024) throw new HttpError(413, 'Resolution content is too large');
    return { choice: 'content', content: raw.content };
  }
  throw new HttpError(400, 'Resolution choice must be ours, theirs or content');
}

export async function applyPullSync(workspace, runId, { approvalId = null, resolutions = {}, transport = secureRequest } = {}) {
  const run = getSyncRunRow(workspace.id, runId);
  if (run.direction !== 'pull') throw new HttpError(400, 'Sync run is not a pull preview');
  if (run.status !== 'preview') throw new HttpError(409, `Sync run is ${run.status}, not a pending preview`);
  const connection = getRepositoryConnection(workspace.id, run.connection_id);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const storedPreview = parseJson(run.preview_json, {});
  const branch = assertWritableBranch(run.branch);
  const status = await localStatus(root);
  if (status.branch && isProtected(status.branch)) throw new HttpError(403, `Current branch "${status.branch}" is protected`);
  if (!status.clean) throw new HttpError(409, 'Uncommitted changes detected: commit or discard them manually before pulling (never auto-overwritten)');
  const localHead = await revParse(root, 'HEAD');
  if (localHead !== storedPreview.local_commit) throw new HttpError(409, 'Local branch changed since preview; generate a new preview');
  const approval = approvalId ? assertApproved(workspace.id, approvalId, 'repository_sync_pull') : null;
  if (!approvalId) {
    throw new ApprovalRequired('repository_sync_pull', {
      run_id: run.id, connection_id: connection.id, branch, preview_hash: storedPreview.preview_hash,
      local_commit: localHead, remote_commit: storedPreview.remote_commit, conflicts: storedPreview.conflicts?.length || 0,
      reason: 'Applying remote changes writes to the local working tree.',
    });
  }
  if (approval.payload?.run_id && approval.payload.run_id !== run.id) throw new HttpError(403, 'Approval was issued for a different sync run');
  if (approval.payload?.branch && approval.payload.branch !== branch) throw new HttpError(403, 'Approval was issued for a different branch');
  if (approval.payload?.preview_hash && approval.payload.preview_hash !== storedPreview.preview_hash) throw new HttpError(403, 'Approval preview hash does not match');
  if (approval.payload?.connection_id && approval.payload.connection_id !== connection.id) throw new HttpError(403, 'Approval was issued for a different connection');

  const url = remoteUrl(connection);
  const fetched = await fetchRemoteRef(workspace, connection, root, branch, { transport, url });
  if (fetched.sha !== storedPreview.remote_commit) {
    throw new HttpError(409, 'Remote branch changed since preview; generate a new preview before applying');
  }
  const plan = await buildPullPlan(root, localHead, fetched.refName, storedPreview.merge_base);
  if (plan.preview_hash !== storedPreview.preview_hash) {
    throw new HttpError(409, 'Sync preview is stale; generate a new preview');
  }
  const conflictPaths = new Set(plan.conflicts.map((c) => c.path));
  const normalized = {};
  for (const [rel, raw] of Object.entries(resolutions || {})) {
    const valid = safePath(rel);
    if (!conflictPaths.has(valid)) throw new HttpError(400, `Path "${valid}" is not in conflict`);
    normalized[valid] = normalizeResolution(raw);
  }
  const unresolved = plan.conflicts.filter((c) => !normalized[c.path]);
  if (unresolved.length > 0) {
    throw new HttpError(409, 'All merge conflicts must be resolved before applying', {
      code: 'merge_conflicts', unresolved: unresolved.map((c) => ({ path: c.path, type: c.type })),
    });
  }
  const checkpoint = createCheckpoint(workspace, `pre-pull ${connection.full_name}@${branch}`, 'system');
  consumeApproval(approval.id, 'repository_sync_pull');
  const written = [];
  const deleted = [];
  const usedResolutions = [];
  try {
    for (const item of plan.writes) {
      if (conflictPaths.has(item.path)) continue;
      const target = safeJoin(root, item.path);
      if (item.binary || item.content == null) throw new HttpError(409, `Binary file change requires manual sync: ${item.path}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, item.content, 'utf8');
      written.push(item.path);
    }
    for (const rel of plan.deletes) {
      if (conflictPaths.has(rel)) continue;
      const target = safeJoin(root, rel);
      if (fs.existsSync(target)) { fs.unlinkSync(target); deleted.push(rel); }
    }
    for (const conflict of plan.conflicts) {
      const resolution = normalized[conflict.path];
      const target = safeJoin(root, conflict.path);
      if (resolution.choice === 'ours') {
        usedResolutions.push({ path: conflict.path, choice: 'ours' });
        continue;
      }
      if (resolution.choice === 'theirs') {
        const remoteBlob = await readBlob(root, fetched.refName, conflict.path);
        if (!remoteBlob.exists) {
          if (fs.existsSync(target)) { fs.unlinkSync(target); deleted.push(conflict.path); }
        } else {
          if (remoteBlob.binary || remoteBlob.content == null) throw new HttpError(409, `Binary conflict requires manual resolution: ${conflict.path}`);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, remoteBlob.content, 'utf8');
          written.push(conflict.path);
        }
        usedResolutions.push({ path: conflict.path, choice: 'theirs' });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, resolution.content, 'utf8');
      written.push(conflict.path);
      usedResolutions.push({ path: conflict.path, choice: 'content' });
    }
    const commit = { committed: false, head: localHead };
    const commitRes = await runGit(root, 'status --porcelain', { timeoutMs: 15_000 });
    const ancestorCheck = await runGit(root, `merge-base --is-ancestor ${shellQuote(fetched.sha)} ${shellQuote(localHead)}`, { timeoutMs: 10_000 });
    const alreadyMerged = ancestorCheck.code === 0;
    if (commitRes.stdout.trim() || !alreadyMerged) {
      if (commitRes.stdout.trim()) {
        const add = await runGit(root, 'add -A', { timeoutMs: 30_000 });
        if (add.code !== 0) throw new HttpError(500, `Unable to stage synced files: ${redact(add.stderr).slice(0, 300)}`);
      }
      const treeRes = await runGit(root, 'write-tree', { timeoutMs: 30_000 });
      if (treeRes.code !== 0) throw new HttpError(500, `Unable to write tree for sync commit: ${redact(treeRes.stderr).slice(0, 300)}`);
      const treeSha = treeRes.stdout.trim();
      const message = `sync: merge ${connection.full_name}@${branch} ${String(fetched.sha).slice(0, 7)}`;
      const parents = fetched.sha === localHead ? `-p ${shellQuote(localHead)}` : `-p ${shellQuote(localHead)} -p ${shellQuote(fetched.sha)}`;
      const commitTree = await runGit(
        root,
        `-c user.name=${shellQuote('Nexvanta Sync')} -c user.email=${shellQuote('sync@nexvanta.local')} commit-tree ${shellQuote(treeSha)} ${parents} -m ${shellQuote(message)}`,
        { timeoutMs: 30_000 },
      );
      if (commitTree.code !== 0) throw new HttpError(500, `Synced files applied but local commit failed: ${redact(commitTree.stderr).slice(0, 300)}`);
      const newCommit = commitTree.stdout.trim();
      const updateRef = await runGit(root, `update-ref HEAD ${shellQuote(newCommit)} ${shellQuote(localHead)}`, { timeoutMs: 15_000 });
      if (updateRef.code !== 0) throw new HttpError(500, `Unable to update local branch: ${redact(updateRef.stderr).slice(0, 300)}`);
      commit.committed = true;
      commit.head = newCommit;
    }
    const at = now();
    const result = {
      applied: true, approval_id: approval.id, written, deleted, resolutions: usedResolutions,
      checkpoint_id: checkpoint.id, previous_local_commit: localHead, local_commit: commit.head || localHead,
      commit, remote_commit: fetched.sha, branch, merge_commit: Boolean(commit.committed),
    };
    getDb().prepare(
      `UPDATE repo_sync_runs SET status='completed', approval_id=?, checkpoint_id=?, result_json=?, updated_at=? WHERE id=?`,
    ).run(approval.id, checkpoint.id, JSON.stringify(result), at, run.id);
    getDb().prepare(
      'UPDATE repository_connections SET last_synced_commit=?, last_synced_at=?, updated_at=? WHERE id=?',
    ).run(commit.head || localHead, at, at, connection.id);
    appendJournal(workspace.id, 'repo_sync.pull_applied', 'user', {
      run_id: run.id, connection_id: connection.id, branch, remote_commit: fetched.sha,
      local_commit: commit.head || localHead, written: written.length, deleted: deleted.length,
      conflicts_resolved: usedResolutions.length, checkpoint_id: checkpoint.id, approval_id: approval.id,
    });
    emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'sync_pull', run_id: run.id });
    return syncRunRow(getSyncRunRow(workspace.id, run.id));
  } catch (err) {
    const message = redact(err?.message || 'Pull apply failed').slice(0, 500);
    getDb().prepare(
      "UPDATE repo_sync_runs SET status='failed', approval_id=?, checkpoint_id=?, result_json=?, updated_at=? WHERE id=?",
    ).run(approval.id, checkpoint.id, JSON.stringify({ applied: false, error: message, checkpoint_id: checkpoint.id }), now(), run.id);
    appendJournal(workspace.id, 'repo_sync.failed', 'system', {
      run_id: run.id, connection_id: connection.id, direction: 'pull', branch, error: message,
    });
    throw err;
  }
}

export async function applyPushSync(workspace, runId, { approvalId = null, transport = secureRequest } = {}) {
  const run = getSyncRunRow(workspace.id, runId);
  if (run.direction !== 'push') throw new HttpError(400, 'Sync run is not a push preview');
  if (run.status !== 'preview') throw new HttpError(409, `Sync run is ${run.status}, not a pending preview`);
  const connection = getRepositoryConnection(workspace.id, run.connection_id);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const storedPreview = parseJson(run.preview_json, {});
  const branch = assertWritableBranch(run.branch);
  if (!storedPreview.can_apply) {
    throw new HttpError(409, 'Push preview is not applicable', { blockers: storedPreview.blockers || [] });
  }
  if (!approvalId) {
    throw new ApprovalRequired('repository_sync_push', {
      run_id: run.id, connection_id: connection.id, branch, preview_hash: storedPreview.preview_hash,
      head: storedPreview.local_commit, remote_commit: storedPreview.remote_commit, ahead: storedPreview.ahead,
      reason: 'Pushing publishes commits to an external repository.',
    });
  }
  const approval = assertApproved(workspace.id, approvalId, 'repository_sync_push');
  if (approval.payload?.run_id && approval.payload.run_id !== run.id) throw new HttpError(403, 'Approval was issued for a different sync run');
  if (approval.payload?.branch && approval.payload.branch !== branch) throw new HttpError(403, 'Approval was issued for a different branch');
  if (approval.payload?.preview_hash && approval.payload.preview_hash !== storedPreview.preview_hash) throw new HttpError(403, 'Approval preview hash does not match');
  if (approval.payload?.connection_id && approval.payload.connection_id !== connection.id) throw new HttpError(403, 'Approval was issued for a different connection');
  const status = await localStatus(root);
  const currentBranch = status.branch;
  if (currentBranch && isProtected(currentBranch)) throw new HttpError(403, `Current branch "${currentBranch}" is protected`);
  if (!status.clean) {
    throw new HttpError(409, 'Uncommitted changes detected: commit or discard them manually before pushing (never auto-overwritten)');
  }
  const sourceRef = branch === currentBranch ? 'HEAD' : `refs/heads/${safeBranch(branch)}`;
  const sourceSha = await revParse(root, sourceRef);
  if (!sourceSha) throw new HttpError(404, `Local branch "${branch}" not found`);
  if (sourceSha !== storedPreview.local_commit) throw new HttpError(409, 'Local branch changed since preview; generate a new preview');
  const url = remoteUrl(connection);
  const remoteSha = await lsRemoteSha(workspace, connection, root, branch, { transport, url });
  if ((remoteSha || null) !== (storedPreview.remote_commit || null)) {
    throw new HttpError(409, 'Remote branch changed since preview; generate a new preview');
  }
  consumeApproval(approval.id, 'repository_sync_push');
  const token = await remoteToken(workspace, connection, { transport });
  const refspec = branch === currentBranch ? `HEAD:refs/heads/${branch}` : `${sourceRef}:refs/heads/${branch}`;
  const pushRes = await runGit(root, `push -- ${shellQuote(url)} ${shellQuote(refspec)}`, { token, timeoutMs: 120_000 });
  if (pushRes.code !== 0) {
    const message = redact(pushRes.stderr || pushRes.stdout).slice(0, 500);
    getDb().prepare("UPDATE repo_sync_runs SET status='failed', approval_id=?, result_json=?, updated_at=? WHERE id=?")
      .run(approval.id, JSON.stringify({ pushed: false, error: message }), now(), run.id);
    appendJournal(workspace.id, 'repo_sync.failed', 'system', {
      run_id: run.id, connection_id: connection.id, direction: 'push', branch, error: message,
    });
    throw new HttpError(502, `Push failed: ${message}`);
  }
  const verifiedRemote = await lsRemoteSha(workspace, connection, root, branch, { transport, url });
  const verified = verifiedRemote === sourceSha;
  const at = now();
  const result = {
    pushed: true, verified, head: sourceSha, remote_head: verifiedRemote, branch,
    approval_id: approval.id, remote_url: connection.url,
  };
  getDb().prepare(
    "UPDATE repo_sync_runs SET status=?, approval_id=?, result_json=?, updated_at=? WHERE id=?",
  ).run(verified ? 'completed' : 'failed', approval.id, JSON.stringify(result), at, run.id);
  if (verified) {
    getDb().prepare('UPDATE repository_connections SET last_synced_commit=?, last_synced_at=?, updated_at=? WHERE id=?')
      .run(sourceSha, at, at, connection.id);
  }
  appendJournal(workspace.id, 'repo_sync.pushed', 'user', {
    run_id: run.id, connection_id: connection.id, branch, head: sourceSha,
    remote_head: verifiedRemote, verified, approval_id: approval.id,
  });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'sync_push', run_id: run.id, verified });
  if (!verified) throw new HttpError(502, 'Push command succeeded but remote head did not match; not claiming success');
  return syncRunRow(getSyncRunRow(workspace.id, run.id));
}

export function listSyncHistory(workspaceId, { connectionId = null, limit = 50 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const rows = connectionId
    ? getDb().prepare('SELECT * FROM repo_sync_runs WHERE workspace_id = ? AND connection_id = ? ORDER BY created_at DESC LIMIT ?').all(workspaceId, connectionId, capped)
    : getDb().prepare('SELECT * FROM repo_sync_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?').all(workspaceId, capped);
  const connections = new Map(listRepositoryConnections(workspaceId).map((c) => [c.id, c]));
  return rows.map((row) => ({
    ...syncRunRow(row),
    connection_full_name: connections.get(row.connection_id)?.full_name || null,
    can_rollback: Boolean(row.checkpoint_id) && row.direction === 'pull' && ['completed', 'failed', 'rolled_back'].includes(row.status),
  }));
}

export async function rollbackSyncRun(workspace, runId, { approvalId = null } = {}) {
  const run = getSyncRunRow(workspace.id, runId);
  if (!run.checkpoint_id) throw new HttpError(409, 'Sync run has no rollback checkpoint');
  if (run.direction !== 'pull') throw new HttpError(400, 'Only pull sync runs can be rolled back');
  if (run.status === 'rolled_back') throw new HttpError(409, 'Sync run was already rolled back');
  if (!approvalId) {
    throw new ApprovalRequired('repository_sync_rollback', {
      run_id: run.id, connection_id: run.connection_id, checkpoint_id: run.checkpoint_id, branch: run.branch,
      reason: 'Rollback restores the workspace to the pre-sync checkpoint and overwrites current files.',
    });
  }
  const approval = assertApproved(workspace.id, approvalId, 'repository_sync_rollback');
  if (approval.payload?.run_id && approval.payload.run_id !== run.id) throw new HttpError(403, 'Approval was issued for a different sync run');
  if (approval.payload?.checkpoint_id && approval.payload.checkpoint_id !== run.checkpoint_id) throw new HttpError(403, 'Approval checkpoint mismatch');
  const connection = getRepositoryConnection(workspace.id, run.connection_id);
  const root = await requireGitRepo(repoRoot(workspace, connection));
  const resultBefore = parseJson(run.result_json, {});
  const syncCommit = resultBefore.local_commit || null;
  const previousCommit = resultBefore.previous_local_commit || parseJson(run.preview_json, {}).local_commit || null;
  const currentHead = await revParse(root, 'HEAD');
  if (syncCommit && currentHead && currentHead !== syncCommit) {
    throw new HttpError(409, 'Repository has newer commits after this sync; refusing to roll back automatically');
  }
  const status = await localStatus(root);
  if (status.branch && isProtected(status.branch)) throw new HttpError(403, `Current branch "${status.branch}" is protected`);
  consumeApproval(approval.id, 'repository_sync_rollback');
  const restored = restoreCheckpoint(run.checkpoint_id, workspace, 'user');
  let historyReset = false;
  if (previousCommit && syncCommit && currentHead === syncCommit && status.clean) {
    const reset = await runGit(root, `reset --mixed ${shellQuote(previousCommit)}`, { timeoutMs: 20_000 });
    historyReset = reset.code === 0;
  }
  const at = now();
  const result = {
    ...resultBefore,
    rollback: {
      restored: restored.restored, safety_checkpoint_id: restored.safety_checkpoint_id,
      files: restored.files, approval_id: approval.id, history_reset: historyReset,
      previous_commit: previousCommit,
    },
  };
  getDb().prepare("UPDATE repo_sync_runs SET status='rolled_back', result_json=?, updated_at=? WHERE id=?")
    .run(JSON.stringify(result), at, run.id);
  appendJournal(workspace.id, 'repo_sync.rolled_back', 'user', {
    run_id: run.id, connection_id: run.connection_id, checkpoint_id: run.checkpoint_id,
    safety_checkpoint_id: restored.safety_checkpoint_id, files: restored.files,
    approval_id: approval.id, history_reset: historyReset,
  });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'sync_rollback', run_id: run.id });
  return {
    rolled_back: true,
    run: syncRunRow(getSyncRunRow(workspace.id, run.id)),
    restored_checkpoint_id: restored.restored,
    safety_checkpoint_id: restored.safety_checkpoint_id,
    files: restored.files,
    history_reset: historyReset,
  };
}

export async function createPullRequest(workspace, {
  connectionId, title, body = '', head, base = null, approvalId = null, transport = secureRequest,
} = {}) {
  const connection = getRepositoryConnection(workspace.id, connectionId);
  if (connection.provider !== 'github') throw new HttpError(400, 'Pull request creation is only supported for GitHub connections');
  const headBranch = assertWritableBranch(head || connection.default_branch);
  const baseBranch = safeBranch(base || connection.default_branch);
  if (headBranch === baseBranch) throw new HttpError(400, 'Pull request head and base branches must differ');
  const cleanTitle = String(title || '').trim();
  if (cleanTitle.length < 3 || cleanTitle.length > 200) throw new HttpError(400, 'Pull request title must be 3–200 characters');
  const cleanBody = String(body || '').slice(0, 20_000);
  if (connection.private && connection.auth_mode !== 'oauth') throw new HttpError(401, 'Private repository requires an authorized OAuth connection');
  if (connection.auth_mode !== 'oauth' || !connection.oauth_connection_id) {
    throw new HttpError(401, 'GitHub OAuth connection required to create pull requests');
  }
  if (!approvalId) {
    throw new ApprovalRequired('repository_sync_pr', {
      connection_id: connection.id, head: headBranch, base: baseBranch, title: cleanTitle,
      body_sha256: sha256(cleanBody),
      reason: 'Creating a pull request writes to an external GitHub repository.',
    });
  }
  const approval = assertApproved(workspace.id, approvalId, 'repository_sync_pr');
  if (approval.payload?.connection_id && approval.payload.connection_id !== connection.id) throw new HttpError(403, 'Approval was issued for a different connection');
  if (approval.payload?.head && approval.payload.head !== headBranch) throw new HttpError(403, 'Approval was issued for a different head branch');
  if (approval.payload?.base && approval.payload.base !== baseBranch) throw new HttpError(403, 'Approval was issued for a different base branch');
  if (approval.payload?.title && approval.payload.title !== cleanTitle) throw new HttpError(403, 'Approval was issued for a different title');
  if (approval.payload?.body_sha256 && approval.payload.body_sha256 !== sha256(cleanBody)) throw new HttpError(403, 'Approval was issued for different pull request details');
  const token = await getOAuthAccessToken(workspace.id, connection.oauth_connection_id, { transport });
  consumeApproval(approval.id, 'repository_sync_pr');
  const url = `https://api.github.com/repos/${encodeURIComponent(connection.owner)}/${encodeURIComponent(connection.name)}/pulls`;
  let result;
  try {
    result = await transport({
      method: 'POST',
      url,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'NexvantaStudio/0.1 (+local)',
      },
      body: JSON.stringify({ title: cleanTitle, body: cleanBody, head: headBranch, base: baseBranch }),
      maxBytes: 512 * 1024,
      timeoutMs: 20_000,
    });
  } catch (err) {
    appendJournal(workspace.id, 'repo_sync.pr_failed', 'system', {
      connection_id: connection.id, head: headBranch, base: baseBranch, error: redact(err?.message || 'network error').slice(0, 300),
    });
    throw err;
  }
  if (result.status < 200 || result.status >= 300) {
    const parsed = parseJsonBody(result.text) || {};
    const message = redact(String(parsed.message || `HTTP ${result.status}`)).slice(0, 300);
    appendJournal(workspace.id, 'repo_sync.pr_failed', 'system', {
      connection_id: connection.id, head: headBranch, base: baseBranch, status: result.status, error: message,
    });
    throw new HttpError(result.status === 422 ? 409 : 502, `Pull request creation failed: ${message}`);
  }
  const parsed = parseJsonBody(result.text) || {};
  if (!parsed.number || !parsed.html_url) throw new HttpError(502, 'GitHub returned an incomplete pull request response');
  const pr = {
    number: Number(parsed.number),
    html_url: String(parsed.html_url),
    state: String(parsed.state || 'open'),
    title: String(parsed.title || cleanTitle),
    head: headBranch,
    base: baseBranch,
    verified: Boolean(parsed.html_url && parsed.number),
  };
  appendJournal(workspace.id, 'repo_sync.pull_request_created', 'user', {
    connection_id: connection.id, approval_id: approval.id, number: pr.number, html_url: pr.html_url,
    head: headBranch, base: baseBranch, verified: pr.verified,
  });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'pull_request_created', number: pr.number });
  return { created: true, pull_request: pr, approval_id: approval.id };
}

export { PROTECTED_BRANCHES, isProtected, assertWritableBranch };
