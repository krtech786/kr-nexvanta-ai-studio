import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { assertApproved } from './approvals.js';
import { getSecret, setSecret } from './secrets.js';
import { HttpError, runCommand, redact, ApprovalRequired } from '../security.js';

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
  if (!approvalId) {
    throw new ApprovalRequired('git_push', { remote, branch, reason: 'Pushing publishes code to an external service.' });
  }
  assertApproved(workspace.id, approvalId, 'git_push');
  const current = (await git(workspace, 'rev-parse --abbrev-ref HEAD')).stdout.trim();
  const targetBranch = branch || current;
  const result = await git(workspace, `push ${q(remote)} ${q(targetBranch)}`, { timeoutMs: 120_000 });
  if (result.code !== 0) throw new HttpError(502, `Push failed: ${redact(result.stderr).slice(0, 500)}`);
  const head = (await git(workspace, 'rev-parse HEAD')).stdout.trim();
  const remoteHead = (await git(workspace, `ls-remote ${q(remote)} ${q(`refs/heads/${targetBranch}`)}`)).stdout.split(/\s+/)[0];
  const verified = remoteHead === head;
  appendJournal(workspace.id, 'git.push', 'user', { remote, branch: targetBranch, head, verified });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'push', verified });
  return { pushed: true, verified, head, remote_head: remoteHead, remote, branch: targetBranch };
}

export async function gitRemotes(workspace) {
  const result = await git(workspace, 'remote -v');
  return result.stdout.split('\n').filter(Boolean).map((line) => {
    const [name, url, mode] = line.split(/\s+/);
    return { name, url, mode };
  });
}

export function setGitHubToken(token) {
  if (!token) throw new HttpError(400, 'Token required');
  setSecret('github:token', token);
}

function githubEnv() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || getSecret('github:token');
  if (!token) throw new HttpError(401, 'GitHub token not configured (Settings → GitHub token, or GH_TOKEN)');
  return { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token, GIT_TERMINAL_PROMPT: '0' };
}

export async function createGitHubRepo(workspace, { approvalId, name, privateRepo = true, push = false } = {}) {
  if (!approvalId) {
    throw new ApprovalRequired('github_create_repo', {
      name: name || workspace.slug, private: privateRepo,
      reason: 'Creates a repository on an external service.',
    });
  }
  assertApproved(workspace.id, approvalId, 'github_create_repo');
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || getSecret('github:token');
  if (!token) throw new HttpError(401, 'GitHub token not configured');
  const repoName = String(name || workspace.slug).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80);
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
  appendJournal(workspace.id, 'github.repo_created', 'user', { name: repoName, verified, private: privateRepo });
  emitWorkspaceEvent(workspace.id, 'git.changed', { action: 'github_create', verified });
  return { created: result.code === 0, verified, repo, output: redact(result.stdout + result.stderr).slice(0, 1000) };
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
