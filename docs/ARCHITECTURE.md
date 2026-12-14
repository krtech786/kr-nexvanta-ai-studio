# Architecture

## Shape

```
Android device / desktop browser
┌───────────────────────────────────────────────────────────┐
│ PWA shell (React 19 + CodeMirror 6)                       │
│  workspaces · editor · terminal · preview · journal       │
│  agents · providers · checkpoints · inputs · MCP          │
└───────────────────────────┬───────────────────────────────┘
                            │ same-origin HTTP + SSE
┌───────────────────────────▼───────────────────────────────┐
│ Node service (Express 5)                                  │
│  routes → services → SQLite (node:sqlite) + workspace FS  │
│  provider router → OpenAI-compatible / Ollama / offline   │
│  agent loop → tools (fs, shell, git, http, checkpoints)   │
└───────────────────────────┬───────────────────────────────┘
                            │ child_process / git CLI
                 project workspaces on disk, MCP stdio servers
```

The server is the single source of truth. Model conversation is never durable state: every goal,
plan step, tool call, approval, checkpoint and command is written to SQLite and the workspace before
it is reported to the UI.

## Storage

`data/nexvanta.db` (override with `NEXVANTA_DATA_DIR`), WAL mode, foreign keys on.

| Table | Purpose |
| --- | --- |
| `workspaces` | Independent project roots, settings, status |
| `sessions` | A goal-driven run; `status` drives resume |
| `messages` | Conversation/event timeline for a session |
| `tasks` | Plan steps with dependencies, status, attempts, results |
| `journal` | Append-only, SHA-256 hash-chained record of commands/events |
| `checkpoints` | File snapshots + manifests for diff/rollback |
| `providers` | Provider config, priority, quota, health, paid flag |
| `approvals` | Pending/decided gates for destructive or external actions |
| `secrets` | AES-256-GCM encrypted credentials (never returned in API) |
| `settings` | Device-level preferences |

Journal rows carry `prev_hash` and `hash = sha256(prev_hash + canonical(payload))`. `GET
/api/workspaces/:id/journal/verify` recomputes the chain and reports the first broken sequence.
This is tamper-evident, not tamper-proof; SQLite file access already implies device compromise.

## Agent loop

1. `POST /api/workspaces/:id/sessions` with a goal and mode.
2. Planner asks the routed provider for a JSON plan that follows the software lifecycle
   (Research → Architecture → Development → QA where applicable); malformed plans fall back to a
   deterministic phased plan. A plan is 1..8 tasks with `id`, `title`, `prompt`, `deps`.
3. Each task carries a derived `phase` (`taskPhase`), which shapes its system prompt: research is
   read-only fact gathering, architecture settles structure before broad edits, development
   implements, QA must run real checks and may not claim an unexecuted pass.
4. Ready tasks (deps complete) run in parallel up to `NEXVANTA_MAX_PARALLEL` (default 3). Each task
   gets a provider chat with tool definitions, executes tool calls in a bounded loop, and journals
   every step.
5. Before the first write of a run, a checkpoint is created. Destructive tools and paid providers
   need approvals and pause the task with `status=awaiting_approval`.
6. On completion a markdown report with per-task phases and lifecycle coverage is written to the
   workspace and stored on the session.
7. Crash recovery: on boot, `running` tasks become `interrupted`; `POST .../resume` re-queues them
   from durable task rows. Nothing is reconstructed from chat memory.

The built-in `offline-demo` provider implements a deterministic tool-use protocol so the entire loop
is testable with no network and no budget.

## Terminal jobs

`server/services/terminal-jobs.js` runs commands as real `/bin/sh -lc` processes with piped
stdin/stdout/stderr. Each job has a bounded stored output (512 KiB), a workspace-relative cwd,
process-group cancellation, a timeout, and SSE streaming (`ready`/`chunk`/`exit`). stdin can be
written while it runs, so line-oriented prompts work. It is deliberately **not a PTY**: no native
pty module is available on this platform, and a PTY would undermine output caps and group kill.
Full-screen TUI programs are therefore unsupported (documented limitation).

## Inputs and transcription

Text, URL, file, image, audio and video are ingested with signature detection, size caps, SHA-256
metadata and SSRF checks for URLs. Transcription is local-first:

1. `NEXVANTA_TRANSCRIBE_CMD` (must contain `{input}`) runs a local engine such as whisper.cpp. Video
   is first demuxed to 16 kHz mono WAV with ffmpeg when available. No network, no approval.
2. Otherwise an OpenAI-compatible `/v1/audio/transcriptions` endpoint is used. Remote endpoints
   always require approval; paid ones also require workspace opt-in.
3. With neither, the API returns `501` with setup guidance. A transcript is stored only when text
   was actually produced.

OCR, keyframe understanding and speaker diarization are not implemented; they require engines that
are absent from this environment.

## Provider routing

Providers are tried by `priority`, skipping disabled, unhealthy-within-cooldown, over-quota, or
paid-without-approval entries. Failures increment a circuit breaker; the next eligible provider is
tried. Discovery probes `GET {base}/models` for OpenAI-compatible endpoints and `GET /api/tags` for
Ollama. Quotas are enforced locally per UTC day (`requests`, `tokens`).

## Security boundaries

- `safeJoin(root, rel)` resolves realpaths, rejects absolute paths, `..`, symlink escapes, `.git`
  internals and `.nexvanta` internals for reads/writes.
- `runCommand` uses `spawn(shell, ['-lc', cmd], {cwd})`, a 30s default timeout, 1 MiB output cap and
  a denylist (`rm -rf /`, `mkfs`, `dd of=/dev/`, fork bombs, shutdown, `git push` without approval).
- HTTP fetching blocks loopback/link-local/private ranges unless `allowLocal` is set for a provider.
- Credentials: AES-256-GCM with a random key file (`0600`), or `NEXVANTA_MASTER_KEY`. The intended
  Android shell would wrap this key with Android Keystore, but that bridge is **not implemented or
  device-verified**; see `docs/SECURITY.md` for the actual boundary.
- Server binds `127.0.0.1`. Non-loopback binding requires `NEXVANTA_AUTH_TOKEN`; mutations check
  `Origin` against the configured host.

## Frontend

Single-page React app, no router dependency: a workspace rail, a tabbed workbench (Agent, Editor,
Terminal, Preview, Journal, Checkpoints, Providers, Inputs, MCP, Report), and an SSE stream for live
events. Editor state and open file are in local component state; durability lives server-side.
The PWA manifest and hand-written service worker cache the app shell only, never API responses.

## Android delivery

Two layers:

1. **PWA (available now):** installable, offline shell, served by the local Node service.
2. **Capacitor shell (scaffolded, blocked):** `capacitor.config.json` plus `docs/ANDROID.md`.
   Capacitor packages and the `android/` project are intentionally not added. Building the APK
   requires a JDK 21 and Android SDK, which are absent in this environment; the exact build and
   Keystore bridge steps are documented rather than faked.
