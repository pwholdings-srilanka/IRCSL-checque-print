const fs = require('node:fs');
const path = require('node:path');
const {
  extractClientIp,
  isPrivateOrLoopbackIp,
  lookupPublicIpGeo,
  normalizeIp,
} = require('./geoGuard');
let Pool = null;
try {
  ({ Pool } = require('pg'));
} catch (_) {
  Pool = null;
}

const FALLBACK_LOG_PATH = process.env.VERCEL
  ? '/tmp/login_history_fallback.jsonl'
  : path.join(process.cwd(), 'login_history_fallback.jsonl');

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS login_history (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  success BOOLEAN NOT NULL,
  failure_reason TEXT,
  session_jti TEXT,
  logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  logged_at_iso TEXT NOT NULL,
  logged_at_colombo TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  forwarded_for TEXT,
  host TEXT,
  origin TEXT,
  referer TEXT,
  country TEXT,
  region TEXT,
  city TEXT,
  postal_code TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  timezone TEXT,
  isp TEXT,
  location_source TEXT,
  user_agent TEXT,
  browser TEXT,
  os TEXT,
  device_type TEXT,
  accept_language TEXT,
  sec_ch_ua TEXT,
  sec_ch_ua_platform TEXT,
  client_timezone TEXT,
  client_locale TEXT,
  screen_resolution TEXT,
  client_platform TEXT,
  raw_metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_login_history_logged_at ON login_history (logged_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_history_ip_address ON login_history (ip_address);
CREATE INDEX IF NOT EXISTS idx_login_history_event_type ON login_history (event_type);
DO $$ BEGIN
  GRANT ALL PRIVILEGES ON TABLE public.login_history TO service_role;
  GRANT USAGE, SELECT ON SEQUENCE public.login_history_id_seq TO service_role;
EXCEPTION WHEN undefined_object THEN NULL;
END $$;
`;

const INSERT_LOG_SQL = `
INSERT INTO login_history (
  event_type, success, failure_reason, session_jti,
  logged_at_iso, logged_at_colombo,
  ip_address, forwarded_for, host, origin, referer,
  country, region, city, postal_code, latitude, longitude, timezone, isp, location_source,
  user_agent, browser, os, device_type, accept_language, sec_ch_ua, sec_ch_ua_platform,
  client_timezone, client_locale, screen_resolution, client_platform, raw_metadata
) VALUES (
  $1, $2, $3, $4,
  $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14, $15, $16, $17, $18, $19, $20,
  $21, $22, $23, $24, $25, $26, $27,
  $28, $29, $30, $31, $32::jsonb
)
RETURNING id;
`;

let poolInstance = null;
let poolConfigKey = null;
let schemaReadyPromise = null;

function cleanStr(value, maxLen = 255) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/[\r\n\0]+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function parseDatabaseConfig(env = process.env) {
  const host = cleanStr(env.PGHOST, 255);
  const user = cleanStr(env.PGUSER, 128);
  const password = env.PGPASSWORD !== undefined ? String(env.PGPASSWORD) : '';
  const database = cleanStr(env.PGDATABASE, 128) || 'postgres';
  const port = parseInt(env.PGPORT || '5432', 10) || 5432;

  if (host && user) {
    const isRemote = !['localhost', '127.0.0.1', '::1'].includes(host);
    return {
      host,
      port,
      database,
      user,
      password,
      ssl: isRemote ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 2500,
      idleTimeoutMillis: 10000,
      max: 5,
      configKey: `${host}:${port}:${database}:${user}`,
    };
  }

  const rawUrl = cleanStr(env.DATABASE_URL, 1024);
  if (!rawUrl) return null;

  // Support passwords containing unencoded '@' by splitting around the last '@'
  const schemeMatch = rawUrl.match(/^postgres(?:ql)?:\/\/(.+)$/i);
  if (schemeMatch) {
    const rest = schemeMatch[1];
    const atIdx = rest.lastIndexOf('@');
    if (atIdx !== -1) {
      const creds = rest.slice(0, atIdx);
      const target = rest.slice(atIdx + 1);
      const colonIdx = creds.indexOf(':');
      const parsedUser = decodeURIComponent(colonIdx !== -1 ? creds.slice(0, colonIdx) : creds);
      const rawPass = colonIdx !== -1 ? creds.slice(colonIdx + 1) : '';
      let parsedPass = rawPass;
      try {
        parsedPass = decodeURIComponent(rawPass);
      } catch (_) {}

      const slashIdx = target.indexOf('/');
      const hostPort = slashIdx !== -1 ? target.slice(0, slashIdx) : target;
      const dbWithQuery = slashIdx !== -1 ? target.slice(slashIdx + 1) : 'postgres';
      const qIdx = dbWithQuery.indexOf('?');
      const parsedDb = (qIdx !== -1 ? dbWithQuery.slice(0, qIdx) : dbWithQuery) || 'postgres';
      const lastColon = hostPort.lastIndexOf(':');
      const parsedHost = lastColon !== -1 ? hostPort.slice(0, lastColon) : hostPort;
      const parsedPort = lastColon !== -1 ? (parseInt(hostPort.slice(lastColon + 1), 10) || 5432) : 5432;
      const isRemote = !['localhost', '127.0.0.1', '::1'].includes(parsedHost);

      return {
        host: parsedHost,
        port: parsedPort,
        database: parsedDb,
        user: parsedUser,
        password: parsedPass,
        ssl: isRemote ? { rejectUnauthorized: false } : false,
        connectionTimeoutMillis: 2500,
        idleTimeoutMillis: 10000,
        max: 5,
        configKey: `${parsedHost}:${parsedPort}:${parsedDb}:${parsedUser}`,
      };
    }
  }

  return null;
}

function getPool() {
  if (!Pool) return null;
  const cfg = parseDatabaseConfig();
  if (!cfg) return null;
  if (poolInstance && poolConfigKey === cfg.configKey) {
    return poolInstance;
  }
  if (poolInstance) {
    poolInstance.end().catch(() => {});
  }
  const { configKey, ...pgConfig } = cfg;
  poolInstance = new Pool(pgConfig);
  poolConfigKey = configKey;
  schemaReadyPromise = null;
  return poolInstance;
}

async function ensureSchema(pool) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = pool.query(CREATE_TABLE_SQL).catch(err => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

function parseUserAgent(uaRaw) {
  const ua = cleanStr(uaRaw, 512) || '';
  let browser = 'Unknown';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\/|CriOS\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  else if (/curl|python|node|postman/i.test(ua)) browser = 'CLI/Script';

  let os = 'Unknown';
  if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let deviceType = 'Desktop';
  if (/iPad|Tablet/i.test(ua)) deviceType = 'Tablet';
  else if (/Mobi|Android|iPhone|iPod/i.test(ua)) deviceType = 'Mobile';
  else if (browser === 'CLI/Script') deviceType = 'Bot/CLI';

  return { browser, os, deviceType };
}

function formatColomboTimestamp(date) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date).replace(', ', ' ') + ' +05:30';
  } catch (_) {
    return date.toISOString();
  }
}

async function resolveLocationDetails(req, ip, clientMeta = {}) {
  const headers = (req && req.headers) || {};
  const proxyCountry = cleanStr(headers['x-vercel-ip-country'] || headers['cf-ipcountry'] || headers['x-geo-country'], 64);
  const proxyRegion = cleanStr(headers['x-vercel-ip-country-region'] || headers['x-geo-region'], 128);
  const proxyCity = cleanStr(headers['x-vercel-ip-city'] || headers['x-geo-city'], 128);
  const proxyLat = Number(headers['x-vercel-ip-latitude']);
  const proxyLon = Number(headers['x-vercel-ip-longitude']);
  const proxyTz = cleanStr(headers['x-vercel-ip-timezone'], 128);

  if (proxyCountry || proxyCity) {
    let geo = null;
    if (!isPrivateOrLoopbackIp(ip) && (!proxyCity || !proxyRegion)) {
      geo = await lookupPublicIpGeo(ip);
    }
    return {
      country: (geo && geo.country) || proxyCountry,
      region: proxyRegion || (geo && geo.region) || null,
      city: (proxyCity ? decodeURIComponentSafe(proxyCity) : null) || (geo && geo.city) || null,
      postalCode: cleanStr(headers['x-vercel-ip-postal-code'], 32) || (geo && geo.postalCode) || null,
      latitude: Number.isFinite(proxyLat) ? proxyLat : (geo ? geo.latitude : null),
      longitude: Number.isFinite(proxyLon) ? proxyLon : (geo ? geo.longitude : null),
      timezone: proxyTz || (geo && geo.timezone) || cleanStr(clientMeta.clientTimezone, 128),
      isp: (geo && geo.isp) || null,
      locationSource: geo ? 'proxy_plus_ip_lookup' : 'proxy_headers',
    };
  }

  if (isPrivateOrLoopbackIp(ip)) {
    return {
      country: 'Local Network',
      region: null,
      city: ip === '127.0.0.1' || ip === '::1' ? 'localhost' : 'LAN',
      postalCode: null,
      latitude: null,
      longitude: null,
      timezone: cleanStr(clientMeta.clientTimezone, 128),
      isp: 'Loopback / Private Network',
      locationSource: 'local_loopback',
    };
  }

  const geo = await lookupPublicIpGeo(ip);
  if (geo) {
    return {
      country: geo.country || geo.countryCode || null,
      region: geo.region || null,
      city: geo.city || null,
      postalCode: geo.postalCode || null,
      latitude: geo.latitude,
      longitude: geo.longitude,
      timezone: geo.timezone || cleanStr(clientMeta.clientTimezone, 128),
      isp: geo.isp || null,
      locationSource: 'ip_lookup',
    };
  }

  return {
    country: null,
    region: null,
    city: null,
    postalCode: null,
    latitude: null,
    longitude: null,
    timezone: cleanStr(clientMeta.clientTimezone, 128),
    isp: null,
    locationSource: clientMeta.clientTimezone ? 'client_tz_only' : 'unavailable',
  };
}

function decodeURIComponentSafe(val) {
  try {
    return decodeURIComponent(val);
  } catch (_) {
    return val;
  }
}

async function buildLoginRecord(req, details = {}) {
  const headers = (req && req.headers) || {};
  const now = new Date();
  const ip = extractClientIp(req);
  const clientMeta = details.clientMeta && typeof details.clientMeta === 'object' ? details.clientMeta : {};
  const ua = cleanStr(headers['user-agent'], 512);
  const parsedUa = parseUserAgent(ua);
  const location = await resolveLocationDetails(req, ip, clientMeta);

  const record = {
    eventType: cleanStr(details.eventType, 64) || 'unknown',
    success: Boolean(details.success),
    failureReason: cleanStr(details.failureReason, 128),
    sessionJti: cleanStr(details.sessionJti, 128),
    loggedAtIso: now.toISOString(),
    loggedAtColombo: formatColomboTimestamp(now),
    ipAddress: ip,
    forwardedFor: cleanStr(headers['x-forwarded-for'], 255),
    host: cleanStr(headers.host, 255),
    origin: cleanStr(headers.origin, 255),
    referer: cleanStr(headers.referer, 512),
    country: location.country,
    region: location.region,
    city: location.city,
    postalCode: location.postalCode,
    latitude: location.latitude,
    longitude: location.longitude,
    timezone: location.timezone,
    isp: location.isp,
    locationSource: location.locationSource,
    userAgent: ua,
    browser: parsedUa.browser,
    os: parsedUa.os,
    deviceType: parsedUa.deviceType,
    acceptLanguage: cleanStr(headers['accept-language'], 255),
    secChUa: cleanStr(headers['sec-ch-ua'], 255),
    secChUaPlatform: cleanStr(headers['sec-ch-ua-platform'], 64),
    clientTimezone: cleanStr(clientMeta.clientTimezone, 128),
    clientLocale: cleanStr(clientMeta.clientLocale, 64),
    screenResolution: cleanStr(clientMeta.screenResolution, 32),
    clientPlatform: cleanStr(clientMeta.clientPlatform, 64),
  };

  record.rawMetadata = {
    eventType: record.eventType,
    success: record.success,
    failureReason: record.failureReason,
    loggedAtIso: record.loggedAtIso,
    loggedAtColombo: record.loggedAtColombo,
    ipAddress: record.ipAddress,
    location,
    device: {
      browser: record.browser,
      os: record.os,
      deviceType: record.deviceType,
      clientTimezone: record.clientTimezone,
      clientLocale: record.clientLocale,
      screenResolution: record.screenResolution,
      clientPlatform: record.clientPlatform,
    },
  };
  if (details.extraMeta && typeof details.extraMeta === 'object' && !Array.isArray(details.extraMeta)) {
    record.rawMetadata.context = details.extraMeta;
  }

  return record;
}

function writeFallbackLog(record, dbError) {
  try {
    const entry = {
      ...record,
      fallbackReason: cleanStr(dbError && dbError.message, 200) || 'database_unavailable',
    };
    fs.appendFileSync(FALLBACK_LOG_PATH, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (_) {}
}

function toSupabaseRow(record) {
  return {
    event_type: record.eventType,
    success: record.success,
    failure_reason: record.failureReason,
    session_jti: record.sessionJti,
    logged_at_iso: record.loggedAtIso,
    logged_at_colombo: record.loggedAtColombo,
    ip_address: record.ipAddress,
    forwarded_for: record.forwardedFor,
    host: record.host,
    origin: record.origin,
    referer: record.referer,
    country: record.country,
    region: record.region,
    city: record.city,
    postal_code: record.postalCode,
    latitude: record.latitude,
    longitude: record.longitude,
    timezone: record.timezone,
    isp: record.isp,
    location_source: record.locationSource,
    user_agent: record.userAgent,
    browser: record.browser,
    os: record.os,
    device_type: record.deviceType,
    accept_language: record.acceptLanguage,
    sec_ch_ua: record.secChUa,
    sec_ch_ua_platform: record.secChUaPlatform,
    client_timezone: record.clientTimezone,
    client_locale: record.clientLocale,
    screen_resolution: record.screenResolution,
    client_platform: record.clientPlatform,
    raw_metadata: record.rawMetadata || {},
  };
}

function getSupabaseRestConfig(env = process.env) {
  const url = cleanStr(env.SUPABASE_URL, 255);
  const key = cleanStr(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY, 512);
  if (!url || !key) return null;
  return { url: url.replace(/\/+$/, ''), key };
}

async function insertRecordViaSupabaseRest(record, restCfg) {
  const headers = {
    apikey: restCfg.key,
    'Content-Type': 'application/json',
    Prefer: 'return=minimal',
  };
  if (restCfg.key.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${restCfg.key}`;
  }
  const res = await fetch(`${restCfg.url}/rest/v1/login_history`, {
    method: 'POST',
    headers,
    body: JSON.stringify(toSupabaseRow(record)),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Supabase REST ${res.status}: ${errText.slice(0, 180)}`);
  }
}

async function flushFallbackLogsViaRest(restCfg) {
  try {
    if (!fs.existsSync(FALLBACK_LOG_PATH)) return;
    const raw = fs.readFileSync(FALLBACK_LOG_PATH, 'utf8').trim();
    if (!raw) return;
    const lines = raw.split('\n').filter(Boolean);
    const remaining = [];
    for (let i = 0; i < lines.length; i += 1) {
      try {
        const entry = JSON.parse(lines[i]);
        await insertRecordViaSupabaseRest(entry, restCfg);
      } catch (_) {
        remaining.push(...lines.slice(i));
        break;
      }
    }
    if (remaining.length === 0) {
      fs.unlinkSync(FALLBACK_LOG_PATH);
    } else {
      fs.writeFileSync(FALLBACK_LOG_PATH, remaining.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  } catch (_) {}
}

async function insertRecordToPool(pool, record) {
  return pool.query(INSERT_LOG_SQL, [
    record.eventType,
    record.success,
    record.failureReason,
    record.sessionJti,
    record.loggedAtIso,
    record.loggedAtColombo,
    record.ipAddress,
    record.forwardedFor,
    record.host,
    record.origin,
    record.referer,
    record.country,
    record.region,
    record.city,
    record.postalCode,
    record.latitude,
    record.longitude,
    record.timezone,
    record.isp,
    record.locationSource,
    record.userAgent,
    record.browser,
    record.os,
    record.deviceType,
    record.acceptLanguage,
    record.secChUa,
    record.secChUaPlatform,
    record.clientTimezone,
    record.clientLocale,
    record.screenResolution,
    record.clientPlatform,
    JSON.stringify(record.rawMetadata),
  ]);
}

async function flushFallbackLogs(pool) {
  try {
    if (!fs.existsSync(FALLBACK_LOG_PATH)) return;
    const raw = fs.readFileSync(FALLBACK_LOG_PATH, 'utf8').trim();
    if (!raw) return;
    const lines = raw.split('\n').filter(Boolean);
    const remaining = [];
    for (let i = 0; i < lines.length; i += 1) {
      try {
        const entry = JSON.parse(lines[i]);
        await insertRecordToPool(pool, entry);
      } catch (err) {
        remaining.push(...lines.slice(i));
        break;
      }
    }
    if (remaining.length === 0) {
      fs.unlinkSync(FALLBACK_LOG_PATH);
    } else {
      fs.writeFileSync(FALLBACK_LOG_PATH, remaining.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  } catch (_) {}
}

async function recordLoginEvent(req, details = {}) {
  const record = await buildLoginRecord(req, details);
  const restCfg = getSupabaseRestConfig();
  const pool = getPool();

  // Prefer PostgreSQL pool when available; fall back to Supabase HTTPS REST (port 443) if blocked or pg missing
  if (pool) {
    try {
      await ensureSchema(pool);
      const result = await insertRecordToPool(pool, record);
      await flushFallbackLogs(pool);
      return { savedToDb: true, transport: 'pg', id: result.rows[0]?.id || null, record };
    } catch (err) {
      console.error('[loginHistory] PostgreSQL write failed:', err && err.message ? err.message : err);
      if (restCfg) {
        try {
          await insertRecordViaSupabaseRest(record, restCfg);
          await flushFallbackLogsViaRest(restCfg);
          return { savedToDb: true, transport: 'supabase_rest', record };
        } catch (restErr) {
          console.error('[loginHistory] Supabase REST fallback failed:', restErr && restErr.message ? restErr.message : restErr);
          writeFallbackLog(record, restErr);
          return { savedToDb: false, error: restErr && restErr.message ? restErr.message : 'db_error', record };
        }
      }
      writeFallbackLog(record, err);
      return { savedToDb: false, error: err && err.message ? err.message : 'db_error', record };
    }
  }

  if (restCfg) {
    try {
      await insertRecordViaSupabaseRest(record, restCfg);
      await flushFallbackLogsViaRest(restCfg);
      return { savedToDb: true, transport: 'supabase_rest', record };
    } catch (restErr) {
      console.error('[loginHistory] Supabase REST write failed:', restErr && restErr.message ? restErr.message : restErr);
      writeFallbackLog(record, restErr);
      return { savedToDb: false, error: restErr && restErr.message ? restErr.message : 'rest_error', record };
    }
  }

  const reason = !Pool ? 'pg_module_not_installed' : 'no_database_configured';
  if (!Pool && (process.env.DATABASE_URL || process.env.PGHOST)) {
    console.error('[loginHistory] "pg" package is not installed and SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY not set.');
    writeFallbackLog(record, new Error(reason));
  }
  return { savedToDb: false, reason, record };
}

async function enrichLatestSiteLoad(req, clientMeta = {}, extraMeta = {}) {
  const ip = extractClientIp(req);
  const clientTimezone = cleanStr(clientMeta.clientTimezone, 128);
  const clientLocale = cleanStr(clientMeta.clientLocale, 64);
  const screenResolution = cleanStr(clientMeta.screenResolution, 32);
  const clientPlatform = cleanStr(clientMeta.clientPlatform, 64);
  const contextPatch = extraMeta && typeof extraMeta === 'object' && !Array.isArray(extraMeta)
    ? { context: extraMeta }
    : {};
  const metaPatch = {
    ...contextPatch,
    client: {
      clientTimezone,
      clientLocale,
      screenResolution,
      clientPlatform,
    },
  };

  const pool = getPool();
  if (pool) {
    try {
      await ensureSchema(pool);
      const result = await pool.query(
        `UPDATE login_history
         SET client_timezone = COALESCE($1, client_timezone),
             client_locale = COALESCE($2, client_locale),
             screen_resolution = COALESCE($3, screen_resolution),
             client_platform = COALESCE($4, client_platform),
             raw_metadata = raw_metadata || $5::jsonb
         WHERE id = (
           SELECT id FROM login_history
           WHERE event_type = 'site_load'
             AND ip_address = $6
             AND logged_at >= NOW() - INTERVAL '30 seconds'
           ORDER BY id DESC
           LIMIT 1
         )
         RETURNING id;`,
        [clientTimezone, clientLocale, screenResolution, clientPlatform, JSON.stringify(metaPatch), ip]
      );
      if (result.rowCount > 0) {
        return { updated: true, transport: 'pg', id: result.rows[0].id };
      }
    } catch (_) {}
  }

  const restCfg = getSupabaseRestConfig();
  if (restCfg) {
    try {
      const headers = {
        apikey: restCfg.key,
        'Content-Type': 'application/json',
      };
      if (restCfg.key.startsWith('eyJ')) {
        headers.Authorization = `Bearer ${restCfg.key}`;
      }
      const queryUrl = `${restCfg.url}/rest/v1/login_history?select=id,raw_metadata,logged_at_iso&event_type=eq.site_load&ip_address=eq.${encodeURIComponent(ip)}&order=id.desc&limit=1`;
      const getRes = await fetch(queryUrl, { headers, signal: AbortSignal.timeout(2500) });
      if (getRes.ok) {
        const rows = await getRes.json();
        const latest = Array.isArray(rows) ? rows[0] : null;
        const ageMs = latest && latest.logged_at_iso ? (Date.now() - Date.parse(latest.logged_at_iso)) : Infinity;
        if (latest && Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 30000) {
          const mergedMeta = {
            ...(latest.raw_metadata && typeof latest.raw_metadata === 'object' ? latest.raw_metadata : {}),
            ...metaPatch,
          };
          const patchRes = await fetch(`${restCfg.url}/rest/v1/login_history?id=eq.${encodeURIComponent(latest.id)}`, {
            method: 'PATCH',
            headers: { ...headers, Prefer: 'return=minimal' },
            body: JSON.stringify({
              client_timezone: clientTimezone,
              client_locale: clientLocale,
              screen_resolution: screenResolution,
              client_platform: clientPlatform,
              raw_metadata: mergedMeta,
            }),
            signal: AbortSignal.timeout(2500),
          });
          if (patchRes.ok) {
            return { updated: true, transport: 'supabase_rest', id: latest.id };
          }
        }
      }
    } catch (_) {}
  }

  return recordLoginEvent(req, {
    eventType: 'site_load',
    success: true,
    clientMeta,
    extraMeta,
  });
}

async function closePool() {
  if (poolInstance) {
    await poolInstance.end().catch(() => {});
    poolInstance = null;
    poolConfigKey = null;
    schemaReadyPromise = null;
  }
}

module.exports = {
  CREATE_TABLE_SQL,
  INSERT_LOG_SQL,
  buildLoginRecord,
  closePool,
  enrichLatestSiteLoad,
  extractClientIp,
  isPrivateOrLoopbackIp,
  normalizeIp,
  parseDatabaseConfig,
  parseUserAgent,
  recordLoginEvent,
};
