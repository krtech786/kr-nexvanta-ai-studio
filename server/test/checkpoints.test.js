import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers.js';

test('checkpoint diff and rollback restore exact file state with a safety snapshot', async (t) => {
  const env = await setup('checkpoint');
  t.after(() => env.cleanup());
  env.files.writeWorkspaceFile(env.workspace, 'a.txt', 'version one\nline two\n');
  env.files.writeWorkspaceFile(env.workspace, 'keep.txt', 'keep me\n');
  const cp = env.checkpoints.createCheckpoint(env.workspace, 'before edit');
  assert.equal(cp.file_count, 3, 'a.txt, keep.txt and .gitignore are captured');
  assert.ok(fs.existsSync(path.join(cp.id ? path.join(env.dataDir, 'checkpoints', cp.id, 'files') : '', 'a.txt')));

  env.files.writeWorkspaceFile(env.workspace, 'a.txt', 'version two\nline two\n');
  env.files.writeWorkspaceFile(env.workspace, 'new.txt', 'brand new\n');

  const diff = env.checkpoints.diffCheckpoint(cp.id, env.workspace);
  assert.ok(diff.modified.some((m) => m.path === 'a.txt' && m.patch.includes('+version two')));
  assert.ok(diff.added.some((a) => a.path === 'new.txt'));
  assert.equal(diff.removed.length, 0);

  const result = env.checkpoints.restoreCheckpoint(cp.id, env.workspace);
  assert.equal(result.restored, cp.id);
  assert.equal(fs.readFileSync(path.join(env.workspace.path, 'a.txt'), 'utf8'), 'version one\nline two\n');
  assert.equal(fs.existsSync(path.join(env.workspace.path, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(env.workspace.path, 'keep.txt'), 'utf8'), 'keep me\n');

  const after = env.checkpoints.listCheckpoints(env.workspace.id);
  assert.ok(after.some((c) => c.id === result.safety_checkpoint_id));
  assert.ok(after.some((c) => c.label.startsWith('pre-restore')));
  assert.equal(env.journal.verifyJournal(env.workspace.id).ok, true);
});

test('checkpoint rejects cross-workspace access', async (t) => {
  const env = await setup('checkpoint-guard');
  t.after(() => env.cleanup());
  const cp = env.checkpoints.createCheckpoint(env.workspace, 'one');
  const other = env.workspaces.createWorkspace({ name: 'Other Studio' });
  assert.throws(() => env.checkpoints.diffCheckpoint(cp.id, other), /another workspace/);
  assert.throws(() => env.checkpoints.restoreCheckpoint(cp.id, other), /another workspace/);
});
