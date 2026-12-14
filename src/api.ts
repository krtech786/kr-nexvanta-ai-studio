import type {
  Approval, Checkpoint, CheckpointDiff, InputItem, JournalEntry, McpServer, Overview,
  Provider, Session, SystemInfo, Workspace, GitStatus, FileEntry, TerminalJob,
} from './types';

export class ApiError extends Error {
  status: number;
  details?: unknown;
  approval?: Approval;
  constructor(status: number, message: string, details?: unknown, approval?: Approval) {
    super(message);
    this.status = status;
    this.details = details;
    this.approval = approval;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  let body: unknown = null;
  const text = await res.text();
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const payload = body as { error?: string; message?: string; details?: unknown; approval?: Approval };
    throw new ApiError(res.status, payload?.message || payload?.error || `HTTP ${res.status}`, payload?.details, payload?.approval);
  }
  return body as T;
}

export const api = {
  health: () => request<{ ok: boolean; build: string; version: string; build_hash: string | null }>('/health'),
  system: () => request<SystemInfo>('/system'),

  workspaces: () => request<Workspace[]>('/workspaces'),
  workspace: (id: string) => request<Workspace>(`/workspaces/${id}`),
  createWorkspace: (data: { name: string; description?: string; path?: string; template?: string }) =>
    request<Workspace>('/workspaces', { method: 'POST', body: JSON.stringify(data) }),
  updateWorkspace: (id: string, data: Partial<Workspace> & { settings?: Record<string, unknown> }) =>
    request<Workspace>(`/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteWorkspace: (id: string, confirm: string, purge = false) =>
    request<{ deleted: boolean; purged: boolean }>(`/workspaces/${id}`, { method: 'DELETE', body: JSON.stringify({ confirm, purge }) }),
  overview: (id: string) => request<Overview>(`/workspaces/${id}/overview`),

  files: (id: string, dir = '.', depth = 5) =>
    request<{ entries: FileEntry[]; truncated: boolean }>(`/workspaces/${id}/files?dir=${encodeURIComponent(dir)}&depth=${depth}`),
  readFile: (id: string, path: string) => request<{ path: string; content: string; size: number; modified: string }>(`/workspaces/${id}/file?path=${encodeURIComponent(path)}`),
  writeFile: (id: string, path: string, content: string) =>
    request<{ path: string; size: number; created: boolean }>(`/workspaces/${id}/file`, { method: 'PUT', body: JSON.stringify({ path, content }) }),
  deleteFile: (id: string, path: string) => request<{ deleted: boolean }>(`/workspaces/${id}/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),

  journal: (id: string, after = 0, limit = 150, type?: string) =>
    request<JournalEntry[]>(`/workspaces/${id}/journal?after=${after}&limit=${limit}${type ? `&type=${encodeURIComponent(type)}` : ''}`),
  verifyJournal: (id: string) => request<{ ok: boolean; checked: number; head?: string; brokenAt?: number; reason?: string }>(`/workspaces/${id}/journal/verify`),

  checkpoints: (id: string) => request<Checkpoint[]>(`/workspaces/${id}/checkpoints`),
  createCheckpoint: (id: string, label: string) => request<Checkpoint>(`/workspaces/${id}/checkpoints`, { method: 'POST', body: JSON.stringify({ label }) }),
  checkpointDiff: (workspaceId: string, checkpointId: string) =>
    request<CheckpointDiff>(`/checkpoints/${checkpointId}/diff?workspace_id=${workspaceId}`),
  restoreCheckpoint: (workspaceId: string, checkpointId: string) =>
    request<{ restored: string; safety_checkpoint_id: string; files: number }>(`/checkpoints/${checkpointId}/restore`, { method: 'POST', body: JSON.stringify({ workspace_id: workspaceId }) }),

  sessions: (id: string) => request<Session[]>(`/workspaces/${id}/sessions`),
  session: (sessionId: string) => request<Session>(`/sessions/${sessionId}`),
  createSession: (id: string, goal: string, title?: string) =>
    request<Session>(`/workspaces/${id}/sessions`, { method: 'POST', body: JSON.stringify({ goal, title }) }),
  resumeSession: (sessionId: string) => request<Session>(`/sessions/${sessionId}/resume`, { method: 'POST', body: '{}' }),
  cancelSession: (sessionId: string) => request<Session>(`/sessions/${sessionId}/cancel`, { method: 'POST', body: '{}' }),
  report: (sessionId: string) => request<{ session_id: string; status: string; report: string }>(`/sessions/${sessionId}/report`),

  approvals: (id: string, status?: string) => request<Approval[]>(`/workspaces/${id}/approvals${status ? `?status=${status}` : ''}`),
  decide: (approvalId: string, approve: boolean, note = '') =>
    request<Approval>(`/approvals/${approvalId}/decide`, { method: 'POST', body: JSON.stringify({ approve, note }) }),

  providers: () => request<Provider[]>('/providers'),
  createProvider: (data: Record<string, unknown>) => request<Provider>('/providers', { method: 'POST', body: JSON.stringify(data) }),
  updateProvider: (id: string, data: Record<string, unknown>) => request<Provider>(`/providers/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteProvider: (id: string) => request<{ deleted: boolean }>(`/providers/${id}`, { method: 'DELETE' }),
  discoverProvider: (id: string) => request<{ models: string[]; latency_ms: number }>(`/providers/${id}/discover`, { method: 'POST', body: '{}' }),
  testProvider: (id: string) => request<{ ok: boolean; reply: string; latency_ms: number }>(`/providers/${id}/test`, { method: 'POST', body: '{}' }),

  terminal: (id: string, command: string, approvalId?: string) =>
    request<{ command: string; code: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number; truncated: boolean }>(
      `/workspaces/${id}/terminal`, { method: 'POST', body: JSON.stringify({ command, approvalId }) },
    ),
  terminalStart: (id: string, command: string, approvalId?: string) =>
    request<TerminalJob>(`/workspaces/${id}/terminal/jobs`, { method: 'POST', body: JSON.stringify({ command, approvalId }) }),
  terminalJobs: (id: string) => request<TerminalJob[]>(`/workspaces/${id}/terminal/jobs`),
  terminalJob: (jobId: string) => request<TerminalJob>(`/terminal/jobs/${jobId}`),
  terminalInput: (jobId: string, data: string) =>
    request<{ written: number }>(`/terminal/jobs/${jobId}/input`, { method: 'POST', body: JSON.stringify({ data }) }),
  terminalCancel: (jobId: string) =>
    request<TerminalJob>(`/terminal/jobs/${jobId}/cancel`, { method: 'POST', body: '{}' }),

  gitStatus: (id: string) => request<GitStatus>(`/workspaces/${id}/git/status`),
  gitDiff: (id: string) => request<{ diff: string; stat: string }>(`/workspaces/${id}/git/diff`),
  gitCommit: (id: string, message: string) => request<{ committed: boolean; head?: string; message?: string }>(`/workspaces/${id}/git/commit`, { method: 'POST', body: JSON.stringify({ message }) }),
  gitLog: (id: string) => request<{ hash: string; author: string; date: string; subject: string }[]>(`/workspaces/${id}/git/log`),
  gitInit: (id: string) => request<{ initialized: boolean }>(`/workspaces/${id}/git/init`, { method: 'POST', body: '{}' }),
  gitPush: (id: string, approvalId?: string, remote = 'origin', branch?: string) =>
    request<{ pushed: boolean; command_ok: boolean; verified: boolean; head: string; remote_head: string | null; checks: { ran: { name: string; code: number }[]; skipped?: string } }>(
      `/workspaces/${id}/git/push`, { method: 'POST', body: JSON.stringify({ approvalId, remote, branch }) },
    ),
  createGitHubRepo: (id: string, approvalId: string | undefined, name: string, privateRepo: boolean) =>
    request<{ created: boolean; verified: boolean; repo: { url?: string } | null }>(`/workspaces/${id}/git/github`, { method: 'POST', body: JSON.stringify({ approvalId, name, private: privateRepo }) }),
  githubStatus: () => request<{ configured: boolean; authenticated: boolean; login?: string | null; error?: string | null }>('/github/status'),
  saveGithubToken: (token: string) => request<{ saved: boolean; status: { authenticated: boolean; login?: string | null } }>('/github/token', { method: 'POST', body: JSON.stringify({ token }) }),

  mcp: (id: string) => request<McpServer[]>(`/workspaces/${id}/mcp`),
  addMcpServer: (id: string, data: { name: string; command: string; args: string[]; env?: Record<string, string> }) =>
    request<{ name: string }>(`/workspaces/${id}/mcp/servers`, { method: 'POST', body: JSON.stringify(data) }),
  removeMcpServer: (id: string, name: string) => request<{ removed: boolean }>(`/workspaces/${id}/mcp/servers/${name}`, { method: 'DELETE' }),
  startMcpServer: (id: string, name: string, approvalId?: string) =>
    request<{ started: boolean; tools: { name: string; description?: string }[] }>(`/workspaces/${id}/mcp/servers/${name}/start`, { method: 'POST', body: JSON.stringify({ approvalId }) }),
  stopMcpServer: (id: string, name: string) => request<{ stopped: boolean }>(`/workspaces/${id}/mcp/servers/${name}/stop`, { method: 'POST', body: '{}' }),
  callMcpTool: (id: string, name: string, tool: string, args: Record<string, unknown>) =>
    request<unknown>(`/workspaces/${id}/mcp/servers/${name}/call`, { method: 'POST', body: JSON.stringify({ tool, arguments: args }) }),

  inputs: (id: string) => request<InputItem[]>(`/workspaces/${id}/inputs`),
  addTextInput: (id: string, text: string, name?: string) =>
    request<InputItem>(`/workspaces/${id}/inputs/text`, { method: 'POST', body: JSON.stringify({ text, name }) }),
  addUrlInput: (id: string, url: string) => request<InputItem>(`/workspaces/${id}/inputs/url`, { method: 'POST', body: JSON.stringify({ url }) }),
  uploadInput: async (id: string, file: File) => {
    const res = await fetch(`/api/workspaces/${id}/inputs/file?filename=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type)}`, {
      method: 'PUT', body: file, headers: { 'content-type': file.type || 'application/octet-stream' },
    });
    const body = await res.json();
    if (!res.ok) throw new ApiError(res.status, body.error || 'Upload failed', body.details, body.approval);
    return body as InputItem;
  },
  attachInput: (inputId: string, sessionId: string) =>
    request<{ attached: boolean }>(`/inputs/${inputId}/attach`, { method: 'POST', body: JSON.stringify({ sessionId }) }),
  transcribeInput: (inputId: string, workspaceId: string, approvalId?: string) =>
    request<InputItem>(`/inputs/${inputId}/transcribe`, { method: 'POST', body: JSON.stringify({ workspaceId, approvalId }) }),
  deleteInput: (inputId: string) => request<{ deleted: boolean }>(`/inputs/${inputId}`, { method: 'DELETE' }),
};
