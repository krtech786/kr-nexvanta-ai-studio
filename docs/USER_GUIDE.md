# User guide

KR Nexvanta AI Studio is a local-first workbench: the files you edit, the commands you run and the
agent's work all live in real project folders on this device.

## 1. Start the studio

```bash
pnpm install
pnpm dev        # UI on http://127.0.0.1:5173, API on :7777
```

Or a single production process:

```bash
pnpm build
pnpm start      # http://127.0.0.1:7777
```

On Android, open the URL in Chrome and use **Add to Home screen** for a standalone PWA (secure
context required). See `docs/ANDROID.md`.

## 2. Create a workspace

A workspace is one project folder. Use the **+** next to *Workspaces*. Choose *Blank* for an empty
project or *Starter demo app* for a small static site you can immediately edit, preview and run.
Workspaces created by the studio live under `data/projects/<slug>`; you can also register an
existing folder by API (`path` on `POST /api/workspaces`).

## 3. The workbench

| Tab | What it does |
| --- | --- |
| **Agent** | Give a goal. The planner creates phased tasks (Research → Architecture → Development → QA), runs them in parallel where possible, pauses for approvals, and writes a completion report. |
| **Editor** | File tree + CodeMirror editor. Create, edit, save (Ctrl/⌘+S), delete. |
| **Terminal** | Streaming shell jobs: live output, stdin to the running process, cancel, history (↑/↓), clear (Ctrl+L). |
| **Preview** | Sandboxed live view of the workspace entry file; auto-reloads on changes. |
| **Journal** | Every command, file change, tool call, approval and provider response, with a chain verify button. |
| **Safety** | Checkpoints (snapshot, diff, rollback), Git status/diff/commit/push, GitHub repository creation. |
| **Inputs** | Text, URL, file, image, audio and video ingestion; attach to a run; local transcription. |
| **Providers** | Add local or hosted AI providers, set priority/quotas, test and discover models; GitHub token. |
| **MCP** | Configure and start stdio MCP servers, inspect their tools and call them. |
| **System** | Runtime, capabilities, workspace policy, key storage, danger zone. |

Everything is responsive down to a phone viewport; the rail collapses into a horizontal workspace
switcher.

## 4. First agent run

1. Open **Agent** and type an outcome, e.g. *"Add a settings screen with a theme toggle and persist
   the choice."*
2. Press **Run agent** (or Ctrl/⌘+Enter).
3. Watch the plan and each task's status. Research tasks inspect; development tasks edit; QA tasks
   run checks.
4. If a task needs approval (paid provider, destructive command, push, MCP start), an approval card
   appears. Read the command/details before approving.
5. When it finishes, open **Report** for what was actually changed and verified, or read
   `.nexvanta/reports/<session>.md` in the workspace.

No API key is required out of the box: the deterministic `offline-demo` provider exercises the full
loop. For real reasoning, add a local model server (e.g., Ollama) or an OpenAI-compatible endpoint in
**Providers**.

## 5. Attach documents, voice or video

Open **Inputs**:

- **Text** – paste requirements or notes.
- **URL** – fetch public pages (private/loopback addresses are blocked).
- **Files** – up to 50 MB each: images with dimensions, text, PDF bytes, audio, video.
- **Audio/video transcription** – requires either `NEXVANTA_TRANSCRIBE_CMD` (a local engine such as
  whisper.cpp; nothing leaves the device) or an OpenAI-compatible provider endpoint. Remote
  transcription requires approval, and paid providers also require workspace opt-in. Without an
  engine you get an explicit `501`, never a fake transcript.
- **Attach** sends an input into an existing run's conversation.

Only ingest recordings you are authorized to process. The studio does not record calls or run
covert capture.

## 6. Safety and recovery

- Every agent run checkpoints the workspace first. Roll back from **Safety**.
- The journal is hash-chained. If verification fails, something modified the database outside the
  app; inspect `data/nexvanta.db` before trusting it.
- Crash or kill the process mid-run: on restart, running tasks become *interrupted*. Press
  **Resume** on the session; work continues from durable task rows, not chat memory.
- Secrets (provider keys, GitHub token) are encrypted with AES-256-GCM and never returned by the API.
  Rotate with `pnpm rotate:key` while the studio is stopped.

## 7. Git and GitHub

**Safety → Git** shows the branch and changes, commits locally, and pushes only after approval.
Push refuses `main`/`master`, requires a clean tree, and runs the workspace's `test`/`build` scripts
first when present. Repository creation on GitHub needs a token (Providers → GitHub) and approval.

## 8. Zero budget

Everything works with no paid service: local Node/SQLite, the offline demo provider, local
transcription if you install a local engine, and the PWA. Paid providers are opt-in twice (workspace
policy + per-run approval) and are your responsibility regarding provider terms and quotas.

## 9. Keyboard and accessibility

- Ctrl/⌘+Enter: run agent
- Ctrl/⌘+S: save in editor
- ↑/↓: terminal history; Ctrl+L: clear terminal
- All controls are real buttons/inputs with labels; the layout works at 390 px width.

## 10. Where data lives

`NEXVANTA_DATA_DIR` (default `./data`) contains `nexvanta.db`, project folders, checkpoints, ingested
inputs and the master key file. Back it up as one unit: losing `master.key` makes stored credentials
unrecoverable. `.env` is never committed.
