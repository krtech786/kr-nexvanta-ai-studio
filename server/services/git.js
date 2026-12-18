import fs from 'node:fs';
import path from 'node:path';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { assertApproved, consumeApproval } from './approvals.js';
import { getSecret, setSecret } from './secrets.js';
import { HttpError, runCommand, redact, ApprovalRequired } from '../security.js';

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

/**
 * Accept only a plain local branch name. Refspecs (`feature:main`, `+main`, `refs/heads/main`),
 * option-like values and protected branches are all rejected: `git push` would otherwise happily
 * write to main through a refspec even though the literal string is not "main".
 */
export function assertBranchAllowed(branch) {
  const value = String(branch || '').trim();
  if (!BRANCH_NAME.test(value)) throw new HttpError(400, `Invalid branch name: ${value}`);
  const short = value.replace(/^refs\/heads\//, '');
  if (PROTECTED_BRANCHES.has(short) || PROTECTED_BRANCHES.has(short.split('/').pop())) {
    throw new HttpError(403, `Branch "${short}" is protected: this studio never pushes to or modifies main/master.`);
  }
  return short;
}

function assertRemoteName(remote) {
  const value = String(remote || '').trim();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(value) || value.startsWith('-')) throw new HttpError(400, 'Invalid remote name');
  return value;
}

function q(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }

async function git(workspace, args, { timeoutMs = 20_000 } = {}) {
  return runCommand(`git ${args}`, { cwd: workspace.path, timeoutMs });
}

export async function gitStatus(workspace) {
  const result = await git(workspace, 'status --porcelain=v1 -b');
  if (result.code !== 0 && /not a git repository/i.test(result.stderr)) {
    return { initialized: false, branch: null, clean: null, changes: [], raw: '' };
  }
  const lines = result.stdout.split('\n').filter(Boolean);
  const head = lines.shift() || '';
  const branch = head.replace(/^##\s*/, '').split('...')[0].trim() || null;
  return {
    initialized: true, branch, clean: lines.length === 0,
    changes: lines.map((line) => ({ code: line.slice(0, 2), path: line.slice(3) })),
    raw: result.stdout,
  };
}

export async function gitDiff(workspace, { staged = false, path: rel } = {}) {
  const scope = rel ? ` -- ${q(rel)}` : '';
  const result = await git(workspace, `diff --no-color ${staged ? '--cached' : ''}${scope}`);
  const stat = await git(workspace, `diff --stat ${staged ? '--cached' : ''}${scope}`);
  if (result.code !== 0) throw new HttpError(400, redact(result.stderr || 'git diff failed'));
  return { diff: result.stdout.slice(0, 200_000), stat: stat.stdout.slice(0, 20_000) };
}

export async function gitCommit(workspace, message, actor = 'user') {
  if (!message || String(message).trim().length < 3) throw new HttpError(400, 'Commit message required');
  const add = await git(workspace, 'add -A');
  if (add.code !== 0) throw new HttpError(400, redact(add.stderr));
  const result = await git(workspace, `-c user.name=${q('Nexvanta Agent')} -c user.email=${q('agent@nexvanta.local')} commit -m ${q(message)}`);
  if (result.code !== 0) {
    if (/nothing to commit/i.test(result.stdout + result.stderr)) return { committed: false, message: 'Nothing to commit' };
    throw new HttpError(400, redact(result.stderr || result.stdout));
  }
  const head = (await git(workspace, 'rev-parse HEAD')).stdout.trim();
  appendJournal(workspace.id, 'git.commit', actor, { message: String(message).slice(0, 300), head });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'commit', head });
  return { committed: true, head, output: redact(result.stdout).slice(0, 2000) };
}

export async function gitLog(workspace, limit = 20) {
  const result = await git(workspace, `log --pretty=format:%h%x09%an%x09%ad%x09%s -n ${Math.min(Math.max(Number(limit) || 20, 1), 100)} --date=short`);
  if (result.code !== 0) return [];
  return result.stdout.split('\n').filter(Boolean).map((line) => {
    const [hash, author, date, ...subject] = line.split('\t');
    return { hash, author, date, subject: subject.join('\t') };
  });
}

