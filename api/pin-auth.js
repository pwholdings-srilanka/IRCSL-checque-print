const {
  checkPinRateLimit,
  clearPinFailures,
  createSessionToken,
  getConfiguration,
  readJsonBody,
  recordPinFailure,
  safePinMatch,
  sendJson,
  sessionCookie,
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
      eventType: 'pin_rate_limited',
      success: false,
      failureReason: 'rate_limited',
      clientMeta,
    });
    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
    sendJson(res, 429, { error: 'Too many failed attempts. Please try again later.' });
    return;
  }

  const config = getConfiguration();
  if (!config) {
    await recordLoginEvent(req, {
      eventType: 'pin_login_failed',
      success: false,
      failureReason: 'not_configured',
      clientMeta,
    });
    sendJson(res, 503, { error: 'Authentication is not configured.' });
    return;
  }

  try {
    if (!safePinMatch(body.pin, config.pin)) {
      recordPinFailure(req);
      await recordLoginEvent(req, {
        eventType: 'pin_login_failed',
        success: false,
        failureReason: 'invalid_pin',
        clientMeta,
      });
      sendJson(res, 401, { error: 'Authentication failed.' });
      return;
    }

    clearPinFailures(req);
    const session = createSessionToken();
    await recordLoginEvent(req, {
      eventType: 'pin_login_success',
      success: true,
      sessionJti: session.jti,
      clientMeta,
    });
    res.setHeader('Set-Cookie', sessionCookie(session.token));
    sendJson(res, 200, { authenticated: true, expiresAt: session.expiresAt });
  } catch (_) {
    sendJson(res, 503, { error: 'Authentication service is temporarily unavailable.' });
  }
};
