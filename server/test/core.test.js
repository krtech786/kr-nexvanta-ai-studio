import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers.js';

test('journal hash chain verifies and detects tampering', async (t) => {
  const env = await setup('journal');
  t.after(() => env.cleanup());
  env.journal.appendJournal(env.workspace.id, 'test.one', 'user', { a: 1 });
  env.journal.appendJournal(env.workspace.id, 'test.two', 'agent', { b: 'hello' });
  env.journal.appendJournal(env.workspace.id, 'test.three', 'system', { c: [1, 2, 3] });

  const ok = env.journal.verifyJournal(env.workspace.id);
  assert.equal(ok.ok, true);
  assert.equal(ok.checked, 4, 'workspace.created plus three test entries');

  env.db.prepare("UPDATE journal SET payload_json='{\"b\":\"tampered\"}' WHERE seq=3").run();
  const broken = env.journal.verifyJournal(env.workspace.id);
  assert.equal(broken.ok, false);
  assert.equal(broken.brokenAt, 3);
  assert.match(broken.reason, /hash mismatch/);
});

test('workspace sandbox rejects traversal, absolute paths and internals', async (t) => {
  const env = await setup('sandbox');
  t.after(() => env.cleanup());
  const { safeJoin } = env.security;
  assert.throws(() => safeJoin(env.workspace.path, '../escape.txt'), /escapes/);
  assert.throws(() => safeJoin(env.workspace.path, '/etc/passwd'), /relative/);
  assert.throws(() => safeJoin(env.workspace.path, '.git/config'), /not accessible/);
  assert.throws(() => safeJoin(env.workspace.path, '.nexvanta/mcp.json'), /not accessible/);

  const outside = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(env.workspace.path, 'link'));
  assert.throws(() => safeJoin(env.workspace.path, 'link/secret.txt'), /escapes/);

  const inside = env.files.writeWorkspaceFile(env.workspace, 'src/app.js', 'console.log(1)');
  assert.equal(inside.created, true);
  const read = env.files.readWorkspaceFile(env.workspace, 'src/app.js');
  assert.equal(read.content, 'console.log(1)');
  fs.rmSync(outside, { recursive: true, force: true });
});

test('destructive commands are blocked and external commands need approval', async (t) => {
  const { checkCommand } = await import('../security.js');
  assert.equal(checkCommand('rm -rf /').allowed, false);
  assert.equal(checkCommand('mkfs.ext4 /dev/sda').allowed, false);
  assert.equal(checkCommand('echo hi').allowed, true);
  assert.equal(checkCommand('echo hi').requiresApproval, false);
  const push = checkCommand('git push origin development');
  assert.equal(push.allowed, true);
  assert.equal(push.requiresApproval, true);
  assert.equal(checkCommand('rm -rf node_modules').requiresApproval, true);
});

test('workspace registry creates unique slugs and enforces confirmation on delete', async (t) => {
  const env = await setup('registry');
  t.after(() => env.cleanup());
  const second = env.workspaces.createWorkspace({ name: env.workspace.name });
  assert.notEqual(second.slug, env.workspace.slug);
  assert.throws(() => env.workspaces.deleteWorkspace(second.id, { confirm: 'wrong' }), /Confirmation/);
  const removed = env.workspaces.deleteWorkspace(second.id, { confirm: second.name });
  assert.equal(removed.deleted, true);
  assert.equal(fs.existsSync(second.path), true, 'custom/registered workspace files are kept unless purged');
});

test('secrets round-trip encrypted and are not exposed in provider listing', async (t) => {
  const env = await setup('secrets');
  t.after(() => env.cleanup());
  const { setSecret, getSecret } = await import('../services/secrets.js');
  setSecret('test:key', 'super-secret-value');
  assert.equal(getSecret('test:key'), 'super-secret-value');
  env.db.prepare("UPDATE secrets SET ciphertext='AAAA' WHERE ref='test:key'").run();
  assert.throws(() => getSecret('test:key'), /could not be decrypted/);
  const provider = env.providers.createProvider({ name: 'Test OpenAI', kind: 'openai', base_url: 'https://api.example.com', model: 'x', api_key: 'sk-abcdefghijklmnop' });
  assert.equal(provider.has_key, true);
  assert.equal(JSON.stringify(provider).includes('sk-abcdefghijklmnop'), false);
});
