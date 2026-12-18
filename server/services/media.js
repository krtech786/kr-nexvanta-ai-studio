import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb, now } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { HttpError, runCommand, redact } from '../security.js';
import { getInput, transcribeInput } from './inputs.js';

/**
 * Media analysis pipeline: real ffprobe metadata, ffmpeg audio extraction / keyframes, tesseract
 * OCR, and transcription through the local-first engine in inputs.js. Every stage reports what it
 * actually did; a missing engine becomes an explicit error field, never fabricated content.
 */

const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const toolCache = new Map();

export async function toolAvailable(name) {
  if (toolCache.has(name)) return toolCache.get(name);
  const result = await runCommand(`command -v ${name} >/dev/null 2>&1 && echo yes || echo no`, { timeoutMs: 5000 });
  const yes = result.stdout.trim() === 'yes';
  toolCache.set(name, yes);
  return yes;
}

function mediaDir(inputId) {
  const dir = path.join(config.dataDir, 'media', inputId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function probeMedia(input) {
  const file = getInput(input.id);
  if (!['audio', 'video'].includes(file.kind)) throw new HttpError(400, 'Not an audio/video input');
  if (!file.stored_path || !fs.existsSync(file.stored_path)) throw new HttpError(404, 'Stored media file not found');
  if (!(await toolAvailable('ffprobe'))) return { available: false, reason: 'ffprobe is not installed on this device' };
  const result = await runCommand(
    `ffprobe -v error -show_entries format=duration,format_name,bit_rate:stream=index,codec_type,codec_name,width,height,avg_frame_rate,sample_rate,channels -of json ${q(file.stored_path)}`,
    { timeoutMs: 30_000 },
  );
  if (result.code !== 0) throw new HttpError(422, `ffprobe failed: ${redact(result.stderr).slice(0, 300)}`);
  return { available: true, ...JSON.parse(result.stdout) };
}

function parseTimestamps(stderr) {
  return [...String(stderr).matchAll(/pts_time:([0-9.]+)/g)].map((match) => Number(match[1]));
}

export async function extractKeyframes(input, { maxFrames = 6 } = {}) {
  const file = getInput(input.id);
  if (file.kind !== 'video') throw new HttpError(400, 'Keyframes require a video input');
  if (!(await toolAvailable('ffmpeg'))) throw new HttpError(501, 'ffmpeg is not installed on this device');
  const dir = mediaDir(file.id);
  for (const old of fs.readdirSync(dir)) if (old.startsWith('frame-')) fs.rmSync(path.join(dir, old));
  const limit = Math.min(Math.max(Number(maxFrames) || 6, 1), 12);

  const scene = await runCommand(
    `ffmpeg -hide_banner -i ${q(file.stored_path)} -vf "select='eq(pict_type,I)',showinfo,scale=640:-2" -vsync vfr -frames:v ${limit} -q:v 3 ${q(path.join(dir, 'frame-%02d.jpg'))}`,
    { timeoutMs: 120_000 },
  );
  let frames = fs.readdirSync(dir).filter((name) => /^frame-\d+\.jpg$/.test(name)).sort();
  let timestamps = parseTimestamps(scene.stderr).slice(0, frames.length);

  if (frames.length === 0) {
    // Fallback: evenly spaced frames (covers videos with a single keyframe).
    const probe = await probeMedia(file);
    const duration = Number(probe.format?.duration || 0);
    if (!duration) throw new HttpError(422, `Could not decode video: ${redact(scene.stderr).slice(-300)}`);
    const fps = limit / Math.max(duration, 1);
    const interval = await runCommand(
      `ffmpeg -hide_banner -i ${q(file.stored_path)} -vf "fps=${fps.toFixed(4)},scale=640:-2" -frames:v ${limit} -q:v 3 ${q(path.join(dir, 'frame-%02d.jpg'))}`,
      { timeoutMs: 120_000 },
    );
    if (interval.code !== 0) throw new HttpError(422, `Keyframe extraction failed: ${redact(interval.stderr).slice(-300)}`);
    frames = fs.readdirSync(dir).filter((name) => /^frame-\d+\.jpg$/.test(name)).sort();
    timestamps = frames.map((_, index) => Number(((index + 0.5) * (duration / Math.max(frames.length, 1))).toFixed(2)));
  }

  return frames.map((name, index) => ({
    path: path.join(dir, name),
    timestamp_seconds: timestamps[index] ?? null,
    bytes: fs.statSync(path.join(dir, name)).size,
  }));
}

export async function ocrImage(filePath) {
  if (!(await toolAvailable('tesseract'))) throw new HttpError(501, 'tesseract OCR is not installed on this device');
  const result = await runCommand(`tesseract ${q(filePath)} stdout -l eng 2>/dev/null`, { timeoutMs: 60_000 });
  if (result.code !== 0) throw new HttpError(422, `OCR failed: ${redact(result.stderr).slice(0, 300)}`);
  return result.stdout.trim();
}

function extractSignals(text) {
  const lines = String(text || '').split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const clean = (line) => line.replace(/^\[[^\]]+\]\s*/, '').replace(/^[-*•]\s*/, '');
  const requirements = [];
  const actionItems = [];
  for (const line of lines) {
    const body = clean(line);
    if (/(\b(must|should|shall|need|require[sd]?|expected)\b)/i.test(body) && requirements.length < 20) requirements.push(body.slice(0, 240));
    if (/(\b(todo|fixme|action|next step|implement|add|update|create|remove|migrate|fix|test)\b)/i.test(body) && actionItems.length < 20) actionItems.push(body.slice(0, 240));
  }
  return { requirements: [...new Set(requirements)], action_items: [...new Set(actionItems)] };
}

function summarize({ metadata, transcript, ocrText, keyframes, transcriptError, keyframeError, ocrError }) {
  const parts = [];
  if (metadata?.format?.duration) parts.push(`Media duration ${Number(metadata.format.duration).toFixed(1)}s.`);
  const video = metadata?.streams?.find((stream) => stream.codec_type === 'video');
  if (video) parts.push(`Video ${video.codec_name || 'unknown'} ${video.width || '?'}x${video.height || '?'}${video.avg_frame_rate ? ` @ ${video.avg_frame_rate} fps` : ''}.`);
  const audio = metadata?.streams?.find((stream) => stream.codec_type === 'audio');
  if (audio) parts.push(`Audio ${audio.codec_name || 'unknown'} ${audio.sample_rate || '?'} Hz, ${audio.channels || '?'} channel(s).`);
  if (transcript) parts.push(`Transcript: ${transcript.split(/\n+/).filter(Boolean).slice(0, 3).join(' ').slice(0, 400)}`);
  if (transcriptError) parts.push(`Transcript unavailable: ${transcriptError}`);
  if (keyframes.length) parts.push(`${keyframes.length} keyframe(s) analysed.`);
  if (keyframeError) parts.push(`Keyframes unavailable: ${keyframeError}`);
  if (ocrText) parts.push(`On-screen text: ${ocrText.replace(/\s+/g, ' ').slice(0, 300)}`);
  if (ocrError) parts.push(`OCR unavailable: ${ocrError}`);
  return parts.join(' ');
}

export async function analyzeInput(input, { approvalId, maxFrames = 6 } = {}) {
  const file = getInput(input.id);
  if (!['audio', 'video', 'image'].includes(file.kind)) throw new HttpError(400, 'Analysis supports audio, video and image inputs');

  const analysis = {
    input_id: file.id, kind: file.kind, name: file.name, generated_at: now(),
    tools: {}, metadata: null, transcript: null, transcript_error: null,
    keyframes: [], ocr_text: '', ocr_error: null,
    requirements: [], action_items: [], summary: '',
  };

  if (['audio', 'video'].includes(file.kind)) {
    if (await toolAvailable('ffprobe')) {
      analysis.metadata = await probeMedia(file);
      analysis.tools.ffprobe = true;
    } else {
      analysis.metadata = { available: false, reason: 'ffprobe is not installed' };
      analysis.tools.ffprobe = false;
    }
    try {
      const result = await transcribeInput(file, { approvalId });
      analysis.transcript = result.text;
      analysis.tools.transcription = result.meta?.engine || 'provider';
    } catch (err) {
      // Approval-required must reach the route so the user is actually asked; anything else is
      // recorded as an explicit unavailable stage.
      if (err.status === 428) throw err;
      analysis.transcript_error = err.message;
      analysis.tools.transcription = false;
    }
  }

  if (file.kind === 'video') {
    try {
      analysis.keyframes = (await extractKeyframes(file, { maxFrames })).map(({ path: framePath, ...rest }) => ({ ...rest, file: path.basename(framePath) }));
      analysis.tools.ffmpeg = true;
      if (await toolAvailable('tesseract')) {
        const texts = [];
        for (const frame of analysis.keyframes) {
          try { texts.push(await ocrImage(path.join(mediaDir(file.id), frame.file))); } catch { /* per-frame OCR is best-effort */ }
        }
        analysis.ocr_text = texts.filter(Boolean).join('\n').slice(0, 20_000);
        analysis.tools.tesseract = true;
      } else {
        analysis.ocr_error = 'tesseract is not installed';
        analysis.tools.tesseract = false;
      }
    } catch (err) {
      analysis.keyframe_error = err.message;
      analysis.tools.ffmpeg = false;
    }
  }

  if (file.kind === 'image') {
    try {
      analysis.ocr_text = await ocrImage(file.stored_path);
      analysis.tools.tesseract = true;
    } catch (err) {
      analysis.ocr_error = err.message;
      analysis.tools.tesseract = false;
    }
  }

  const combined = [analysis.transcript, analysis.ocr_text].filter(Boolean).join('\n');
  Object.assign(analysis, extractSignals(combined));
  analysis.summary = summarize(analysis);

  const markdown = analysisMarkdown(analysis);
  const dir = mediaDir(file.id);
  const reportPath = path.join(dir, 'ANALYSIS.md');
  fs.writeFileSync(reportPath, markdown, { encoding: 'utf8', mode: 0o600 });
  analysis.report_path = reportPath;
  analysis.markdown = markdown;

  const meta = { ...file.meta, analysis };
  getDb().prepare('UPDATE inputs SET meta_json=? WHERE id=?').run(JSON.stringify(meta), file.id);
  appendJournal(file.workspace_id, 'input.analyzed', 'local', {
    input_id: file.id, kind: file.kind, transcription: analysis.tools.transcription || false,
    keyframes: analysis.keyframes.length, ocr_chars: analysis.ocr_text.length,
  });
  emitWorkspaceEvent(file.workspace_id, 'input.created', { id: file.id, kind: file.kind, analyzed: true });
  return analysis;
}

function analysisMarkdown(analysis) {
  const lines = [
    `# Media analysis — ${analysis.name}`, '',
    `- Kind: ${analysis.kind}`,
    `- Generated: ${analysis.generated_at}`,
    `- Tools: ${Object.entries(analysis.tools).map(([name, ok]) => `${name}:${ok ? 'used' : 'unavailable'}`).join(' · ') || 'none'}`,
    '', '## Summary', '', analysis.summary || '_No summary could be derived._', '',
  ];
  if (analysis.metadata?.format) {
    lines.push('## Metadata', '', '```json', JSON.stringify(analysis.metadata, null, 2).slice(0, 8000), '```', '');
  }
  if (analysis.transcript) lines.push('## Transcript', '', analysis.transcript.slice(0, 100_000), '');
  if (analysis.transcript_error) lines.push('## Transcript', '', `_Unavailable: ${analysis.transcript_error}_`, '');
  if (analysis.keyframes.length) {
    lines.push('## Keyframes', '', ...analysis.keyframes.map((frame) => `- ${frame.file} at ${frame.timestamp_seconds ?? '?'}s (${frame.bytes} bytes)`), '');
  }
  if (analysis.ocr_text) lines.push('## On-screen text (OCR)', '', analysis.ocr_text.slice(0, 50_000), '');
  if (analysis.ocr_error) lines.push('## OCR', '', `_Unavailable: ${analysis.ocr_error}_`, '');
  if (analysis.requirements.length) lines.push('## Extracted requirements (heuristic)', '', ...analysis.requirements.map((item) => `- ${item}`), '');
  if (analysis.action_items.length) lines.push('## Extracted action items (heuristic)', '', ...analysis.action_items.map((item) => `- ${item}`), '');
  lines.push('---', '_Heuristic extraction from transcript and OCR text; review before acting._');
  return lines.join('\n');
}

export function getAnalysis(inputId) {
  const file = getInput(inputId);
  return file.meta?.analysis || null;
}

export function analysisFingerprint(analysis) {
  return crypto.createHash('sha256').update(analysis?.markdown || '').digest('hex').slice(0, 16);
}
