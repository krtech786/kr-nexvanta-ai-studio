import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand, redact } from '../security.js';

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Run a git command with hooks disabled and credentials supplied via a short-lived askpass
 * script (never in argv or URLs). The temporary directory is always removed.
 */
export async function runGit(cwd, args, { token = null, timeoutMs = 30_000, maxBytes, env = {} } = {}) {
  let tempDir = null;
  let gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  if (token) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexvanta-git-'));
    fs.chmodSync(tempDir, 0o700);
    const askpass = path.join(tempDir, 'askpass.sh');
    fs.writeFileSync(
      askpass,
      '#!/bin/sh\ncase "$1" in\n  Username*) printf \'%s\\n\' "x-access-token" ;;\n  *) printf \'%s\\n\' "$NEXVANTA_GIT_TOKEN" ;;\nesac\n',
      { mode: 0o700 },
    );
    gitEnv = { ...gitEnv, GIT_ASKPASS: askpass, NEXVANTA_GIT_TOKEN: token };
  } else {
    gitEnv = { ...gitEnv, GIT_ASKPASS: '/bin/false' };
  }
  try {
    const result = await runCommand(`git -c core.hooksPath=/dev/null ${args}`, {
      cwd, timeoutMs, env: gitEnv, ...(maxBytes ? { maxBytes } : {}),
    });
    return { ...result, stderr: redact(result.stderr), stdout: result.stdout };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}
