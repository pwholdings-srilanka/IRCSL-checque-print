const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COOKIE_NAME,
  SESSION_TTL_MS,
  createSessionToken,
  createSettingsGrantToken,
  getConfiguration,
  requireSettingsGrant,
  safePinMatch,
  verifySessionToken,
  verifySettingsGrantToken,
} = require('../lib/chequeAuth');

const TEST_PIN = '1234567890123456';
const TEST_SECRET = 'test-session-signing-secret-with-at-least-32-bytes';
const AUTH_ENV = ['CHEQUE_PIN', 'CHEQUE_SESSION_SECRET', 'VERCEL'];

async function withAuthEnvironment(callback) {
  const saved = Object.fromEntries(AUTH_ENV.map(key => [key, process.env[key]]));
  process.env.CHEQUE_PIN = TEST_PIN;
  process.env.CHEQUE_SESSION_SECRET = TEST_SECRET;
  delete process.env.VERCEL;
  try {
    await callback();
  } finally {
    AUTH_ENV.forEach(key => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  }
}

function createResponse() {
  return {
    headers: {},
    status: null,
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    writeHead(status, headers = {}) {
      this.status = status;
      Object.entries(headers).forEach(([name, value]) => this.setHeader(name, value));
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

test('PIN configuration requires exactly 16 digits and a signing secret', async () => {
  await withAuthEnvironment(async () => {
    assert.deepEqual(getConfiguration(), { pin: TEST_PIN, secret: TEST_SECRET });
    assert.equal(safePinMatch(TEST_PIN, TEST_PIN), true);
    assert.equal(safePinMatch('1234', TEST_PIN), false);
    assert.equal(safePinMatch('123456789012345X', TEST_PIN), false);
    process.env.CHEQUE_PIN = '123456789012345';
    assert.equal(getConfiguration(), null);
  });
});

test('signed sessions have a fixed two-hour absolute expiry', async () => {
  await withAuthEnvironment(async () => {
    const now = 1_800_000_000_000;
    const session = createSessionToken(now, 'test-session');
    assert.equal(session.expiresAt, now + SESSION_TTL_MS);
    assert.equal(verifySessionToken(session.token, now + SESSION_TTL_MS - 1).expiresAt, session.expiresAt);
    assert.equal(verifySessionToken(session.token, now + SESSION_TTL_MS), null);
    assert.equal(verifySessionToken(`${session.token}x`, now), null);
  });
});

test('signed settings grants require fresh authorization and expire with their main session', async () => {
  await withAuthEnvironment(async () => {
    const now = 1_800_000_000_000;
    const session = createSessionToken(now, 'settings-session');
    const grant = createSettingsGrantToken(session, now + 1_000);
    assert.equal(verifySettingsGrantToken(grant, session, now + 1_001), true);
    assert.equal(verifySettingsGrantToken(grant, session, session.expiresAt), false);
    assert.equal(verifySettingsGrantToken(grant, createSessionToken(now, 'another-session'), now + 1_001), false);
    assert.equal(verifySettingsGrantToken(`${grant}x`, session, now + 1_001), false);
  });
});

test('PIN login accepts the correct PIN, rejects an incorrect PIN, and issues a secure cookie', async () => {
  await withAuthEnvironment(async () => {
    const login = require('../api/pin-auth');
    const sessionHandler = require('../api/session');
    const wrongResponse = createResponse();
    await login({
      method: 'POST',
      body: { pin: '0000000000000000' },
      headers: {},
    }, wrongResponse);
    assert.equal(wrongResponse.status, 401);
    assert.equal(wrongResponse.body.includes(TEST_PIN), false);

    const loginResponse = createResponse();
    await login({
      method: 'POST',
      body: { pin: TEST_PIN },
      headers: {},
    }, loginResponse);
    assert.equal(loginResponse.status, 200);
    assert.equal(loginResponse.json().authenticated, true);
    assert.equal(loginResponse.body.includes(TEST_PIN), false);
    const cookie = loginResponse.headers['set-cookie'];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=7200/);

    const sessionResponse = createResponse();
    await sessionHandler({
      method: 'GET',
      headers: { cookie: cookie.split(';')[0] },
    }, sessionResponse);
    assert.equal(sessionResponse.status, 200);
    assert.equal(sessionResponse.json().authenticated, true);
  });
});

test('Vercel login works without Redis or external session storage', async () => {
  await withAuthEnvironment(async () => {
    process.env.VERCEL = '1';
    const login = require('../api/pin-auth');
    const response = createResponse();
    await login({
      method: 'POST',
      body: { pin: TEST_PIN },
      headers: {},
    }, response);
    assert.equal(response.status, 200);
    assert.equal(response.json().authenticated, true);
  });
});

test('logout clears the browser cookie while signed tokens remain valid until expiry', async () => {
  await withAuthEnvironment(async () => {
    const login = require('../api/pin-auth');
    const sessionHandler = require('../api/session');
    const logout = require('../api/logout');
    const loginResponse = createResponse();
    await login({
      method: 'POST',
      body: { pin: TEST_PIN },
      headers: {},
    }, loginResponse);
    const cookie = loginResponse.headers['set-cookie'].split(';')[0];

    const logoutResponse = createResponse();
    await logout({ method: 'POST', headers: { cookie } }, logoutResponse);
    assert.equal(logoutResponse.status, 200);
    assert.match(logoutResponse.headers['set-cookie'], /Max-Age=0/);
    assert.match(logoutResponse.headers['set-cookie'], /HttpOnly/);
    assert.match(logoutResponse.headers['set-cookie'], /Secure/);

    const clearedCookieResponse = createResponse();
    await sessionHandler({ method: 'GET', headers: {} }, clearedCookieResponse);
    assert.equal(clearedCookieResponse.status, 200);
    assert.equal(clearedCookieResponse.json().authenticated, false);

    const copiedTokenResponse = createResponse();
    await sessionHandler({ method: 'GET', headers: { cookie } }, copiedTokenResponse);
    assert.equal(copiedTokenResponse.status, 200);
    assert.equal(copiedTokenResponse.json().authenticated, true);
  });
});

test('expired sessions cannot access payment APIs', async () => {
  await withAuthEnvironment(async () => {
    const getRecord = require('../api/get-record');
    const expired = createSessionToken(Date.now() - SESSION_TTL_MS - 1);
    const response = createResponse();
    await getRecord({
      method: 'GET',
      query: { type: 'list' },
      headers: { cookie: `${COOKIE_NAME}=${expired.token}` },
    }, response);
    assert.equal(response.status, 401);
    assert.equal(response.json().requiresAuth, true);
  });
});

test('payment and preset APIs reject requests without a main session', async () => {
  await withAuthEnvironment(async () => {
    const handlers = [
      [require('../api/get-record'), { method: 'GET', query: { type: 'list' } }],
      [require('../api/get-presets'), { method: 'GET' }],
      [require('../api/save-preset'), { method: 'POST', body: {} }],
    ];
    for (const [handler, request] of handlers) {
      const response = createResponse();
      await handler({ ...request, headers: {} }, response);
      assert.equal(response.status, 401);
      assert.equal(response.json().requiresAuth, true);
    }
  });
});

test('Vercel settings PIN verification issues a signed grant and protects preset updates', async () => {
  await withAuthEnvironment(async () => {
    process.env.VERCEL = '1';
    const settingsAuth = require('../api/settings-auth');
    const savePreset = require('../api/save-preset');
    const session = createSessionToken();
    const cookie = `${COOKIE_NAME}=${session.token}`;

    const anonymousResponse = createResponse();
    await settingsAuth({
      method: 'POST',
      body: { pin: TEST_PIN },
      headers: {},
    }, anonymousResponse);
    assert.equal(anonymousResponse.status, 401);

    const incorrectResponse = createResponse();
    await settingsAuth({
      method: 'POST',
      body: { pin: '0000000000000000' },
      headers: { cookie },
    }, incorrectResponse);
    assert.equal(incorrectResponse.status, 401);

    const correctResponse = createResponse();
    await settingsAuth({
      method: 'POST',
      body: { pin: TEST_PIN },
      headers: { cookie },
    }, correctResponse);
    assert.equal(correctResponse.status, 200);
    assert.equal(correctResponse.json().authorized, true);
    assert.equal(correctResponse.body.includes(TEST_PIN), false);
    const grant = correctResponse.json().settingsAuthorization;
    assert.equal(typeof grant, 'string');
    assert.equal(verifySettingsGrantToken(grant, session), true);

    const noGrantResponse = createResponse();
    await savePreset({
      method: 'POST',
      body: {},
      headers: { cookie },
    }, noGrantResponse);
    assert.equal(noGrantResponse.status, 403);
    assert.equal(noGrantResponse.json().requiresSettingsAuth, true);

    const invalidGrantResponse = createResponse();
    await savePreset({
      method: 'POST',
      body: {},
      headers: { cookie, 'x-settings-authorization': 'invalid' },
    }, invalidGrantResponse);
    assert.equal(invalidGrantResponse.status, 403);

    assert.equal(await requireSettingsGrant({
      headers: { 'x-settings-authorization': grant },
    }, createResponse(), session), true);
  });
});
