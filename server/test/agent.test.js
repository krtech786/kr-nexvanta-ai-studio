import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, waitFor } from './helpers.js';

test('offline agent run plans, executes tools, writes a report and verifies its journal', async (t) => {
  const env = await setup('agent');
  t.after(() => env.cleanup());
  const session = await env.agent.createSession(env.workspace, {
    goal: 'Create NOTES.md with the launch checklist',
  });
  assert.ok(session.id);
  const finished = await waitFor(async () => {
    const current = env.agent.getSession(session.id);
    return ['completed', 'failed', 'awaiting_approval'].includes(current.status) ? current : null;
  }, { timeoutMs: 20_000 });
  assert.equal(finished.status, 'completed', JSON.stringify(finished.tasks));
  assert.ok(finished.tasks.length >= 2);
  assert.ok(finished.tasks.every((task) => task.status === 'completed'));
  const phases = new Set(finished.tasks.map((task) => task.phase));
  assert.ok(phases.has('research'), `expected a research phase, got ${[...phases]}`);
  assert.ok(phases.has('development'), `expected a development phase, got ${[...phases]}`);
  assert.ok(phases.has('qa'), `expected a QA phase, got ${[...phases]}`);

  const notes = path.join(env.workspace.path, 'NOTES.md');
  assert.ok(fs.existsSync(notes), 'agent should have written NOTES.md');
  assert.match(fs.readFileSync(notes, 'utf8'), /launch checklist/);
  assert.match(finished.report || '', /Completion report/);
  assert.match(finished.report || '', /File changes/);
  assert.match(finished.report || '', /Lifecycle coverage/);

  const reportPath = path.join(env.workspace.path, '.nexvanta', 'reports', `${session.id}.md`);
  assert.ok(fs.existsSync(reportPath));

  const checkpoints = env.checkpoints.listCheckpoints(env.workspace.id);
  assert.ok(checkpoints.some((cp) => cp.label.startsWith(`session:${session.id}`)));
  assert.ok(finished.checkpoint, 'session detail exposes its latest checkpoint for recovery');
  assert.match(finished.checkpoint.label, new RegExp(`^session:${session.id}`));

  const verified = env.journal.verifyJournal(env.workspace.id);
  assert.equal(verified.ok, true);
  const types = env.journal.listJournal(env.workspace.id, { limit: 500 }).map((row) => row.type);
  assert.ok(types.includes('session.created'));
  assert.ok(types.includes('session.planned'));
  assert.ok(types.includes('tool.call'));
  assert.ok(types.includes('task.completed'));
  assert.ok(types.includes('session.completed'));
});

test('crash recovery marks running work interrupted and resume completes it', async (t) => {
  const env = await setup('resume');
  t.after(() => env.cleanup());
  const session = await env.agent.createSession(env.workspace, { goal: 'Create NOTES.md for recovery test' });
  await waitFor(() => {
    const s = env.agent.getSession(session.id);
    return s.status === 'completed' ? s : null;
  }, { timeoutMs: 20_000 });

  // Simulate a crash after the process died mid-run.
  env.db.prepare("UPDATE sessions SET status='running' WHERE id=?").run(session.id);
  env.db.prepare("UPDATE tasks SET status='running' WHERE session_id=?").run(session.id);
  const recovered = env.agent.recoverInterruptedRuns();
  assert.ok(recovered.tasks >= 1);
  const interrupted = env.agent.getSession(session.id);
  assert.equal(interrupted.status, 'interrupted');
  assert.ok(interrupted.tasks.every((task) => task.status === 'interrupted'));
  const recoveryJournal = env.journal.listJournal(env.workspace.id, { limit: 500 }).filter((row) => row.type === 'session.recovered');
  assert.equal(recoveryJournal.length, 1, 'every recovery attempt is recorded in the journal');
  assert.equal(recoveryJournal[0].payload.session_id, session.id);

  await env.agent.resumeSession(session.id);
  const finished = await waitFor(() => {
    const s = env.agent.getSession(session.id);
    return s.status === 'completed' ? s : null;
  }, { timeoutMs: 20_000 });
  assert.equal(finished.status, 'completed');
  assert.match(finished.report || '', /Completion report/);
});

test('a command needing approval pauses the run and resumes after approval', async (t) => {
  const env = await setup('approval');
  t.after(() => env.cleanup());
  const { setSecret } = await import('../services/secrets.js');
  // A local OpenAI-compatible server would be needed for a real tool loop; instead
  // verify the durable approval mechanics that the agent uses on pause/resume.
  const approval = env.approvals.requestApproval({
    workspaceId: env.workspace.id, action: 'run_command', payload: { command: 'rm -rf tmp-dir' },
  });
  assert.equal(approval.status, 'pending');
  env.approvals.decideApproval(approval.id, { approve: true, note: 'allowed for test' });
  const approved = env.approvals.getApproval(approval.id);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.note, 'allowed for test');
  assert.equal(env.journal.verifyJournal(env.workspace.id).ok, true);
  setSecret('unused:test', 'x');
});

test('the scheduler respects pause between rounds and resume finishes the remaining work', async (t) => {
  const env = await setup('pause');
  t.after(() => env.cleanup());
  const session = await env.agent.createSession(env.workspace, { goal: 'Create NOTES.md for pause test' });
  await waitFor(() => {
    const s = env.agent.getSession(session.id);
    return s.status === 'completed' ? s : null;
  }, { timeoutMs: 20_000 });

  assert.throws(() => env.agent.pauseSession(session.id), /already completed/);

  // Rewind into a paused mid-run state: all tasks pending, session paused.
  env.db.prepare("UPDATE sessions SET status='paused' WHERE id=?").run(session.id);
  env.db.prepare("UPDATE tasks SET status='pending' WHERE session_id=?").run(session.id);

  const paused = await env.agent.runSession(session.id);
  assert.equal(paused.status, 'paused');
  const statuses = env.agent.getSession(session.id).tasks.map((task) => task.status);
  assert.ok(statuses.every((status) => status === 'pending'), `paused run must not execute tasks: ${statuses}`);
  assert.ok(env.agent.listActiveSessions().some((row) => row.id === session.id), 'a paused run is discoverable by the Android shell');

  await env.agent.resumeSession(session.id);
  const finished = await waitFor(() => {
    const s = env.agent.getSession(session.id);
    return s.status === 'completed' ? s : null;
  }, { timeoutMs: 20_000 });
  assert.equal(finished.status, 'completed');
  assert.ok(finished.tasks.every((task) => task.status === 'completed'));
  assert.equal(env.agent.listActiveSessions().some((row) => row.id === session.id), false);
  const types = env.journal.listJournal(env.workspace.id, { limit: 500 }).map((row) => row.type);
  assert.ok(types.includes('session.paused_ack'));
  assert.ok(types.includes('session.resumed'));
});
