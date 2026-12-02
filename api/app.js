const fs = require('node:fs');
const path = require('node:path');
const { applySecurityHeaders } = require('../lib/security');
const { clearSessionCookie, getAuthenticatedSession } = require('../lib/chequeAuth');

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  const { session, hasToken } = getAuthenticatedSession(req);
  if (!session && hasToken) {
    res.setHeader('Set-Cookie', clearSessionCookie());
  }

  const targetPath = session
    ? path.join(__dirname, '..', 'views', 'app.html')
    : path.join(__dirname, '..', 'public', 'index.html');

  if (!fs.existsSync(targetPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('File not found');
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Vary': 'Cookie',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const html = await fs.promises.readFile(targetPath);
  res.end(html);
};
