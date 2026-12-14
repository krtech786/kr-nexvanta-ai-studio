# Deployment

Deployment is **not automated to any hosted environment in this repository**, because no
infrastructure, credentials or domain were provided. Nothing in this project claims a deployment
has occurred. What exists is a gate that refuses to report success without independent proof.

## What "verified deploy" means here

`scripts/deploy.mjs` will only proceed when all of the following are true:

1. `NEXVANTA_DEPLOY_CONFIRM=deploy-development` is set by the operator.
2. `NEXVANTA_DEPLOY_URL` points at the real service.
3. `NEXVANTA_DEPLOY_CMD` describes how the artifact is published/restarted.
4. The working tree is clean and the branch is `development`.
5. `scripts/verify.mjs` passes completely.
6. The local `dist/` hash is computed.
7. After the deploy command exits 0, the target's `GET /api/health` reports the **same**
   `build_hash` within 90 seconds.

If the hash does not match, the script exits non-zero and states that deployment is unverified.

```bash
NEXVANTA_DEPLOY_CONFIRM=deploy-development \
NEXVANTA_DEPLOY_URL=https://your-host.example \
NEXVANTA_DEPLOY_TOKEN=... \
NEXVANTA_DEPLOY_CMD='rsync -a --delete dist/ server/ package.json pnpm-lock.yaml host:/srv/nexvanta/ && ssh host "systemctl restart nexvanta"' \
pnpm deploy
```

The command above is an **example**, not a configured target. Adapt it to your host; the studio
does not manage your SSH keys or server.

## Zero-budget options

| Option | What works | Caveats |
| --- | --- | --- |
| On-device only | Everything; `pnpm start` on `127.0.0.1:7777` | Not reachable from other devices |
| Termux on Android | Node 22+, pnpm, git, full studio | Keep the process alive with `termux-wake-lock`; battery/OS may kill it |
| Private mesh (Tailscale/ZeroTier) | Remote access without public exposure | Bind to the mesh interface and set `NEXVANTA_AUTH_TOKEN` |
| Free PaaS | API + built UI | Ephemeral filesystem loses workspaces; SQLite and project files need a persistent volume. Verify the provider's terms and limits. |

The built UI is **not** a static-only app: it needs the API for workspaces, files, agent runs and
SSE. Do not deploy `dist/` alone and expect it to function.

## Hosting requirements

- Node.js 22+ (26 recommended for stable `node:sqlite`).
- A persistent, writable directory for `NEXVANTA_DATA_DIR` (database, workspaces, checkpoints,
  inputs, encrypted secrets, master key).
- `git` on `PATH`. Optional: `gh`, `ffprobe`, `adb`/JDK/Android SDK for those features.
- Outbound HTTPS only if you configure hosted providers or URL ingestion.
- A TLS reverse proxy if the service is reachable beyond loopback. Then set
  `NEXVANTA_AUTH_TOKEN` (or let the service generate one) and keep it secret.

## Operational notes

- Back up `NEXVANTA_DATA_DIR` as one unit; the SQLite database, checkpoints and master key must stay
  consistent. Losing the master key makes stored provider/GitHub credentials unrecoverable.
- Use `GET /api/health` (no auth required) for liveness and `/api/system` for capability inventory.
- Set `NEXVANTA_BUILD_ID` if you deploy without `.git`; otherwise the health build id falls back to
  the package version.
- Run `pnpm verify` after any change to server code, and `pnpm audit:licenses` after dependency
  changes.

## Current status

| Item | Status |
| --- | --- |
| Local production build | Built and exercised during verification |
| Hosted deployment | **Not attempted — no target/credentials** |
| Deploy gate with health + build-hash verification | Implemented and self-documented above |
| Signed Android APK | **Blocked — no JDK/Android SDK** (see `docs/ANDROID.md`) |
