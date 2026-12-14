import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export async function setup(label = 'test') {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `nexvanta-${label}-`));
  process.env.NEXVANTA_DATA_DIR = dataDir;
  process.env.NEXVANTA_MASTER_KEY = crypto.randomBytes(32).toString('base64');
  process.env.NEXVANTA_MAX_TOOL_STEPS = '6';
  process.env.NEXVANTA_MAX_PARALLEL = '2';

  const [dbMod, wsMod, journalMod, providersMod, agentMod, checkpointMod, securityMod, filesMod, approvalsMod, configMod] = await Promise.all([
    import('../db.js'),
    import('../services/workspaces.js'),
    import('../services/journal.js'),
    import('../services/providers.js'),
    import('../services/agent.js'),
    import('../services/checkpoints.js'),
    import('../security.js'),
    import('../services/files.js'),
    import('../services/approvals.js'),
    import('../config.js'),
  ]);

  // Modules are cached per process, but each test needs its own data directory.
  // Re-point the shared config/paths objects (they are read at call time).
  configMod.config.dataDir = dataDir;
  Object.assign(configMod.paths, {
    db: path.join(dataDir, 'nexvanta.db'),
    projects: path.join(dataDir, 'projects'),
    checkpoints: path.join(dataDir, 'checkpoints'),
    inputs: path.join(dataDir, 'inputs'),
    masterKey: path.join(dataDir, 'master.key'),
    accessToken: path.join(dataDir, 'access-token'),
  });

  const db = dbMod.getDb();
  providersMod.ensureOfflineProvider();
  const workspace = wsMod.createWorkspace({ name: `Studio ${label}`, description: 'test workspace' });

  return {
    dataDir, db, workspace,
    dbMod, workspaces: wsMod, journal: journalMod, providers: providersMod,
    agent: agentMod, checkpoints: checkpointMod, security: securityMod, files: filesMod,
    approvals: approvalsMod,
    cleanup() {
      try { dbMod.closeDb(); } catch { /* ignore */ }
      try {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch { /* temp dir cleanup is best-effort */ }
    },
  };
}

export async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 100 } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}
