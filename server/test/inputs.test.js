import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('URL ingestion blocks loopback and cloud metadata addresses', async (t) => {
  const env = await setup('ssrf');
  t.after(() => env.cleanup());
  const inputs = await import('../services/inputs.js');
  await assert.rejects(inputs.createUrlInput(env.workspace, { url: 'http://127.0.0.1:8080/secret' }), (err) => err.status === 403);
  await assert.rejects(inputs.createUrlInput(env.workspace, { url: 'http://169.254.169.254/latest/meta-data' }), (err) => err.status === 403);
  const { assertPublicUrl } = await import('../security.js');
  await assert.rejects(assertPublicUrl('file:///etc/passwd'), /http/);
  await assert.rejects(assertPublicUrl('http://10.0.0.5/'), /private/);
});

test('file ingestion detects images and dimensions, text and metadata', async (t) => {
  const env = await setup('media');
  t.after(() => env.cleanup());
  const inputs = await import('../services/inputs.js');

  const png = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  const image = inputs.createFileInput(env.workspace, { buffer: png, filename: 'shot.png', mime: 'image/png' });
  assert.equal(image.kind, 'image');
  assert.equal(image.meta.width, 640);
  assert.equal(image.meta.height, 480);

  const text = inputs.createFileInput(env.workspace, { buffer: Buffer.from('# Notes\nhello'), filename: 'notes.md', mime: 'text/markdown' });
  assert.equal(text.kind, 'text');
  assert.match(text.text, /hello/);

  const listed = inputs.listInputs(env.workspace.id);
  assert.equal(listed.length, 2);

  await assert.rejects(inputs.transcribeInput(listed.find((i) => i.kind === 'text')), (err) => err.status === 400 && /Only audio\/video/.test(err.message));
  await assert.rejects(inputs.transcribeInput(image), (err) => err.status === 400 && /Only audio\/video/.test(err.message));

  const wav = Buffer.alloc(64);
  wav.write('RIFF', 0);
  wav.write('WAVE', 8);
  const audio = inputs.createFileInput(env.workspace, { buffer: wav, filename: 'voice.wav', mime: 'audio/wav' });
  assert.equal(audio.kind, 'audio');
  await assert.rejects(inputs.transcribeInput(audio), (err) => err.status === 501);
});
