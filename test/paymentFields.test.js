const { test } = require('node:test');
const assert = require('node:assert');
const { isAcPayeeOnly } = require('../lib/paymentFields');

test('isAcPayeeOnly recognizes the Zoho A/C Payee custom field', () => {
  assert.strictEqual(isAcPayeeOnly([
    { label: 'A/C Payee', value: 'A/C Payee' },
  ]), true);
  assert.strictEqual(isAcPayeeOnly([
    { api_name: 'cf_ac_payee', value: true },
  ]), true);
});

test('isAcPayeeOnly stays false when the field is absent or not selected', () => {
  assert.strictEqual(isAcPayeeOnly([]), false);
  assert.strictEqual(isAcPayeeOnly([
    { label: 'A/C Payee', value: 'No' },
  ]), false);
  assert.strictEqual(isAcPayeeOnly(null), false);
});
