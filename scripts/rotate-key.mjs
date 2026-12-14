#!/usr/bin/env node
/**
 * Rotate the secrets master key. Re-encrypts every stored secret in one transaction.
 *
 * Usage:
 *   node --env-file-if-exists=.env scripts/rotate-key.mjs --confirm
 *   NEXVANTA_NEW_MASTER_KEY=<base64 32 bytes> node scripts/rotate-key.mjs --confirm
 *
 * Stop the studio first. When NEXVANTA_MASTER_KEY is set, the new key is printed once and the
 * environment must be updated before restarting, otherwise secrets cannot be decrypted.
 */
import crypto from 'node:crypto';
import { closeDb } from '../server/db.js';
import { masterKeySource, rotateMasterKey } from '../server/services/secrets.js';

if (!process.argv.includes('--confirm')) {
  console.error('BLOCKED: key rotation is destructive-ish. Re-run with --confirm after stopping the studio.');
  console.error('  node --env-file-if-exists=.env scripts/rotate-key.mjs --confirm');
  process.exit(2);
}

const source = masterKeySource();
const provided = process.env.NEXVANTA_NEW_MASTER_KEY;
const next = provided ? Buffer.from(provided, 'base64') : crypto.randomBytes(32);

const result = rotateMasterKey(next);
console.log(`Rotated ${result.rotated} stored secret(s).`);
console.log(`Previous key source: ${source}`);
console.log(`Key file backup: ${result.backupPath || '(none: key came from the environment)'}`);
if (result.envKey) {
  console.log('');
  console.log('WARNING: NEXVANTA_MASTER_KEY is set, so the new key is not persisted anywhere.');
  console.log('Update the environment BEFORE restarting or stored secrets become unreadable:');
  console.log(`NEXVANTA_MASTER_KEY=${next.toString('base64')}`);
} else if (!provided) {
  console.log('A new random key was written to the key file (mode 0600).');
}
closeDb();
