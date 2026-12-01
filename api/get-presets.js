// api/get-presets.js
// Returns saved presets from presets.json
const fs = require('node:fs');
const path = require('node:path');
const { requireSession, sendJson } = require('../lib/chequeAuth');
const { applySecurityHeaders } = require('../lib/security');

const PRESETS_FILE = path.join(__dirname, '..', 'presets.json');

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const session = await requireSession(req, res);
  if (!session) return;

  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  let presets = {};
  if (fs.existsSync(PRESETS_FILE)) {
    try {
      presets = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
    } catch (_) {}
  }

  sendJson(res, 200, { success: true, presets });
};

