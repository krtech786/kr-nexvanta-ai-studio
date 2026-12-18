import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { authorizeCommand } from './terminal.js';
import { config } from '../config.js';
import { HttpError, childEnv, redact, safeJoin, sha256 } from '../security.js';

/**
 * Streaming shell jobs.
 *
 * This is intentionally not a PTY: no native pty module exists on this platform, and a PTY would
 * also defeat the process-group cancellation and output caps below. Each job is a real
 * `/bin/sh -lc` process with piped stdin/stdout/stderr, so interactive prompts can be answered,
 * long-running commands stream live, and cancellation kills the whole process group.
 */

const jobs = new Map();
const MAX_JOBS_PER_WORKSPACE = 20;
const MAX_TOTAL_JOBS = 100;
const MAX_RUNNING_PER_WORKSPACE = 8;
const MAX_RUNNING_TOTAL = 24;
const MAX_STORED_BYTES = 512 * 1024;
const MAX_CHUNKS = 5000;
const MAX_INPUT_BYTES = 8192;
const KILL_GRACE_MS = 1500;

function mustGet(jobId) {
  const job = jobs.get(String(jobId));
  if (!job) throw new HttpError(404, 'Terminal job not found');
  return job;
}

function view(job, { includeOutput = false, after = 0 } = {}) {
  const base = {
    id: job.id, workspace_id: job.workspaceId, command: job.command, cwd: job.cwd,
    status: job.status, code: job.code, signal: job.signal, pid: job.pid ?? null,
    started_at: job.startedAt, ended_at: job.endedAt,
    duration_ms: job.endedAt ? Date.parse(job.endedAt) - Date.parse(job.startedAt) : Date.now() - Date.parse(job.startedAt),
    timed_out: job.timedOut, cancelled: job.cancelled, truncated: job.truncated,
    output_bytes: job.storedBytes, last_seq: job.seq,
  };
  if (includeOutput) base.output = job.chunks.filter((chunk) => chunk.seq > after);
  return base;
}

function killTree(job, signal) {
  try { process.kill(-job.pid, signal); }
  catch { try { job.child.kill(signal); } catch { /* already gone */ } }
}

function record(job, stream, text) {
  if (!text) return;
  let value = String(text);
  if (stream === 'stderr') value = redact(value);
  if (job.storedBytes >= MAX_STORED_BYTES || job.chunks.length >= MAX_CHUNKS) {
    job.truncated = true;
    return;
  }
  if (job.storedBytes + value.length > MAX_STORED_BYTES) {
    value = value.slice(0, MAX_STORED_BYTES - job.storedBytes);
    job.truncated = true;
  }
  job.seq += 1;
  job.storedBytes += value.length;
  const chunk = { seq: job.seq, stream, text: value, at: new Date().toISOString() };
  job.chunks.push(chunk);
  job.emitter.emit('chunk', chunk);
}

function finish(job, code, signal) {
  if (job.status !== 'running') return;
  clearTimeout(job.timer);
  job.status = job.cancelled ? 'cancelled' : job.timedOut ? 'timed_out' : code === 0 ? 'exited' : 'failed';
  job.code = code;
  job.signal = signal || null;
  job.endedAt = new Date().toISOString();
  try { job.child.stdin.destroy(); } catch { /* closed */ }
  appendJournal(job.workspaceId, 'command.executed', job.actor, {
    source: 'terminal', job_id: job.id, command: job.command.slice(0, 1000), exit_code: code,
    timed_out: job.timedOut, cancelled: job.cancelled, duration_ms: Date.parse(job.endedAt) - Date.parse(job.startedAt),
    output_sha256: sha256(job.chunks.map((c) => c.text).join('')), truncated: job.truncated,
  });
  emitWorkspaceEvent(job.workspaceId, 'terminal.finished', { job_id: job.id, code, status: job.status });
  job.emitter.emit('exit', view(job));
  job.exitResolve(view(job));
}

