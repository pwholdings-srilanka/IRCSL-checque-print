// lib/zohoAuth.js
// Shared Zoho Books OAuth 2.0 helper for IRSCL
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOKENS_PATH = process.env.VERCEL ? '/tmp/tokens.json' : path.join(process.cwd(), 'tokens.json');

const CLIENT_ID = process.env.ZOHO_CLIENT_ID || '';
const CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET || '';
const ORG_ID = process.env.ZOHO_ORG_ID || '851035268';

const ACCOUNTS_URL = 'https://accounts.zoho.com';
const API_URL = 'https://www.zohoapis.com/books/v3';

const tokenCache = new Map();
const pendingRefreshPromises = new Map();

function getEncryptionKey() {
  const secret = process.env.CHEQUE_SESSION_SECRET || process.env.ZOHO_CLIENT_SECRET || CLIENT_SECRET;
  if (!secret) return null;
  return crypto.createHash('sha256').update(`ircsl-token-store:${secret}`).digest();
}

function encryptTokensPayload(tokens) {
  const key = getEncryptionKey();
  if (!key) return JSON.stringify(tokens, null, 2);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(tokens), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    data: encrypted.toString('base64url'),
  }, null, 2);
}

function decryptTokensPayload(rawText) {
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.v === 1 && parsed.alg === 'aes-256-gcm') {
    const key = getEncryptionKey();
    if (!key) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64url')),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8'));
  }
  return parsed;
}

function getStoredTokens() {
  let fileTokens = null;
  try {
    if (fs.existsSync(TOKENS_PATH)) {
      fileTokens = decryptTokensPayload(fs.readFileSync(TOKENS_PATH, 'utf8'));
    }
  } catch (_) {}

  let rt = '';
  if (fileTokens && fileTokens.refresh_token && fileTokens.refresh_token.length > 20) {
    rt = fileTokens.refresh_token;
  } else if (process.env.ZOHO_REFRESH_TOKEN && process.env.ZOHO_REFRESH_TOKEN.length > 20) {
    rt = process.env.ZOHO_REFRESH_TOKEN;
  }

  const fileAccess = (fileTokens && fileTokens.access_token) || process.env.ZOHO_ACCESS_TOKEN || '';
  const fileExpires = (fileTokens && fileTokens.expires_at) || parseInt(process.env.ZOHO_EXPIRES_AT || '0', 10);

  return {
    refresh_token: rt,
    access_token: fileAccess,
    expires_at: fileExpires,
  };
}

function saveTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return;
  if (tokens.refresh_token && tokens.access_token && tokens.expires_at) {
    tokenCache.set(tokens.refresh_token, {
      access_token: tokens.access_token,
      expires_at: tokens.expires_at,
    });
  }
  try {
    fs.writeFileSync(TOKENS_PATH, encryptTokensPayload(tokens), { encoding: 'utf8', mode: 0o600 });
  } catch (_) {}
}

async function refreshAccessToken(refreshToken, clientId, clientSecret, accountsServer) {
  const cId = clientId || process.env.ZOHO_CLIENT_ID || CLIENT_ID;
  const cSec = clientSecret || process.env.ZOHO_CLIENT_SECRET || CLIENT_SECRET;
  const baseAccounts = accountsServer || ACCOUNTS_URL;

  const params = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: cId,
    client_secret: cSec,
    grant_type: 'refresh_token',
  });

  const res = await fetch(`${baseAccounts}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const data = await res.json();
  if (!data.access_token) {
    const desc = data.error_description || data.error || 'Token refresh failed';
    throw new Error('Failed to refresh Zoho token: ' + desc);
  }

  // Zoho tokens expire in 3600s (1 hour). Cache for 55 minutes (3300s).
  const expiresAt = Date.now() + Math.max(300, ((data.expires_in || 3600) - 300)) * 1000;

  tokenCache.set(refreshToken, {
    access_token: data.access_token,
    expires_at: expiresAt,
  });

  const tokens = getStoredTokens() || {};
  tokens.refresh_token = refreshToken;
  tokens.access_token = data.access_token;
  tokens.expires_at = expiresAt;
  saveTokens(tokens);
  return data.access_token;
}

async function getAccessToken() {
  const tokens = getStoredTokens();
  const rt = tokens.refresh_token;

  if (!rt) {
    const err = new Error('NOT_AUTHORIZED');
    err.code = 'NOT_AUTHORIZED';
    throw err;
  }

  // 1. Check in-memory map cache keyed by refresh token
  const cached = tokenCache.get(rt);
  if (cached && cached.access_token && Date.now() < cached.expires_at) {
    return cached.access_token;
  }

  // 2. Check persistent tokens.json cache
  if (tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at) {
    tokenCache.set(rt, { access_token: tokens.access_token, expires_at: tokens.expires_at });
    return tokens.access_token;
  }

  // 3. Single-flight mutex: if already refreshing for this rt, reuse the in-flight Promise
  if (pendingRefreshPromises.has(rt)) {
    return await pendingRefreshPromises.get(rt);
  }

  const p = (async () => {
    try {
      return await refreshAccessToken(rt);
    } finally {
      pendingRefreshPromises.delete(rt);
    }
  })();

  pendingRefreshPromises.set(rt, p);
  return await p;
}

async function apiRequest(method, endpoint, body, orgId) {
  const accessToken = await getAccessToken();
  let url;
  if (endpoint.startsWith('/organizations')) {
    url = `${API_URL}${endpoint}`;
  } else {
    const separator = endpoint.includes('?') ? '&' : '?';
    url = `${API_URL}${endpoint}${separator}organization_id=${encodeURIComponent(orgId || ORG_ID)}`;
  }

  const options = {
    method,
    headers: {
      Authorization: `Zoho-oauthtoken ${accessToken}`,
      'Content-Type': 'application/json',
    },
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

module.exports = {
  getStoredTokens,
  saveTokens,
  refreshAccessToken,
  getAccessToken,
  apiRequest,
  encryptTokensPayload,
  decryptTokensPayload,
  CLIENT_ID,
  CLIENT_SECRET,
  ORG_ID,
  ACCOUNTS_URL,
  API_URL,
};
