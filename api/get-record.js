// api/get-record.js
// Fetches minimized records, vendor payments, expenses, or recent payments list from Zoho Books for IRSCL
const { apiRequest, getStoredTokens, getAccessToken, ORG_ID } = require('../lib/zohoAuth');
const { numberToWords, formatDateDigits, formatAmount } = require('../lib/words');
const { isAcPayeeOnly } = require('../lib/paymentFields');
const { requireSession, requireSettingsGrant, sendJson } = require('../lib/chequeAuth');
const { applySecurityHeaders, validateOrgId, validateRecordId } = require('../lib/security');
const url = require('node:url');

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const query = req.query || url.parse(req.url, true).query || {};

  // Authorization check route (requires authenticated app session)
  if (query.check === '1' || query.check === 'true' || query.check_auth === 'true' || query.type === 'auth_status') {
    const tokens = getStoredTokens();
    let authorized = !!(tokens && tokens.refresh_token);
    let error = null;
    if (query.test === 'true' && authorized) {
      try {
        await getAccessToken();
      } catch (err) {
        authorized = false;
        error = 'Zoho authorization verification failed.';
      }
    }
    sendJson(res, 200, {
      authorized,
      error,
      orgId: ORG_ID,
      orgName: 'IRSCL',
      hasRefreshToken: !!(tokens && tokens.refresh_token),
    });
    return;
  }

  let type = query.type;
  if (!type) {
    if (query.purchaseorder_id || query.purchaseorderID || query.po_id || query.poId) type = 'purchaseorder';
    else if (query.bill_id || query.billId || query.billID) type = 'bill';
    else if (query.expense_id || query.expenseId || query.expenseID) type = 'expense';
    else type = 'vendorpayment';
  }

  const rawId = query.id || query.payment_id || query.paymentID || query.paymentId ||
                query.record_id || query.recordId || query.bill_payment_id ||
                query.purchaseorder_id || query.purchaseorderID || query.po_id || query.poId ||
                query.bill_id || query.billId || query.billID ||
                query.expense_id || query.expenseId || query.expenseID;

  let orgId = String(query.organization_id || query.organizationID || query.orgId || query.org_id || ORG_ID).trim();
  if (!validateOrgId(orgId) || orgId === '933829154' || orgId.startsWith('935')) {
    orgId = ORG_ID;
  }

  try {
    // Organizations list (minimized fields, PIN-locked)
    if (type === 'organizations' || type === 'orgs') {
      const session = await requireSession(req, res);
      if (!session) return;
      if (!requireSettingsGrant(req, res, session)) return;

      const apiRes = await apiRequest('GET', '/organizations', null, orgId);
      const rawOrgs = (apiRes.data && apiRes.data.organizations) || [];
      const organizations = rawOrgs.map(o => ({
        organization_id: String(o.organization_id || ''),
        name: String(o.name || ''),
        is_default_org: Boolean(o.is_default_org),
      }));
      sendJson(res, 200, { organizations });
      return;
    }

    // Recent payments list (minimized projection, PIN-locked)
    if (type === 'list') {
      const session = await requireSession(req, res);
      if (!session) return;
      if (!requireSettingsGrant(req, res, session)) return;

      const apiRes = await apiRequest('GET', '/vendorpayments?per_page=50&sort_column=date&sort_order=D', null, orgId);
      if (apiRes.status >= 400) {
        sendJson(res, 200, { success: false, error: 'Failed to load payments from Zoho Books.' });
        return;
      }
      const rawPayments = (apiRes.data && apiRes.data.vendorpayments) || [];
      const payments = rawPayments.map(p => ({
        payment_id: String(p.payment_id || ''),
        payment_number: String(p.payment_number || ''),
        vendor_name: String(p.vendor_name || ''),
        date: String(p.date || ''),
        amount: Number(p.amount) || 0,
      }));
      sendJson(res, 200, { success: true, payments });
      return;
    }

    if (!rawId) {
      sendJson(res, 400, { error: 'Missing Record ID.' });
      return;
    }

    const id = String(rawId).trim();
    if (!validateRecordId(id)) {
      sendJson(res, 400, { error: 'Invalid Record ID format.' });
      return;
    }

    // Single vendorpayment / cheque / voucher
    if (type === 'vendorpayment' || type === 'cheque' || type === 'voucher') {
      const apiRes = await apiRequest('GET', `/vendorpayments/${encodeURIComponent(id)}`, null, orgId);
      if (apiRes.status >= 400) {
        throw new Error(`Zoho API status ${apiRes.status}`);
      }
      const p = (apiRes.data && apiRes.data.vendorpayment) || {};

      const customFields = p.custom_fields || [];
      let printBank = '';
      for (const cf of customFields) {
        if (cf.label === 'Print Bank Name' || cf.api_name === 'cf_print_bank_name') {
          printBank = cf.value_formatted || cf.value || '';
        }
      }
      if (!printBank) {
        printBank = p.paid_through_account_name || '';
      }

      const payeeName = p.vendor_name || p.paid_to || '—';
      const amount = Number(p.amount) || 0;
      const dateDigits = formatDateDigits(p.date);
      const amountInWords = numberToWords(amount);
      const amountFormatted = formatAmount(amount);
      const acPayeeOnly = isAcPayeeOnly(customFields);

      const poNum = query.po_number || query.purchaseorder_number || query.po;
      const safePo = poNum ? String(poNum).replace(/[^\w.-]/g, '').slice(0, 40) : '';
      const refNum = safePo ? `${p.reference_number || ''} (PO: ${safePo})`.trim() : (p.reference_number || '');

      sendJson(res, 200, {
        success: true,
        type: 'vendorpayment',
        paymentId: p.payment_id,
        paymentNumber: p.payment_number,
        date: p.date,
        dateDigits,
        payeeName,
        amount,
        amountFormatted,
        amountInWords,
        bankName: printBank,
        isAcPayeeOnly: acPayeeOnly,
        currencySymbol: p.currency_symbol || 'Rs',
        referenceNumber: refNum,
        description: p.description || '',
      });
      return;
    }

    // Purchase Order
    if (type === 'purchaseorder' || type === 'po') {
      const apiRes = await apiRequest('GET', `/purchaseorders/${encodeURIComponent(id)}`, null, orgId);
      if (apiRes.status >= 400) {
        throw new Error(`Zoho API status ${apiRes.status}`);
      }
      const po = (apiRes.data && apiRes.data.purchaseorder) || {};
      const payeeName = po.vendor_name || '—';
      const amount = Number(po.total) || 0;
      const dateDigits = formatDateDigits(po.date);
      const amountInWords = numberToWords(amount);
      const amountFormatted = formatAmount(amount);

      sendJson(res, 200, {
        success: true,
        type: 'purchaseorder',
        poId: po.purchaseorder_id,
        poNumber: po.purchaseorder_number,
        date: po.date,
        dateDigits,
        payeeName,
        amount,
        amountFormatted,
        amountInWords,
        bankName: 'Commercial Bank',
        currencySymbol: po.currency_symbol || 'Rs',
        referenceNumber: po.purchaseorder_number || po.reference_number || '',
        description: `PO #${po.purchaseorder_number || ''}`,
      });
      return;
    }

    // Bill
    if (type === 'bill') {
      const apiRes = await apiRequest('GET', `/bills/${encodeURIComponent(id)}`, null, orgId);
      if (apiRes.status >= 400) {
        throw new Error(`Zoho API status ${apiRes.status}`);
      }
      const b = (apiRes.data && apiRes.data.bill) || {};
      const payeeName = b.vendor_name || '—';
      const amount = Number(b.total) || 0;
      const dateDigits = formatDateDigits(b.date);
      const amountInWords = numberToWords(amount);
      const amountFormatted = formatAmount(amount);

      sendJson(res, 200, {
        success: true,
        type: 'bill',
        billId: b.bill_id,
        billNumber: b.bill_number,
        date: b.date,
        dateDigits,
        payeeName,
        amount,
        amountFormatted,
        amountInWords,
        bankName: 'Commercial Bank',
        currencySymbol: b.currency_symbol || 'Rs',
        referenceNumber: b.bill_number || b.reference_number || '',
        description: `Bill #${b.bill_number || ''}`,
      });
      return;
    }

    // Expense
    if (type === 'expense') {
      const apiRes = await apiRequest('GET', `/expenses/${encodeURIComponent(id)}`, null, orgId);
      if (apiRes.status >= 400) {
        throw new Error(`Zoho API status ${apiRes.status}`);
      }
      const exp = (apiRes.data && apiRes.data.expense) || {};
      const payeeName = exp.vendor_name || exp.paid_to || '—';
      const amount = Number(exp.total || exp.amount) || 0;
      const dateDigits = formatDateDigits(exp.date);
      const amountInWords = numberToWords(amount);
      const amountFormatted = formatAmount(amount);

      sendJson(res, 200, {
        success: true,
        type: 'expense',
        expenseId: exp.expense_id,
        expenseNumber: exp.expense_number || '',
        date: exp.date,
        dateDigits,
        payeeName,
        amount,
        amountFormatted,
        amountInWords,
        bankName: exp.paid_through_account_name || '',
        currencySymbol: exp.currency_symbol || 'Rs',
        referenceNumber: exp.reference_number || '',
        description: exp.description || '',
      });
      return;
    }

    sendJson(res, 400, { error: 'Unsupported record type.' });
  } catch (err) {
    console.error('[get-record] error:', err && err.message ? err.message : err);
    const isAuthError = err && (
      err.code === 'NOT_AUTHORIZED' ||
      String(err.message || '').includes('invalid_token') ||
      String(err.message || '').includes('invalid_code')
    );
    sendJson(res, 500, {
      success: false,
      error: isAuthError ? 'Zoho authorization required.' : 'Failed to fetch record from Zoho Books.',
      isAuthError,
    });
  }
};
