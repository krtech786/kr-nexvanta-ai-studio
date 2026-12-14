import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { HttpError, ApprovalRequired, redact } from '../security.js';
import { subscribeWorkspace } from '../events.js';
import * as workspaces from '../services/workspaces.js';
import * as files from '../services/files.js';
import * as journal from '../services/journal.js';
import * as checkpoints from '../services/checkpoints.js';
import * as agent from '../services/agent.js';
import * as approvals from '../services/approvals.js';
import * as providers from '../services/providers.js';
import * as git from '../services/git.js';
import * as mcp from '../services/mcp.js';
import * as inputs from '../services/inputs.js';
import { execTerminal } from '../services/terminal.js';
import * as terminalJobs from '../services/terminal-jobs.js';
import { systemInfo, buildId, buildHash } from '../services/system.js';

export const router = express.Router();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const ws = (req) => workspaces.getWorkspace(req.params.id);

function approvalResponse(res, req, action, payload, status = 428) {
  const workspace = ws(req);
  const approval = approvals.requestApproval({
    workspaceId: workspace.id, action, payload,
    sessionId: payload.session_id || null, taskId: payload.task_id || null,
  });
  return res.status(status).json({ error: 'approval_required', message: `Approval required: ${action}`, approval });
}

/* --------------------------------- health --------------------------------- */

router.get('/health', wrap(async (req, res) => {
  const db = getDb();
  db.prepare('SELECT 1 AS ok').get();
  res.json({
    ok: true, service: 'kr-nexvanta-ai-studio', version: (await systemInfo()).app.version,
    build: buildId(), build_hash: buildHash(), uptime_s: Math.round(process.uptime()),
    db: 'ok', time: new Date().toISOString(),
  });
}));

router.get('/system', wrap(async (req, res) => res.json(await systemInfo())));

/* ------------------------------- workspaces ------------------------------- */

router.get('/workspaces', wrap(async (req, res) => res.json(workspaces.listWorkspaces())));

router.post('/workspaces', wrap(async (req, res) => {
  const body = req.body || {};
  res.status(201).json(workspaces.createWorkspace({
    name: body.name, description: body.description, customPath: body.path, template: body.template,
    settings: body.settings,
  }));
}));

router.get('/workspaces/:id', wrap(async (req, res) => res.json(ws(req))));

router.patch('/workspaces/:id', wrap(async (req, res) => {
  res.json(workspaces.updateWorkspace(req.params.id, req.body || {}));
}));

router.delete('/workspaces/:id', wrap(async (req, res) => {
  res.json(workspaces.deleteWorkspace(req.params.id, {
    confirm: req.body?.confirm || req.query.confirm, purge: req.body?.purge === true || req.query.purge === 'true',
  }));
}));

router.get('/workspaces/:id/overview', wrap(async (req, res) => {
  const workspace = ws(req);
  let gitStatus = null;
  try { gitStatus = await git.gitStatus(workspace); } catch { gitStatus = { initialized: false }; }
  res.json({
    workspace,
    files: files.listFiles(workspace, { depth: 3 }),
    sessions: agent.listSessions(workspace.id).slice(0, 20),
    checkpoints: checkpoints.listCheckpoints(workspace.id).slice(0, 20),
    approvals: approvals.listApprovals(workspace.id, { status: 'pending' }),
    providers: providers.listProviders(),
    journal: journal.listJournal(workspace.id, { limit: 40 }),
    inputs: inputs.listInputs(workspace.id).slice(0, 50),
    mcp: mcp.listServers(workspace),
    git: gitStatus,
  });
}));

/* --------------------------------- files ---------------------------------- */

router.get('/workspaces/:id/files', wrap(async (req, res) => {
  res.json(files.listFiles(ws(req), { dir: req.query.dir || '.', depth: req.query.depth || 4 }));
}));

