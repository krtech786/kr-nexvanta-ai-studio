export interface Workspace {
  id: string;
  name: string;
  slug: string;
  path: string;
  description: string;
  status: string;
  settings: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface FileEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
}

export interface GitStatus {
  initialized: boolean;
  branch: string | null;
  clean: boolean | null;
  changes: { code: string; path: string }[];
  raw?: string;
}

export interface Task {
  id: string;
  session_id: string;
  seq: number;
  title: string;
  prompt: string;
  deps: string[];
  status: string;
  phase?: 'research' | 'architecture' | 'development' | 'qa';
  attempts: number;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: number;
  role: string;
  content: string;
  meta: Record<string, unknown>;
  created_at: string;
}

export interface Approval {
  id: string;
  workspace_id: string;
  session_id: string | null;
  task_id: string | null;
  action: string;
  payload: Record<string, unknown>;
  status: string;
  requested_at: string;
  decided_at: string | null;
  note: string | null;
}

export interface SessionAttachment {
  id: string;
  workspace_id: string;
  session_id: string | null;
  kind: string;
  name: string;
  mime: string;
  size: number;
  created_at: string;
  has_text: boolean;
  has_analysis: boolean;
}

export interface Session {
  id: string;
  workspace_id: string;
  title: string;
  goal: string;
  mode: string;
  execution_mode?: string;
  intent_kind?: string;
  attachments?: SessionAttachment[];
  status: string;
  provider_id: string | null;
  report: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  tasks?: Task[];
  task_count?: number;
  task_done?: number;
  checkpoint?: { id: string; label: string; created_at: string } | null;
  messages?: Message[];
  approvals?: Approval[];
}

export interface ChatConversation {
  id: string;
  workspace_id: string;
  title: string;
  goal: string;
  mode: string;
  status: string;
  provider_id: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
  last_message: { role: string; content: string; created_at: string } | null;
}

export interface ChatDetail {
  conversation: ChatConversation;
  workspace: Workspace;
  messages: Message[];
  attachments: SessionAttachment[];
}

export interface Checkpoint {
  id: string;
  label: string;
  kind: string;
  file_count: number;
  total_bytes: number;
  created_at: string;
}

export interface Provider {
  id: string;
  name: string;
  kind: 'offline' | 'openai' | 'ollama' | string;
  base_url: string;
  model: string;
  priority: number;
  enabled: boolean;
  paid: boolean;
  supports_tools: boolean;
  daily_requests: number;
  daily_tokens: number;
  health: { status?: string; checked_at?: string; latency_ms?: number; error?: string; failures?: number; cooldown_until?: string };
  has_key: boolean;
  usage: { day: string; requests: number; tokens: number };
  capabilities?: {
    tools: boolean | null;
    contextLimit: number | null;
    outputLimit: number | null;
    modalities: string[] | null;
    free: boolean | null;
    local: boolean;
    paid: boolean;
  } | null;
  catalog_models?: { id: string; name: string; context_limit: number; output_limit: number | null; tools: boolean; free: boolean }[];
  created_at: string;
  updated_at: string;
}

export interface ProviderConfigExport {
  format: string;
  exported_at: string;
  providers: {
    name: string;
    kind: string;
    base_url: string;
    model: string;
    priority: number;
    enabled: boolean;
    paid: boolean;
    supports_tools: boolean;
    daily_requests: number;
    daily_tokens: number;
    key_configured: boolean;
  }[];
}

export interface ProviderImportResult {
  format: string;
  created: number;
  updated: number;
  skipped: number;
  needs_key: { id: string; name: string }[];
  paid: number;
}

export interface ChatProviderPreview {
  provider: { id: string; name: string; model: string; kind: string } | null;
  skipped_providers: {
    provider_id: string;
    provider_name: string;
    provider: string;
    model: string;
    provider_kind: string;
    reasons: string[];
  }[];
}

export interface JournalEntry {
  id: number;
  workspace_id: string;
  seq: number;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  prev_hash: string;
  hash: string;
  created_at: string;
}

export interface InputItem {
  id: string;
  workspace_id: string;
  session_id: string | null;
  kind: string;
  name: string;
  mime: string;
  size: number;
  stored_path: string | null;
  meta: Record<string, unknown>;
  text: string | null;
  created_at: string;
}

