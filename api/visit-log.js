// api/visit-log.js
// Records client-side page visits and cheque print events into login_history
const { readJsonBody, sendJson } = require('../lib/chequeAuth');
const { checkGeoAccess, extractClientIp, sendGeoBlockedResponse } = require('../lib/geoGuard');
const { enrichLatestSiteLoad, recordLoginEvent } = require('../lib/loginHistory');

const VISIT_RATE_WINDOW_MS = 5 * 60 * 1000;
const VISIT_RATE_MAX = 30;
const visitRateMap = new Map();
const ALLOWED_EVENT_TYPES = new Set(['page_visit', 'cheque_print']);

function checkVisitRateLimit(req, now = Date.now()) {
  const key = extractClientIp(req);
  const entry = visitRateMap.get(key);
  if (!entry || now - entry.windowStart >= VISIT_RATE_WINDOW_MS) {
    visitRateMap.set(key, { count: 1, windowStart: now });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (entry.count >= VISIT_RATE_MAX) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.windowStart + VISIT_RATE_WINDOW_MS - now) / 1000)),
    };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

function cleanMetaStr(value, maxLen = 160) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/[\r\n\0]+/g, ' ').trim();
  return s ? s.slice(0, maxLen) : null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const geo = await checkGeoAccess(req);
  if (!geo.allowed) {
    await recordLoginEvent(req, {
      eventType: 'geo_blocked',
      success: false,
      failureReason: 'country_blocked:' + (geo.countryCode || 'UNKNOWN'),
      extraMeta: { path: '/api/visit-log', method: 'POST', countryCode: geo.countryCode, geoSource: geo.source },
    }).catch(() => {});
    sendGeoBlockedResponse(req, res, geo, true);
    return;
  }

  const rate = checkVisitRateLimit(req);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
    sendJson(res, 429, { error: 'Too many requests.' });
    return;
  }

  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (_) {
    sendJson(res, 400, { error: 'Invalid request body.' });
    return;
  }

  const eventType = typeof body.eventType === 'string' ? body.eventType.trim() : '';
  if (!ALLOWED_EVENT_TYPES.has(eventType)) {
    sendJson(res, 400, { error: 'Unsupported event type.' });
    return;
  }

  const clientMeta = {
    clientTimezone: body.clientTimezone,
    clientLocale: body.clientLocale,
    screenResolution: body.screenResolution,
    clientPlatform: body.clientPlatform,
  };

  const extraMeta = {
    pagePath: cleanMetaStr(body.pagePath, 160),
    recordId: cleanMetaStr(body.recordId, 64),
    bank: cleanMetaStr(body.bank, 32),
    docNum: cleanMetaStr(body.docNum, 64),
    referrer: cleanMetaStr(body.referrer, 255),
    countryCode: geo.countryCode || null,
  };

  try {
    if (eventType === 'page_visit') {
      await enrichLatestSiteLoad(req, clientMeta, extraMeta);
    } else {
      await recordLoginEvent(req, {
        eventType: 'cheque_print',
        success: true,
        clientMeta,
        extraMeta,
      });
    }
    sendJson(res, 200, { logged: true });
  } catch (_) {
    sendJson(res, 200, { logged: false });
  }
};