router.get('/workspaces/:id/file', wrap(async (req, res) => {
  if (!req.query.path) throw new HttpError(400, 'path query parameter required');
  res.json(files.readWorkspaceFile(ws(req), String(req.query.path)));
}));

router.put('/workspaces/:id/file', wrap(async (req, res) => {
  const { path: rel, content } = req.body || {};
  if (!rel) throw new HttpError(400, 'path required');
  res.json(files.writeWorkspaceFile(ws(req), String(rel), String(content ?? ''), 'user'));
}));

router.delete('/workspaces/:id/file', wrap(async (req, res) => {
  if (!req.query.path) throw new HttpError(400, 'path query parameter required');
  res.json(files.deleteWorkspaceFile(ws(req), String(req.query.path)));
}));

/* --------------------------------- journal -------------------------------- */

router.get('/workspaces/:id/journal', wrap(async (req, res) => {
  res.json(journal.listJournal(req.params.id, {
    after: Number(req.query.after) || 0, limit: Number(req.query.limit) || 100, type: req.query.type,
  }));
}));

router.get('/workspaces/:id/journal/verify', wrap(async (req, res) => {
  ws(req);
  res.json(journal.verifyJournal(req.params.id));
}));

/* ------------------------------- checkpoints ------------------------------ */

router.get('/workspaces/:id/checkpoints', wrap(async (req, res) => {
  res.json(checkpoints.listCheckpoints(req.params.id));
}));

router.post('/workspaces/:id/checkpoints', wrap(async (req, res) => {
  const workspace = ws(req);
  res.status(201).json(checkpoints.createCheckpoint(workspace, req.body?.label || `manual ${new Date().toISOString()}`, 'user'));
}));

router.get('/checkpoints/:checkpointId/diff', wrap(async (req, res) => {
  res.json(checkpoints.diffCheckpoint(req.params.checkpointId, ws({ params: { id: req.query.workspace_id } })));
}));

router.post('/checkpoints/:checkpointId/restore', wrap(async (req, res) => {
  const workspace = ws({ params: { id: req.body?.workspace_id || req.query.workspace_id } });
  res.json(checkpoints.restoreCheckpoint(req.params.checkpointId, workspace, 'user'));
}));

/* -------------------------------- sessions -------------------------------- */

router.get('/workspaces/:id/sessions', wrap(async (req, res) => {
  ws(req);
  res.json(agent.listSessions(req.params.id));
}));

router.post('/workspaces/:id/sessions', wrap(async (req, res) => {
  const workspace = ws(req);
  const session = await agent.createSession(workspace, {
    goal: req.body?.goal, title: req.body?.title, mode: req.body?.mode,
  });
  res.status(201).json(session);
}));

router.get('/sessions/:sessionId', wrap(async (req, res) => res.json(agent.getSession(req.params.sessionId))));

router.post('/sessions/:sessionId/resume', wrap(async (req, res) => res.json(await agent.resumeSession(req.params.sessionId))));

router.post('/sessions/:sessionId/cancel', wrap(async (req, res) => res.json(agent.cancelSession(req.params.sessionId))));

router.get('/sessions/:sessionId/report', wrap(async (req, res) => res.json(agent.sessionReport(req.params.sessionId))));

/* -------------------------------- approvals ------------------------------- */

router.get('/workspaces/:id/approvals', wrap(async (req, res) => {
  ws(req);
  res.json(approvals.listApprovals(req.params.id, { status: req.query.status }));
}));

router.post('/approvals/:approvalId/decide', wrap(async (req, res) => {
  const approval = approvals.decideApproval(req.params.approvalId, {
    approve: req.body?.approve === true, note: req.body?.note || '',
  });
  if (approval.status === 'approved' && approval.session_id) {
    setImmediate(() => {
      agent.resumeSession(approval.session_id).catch((err) => console.error('[approval] resume failed', redact(err.message)));
    });
  }
  res.json(approval);
}));

/* -------------------------------- providers ------------------------------- */

router.get('/providers', wrap(async (req, res) => res.json(providers.listProviders())));

