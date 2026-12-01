const { clearSessionCookie, sendJson } = require('../lib/chequeAuth');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  res.setHeader('Set-Cookie', clearSessionCookie());
  sendJson(res, 200, { loggedOut: true });
};
