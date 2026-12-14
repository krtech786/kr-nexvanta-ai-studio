import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('MCP stdio client requires approval, handshakes, lists and calls tools', async (t) => {
  const env = await setup('mcp');
  t.after(() => env.cleanup());
  const mcp = await import('../services/mcp.js');
  const { ApprovalRequired } = await import('../security.js');
  mcp.addServer(env.workspace, {
    name: 'fake', command: process.execPath, args: [path.join(here, 'fixtures', 'fake-mcp.mjs')], env: {},
  });
  assert.equal(mcp.listServers(env.workspace)[0].name, 'fake');
  assert.throws(() => mcp.addServer(env.workspace, { name: 'bad env', command: 'x' }), /Server name/);
  assert.throws(() => mcp.addServer(env.workspace, { name: 'bad-env', command: 'x', env: { 'A B': 'x' } }), /environment variable name/);

  await assert.rejects(
    mcp.startServer(env.workspace, 'fake'),
    (err) => err instanceof ApprovalRequired && err.action === 'mcp_start',
  );

  const wrong = env.approvals.requestApproval({
    workspaceId: env.workspace.id, action: 'mcp_start', payload: { name: 'another-server' },
  });
  env.approvals.decideApproval(wrong.id, { approve: true });
  await assert.rejects(
    mcp.startServer(env.workspace, 'fake', { approvalId: wrong.id }),
    /different MCP server/,
  );

  const approval = env.approvals.requestApproval({
    workspaceId: env.workspace.id, action: 'mcp_start', payload: { name: 'fake' },
  });
  env.approvals.decideApproval(approval.id, { approve: true });
  const started = await mcp.startServer(env.workspace, 'fake', { approvalId: approval.id });
  t.after(() => mcp.stopClient(env.workspace.id, 'fake'));
  assert.equal(started.started, true);
  assert.equal(started.tools[0].name, 'echo');
  assert.equal(started.server_info.name, 'fake-mcp');

  const called = await mcp.callTool(env.workspace, 'fake', 'echo', { text: 'hello mcp' });
  assert.equal(called.content[0].text, 'hello mcp');
  assert.equal(mcp.listServers(env.workspace)[0].running, true);

  const stopped = mcp.stopClient(env.workspace.id, 'fake');
  assert.equal(stopped.stopped, true);
  assert.equal(env.journal.verifyJournal(env.workspace.id).ok, true);
});
