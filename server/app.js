import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, ROOT, isLoopbackHost, ensureAccessToken } from './config.js';
import { router, servePreview } from './routes/api.js';
import { HttpError, redact } from './security.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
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
    if (!origin) return next();
    const hostOrigin = `${req.protocol}://${req.headers.host}`;
    if (origin === hostOrigin || allowedOrigins.has(origin)) return next();
    return res.status(403).json({ error: 'Origin not allowed' });
  });

  // Bearer-token auth only when deliberately exposed beyond loopback.
  if (!isLoopbackHost(config.host)) {
    const token = config.authToken || ensureAccessToken();
    app.use((req, res, next) => {
      if (req.path === '/api/health') return next();
      const header = req.headers.authorization || '';
      const presented = header.startsWith('Bearer ') ? header.slice(7) : String(req.query.token || '');
      const a = Buffer.from(presented);
      const b = Buffer.from(token);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
      return res.status(401).json({ error: 'Authentication required' });
    });
  }

  // Small in-memory rate limit; SSE is long-lived and excluded.
  const buckets = new Map();
  app.use('/api', (req, res, next) => {
    if (req.path === '/events') return next();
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
    app.get(/^(?!\/api|\/preview).*/, (req, res) => {
      res.sendFile(path.join(dist, 'index.html'));
    });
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
    const status = Number(err.status) || (err instanceof HttpError ? err.status : 500) || 500;
    if (status >= 500) console.error('[api]', req.method, req.originalUrl, redact(err.stack || err.message));
    res.status(status).json({
      error: status >= 500 ? 'Internal server error' : err.message,
      details: err.details ? JSON.parse(redact(JSON.stringify(err.details))) : undefined,
      ...(process.env.NEXVANTA_DEBUG && status >= 500 ? { stack: redact(err.stack) } : {}),
    });
  });

  return app;
}
