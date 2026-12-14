import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './helpers.js';

const wav = () => {
  const buffer = Buffer.alloc(64);
  buffer.write('RIFF', 0);
  buffer.write('WAVE', 8);
  return buffer;
};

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
  await assert.rejects(inputs.transcribeInput(audio), (err) => err.status === 501 && /NEXVANTA_TRANSCRIBE_CMD/.test(err.message));
});

test('local transcription engine runs on-device, stores text and never needs approval', async (t) => {
  const env = await setup('transcribe');
  t.after(() => env.cleanup());
  const inputs = await import('../services/inputs.js');

  const script = path.join(env.dataDir, 'fake-whisper.sh');
  fs.writeFileSync(script, '#!/bin/sh\nprintf "[00:00.0 – 00:01.5] hello from local\\n[00:01.5 – 00:03.0] second segment\\n"\n', { mode: 0o755 });
  process.env.NEXVANTA_TRANSCRIBE_CMD = `sh ${script} {input}`;
  t.after(() => { delete process.env.NEXVANTA_TRANSCRIBE_CMD; });

  const audio = inputs.createFileInput(env.workspace, { buffer: wav(), filename: 'voice.wav', mime: 'audio/wav' });
  const result = await inputs.transcribeInput(audio);
  assert.match(result.text, /hello from local/);
  assert.match(result.text, /second segment/);
  assert.equal(result.meta.engine, 'local-command');
  assert.ok(result.meta.transcribed_at);
  const reread = inputs.getInput(audio.id);
  assert.match(reread.text, /hello from local/);
});

test('a failing local engine is reported as an error, never as success', async (t) => {
  const env = await setup('transcribe-fail');
  t.after(() => env.cleanup());
  const inputs = await import('../services/inputs.js');

  const script = path.join(env.dataDir, 'broken-whisper.sh');
  fs.writeFileSync(script, '#!/bin/sh\necho "model file missing" >&2\nexit 3\n', { mode: 0o755 });
  process.env.NEXVANTA_TRANSCRIBE_CMD = `sh ${script} {input}`;
  t.after(() => { delete process.env.NEXVANTA_TRANSCRIBE_CMD; });

  const audio = inputs.createFileInput(env.workspace, { buffer: wav(), filename: 'voice.wav', mime: 'audio/wav' });
  await assert.rejects(inputs.transcribeInput(audio), (err) => err.status === 502 && /exit 3/.test(err.message));
  assert.equal(inputs.getInput(audio.id).text, null);
});

test('a malformed local engine template is rejected explicitly', async (t) => {
  const env = await setup('transcribe-template');
  t.after(() => env.cleanup());
  const inputs = await import('../services/inputs.js');
  process.env.NEXVANTA_TRANSCRIBE_CMD = 'whisper-cli -m model.bin';
  t.after(() => { delete process.env.NEXVANTA_TRANSCRIBE_CMD; });
  const audio = inputs.createFileInput(env.workspace, { buffer: wav(), filename: 'voice.wav', mime: 'audio/wav' });
  await assert.rejects(inputs.transcribeInput(audio), (err) => err.status === 500 && /must contain \{input\}/.test(err.message));
});

test('remote or paid transcription requires workspace opt-in and an approval', async (t) => {
  const env = await setup('transcribe-approval');
  t.after(() => env.cleanup());
  const inputs = await import('../services/inputs.js');
  delete process.env.NEXVANTA_TRANSCRIBE_CMD;

  env.providers.createProvider({
    name: 'Remote Whisper', kind: 'openai', base_url: 'https://api.example.com/v1',
    model: 'whisper-1', api_key: 'sk-test-abcdefghijklmnop', paid: true,
  });
  const audio = inputs.createFileInput(env.workspace, { buffer: wav(), filename: 'voice.wav', mime: 'audio/wav' });

  await assert.rejects(inputs.transcribeInput(audio), (err) => err.status === 402 && /Workspace policy/.test(err.message));

  env.workspaces.updateWorkspace(env.workspace.id, { settings: { ...env.workspace.settings, allow_paid: true } });
  await assert.rejects(inputs.transcribeInput(audio), (err) => err.status === 428 && /approval/i.test(err.message));
});