export async function gitInit(workspace) {
  const exists = await git(workspace, 'rev-parse --is-inside-work-tree');
  if (exists.code === 0) return { initialized: true, already: true };
  const result = await git(workspace, 'init -q');
  if (result.code !== 0) throw new HttpError(400, redact(result.stderr));
  appendJournal(workspace.id, 'git.init', 'user', {});
  return { initialized: true, already: false };
}

export async function gitPush(workspace, { approvalId, remote = 'origin', branch } = {}) {
  const safeRemote = assertRemoteName(remote);
  const current = (await git(workspace, 'rev-parse --abbrev-ref HEAD')).stdout.trim();
  const targetBranch = assertBranchAllowed(branch || current);
  if (!approvalId) {
    throw new ApprovalRequired('git_push', { remote: safeRemote, branch: targetBranch, reason: 'Pushing publishes code to an external service.' });
  }
  const approval = assertApproved(workspace.id, approvalId, 'git_push');
  if (approval.payload?.branch && approval.payload.branch !== targetBranch) {
    throw new HttpError(403, 'Approval was issued for a different branch');
  }
  if (approval.payload?.remote && approval.payload.remote !== safeRemote) {
    throw new HttpError(403, 'Approval was issued for a different remote');
  }

  const dirty = (await git(workspace, 'status --porcelain')).stdout.trim();
  if (dirty) throw new HttpError(409, 'Uncommitted changes: commit before pushing so the remote matches a known state');

  const checks = await runPrePushChecks(workspace);
  consumeApproval(approval.id, 'git_push');
  const result = await git(workspace, `push ${q(safeRemote)} ${q(targetBranch)}`, { timeoutMs: 120_000 });
  if (result.code !== 0) throw new HttpError(502, `Push failed: ${redact(result.stderr).slice(0, 500)}`);
  const head = (await git(workspace, 'rev-parse HEAD')).stdout.trim();
  const remoteHead = (await git(workspace, `ls-remote ${q(safeRemote)} ${q(`refs/heads/${targetBranch}`)}`)).stdout.split(/\s+/)[0];
  const verified = Boolean(remoteHead) && remoteHead === head;
  appendJournal(workspace.id, 'git.push', 'user', {
    remote: safeRemote, branch: targetBranch, head, verified, pre_push_checks: checks.ran,
  });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'push', verified });
  return {
    pushed: verified, command_ok: true, verified, head, remote_head: remoteHead || null,
    remote: safeRemote, branch: targetBranch, checks,
  };
}

/**
 * Run the workspace's own test/build scripts before publishing. This is what makes "push only a
 * verified state" real for arbitrary projects. Workspaces can opt out with
 * settings.pre_push_checks = false; the journal records exactly what ran.
 */
