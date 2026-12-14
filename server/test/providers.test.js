import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('router falls back from a failing provider to the offline provider', async (t) => {
  const env = await setup('router');
  t.after(() => env.cleanup());
  const failing = env.providers.createProvider({
    name: 'Broken endpoint', kind: 'openai', base_url: 'http://127.0.0.1:9', model: 'nope',
    priority: 1, api_key: 'sk-test-000000000000', daily_requests: 0,
  });
  const result = await env.providers.chatRouted(env.workspace, {
    messages: [{ role: 'user', content: 'list the workspace' }],
  });
  assert.equal(result.provider.kind, 'offline');
  const refreshed = env.providers.getProvider(failing.id);
  assert.equal(refreshed.health.status, 'error');
  assert.ok(refreshed.health.failures >= 1);
  assert.ok(refreshed.health.cooldown_until);
});

test('daily quota exhaustion removes a provider from routing', async (t) => {
  const env = await setup('quota');
  t.after(() => env.cleanup());
  const offline = env.providers.listProviders().find((p) => p.kind === 'offline');
  env.providers.updateProvider(offline.id, { daily_requests: 1 });
  env.providers.recordUsage(offline.id, 10);
  assert.equal(env.providers.eligibleProviders(env.workspace).length, 0);
  await assert.rejects(
    env.providers.chatRouted(env.workspace, { messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err.status === 503,
  );
});

test('paid providers require workspace opt-in and an approved record', async (t) => {
  const env = await setup('paid');
  t.after(() => env.cleanup());
  const paid = env.providers.createProvider({
    name: 'Paid OpenAI', kind: 'openai', base_url: 'https://api.example.com', model: 'gpt', priority: 0,
    paid: true, api_key: 'sk-test-000000000000',
  });
  assert.equal(env.providers.eligibleProviders(env.workspace).some((p) => p.id === paid.id), false);

  env.workspaces.updateWorkspace(env.workspace.id, { settings: { allow_paid: true } });
  const ws = env.workspaces.getWorkspace(env.workspace.id);
  assert.equal(env.providers.eligibleProviders(ws).some((p) => p.id === paid.id), false);

  const approval = env.approvals.requestApproval({ workspaceId: ws.id, action: 'paid_provider', payload: { phase: 'test' } });
  env.approvals.decideApproval(approval.id, { approve: true });
  assert.equal(env.providers.paidAllowed(ws, approval.id), true);
  assert.equal(env.providers.eligibleProviders(ws, { approvalId: approval.id }).some((p) => p.id === paid.id), true);
});

test('offline discovery reports the demo model and records healthy status', async (t) => {
  const env = await setup('discover');
  t.after(() => env.cleanup());
  const offline = env.providers.listProviders().find((p) => p.kind === 'offline');
  const result = await env.providers.discoverProvider(offline.id);
  assert.deepEqual(result.models, ['offline-demo']);
  assert.equal(env.providers.getProvider(offline.id).health.status, 'ok');
});
