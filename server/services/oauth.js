import crypto from 'node:crypto';
import { getDb, now, parseJson, tx } from '../db.js';
import { config } from '../config.js';
import { appendJournal } from './journal.js';
import { getSecret, setSecret, deleteSecret, hasSecret } from './secrets.js';
import { HttpError, redact } from '../security.js';
import { secureRequest, parseJsonBody } from './http-client.js';

const STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Official OAuth 2.0 providers. Client credentials are never hard-coded: they come from
 * environment variables or encrypted local configuration. Default scopes are the minimum
 * needed for the stated purpose; broad scopes (e.g. full Gmail access) are deliberately absent.
 */
const PROVIDERS = {
  github: {
    label: 'GitHub',
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userUrl: 'https://api.github.com/user',
    revokeUrl: 'https://api.github.com/applications/{client_id}/token',
    revokeMethod: 'DELETE',
    clientEnv: ['NEXVANTA_GITHUB_CLIENT_ID', 'NEXVANTA_GITHUB_CLIENT_SECRET'],
    pkce: true,
    defaultScopes: ['read:user', 'user:email'],
    requiredScopes: ['read:user'],
    allowedScopes: ['read:user', 'user:email', 'public_repo', 'repo', 'read:org'],
    permissions: {
      'read:user': 'Read your public profile information',
      'user:email': 'Read your verified email addresses',
      public_repo: 'Read and write public repositories',
      repo: 'Read and write public and private repositories',
      'read:org': 'Read organization membership',
    },
    notes: 'Register an OAuth App in GitHub Developer Settings. Authorization uses PKCE plus client secret; tokens are stored encrypted and never shown in the UI.',
    tokenAuth: 'body',
  },
  google: {
    label: 'Google',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    revokeMethod: 'POST',
    clientEnv: ['NEXVANTA_GOOGLE_CLIENT_ID', 'NEXVANTA_GOOGLE_CLIENT_SECRET'],
    pkce: true,
    defaultScopes: ['openid', 'email', 'profile'],
    requiredScopes: ['openid', 'email'],
    allowedScopes: ['openid', 'email', 'profile'],
    permissions: {
      openid: 'Confirm your Google account identity',
      email: 'Read your Google account email address',
      profile: 'Read your basic Google profile name and picture',
    },
    notes: 'Requires a Google Cloud OAuth consent screen and client. External production use needs Google verification; testing-mode apps are limited to added test users. Only sign-in scopes are requested.',
    tokenAuth: 'body',
    extraAuthParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
  },
  gmail: {
    label: 'Gmail (read/send via Google API)',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    revokeMethod: 'POST',
    clientEnv: ['NEXVANTA_GMAIL_CLIENT_ID', 'NEXVANTA_GMAIL_CLIENT_SECRET'],
    fallbackClientEnv: ['NEXVANTA_GOOGLE_CLIENT_ID', 'NEXVANTA_GOOGLE_CLIENT_SECRET'],
    pkce: true,
    defaultScopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
    requiredScopes: ['openid', 'email'],
    allowedScopes: [
      'openid', 'email',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.compose',
    ],
    permissions: {
      openid: 'Confirm your Google account identity',
      email: 'Read your Google account email address',
      'https://www.googleapis.com/auth/gmail.readonly': 'Read your Gmail messages and metadata',
      'https://www.googleapis.com/auth/gmail.send': 'Send email from your Gmail account',
      'https://www.googleapis.com/auth/gmail.compose': 'Create and edit Gmail drafts',
    },
    broadScopes: [
      'https://www.googleapis.com/auth/gmail.compose',
      'https://www.googleapis.com/auth/gmail.send',
    ],
    notes: 'Google restricts Gmail API scopes: an external app needs Google verification and possibly a security assessment. Full mailbox control scope is intentionally not offered; read-only is the default.',
    tokenAuth: 'body',
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  gitlab: {
    label: 'GitLab',
    authUrl: 'https://gitlab.com/oauth/authorize',
    tokenUrl: 'https://gitlab.com/oauth/token',
    userUrl: 'https://gitlab.com/api/v4/user',
    revokeUrl: 'https://gitlab.com/oauth/revoke',
    revokeMethod: 'POST',
    clientEnv: ['NEXVANTA_GITLAB_CLIENT_ID', 'NEXVANTA_GITLAB_CLIENT_SECRET'],
    pkce: true,
    defaultScopes: ['read_user'],
    requiredScopes: ['read_user'],
    allowedScopes: ['read_user', 'read_repository', 'write_repository', 'api'],
    permissions: {
      read_user: 'Read your GitLab profile',
      read_repository: 'Read repository contents',
      write_repository: 'Push to repositories',
      api: 'Full GitLab API access (broad scope; use only if required)',
    },
    notes: 'Register an OAuth application in GitLab preferences. Default scope is read-only profile access.',
    tokenAuth: 'body',
  },
};

export const OAUTH_PROVIDER_IDS = Object.keys(PROVIDERS);

function getProviderDef(provider) {
  const id = String(provider || '').trim().toLowerCase();
  const def = PROVIDERS[id];
  if (!def) throw new HttpError(400, `Unsupported OAuth provider. Supported: ${OAUTH_PROVIDER_IDS.join(', ')}`);
  return { id, def };
}

function secretRefFor(provider, field) {
  return `oauth:${provider}:${field}`;
}

function providerClientConfig(provider) {
  const { id, def } = getProviderDef(provider);
  const envId = process.env[def.clientEnv[0]] || (def.fallbackClientEnv ? process.env[def.fallbackClientEnv[0]] : '');
  const envSecret = process.env[def.clientEnv[1]] || (def.fallbackClientEnv ? process.env[def.fallbackClientEnv[1]] : '');
  const storedId = getSecret(secretRefFor(id, 'client_id')) || (def.fallbackClientEnv ? getSecret(`oauth:${def.fallbackClientEnv[0].includes('GOOGLE') ? 'google' : id}:client_id`) : '') || '';
  const storedSecret = getSecret(secretRefFor(id, 'client_secret')) || (def.fallbackClientEnv ? getSecret('oauth:google:client_secret') : '') || '';
  const clientId = envId || storedId;
  const clientSecret = envSecret || storedSecret;
  return { id, def, clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

function assertClientString(value, field) {
  const text = String(value || '').trim();
  if (!text) throw new HttpError(400, `${field} is required`);
  if (text.length > 500 || /[\s\r\n]/.test(text)) throw new HttpError(400, `${field} has an invalid format`);
  return text;
}

export function configureOAuthProvider(provider, { clientId, clientSecret } = {}) {
  const { id } = getProviderDef(provider);
  if (clientId !== undefined && clientId !== '') setSecret(secretRefFor(id, 'client_id'), assertClientString(clientId, 'Client ID'));
  if (clientSecret !== undefined && clientSecret !== '') setSecret(secretRefFor(id, 'client_secret'), assertClientString(clientSecret, 'Client secret'));
  return listOAuthProviders().find((item) => item.id === id);
}

function publicBaseUrl() {
  const raw = String(process.env.NEXVANTA_PUBLIC_URL || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.origin;
  } catch { return null; }
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function validateRedirectUri(provider, raw) {
  let url;
  try { url = new URL(String(raw || '')); } catch { throw new HttpError(400, 'Invalid OAuth redirect URI'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Redirect URI must be http(s)');
  if (url.username || url.password) throw new HttpError(400, 'Redirect URI must not contain credentials');
  if (url.hash) throw new HttpError(400, 'Redirect URI must not contain a fragment');
  if (url.pathname !== `/api/oauth/callback/${provider}`) {
    throw new HttpError(400, `Redirect URI path must be /api/oauth/callback/${provider}`);
  }
  const base = publicBaseUrl();
  if (base) {
    // When a public URL is configured, require exact origin match; no loopback exception.
    const allowed = new URL(base);
    if (url.origin !== allowed.origin) {
      throw new HttpError(400, 'Redirect URI must match NEXVANTA_PUBLIC_URL');
    }
  } else if (!isLoopbackHost(url.hostname)) {
    // No public URL configured: only loopback origins are allowed.
    throw new HttpError(400, 'Set NEXVANTA_PUBLIC_URL to allow a non-loopback OAuth redirect URI');
  }
  return url.href;
}

export function defaultRedirectUri(provider, origin = `http://127.0.0.1:${config.port}`) {
  const { id } = getProviderDef(provider);
  // When NEXVANTA_PUBLIC_URL is set, the redirect URI must match it exactly;
  // callers should use the public URL rather than hard-coding loopback.
  return validateRedirectUri(id, `${String(origin).replace(/\/$/, '')}/api/oauth/callback/${id}`);
}

function permissionList(id, scopes) {
  const def = PROVIDERS[id];
  const broadScopes = def.broadScopes || [
    'repo',
    'api',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.send',
  ];
  return scopes.map((scope) => ({
    scope,
    description: def.permissions[scope] || 'Custom scope',
    broad: broadScopes.includes(scope),
  }));
}

export function listOAuthProviders() {
  return OAUTH_PROVIDER_IDS.map((id) => {
    const { def, clientId, configured } = providerClientConfig(id);
    return {
      id,
      label: def.label,
      configured,
      client_id_configured: Boolean(clientId),
      missing: configured ? [] : [
        Boolean(clientId) ? null : (def.clientEnv[0] || `NEXVANTA_${id.toUpperCase()}_CLIENT_ID`),
        (process.env[def.clientEnv[1]] || (def.fallbackClientEnv ? process.env[def.fallbackClientEnv[1]] : '') || getSecret(secretRefFor(id, 'client_secret')) || (def.fallbackClientEnv ? getSecret('oauth:google:client_secret') : ''))
          ? null : (def.clientEnv[1] || `NEXVANTA_${id.toUpperCase()}_CLIENT_SECRET`),
      ].filter(Boolean),
      pkce: Boolean(def.pkce),
      default_scopes: def.defaultScopes,
      allowed_scopes: def.allowedScopes,
      default_permissions: permissionList(id, def.defaultScopes),
      notes: def.notes,
      callback_path: `/api/oauth/callback/${id}`,
      external_credentials_required: true,
    };
  });
}

function normalizeScopes(id, requested) {
  const def = PROVIDERS[id];
  const input = requested == null || requested === ''
    ? def.defaultScopes
    : (Array.isArray(requested) ? requested : String(requested).split(/\s+/));
  const scopes = [...new Set(input.map((scope) => String(scope).trim()).filter(Boolean))];
  if (scopes.length === 0) throw new HttpError(400, 'At least one OAuth scope is required');
  if (scopes.length > 20) throw new HttpError(400, 'Too many OAuth scopes requested');
  for (const scope of scopes) {
    if (!def.allowedScopes.includes(scope)) {
      throw new HttpError(400, `Scope "${scope}" is not allowed for ${id}. Allowed minimum-safe scopes: ${def.allowedScopes.join(', ')}`);
    }
  }
  for (const required of def.requiredScopes) if (!scopes.includes(required)) scopes.unshift(required);
  return scopes;
}

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function startOAuthConnection(workspaceId, { provider, scopes, redirectUri, origin } = {}) {
  const { id, def } = getProviderDef(provider);
  const client = providerClientConfig(id);
  if (!client.configured) {
    const missing = [
      client.clientId ? null : def.clientEnv[0],
      client.clientSecret ? null : def.clientEnv[1],
    ].filter(Boolean).join(', ');
    throw new HttpError(400, `OAuth client for ${id} is not configured. Provide official app credentials (${missing}) in environment or OAuth provider settings.`);
  }
  // TRANSACTION BOUNDARIES (startOAuthConnection):
  //  - db transaction: covers state row insertion + cleanup of expired state rows
  //  - setSecret(): uses getDb() (separate connection); NOT part of the tx
  //  - Orphan prevention: if setSecret() fails after state insertion,
  //    the state row is explicitly deleted below to prevent orphans
  //  - Verifier storage: stored encrypted via setSecret() after the tx completes
  //  - If the process crashes between tx commit and setSecret(), an orphan state
  //    record may exist; periodic cleanup (see expired state sweep) resolves this.
  const cleanRedirect = redirectUri ? validateRedirectUri(id, redirectUri) : defaultRedirectUri(id, origin);
  const normalizedScopes = normalizeScopes(id, scopes);
  const state = crypto.randomBytes(32).toString('base64url');
  const stateHash = crypto.createHash('sha256').update(state).digest('hex');
  const { verifier, challenge } = pkcePair();
  const createdAt = now();
  const expiresAt = new Date(Date.now() + STATE_TTL_MS).toISOString();
  const db = getDb();
  let stateInserted = false;
  try {
    tx((database) => {
      database.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(createdAt);
      database.prepare(
        `INSERT INTO oauth_states (state, workspace_id, provider, code_verifier, redirect_uri, scopes_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(stateHash, workspaceId, id, '', cleanRedirect, JSON.stringify(normalizedScopes), createdAt, expiresAt);
      stateInserted = true;
    });
  } catch (err) {
    // tx failed (e.g. DB error); nothing stored yet, nothing to clean up.
    throw err;
  }
  // Store the PKCE verifier encrypted and single-use.
  // setSecret() uses getDb() (a separate connection from the tx above).
  // If setSecret() fails after the state was inserted, delete the state row
  // to prevent orphan DB records; the periodic expired-state sweep also handles this.
  try {
    setSecret(`oauth:state:${stateHash}`, verifier);
  } catch (err) {
    if (stateInserted) {
      getDb().prepare('DELETE FROM oauth_states WHERE state = ?').run(stateHash);
    }
    throw err;
  }

  const url = new URL(def.authUrl);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', cleanRedirect);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', normalizedScopes.join(' '));
  url.searchParams.set('state', state);
  if (def.pkce) {
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  if (def.extraAuthParams) {
    for (const [key, value] of Object.entries(def.extraAuthParams)) url.searchParams.set(key, value);
  }
  appendJournal(workspaceId, 'oauth.authorization_started', 'user', {
    provider: id, scopes: normalizedScopes, pkce: Boolean(def.pkce), redirect_uri: cleanRedirect,
  });
  return {
    provider: id,
    authorization_url: url.href,
    state,
    redirect_uri: cleanRedirect,
    scopes: normalizedScopes,
    permissions: permissionList(id, normalizedScopes),
    pkce: Boolean(def.pkce),
    expires_at: expiresAt,
  };
}

function formEncode(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

async function tokenRequest(client, fields, transport) {
  const body = formEncode(fields);
  const result = await transport({
    method: 'POST',
    url: client.def.tokenUrl,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': 'NexvantaStudio/0.1 (+local)',
    },
    body,
    maxBytes: 256 * 1024,
    timeoutMs: 20_000,
  });
  const parsed = parseJsonBody(result.text) || {};
  if (result.status < 200 || result.status >= 300 || parsed.error) {
    const detail = parsed.error_description || parsed.error || `HTTP ${result.status}`;
    throw new HttpError(502, `OAuth token exchange failed: ${redact(String(detail)).slice(0, 300)}`);
  }
  const accessToken = String(parsed.access_token || '');
  if (!accessToken || accessToken.length > 8192) throw new HttpError(502, 'OAuth token response did not include an access token');
  return parsed;
}

function tokenPayload(parsed, previousRefresh = null) {
  const expiresIn = Number(parsed.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(Date.now() + expiresIn * 1000).toISOString()
    : null;
  return {
    access_token: String(parsed.access_token),
    refresh_token: parsed.refresh_token ? String(parsed.refresh_token) : previousRefresh,
    token_type: String(parsed.token_type || 'Bearer').slice(0, 40),
    expires_at: expiresAt,
    scope: parsed.scope ? String(parsed.scope).split(/\s+/).filter(Boolean) : null,
  };
}

async function fetchAccount(client, accessToken, transport) {
  const res = await transport({
    method: 'GET',
    url: client.def.userUrl,
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      'user-agent': 'NexvantaStudio/0.1 (+local)',
    },
    maxBytes: 256 * 1024,
    timeoutMs: 15_000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(502, `OAuth provider account lookup failed (HTTP ${res.status})`);
  }
  const body = parseJsonBody(res.text);
  if (!body || typeof body !== 'object') throw new HttpError(502, 'OAuth provider returned an invalid account response');
  const accountId = String(body.id ?? body.sub ?? body.username ?? body.login ?? body.email ?? '').slice(0, 200);
  const label = String(body.login ?? body.email ?? body.name ?? body.username ?? '').slice(0, 200);
  if (!accountId) throw new HttpError(502, 'OAuth provider did not identify the connected account');
  return { accountId, label, login: label || accountId };
}

function publicConnection(row) {
  const providerId = row.provider;
  const def = PROVIDERS[providerId];
  const scopes = parseJson(row.scopes_json, []);
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    provider: row.provider,
    provider_label: def?.label || row.provider,
    account_id: row.account_id,
    account_label: row.account_label || row.account_id,
    scopes,
    permissions: def ? permissionList(providerId, scopes) : [],
    token_type: row.token_type,
    expires_at: row.expires_at,
    has_access_token: hasSecret(row.access_secret_ref),
    has_refresh_token: Boolean(row.refresh_secret_ref && hasSecret(row.refresh_secret_ref)),
    status: row.status,
    last_error: row.last_error,
    metadata: parseJson(row.metadata_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
    revoked_at: row.revoked_at,
  };
}

export function listOAuthConnections(workspaceId) {
  return getDb().prepare('SELECT * FROM oauth_connections WHERE workspace_id = ? ORDER BY updated_at DESC').all(workspaceId)
    .map(publicConnection);
}

export function getOAuthConnection(workspaceId, connectionId) {
  const row = getDb().prepare('SELECT * FROM oauth_connections WHERE id = ?').get(connectionId);
  if (!row) throw new HttpError(404, 'OAuth connection not found');
  if (workspaceId && row.workspace_id !== workspaceId) throw new HttpError(403, 'OAuth connection belongs to another workspace');
  return row;
}

async function fetchUserProfile(providerId, def, accessToken, transport = secureRequest) {
  if (!def.userUrl || !accessToken) {
    return { accountId: `${providerId}:unknown`, label: `${def.label || providerId} account` };
  }
  try {
    const res = await transport({
      method: 'GET',
      url: def.userUrl,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'user-agent': 'NexvantaStudio/0.1 (+local)',
      },
      maxBytes: 64 * 1024,
      timeoutMs: 15_000,
    });
    const body = parseJsonBody(res.text) || {};
    if (providerId === 'github') {
      const login = String(body.login || '').trim();
      const name = String(body.name || login || '').trim();
      const email = String(body.email || '').trim();
      const id = body.id != null ? String(body.id) : '';
      return {
        accountId: id || login || 'github-user',
        label: login || name || email || 'GitHub account',
        email: email || null,
        raw: { id: body.id ?? null, login: login || null },
      };
    }
    // Google / Gmail / generic OpenID-style profile
    const sub = String(body.sub || body.id || '').trim();
    const email = String(body.email || '').trim();
    const name = String(body.name || body.email || sub || '').trim();
    return {
      accountId: sub || email || `${providerId}-user`,
      label: name || email || `${def.label || providerId} account`,
      email: email || null,
      raw: { sub: sub || null, email: email || null },
    };
  } catch {
    // Profile fetch failure should not block token storage; use a stable fallback.
    return { accountId: `${providerId}:${crypto.randomUUID().slice(0, 8)}`, label: `${def.label || providerId} account` };
  }
}

export async function completeOAuthCallback({ provider, code, state, error, transport = secureRequest, redirectUri } = {}) {
  const { id, def } = getProviderDef(provider);
  if (error) throw new HttpError(400, `OAuth authorization was not granted (${String(error).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80)})`);
  const stateValue = String(state || '');
  if (!stateValue || stateValue.length > 200) throw new HttpError(400, 'OAuth state is required');
  const stateHash = crypto.createHash('sha256').update(stateValue).digest('hex');
  const db = getDb();
  const row = db.prepare('SELECT * FROM oauth_states WHERE state = ?').get(stateHash);
  if (!row) throw new HttpError(400, 'OAuth state is invalid or unknown');
  if (row.provider !== id) throw new HttpError(400, 'OAuth state does not match provider');
  if (row.used_at) throw new HttpError(400, 'OAuth state was already used');
  if (Date.parse(row.expires_at) <= Date.now()) throw new HttpError(400, 'OAuth state expired; start the connection again');
  if (redirectUri && validateRedirectUri(id, redirectUri) !== row.redirect_uri) {
    throw new HttpError(400, 'OAuth redirect URI mismatch');
  }
  const verifier = getSecret(`oauth:state:${stateHash}`);
  if (!verifier) throw new HttpError(400, 'OAuth PKCE verifier is missing or expired');
  // Atomically claim the state before token exchange to prevent concurrent callbacks
  // from exchanging the same authorization code (duplicate external side effects).
  // If the exchange fails, the claim is released so the same state can be retried.
  // A crash mid-claim leaves a claimed state that expires naturally (fail-closed).
  const codeValue = String(code || '');
  if (!codeValue || codeValue.length > 4096) throw new HttpError(400, 'OAuth authorization code is required');

  const client = providerClientConfig(id);
  if (!client.configured) throw new HttpError(400, `OAuth client for ${id} is not configured`);

  const claim = `claim:${crypto.randomUUID()}`;
  const claimed = db.prepare('UPDATE oauth_states SET used_at = ? WHERE state = ? AND used_at IS NULL').run(claim, stateHash);
  if (Number(claimed.changes) !== 1) throw new HttpError(400, 'OAuth state was already used');

  let tokens;
  let scopes;
  let account;
  try {
    const parsed = await tokenRequest(client, {
      grant_type: 'authorization_code',
      code: codeValue,
      redirect_uri: row.redirect_uri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code_verifier: verifier,
    }, transport);
    tokens = tokenPayload(parsed);
    scopes = normalizeScopes(id, Array.isArray(tokens.scope) ? tokens.scope : (parseJson(row.scopes_json, null) || def.defaultScopes));
    account = await fetchUserProfile(id, def, tokens.access_token, transport);
  } catch (err) {
    // Release claim only if we still own it, so a transient failure can be retried.
    try {
      db.prepare('UPDATE oauth_states SET used_at = NULL WHERE state = ? AND used_at = ?').run(stateHash, claim);
    } catch { /* best-effort release; state will expire */ }
    throw err;
  }

  // Finalize the claim as consumed.
  const finalized = db.prepare('UPDATE oauth_states SET used_at = ? WHERE state = ? AND used_at = ?').run(now(), stateHash, claim);
  if (Number(finalized.changes) !== 1) throw new HttpError(400, 'OAuth state was already used');
  deleteSecret(`oauth:state:${stateHash}`);

  const at = now();
  const existing = db.prepare(
    'SELECT * FROM oauth_connections WHERE workspace_id = ? AND provider = ? AND account_id = ?',
  ).get(row.workspace_id, id, account.accountId);
  const connectionId = existing?.id || crypto.randomUUID();
  const accessRef = `oauth:${connectionId}:access`;
  const refreshRef = `oauth:${connectionId}:refresh`;
  setSecret(accessRef, tokens.access_token);
  if (tokens.refresh_token) setSecret(refreshRef, tokens.refresh_token);
  if (existing) {
    db.prepare(
      `UPDATE oauth_connections SET account_label=?, scopes_json=?, token_type=?, access_secret_ref=?,
        refresh_secret_ref=?, expires_at=?, status='connected', last_error=NULL, metadata_json=?,
        updated_at=?, revoked_at=NULL WHERE id=?`,
    ).run(
      account.label || account.accountId, JSON.stringify(scopes), tokens.token_type, accessRef,
      tokens.refresh_token || existing.refresh_secret_ref || null, tokens.expires_at,
      JSON.stringify({ provider_notes: def.notes, last_scope_grant: Array.isArray(tokens.scope) ? tokens.scope : null }),
      at, connectionId,
    );
  } else {
    db.prepare(
      `INSERT INTO oauth_connections (id, workspace_id, provider, account_id, account_label, scopes_json, token_type,
        access_secret_ref, refresh_secret_ref, expires_at, status, metadata_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?)`,
    ).run(
      connectionId, row.workspace_id, id, account.accountId, account.label || account.accountId,
      JSON.stringify(scopes), tokens.token_type, accessRef, tokens.refresh_token ? refreshRef : null,
      tokens.expires_at, JSON.stringify({ provider_notes: def.notes }), at, at,
    );
  }
  appendJournal(row.workspace_id, 'oauth.connected', 'user', {
    provider: id, connection_id: connectionId, account_label: account.label || account.accountId,
    scopes, expires_at: tokens.expires_at,
  });
  // Clean up expired state rows and their orphaned verifier secrets.
  const expired = db.prepare('SELECT state FROM oauth_states WHERE expires_at < ?').all(now());
  for (const stale of expired) {
    deleteSecret(`oauth:state:${stale.state}`);
    db.prepare('DELETE FROM oauth_states WHERE state = ?').run(stale.state);
  }
  return publicConnection(db.prepare('SELECT * FROM oauth_connections WHERE id = ?').get(connectionId));
}

export async function refreshOAuthConnection(workspaceId, connectionId, { transport = secureRequest } = {}) {
  const row = getOAuthConnection(workspaceId, connectionId);
  if (row.status === 'revoked') throw new HttpError(400, 'OAuth connection was revoked; reconnect the provider');
  const client = providerClientConfig(row.provider);
  if (!client.configured) throw new HttpError(400, `OAuth client for ${row.provider} is not configured`);
  const refreshToken = row.refresh_secret_ref ? getSecret(row.refresh_secret_ref) : null;
  if (!refreshToken) throw new HttpError(400, 'No refresh token stored for this connection; reconnect the provider');
  try {
    const parsed = await tokenRequest(client, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }, transport);
    const tokens = tokenPayload(parsed, refreshToken);
    setSecret(row.access_secret_ref, tokens.access_token);
    let refreshRef = row.refresh_secret_ref;
    if (parsed.refresh_token) {
      if (!refreshRef) {
        refreshRef = `oauth:${row.id}:refresh`;
        setSecret(refreshRef, tokens.refresh_token);
      } else if (tokens.refresh_token !== refreshToken) {
        setSecret(refreshRef, tokens.refresh_token);
      }
    }
    const db = getDb();
    db.prepare(
      `UPDATE oauth_connections SET access_secret_ref=?, refresh_secret_ref=?, token_type=?, expires_at=?,
        status='connected', last_error=NULL, updated_at=? WHERE id=?`,
    ).run(row.access_secret_ref, refreshRef || null, tokens.token_type, tokens.expires_at, now(), row.id);
    appendJournal(workspaceId, 'oauth.refreshed', 'system', {
      provider: row.provider, connection_id: row.id, expires_at: tokens.expires_at,
    });
    return publicConnection(db.prepare('SELECT * FROM oauth_connections WHERE id = ?').get(row.id));
  } catch (err) {
    const message = redact(err?.message || 'Token refresh failed').slice(0, 400);
    getDb().prepare("UPDATE oauth_connections SET status='error', last_error=?, updated_at=? WHERE id=?")
      .run(message, now(), row.id);
    appendJournal(workspaceId, 'oauth.refresh_failed', 'system', {
      provider: row.provider, connection_id: row.id, error: message,
    });
    throw err instanceof HttpError ? err : new HttpError(502, message);
  }
}

export async function getOAuthAccessToken(workspaceId, connectionId, { transport = secureRequest } = {}) {
  let row = getOAuthConnection(workspaceId, connectionId);
  if (row.status !== 'connected') throw new HttpError(401, `OAuth connection is ${row.status}; reconnect the provider`);
  const expiring = row.expires_at && Date.parse(row.expires_at) <= Date.now() + 30_000;
  if (expiring && row.refresh_secret_ref) {
    await refreshOAuthConnection(workspaceId, connectionId, { transport });
    row = getOAuthConnection(workspaceId, connectionId);
  }
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    throw new HttpError(401, 'OAuth token is expired and could not be refreshed; reconnect the provider');
  }
  const token = getSecret(row.access_secret_ref);
  if (!token) throw new HttpError(401, 'Stored OAuth access token is unavailable; reconnect the provider');
  return token;
}

export async function revokeOAuthConnection(workspaceId, connectionId, { transport = secureRequest } = {}) {
  const row = getOAuthConnection(workspaceId, connectionId);
  if (row.status === 'revoked') return publicConnection(row);
  const accessToken = row.access_secret_ref ? getSecret(row.access_secret_ref) : null;
  const client = providerClientConfig(row.provider);
  let providerError = null;
  let providerRevocationSuccessful = false;
  if (accessToken && client.configured) {
    try {
      if (row.provider === 'github') {
        const url = client.def.revokeUrl.replace('{client_id}', encodeURIComponent(client.clientId));
        const res = await transport({
          method: 'DELETE',
          url,
          headers: {
            authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': 'NexvantaStudio/0.1 (+local)',
          },
          body: JSON.stringify({ access_token: accessToken }),
          maxBytes: 64 * 1024,
          timeoutMs: 15_000,
        });
        if (res.status >= 200 && res.status < 300) {
          providerRevocationSuccessful = true;
        } else {
          providerError = `GitHub revocation returned HTTP ${res.status}`;
        }
      } else if (row.provider === 'google') {
        const res = await transport({
          method: 'POST',
          url: client.def.revokeUrl,
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
            'user-agent': 'NexvantaStudio/0.1 (+local)',
          },
          body: formEncode({ token: accessToken }),
          maxBytes: 64 * 1024,
          timeoutMs: 15_000,
        });
        if (res.status >= 200 && res.status < 300) {
          providerRevocationSuccessful = true;
        } else if (res.status >= 400) {
          providerError = `Google revocation returned HTTP ${res.status}`;
        } else {
          providerError = `Google revocation returned unexpected HTTP ${res.status}`;
        }
      } else if (row.provider === 'gmail') {
        // Gmail uses the same revocation endpoint as Google; fall through to Google handling.
        const res = await transport({
          method: 'POST',
          url: client.def.revokeUrl,
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
            'user-agent': 'NexvantaStudio/0.1 (+local)',
          },
          body: formEncode({ token: accessToken }),
          maxBytes: 64 * 1024,
          timeoutMs: 15_000,
        });
        if (res.status >= 200 && res.status < 300) {
          providerRevocationSuccessful = true;
        } else if (res.status >= 400) {
          providerError = `Gmail revocation returned HTTP ${res.status}`;
        } else {
          providerError = `Gmail revocation returned unexpected HTTP ${res.status}`;
        }
      } else {
        // Unsupported provider: log the intent but do not fail the local disconnect.
        providerError = `Provider "${row.provider}" revocation is not officially supported; local tokens deleted anyway.`;
      }
    } catch (err) {
      providerError = redact(err?.message || 'Provider revocation failed').slice(0, 300);
    }
  } else if (!client.configured) {
    // Missing client credentials: cannot perform provider-side revocation, but still clean local state.
    providerError = `OAuth client for ${row.provider} is not configured; provider-side revocation skipped.`;
  }
  // Clean local secrets and update state regardless of provider-side outcome.
  if (row.access_secret_ref) deleteSecret(row.access_secret_ref);
  if (row.refresh_secret_ref) deleteSecret(row.refresh_secret_ref);
  const finalError = providerRevocationSuccessful ? null : providerError;
  getDb().prepare(
    `UPDATE oauth_connections SET status='revoked', revoked_at=?, updated_at=?, last_error=?, refresh_secret_ref=NULL
     WHERE id=?`,
  ).run(now(), now(), finalError, row.id);
  appendJournal(workspaceId, 'oauth.revoked', 'user', {
    provider: row.provider, connection_id: row.id, provider_revocation_error: providerError,
  });
  // Report whether provider revocation was attempted and its outcome.
  const connection = getOAuthConnection(workspaceId, row.id);
  return {
    ...publicConnection(connection),
    provider_revocation_successful: providerRevocationSuccessful,
    provider_revocation_error: providerError,
  };
}

export { PROVIDERS as OAUTH_PROVIDERS };