router.post('/providers', wrap(async (req, res) => res.status(201).json(providers.createProvider(req.body || {}))));

router.patch('/providers/:providerId', wrap(async (req, res) => res.json(providers.updateProvider(req.params.providerId, req.body || {}))));

router.delete('/providers/:providerId', wrap(async (req, res) => res.json(providers.deleteProvider(req.params.providerId))));

router.post('/providers/:providerId/discover', wrap(async (req, res) => res.json(await providers.discoverProvider(req.params.providerId))));

router.post('/providers/:providerId/test', wrap(async (req, res) => res.json(await providers.testProvider(req.params.providerId))));

/* -------------------------------- terminal -------------------------------- */

router.post('/workspaces/:id/terminal', wrap(async (req, res) => {
  const workspace = ws(req);
  try {
    const result = await execTerminal(workspace, {
      command: req.body?.command, cwd: req.body?.cwd || '.', approvalId: req.body?.approvalId || null,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof ApprovalRequired) {
      return approvalResponse(res, req, 'run_command', { command: String(req.body?.command || ''), reason: err.payload.reason });
    }
    throw err;
  }
}));

/* Streaming terminal jobs: long-running commands, live output, stdin and cancellation. */

router.post('/workspaces/:id/terminal/jobs', wrap(async (req, res) => {
  const workspace = ws(req);
  try {
    const job = terminalJobs.startJob(workspace, {
      command: req.body?.command, cwd: req.body?.cwd || '.', approvalId: req.body?.approvalId || null,
    });
    res.status(201).json(job);
  } catch (err) {
    if (err instanceof ApprovalRequired) {
      return approvalResponse(res, req, 'run_command', { command: String(req.body?.command || ''), reason: err.payload.reason });
    }
    throw err;
  }
}));

router.get('/workspaces/:id/terminal/jobs', wrap(async (req, res) => {
  const workspace = ws(req);
  res.json(terminalJobs.listJobs(workspace.id));
}));

router.get('/terminal/jobs/:jobId', wrap(async (req, res) => {
  res.json(terminalJobs.getJob(req.params.jobId, { includeOutput: req.query.output !== 'false', after: Number(req.query.after) || 0 }));
}));

router.get('/terminal/jobs/:jobId/stream', (req, res) => {
  const after = Number(req.query.after) || 0;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let subscription;
  try {
    subscription = terminalJobs.subscribeJob(req.params.jobId, {
      after,
      onChunk: (chunk) => send('chunk', chunk),
      onExit: (info) => { send('exit', info); res.end(); },
    });
  } catch (err) {
    send('error', { error: err.message });
    return res.end();
  }
  send('ready', { job: subscription.job, after });
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(heartbeat); subscription.unsubscribe(); });
});

router.post('/terminal/jobs/:jobId/input', wrap(async (req, res) => {
  res.json(terminalJobs.sendInput(req.params.jobId, req.body?.data ?? ''));
}));

router.post('/terminal/jobs/:jobId/cancel', wrap(async (req, res) => {
  res.json(terminalJobs.cancelJob(req.params.jobId));
}));

router.delete('/terminal/jobs/:jobId', wrap(async (req, res) => {
  res.json(terminalJobs.removeJob(req.params.jobId));
}));

/* ----------------------------------- git ---------------------------------- */

router.get('/workspaces/:id/git/status', wrap(async (req, res) => res.json(await git.gitStatus(ws(req)))));
router.get('/workspaces/:id/git/diff', wrap(async (req, res) => res.json(await git.gitDiff(ws(req), { staged: req.query.staged === 'true' }))));
router.post('/workspaces/:id/git/commit', wrap(async (req, res) => res.json(await git.gitCommit(ws(req), req.body?.message, 'user'))));
router.get('/workspaces/:id/git/log', wrap(async (req, res) => res.json(await git.gitLog(ws(req), req.query.limit))));
router.post('/workspaces/:id/git/init', wrap(async (req, res) => res.json(await git.gitInit(ws(req)))));
router.get('/workspaces/:id/git/remotes', wrap(async (req, res) => res.json(await git.gitRemotes(ws(req)))));

