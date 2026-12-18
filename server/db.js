import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config, paths, ensureDataDirs } from './config.js';

let db = null;

const MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    settings_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'autonomous',
    status TEXT NOT NULL DEFAULT 'planning',
    provider_id TEXT,
    report TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_sessions_workspace ON sessions(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_messages_session ON messages(session_id, id);

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    deps_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_tasks_session ON tasks(session_id, seq);

  CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    actor TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(workspace_id, seq)
  );
  CREATE INDEX idx_journal_workspace ON journal(workspace_id, seq);

  CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'files',
    ref TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_checkpoints_workspace ON checkpoints(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    paid INTEGER NOT NULL DEFAULT 0,
    supports_tools INTEGER NOT NULL DEFAULT 1,
    daily_requests INTEGER NOT NULL DEFAULT 0,
    daily_tokens INTEGER NOT NULL DEFAULT 0,
    health_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_usage (
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider_id, day)
  );

  CREATE TABLE IF NOT EXISTS provider_models (
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    discovered_at TEXT NOT NULL,
    PRIMARY KEY (provider_id, model_id)
  );

  CREATE TABLE IF NOT EXISTS secrets (
    ref TEXT PRIMARY KEY,
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT,
    task_id TEXT,
    action TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    requested_at TEXT NOT NULL,
    decided_at TEXT,
    note TEXT
  );
  CREATE INDEX idx_approvals_workspace ON approvals(workspace_id, status, requested_at DESC);

  CREATE TABLE IF NOT EXISTS inputs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    stored_path TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    extracted_text TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_inputs_workspace ON inputs(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // Visible identity rename for the auto-created starter workspace only. IDs, paths,
  // settings and every user-created workspace are untouched.
  `
  UPDATE workspaces
  SET name = 'KK Build',
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE name = 'Nexvanta Demo'
    AND description = 'Starter workspace with a static app to verify editor, terminal, preview and agents.';
  `,
  // Durable project memory: structured memory, full-text index, snapshots. Workspace-scoped and
  // cascade-deleted with the workspace; never stores credentials (enforced in memory.js).
  `
  CREATE TABLE IF NOT EXISTS project_memory (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'user',
    session_id TEXT,
    supersedes_id TEXT,
    importance INTEGER NOT NULL DEFAULT 2,
    tags_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_memory_workspace ON project_memory(workspace_id, status, kind, updated_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS project_memory_fts USING fts5(
    memory_id UNINDEXED, workspace_id UNINDEXED, title, content, tags, tokenize = 'unicode61'
  );
  CREATE TRIGGER IF NOT EXISTS memory_fts_insert AFTER INSERT ON project_memory BEGIN
    INSERT INTO project_memory_fts(memory_id, workspace_id, title, content, tags)
    VALUES (new.id, new.workspace_id, new.title, new.content, new.tags_json);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON project_memory BEGIN
    DELETE FROM project_memory_fts WHERE memory_id = old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS memory_fts_update AFTER UPDATE ON project_memory BEGIN
    DELETE FROM project_memory_fts WHERE memory_id = old.id;
    INSERT INTO project_memory_fts(memory_id, workspace_id, title, content, tags)
    VALUES (new.id, new.workspace_id, new.title, new.content, new.tags_json);
  END;

  CREATE TABLE IF NOT EXISTS memory_snapshots (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'manual',
    memory_count INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_memory_snapshots_workspace ON memory_snapshots(workspace_id, created_at DESC);
  `,
  `
  -- Durable tool-idempotency ledger. Successful tool executions are recorded per session so a
  -- second task (or a resumed run) cannot repeat the identical write/command. Failures are NOT
  -- recorded, so genuine retries remain possible.
  CREATE TABLE IF NOT EXISTS tool_executions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    task_id TEXT,
    tool TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    args_json TEXT NOT NULL,
    result_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok',
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, session_id, tool, args_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_tool_executions_session ON tool_executions(session_id, tool);

  -- Per-task acceptance criteria derived from explicit user requirements. Stored separately so
  -- the migration stays idempotent when a database is rewound for recovery tests.
  CREATE TABLE IF NOT EXISTS task_acceptance (
    task_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    criteria_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_acceptance_session ON task_acceptance(session_id);
  `,
  // Repository Intelligence, two-way Git sync state, and secure OAuth connections.
  // Tokens are never stored here: only secret refs and non-sensitive connection metadata.
  `
  CREATE TABLE IF NOT EXISTS repository_connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'github',
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    full_name TEXT NOT NULL,
    url TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    private INTEGER NOT NULL DEFAULT 0,
    auth_mode TEXT NOT NULL DEFAULT 'none',
    oauth_connection_id TEXT,
    local_path TEXT NOT NULL DEFAULT '.',
    status TEXT NOT NULL DEFAULT 'connected',
    last_synced_commit TEXT,
    last_synced_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(workspace_id, provider, full_name)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_connections_workspace ON repository_connections(workspace_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS repository_analyses (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    connection_id TEXT REFERENCES repository_connections(id) ON DELETE SET NULL,
    source_url TEXT NOT NULL DEFAULT '',
    full_name TEXT NOT NULL DEFAULT '',
    ref TEXT NOT NULL DEFAULT '',
    commit_sha TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'complete',
    report_json TEXT NOT NULL,
    markdown TEXT NOT NULL DEFAULT '',
    coverage_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_repo_analyses_workspace ON repository_analyses(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS repo_sync_snapshots (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES repository_connections(id) ON DELETE CASCADE,
    branch TEXT NOT NULL,
    commit_sha TEXT NOT NULL DEFAULT '',
    files_json TEXT NOT NULL DEFAULT '[]',
    truncated INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_repo_snapshots_branch ON repo_sync_snapshots(connection_id, branch, created_at DESC);

  CREATE TABLE IF NOT EXISTS repo_sync_runs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES repository_connections(id) ON DELETE CASCADE,
    direction TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_commit TEXT NOT NULL DEFAULT '',
    target_commit TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'preview',
    preview_json TEXT NOT NULL DEFAULT '{}',
    approval_id TEXT,
    checkpoint_id TEXT,
    result_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_repo_sync_runs_workspace ON repo_sync_runs(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS oauth_states (
    state TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    scopes_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states(expires_at);

  CREATE TABLE IF NOT EXISTS oauth_connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    account_label TEXT NOT NULL DEFAULT '',
    scopes_json TEXT NOT NULL DEFAULT '[]',
    token_type TEXT NOT NULL DEFAULT 'Bearer',
    access_secret_ref TEXT NOT NULL,
    refresh_secret_ref TEXT,
    expires_at TEXT,
    status TEXT NOT NULL DEFAULT 'connected',
    last_error TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE(workspace_id, provider, account_id)
  );
  CREATE INDEX IF NOT EXISTS idx_oauth_connections_workspace ON oauth_connections(workspace_id, provider, updated_at DESC);
  `,
];

