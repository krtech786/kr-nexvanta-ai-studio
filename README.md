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
| Exact resume + crash recovery | Implemented | `server/services/agent.js` |
| One-command autonomous development | Implemented | `server/services/agent.js` |
| Provider discovery, routing, fallback, tool orchestration | Implemented | `server/services/providers.js` |
| Parallel agents / tasks | Implemented (bounded concurrency) | `server/services/agent.js` |
| Text, URL, file, image, audio, video inputs | Implemented; local transcription engine pluggable | `server/services/inputs.js` |
| Code editor, terminal, live preview | Implemented (streaming shell jobs, no PTY) | `src/`, `server/services/terminal-jobs.js` |
| GitHub, Git, MCP integrations | Implemented (guarded; push refuses main, runs pre-push checks) | `server/services/git.js`, `mcp.js` |
| Tests, security checks, performance checks | Implemented (32 backend tests) | `server/test/`, `scripts/verify.mjs` |
| Browser E2E suite | Written and typechecked; **NOT RUN here** (Playwright unsupported on Android host) | `e2e/`, `playwright.config.ts` |
| Build + deployment preparation + verified deploy gate | Implemented (deploy gated, nothing deployed) | `scripts/deploy.mjs`, `docs/DEPLOYMENT.md` |
| Checkpoints, diffs, rollback, reports | Implemented | `server/services/checkpoints.js` |
| Installable PWA | Implemented | `public/manifest.webmanifest`, `public/sw.js` |
| Native signed APK | **Blocked — no JDK/Android SDK** | `docs/ANDROID.md` |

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

Quality gates (each one runs something real; see `docs/COMPLETION.md` for current evidence):

```bash
pnpm test            # 32 backend tests
pnpm typecheck       # TypeScript (UI, E2E suite, config)
pnpm build           # production PWA
pnpm verify          # tests + typecheck + build + boot + real API smoke test
pnpm test:e2e        # Playwright (requires a supported host; NOT runnable on Android)
pnpm test:perf       # measured latency budgets → docs/PERF.md
pnpm audit:licenses  # installed-tree licence audit → docs/LICENSES.md
pnpm android:check   # PWA vs native readiness; exit 2 = toolchain blocked
pnpm rotate:key      # re-encrypt secrets with a new master key (stop studio first)
pnpm deploy          # refuses to run without target, credentials and confirmation
```

## Configuration

Copy `.env.example` to `.env` (never commit it). `pnpm dev` and `pnpm start` load it
automatically. Provider keys are read through the API and stored encrypted at rest (AES-256-GCM,
key file permission `0600`). On Android the native shell is intended to supply a Keystore-wrapped
key; that bridge is not implemented yet — see `docs/SECURITY.md` and `docs/ANDROID.md`.

```bash
NEXVANTA_HOST=127.0.0.1
NEXVANTA_PORT=7777
NEXVANTA_DATA_DIR=./data
NEXVANTA_MASTER_KEY=        # optional, base64 32 bytes
```

## Safety model

- Workspace file tools are sandboxed to the workspace root (realpath checked); previews cannot follow symlinks out.
- Shell commands run with a timeout, output cap, process-group kill, and a destructive-command denylist. Destructive or external actions require an explicit approval record.
- Child processes never inherit the studio master key or auth token; secret-shaped environment variables are stripped unless explicitly passed.
- Paid providers are skipped unless the workspace explicitly allows paid usage **and** an approval exists for the run.
- Pushing, repository creation, deployments and MCP server starts are gated actions. Push refuses `main`/`master`, requires a clean tree, runs the project's `test`/`build`, and reports success only after `ls-remote` verification.
- Uploaded files are never served with an executable content type; preview documents run under a CSP sandbox with an opaque origin.
- The journal payload is redacted structurally (never by regex over serialized JSON) and hash-chained.
- The API binds loopback by default and rejects cross-origin mutations (DNS-rebinding protection).

## Documentation

- `docs/ARCHITECTURE.md` — components, storage, agent loop, routing.
- `docs/API.md` — every HTTP endpoint and its guards.
- `docs/USER_GUIDE.md` — how to use each workspace tab.
- `docs/SECURITY.md` — threat model, enforced controls, and limits.
- `docs/COMPLETION.md` — current evidence: what was executed and what is blocked.
- `docs/DEPLOYMENT.md` — verified deploy gate and hosting constraints.
- `docs/ANDROID.md` — PWA install and the blocked native path.
- `docs/TROUBLESHOOTING.md` — real symptoms and fixes.
- `docs/RELEASE.md` — release checklist and packaging.
- `docs/LICENSES.md` — generated inventory of the installed dependency tree.
- `docs/PERF.md` — generated local latency measurements.

## License

MIT (this project). Every installed dependency is audited; see `docs/LICENSES.md`.
