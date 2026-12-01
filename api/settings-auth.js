const {
  createSettingsGrantToken,
  getConfiguration,
  readJsonBody,
  requireSession,
  safePinMatch,
  sendJson,
} = require('../lib/chequeAuth');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const session = await requireSession(req, res);
  if (!session) return;

  const config = getConfiguration();
  if (!config) {
    sendJson(res, 503, { error: 'Settings authorization is temporarily unavailable.' });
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

    const grant = createSettingsGrantToken(session);
    sendJson(res, 200, { authorized: true, settingsAuthorization: grant });
  } catch (_) {
    sendJson(res, 503, { error: 'Settings authorization is temporarily unavailable.' });
  }
};