export interface McpServer {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  running: boolean;
  pid: number | null;
  tools: { name: string; description?: string; inputSchema?: unknown }[];
  stderr_tail: string;
}

export interface Overview {
  workspace: Workspace;
  files: { entries: FileEntry[]; truncated: boolean };
  sessions: Session[];
  checkpoints: Checkpoint[];
  approvals: Approval[];
  providers: Provider[];
  personal_chat_provider?: ChatProviderPreview;
  journal: JournalEntry[];
  inputs: InputItem[];
  mcp: McpServer[];
  memory?: MemorySummary;
  git: GitStatus;
}

export interface SystemInfo {
  app: { version: string; build: string; build_hash: string | null; root: string };
  runtime: { node: string; platform: string; arch: string; pid: number; uptime_s: number };
  data_dir: string;
  security?: { secrets_encryption: string; master_key_source: string; hardware_backed_key: boolean; note: string };
  limits: Record<string, number>;
  tools: Record<string, string | null>;
  capabilities: Record<string, boolean>;
  paths: Record<string, string>;
}

export interface CheckpointDiff {
  checkpoint: { id: string; label: string; created_at: string };
  added: { path: string; size: number }[];
  removed: { path: string; size: number }[];
  modified: { path: string; old_size: number; size: number; patch?: string }[];
  truncated: boolean;
}

export interface TerminalChunk {
  seq: number;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  at: string;
}

export interface TerminalJob {  id: string;
  workspace_id: string;
  command: string;
  cwd: string;
  status: 'running' | 'exited' | 'failed' | 'cancelled' | 'timed_out';
  code: number | null;
  signal: string | null;
  pid: number | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number;
  timed_out: boolean;
  cancelled: boolean;
  truncated: boolean;
  output_bytes: number;
  last_seq: number;
  output?: TerminalChunk[];
}

export interface MediaAnalysis {
  input_id: string;
  kind: string;
  name: string;
  generated_at: string;
  tools: Record<string, boolean | string>;
  metadata: {
    available?: boolean;
    reason?: string;
    format?: { duration?: string; format_name?: string; bit_rate?: string };
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string; sample_rate?: string; channels?: number }[];
  } | null;
  transcript: string | null;
  transcript_error: string | null;
  keyframes: { file: string; timestamp_seconds: number | null; bytes: number }[];
  keyframe_error?: string;
  ocr_text: string;
  ocr_error: string | null;
  requirements: string[];
  action_items: string[];
  summary: string;
  markdown?: string;
  report_path?: string;
}