async function runPrePushChecks(workspace) {
  if (workspace.settings?.pre_push_checks === false) return { ran: [], skipped: 'disabled by workspace setting' };
  const pkgPath = path.join(workspace.path, 'package.json');
  if (!fs.existsSync(pkgPath)) return { ran: [], skipped: 'no package.json' };
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch { return { ran: [], skipped: 'package.json is not valid JSON' }; }
  const scripts = pkg.scripts || {};
  const names = ['test', 'build'].filter((name) => typeof scripts[name] === 'string');
  if (names.length === 0) return { ran: [], skipped: 'no test or build script' };
  const runner = fs.existsSync(path.join(workspace.path, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
  const ran = [];
  for (const name of names) {
    const result = await runCommand(`${runner} run ${name}`, { cwd: workspace.path, timeoutMs: 300_000 });
    ran.push({ name, code: result.code, duration_ms: result.durationMs });
    if (result.code !== 0) {
      throw new HttpError(412, `Pre-push "${name}" failed (exit ${result.code}): ${redact(result.stderr || result.stdout).slice(0, 500)}`);
    }
  }
  return { ran, runner };
}

export async function gitRemotes(workspace) {
  const result = await git(workspace, 'remote -v');
  return result.stdout.split('\n').filter(Boolean).map((line) => {
    const [name, url, mode] = line.split(/\s+/);
    return { name, url, mode };
  });
}

export function setGitHubToken(token) {
  const value = String(token || '').trim();
  if (!value) throw new HttpError(400, 'Token required');
  if (value.length > 500) throw new HttpError(400, 'Token is too long');
  if (/\s/.test(value)) throw new HttpError(400, 'Token must not contain whitespace');
  setSecret('github:token', value);
}

function githubEnv() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || getSecret('github:token');
  if (!token) throw new HttpError(401, 'GitHub token not configured (Settings → GitHub token, or GH_TOKEN)');
  return { GH_TOKEN: token, GITHUB_TOKEN: token, GIT_TERMINAL_PROMPT: '0' };
}

export async function createGitHubRepo(workspace, { approvalId, name, privateRepo = true, push = false } = {}) {
  const repoName = String(name || workspace.slug).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80) || workspace.slug;
  if (push) {
    const current = (await git(workspace, 'rev-parse --abbrev-ref HEAD')).stdout.trim();
    assertBranchAllowed(current);
  }
  if (!approvalId) {
    throw new ApprovalRequired('github_create_repo', {
      name: repoName, private: privateRepo, push,
      reason: 'Creates a repository on an external service.',
    });
  }
  const approval = assertApproved(workspace.id, approvalId, 'github_create_repo');
  if (approval.payload?.name && approval.payload.name !== repoName) throw new HttpError(403, 'Approval was issued for a different repository name');
  if (approval.payload && 'private' in approval.payload && Boolean(approval.payload.private) !== Boolean(privateRepo)) {
    throw new HttpError(403, 'Approval was issued for a different repository visibility');
  }
  if (approval.payload && 'push' in approval.payload && Boolean(approval.payload.push) !== Boolean(push)) {
    throw new HttpError(403, 'Approval was issued without/with a push');
  }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || getSecret('github:token');
  if (!token) throw new HttpError(401, 'GitHub token not configured');
  consumeApproval(approval.id, 'github_create_repo');
  const result = await runCommand(
    `gh repo create ${q(repoName)} --${privateRepo ? 'private' : 'public'} --source ${q(workspace.path)} --remote origin ${push ? '--push' : ''}`,
    { cwd: workspace.path, timeoutMs: 120_000, env: { GH_TOKEN: token, GITHUB_TOKEN: token } },
  );
  if (result.code !== 0) throw new HttpError(502, `GitHub create failed: ${redact(result.stderr).slice(0, 600)}`);
  const view = await runCommand(`gh repo view ${q(repoName)} --json url,defaultBranchRef,isPrivate`, {
    cwd: workspace.path, timeoutMs: 30_000, env: { GH_TOKEN: token, GITHUB_TOKEN: token },
  });
  let verified = false;
  let repo = null;
  try {
    repo = JSON.parse(view.stdout);
    verified = !!repo.url;
  } catch { verified = false; }
  let pushed = null;
  if (push && verified) {
    const head = (await git(workspace, 'rev-parse HEAD')).stdout.trim();
    const remoteHead = (await git(workspace, 'ls-remote origin HEAD')).stdout.split(/\s+/)[0];
    pushed = Boolean(remoteHead) && remoteHead === head;
  }
  appendJournal(workspace.id, 'github.repo_created', 'user', { name: repoName, verified, pushed, private: privateRepo });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'github_create', verified });
  return { created: result.code === 0, verified, pushed, repo, output: redact(result.stdout + result.stderr).slice(0, 1000) };
}

export async function githubStatus() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || getSecret('github:token');
  if (!token) return { configured: false, authenticated: false };
  const result = await runCommand('gh api user --jq .login', {
    timeoutMs: 20_000, env: { GH_TOKEN: token, GITHUB_TOKEN: token },
  });
  return { configured: true, authenticated: result.code === 0, login: result.stdout.trim() || null, error: result.code === 0 ? null : redact(result.stderr).slice(0, 300) };
}

export { githubEnv };
