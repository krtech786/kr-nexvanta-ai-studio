import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getDb, now } from '../db.js';
import { appendJournal } from './journal.js';
import { emitWorkspaceEvent } from '../events.js';
import { assertApproved, consumeApproval } from './approvals.js';
import { HttpError, ApprovalRequired, redact } from '../security.js';

const clients = new Map();
const starting = new Map();
const protocolVersion = '2024-11-05';

function internalDir(workspace, { create = false } = {}) {
  const dir = path.join(workspace.path, '.nexvanta');
  if (fs.existsSync(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new HttpError(403, '.nexvanta must not be a symlink');
    const real = fs.realpathSync(dir);
    const root = fs.realpathSync(workspace.path);
    if (real !== root && !real.startsWith(root + path.sep)) throw new HttpError(403, '.nexvanta escapes the workspace');
  } else if (create) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function configPath(workspace, options) { return path.join(internalDir(workspace, options), 'mcp.json'); }

export function readConfig(workspace) {
  const file = configPath(workspace);
  if (!fs.existsSync(file)) return { servers: [] };
  if (fs.lstatSync(file).isSymbolicLink()) throw new HttpError(403, 'MCP config must not be a symlink');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { servers: Array.isArray(data.servers) ? data.servers : [] };
  } catch {
    throw new HttpError(500, 'MCP config is not valid JSON');
  }
}

function writeConfig(workspace, config) {
  const file = configPath(workspace, { create: true });
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new HttpError(403, 'MCP config must not be a symlink');
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

export function addServer(workspace, { name, command, args = [], env = {}, enabled = true }) {
  const cleanName = String(name || '').trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(cleanName)) throw new HttpError(400, 'Server name must be 1-40 chars [A-Za-z0-9_-]');
  if (!command || typeof command !== 'string') throw new HttpError(400, 'Command required');
  if (command.length > 500) throw new HttpError(400, 'Command is too long');
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw new HttpError(400, 'Args must be strings');
  if (args.length > 64 || args.join(' ').length > 4000) throw new HttpError(400, 'Too many or too-long arguments');
  const cleanEnv = {};
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(k)) throw new HttpError(400, `Invalid environment variable name: ${k}`);
      cleanEnv[k] = String(v);
      if (cleanEnv[k].length > 4000) throw new HttpError(400, `Environment variable ${k} is too long`);
    }
  }
  if (JSON.stringify(cleanEnv).length > 16_384) throw new HttpError(400, 'Environment block is too large');
  const config = readConfig(workspace);
  if (config.servers.some((s) => s.name === cleanName)) throw new HttpError(409, 'Server already exists');
  config.servers.push({ name: cleanName, command, args, env: cleanEnv, enabled: !!enabled });
  writeConfig(workspace, config);
  appendJournal(workspace.id, 'mcp.server_added', 'user', { name: cleanName, command });
  return { name: cleanName };
}

export function removeServer(workspace, name) {
  const config = readConfig(workspace);
  const next = config.servers.filter((s) => s.name !== name);
  if (next.length === config.servers.length) throw new HttpError(404, 'Server not found');
  writeConfig(workspace, { servers: next });
  stopClient(workspace.id, name);
  appendJournal(workspace.id, 'mcp.server_removed', 'user', { name });
  return { removed: true };
}

export function listServers(workspace) {
  const config = readConfig(workspace);
  return config.servers.map((server) => {
    const client = clients.get(key(workspace.id, server.name));
    return {
      name: server.name, command: server.command, args: server.args, enabled: server.enabled !== false,
      running: !!client?.ready, pid: client?.child?.pid || null, tools: client?.tools || [],
      stderr_tail: client?.stderr || '',
    };
  });
}

function key(workspaceId, name) { return `${workspaceId}:${name}`; }

class McpClient {
  constructor(workspace, server) {
    this.workspace = workspace;
    this.server = server;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.tools = [];
    this.ready = false;
    this.child = null;
  }

