const {
  createSessionToken,
  getConfiguration,
  readJsonBody,
  safePinMatch,
  sendJson,
  sessionCookie,
} = require('../lib/chequeAuth');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const config = getConfiguration();
  if (!config) {
    sendJson(res, 503, { error: 'Authentication is not configured.' });
    return;
  }

  try {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (_) {
      body = {};
    }
    if (!safePinMatch(body.pin, config.pin)) {
      sendJson(res, 401, { error: 'Authentication failed.' });
      return;
    }

    const session = createSessionToken();
    res.setHeader('Set-Cookie', sessionCookie(session.token));
    sendJson(res, 200, { authenticated: true, expiresAt: session.expiresAt });
  } catch (_) {
    sendJson(res, 503, { error: 'Authentication service is temporarily unavailable.' });
  }
};
