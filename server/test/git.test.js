import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers.js';

const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

test('git push refuses main, mismatched approvals, dirty trees and failing pre-push checks', async (t) => {
  const env = await setup('git-push');
  t.after(() => env.cleanup());
  const git = await import('../services/git.js');
  const { runCommand } = env.security;
  const cwd = env.workspace.path;

  const remote = path.join(env.dataDir, 'remote.git');
  assert.equal((await runCommand(`git init --bare -q ${q(remote)}`, { cwd })).code, 0);
  assert.equal((await runCommand('git checkout -q -b development', { cwd })).code, 0);
  assert.equal((await runCommand(`git remote add origin ${q(remote)}`, { cwd })).code, 0);

  await assert.rejects(
    git.gitPush(env.workspace, { branch: 'main', approvalId: 'whatever' }),
    (err) => err.status === 403 && /protected/.test(err.message),
  );

  const approval = env.approvals.requestApproval({
    workspaceId: env.workspace.id, action: 'git_push', payload: { remote: 'origin', branch: 'development' },
  });
  env.approvals.decideApproval(approval.id, { approve: true });

  await assert.rejects(
    git.gitPush(env.workspace, { branch: 'other-branch', approvalId: approval.id }),
    (err) => err.status === 403 && /different branch/.test(err.message),
  );

  fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'uncommitted');
  await assert.rejects(
    git.gitPush(env.workspace, { branch: 'development', approvalId: approval.id }),
    (err) => err.status === 409 && /Uncommitted/.test(err.message),
  );
  fs.rmSync(path.join(cwd, 'dirty.txt'));

  const pushed = await git.gitPush(env.workspace, { branch: 'development', approvalId: approval.id });
  assert.equal(pushed.verified, true);
  assert.equal(pushed.pushed, true);
  assert.equal(pushed.remote_head, pushed.head);
  assert.equal(pushed.checks.skipped, 'no package.json');

  const remoteHead = (await runCommand(`git ls-remote ${q(remote)} refs/heads/development`, { cwd })).stdout.split(/\s+/)[0];
  assert.equal(remoteHead, pushed.head);

  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'e2e', scripts: { test: 'exit 1' } }));
  await runCommand('git add -A && git -c user.name=T -c user.email=t@t commit -qm "add failing test"', { cwd });
  const second = env.approvals.requestApproval({
    workspaceId: env.workspace.id, action: 'git_push', payload: { remote: 'origin', branch: 'development' },
  });
  env.approvals.decideApproval(second.id, { approve: true });
  await assert.rejects(
    git.gitPush(env.workspace, { branch: 'development', approvalId: second.id }),
    (err) => err.status === 412 && /Pre-push "test" failed/.test(err.message),
  );
});
