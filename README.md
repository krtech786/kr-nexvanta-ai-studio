# KR Nexvanta AI Studio

Android-first, local-first AI software development studio. It runs on the device, keeps all durable
state in a local SQLite database and on-disk project workspaces, and can drive open or
OpenAI-compatible AI providers through a routed, quota-aware fallback chain.

> **Branch policy:** all work lives on `development`. `main` is never created, committed to,
> merged into, or modified by this project's tooling.

## What is implemented

| Capability | Status | Where |
| --- | --- | --- |
| Multiple independent project workspaces | Implemented | `server/services/workspaces.js` |
| Persistent project memory + hash-chained command journal | Implemented | `server/services/journal.js` |
| Exact resume + crash recovery | Implemented | `server/services/recovery.js` |
| One-command autonomous development | Implemented | `server/services/agent.js` |
| Provider discovery, routing, fallback, tool orchestration | Implemented | `server/services/providers.js` |
| Parallel agents / tasks | Implemented (bounded concurrency) | `server/services/agent.js` |
| Text, URL, file, image, audio, video inputs | Implemented | `server/services/inputs.js` |
| Code editor, terminal, live preview | Implemented | `web/src/` |
| GitHub, Git, MCP integrations | Implemented (guarded) | `server/services/git.js`, `mcp.js` |
| Tests, security checks, performance checks | Implemented | `server/test/`, `scripts/verify.mjs` |
| Build + deployment preparation + verified deploy gate | Implemented (deploy gated) | `scripts/deploy.mjs`, `docs/DEPLOYMENT.md` |
| Checkpoints, diffs, rollback, reports | Implemented | `server/services/checkpoints.js` |

See `docs/COMPLETION.md` for the auditable, current completion report and the exact list of
verified vs. blocked items. Nothing in this repository claims a test or deployment passed unless
there is captured evidence.

## Requirements

- Node.js **22+** (Node 26 tested; uses the built-in `node:sqlite`).
- pnpm **10+** (npm also works, but the lockfile is pnpm).
- Git CLI for checkpoints and repository operations.
- Android SDK + JDK only if you want to build the native shell/APK. The PWA works without them.

## Quick start

```bash
pnpm install
pnpm dev          # API on 127.0.0.1:7777, UI on 127.0.0.1:5173
```

Open <http://127.0.0.1:5173>. The first launch creates `data/nexvanta.db`, a local auth token, and a
default workspace. No API keys are required: the built-in `offline-demo` provider exercises the full
agent loop deterministically so every feature can be verified with zero budget.

Production build:

```bash
pnpm build
pnpm start        # single process serves API + built UI on 127.0.0.1:7777
```

## Configuration

Copy `.env.example` to `.env` (never commit it). Keys are read once and stored encrypted at rest
(AES-256-GCM, key file permission `0600`). On Android the native shell supplies a Keystore-wrapped
key; the Node-only fallback is documented in `docs/SECURITY.md`.

```bash
NEXVANTA_HOST=127.0.0.1
NEXVANTA_PORT=7777
NEXVANTA_DATA_DIR=./data
NEXVANTA_MASTER_KEY=        # optional, base64 32 bytes
```

## Safety model

- Workspace file tools are sandboxed to the workspace root (realpath checked).
- Shell commands run with a timeout, output cap, and a destructive-command denylist. Destructive
  or external actions require an explicit approval record.
- Paid providers are skipped unless the workspace explicitly allows paid usage **and** an approval
  exists for the run.
- Pushing, repository creation, deployments and MCP server starts are gated actions.
- The API binds loopback by default and rejects cross-origin mutations (DNS-rebinding protection).

## License

MIT (this project). Every dependency is audited; see `docs/LICENSES.md`.
