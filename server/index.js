import http from 'node:http';
import { createApp } from './app.js';
import { config, VERSION, isLoopbackHost, ensureAccessToken } from './config.js';
import { getDb, closeDb } from './db.js';
import { ensureOfflineProvider } from './services/providers.js';
import { bootstrapDefaultWorkspace } from './services/workspaces.js';
import { recoverInterruptedRuns } from './services/agent.js';
import { stopAll } from './services/mcp.js';
import { stopAllJobs } from './services/terminal-jobs.js';
import { buildId } from './services/system.js';

function bootstrap() {
  const db = getDb();
  db.prepare('SELECT 1').get();
  ensureOfflineProvider();
  const created = bootstrapDefaultWorkspace();
  const recovered = recoverInterruptedRuns();
  return { created, recovered };
}

const { created, recovered } = bootstrap();
const app = createApp();
const server = http.createServer(app);
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

server.listen(config.port, config.host, () => {
  console.log(`KR Nexvanta AI Studio v${VERSION} (${buildId()})`);
  console.log(`API + UI: http://${config.host}:${config.port}`);
  console.log(`Data: ${config.dataDir}`);
  if (created) console.log(`Created starter workspace: ${created.name}`);
  if (recovered.tasks || recovered.sessions) {
    console.log(`Recovered interrupted run state: ${recovered.sessions} session(s), ${recovered.tasks} task(s).`);
  }
  if (!isLoopbackHost(config.host)) {
    console.log('WARNING: bound beyond loopback. Bearer token required.');
    console.log(`Token: ${config.authToken || ensureAccessToken()}`);
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use.`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[${signal}] shutting down`);
  stopAll();
  stopAllJobs();
  server.close(() => {
    try { closeDb(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
