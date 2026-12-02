const { sendJson } = require('../lib/chequeAuth');

module.exports = async function handler(req, res) {
  sendJson(res, 410, { error: 'Main application PIN login is disabled.' });
};