export function startJob(workspace, { command, cwd = '.', approvalId = null, actor = 'user', timeoutMs = null } = {}) {
  const clean = authorizeCommand(workspace, { command, approvalId, actor });
  const dir = safeJoin(workspace.path, cwd || '.');

  const running = [...jobs.values()].filter((job) => job.status === 'running');
  if (running.filter((job) => job.workspaceId === workspace.id).length >= MAX_RUNNING_PER_WORKSPACE) {
    throw new HttpError(429, `Too many running jobs in this workspace (max ${MAX_RUNNING_PER_WORKSPACE}); wait or cancel one`);
  }
  if (running.length >= MAX_RUNNING_TOTAL) {
    throw new HttpError(429, `Too many running terminal jobs (max ${MAX_RUNNING_TOTAL})`);
  }

  const job = {
    id: crypto.randomUUID(), workspaceId: workspace.id, command: clean, cwd: cwd || '.', actor,
    status: 'running', code: null, signal: null, pid: null, startedAt: new Date().toISOString(),
    endedAt: null, timedOut: false, cancelled: false, truncated: false, stdinError: null,
    seq: 0, storedBytes: 0, chunks: [], emitter: new EventEmitter(),
  };
  job.emitter.setMaxListeners(50);

  const child = spawn('/bin/sh', ['-lc', clean], {
    cwd: dir,
    detached: true,
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  job.child = child;
  job.pid = child.pid;

  const exitPromise = new Promise((resolve) => { job.exitResolve = resolve; });
  job.exitPromise = exitPromise;

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdin.on('error', (err) => { job.stdinError = err.message; });
  child.stdout.on('data', (text) => record(job, 'stdout', text));
  child.stderr.on('data', (text) => record(job, 'stderr', text));
  child.on('error', (err) => {
    record(job, 'stderr', `spawn error: ${err.message}`);
    finish(job, -1, null);
  });
  child.on('close', (code, signal) => finish(job, code, signal));

  const limit = Math.max(1000, Math.min(Number(timeoutMs) || config.commandTimeoutMs, 300_000));
  job.timer = setTimeout(() => {
    job.timedOut = true;
    killTree(job, 'SIGKILL');
  }, limit);
  job.timer.unref();

  jobs.set(job.id, job);
  prune(workspace.id);

  appendJournal(workspace.id, 'command.started', actor, { source: 'terminal', job_id: job.id, command: clean.slice(0, 1000), pid: job.pid });
  emitWorkspaceEvent(workspace.id, 'terminal.started', { job_id: job.id, command: clean.slice(0, 200), pid: job.pid });

  return view(job);
}

function prune(workspaceId) {
  const finished = [...jobs.values()].filter((job) => job.status !== 'running');
  const forWorkspace = finished.filter((job) => job.workspaceId === workspaceId).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  while (forWorkspace.length > MAX_JOBS_PER_WORKSPACE) jobs.delete(forWorkspace.shift().id);
  const all = [...jobs.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  while (all.length > MAX_TOTAL_JOBS) {
    const oldest = all.find((job) => job.status !== 'running');
    if (!oldest) break;
    jobs.delete(oldest.id);
    all.splice(all.indexOf(oldest), 1);
  }
}

export function listJobs(workspaceId) {
  return [...jobs.values()]
    .filter((job) => job.workspaceId === workspaceId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((job) => view(job));
}

export function getJob(jobId, { includeOutput = true, after = 0 } = {}) {
  return view(mustGet(jobId), { includeOutput, after });
}

export function waitForExit(jobId) {
  return mustGet(jobId).exitPromise;
}

export function subscribeJob(jobId, { onChunk, onExit, after = 0 } = {}) {
  const job = mustGet(jobId);
  for (const chunk of job.chunks.filter((c) => c.seq > after)) onChunk?.(chunk);
  if (job.status !== 'running') {
    onExit?.(view(job));
    return { unsubscribe: () => {}, job: view(job) };
  }
  const chunkHandler = (chunk) => onChunk?.(chunk);
  const exitHandler = (info) => onExit?.(info);
  job.emitter.on('chunk', chunkHandler);
  job.emitter.on('exit', exitHandler);
  return {
    job: view(job),
    unsubscribe: () => { job.emitter.off('chunk', chunkHandler); job.emitter.off('exit', exitHandler); },
  };
}

export function sendInput(jobId, data) {
  const job = mustGet(jobId);
  if (job.status !== 'running') throw new HttpError(409, `Job is ${job.status}`);
  if (job.stdinError) throw new HttpError(409, `Job stdin is closed: ${job.stdinError}`);
  const text = String(data ?? '');
  if (!text) return { written: 0 };
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new HttpError(413, `Input exceeds ${MAX_INPUT_BYTES} bytes`);
  if (!job.child.stdin.writable) throw new HttpError(409, 'Job stdin is closed');
  if (job.child.stdin.writableLength > 64 * 1024) throw new HttpError(429, 'Job stdin buffer is full; wait for the process to read it');
  try {
    job.child.stdin.write(text, (err) => { if (err) job.stdinError = err.message; });
  } catch (err) {
    throw new HttpError(409, `Could not write to stdin: ${err.message}`);
  }
  appendJournal(job.workspaceId, 'command.input', job.actor, { job_id: job.id, bytes: Buffer.byteLength(text) });
  return { written: Buffer.byteLength(text) };
}

export function cancelJob(jobId, actor = 'user') {
  const job = mustGet(jobId);
  if (job.status !== 'running') return view(job);
  job.cancelled = true;
  killTree(job, 'SIGTERM');
  const force = setTimeout(() => {
    if (job.status === 'running') killTree(job, 'SIGKILL');
  }, KILL_GRACE_MS);
  force.unref();
  appendJournal(job.workspaceId, 'command.cancel_requested', actor, { job_id: job.id });
  return view(job);
}

export function removeJob(jobId) {
  const job = mustGet(jobId);
  if (job.status === 'running') throw new HttpError(409, 'Cancel the job before removing it');
  jobs.delete(job.id);
  return { removed: true };
}

export function stopAllJobs() {
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      job.cancelled = true;
      killTree(job, 'SIGKILL');
    }
  }
}
