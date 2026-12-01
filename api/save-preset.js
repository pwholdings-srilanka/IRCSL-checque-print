// api/save-preset.js
// Saves validated bank calibration presets permanently to presets.json
const fs = require('node:fs');
const path = require('node:path');
const {
  readJsonBody,
  requireSession,
  requireSettingsGrant,
  sendJson,
} = require('../lib/chequeAuth');
const { applySecurityHeaders, validatePresetPayload } = require('../lib/security');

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

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  if (!await requireSettingsGrant(req, res, session)) return;

  try {
    const raw = await readJsonBody(req);
    const { bank, config } = validatePresetPayload(raw);

    let currentPresets = {};
    if (fs.existsSync(PRESETS_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          currentPresets = parsed;
        }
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
    const isReadOnly = err && (err.code === 'EROFS' || err.code === 'EACCES');
    sendJson(res, isReadOnly ? 500 : 400, {
      error: isReadOnly ? 'Server filesystem is read-only; presets cannot be persisted on this host.' : err.message,
    });
  }
};
