const crypto = require('node:crypto');
const { applySecurityHeaders } = require('./security');

const COOKIE_NAME = 'ircs_cheque_session';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const PIN_RATE_WINDOW_MS = 5 * 60 * 1000;
const PIN_MAX_FAILURES = 5;
const pinFailureMap = new Map();

function getRateLimitKey(req) {
  const forwarded = req && req.headers && req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return (req && req.socket && req.socket.remoteAddress) || 'local';
}

function checkPinRateLimit(req, now = Date.now()) {
  const key = getRateLimitKey(req);
  const entry = pinFailureMap.get(key);
  if (!entry) return { allowed: true, retryAfterSeconds: 0 };
  if (now - entry.windowStart >= PIN_RATE_WINDOW_MS) {
    pinFailureMap.delete(key);
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (entry.count >= PIN_MAX_FAILURES) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.windowStart + PIN_RATE_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function recordPinFailure(req, now = Date.now()) {
  const key = getRateLimitKey(req);
  const entry = pinFailureMap.get(key);
  if (!entry || now - entry.windowStart >= PIN_RATE_WINDOW_MS) {
    pinFailureMap.set(key, { count: 1, windowStart: now });
    return;
  }
  entry.count += 1;
}

function clearPinFailures(req) {
  pinFailureMap.delete(getRateLimitKey(req));
}

function resetPinRateLimits() {
  pinFailureMap.clear();
}

function getConfiguration() {
  const pin = process.env.CHEQUE_PIN || '';
  const secret = process.env.CHEQUE_SESSION_SECRET || '';
  if (!/^\d{16}$/.test(pin) || Buffer.byteLength(secret) < 32) return null;
  return { pin, secret };
}

function safePinMatch(candidate, expected) {
  const valid = typeof candidate === 'string' && /^\d{16}$/.test(candidate);
  const expectedBytes = Buffer.from(expected);
  const candidateBytes = Buffer.from(valid ? candidate : '0'.repeat(expectedBytes.length));
  return candidateBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(candidateBytes, expectedBytes) && valid;
}

function encode(value) {
  return Buffer.from(value).toString('base64url');
}

function signPayload(payload, secret) {
  const encodedPayload = encode(JSON.stringify(payload));
  const signature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

function verifySignedPayload(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
      !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return null;

  const [encodedPayload, signature] = parts;
  const expectedSignature = crypto.createHmac('sha256', secret).update(encodedPayload).digest();
  const actualSignature = Buffer.from(signature, 'base64url');
  if (actualSignature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(actualSignature, expectedSignature)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch (_) {
    return null;
  }
}

function createSessionToken(now = Date.now(), jti = crypto.randomUUID()) {
  const config = getConfiguration();
  if (!config) throw new Error('Authentication configuration is invalid');

  const payload = { iat: now, exp: now + SESSION_TTL_MS, jti };
  return {
    token: signPayload(payload, config.secret),
    issuedAt: payload.iat,
    expiresAt: payload.exp,
    jti,
  };
}

function verifySessionToken(token, now = Date.now()) {
  const config = getConfiguration();
  if (!config) return null;
  const payload = verifySignedPayload(token, config.secret);
  if (!payload || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
      payload.exp - payload.iat !== SESSION_TTL_MS || payload.iat > now ||
      payload.exp <= now || typeof payload.jti !== 'string' || payload.jti.length < 1 ||
      payload.jti.length > 100) return null;
  return { issuedAt: payload.iat, expiresAt: payload.exp, jti: payload.jti };
}

function createSettingsGrantToken(session, now = Date.now()) {
  const config = getConfiguration();
  if (!config) throw new Error('Settings authorization is not configured');
  if (!session || typeof session.jti !== 'string' || !Number.isSafeInteger(session.expiresAt) ||
      !Number.isSafeInteger(session.issuedAt) || session.expiresAt <= now ||
      session.expiresAt - session.issuedAt !== SESSION_TTL_MS) {
    throw new Error('Main session has expired');
  }

  return signPayload({
    type: 'settings',
    sid: session.jti,
    iat: now,
    exp: session.expiresAt,
    jti: crypto.randomUUID(),
  }, config.secret);
}

function verifySettingsGrantToken(token, session, now = Date.now()) {
  const config = getConfiguration();
  if (!config || !session) return false;
  const payload = verifySignedPayload(token, config.secret);
  return Boolean(payload &&
    payload.type === 'settings' &&
    payload.sid === session.jti &&
    Number.isSafeInteger(payload.iat) &&
    Number.isSafeInteger(payload.exp) &&
    payload.iat >= session.issuedAt &&
    payload.iat <= now &&
    payload.exp === session.expiresAt &&
    payload.exp > now &&
    typeof payload.jti === 'string' &&
    payload.jti.length > 0 &&
    payload.jti.length <= 100);
}

function getCookieToken(req) {
  const cookieHeader = req.headers && req.headers.cookie;
  if (typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== COOKIE_NAME) continue;
    return part.slice(separator + 1).trim();
  }
  return null;
}

function sessionCookie(token) {
  return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
}

function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

function sendJson(res, status, body) {
  applySecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function requireSettingsGrant(req, res, session) {
  if (!getConfiguration()) {
    sendJson(res, 503, { error: 'Settings authorization is temporarily unavailable.' });
    return false;
  }
  const grant = req.headers && req.headers['x-settings-authorization'];
  if (!verifySettingsGrantToken(grant, session)) {
    sendJson(res, 403, { requiresSettingsAuth: true });
    return false;
  }
  return true;
}

function getAuthenticatedSession(req) {
  const token = getCookieToken(req);
  if (!token) return { session: null, hasToken: false };
  const session = verifySessionToken(token);
  return { session, hasToken: true };
}

async function requireSession(req, res) {
  const { session, hasToken } = getAuthenticatedSession(req);
  if (!hasToken) {
    sendJson(res, 401, { requiresAuth: true });
    return null;
  }

  const config = getConfiguration();
  if (!config || !session) {
    res.setHeader('Set-Cookie', clearSessionCookie());
    sendJson(res, config ? 401 : 503, { requiresAuth: true });
    return null;
  }
  return session;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  let body = '';
  for await (const chunk of req) {
    body += chunk.toString();
    if (body.length > 4096) throw new Error('Request body is too large');
  }
  if (!body) return {};
  const parsed = JSON.parse(body);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

module.exports = {
  COOKIE_NAME,
  PIN_MAX_FAILURES,
  PIN_RATE_WINDOW_MS,
  SESSION_TTL_MS,
  checkPinRateLimit,
  clearPinFailures,
  clearSessionCookie,
  createSessionToken,
  createSettingsGrantToken,
  getAuthenticatedSession,
  getConfiguration,
  getCookieToken,
  readJsonBody,
  recordPinFailure,
  requireSession,
  requireSettingsGrant,
  resetPinRateLimits,
  safePinMatch,
  sendJson,
  sessionCookie,
  verifySessionToken,
  verifySettingsGrantToken,
};
