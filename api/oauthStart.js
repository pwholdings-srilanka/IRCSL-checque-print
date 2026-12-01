// api/oauthStart.js
const { ACCOUNTS_URL, CLIENT_ID } = require('../lib/zohoAuth');
const { requireSession } = require('../lib/chequeAuth');
const {
  applySecurityHeaders,
  createOAuthState,
  escapeHtml,
  getValidatedOriginBase,
  sanitizeReturnUrl,
} = require('../lib/security');
const url = require('node:url');

const ZOHO_READ_SCOPES = [
  'ZohoBooks.vendorpayments.READ',
  'ZohoBooks.bills.READ',
  'ZohoBooks.purchaseorders.READ',
  'ZohoBooks.expenses.READ',
  'ZohoBooks.settings.READ',
].join(',');

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');

  const session = await requireSession(req, res);
  if (!session) return;

  const query = req.query || url.parse(req.url, true).query || {};
  const baseOrigin = getValidatedOriginBase(req);
  const redirectUri = query.redirect_uri === 'root' || query.redirect_uri === '/'
    ? `${baseOrigin}/`
    : `${baseOrigin}/api/oauthCallback`;

  const clientId = process.env.ZOHO_CLIENT_ID || CLIENT_ID;
  if (!clientId) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h3>Error: Client ID is missing</h3><p>Configure <code>ZOHO_CLIENT_ID</code> on the server.</p>');
    return;
  }

  let state;
  try {
    state = createOAuthState(session, sanitizeReturnUrl(query.returnTo || query.state || '/'));
  } catch (err) {
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h3>OAuth Unavailable</h3><p>${escapeHtml(err.message)}</p>`);
    return;
  }

  const authUrl =
    `${ACCOUNTS_URL}/oauth/v2/auth?` +
    `scope=${encodeURIComponent(ZOHO_READ_SCOPES)}&` +
    `client_id=${encodeURIComponent(clientId)}&` +
    `response_type=code&` +
    `redirect_uri=${encodeURIComponent(redirectUri)}&` +
    `access_type=offline&` +
    `prompt=consent&` +
    `state=${encodeURIComponent(state)}`;

  res.writeHead(302, { Location: authUrl });
  res.end();
};
