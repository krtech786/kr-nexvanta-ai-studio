import http from 'node:http';
import https from 'node:https';
import { HttpError, resolvePublicUrl } from '../security.js';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function requestOnce(url, { method, headers, body, timeoutMs, maxBytes, pinned }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const port = url.port ? Number(url.port) : (isHttps ? 443 : 80);
    const options = {
      protocol: url.protocol,
      hostname: url.hostname, // keep original hostname for TLS SNI / cert verification
      port,
      path: `${url.pathname || '/'}${url.search || ''}`,
      method,
      headers,
      timeout: timeoutMs,
      // Pin DNS to the pre-validated address to prevent DNS rebinding/TOCTOU.
      lookup: (_hostname, _opts, cb) => {
        // Return the pinned address; family: 4 or 6
        cb(null, pinned.address, pinned.family);
      },
    };
    if (isHttps) {
      options.servername = url.hostname; // explicit SNI
      options.rejectUnauthorized = true; // never disable TLS verification
    }

    const req = lib.request(options, (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new HttpError(413, `Response exceeds ${maxBytes} bytes`));
          res.destroy();
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      res.on('end', () => {
        resolve({
          status,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
          url: url.href,
        });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new HttpError(504, 'Upstream request timed out')));
    req.on('error', reject);
    if (body && method !== 'GET' && method !== 'HEAD') req.write(body);
    req.end();
  });
}

/**
 * SSRF-safe HTTP helper.
 * - Resolves and validates ALL destination IPs before connecting.
 * - Pins the validated IP for the actual connection (prevents DNS rebinding/TOCTOU).
 * - Preserves original hostname for TLS SNI and certificate verification.
 * - Validates every redirect hop before connecting.
 * - Rejects private/loopback/link-local/reserved/metadata destinations.
 */
export async function secureRequest(rawUrl, {
  method = 'GET', headers = {}, body, timeoutMs = 15_000, maxBytes = 512 * 1024,
  allowLocal = false, maxRedirects = 3,
} = {}) {
  const upper = String(method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'DELETE', 'PATCH', 'PUT'].includes(upper)) throw new HttpError(400, 'Unsupported HTTP method');

  let current = await resolvePublicUrl(rawUrl, { allowLocal });
  let currentMethod = upper;
  let currentBody = body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // Pick a validated address (prefer first; all were validated)
    const pinned = current.addresses[0];
    if (!pinned?.address) throw new HttpError(502, 'No validated address for host');

    const res = await requestOnce(current.url, {
      method: currentMethod,
      headers: {
        'user-agent': 'NexvantaStudio/0.1 (+local)',
        accept: 'application/json',
        ...headers,
      },
      body: currentBody,
      timeoutMs,
      maxBytes,
      pinned,
    });

    if (REDIRECTS.has(res.status)) {
      const location = res.headers.location || res.headers.Location;
      if (!location) throw new HttpError(502, 'Redirect without a Location header');
      if (hop >= maxRedirects) throw new HttpError(502, 'Too many redirects');
      const nextUrl = new URL(String(location), current.url).href;
      // Re-resolve and re-validate the redirect target before connecting.
      current = await resolvePublicUrl(nextUrl, { allowLocal });
      if (res.status === 303) { currentMethod = 'GET'; currentBody = undefined; }
      continue;
    }
    return res;
  }
  throw new HttpError(502, 'Too many redirects');
}

export function parseJsonBody(input) {
  const text = typeof input === 'string' ? input : (input?.text ?? null);
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}