export function openDatabase(file = paths.db) {
  ensureDataDirs();
  const database = new DatabaseSync(file);
  database.exec('PRAGMA journal_mode = WAL');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec('PRAGMA synchronous = NORMAL');
  database.exec('PRAGMA busy_timeout = 5000');
  migrate(database);
  return database;
}



/*
  // Migration v6: Database referential hardening (planned)
  -- Add foreign key constraints to enforce referential integrity:
  --   ALTER TABLE repo_sync_runs ADD CONSTRAINT fk_sync_runs_approval FOREIGN KEY (approval_id) REFERENCES approvals(id);
  --   ALTER TABLE repo_sync_runs ADD CONSTRAINT fk_sync_runs_checkpoint FOREIGN KEY (checkpoint_id) REFERENCES checkpoints(id);
  --   ALTER TABLE repository_connections ADD CONSTRAINT fk_repo_connections_oauth FOREIGN KEY (oauth_connection_id) REFERENCES oauth_connections(id);
  -- These constraints are deferred/not enforced on existing data to preserve historical records.
  -- See: repo_sync_runs.approval_id, repo_sync_runs.checkpoint_id, repository_connections.oauth_connection_id
*/

function migrate(database) {
  const row = database.prepare('PRAGMA user_version').get();
  const current = Number(row.user_version || 0);
  for (let i = current; i < MIGRATIONS.length; i += 1) {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(MIGRATIONS[i]);
      database.exec(`PRAGMA user_version = ${i + 1}`);
      database.exec('COMMIT');
    } catch (err) {
      database.exec('ROLLBACK');
      throw err;
    }
  }
}