router.post('/workspaces/:id/git/push', wrap(async (req, res) => {
  const workspace = ws(req);
  try {
    res.json(await git.gitPush(workspace, {
      approvalId: req.body?.approvalId, remote: req.body?.remote || 'origin', branch: req.body?.branch,
    }));
  } catch (err) {
    if (err instanceof ApprovalRequired) return approvalResponse(res, req, 'git_push', { ...err.payload, session_id: null });
    throw err;
  }
}));

router.post('/workspaces/:id/git/github', wrap(async (req, res) => {
  const workspace = ws(req);
  try {
    res.json(await git.createGitHubRepo(workspace, {
      approvalId: req.body?.approvalId, name: req.body?.name, privateRepo: req.body?.private !== false, push: req.body?.push === true,
    }));
  } catch (err) {
    if (err instanceof ApprovalRequired) return approvalResponse(res, req, 'github_create_repo', err.payload);
    throw err;
  }
}));

router.get('/github/status', wrap(async (req, res) => res.json(await git.githubStatus())));

router.post('/github/token', wrap(async (req, res) => {
  git.setGitHubToken(req.body?.token);
  res.json({ saved: true, status: await git.githubStatus() });
}));

/* ----------------------------------- MCP ---------------------------------- */

router.get('/workspaces/:id/mcp', wrap(async (req, res) => res.json(mcp.listServers(ws(req)))));

router.post('/workspaces/:id/mcp/servers', wrap(async (req, res) => {
  const workspace = ws(req);
  res.status(201).json(mcp.addServer(workspace, req.body || {}));
}));

router.delete('/workspaces/:id/mcp/servers/:name', wrap(async (req, res) => {
  res.json(mcp.removeServer(ws(req), req.params.name));
}));

router.post('/workspaces/:id/mcp/servers/:name/start', wrap(async (req, res) => {
  const workspace = ws(req);
  try {
    res.json(await mcp.startServer(workspace, req.params.name, { approvalId: req.body?.approvalId }));
  } catch (err) {
    if (err instanceof ApprovalRequired) return approvalResponse(res, req, 'mcp_start', err.payload);
    throw err;
  }
}));

router.post('/workspaces/:id/mcp/servers/:name/stop', wrap(async (req, res) => {
  res.json(mcp.stopClient(req.params.id, req.params.name));
}));

router.post('/workspaces/:id/mcp/servers/:name/call', wrap(async (req, res) => {
  res.json(await mcp.callTool(ws(req), req.params.name, req.body?.tool, req.body?.arguments || {}));
}));

/* --------------------------------- inputs --------------------------------- */

router.get('/workspaces/:id/inputs', wrap(async (req, res) => res.json(inputs.listInputs(req.params.id))));

router.post('/workspaces/:id/inputs/text', wrap(async (req, res) => {
  res.status(201).json(inputs.createTextInput(ws(req), { text: req.body?.text, name: req.body?.name, sessionId: req.body?.sessionId }));
}));

router.post('/workspaces/:id/inputs/url', wrap(async (req, res) => {
  res.status(201).json(await inputs.createUrlInput(ws(req), { url: req.body?.url, sessionId: req.body?.sessionId }));
}));

router.put('/workspaces/:id/inputs/file', express.raw({ type: () => true, limit: '50mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Raw file body required (application/octet-stream)');
  const filename = String(req.query.filename || 'upload.bin');
  const result = inputs.createFileInput(ws(req), {
    buffer: req.body, filename, mime: String(req.query.mime || req.headers['content-type'] || ''),
    sessionId: req.query.sessionId ? String(req.query.sessionId) : null,
  });
  res.status(201).json(result);
}));

