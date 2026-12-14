import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, waitFor } from './helpers.js';

async function jobsEnv(t, label = 'terminal') {
  const env = await setup(label);
  t.after(() => env.cleanup());
  const jobs = await import('../services/terminal-jobs.js');
  return { env, jobs };
}

const settled = (jobs, id) => waitFor(() => {
  const job = jobs.getJob(id);
  return job.status === 'running' ? null : job;
}, { timeoutMs: 15_000 });

test('streaming job captures output, exit status and journal entries', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  const job = jobs.startJob(env.workspace, { command: "printf 'one\\n'; sleep 0.2; printf 'two\\n'" });
  assert.equal(job.status, 'running');

  const chunks = [];
  const subscription = jobs.subscribeJob(job.id, { onChunk: (chunk) => chunks.push(chunk) });
  const done = await settled(jobs, job.id);
  subscription.unsubscribe();

  assert.equal(done.status, 'exited');
  assert.equal(done.code, 0);
  assert.match(chunks.map((c) => c.text).join(''), /one/);
  assert.match(chunks.map((c) => c.text).join(''), /two/);
  assert.ok(done.last_seq >= 1);

  const types = env.journal.listJournal(env.workspace.id, { limit: 100 }).map((entry) => entry.type);
  assert.ok(types.includes('command.started'));
  assert.ok(types.includes('command.executed'));
});

test('job stdin accepts input and rejects it after exit', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  const job = jobs.startJob(env.workspace, { command: 'head -n 1' });
  jobs.sendInput(job.id, 'hello-stdin\n');
  const done = await settled(jobs, job.id);
  assert.equal(done.status, 'exited');
  const output = jobs.getJob(job.id).output.map((c) => c.text).join('');
  assert.match(output, /hello-stdin/);
  assert.throws(() => jobs.sendInput(job.id, 'more\n'), /Job is exited/);
});

test('long-running job can be cancelled and its process group dies', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  const job = jobs.startJob(env.workspace, { command: 'sleep 30' });
  await waitFor(() => jobs.getJob(job.id).pid);
  const startedAt = Date.now();
  jobs.cancelJob(job.id);
  const done = await settled(jobs, job.id);
  assert.equal(done.status, 'cancelled');
  assert.ok(Date.now() - startedAt < 10_000, 'cancellation should not wait for the command');
  assert.equal(done.cancelled, true);
});

test('job timeout kills the command and is reported honestly', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  const job = jobs.startJob(env.workspace, { command: 'sleep 10', timeoutMs: 1000 });
  const done = await settled(jobs, job.id);
  assert.equal(done.status, 'timed_out');
  assert.equal(done.timed_out, true);
  assert.notEqual(done.code, 0);
});

test('child processes never inherit studio secrets implicitly', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  process.env.LEAKY_TEST_TOKEN = 'top-secret-token';
  t.after(() => { delete process.env.LEAKY_TEST_TOKEN; });
  const job = jobs.startJob(env.workspace, { command: 'echo "key=${NEXVANTA_MASTER_KEY:-none} token=${LEAKY_TEST_TOKEN:-none}"' });
  const done = await settled(jobs, job.id);
  assert.equal(done.status, 'exited');
  const output = jobs.getJob(job.id).output.map((c) => c.text).join('');
  assert.match(output, /key=none/);
  assert.match(output, /token=none/);
  assert.equal(output.includes('top-secret-token'), false);
});

test('gated commands need a matching approval before a job starts', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  fs.mkdirSync(path.join(env.workspace.path, 'scratch'), { recursive: true });
  assert.throws(() => jobs.startJob(env.workspace, { command: 'rm -rf scratch' }), /Approval required/);

  const approval = env.approvals.requestApproval({
    workspaceId: env.workspace.id, action: 'run_command', payload: { command: 'rm -rf scratch' },
  });
  env.approvals.decideApproval(approval.id, { approve: true });
  const job = jobs.startJob(env.workspace, { command: 'rm -rf scratch', approvalId: approval.id });
  const done = await settled(jobs, job.id);
  assert.equal(done.status, 'exited');
  assert.equal(fs.existsSync(path.join(env.workspace.path, 'scratch')), false);
});

test('destructive commands stay blocked and cwd stays inside the workspace', async (t) => {
  const { env, jobs } = await jobsEnv(t);
  assert.throws(() => jobs.startJob(env.workspace, { command: 'mkfs.ext4 /dev/sda' }), /Command blocked/);
  assert.throws(() => jobs.startJob(env.workspace, { command: 'echo hi', cwd: '../..' }), /escapes/);
});
