import crypto from 'node:crypto';
import fs from 'node:fs';
import { config, paths, ensureDataDirs } from '../config.js';
import { getDb, now } from '../db.js';
import { HttpError } from '../security.js';

let cachedKey = null;

export function masterKey() {
  if (cachedKey) return cachedKey;
  if (process.env.NEXVANTA_MASTER_KEY) {
    const buf = Buffer.from(process.env.NEXVANTA_MASTER_KEY, 'base64');
    if (buf.length !== 32) throw new Error('NEXVANTA_MASTER_KEY must be 32 bytes base64');
    cachedKey = buf;
    return cachedKey;
  }
  ensureDataDirs();
  if (fs.existsSync(paths.masterKey)) {
    cachedKey = fs.readFileSync(paths.masterKey);
    fs.chmodSync(paths.masterKey, 0o600);
    return cachedKey;
  }
  cachedKey = crypto.randomBytes(32);
  fs.writeFileSync(paths.masterKey, cachedKey, { mode: 0o600 });
  return cachedKey;
}

export function setSecret(ref, plaintext) {
  if (!ref || typeof plaintext !== 'string' || plaintext.length === 0) throw new HttpError(400, 'Secret value required');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  getDb().prepare(
    `INSERT INTO secrets (ref, ciphertext, iv, tag, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(ref) DO UPDATE SET ciphertext=excluded.ciphertext, iv=excluded.iv, tag=excluded.tag, created_at=excluded.created_at`,
  ).run(ref, ciphertext.toString('base64'), iv.toString('base64'), tag.toString('base64'), now());
}

export function getSecret(ref) {
  const row = getDb().prepare('SELECT * FROM secrets WHERE ref = ?').get(ref);
  if (!row) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(row.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new HttpError(500, 'Stored secret could not be decrypted (master key changed?)');
  }
}

export function hasSecret(ref) {
  return !!getDb().prepare('SELECT 1 AS ok FROM secrets WHERE ref = ?').get(ref);
}

export function deleteSecret(ref) {
  getDb().prepare('DELETE FROM secrets WHERE ref = ?').run(ref);
}

export function secretRef(providerId) {
  return `provider:${providerId}`;
}

export { config };