export interface MemoryItem {
  id: string;
  workspace_id: string;
  kind: string;
  status: string;
  title: string;
  content: string;
  source: string;
  session_id: string | null;
  supersedes_id: string | null;
  importance: number;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface MemorySnapshot {
  id: string;
  workspace_id: string;
  label: string;
  reason: string;
  memory_count: number;
  created_at: string;
}

export interface MemorySummary {
  active: number;
  counts: Record<string, number>;
  snapshots: number;
  has_profile: boolean;
}

export interface ProjectState {
  workspace: { id: string; name: string; description: string; path: string };
  profile: { id: string; stack: string[]; architecture: string; repository: string; branch: string; notes: string; updated_at: string } | null;
  git: { initialized?: boolean; branch?: string | null; clean?: boolean | null; changes?: number } | null;
  memory: MemorySummary;
  active_sessions: { id: string; title: string; status: string; task_count: number; task_done: number }[];
  last_completed_session: { id: string; title: string; updated_at: string } | null;
  pending_tasks: { id: string; title: string; status: string }[];
  pending_approvals: number;
  last_snapshot: { id: string; label: string; reason: string; memory_count: number; created_at: string } | null;
}

/* --------------------- Phase 2: repositories, sync, OAuth ------------------ */

export interface RepositoryConnection {
  id: string;
  workspace_id: string;
  provider: string;
  owner: string;
  name: string;
  full_name: string;
  url: string;
  default_branch: string;
  private: boolean;
  auth_mode: string;
  oauth_connection_id: string | null;
  local_path: string;
  status: string;
  last_synced_commit: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RepositorySearchItem {
  full_name: string;
  owner: string;
  name: string;
  description: string;
  html_url: string;
  default_branch: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  stars: number;
  language: string | null;
  license: string | null;
  updated_at: string | null;
}

export interface RepositorySearchResponse {
  query: string;
  authenticated: boolean;
  public_only: boolean;
  total_count: number;
  items: RepositorySearchItem[];
  source: string;
}

export interface RepositoryLicenseInfo {
  detected: boolean;
  spdx: string | null;
  name: string | null;
  family: string;
  source: string | null;
  compatible: boolean;
  note: string | null;
}

export interface RepositoryDecision {
  decision: 'REUSE' | 'ADAPT' | 'REBUILD' | 'REJECT' | string;
  rationale: string[];
  conditions: string[];
  license_ok: boolean;
}

export interface RepositoryAiInsights {
  ok: boolean;
  error?: string;
  provider?: { id?: string; name?: string; kind?: string; model?: string };
  provider_failures?: { provider_name?: string; provider?: string; message?: string; model?: string }[];
  skipped_providers?: Record<string, unknown>[];
  summary?: string;
  recommendations?: string[];
  risks?: string[];
  suggested_plan?: string[];
  suggested_tests?: string[];
  approval_needed?: string[];
  context_preserved?: boolean;
  task_context?: { analysis_id: string; decision: string; memory_ids: string[] };
  generated_at?: string;
}

export interface RepositoryReport {
  source: {
    kind: string;
    connection_id: string | null;
    full_name: string;
    url: string | null;
    local_path: string;
    commit_sha: string;
    branch: string | null;
  };
  decision: RepositoryDecision;
  license: RepositoryLicenseInfo;
  tree: { file_count: number; total_bytes: number; truncated: boolean; symlinks_skipped: number; files_sample?: { path: string; size: number }[] };
  languages: { language: string; files: number; bytes: number }[];
  docs?: { count: number; files: string[]; readme_title?: string | null };
  architecture?: {
    frameworks: string[]; entrypoints: string[]; scripts: Record<string, string>;
    top_level: { name: string; files: number }[]; dependency_count: number;
  };
  dependencies: {
    ecosystems: string[]; last_updated?: string | null; count: number; dev_count: number;
    dependencies?: { name: string; version: string; dev: boolean }[];
    truncated?: boolean; vulnerability_audit?: string; vulnerability_note?: string;
  };
  database?: { detected: boolean; orms: string[]; engines: string[]; migrations: string[]; models: string[]; migration_count: number };
  apis: { count: number; endpoints?: { file: string; method: string; path: string }[]; truncated?: boolean };
  auth?: { signals: string[]; files: string[] };
  security: {
    scanned_files: number;
    findings: { severity: string; kind: string; file: string; line?: number; message?: string }[];
    counts: { high?: number; medium?: number; low?: number };
    truncated?: boolean; note?: string;
  };
  build: { config_files: string[]; ci_files: string[]; scripts: Record<string, string>; has_build_config: boolean; run_safe_note?: string };
  tests: { test_files?: { rel: string; size: number; abs?: string }[]; test_file_count: number; test_scripts: Record<string, string>; has_tests: boolean };
  limits: { max_files: number; max_read_file_bytes: number; max_total_read_bytes: number; read_truncated?: boolean; skipped_entries?: number; note?: string };
  ai_insights?: RepositoryAiInsights;
}

export interface RepositoryAnalysis {
  id: string;
  workspace_id: string;
  connection_id: string | null;
  source_url: string;
  full_name: string;
  ref: string;
  commit_sha: string;
  status: string;
  report: RepositoryReport;
  markdown: string;
  coverage: Record<string, unknown>;
  created_at: string;
}

export interface RepositoryAnalysisList {
  id: string;
  workspace_id: string;
  connection_id: string | null;
  source_url: string;
  full_name: string;
  ref: string;
  commit_sha: string;
  status: string;
  report: RepositoryReport;
  markdown?: string;
  coverage: Record<string, unknown>;
  created_at: string;
}

export interface RepositorySyncFile {
  path: string;
  status: string;
  action?: string;
  local_changed?: boolean;
  remote_changed?: boolean;
  binary?: boolean;
  conflict_type?: string;
  preview?: string;
}

export interface RepositorySyncConflict {
  path: string;
  type: string;
  local_preview?: string;
  remote_preview?: string;
  conflict_preview?: string | null;
  preview?: string;
  local_present?: boolean;
  remote_present?: boolean;
}

export interface RepositoryCommit {
  hash: string;
  short_hash?: string;
  author?: string;
  date?: string;
  subject?: string;
}

export interface RepositorySyncPreview {
  branch?: string;
  local_branch?: string;
  local_commit?: string;
  remote_commit?: string;
  merge_base?: string;
  ahead?: number;
  behind?: number;
  ahead_commits?: RepositoryCommit[];
  commits?: RepositoryCommit[];
  total_commits?: number;
  files?: RepositorySyncFile[];
  conflicts?: RepositorySyncConflict[];
  summary?: {
    total?: number; remote_changes?: number; local_changes?: number; writes?: number;
    deletes?: number; conflicts?: number; auto_merged?: number;
  };
  remote_diff?: string;
  remote_diff_truncated?: boolean;
  diff?: string;
  diff_truncated?: boolean;
  blockers?: string[];
  can_apply?: boolean;
  working_tree?: { clean: boolean; changes?: { code: string; path: string }[] };
  approval_action?: string;
  preview_hash?: string;
  note?: string;
  truncated?: boolean;
}

export interface RepositorySyncRun {
  id: string;
  workspace_id: string;
  connection_id: string;
  direction: 'pull' | 'push' | string;
  branch: string;
  base_commit: string;
  target_commit: string;
  status: string;
  preview: RepositorySyncPreview;
  approval_id: string | null;
  checkpoint_id: string | null;
  result: Record<string, unknown> & {
    applied?: boolean; pushed?: boolean; verified?: boolean; merge_commit?: boolean;
    local_commit?: string; previous_local_commit?: string; remote_commit?: string;
    remote_head?: string | null; written?: string[]; deleted?: string[]; error?: string;
  };
  created_at: string;
  updated_at: string;
  connection_full_name?: string | null;
  can_rollback?: boolean;
}

export interface RepositorySyncStatus {
  connection: { id: string; full_name: string; provider: string; url: string; default_branch: string; local_path: string; private: boolean; auth_mode: string };
  repo_path: string;
  branch: string | null;
  clean: boolean;
  changes: { code: string; path: string }[];
  head: string | null;
  uncommitted_changes: boolean;
  protected_branches: string[];
}

export interface RepositoryBranches {
  connection_id: string;
  current_branch: string | null;
  remote_default_branch: string;
  local_branches: string[];
  protected_branches: string[];
}

export interface RepositoryCompare {
  connection_id: string;
  base: string;
  head: string;
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  behind: number;
  ahead: number;
  commits: RepositoryCommit[];
  files: { status: string; path: string }[];
  diff: string;
  diff_truncated: boolean;
  same: boolean;
}

export interface RepositoryFileDiff {
  path: string;
  base: string;
  head: string;
  diff: string;
  truncated: boolean;
  binary: boolean;
}

export interface OAuthPermission {
  scope: string;
  description: string;
  broad: boolean;
}

export interface OAuthProviderInfo {
  id: string;
  label: string;
  configured: boolean;
  client_id_configured: boolean;
  missing: string[];
  pkce: boolean;
  default_scopes: string[];
  allowed_scopes: string[];
  default_permissions: OAuthPermission[];
  notes: string;
  callback_path: string;
  external_credentials_required: boolean;
}

export interface OAuthConnection {
  id: string;
  workspace_id: string;
  provider: string;
  provider_label: string;
  account_id: string;
  account_label: string;
  scopes: string[];
  permissions: OAuthPermission[];
  token_type: string;
  expires_at: string | null;
  has_access_token: boolean;
  has_refresh_token: boolean;
  status: string;
  last_error: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

export interface OAuthStartResponse {
  provider: string;
  authorization_url: string;
  state: string;
  redirect_uri: string;
  scopes: string[];
  permissions: OAuthPermission[];
  pkce: boolean;
  expires_at: string;
}