  async start() {
    const env = {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || '/tmp',
      TMPDIR: process.env.TMPDIR || '/tmp', LANG: process.env.LANG || 'C',
      ...Object.fromEntries(Object.entries(this.server.env || {}).map(([k, v]) => [k, String(v)])),
    };
    this.child = spawn(this.server.command, this.server.args || [], {
      cwd: this.workspace.path, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', (err) => this.failAll(`spawn error: ${err.message}`));
    this.child.on('exit', () => {
      this.ready = false;
      this.failAll('MCP server exited');
    });
    this.child.stdin.on('error', () => { /* surfaced through pending request failures */ });
    this.child.stderr.on('data', (chunk) => {
      this.stderr = redact((this.stderr + chunk.toString('utf8')).slice(-4000));
    });
    this.child.stdout.on('data', (chunk) => this.onData(chunk));
    const init = await this.request('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'kr-nexvanta-ai-studio', version: '0.1.0' },
    }, 20_000);
    this.notify('notifications/initialized', {});
    const listed = await this.request('tools/list', {}, 20_000);
    this.tools = Array.isArray(listed?.tools) ? listed.tools : [];
    this.ready = true;
    return { init, tools: this.tools };
  }

  onData(chunk) {
    this.buffer += chunk.toString('utf8');
    if (this.buffer.length > 10 * 1024 * 1024) { this.buffer = ''; return; }
    let index;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new HttpError(502, `MCP error: ${msg.error.message || 'unknown'}`));
        else resolve(msg.result);
      }
    }
  }

  notify(method, params) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    try { this.child.stdin.write(payload + '\n'); } catch { /* server gone; pending requests fail */ }
  }

  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, `MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.child.stdin.write(payload + '\n'); } catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }

  failAll(message) {
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new HttpError(502, message)); }
    this.pending.clear();
  }

  async call(name, args) {
    if (!this.ready) throw new HttpError(409, 'MCP server is not running');
    return this.request('tools/call', { name, arguments: args || {} }, 60_000);
  }

  stop() {
    try { this.child?.kill('SIGTERM'); } catch { /* already gone */ }
    setTimeout(() => { try { this.child?.kill('SIGKILL'); } catch { /* gone */ } }, 1500).unref?.();
    this.failAll('MCP server stopped');
    this.ready = false;
  }
}

export async function startServer(workspace, name, { approvalId } = {}) {
  const config = readConfig(workspace);
  const server = config.servers.find((s) => s.name === name);
  if (!server) throw new HttpError(404, 'MCP server not found');
  if (!approvalId) {
    throw new ApprovalRequired('mcp_start', { name, command: server.command, args: server.args, reason: 'Executes a local process from your configuration.' });
  }
  const approval = assertApproved(workspace.id, approvalId, 'mcp_start');
  if (approval.payload?.name && approval.payload.name !== name) throw new HttpError(403, 'Approval was issued for a different MCP server');
  if (approval.payload?.command && approval.payload.command !== server.command) throw new HttpError(403, 'Approval was issued for a different MCP command');
  if (Array.isArray(approval.payload?.args) && JSON.stringify(approval.payload.args) !== JSON.stringify(server.args || [])) {
    throw new HttpError(403, 'Approval was issued for different MCP arguments');
  }

  const id = key(workspace.id, name);
  if (clients.get(id)?.ready) return { already: true, tools: clients.get(id).tools };
  if (starting.has(id)) return starting.get(id);
  consumeApproval(approval.id, 'mcp_start');

  const task = (async () => {
    const client = new McpClient(workspace, server);
    clients.set(id, client);
    try {
      const info = await client.start();
      appendJournal(workspace.id, 'mcp.started', 'user', { name, tools: client.tools.map((t) => t.name), approval_id: approvalId });
      emitWorkspaceEvent(workspace.id, 'mcp.started', { name });
      return { started: true, tools: client.tools, server_info: info.init?.serverInfo || null };
    } catch (err) {
      if (clients.get(id) === client) clients.delete(id);
      client.stop();
      throw err instanceof HttpError ? err : new HttpError(502, `MCP start failed: ${redact(err.message)}`);
    }
  })();
  starting.set(id, task);
  try {
    return await task;
  } finally {
    starting.delete(id);
  }
}

export async function callTool(workspace, name, toolName, args = {}) {
  const client = clients.get(key(workspace.id, name));
  if (!client?.ready) throw new HttpError(409, 'MCP server is not running; start it first');
  const result = await client.call(toolName, args);
  appendJournal(workspace.id, 'mcp.tool_called', 'agent', { name, tool: toolName, error: !!result?.isError });
  emitWorkspaceEvent(workspace.id, 'mcp.call', { name, tool: toolName });
  return result;
}

export function stopClient(workspaceId, name) {
  const client = clients.get(key(workspaceId, name));
  if (!client) return { stopped: false };
  client.stop();
  clients.delete(key(workspaceId, name));
  return { stopped: true };
}

export function stopAll() {
  for (const [id, client] of clients) { client.stop(); clients.delete(id); }
}
