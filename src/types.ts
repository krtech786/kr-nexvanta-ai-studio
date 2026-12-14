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

export interface Session {
  id: string;
  workspace_id: string;
  title: string;
  goal: string;
  mode: string;
  status: string;
  provider_id: string | null;
  report: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  tasks?: Task[];
  task_count?: number;
  task_done?: number;
  messages?: Message[];
  approvals?: Approval[];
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
  created_at: string;
  updated_at: string;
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
  journal: JournalEntry[];
  inputs: InputItem[];
  mcp: McpServer[];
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

export interface TerminalJob {
  id: string;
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
