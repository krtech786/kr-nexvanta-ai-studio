# Security model

This document describes what the studio actually enforces, and — just as importantly — what it does
not. The service is designed for a single trusted operator on a local device. It is not a
multi-tenant sandbox.

## Trust boundaries

```
Trusted: the device owner, the local OS account, the workspace directories they choose
Semi-trusted: AI model output (untrusted text that can request tools)
Untrusted: fetched web pages, repository content, MCP servers, command output, model responses
```

Model output is **data**, never authority. Every tool call is validated by the server, and gated
actions require a separate, explicit approval record created through the API.

## Enforced controls

| Area | Control | Code |
| --- | --- | --- |
| Network exposure | Binds `127.0.0.1` by default. Binding elsewhere requires a bearer token (auto-generated, `0600`) and is loudly logged. | `server/config.js`, `server/app.js` |
| Browser attacks | Mutating requests with a foreign `Origin` are rejected. `capacitor://localhost` and local dev origins are allow-listed. | `server/app.js` |
| Headers | `nosniff`, `no-referrer`, restrictive `Permissions-Policy`, `same-origin` opener policy; Express fingerprint disabled. | `server/app.js` |
| File access | `safeJoin` rejects absolute paths, `..`, NUL bytes, symlink escapes, `.git` and `.nexvanta` internals; writes are limited to the workspace. | `server/security.js` |
| Command execution | `spawn('/bin/sh', ['-lc', cmd])` in the workspace, 30 s default timeout, process-group kill, 1 MiB output cap. | `server/security.js` |
| Destructive commands | Hard denylist for root/home recursive delete, `mkfs`, raw device writes, fork bombs, power control. | `server/security.js` |
| External actions | Approval required for `sudo`, `git push`, hard resets, forced cleans, publishing, remote-script piping, container/IaC tools, recursive deletes, deploy/release. | `server/security.js` |
| SSRF | URL ingestion and provider discovery block loopback, private, link-local, CGNAT and cloud-metadata addresses, including after redirects. Local providers are opt-in. | `server/security.js` |
| Credentials | API keys and GitHub tokens are AES-256-GCM encrypted; the API never returns them. Key is a random `0600` file or `NEXVANTA_MASTER_KEY` (base64 32 bytes). | `server/services/secrets.js` |
| Approvals | Paid providers, pushes, repo creation, MCP starts, transcription and gated commands create single-use approval rows that expire on decision. | `server/services/approvals.js` |
| Journal | Append-only SHA-256 hash chain; `GET .../journal/verify` recomputes it and reports the first broken entry. | `server/services/journal.js` |
| Prompt injection | Fetched pages and repository text are stored as inputs/tool output, never merged into system instructions. Tool results are bounded and labelled. | `server/services/inputs.js`, `agent.js` |
| Rate limiting | 900 API requests/minute per client address; SSE and long-running jobs excluded. | `server/app.js` |
| Output hygiene | Logs and API error details redact `sk-`, GitHub, AWS and bearer-style secrets. | `server/security.js` |

## Limits of the guarantees

- **The journal is tamper-evident, not tamper-proof.** Anyone with write access to
  `data/nexvanta.db` can rewrite the whole chain. It detects accidental or partial modification;
  it does not protect against a compromised OS account.
- **The shell is not a sandbox.** Commands run with the same OS permissions as the Node process.
  The denylist catches common catastrophic patterns, not every possible one. Approvals are a policy
  gate, not kernel isolation. Treat a workspace as code you are willing to run.
- **MCP servers are arbitrary local processes.** Starting one requires approval; after that, its
  tools execute with the same OS permissions. Only add servers you trust.
- **Approval prompts can be socially engineered** by model or page content. Read the command, not
  the agent's description of it.
- **Loopback has no authentication by default.** Any local app that can reach `127.0.0.1:7777` can
  call the API. This is intentional for a single-user device; use the bearer-token mode when
  exposing the service.
- **The Node-only key file is not hardware-backed.** On Android, the intended design is for the
  native shell to wrap the master key with Android Keystore. That bridge is **not implemented or
  verified** in this repository; see `docs/ANDROID.md`. Until then, the key file is protected by
  filesystem permissions and full-disk encryption only.
- **The preview server is sandboxed in the browser** (`sandbox="allow-scripts allow-forms …"`) but
  is not a security boundary against the workspace's own code. Preview is served read-only.
- **No dependency is trusted permanently.** `pnpm audit:licenses` is part of the release checklist;
  run it again after every lockfile change.
- **Paid usage is opt-in twice**: workspace setting plus a per-run approval. Quotas are enforced
  locally and do not override a provider's own account limits or terms.

## Reporting

This is a local development tool, not a hosted service. If you deploy it, put it behind a private
network (for example Tailscale) or a TLS reverse proxy with the bearer token enabled, and restrict
who can reach it.

## Release checklist

```bash
pnpm test            # 18 backend tests
pnpm audit:licenses  # permissive-only licence inventory
pnpm verify          # tests + build + boot + API smoke with throwaway data
pnpm test:perf       # measured local latency budgets
pnpm android:check   # honest PWA vs native status
```
