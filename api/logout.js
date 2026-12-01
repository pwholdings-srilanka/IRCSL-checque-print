const {
  clearSessionCookie,
  getCookieToken,
  sendJson,
  verifySessionToken,
} = require('../lib/chequeAuth');
const { recordLoginEvent } = require('../lib/loginHistory');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const token = getCookieToken(req);
  const session = token ? verifySessionToken(token) : null;

  await recordLoginEvent(req, {
    eventType: 'logout',
    success: true,
    sessionJti: session ? session.jti : null,
  });

  res.setHeader('Set-Cookie', clearSessionCookie());
  sendJson(res, 200, { loggedOut: true });
};
