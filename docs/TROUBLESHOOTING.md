# Troubleshooting

Start with the real state:

```bash
node --version && pnpm --version && git --version
pnpm test
pnpm verify        # boots the real server on a throwaway data dir
curl -s http://127.0.0.1:7777/api/health
curl -s http://127.0.0.1:7777/api/system
```

`/api/system` lists which tools (git, gh, ffprobe, java, adb, gradle, Android SDK) are actually
present and which capabilities are therefore available.

## Install / runtime

| Symptom | Cause and fix |
| --- | --- |
| `ERR_PNPM_IGNORED_BUILDS` for esbuild | pnpm 10+ blocks build scripts. The repo's `pnpm-workspace.yaml` already allows esbuild; re-run `pnpm install`. |
| `node:sqlite` not found | Node < 22. Upgrade Node (26 recommended). |
| Port 7777 in use | `NEXVANTA_PORT=7778 pnpm start`, or stop the other process. |
| `.env not found` message | Harmless; `--env-file-if-exists` continues without it. Copy `.env.example` to `.env` if you want settings. |

## UI

| Symptom | Cause and fix |
| --- | --- |
| Blank page after `pnpm start` | `dist/` is stale or missing. Run `pnpm build`, then restart. In dev use `pnpm dev`. |
| UI loads but data doesn't | API not running or on another port. The Vite proxy targets `NEXVANTA_PORT` (default 7777). |
| "Origin not allowed" on a mutation | You are behind a proxy with a different origin. Add it to `NEXVANTA_DEV_ORIGINS`. |
| PWA won't install | Needs a secure context (`https` or `localhost`). A LAN IP over plain HTTP is not installable. |

## Agent

| Symptom | Cause and fix |
| --- | --- |
| Run stays `planning`/`running` | Provider slow or unreachable. Check Providers → Test. |
| `approval_required` | Decide the approval in the Agent tab, then resume. |
| Session `interrupted` after restart | Expected crash-recovery state. Press **Resume**. |
| Agent finishes but a file is missing | Read the completion report; a task may have failed. A `completed` task means the model returned a final answer after its tool steps, so inspect task results rather than assuming every requested file was written. |
| Paid provider errors | Enable paid usage in System → workspace policy, then approve the run. |

## Providers

| Symptom | Cause and fix |
| --- | --- |
| Provider test fails | Wrong base URL/model/key, or the server is not running. Local Ollama: `http://127.0.0.1:11434`. |
| Circuit breaker skips a provider | It failed recently; health/cooldown is shown on the card. Fix it and test again. |
| Quota exhausted | The local per-day quota is enforced; raise the limit or wait for the UTC day rollover. |

## Terminal

| Symptom | Cause and fix |
| --- | --- |
| Command blocked | Destructive pattern (root/home delete, mkfs, raw device write, fork bomb, power control). This is intentional. |
| Approval card appears | The command is gated (`sudo`, push, recursive delete, deploy…). Approve only if the exact command is intended. |
| Interactive TUI doesn't render | This is a piped shell, not a PTY. Line-oriented prompts work via stdin; full-screen TUIs do not. |
| Output truncated | 512 KiB stored per job; use a smaller output or redirect to a file in the workspace. |

## Inputs / transcription

| Symptom | Cause and fix |
| --- | --- |
| `501 No transcription engine available` | Set `NEXVANTA_TRANSCRIBE_CMD` (must contain `{input}`) with a local engine, or configure an OpenAI-compatible provider. |
| `428` on transcribe | A remote/paid provider needs approval (and workspace opt-in if marked paid). |
| Video transcription asks for ffmpeg | Extracting audio from video needs ffmpeg; install it or upload the audio track. |
| URL ingest rejected | Loopback/private/cloud-metadata addresses are blocked by design. |

## Git / GitHub

| Symptom | Cause and fix |
| --- | --- |
| Push refused for `main`/`master` | Policy: this studio never pushes to main. Use a development branch. |
| Push refused: uncommitted changes | Commit first; the remote must match a known state. |
| Push refused: pre-push test failed | The workspace's own `test`/`build` script failed. Fix it, or set `pre_push_checks: false` in workspace settings if you accept that. |
| GitHub token not configured | Providers → GitHub, or `GH_TOKEN` in the environment. |
| "pushed but not verified" | `git ls-remote` did not match local HEAD; do not report it as a successful push. Fetch and inspect. |

## Android

| Symptom | Cause and fix |
|---|---|
| `pnpm android:check` exits 2 | JDK/Android SDK/Gradle/ADB are absent. This is the honest blocked state; see `docs/ANDROID.md`. |
| Node killed in background | Android battery optimization. Use `termux-wake-lock` or the PWA while the screen is on. |

## Data recovery

- Before any manual repair: stop the studio and copy the whole `NEXVANTA_DATA_DIR`.
- Journal verification failing means the database changed outside the app; the chain cannot tell you what the original payload was.
- Lost `master.key`: stored provider keys/GitHub token cannot be decrypted (by design). Re-add them.
- Corrupt workspace files: restore from a checkpoint (Safety tab) or from Git.
