import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

async function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('HTTP API: health, workspace, file, terminal, journal, checkpoint, preview, origin guard', async (t) => {
  const env = await setup('api');
  t.after(() => env.cleanup());
  const { createApp } = await import('../app.js');
  const server = await listen(createApp());
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = async (res) => {
    const body = await res.json();
    assert.ok(res.ok, `${res.status}: ${JSON.stringify(body)}`);
    return body;
  };

  const health = await json(await fetch(`${base}/api/health`));
  assert.equal(health.ok, true);
  assert.ok(health.build);

  const created = await json(await fetch(`${base}/api/workspaces`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'API Studio', template: 'blank' }),
  }));
  assert.ok(created.id);

  const indexHtml = '<!doctype html><h1>preview ok</h1><script src="app.js"></script>';
  await json(await fetch(`${base}/api/workspaces/${created.id}/file`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'index.html', content: indexHtml }),
  }));
  const file = await json(await fetch(`${base}/api/workspaces/${created.id}/file?path=index.html`));
  assert.equal(file.content, indexHtml);

  const preview = await fetch(`${base}/preview/${created.id}/`);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /preview ok/);
  assert.match(preview.headers.get('content-security-policy'), /sandbox/);

  const term = await json(await fetch(`${base}/api/workspaces/${created.id}/terminal`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'echo nexvanta-ok' }),
  }));
  assert.equal(term.code, 0);
  assert.match(term.stdout, /nexvanta-ok/);

  const verify = await json(await fetch(`${base}/api/workspaces/${created.id}/journal/verify`));
  assert.equal(verify.ok, true);

  const checkpoint = await json(await fetch(`${base}/api/workspaces/${created.id}/checkpoints`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'api checkpoint' }),
  }));
  assert.ok(checkpoint.id);
  const diff = await json(await fetch(`${base}/api/checkpoints/${checkpoint.id}/diff?workspace_id=${created.id}`));
  assert.ok(Array.isArray(diff.added));

  const blocked = await fetch(`${base}/api/workspaces`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ name: 'Should Fail' }),
  });
  assert.equal(blocked.status, 403);

  const bad = await fetch(`${base}/api/workspaces/${created.id}/file?path=../../etc/passwd`);
  assert.equal(bad.status, 400);

  const overview = await json(await fetch(`${base}/api/workspaces/${created.id}/overview`));
  assert.equal(overview.workspace.id, created.id);
  assert.ok(overview.files.entries.length >= 2);
});
