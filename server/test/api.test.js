import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

  // Preview must not follow a workspace symlink outside the workspace.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret');
  fs.symlinkSync(outside, path.join(created.path, 'leak'));
  const leak = await fetch(`${base}/preview/${created.id}/leak/secret.txt`);
  assert.equal(leak.status, 403);
  fs.rmSync(outside, { recursive: true, force: true });

  // Uploaded files are never served with an executable content type on the API origin.
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const uploaded = await json(await fetch(`${base}/api/workspaces/${created.id}/inputs/file?filename=evil.svg&mime=image%2Fsvg%2Bxml`, {
    method: 'PUT', headers: { 'content-type': 'image/svg+xml' }, body: svg,
  }));
  const served = await fetch(`${base}/api/inputs/${uploaded.id}/file`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'application/octet-stream');
  assert.match(served.headers.get('content-disposition'), /attachment/);
  assert.match(served.headers.get('content-security-policy'), /sandbox/);
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');

  // Streaming terminal job through the HTTP API.
  const job = await json(await fetch(`${base}/api/workspaces/${created.id}/terminal/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'echo api-job-output' }),
  }));
  assert.equal(job.status, 'running');
  let jobState = job;
  for (let i = 0; i < 50 && jobState.status === 'running'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    jobState = await json(await fetch(`${base}/api/terminal/jobs/${job.id}`));
  }
  assert.equal(jobState.status, 'exited');
  assert.match(jobState.output.map((chunk) => chunk.text).join(''), /api-job-output/);

  const blocking = await json(await fetch(`${base}/api/workspaces/${created.id}/terminal/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'cat' }),
  }));
  await json(await fetch(`${base}/api/terminal/jobs/${blocking.id}/input`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: 'ping\n' }),
  }));
  await json(await fetch(`${base}/api/terminal/jobs/${blocking.id}/cancel`, { method: 'POST' }));
  for (let i = 0; i < 50; i += 1) {
    const state = await json(await fetch(`${base}/api/terminal/jobs/${blocking.id}`));
    if (state.status !== 'running') { assert.equal(state.status, 'cancelled'); break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const blockedByPolicy = await fetch(`${base}/api/workspaces/${created.id}/terminal/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'mkfs.ext4 /dev/sda' }),
  });
  assert.equal(blockedByPolicy.status, 403);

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
