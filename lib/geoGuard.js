// lib/geoGuard.js
// Sri Lanka-only geographic access guard with cached public IP lookup
const { applySecurityHeaders } = require('./security');

const GEO_CACHE_TTL_MS = 15 * 60 * 1000;
const GEO_CACHE_MAX_ENTRIES = 2000;
const geoCache = new Map();

function cleanGeoStr(value, maxLen = 128) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/[\r\n\0]+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function normalizeIp(raw) {
  if (!raw) return 'unknown';
  let ip = String(raw).split(',')[0].trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || 'unknown';
}

function extractClientIp(req) {
  const headers = (req && req.headers) || {};
  const candidate =
    headers['cf-connecting-ip'] ||
    headers['x-real-ip'] ||
    headers['x-forwarded-for'] ||
    (req && req.socket && req.socket.remoteAddress) ||
    '';
  return normalizeIp(candidate);
}

function isPrivateOrLoopbackIp(ip) {
  if (!ip || ip === 'unknown') return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}

function getAllowedCountries(env = process.env) {
  const raw = String(env.GEO_ALLOWED_COUNTRIES || 'LK');
  const set = new Set(
    raw
      .split(',')
      .map(c => c.trim().toUpperCase())
      .filter(Boolean)
  );
  if (set.size === 0) set.add('LK');
  return set;
}

async function lookupPublicIpGeo(ip) {
  if (!ip || isPrivateOrLoopbackIp(ip)) return null;
  const now = Date.now();
  const cached = geoCache.get(ip);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  if (process.env.DISABLE_IP_GEO_LOOKUP === '1' || typeof fetch !== 'function') {
    return null;
  }

  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const raw = await res.json();
    if (!raw || raw.success === false) return null;

    const code = cleanGeoStr(raw.country_code, 8);
    const data = {
      countryCode: code ? code.toUpperCase() : null,
      country: cleanGeoStr(raw.country, 64),
      region: cleanGeoStr(raw.region, 128),
      city: cleanGeoStr(raw.city, 128),
      postalCode: cleanGeoStr(raw.postal, 32),
      latitude: Number.isFinite(Number(raw.latitude)) ? Number(raw.latitude) : null,
      longitude: Number.isFinite(Number(raw.longitude)) ? Number(raw.longitude) : null,
      timezone: cleanGeoStr(raw.timezone && raw.timezone.id, 128),
      isp: cleanGeoStr(raw.connection && (raw.connection.isp || raw.connection.org), 128),
    };

    if (geoCache.size >= GEO_CACHE_MAX_ENTRIES) {
      const oldestKey = geoCache.keys().next().value;
      if (oldestKey) geoCache.delete(oldestKey);
    }
    geoCache.set(ip, { data, expiresAt: now + GEO_CACHE_TTL_MS });
    return data;
  } catch (_) {
    return null;
  }
}

function getTrustedProxyCountry(req, socketIp) {
  const headers = (req && req.headers) || {};
  const fromLocalProxy = isPrivateOrLoopbackIp(socketIp);

  if (headers['cf-ipcountry'] && (headers['cf-ray'] || fromLocalProxy)) {
    const code = String(headers['cf-ipcountry']).trim().toUpperCase();
    if (code) return code;
  }
  if (headers['x-vercel-ip-country'] && (headers['x-vercel-id'] || fromLocalProxy)) {
    const code = String(headers['x-vercel-ip-country']).trim().toUpperCase();
    if (code) return code;
  }
  if (headers['x-geo-country'] && fromLocalProxy) {
    const code = String(headers['x-geo-country']).trim().toUpperCase();
    if (code) return code;
  }
  return null;
}

async function checkGeoAccess(req) {
  if (process.env.DISABLE_GEO_BLOCK === '1') {
    return { allowed: true, countryCode: 'BYPASS', source: 'disabled' };
  }

  const allowedSet = getAllowedCountries(process.env);
  const ip = extractClientIp(req);
  const socketIp = normalizeIp(req && req.socket && req.socket.remoteAddress);

  const proxyCode = getTrustedProxyCountry(req, socketIp);
  if (proxyCode) {
    return {
      allowed: allowedSet.has(proxyCode),
      countryCode: proxyCode,
      source: 'proxy_header',
    };
  }

  if (isPrivateOrLoopbackIp(ip)) {
    return {
      allowed: true,
      countryCode: 'LK',
      source: 'local_loopback',
    };
  }

  const geo = await lookupPublicIpGeo(ip);
  if (geo && geo.countryCode) {
    return {
      allowed: allowedSet.has(geo.countryCode),
      countryCode: geo.countryCode,
      geo,
      source: 'ip_lookup',
    };
  }

  return {
    allowed: false,
    countryCode: 'UNKNOWN',
    source: 'lookup_failed',
  };
}

function sendGeoBlockedResponse(req, res, geo, isApi = false) {
  applySecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  if (isApi) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Access restricted to Sri Lanka only.' }));
    return;
  }

  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Access Restricted</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: #0f172a;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
    }
    .card {
      max-width: 440px;
      width: 100%;
      padding: 32px;
      background: #1e293b;
      border: 1px solid #ef4444;
      border-radius: 16px;
      text-align: center;
      box-shadow: 0 10px 30px rgba(0, 0, 0, .4);
    }
    h1 { margin: 0 0 10px; font-size: 20px; color: #f87171; }
    p { margin: 0; color: #cbd5e1; font-size: 14px; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Access Restricted</h1>
    <p>This application is only available within Sri Lanka.</p>
  </div>
</body>
</html>`);
}

module.exports = {
  checkGeoAccess,
  extractClientIp,
  getAllowedCountries,
  isPrivateOrLoopbackIp,
  lookupPublicIpGeo,
  normalizeIp,
  sendGeoBlockedResponse,
};