export function getDb() {
  if (!db) {
    if (!fs.existsSync(config.dataDir)) ensureDataDirs();
    db = openDatabase();
  }
  return db;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/*
 * Foreign-key hardening migration (SQLite 3.44.5 safe table-rebuild).
 * NOT auto-applied to existing user/production DBs by startup migrations.
 * Run only on disposable test DBs / explicit operator-approved migration flow.
 */
export function migrateForeignKeyConstraints(database) {
  // Must run outside a transaction to toggle foreign_keys.
  database.exec('PRAGMA foreign_keys = OFF');
  database.exec('BEGIN IMMEDIATE');
  try {
    // Detect orphan references before rebuild.
    const orphanApproval = database.prepare(
      `SELECT COUNT(*) AS c FROM repo_sync_runs r
       WHERE r.approval_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.id = r.approval_id)`
    ).get().c;
    const orphanCheckpoint = database.prepare(
      `SELECT COUNT(*) AS c FROM repo_sync_runs r
       WHERE r.checkpoint_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.id = r.checkpoint_id)`
    ).get().c;
    const orphanOauth = database.prepare(
      `SELECT COUNT(*) AS c FROM repository_connections rc
       WHERE rc.oauth_connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM oauth_connections oc WHERE oc.id = rc.oauth_connection_id)`
    ).get().c;
    if (Number(orphanApproval) > 0 || Number(orphanCheckpoint) > 0 || Number(orphanOauth) > 0) {
      throw new Error(`FK migration blocked: orphan references found (approval=${orphanApproval}, checkpoint=${orphanCheckpoint}, oauth_connection=${orphanOauth})`);
    }

    // Rebuild repository_connections to add oauth_connection_id FK.
    database.exec(`
      CREATE TABLE IF NOT EXISTS repository_connections_new (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        provider TEXT NOT NULL DEFAULT 'github',
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        full_name TEXT NOT NULL,
        url TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        private INTEGER NOT NULL DEFAULT 0,
        auth_mode TEXT NOT NULL DEFAULT 'none',
        oauth_connection_id TEXT REFERENCES oauth_connections(id) ON DELETE SET NULL,
        local_path TEXT NOT NULL DEFAULT '.',
        status TEXT NOT NULL DEFAULT 'connected',
        last_synced_commit TEXT,
        last_synced_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(workspace_id, provider, full_name)
      );
      INSERT INTO repository_connections_new (
        id, workspace_id, provider, owner, name, full_name, url, default_branch, private, auth_mode,
        oauth_connection_id, local_path, status, last_synced_commit, last_synced_at, created_at, updated_at
      )
      SELECT
        id, workspace_id, provider, owner, name, full_name, url, default_branch, private, auth_mode,
        oauth_connection_id, local_path, status, last_synced_commit, last_synced_at, created_at, updated_at
      FROM repository_connections;
      DROP TABLE repository_connections;
      ALTER TABLE repository_connections_new RENAME TO repository_connections;
      CREATE INDEX IF NOT EXISTS idx_repo_connections_workspace ON repository_connections(workspace_id, updated_at DESC);
    `);

    // Rebuild repo_sync_runs to add approval_id/checkpoint_id FKs.
    database.exec(`
      CREATE TABLE IF NOT EXISTS repo_sync_runs_new (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL REFERENCES repository_connections(id) ON DELETE CASCADE,
        direction TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_commit TEXT NOT NULL DEFAULT '',
        target_commit TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'preview',
        preview_json TEXT NOT NULL DEFAULT '{}',
        approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
        checkpoint_id TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO repo_sync_runs_new (
        id, workspace_id, connection_id, direction, branch, base_commit, target_commit, status,
        preview_json, approval_id, checkpoint_id, result_json, created_at, updated_at
      )
      SELECT
        id, workspace_id, connection_id, direction, branch, base_commit, target_commit, status,
        preview_json, approval_id, checkpoint_id, result_json, created_at, updated_at
      FROM repo_sync_runs;
      DROP TABLE repo_sync_runs;
      ALTER TABLE repo_sync_runs_new RENAME TO repo_sync_runs;
      CREATE INDEX IF NOT EXISTS idx_repo_sync_runs_workspace ON repo_sync_runs(workspace_id, created_at DESC);
    `);

    database.exec('COMMIT');
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    database.exec('PRAGMA foreign_keys = ON');
    throw err;
  }

  database.exec('PRAGMA foreign_keys = ON');
  const fkProblems = database.prepare('PRAGMA foreign_key_check').all();
  if (fkProblems.length > 0) {
    throw new Error(`FK migration completed but foreign_key_check reported ${fkProblems.length} issue(s)`);
  }
  return { ok: true, fkProblems: 0 };
}

export function tx(fn) {
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(database);
    database.exec('COMMIT');
    return result;
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export const now = () => new Date().toISOString();

export function parseJson(value, fallback) {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
