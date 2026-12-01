const {
  clearSessionCookie,
  getConfiguration,
  getCookieToken,
  sendJson,
  verifySessionToken,
} = require('../lib/chequeAuth');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const token = getCookieToken(req);
  if (!token) {
    sendJson(res, 200, { authenticated: false });
    return;
  }

  const config = getConfiguration();
  const session = verifySessionToken(token);
  if (!config || !session) {
    res.setHeader('Set-Cookie', clearSessionCookie());
    sendJson(res, config ? 200 : 503, { authenticated: false });
    return;
  }

  sendJson(res, 200, { authenticated: true, expiresAt: session.expiresAt });
};
