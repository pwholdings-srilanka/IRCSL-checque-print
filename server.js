// server.js
// Node.js HTTP server for IRSCL Cheque Printer
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { applySecurityHeaders } = require('./lib/security');
const { checkGeoAccess, sendGeoBlockedResponse } = require('./lib/geoGuard');
const { closePool, recordLoginEvent } = require('./lib/loginHistory');

// Auto-load .env file if present
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx !== -1) {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (key && !process.env[key]) process.env[key] = val;
      }
    }
  }
} catch (_) {}

const routes = {
  '/api/get-record': require('./api/get-record'),
  '/api/session': require('./api/session'),
  '/api/logout': require('./api/logout'),
  '/api/settings-auth': require('./api/settings-auth'),
  '/api/oauthStart': require('./api/oauthStart'),
  '/api/oauthCallback': require('./api/oauthCallback'),
  '/api/save-preset': require('./api/save-preset'),
  '/api/get-presets': require('./api/get-presets'),
  '/api/visit-log': require('./api/visit-log'),
};

const staticFiles = new Set([
  'index.html',
  'fonts/plus-jakarta-sans.woff2',
  'fonts/space-mono-400.woff2',
  'fonts/space-mono-700.woff2',
]);

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, 'http://localhost');
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request');
    return;
  }

  const pathname = parsedUrl.pathname;

  // Enforce Sri Lanka-only geographic access across all endpoints & pages
  const geo = await checkGeoAccess(req);
  if (!geo.allowed) {
    recordLoginEvent(req, {
      eventType: 'geo_blocked',
      success: false,
      failureReason: 'country_blocked:' + (geo.countryCode || 'UNKNOWN'),
      extraMeta: {
        path: pathname,
        method: req.method,
        countryCode: geo.countryCode,
        geoSource: geo.source,
      },
    }).catch(() => {});
    sendGeoBlockedResponse(req, res, geo, pathname.startsWith('/api/'));
    return;
  }

  // Route API requests
  if (routes[pathname]) {
    req.query = Object.fromEntries(parsedUrl.searchParams);
    try {
      await routes[pathname](req, res);
    } catch (err) {
      console.error(`[server] route ${pathname} error:`, err && err.message ? err.message : err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: 'Internal server error.' }));
    }
    return;
  }

  // Handle root callback if Zoho redirected to /?code=...
  if ((pathname === '/' || pathname === '/index.html') && parsedUrl.searchParams.has('code')) {
    req.query = Object.fromEntries(parsedUrl.searchParams);
    req.query.isRootCallback = '1';
    try {
      await routes['/api/oauthCallback'](req, res);
    } catch (err) {
      console.error('[server] oauthCallback error:', err && err.message ? err.message : err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: 'OAuth callback error.' }));
    }
    return;
  }

  // Route whitelisted static files
  const filename = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!staticFiles.has(filename)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  const filePath = path.join(__dirname, 'public', filename);
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('File not found');
    return;
  }

  if (filename === 'index.html' && req.method === 'GET') {
    const recordId =
      parsedUrl.searchParams.get('id') ||
      parsedUrl.searchParams.get('payment_id') ||
      parsedUrl.searchParams.get('paymentID') ||
      parsedUrl.searchParams.get('record_id') ||
      null;
    recordLoginEvent(req, {
      eventType: 'site_load',
      success: true,
      extraMeta: {
        path: pathname,
        method: req.method,
        countryCode: geo.countryCode,
        recordId,
      },
    }).catch(() => {});
  }

  const ext = path.extname(filename);
  const cacheControl = ext === '.woff2'
    ? 'public, max-age=31536000, immutable'
    : 'no-cache, no-store, must-revalidate';

  res.writeHead(200, {
    'Content-Type': mimeTypes[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
});

const PORT = process.env.PORT || 8888;
server.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(` IRSCL Cheque Printer Running at:`);
  console.log(` http://localhost:${PORT}`);
  console.log(`====================================================`);
});

function shutdown() {
  server.close(() => {
    closePool().finally(() => process.exit(0));
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = server;
