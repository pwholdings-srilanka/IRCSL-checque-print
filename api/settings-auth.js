const {
  checkPinRateLimit,
  clearPinFailures,
  createSettingsGrantToken,
  getConfiguration,
  readJsonBody,
  recordPinFailure,
  requireSession,
  safePinMatch,
  sendJson,
} = require('../lib/chequeAuth');
const { recordLoginEvent } = require('../lib/loginHistory');

function extractClientMeta(body) {
  if (!body || typeof body !== 'object') return {};
  return {
    clientTimezone: body.clientTimezone,
    clientLocale: body.clientLocale,
    screenResolution: body.screenResolution,
    clientPlatform: body.clientPlatform,
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const session = await requireSession(req, res);
  if (!session) return;

  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (_) {
    body = {};
  }
  const clientMeta = extractClientMeta(body);

  const rate = checkPinRateLimit(req);
  if (!rate.allowed) {
    await recordLoginEvent(req, {
      eventType: 'settings_rate_limited',
      success: false,
      failureReason: 'rate_limited',
      sessionJti: session.jti,
      clientMeta,
    });
    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
    sendJson(res, 429, { error: 'Too many failed attempts. Please try again later.' });
    return;
  }

  const config = getConfiguration();
  if (!config) {
    sendJson(res, 503, { error: 'Settings authorization is temporarily unavailable.' });
    return;
  }

  try {
    if (!safePinMatch(body.pin, config.pin)) {
      recordPinFailure(req);
      await recordLoginEvent(req, {
        eventType: 'settings_unlock_failed',
        success: false,
        failureReason: 'invalid_pin',
        sessionJti: session.jti,
        clientMeta,
      });
      sendJson(res, 401, { error: 'Authentication failed.' });
      return;
    }

    clearPinFailures(req);
    const grant = createSettingsGrantToken(session);
    await recordLoginEvent(req, {
      eventType: 'settings_unlock_success',
      success: true,
      sessionJti: session.jti,
      clientMeta,
    });
    sendJson(res, 200, { authorized: true, settingsAuthorization: grant });
  } catch (_) {
    sendJson(res, 503, { error: 'Settings authorization is temporarily unavailable.' });
  }
};
