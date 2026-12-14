# HTTP API

Base: `/api`. JSON in, JSON out, except file uploads (raw body), file downloads (stream), and the SSE
endpoints. The service binds `127.0.0.1` by default and requires no token there; when bound beyond
loopback every route except `/api/health` requires `Authorization: Bearer <token>`. Mutating requests
with a foreign `Origin` header are rejected with `403`.

Errors use `{ "error": "...", "details"?: ... }`. A gated action returns **`428`** with
`{ "error": "approval_required", "approval": { ... } }`; approve it via
`POST /api/approvals/:id/decide` and retry the original call with `approvalId`.

## System

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness, version, build id, `build_hash` of `dist/`, DB check. No auth. |
| GET | `/system` | Runtime, capabilities, detected tools, paths, security/key-source summary. |

## Workspaces

| Method | Path | Body / query |
| --- | --- | --- |
| GET | `/workspaces` | |
| POST | `/workspaces` | `{ name, description?, path?, template?: "blank"\|"demo", settings? }` |
| GET | `/workspaces/:id` | |
| PATCH | `/workspaces/:id` | `{ name?, description?, status?, settings? }` |
| DELETE | `/workspaces/:id` | `{ confirm: "<exact name>", purge?: boolean }` |
| GET | `/workspaces/:id/overview` | Aggregated dashboard payload |

`purge` is refused for custom-path workspaces, and a refusal never unregisters the workspace.

## Files

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/files?dir=.&depth=4` | Sandboxed tree; dependency dirs skipped |
| GET | `/workspaces/:id/file?path=` | Text only, max 1 MiB |
| PUT | `/workspaces/:id/file` | `{ path, content }` |
| DELETE | `/workspaces/:id/file?path=` | Files only |

Paths are workspace-relative. Traversal, absolute paths, symlink escapes, `.git` and `.nexvanta` are
rejected (`400`/`403`).

## Journal

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/journal?after=0&limit=100&type=` | Append-only entries |
| GET | `/workspaces/:id/journal/verify` | Recomputes the SHA-256 chain: `{ ok, checked, head }` or `{ ok:false, brokenAt, reason }` |

## Checkpoints

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/checkpoints` | |
| POST | `/workspaces/:id/checkpoints` | `{ label }` |
| GET | `/checkpoints/:checkpointId/diff?workspace_id=` | Added/removed/modified with patches |
| POST | `/checkpoints/:checkpointId/restore` | `{ workspace_id }` — takes a safety snapshot first |

## Agent sessions

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/sessions` | Includes task counts |
| POST | `/workspaces/:id/sessions` | `{ goal, title?, mode? }` — plans, then runs asynchronously |
| GET | `/sessions/:sessionId` | Session with tasks (phase-tagged), messages, approvals |
| POST | `/sessions/:sessionId/resume` | Re-queues interrupted/awaiting tasks from durable rows |
| POST | `/sessions/:sessionId/cancel` | |
| GET | `/sessions/:sessionId/report` | Markdown completion report |

## Approvals

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/approvals?status=pending` | |
| POST | `/approvals/:approvalId/decide` | `{ approve: boolean, note? }` |

Approvals are single-workspace, single-action, and payload-bound at the call site (for example a
`run_command` approval only authorizes the exact command, a `git_push` approval the exact branch).

## Providers

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/providers` | Never returns keys |
| POST | `/providers` | `{ name, kind: "openai"\|"ollama"\|"offline", base_url?, model?, api_key?, priority?, paid?, daily_requests?, daily_tokens?, supports_tools? }` |
| PATCH | `/providers/:id` | Same fields, partial |
| DELETE | `/providers/:id` | |
| POST | `/providers/:id/discover` | Lists models from the endpoint |
| POST | `/providers/:id/test` | One tiny completion |

Routing tries providers by priority, skipping disabled, cooling-down, over-quota, and paid ones
without workspace opt-in plus approval. The built-in `offline` provider is the zero-budget fallback.

## Terminal

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/workspaces/:id/terminal` | Synchronous `{ command, cwd?, approvalId? }` |
| POST | `/workspaces/:id/terminal/jobs` | Streaming job; same body |
| GET | `/workspaces/:id/terminal/jobs` | Recent jobs |
| GET | `/terminal/jobs/:jobId?output=true&after=0` | Job state and stored output |
| GET | `/terminal/jobs/:jobId/stream?after=0` | SSE: `ready`, `chunk`, `exit` |
| POST | `/terminal/jobs/:jobId/input` | `{ data }` → stdin (max 8 KiB) |
| POST | `/terminal/jobs/:jobId/cancel` | Kills the process group |
| DELETE | `/terminal/jobs/:jobId` | Remove a finished job |

Commands run in the workspace with a timeout, output caps, a destructive-command denylist and
approval for external/risky actions. This is a piped shell, **not a PTY**.

## Git & GitHub

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/git/status` | |
| GET | `/workspaces/:id/git/diff?staged=` | |
| POST | `/workspaces/:id/git/commit` | `{ message }` |
| GET | `/workspaces/:id/git/log?limit=` | |
| POST | `/workspaces/:id/git/init` | |
| GET | `/workspaces/:id/git/remotes` | |
| POST | `/workspaces/:id/git/push` | `{ approvalId?, remote?, branch? }` |
| POST | `/workspaces/:id/git/github` | `{ approvalId?, name?, private?, push? }` |
| GET | `/github/status` | Token configured/authenticated |
| POST | `/github/token` | `{ token }` — encrypted at rest, never returned |

Push refuses `main`/`master`, requires a clean tree, runs the workspace's `test` and `build`
scripts when present, and reports success only when `ls-remote` matches local `HEAD`.

## MCP

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/mcp` | Configured servers and running state |
| POST | `/workspaces/:id/mcp/servers` | `{ name, command, args, env? }` → `.nexvanta/mcp.json` (0600) |
| DELETE | `/workspaces/:id/mcp/servers/:name` | |
| POST | `/workspaces/:id/mcp/servers/:name/start` | `{ approvalId? }` |
| POST | `/workspaces/:id/mcp/servers/:name/stop` | |
| POST | `/workspaces/:id/mcp/servers/:name/call` | `{ tool, arguments }` |

MCP servers are local processes with a minimal environment. Starting one is approval-gated and the
approval is bound to the server name.

## Inputs

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/workspaces/:id/inputs` | |
| POST | `/workspaces/:id/inputs/text` | `{ text, name? }` |
| POST | `/workspaces/:id/inputs/url` | `{ url }` — SSRF-guarded |
| PUT | `/workspaces/:id/inputs/file?filename=&mime=` | Raw body, ≤ 50 MB |
| POST | `/inputs/:inputId/attach` | `{ sessionId }` |
| POST | `/inputs/:inputId/transcribe` | `{ workspaceId?, approvalId? }` |
| GET | `/inputs/:inputId/file` | Inline only for safe media types; otherwise attachment |
| DELETE | `/inputs/:inputId` | |

Transcription is local-first: if `NEXVANTA_TRANSCRIBE_CMD` is configured it runs entirely on-device.
Otherwise an OpenAI-compatible provider is used only if local, or with explicit approval (and
workspace opt-in when it is marked paid). Without any engine the endpoint returns `501` with exact
setup guidance. It never fakes a transcript.

## Events

`GET /api/events?workspaceId=<id>` is an SSE stream of `journal`, `task.status`, `approval.*`,
`file.changed`, `terminal.*`, `mcp.*`, `session.*` and `git.changed` events. EventSource reconnects
automatically; the UI also refetches the overview after each event.
