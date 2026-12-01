// api/save-preset.js
// Saves bank calibration presets permanently to presets.json
const fs = require('node:fs');
const path = require('node:path');
const {
  readJsonBody,
  requireSession,
  requireSettingsGrant,
  sendJson,
} = require('../lib/chequeAuth');

const PRESETS_FILE = path.join(__dirname, '..', 'presets.json');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  const session = await requireSession(req, res);
  if (!session) return;

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  if (!await requireSettingsGrant(req, res, session)) return;

  try {
    const data = await readJsonBody(req);
    const bank = typeof data.bank === 'string' && data.bank ? data.bank : 'commercial';
    const config = data.config && typeof data.config === 'object' && !Array.isArray(data.config)
      ? data.config
      : {};

    let currentPresets = {};
    if (fs.existsSync(PRESETS_FILE)) {
      try {
        currentPresets = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
      } catch (_) {}
    }

    currentPresets[bank] = config;
    currentPresets._lastSaved = new Date().toISOString();

    fs.writeFileSync(PRESETS_FILE, JSON.stringify(currentPresets, null, 2), 'utf8');
    sendJson(res, 200, {
      success: true,
      message: `Preset for ${bank} saved permanently.`,
      presets: currentPresets,
    });
  } catch (err) {
    sendJson(res, 400, { error: err.message });
  }
};

