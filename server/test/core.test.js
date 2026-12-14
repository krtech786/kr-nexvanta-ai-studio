import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-custom-'));
  const custom = env.workspaces.createWorkspace({ name: 'Custom path workspace', customPath: customDir });
  assert.throws(() => env.workspaces.deleteWorkspace(custom.id, { confirm: custom.name, purge: true }), /Refusing to purge/);
  assert.ok(env.workspaces.getWorkspace(custom.id), 'a refused purge must not unregister the workspace');
  env.workspaces.deleteWorkspace(custom.id, { confirm: custom.name });
  fs.rmSync(customDir, { recursive: true, force: true });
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

test('master key rotation re-encrypts every secret and keeps them readable', async (t) => {
  const env = await setup('rotate');
  t.after(() => env.cleanup());
  const { setSecret, getSecret, rotateMasterKey } = await import('../services/secrets.js');
  setSecret('rotate:one', 'value-one');
  setSecret('rotate:two', 'value-two');

  const next = crypto.randomBytes(32);
  const result = rotateMasterKey(next);
  assert.equal(result.rotated, 2);
  assert.equal(getSecret('rotate:one'), 'value-one');
  assert.equal(getSecret('rotate:two'), 'value-two');
  assert.throws(() => rotateMasterKey(next), /equals the current key/);
  assert.throws(() => rotateMasterKey(Buffer.alloc(16)), /32 bytes/);
});

test('file listing hides dependency trees at any depth but keeps project folders', async (t) => {
  const env = await setup('listing');
  t.after(() => env.cleanup());
  env.files.writeWorkspaceFile(env.workspace, 'src/app.js', 'console.log(1)');
  env.files.writeWorkspaceFile(env.workspace, 'node_modules/pkg/index.js', 'x');
  env.files.writeWorkspaceFile(env.workspace, 'src/node_modules/dep/index.js', 'x');
  env.files.writeWorkspaceFile(env.workspace, 'dist/bundle.js', 'x');
  env.files.writeWorkspaceFile(env.workspace, 'src/dist/custom.js', 'x');

  const paths = env.files.listFiles(env.workspace, { depth: 5 }).entries.map((entry) => entry.path);
  assert.ok(paths.includes('src/app.js'));
  assert.ok(paths.includes('src/dist/custom.js'), 'only the root build dir is skipped');
  assert.equal(paths.some((p) => p.includes('node_modules')), false);
  assert.equal(paths.includes('dist'), false);
});
