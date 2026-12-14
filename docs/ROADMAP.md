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

## M6 — Final remediation (done where possible)

- Streaming terminal jobs with stdin, live SSE output, cancellation and timeouts (no PTY).
- Local-first transcription engine integration (`NEXVANTA_TRANSCRIBE_CMD`), approval-gated remote
  fallback, honest 501 when no engine exists.
- Agent lifecycle phases (Research → Architecture → Development → QA) in planning, prompts, task
  metadata and reports.
- Master key rotation with backup and atomic re-encryption; key-source reporting.
- Git push hardening: main/master refused, clean tree required, pre-push test/build, approval
  payload binding, ls-remote verification.
- MCP config/env hardening and approval binding; preview symlink and upload content-type fixes;
  structural journal redaction; secret-scrubbed child environments.
- Browser E2E suite written and typechecked, **not runnable on this Android host**.

## M7 — Next (blocked or not started)

- Native APK shell + foreground Node service (blocked: no JDK/Android SDK/Gradle/ADB).
- Android Keystore-wrapped master key (needs native bridge + device verification).
- PTY-backed terminal (`node-pty`), full LSP, multi-window agents.
- On-device model runtime (llama.cpp/MLC) behind the same provider interface.
- OCR, keyframe understanding, speaker diarization, and a bundled local STT model.
- Signed release pipeline with reproducible builds and a hosted deployment with real credentials.
