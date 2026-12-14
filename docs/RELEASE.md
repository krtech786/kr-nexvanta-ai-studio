# Release notes and checklist

Version **0.1.0** · branch **`development`** · zero-budget, local-first.

## Release 0.1.0

First complete local-first studio release.

**Highlights**

- Multi-workspace React 19 workbench with agent, editor (CodeMirror 6), streaming terminal, live
  preview, journal, checkpoints/rollback, inputs, providers, MCP and system panels.
- Durable SQLite state, hash-chained journal, crash recovery and resume.
- Autonomous agent with phased planning (Research → Architecture → Development → QA), bounded
  parallelism, approval pauses and markdown completion reports.
- Provider routing with quota, circuit breaker, fallback, paid gate and model discovery; a
  deterministic offline provider keeps the full loop testable at zero cost.
- Local-first audio/video transcription through a configured on-device engine; remote use is
  approval-gated and never silently substituted.
- Sandboxed files, policy-checked commands, secret-scrubbed child environments, encrypted
  credentials with key rotation, approval-gated Git/GitHub/MCP actions.
- Installable PWA with offline app shell.

**Known limitations**

- Native APK is not built: no JDK/Android SDK in the build environment (`pnpm android:check`).
- Android Keystore integration is not implemented; the master key is an environment key or a
  `0600` file.
- Browser E2E tests are committed and typechecked but cannot run on the Android host.
- Terminal is a streaming piped shell, not a PTY.
- No hosted deployment was attempted (no infrastructure/credentials).
- Actual transcription needs a locally installed engine or an approved provider endpoint.

**Upgrade notes**

- Run `pnpm install`, then `pnpm verify`.
- Database migrations are automatic on start.
- If a master key already exists, back it up before `pnpm rotate:key`.

## Pre-release checklist

```bash
git fetch origin && git status --short          # clean tree, on development
pnpm install --frozen-lockfile
pnpm test                                      # backend suite
pnpm typecheck
pnpm build
pnpm verify                                    # tests + typecheck + build + live API smoke
pnpm audit:licenses                            # must be 0 blocked / 0 unknown
pnpm test:perf                                 # budgets in docs/PERF.md
pnpm android:check                             # honest PWA/native status
git log --oneline origin/development..HEAD      # review what will ship
```

Confirm before tagging:

- [ ] `main` still does not exist (`git ls-remote --heads origin main` is empty).
- [ ] No `.env`, `data/`, key files, APKs or generated reports are tracked.
- [ ] No secrets in the diff (tokens, keys, passwords).
- [ ] `docs/COMPLETION.md` reflects this exact commit's evidence.
- [ ] `docs/LICENSES.md` and `docs/PERF.md` are regenerated.
- [ ] Deploy is only attempted with `docs/DEPLOYMENT.md`'s gate and explicit approval.

## Artifacts

| Artifact | How to produce | Notes |
| --- | --- | --- |
| Web/PWA bundle | `pnpm build` | `dist/`; hash exposed by `/api/health` as `build_hash` |
| Backend source | repository | runs with Node 22+ |
| Debug/release APK | not produced here | requires JDK + Android SDK (`docs/ANDROID.md`) |
| Checksums | `sha256sum dist/**/* 2>/dev/null` after a build | record alongside any published bundle |

Deployment is a separate, approval-gated action (`pnpm deploy`) and is never part of a release
unless the health endpoint on the target independently reports the local build hash.
