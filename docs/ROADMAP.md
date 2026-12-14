# Roadmap and milestones

Status is evidence-based. A milestone is only `done` when its tests ran in this environment (see
`docs/COMPLETION.md`).

## M0 — Governance and scaffold (done)

- Orphan `development` branch initialized and pushed first; `main` never created.
- Repo, license, ignore rules, architecture, threat model.

## M1 — Durable core (done)

- SQLite migrations, workspaces, sessions, messages, tasks.
- Hash-chained journal + verification endpoint.
- Crash recovery: interrupted tasks re-queued by resume.
- Tests: schema, journal tamper detection, workspace sandbox.

## M2 — Providers and agent loop (done)

- Provider CRUD, encrypted secrets, discovery, priority routing, circuit breaker, quotas, paid gate.
- Deterministic offline provider; OpenAI-compatible and Ollama adapters.
- Planner, parallel executor, tool orchestration, approval pauses, reports.
- Tests: fallback, quota, offline end-to-end run creating real files.

## M3 — Workbench (done)

- File tree, CodeMirror editor, terminal, live preview, SSE events.
- Checkpoints (create/diff/rollback), journal viewer, report viewer.
- Tests: checkpoint restore and diff; production build; typecheck.

## M4 — Inputs and integrations (done)

- Text/URL/file/image/audio/video ingestion with limits and SSRF guards.
- Git status/diff/commit/log; GitHub create/push behind approvals.
- MCP stdio client (initialize, tools/list, tools/call) with a fake-server test.
- Tests: SSRF rejection, MCP handshake, git commit.

## M5 — Hardening and delivery (done for local/PWA)

- Security headers, origin checks, rate limits, output caps, prompt-injection labelling.
- Licence audit (160 packages, 0 blocked), performance budgets, end-to-end verification gate.
- Deploy script with independent verification (health + build hash); refuses to claim success
  without a live probe. No credentials/infrastructure provided → deployment not attempted.
- Android: installable PWA + Capacitor config scaffold; APK build blocked by missing JDK/SDK
  (documented in `docs/ANDROID.md`).

## M6 — Next (not started)

- PTY-backed terminal (`node-pty`), full LSP, multi-window agents.
- On-device model runtime (llama.cpp/MLC) behind the same provider interface.
- Keystore bridge verified on a physical device.
- Signed release pipeline with reproducible builds.
