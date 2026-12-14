import crypto from 'node:crypto';
import fs from 'node:fs';
import { config, paths, ensureDataDirs } from '../config.js';
import { getDb, now } from '../db.js';
import { HttpError } from '../security.js';

let cached = null;

export function masterKey() {
  if (cached && cached.dir === config.dataDir) return cached.key;
  let key;
  if (process.env.NEXVANTA_MASTER_KEY) {
    const buf = Buffer.from(process.env.NEXVANTA_MASTER_KEY, 'base64');
    if (buf.length !== 32) throw new Error('NEXVANTA_MASTER_KEY must be 32 bytes base64');
    key = buf;
  } else {
    ensureDataDirs();
    if (fs.existsSync(paths.masterKey)) {
      key = fs.readFileSync(paths.masterKey);
      if (key.length !== 32) throw new Error('master.key is corrupt (expected 32 bytes)');
      fs.chmodSync(paths.masterKey, 0o600);
    } else {
      key = crypto.randomBytes(32);
      fs.writeFileSync(paths.masterKey, key, { mode: 0o600 });
    }
  }
  cached = { dir: config.dataDir, key };
  return key;
}

/** Where the master key comes from, without creating or exposing it. */
export function masterKeySource() {
  if (process.env.NEXVANTA_MASTER_KEY) return 'environment';
  if (fs.existsSync(paths.masterKey)) return 'key-file';
  return 'none';
}

/**
 * Re-encrypt every stored secret with a new master key. All secrets are decrypted and re-encrypted
 * in memory first; the key file is replaced atomically (keeping a 0600 backup) and the database
 * update is a single transaction. If any step fails, the previous key file is restored and the
 * transaction rolls back, so no secret is lost.
 *
 * When the key comes from NEXVANTA_MASTER_KEY, the environment cannot be updated from inside this
 * process: the caller must replace it before restarting or the next boot cannot decrypt secrets.
 */
export function rotateMasterKey(newKey) {
  const next = Buffer.isBuffer(newKey) ? newKey : Buffer.from(String(newKey || ''), 'base64');
  if (next.length !== 32) throw new HttpError(400, 'New master key must be 32 bytes (base64)');
  const oldKey = masterKey();
  if (next.equals(oldKey)) throw new HttpError(400, 'New key equals the current key');

  const db = getDb();
  const rows = db.prepare('SELECT * FROM secrets').all();
  const reencrypted = rows.map((row) => {
    let plaintext;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', oldKey, Buffer.from(row.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(row.tag, 'base64'));
      plaintext = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new HttpError(500, `Secret "${row.ref}" cannot be decrypted with the current key; rotation aborted and nothing changed`);
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', next, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { ref: row.ref, ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  });

  const envKey = Boolean(process.env.NEXVANTA_MASTER_KEY);
  let backupPath = null;
  if (!envKey) {
    ensureDataDirs();
    if (fs.existsSync(paths.masterKey)) {
      backupPath = `${paths.masterKey}.bak-${Date.now()}`;
      fs.copyFileSync(paths.masterKey, backupPath, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(backupPath, 0o600);
    }
    const temp = `${paths.masterKey}.new`;
    fs.writeFileSync(temp, next, { mode: 0o600 });
    fs.renameSync(temp, paths.masterKey);
  }

  try {
    const update = db.prepare('UPDATE secrets SET ciphertext=?, iv=?, tag=? WHERE ref=?');
    db.exec('BEGIN IMMEDIATE');
    for (const row of reencrypted) update.run(row.ciphertext, row.iv, row.tag, row.ref);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    if (backupPath) {
      fs.copyFileSync(backupPath, paths.masterKey);
      fs.chmodSync(paths.masterKey, 0o600);
    }
    throw err;
  }

  cached = { dir: config.dataDir, key: next };
  return { rotated: reencrypted.length, backupPath, envKey };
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