router.post('/inputs/:inputId/attach', wrap(async (req, res) => {
  const input = inputs.getInput(req.params.inputId);
  const workspace = workspaces.getWorkspace(input.workspace_id);
  res.json(inputs.attachInputToSession(workspace, input.id, req.body?.sessionId));
}));

router.post('/inputs/:inputId/transcribe', wrap(async (req, res) => {
  const input = inputs.getInput(req.params.inputId);
  if (input.workspace_id !== req.body?.workspaceId && req.body?.workspaceId) throw new HttpError(403, 'Workspace mismatch');
  const workspace = workspaces.getWorkspace(input.workspace_id);
  try {
    res.json(await inputs.transcribeInput(input, { approvalId: req.body?.approvalId }));
  } catch (err) {
    if (err.status === 428) {
      const approval = approvals.requestApproval({
        workspaceId: workspace.id, action: 'paid_provider',
        payload: { purpose: 'transcription', input_id: input.id, ...(err.details || {}) },
      });
      return res.status(428).json({ error: 'approval_required', message: err.message, approval });
    }
    throw err;
  }
}));

const INLINE_SAFE = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/webm',
  'video/mp4', 'video/webm', 'application/pdf',
]);

router.get('/inputs/:inputId/file', wrap(async (req, res) => {
  const input = inputs.getInput(req.params.inputId);
  if (!input.stored_path || !fs.existsSync(input.stored_path)) throw new HttpError(404, 'Stored file not found');
  const inline = INLINE_SAFE.has(String(input.mime || '').toLowerCase());
  const filename = String(input.name || 'input.bin').replace(/[\r\n"\\]/g, '_').slice(0, 120);
  res.setHeader('Content-Type', inline ? input.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(input.stored_path).pipe(res);
}));

router.delete('/inputs/:inputId', wrap(async (req, res) => {
  const input = inputs.getInput(req.params.inputId);
  res.json(inputs.deleteInput(workspaces.getWorkspace(input.workspace_id), input.id));
}));

/* --------------------------------- events --------------------------------- */

router.get('/events', (req, res) => {
  const workspaceId = String(req.query.workspaceId || '');
  if (!workspaceId) throw new HttpError(400, 'workspaceId required');
  workspaces.getWorkspace(workspaceId);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`event: ready\ndata: ${JSON.stringify({ workspaceId, at: new Date().toISOString() })}\n\n`);
  const unsubscribe = subscribeWorkspace(workspaceId, (event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
});

/* --------------------------------- preview -------------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
};

export function servePreview(req, res) {
  const workspace = workspaces.getWorkspace(req.params.id);
  let rel;
  try { rel = decodeURIComponent(req.path || '/'); } catch { throw new HttpError(400, 'Invalid path'); }
  rel = rel.replace(/^\/+/, '');
  if (!rel || rel.endsWith('/')) rel = `${rel}${workspace.settings.preview_entry || 'index.html'}`;
  if (rel.split('/').some((part) => part.startsWith('.'))) throw new HttpError(403, 'Hidden paths are not served');
  let abs;
  try { abs = filesSafe(workspace.path, rel); } catch { throw new HttpError(403, 'Path is not allowed'); }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    const index = filesSafe(workspace.path, workspace.settings.preview_entry || 'index.html');
    if (fs.existsSync(index)) abs = index;
    else { res.status(404).type('text/plain').send('Preview file not found. Create index.html in the workspace.'); return; }
  }
  res.setHeader('Content-Type', MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'");
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(abs).pipe(res);
}

function filesSafe(root, rel) {
  const resolvedRoot = fs.realpathSync(root);
  const target = path.resolve(resolvedRoot, rel);
  if (!target.startsWith(resolvedRoot + path.sep)) throw new Error('escape');
  // A symlink inside the workspace must not expose files outside it.
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const real = fs.realpathSync(probe);
  if (real !== resolvedRoot && !real.startsWith(resolvedRoot + path.sep)) throw new Error('escape');
  return target;
}
