const crypto = require('node:crypto');

const ALLOWED_ZOHO_ACCOUNTS_SERVERS = new Set([
  'https://accounts.zoho.com',
  'https://accounts.zoho.eu',
  'https://accounts.zoho.in',
  'https://accounts.zoho.com.au',
  'https://accounts.zoho.jp',
  'https://accounts.zohocloud.ca',
]);

const ALLOWED_BANKS = new Set([
  'commercial',
  'ntb',
  'sampath',
  'hnb',
  'boc',
  'seylan',
  'custom',
]);

const ALLOWED_DATE_FORMATS = new Set(['skip_20', 'full_8', 'compact_6']);

const NUMERIC_PRESET_FIELDS = new Set([
  'masterTop',
  'masterLeft',
  'dateTop',
  'dateLeft',
  'dateSpacing',
  'dateBoxWidth',
  'dateFontSize',
  'crossTop',
  'crossLeft',
  'crossWidth',
  'payeeTop',
  'payeeLeft',
  'wordsTop',
  'wordsLeft',
  'amtTop',
  'amtRight',
  'stubTop',
  'stubShiftX',
  'stubTextStart',
  'stubDateLine',
  'stubPayeeLine',
  'stubDocLine',
  'stubDescLine',
  'stubAmtLine',
  'stubFontSize',
  'stubAmtFontSize',
]);

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'",
};

function applySecurityHeaders(res) {
  if (!res || typeof res.setHeader !== 'function') return;
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function sanitizeReturnUrl(raw) {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed || !/^\/(?!\/)/.test(trimmed) || /[\r\n\0]/.test(trimmed)) {
    return '/';
  }
  return trimmed;
}

function validateAccountsServer(raw) {
  if (typeof raw !== 'string') return 'https://accounts.zoho.com';
  const normalized = raw.trim().replace(/\/+$/, '');
  return ALLOWED_ZOHO_ACCOUNTS_SERVERS.has(normalized) ? normalized : 'https://accounts.zoho.com';
}

function validateRecordId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id.trim());
}

function validateOrgId(orgId) {
  return typeof orgId === 'string' && /^\d{1,32}$/.test(orgId.trim());
}

function validatePresetPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid preset payload.');
  }

  const bank = typeof data.bank === 'string' && data.bank ? data.bank.trim() : 'commercial';
  if (!ALLOWED_BANKS.has(bank)) {
    throw new Error('Unsupported bank preset key.');
  }

  const rawConfig = data.config;
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new Error('Invalid calibration configuration.');
  }

  const sanitizedConfig = {};
  for (const [key, val] of Object.entries(rawConfig)) {
    if (key === 'dateFormat') {
      if (typeof val !== 'string' || !ALLOWED_DATE_FORMATS.has(val)) {
        throw new Error('Invalid dateFormat value.');
      }
      sanitizedConfig.dateFormat = val;
    } else if (NUMERIC_PRESET_FIELDS.has(key)) {
      const num = Number(val);
      if (!Number.isFinite(num) || num < -500 || num > 1000) {
        throw new Error(`Invalid numeric value for ${key}.`);
      }
      sanitizedConfig[key] = num;
    }
  }

  return { bank, config: sanitizedConfig };
}

function getOAuthSigningSecret() {
  return process.env.CHEQUE_SESSION_SECRET || process.env.ZOHO_CLIENT_SECRET || '';
}

function createOAuthState(session, returnTo = '/', now = Date.now()) {
  const secret = getOAuthSigningSecret();
  if (!secret || !session || !session.jti) {
    throw new Error('OAuth state signing is not configured.');
  }
  const payload = {
    nonce: crypto.randomBytes(16).toString('base64url'),
    sid: session.jti,
    returnTo: sanitizeReturnUrl(returnTo),
    iat: now,
    exp: now + OAUTH_STATE_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyOAuthState(stateToken, now = Date.now()) {
  const secret = getOAuthSigningSecret();
  if (!secret || typeof stateToken !== 'string') return null;
  const parts = stateToken.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) {
    return null;
  }
  const [encoded, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest();
  const actual = Buffer.from(sig, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)) return null;
    if (payload.iat > now || payload.exp <= now || payload.exp - payload.iat !== OAUTH_STATE_TTL_MS) return null;
    if (typeof payload.sid !== 'string' || !payload.sid || typeof payload.nonce !== 'string' || !payload.nonce) return null;
    return {
      sid: payload.sid,
      returnTo: sanitizeReturnUrl(payload.returnTo),
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch (_) {
    return null;
  }
}

function getValidatedOriginBase(req) {
  if (process.env.APP_BASE_URL) {
    return process.env.APP_BASE_URL.replace(/\/+$/, '');
  }
  const rawHost = String((req.headers && req.headers.host) || 'localhost:8888').trim();
  const safeHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : 'localhost:8888';
  const isLocal = safeHost.startsWith('localhost') || safeHost.startsWith('127.0.0.1');
  const protocol = isLocal ? 'http' : 'https';
  return `${protocol}://${safeHost}`;
}

module.exports = {
  ALLOWED_BANKS,
  ALLOWED_ZOHO_ACCOUNTS_SERVERS,
  OAUTH_STATE_TTL_MS,
  SECURITY_HEADERS,
  applySecurityHeaders,
  createOAuthState,
  escapeHtml,
  getValidatedOriginBase,
  sanitizeReturnUrl,
  validateAccountsServer,
  validateOrgId,
  validatePresetPayload,
  validateRecordId,
  verifyOAuthState,
};
