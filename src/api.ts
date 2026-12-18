import type {
  Approval, ChatConversation, ChatDetail, Checkpoint, CheckpointDiff, InputItem, JournalEntry, McpServer, MediaAnalysis, MemoryItem, MemorySnapshot, Overview,
  ProjectState, Provider, ProviderConfigExport, ProviderImportResult, Session, SystemInfo, Workspace, GitStatus, FileEntry, TerminalJob,
  RepositoryConnection, RepositorySearchResponse, RepositoryAnalysis, RepositoryAnalysisList,
  RepositorySyncRun, RepositorySyncStatus, RepositoryBranches, RepositoryCompare, RepositoryFileDiff,
  RepositoryCommit, OAuthProviderInfo, OAuthConnection, OAuthStartResponse,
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

function getAuthToken(): string | null {
  try {
    const meta = document.querySelector('meta[name="nexvanta-auth-token"]');
    if (meta) {
      const token = meta.getAttribute('content');
      if (token && token.trim()) return token.trim();
    }
  } catch { /* ignore */ }
  return null;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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
  createSession: (id: string, goal: string, title?: string, inputIds: string[] = [], providerId?: string) =>
    request<Session>(`/workspaces/${id}/sessions`, { method: 'POST', body: JSON.stringify({ goal, title, inputIds, ...(providerId ? { providerId } : {}) }) }),
  resumeSession: (sessionId: string) => request<Session>(`/sessions/${sessionId}/resume`, { method: 'POST', body: '{}' }),
  pauseSession: (sessionId: string) => request<Session>(`/sessions/${sessionId}/pause`, { method: 'POST', body: '{}' }),
  cancelSession: (sessionId: string) => request<Session>(`/sessions/${sessionId}/cancel`, { method: 'POST', body: '{}' }),
  report: (sessionId: string) => request<{ session_id: string; status: string; report: string }>(`/sessions/${sessionId}/report`),

  chatConversations: (id: string) => request<ChatConversation[]>(`/workspaces/${id}/chat/conversations`),
  createChatConversation: (id: string, payload: { title?: string; language?: string } = {}) =>
    request<ChatDetail>(`/workspaces/${id}/chat/conversations`, { method: 'POST', body: JSON.stringify(payload) }),
  chatConversation: (id: string) => request<ChatDetail>(`/chat/conversations/${id}`),
  postChatMessage: (id: string, payload: { content: string; inputIds?: string[]; language?: string }) =>
    request<{ conversation: ChatConversation; message: { id: number; role: string; content: string; meta: Record<string, unknown>; created_at: string }; user_message: { id: number; role: string; content: string; meta: Record<string, unknown>; created_at: string } }>(
      `/chat/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify(payload) },
    ),

  approvals: (id: string, status?: string) => request<Approval[]>(`/workspaces/${id}/approvals${status ? `?status=${status}` : ''}`),
  decide: (approvalId: string, approve: boolean, note = '') =>
    request<Approval>(`/approvals/${approvalId}/decide`, { method: 'POST', body: JSON.stringify({ approve, note }) }),

  providers: () => request<Provider[]>('/providers'),
  exportProviderConfig: () => request<ProviderConfigExport>('/providers/export'),
  importProviderConfig: (config: ProviderConfigExport) => request<ProviderImportResult>('/providers/import', { method: 'POST', body: JSON.stringify(config) }),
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
  uploadInputWithProgress: (id: string, file: File, onProgress?: (percent: number) => void) => new Promise<InputItem>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const query = new URLSearchParams({ filename: file.name, mime: file.type || 'application/octet-stream' });
    xhr.open('PUT', `/api/workspaces/${id}/inputs/file?${query.toString()}`);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.round((event.loaded / Math.max(event.total, 1)) * 100));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Upload failed: network error'));
    xhr.onload = () => {
      let body: { error?: string; message?: string; details?: unknown; approval?: Approval } | null = null;
      try { body = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { body = null; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as unknown as InputItem);
      else reject(new ApiError(xhr.status, body?.message || body?.error || `Upload failed (HTTP ${xhr.status})`, body?.details, body?.approval));
    };
    xhr.send(file);
  }),
  attachInput: (inputId: string, sessionId: string) =>
    request<{ attached: boolean }>(`/inputs/${inputId}/attach`, { method: 'POST', body: JSON.stringify({ sessionId }) }),
  transcribeInput: (inputId: string, workspaceId: string, approvalId?: string) =>
    request<InputItem>(`/inputs/${inputId}/transcribe`, { method: 'POST', body: JSON.stringify({ workspaceId, approvalId }) }),
  analyzeInput: (inputId: string, workspaceId: string, approvalId?: string) =>
    request<MediaAnalysis>(`/inputs/${inputId}/analyze`, { method: 'POST', body: JSON.stringify({ workspaceId, approvalId }) }),
  inputAnalysis: (inputId: string) => request<MediaAnalysis>(`/inputs/${inputId}/analysis`),
  deleteInput: (inputId: string) => request<{ deleted: boolean }>(`/inputs/${inputId}`, { method: 'DELETE' }),

  memoryList: (id: string, params: { query?: string; kind?: string; status?: string; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (params.query) search.set('query', params.query);
    if (params.kind) search.set('kind', params.kind);
    if (params.status) search.set('status', params.status);
    if (params.limit) search.set('limit', String(params.limit));
    return request<MemoryItem[]>(`/workspaces/${id}/memory${search.toString() ? `?${search}` : ''}`);
  },
  memoryAdd: (id: string, data: { kind: string; title: string; content: string; tags?: string[]; importance?: number; sessionId?: string }) =>
    request<MemoryItem>(`/workspaces/${id}/memory`, { method: 'POST', body: JSON.stringify(data) }),
  memoryUpdate: (memoryId: string, data: Record<string, unknown>) =>
    request<MemoryItem>(`/memory/${memoryId}`, { method: 'PATCH', body: JSON.stringify(data) }),
  memorySupersede: (memoryId: string, data: { title?: string; content: string; tags?: string[] }) =>
    request<{ previous: MemoryItem; current: MemoryItem }>(`/memory/${memoryId}/supersede`, { method: 'POST', body: JSON.stringify(data) }),
  memoryDelete: (memoryId: string) => request<{ deleted: boolean }>(`/memory/${memoryId}`, { method: 'DELETE' }),
  memoryState: (id: string) => request<ProjectState>(`/workspaces/${id}/memory/state`),
  memoryContext: (id: string, query: string) =>
    request<{ text: string; memoryIds: string[] }>(`/workspaces/${id}/memory/context?query=${encodeURIComponent(query)}`),
  memoryProfile: (id: string, patch: Record<string, unknown>) =>
    request<ProjectState['profile']>(`/workspaces/${id}/memory/profile`, { method: 'POST', body: JSON.stringify(patch) }),
  memorySnapshots: (id: string) => request<MemorySnapshot[]>(`/workspaces/${id}/memory/snapshots`),
  memoryCreateSnapshot: (id: string, label: string) =>
    request<MemorySnapshot>(`/workspaces/${id}/memory/snapshots`, { method: 'POST', body: JSON.stringify({ label }) }),
  memoryRestore: (id: string, snapshotId: string) =>
    request<{ restored: number; safety_snapshot_id: string }>(`/workspaces/${id}/memory/snapshots/${snapshotId}/restore`, { method: 'POST', body: '{}' }),
  memoryExport: (id: string) => request<Record<string, unknown>>(`/workspaces/${id}/memory/export`),
  memoryImport: (id: string, payload: unknown, confirm: string) =>
    request<{ imported: number; safety_snapshot_id: string }>(`/workspaces/${id}/memory/import`, { method: 'POST', body: JSON.stringify({ payload, confirm }) }),
  memoryDeleteAll: (id: string, confirm: string, purgeSnapshots = false) =>
    request<{ deleted: boolean; safety_snapshot_id: string | null }>(`/workspaces/${id}/memory`, { method: 'DELETE', body: JSON.stringify({ confirm, purgeSnapshots }) }),

  /* --------------------- Phase 2: repositories, sync, OAuth ------------------ */
  oauthProviders: () => request<OAuthProviderInfo[]>('/oauth/providers'),
  configureOAuthProvider: (provider: string, data: { clientId?: string; clientSecret?: string }) =>
    request<OAuthProviderInfo>(`/oauth/providers/${encodeURIComponent(provider)}/config`, { method: 'POST', body: JSON.stringify(data) }),
  oauthConnections: (workspaceId: string) => request<OAuthConnection[]>(`/workspaces/${workspaceId}/oauth/connections`),
  startOAuth: (workspaceId: string, provider: string, scopes?: string[]) =>
    request<OAuthStartResponse>(`/workspaces/${workspaceId}/oauth/${encodeURIComponent(provider)}/start`, {
      method: 'POST', body: JSON.stringify(scopes ? { scopes } : {}),
    }),
  refreshOAuth: (workspaceId: string, connectionId: string) =>
    request<OAuthConnection>(`/workspaces/${workspaceId}/oauth/connections/${connectionId}/refresh`, { method: 'POST', body: '{}' }),
  revokeOAuth: (workspaceId: string, connectionId: string) =>
    request<OAuthConnection>(`/workspaces/${workspaceId}/oauth/connections/${connectionId}/revoke`, { method: 'POST', body: '{}' }),

  repoSearch: (workspaceId: string, query: string, oauthConnectionId?: string) => {
    const params = new URLSearchParams({ query });
    if (oauthConnectionId) params.set('oauthConnectionId', oauthConnectionId);
    return request<RepositorySearchResponse>(`/workspaces/${workspaceId}/repositories/search?${params}`);
  },
  repoAuthenticated: (workspaceId: string, oauthConnectionId: string) =>
    request<{ authenticated: boolean; public_only: boolean; items: RepositorySearchResponse['items'] }>(
      `/workspaces/${workspaceId}/repositories/authenticated?oauthConnectionId=${encodeURIComponent(oauthConnectionId)}`,
    ),
  repoConnections: (workspaceId: string) => request<RepositoryConnection[]>(`/workspaces/${workspaceId}/repositories/connections`),
  addRepoConnection: (workspaceId: string, data: {
    provider: string; fullName: string; defaultBranch?: string; localPath?: string; private?: boolean; oauthConnectionId?: string | null;
  }) => request<RepositoryConnection>(`/workspaces/${workspaceId}/repositories/connections`, { method: 'POST', body: JSON.stringify(data) }),
  deleteRepoConnection: (workspaceId: string, connectionId: string) =>
    request<{ deleted: boolean; id: string }>(`/workspaces/${workspaceId}/repositories/connections/${connectionId}`, { method: 'DELETE' }),
  importRepo: (workspaceId: string, data: {
    fullName: string; branch?: string; targetDir: string; approvalId?: string; oauthConnectionId?: string; defaultBranch?: string;
  }) => request<{
    imported?: boolean; path?: string; connection?: RepositoryConnection; commit_sha?: string;
    target_dir?: string; branch?: string; checkpoint_id?: string;
  }>(
    `/workspaces/${workspaceId}/repositories/import`, { method: 'POST', body: JSON.stringify(data) },
  ),
  analyzeRepo: (workspaceId: string, data: { connectionId?: string; targetDir?: string; fullName?: string }) =>
    request<RepositoryAnalysis>(`/workspaces/${workspaceId}/repositories/analyze`, { method: 'POST', body: JSON.stringify(data) }),
  repoAnalyses: (workspaceId: string) => request<RepositoryAnalysisList[]>(`/workspaces/${workspaceId}/repositories/analyses`),
  repoAnalysis: (workspaceId: string, analysisId: string) =>
    request<RepositoryAnalysis>(`/workspaces/${workspaceId}/repositories/analyses/${analysisId}`),
  repoAnalyzeAi: (workspaceId: string, analysisId: string, approvalId?: string) =>
    request<{ analysis: RepositoryAnalysis; insights: NonNullable<RepositoryAnalysis['report']['ai_insights']> }>(
      `/workspaces/${workspaceId}/repositories/analyses/${analysisId}/ai`, { method: 'POST', body: JSON.stringify({ approvalId }) },
    ),
  repoCreateSession: (workspaceId: string, analysisId: string, data: { goal?: string; mode?: string }) =>
    request<{ session: Session; analysis_id: string }>(
      `/workspaces/${workspaceId}/repositories/analyses/${analysisId}/session`, { method: 'POST', body: JSON.stringify(data) },
    ),

  syncStatus: (workspaceId: string, connectionId: string) =>
    request<RepositorySyncStatus>(`/workspaces/${workspaceId}/repositories/${connectionId}/sync/status`),
  syncBranches: (workspaceId: string, connectionId: string) =>
    request<RepositoryBranches>(`/workspaces/${workspaceId}/repositories/${connectionId}/branches`),
  syncCommits: (workspaceId: string, connectionId: string, branch?: string) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    return request<RepositoryCommit[]>(`/workspaces/${workspaceId}/repositories/${connectionId}/commits${params.toString() ? `?${params}` : ''}`);
  },
  syncCompare: (workspaceId: string, connectionId: string, base: string, head: string, includeDiff = true) => {
    const params = new URLSearchParams({ base, head, diff: includeDiff ? 'true' : 'false' });
    return request<RepositoryCompare>(`/workspaces/${workspaceId}/repositories/${connectionId}/compare?${params}`);
  },
  syncFileDiff: (workspaceId: string, connectionId: string, base: string, head: string, filePath: string) => {
    const params = new URLSearchParams({ base, head, path: filePath });
    return request<RepositoryFileDiff>(`/workspaces/${workspaceId}/repositories/${connectionId}/file-diff?${params}`);
  },
  syncPullPreview: (workspaceId: string, connectionId: string, branch?: string) =>
    request<RepositorySyncRun>(`/workspaces/${workspaceId}/repositories/${connectionId}/sync/pull-preview`, {
      method: 'POST', body: JSON.stringify({ branch }),
    }),
  syncPushPreview: (workspaceId: string, connectionId: string, branch?: string) =>
    request<RepositorySyncRun>(`/workspaces/${workspaceId}/repositories/${connectionId}/sync/push-preview`, {
      method: 'POST', body: JSON.stringify({ branch }),
    }),
  syncApply: (workspaceId: string, runId: string, data: {
    approvalId?: string; resolutions?: Record<string, 'ours' | 'theirs' | { choice: 'content'; content: string }>;
  }) => request<RepositorySyncRun>(`/workspaces/${workspaceId}/repositories/sync/runs/${runId}/apply`, {
    method: 'POST', body: JSON.stringify(data),
  }),
  syncHistory: (workspaceId: string, connectionId?: string) =>
    request<RepositorySyncRun[]>(`/workspaces/${workspaceId}/repositories/sync/history${connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : ''}`),
  syncRollback: (workspaceId: string, runId: string, approvalId?: string) =>
    request<{
      rolled_back: boolean; run: RepositorySyncRun; history_reset: boolean; files?: number;
      restored_checkpoint_id?: string; safety_checkpoint_id?: string;
    }>(
      `/workspaces/${workspaceId}/repositories/sync/runs/${runId}/rollback`, { method: 'POST', body: JSON.stringify({ approvalId }) },
    ),
  createRepoPullRequest: (workspaceId: string, connectionId: string, data: {
    title: string; body?: string; head: string; base?: string; approvalId?: string;
  }) => request<{ created: boolean; pull_request: { number: number; html_url: string; state: string; verified: boolean }; approval_id: string }>(
    `/workspaces/${workspaceId}/repositories/${connectionId}/pull-requests`, { method: 'POST', body: JSON.stringify(data) },
  ),
};
