import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths, config } from '../config.js';
import { getDb, now, parseJson } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { stripHtml } from './tools.js';
import { fetchLimited, HttpError, assertPublicUrl, isPrivateAddress, redact, runCommand } from '../security.js';
import { getProvider } from './providers.js';
import { getSecret, secretRef } from './secrets.js';
import { assertApproved } from './approvals.js';
import { getWorkspace } from './workspaces.js';
import { extractDocumentText } from './documents.js';
import { WORKSPACE_UNAVAILABLE } from './intent.js';

const KINDS = new Set(['text', 'url', 'file', 'image', 'audio', 'video', 'pdf', 'document']);

export function listInputs(workspaceId) {
  return getDb().prepare('SELECT * FROM inputs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200').all(workspaceId)
    .map(hydrate);
}

export function getInput(id) {
  const row = getDb().prepare('SELECT * FROM inputs WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Input not found');
  return hydrate(row);
}

function hydrate(row) {
  return {
    id: row.id, workspace_id: row.workspace_id, session_id: row.session_id, kind: row.kind, name: row.name,
    mime: row.mime, size: Number(row.size), stored_path: row.stored_path,
    meta: parseJson(row.meta_json, {}), text: row.extracted_text, created_at: row.created_at,
  };
}

function insertInput({ workspace, sessionId = null, kind, name, mime = '', size = 0, storedPath = null, meta = {}, text = null }) {
  const id = crypto.randomUUID();
  getDb().prepare(
    `INSERT INTO inputs (id, workspace_id, session_id, kind, name, mime, size, stored_path, meta_json, extracted_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, workspace.id, sessionId, kind, name, mime, size, storedPath, JSON.stringify(meta), text, now());
  appendJournal(workspace.id, 'input.created', 'user', { input_id: id, kind, name, size });
  emitWorkspaceEvent(workspace.id, 'input.created', { id, kind });
  return getInput(id);
}

export function createTextInput(workspace, { text, name = 'Pasted text', sessionId = null }) {
  const content = String(text || '');
  if (!content.trim()) throw new HttpError(400, 'Text is empty');
  if (content.length > 1_000_000) throw new HttpError(413, 'Text too large');
  return insertInput({ workspace, sessionId, kind: 'text', name: name.slice(0, 120), mime: 'text/plain', size: Buffer.byteLength(content), text: content });
}

export async function createUrlInput(workspace, { url, sessionId = null }) {
  const res = await fetchLimited(String(url || ''), { maxBytes: 1_500_000, allowLocal: false });
  const contentType = res.contentType.toLowerCase();
  const raw = res.buffer.toString('utf8');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtml(titleMatch[1]).slice(0, 160) : res.url;
  const text = /html/.test(contentType) ? stripHtml(raw) : raw;
  if (!text.trim()) throw new HttpError(422, 'No readable text at that URL');
  const stored = path.join(paths.inputs, `${crypto.randomUUID()}.txt`);
  fs.writeFileSync(stored, text, { mode: 0o600 });
  return insertInput({
    workspace, sessionId, kind: 'url', name: title || res.url, mime: contentType || 'text/plain',
    size: Buffer.byteLength(text), storedPath: stored, meta: { url: res.url, fetched_at: now(), chars: text.length },
    text: text.slice(0, 200_000),
  });
}

export function createFileInput(workspace, { buffer, filename, mime = '', sessionId = null }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new HttpError(400, 'Empty upload');
  if (buffer.length > config.maxUploadBytes) throw new HttpError(413, 'Upload too large');
  const safeName = path.basename(String(filename || 'upload.bin')).replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'upload.bin';
  const id = crypto.randomUUID();
  const stored = path.join(paths.inputs, id);
  fs.writeFileSync(stored, buffer, { mode: 0o600 });
  const detected = detectKind(buffer, mime, safeName);
  const extracted = ['text', 'pdf', 'document'].includes(detected.kind)
    ? extractDocumentText(buffer, { filename: safeName, mime: mime || detected.mime, kind: detected.kind })
    : { text: null, meta: {} };
  const meta = { detected_mime: detected.mime, ...detectMetadata(buffer, detected.kind), ...extracted.meta };
  const text = extracted.text ? extracted.text.slice(0, 200_000) : null;
  return insertInput({
    workspace, sessionId, kind: detected.kind, name: safeName, mime: mime || detected.mime,
    size: buffer.length, storedPath: stored, meta: { ...meta, input_id: id }, text,
  });
}

export function attachInputToSession(workspace, inputId, sessionId) {
  const input = getInput(inputId);
  if (input.workspace_id !== workspace.id) throw new HttpError(403, 'Input belongs to another workspace');
  if (sessionId && !getDb().prepare('SELECT id FROM sessions WHERE id = ? AND workspace_id = ?').get(sessionId, workspace.id)) {
    throw new HttpError(404, WORKSPACE_UNAVAILABLE);
  }
  getDb().prepare('UPDATE inputs SET session_id = ? WHERE id = ?').run(sessionId, inputId);
  const body = input.text || `[${input.kind} attachment: ${input.name}]`;
  getDb().prepare(
    'INSERT INTO messages (workspace_id, session_id, role, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(workspace.id, sessionId, 'user', `Attached ${input.kind} input "${input.name}":\n\n${body}`, JSON.stringify({ input_id: inputId }), now());
  emitWorkspaceEvent(workspace.id, 'session.message', { session_id: sessionId, role: 'user' });
  return { attached: true, input_id: inputId, session_id: sessionId };
}

function attachmentSummary(row) {
  const meta = parseJson(row.meta_json, {});
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    session_id: row.session_id,
    kind: row.kind,
    name: row.name,
    mime: row.mime,
    size: Number(row.size),
    created_at: row.created_at,
    has_text: Boolean(row.extracted_text),
    has_analysis: Boolean(meta.analysis),
  };
}

export function listSessionAttachments(workspaceId, sessionId) {
  if (!sessionId) return [];
  return getDb().prepare('SELECT * FROM inputs WHERE workspace_id = ? AND session_id = ? ORDER BY created_at ASC, id ASC')
    .all(workspaceId, sessionId)
    .map(attachmentSummary);
}

export function validateInputIds(workspace, inputIds = []) {
  if (!workspace?.id || !workspace?.path) throw new HttpError(404, WORKSPACE_UNAVAILABLE);
  if (inputIds == null) return [];
  if (!Array.isArray(inputIds)) throw new HttpError(400, 'inputIds must be an array');
  const ids = [...new Set(inputIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length > 10) throw new HttpError(413, 'Too many attachments (max 10)');
  return ids.map((id) => {
    let input;
    try { input = getInput(id); } catch { throw new HttpError(404, WORKSPACE_UNAVAILABLE); }
    if (input.workspace_id !== workspace.id) throw new HttpError(404, WORKSPACE_UNAVAILABLE);
    return input;
  });
}

export function attachInputsToSession(workspace, inputIds, sessionId) {
  const rows = validateInputIds(workspace, inputIds);
  if (rows.length && (!sessionId || !getDb().prepare('SELECT id FROM sessions WHERE id = ? AND workspace_id = ?').get(sessionId, workspace.id))) {
    throw new HttpError(404, WORKSPACE_UNAVAILABLE);
  }
  const update = getDb().prepare('UPDATE inputs SET session_id = ? WHERE id = ?');
  for (const row of rows) update.run(sessionId, row.id);
  if (rows.length) {
    appendJournal(workspace.id, 'input.attached', 'user', {
      session_id: sessionId,
      input_ids: rows.map((row) => row.id),
      kinds: rows.map((row) => row.kind),
    });
    emitWorkspaceEvent(workspace.id, 'input.created', { id: rows[0].id, kind: rows[0].kind, session_id: sessionId });
  }
  return { attached: true, session_id: sessionId, input_ids: rows.map((row) => row.id), attachments: rows.map((row) => attachmentSummaryFromHydrated(row)) };
}

function attachmentSummaryFromHydrated(input) {
  return {
    id: input.id,
    workspace_id: input.workspace_id,
    session_id: input.session_id,
    kind: input.kind,
    name: input.name,
    mime: input.mime,
    size: input.size,
    created_at: input.created_at,
    has_text: Boolean(input.text),
    has_analysis: Boolean(input.meta?.analysis),
  };
}

function attachmentBody(input) {
  const analysis = input.meta?.analysis;
  if (analysis && typeof analysis === 'object') {
    const sections = [];
    if (analysis.summary) sections.push(`Analysis summary: ${analysis.summary}`);
    if (analysis.transcript) sections.push(`Transcript:\n${analysis.transcript}`);
    if (analysis.ocr_text) sections.push(`OCR text:\n${analysis.ocr_text}`);
    if (analysis.requirements?.length) sections.push(`Requirements:\n${analysis.requirements.map((item) => `- ${item}`).join('\n')}`);
    if (analysis.action_items?.length) sections.push(`Action items:\n${analysis.action_items.map((item) => `- ${item}`).join('\n')}`);
    if (analysis.transcript_error) sections.push(`Transcript unavailable: ${analysis.transcript_error}`);
    if (analysis.ocr_error) sections.push(`OCR unavailable: ${analysis.ocr_error}`);
    if (analysis.keyframe_error) sections.push(`Keyframes unavailable: ${analysis.keyframe_error}`);
    if (sections.length) return sections.join('\n\n');
  }
  if (input.text) return input.text;
  if (input.meta?.extraction_error) return `[Document extraction unavailable: ${input.meta.extraction_error}]`;
  if (['audio', 'video', 'image'].includes(input.kind)) {
    return `[${input.kind} attachment "${input.name}" has no extracted text or completed local analysis yet. Do not claim its contents were understood.]`;
  }
  return `[${input.kind} attachment: ${input.name}]`;
}

function buildAttachmentContext(inputs, { maxChars = 48_000, perInputChars = 12_000 } = {}) {
  const sections = [];
  let used = 0;
  for (const input of inputs) {
    const body = String(attachmentBody(input) || '').slice(0, perInputChars);
    const header = `Attachment: ${input.name} (${input.kind}, ${input.mime || 'unknown type'}, ${input.size} bytes)`;
    const section = `${header}\n${body}`;
    if (used + section.length > maxChars) {
      const remaining = Math.max(0, maxChars - used);
      if (remaining > 0) sections.push(section.slice(0, remaining));
      break;
    }
    sections.push(section);
    used += section.length;
  }
  return sections.join('\n\n---\n\n');
}

export function attachmentContextForIds(workspace, inputIds = [], options = {}) {
  const rows = validateInputIds(workspace, inputIds);
  return {
    text: rows.length ? buildAttachmentContext(rows, options) : '',
    attachments: rows.map(attachmentSummaryFromHydrated),
  };
}

export function attachmentContextForSession(workspace, sessionId, options = {}) {
  const workspaceId = typeof workspace === 'string' ? workspace : workspace?.id;
  if (!workspaceId || !sessionId) return { text: '', attachments: [] };
  const rows = getDb().prepare('SELECT * FROM inputs WHERE workspace_id = ? AND session_id = ? ORDER BY created_at ASC, id ASC')
    .all(workspaceId, sessionId)
    .map(hydrate);
  return {
    text: rows.length ? buildAttachmentContext(rows, options) : '',
    attachments: rows.map(attachmentSummaryFromHydrated),
  };
}

export function deleteInput(workspace, id) {
  const input = getInput(id);
  if (input.workspace_id !== workspace.id) throw new HttpError(403, 'Input belongs to another workspace');
  if (input.stored_path && fs.existsSync(input.stored_path)) {
    try { fs.unlinkSync(input.stored_path); } catch { /* ignore */ }
  }
  getDb().prepare('DELETE FROM inputs WHERE id = ?').run(id);
  appendJournal(workspace.id, 'input.deleted', 'user', { input_id: id });
  return { deleted: true };
}

function detectKind(buffer, mime = '', name = '') {
  const sig = buffer.subarray(0, 16);
  const type = String(mime || '').toLowerCase();
  const lowerName = String(name || '').toLowerCase();
  const ext = lowerName.match(/\.([a-z0-9]+)$/)?.[1] || '';
  // ISO-BMFF audio/video share the ftyp signature, so extension/MIME wins for M4A/MOV first.
  if (ext === 'm4a' || ['audio/mp4', 'audio/x-m4a', 'audio/mpeg4-generic'].includes(type)) return { kind: 'audio', mime: 'audio/mp4' };
  if (ext === 'mov' || type === 'video/quicktime') return { kind: 'video', mime: 'video/quicktime' };
  if (sig.subarray(0, 5).toString() === '%PDF-' || ext === 'pdf' || type === 'application/pdf') return { kind: 'pdf', mime: 'application/pdf' };
  if (ext === 'docx' || type.includes('wordprocessingml')) return { kind: 'document', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  if (ext === 'xlsx' || type.includes('spreadsheetml')) return { kind: 'document', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  if (sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47) return { kind: 'image', mime: 'image/png' };
  if (sig[0] === 0xff && sig[1] === 0xd8) return { kind: 'image', mime: 'image/jpeg' };
  if (sig.subarray(0, 3).toString() === 'GIF') return { kind: 'image', mime: 'image/gif' };
  if (sig.subarray(0, 4).toString() === 'RIFF' && sig.subarray(8, 12).toString() === 'WEBP') return { kind: 'image', mime: 'image/webp' };
  if (sig.subarray(4, 8).toString() === 'ftyp') {
    return sig.subarray(8, 12).toString() === 'qt  '
      ? { kind: 'video', mime: 'video/quicktime' }
      : { kind: 'video', mime: 'video/mp4' };
  }
  if (sig.subarray(0, 4).toString() === 'RIFF' && sig.subarray(8, 12).toString() === 'WAVE') return { kind: 'audio', mime: 'audio/wav' };
  if (sig.subarray(0, 3).toString() === 'ID3' || (sig[0] === 0xff && (sig[1] & 0xe0) === 0xe0)) return { kind: 'audio', mime: 'audio/mpeg' };
  if (/^image\//.test(type)) return { kind: 'image', mime: type };
  if (/^audio\//.test(type)) return { kind: 'audio', mime: type };
  if (/^video\//.test(type)) return { kind: 'video', mime: type };
  if (/^text\/|json|xml|javascript|typescript|markdown/.test(type) || /\.(txt|md|js|ts|tsx|jsx|json|html|css|py|rs|go|java|sh|yml|yaml|toml|xml|csv|log)$/i.test(name)) {
    return { kind: 'text', mime: type || 'text/plain' };
  }
  return { kind: 'file', mime: type || 'application/octet-stream' };
}

function detectMetadata(buffer, kind) {
  const meta = { sha256: crypto.createHash('sha256').update(buffer).digest('hex') };
  if (kind === 'image') {
    const dims = imageDimensions(buffer);
    if (dims) Object.assign(meta, dims);
  }
  if (kind === 'audio' || kind === 'video') {
    meta.duration_seconds = null;
    meta.note = 'Duration extraction requires ffprobe at request time.';
  }
  return meta;
}

export function imageDimensions(buffer) {
  if (buffer.length > 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), format: 'png' };
  }
  if (buffer.length > 10 && buffer.subarray(0, 3).toString() === 'GIF') {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8), format: 'gif' };
  }
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset < buffer.length - 8) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5), format: 'jpeg' };
      }
      offset += 2 + length;
    }
  }
  return null;
}

export async function probeMedia(input) {
  const file = getInput(input.id);
  if (!['audio', 'video'].includes(file.kind)) throw new HttpError(400, 'Not an audio/video input');
  const check = await runCommand('command -v ffprobe >/dev/null 2>&1 && echo yes || echo no', { timeoutMs: 5000 });
  if (!check.stdout.trim().startsWith('yes')) {
    return { available: false, reason: 'ffprobe is not installed on this device', duration_seconds: null };
  }
  const result = await runCommand(
    `ffprobe -v error -show_entries format=duration:stream=codec_name,width,height -of json ${shellQuote(file.stored_path)}`,
    { timeoutMs: 20_000 },
  );
  if (result.code !== 0) throw new HttpError(422, `ffprobe failed: ${redact(result.stderr).slice(0, 300)}`);
  return { available: true, ...JSON.parse(result.stdout) };
}

export async function transcribeInput(input, { approvalId } = {}) {
  const file = getInput(input.id);
  if (!['audio', 'video'].includes(file.kind)) throw new HttpError(400, 'Only audio/video can be transcribed');

  const local = await transcribeWithLocalEngine(file);
  if (local) return local;

  const providerRow = getDb().prepare("SELECT * FROM providers WHERE kind='openai' AND enabled=1 ORDER BY priority ASC LIMIT 1").get();
  if (!providerRow) {
    throw new HttpError(501,
      'No transcription engine available. Configure a local engine with NEXVANTA_TRANSCRIBE_CMD (for example whisper.cpp), or add an OpenAI-compatible provider. No paid service is used without explicit approval.');
  }
  const provider = getProvider(providerRow.id);
  const localEndpoint = isLocalEndpoint(provider.base_url);
  const workspace = getWorkspace(file.workspace_id);
  if (provider.paid || !localEndpoint) {
    if (provider.paid && workspace.settings?.allow_paid !== true) {
      throw new HttpError(402, 'Workspace policy blocks paid providers. Enable paid usage in workspace settings first.');
    }
    if (!approvalId) {
      throw new HttpError(428,
        localEndpoint ? 'Using this provider for transcription requires approval' : 'Sending audio to a remote provider requires approval',
        { provider: provider.name, local: localEndpoint, paid: provider.paid });
    }
    const approval = assertApproved(file.workspace_id, approvalId, 'paid_provider');
    if (approval.payload?.input_id && approval.payload.input_id !== file.id) {
      throw new HttpError(403, 'Approval was issued for a different input');
    }
    if (approval.payload?.provider && approval.payload.provider !== provider.name) {
      throw new HttpError(403, 'Approval was issued for a different provider');
    }
  }
  const key = getSecret(secretRef(provider.id));
  if (!key) throw new HttpError(401, 'Provider key missing');

  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(file.stored_path)], { type: file.mime || 'audio/mpeg' }), file.name);
  form.append('model', process.env.NEXVANTA_TRANSCRIBE_MODEL || 'whisper-1');
  form.append('response_format', 'verbose_json');
  const base = provider.base_url.replace(/\/+$/, '');
  const res = await fetch(`${base.endsWith('/v1') ? base : `${base}/v1`}/audio/transcriptions`, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new HttpError(502, `Transcription failed: HTTP ${res.status}`);
  const data = await res.json();
  const text = formatTranscript(data);
  if (!text) throw new HttpError(502, 'Transcription provider returned no text');
  return saveTranscript(file, text, { engine: 'openai-compatible', provider: provider.name, model: process.env.NEXVANTA_TRANSCRIBE_MODEL || 'whisper-1' });
}

/**
 * Local-first transcription. NEXVANTA_TRANSCRIBE_CMD must contain {input}; it is replaced with the
 * shell-quoted audio path. Nothing leaves the device, so no approval is involved. Example:
 *   NEXVANTA_TRANSCRIBE_CMD="whisper-cli -m ~/models/ggml-base.en.bin -f {input} -nt"
 */
async function transcribeWithLocalEngine(file) {
  const template = process.env.NEXVANTA_TRANSCRIBE_CMD;
  if (!template) return null;
  if (!template.includes('{input}')) throw new HttpError(500, 'NEXVANTA_TRANSCRIBE_CMD must contain {input}');

  let sourcePath = file.stored_path;
  let temporary = null;
  try {
    // Normalise audio and video to 16 kHz mono WAV: this makes MP3/M4A/OGG and video audio
    // tracks work with engines (like whisper.cpp) that only decode a few container formats.
    const ffmpeg = await runCommand('command -v ffmpeg >/dev/null 2>&1 && echo yes || echo no', { timeoutMs: 5000 });
    if (ffmpeg.stdout.trim().startsWith('yes')) {
      temporary = path.join(paths.inputs, `${file.id}-audio.wav`);
      const res = await runCommand(`ffmpeg -v error -y -i ${shellQuote(file.stored_path)} -vn -ac 1 -ar 16000 ${shellQuote(temporary)}`, { timeoutMs: 180_000 });
      if (res.code !== 0) {
        try { fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
        temporary = null;
        if (file.kind === 'video') throw new HttpError(422, `Audio extraction failed: ${redact(res.stderr).slice(0, 300)}`);
        // For audio, normalisation is best-effort: the engine may still decode the original.
        sourcePath = file.stored_path;
      } else {
        sourcePath = temporary;
      }
    } else if (file.kind === 'video') {
      throw new HttpError(501, 'Video transcription needs ffmpeg to extract audio. Install ffmpeg, or upload the audio track directly.');
    }

    const command = template.split('{input}').join(shellQuote(sourcePath));
    const result = await runCommand(command, { timeoutMs: 600_000 });
    if (result.code !== 0) {
      throw new HttpError(502, `Local transcription failed (exit ${result.code}): ${redact(result.stderr).slice(0, 400) || 'no output'}`);
    }
    const text = result.stdout.trim();
    if (!text) throw new HttpError(502, 'Local transcription produced no text');
    return saveTranscript(file, text, { engine: 'local-command' });
  } finally {
    if (temporary) { try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ } }
  }
}

function saveTranscript(file, text, meta) {
  getDb().prepare('UPDATE inputs SET extracted_text=?, meta_json=? WHERE id=?')
    .run(text, JSON.stringify({ ...file.meta, transcribed_at: now(), ...meta }), file.id);
  appendJournal(file.workspace_id, 'input.transcribed', meta.engine === 'local-command' ? 'local' : 'provider', {
    input_id: file.id, chars: text.length, engine: meta.engine,
  });
  emitWorkspaceEvent(file.workspace_id, 'input.created', { id: file.id, kind: file.kind, transcribed: true });
  return { ...getInput(file.id), text };
}

function formatTranscript(data) {
  if (Array.isArray(data?.segments) && data.segments.length) {
    return data.segments
      .map((segment) => `[${clock(segment.start)} – ${clock(segment.end)}] ${String(segment.text || '').trim()}`)
      .filter((line) => line.trim().length > 4)
      .join('\n');
  }
  return String(data?.text || '').trim();
}

function clock(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(value / 60);
  const rest = (value % 60).toFixed(1).padStart(4, '0');
  return `${String(minutes).padStart(2, '0')}:${rest}`;
}

function isLocalEndpoint(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host) || host.endsWith('.local')) return true;
    return isPrivateAddress(host);
  } catch { return false; }
}

function shellQuote(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }

export { KINDS };
