import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, ROOT, isLoopbackHost, ensureAccessToken } from './config.js';
import { router, servePreview } from './routes/api.js';
import { HttpError, redact, redactDeep } from './security.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    next();
  });

  // DNS-rebinding / cross-site protection for mutations.
  const allowedOrigins = new Set([
    ...config.devOrigins,
    'capacitor://localhost', 'http://localhost', 'https://localhost',
  ]);
  app.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (!origin) {
      // Allow missing Origin for loopback requests (local dev/tools/tests) and for
      // token-authenticated non-browser API clients. Browsers send Origin on
      // POST/PUT/PATCH/DELETE; CSRF risk is primarily cookie-based. This API uses
      // Bearer tokens (not cookies), so token-authenticated requests are not
      // CSRF-vulnerable in the same way.
      if (isLoopbackHost(config.host)) return next();
      const header = req.headers.authorization || '';
      const presented = header.startsWith('Bearer ') ? header.slice(7) : null;
      const expected = config.authToken || ensureAccessToken();
      if (presented) {
        try {
          const a = Buffer.from(presented);
          const b = Buffer.from(expected);
          if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
        } catch { /* fall through to reject */ }
      }
      return res.status(403).json({ error: 'Origin header required for mutation requests' });
    }
    const hostOrigin = `${req.protocol}://${req.headers.host}`;
    if (origin === hostOrigin || allowedOrigins.has(origin)) return next();
    return res.status(403).json({ error: 'Origin not allowed' });
  });

  // Bearer-token auth: required for non-loopback. Loopback allows requests without
  // a token (trusted local context) but still validates tokens when presented.
  // Query-string bearer tokens are never accepted (prevents token leakage in logs/history).
  const authToken = config.authToken || ensureAccessToken();
  app.use((req, res, next) => {
    if (req.path === '/api/health') return next();
    const header = req.headers.authorization || '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (presented) {
      const a = Buffer.from(presented);
      const b = Buffer.from(authToken);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
      return res.status(401).json({ error: 'Authentication required' });
    }
    // No bearer token presented.
    if (!isLoopbackHost(config.host)) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    // Loopback: allow without token (local trusted context). Token is still
    // available and used by the frontend for explicit authenticated calls.
    return next();
  });

  // Small in-memory rate limit; SSE is long-lived.
  const buckets = new Map();
  app.use('/api', (req, res, next) => {
    const now = Date.now();
    const key = req.ip || 'local';
    const bucket = buckets.get(key) || { count: 0, reset: now + 60_000 };
    if (now > bucket.reset) { bucket.count = 0; bucket.reset = now + 60_000; }
    bucket.count += 1;
    buckets.set(key, bucket);
    if (bucket.count > 900) return res.status(429).json({ error: 'Rate limit exceeded' });
    next();
  });

  app.use(express.json({ limit: '4mb' }));

  app.use('/preview/:id', (req, res, next) => {
    try { servePreview(req, res); } catch (err) { next(err); }
  });

  app.use('/api', router);
  app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found' }));

  const dist = path.join(ROOT, 'dist');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: (res, file) => {
      if (file.endsWith('sw.js') || file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    } }));
    // Helper: render index.html with the Nexvanta auth token injected into a meta tag
    function renderIndexWithAuthToken(req, res) {
      try {
        const raw = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
        const authToken = config.authToken || ensureAccessToken();
        // Inject a meta tag so the frontend can read the auth token for Bearer auth
        const injected = raw.replace(
          '</head>',
          `<meta name="nexvanta-auth-token" content="${authToken}"></head>`
        );
        res.type('html').send(injected);
      } catch {
        res.sendFile(path.join(dist, 'index.html'));
      }
    }
    app.get(/^(?!\/api|\/preview).*/, renderIndexWithAuthToken);
  } else {
    app.get('/', (req, res) => {
      res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Nexvanta API</title>
<body style="font:16px system-ui;background:#0b0e14;color:#e6edf7;padding:2rem">
<h1>KR Nexvanta AI Studio — API running</h1>
<p>The web UI is not built. Run <code>pnpm dev</code> (UI on :5173) or <code>pnpm build</code>.</p>
<p>Health: <a style="color:#56f2c6" href="/api/health">/api/health</a></p></body>`);
    });
  }

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const isPayloadTooLarge = err?.type === 'entity.too.large';
    const status = isPayloadTooLarge ? 413 : Number(err.status) || (err instanceof HttpError ? err.status : 500) || 500;
    const message = isPayloadTooLarge
      ? 'Request body too large. Shorten or split the prompt into smaller runs, or attach the long text as a document/input and refer to it in a shorter prompt.'
      : err.message;
    const isProviderDiagnostic = err instanceof HttpError && err.details?.provider_diagnostic === true;
    if (status >= 500) console.error('[api]', req.method, req.originalUrl, redact(err.stack || err.message));
    res.status(status).json({
      error: status >= 500 && !isProviderDiagnostic ? 'Internal server error' : message,
      details: err.details ? redactDeep(err.details) : undefined,
      ...(process.env.NEXVANTA_DEBUG && status >= 500 ? { stack: redact(err.stack) } : {}),
    });
  });

  return app;
}
