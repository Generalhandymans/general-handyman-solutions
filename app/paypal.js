'use strict';
// ---------- v131: PayPal Invoicing API client ----------
// Gabriel's rule (2026-12-24): every invoice lives in the GHS system and
// PayPal is a payment rail CONNECTED to it — never a loose pocket of
// hand-made links. This module is the ONLY place that talks to the
// PayPal API. Credentials come from server env vars ONLY:
//   PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID
//   PAYPAL_ENV = 'sandbox' switches to the sandbox API (default: live).
// Nothing is hardcoded and nothing is committed. When the env vars are
// absent, paypalConfigured() is false and every API feature degrades
// gracefully — the manual payment-link field on the invoice keeps
// working exactly as before.
const PAYPAL_BASE = process.env.PAYPAL_ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';

function paypalConfigured() {
  return !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);
}
function paypalWebhookConfigured() {
  return paypalConfigured() && !!process.env.PAYPAL_WEBHOOK_ID;
}

let _tokenCache = { token: '', expiresAt: 0 };
async function paypalAccessToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt - 30000) return _tokenCache.token;
  if (!paypalConfigured()) throw new Error('PayPal API is not configured on the server (PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET missing)');
  const basic = Buffer.from(process.env.PAYPAL_CLIENT_ID + ':' + process.env.PAYPAL_CLIENT_SECRET).toString('base64');
  const r = await fetch(PAYPAL_BASE + '/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15000)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('PayPal OAuth failed (' + r.status + '): ' + (d.error_description || d.error || 'unknown'));
  _tokenCache = { token: d.access_token, expiresAt: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return _tokenCache.token;
}

async function paypalApi(method, pathName, body) {
  const token = await paypalAccessToken();
  const r = await fetch(PAYPAL_BASE + pathName, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (d && d.details && d.details[0] && d.details[0].description) || (d && d.message) || ('HTTP ' + r.status);
    throw new Error('PayPal API ' + method + ' ' + pathName + ' failed: ' + msg);
  }
  return d;
}

// Build the PayPal draft-invoice payload from a GHS invoice record.
// Amounts ride the GHS invoice's OWN normalized items/total — the
// PayPal invoice is a mirror, never a second source of truth.
function paypalInvoicePayload(inv) {
  const items = (inv.items || []).map(it => ({
    name: String(it.description || 'Work').slice(0, 120),
    quantity: String(it.qty || 1),
    unit_amount: { currency_code: 'USD', value: Number(it.unitPrice || 0).toFixed(2) }
  }));
  const payload = {
    detail: {
      invoice_number: String(inv.paypalNumber || '').slice(0, 25) || undefined,
      reference: String(inv.id || ''),
      invoice_date: new Date().toISOString().slice(0, 10),
      currency_code: 'USD',
      note: String(inv.notes || '').slice(0, 1000) || undefined,
      terms_and_conditions: 'Payment due on receipt. General Handyman Solutions — Fairfield, CA.'
    },
    invoicer: { business_name: 'General Handyman Solutions' },
    primary_recipients: [{
      billing_info: {
        name: { given_name: String(inv.customerName || 'Customer').slice(0, 140) },
        email_address: String(inv.customerEmail || '')
      }
    }],
    items,
    configuration: { partial_payment: { allow_partial_payment: false }, allow_tip: false }
  };
  if ((Number(inv.discount) || 0) > 0) {
    payload.amount = { breakdown: { discount: { invoice_discount: { amount: { currency_code: 'USD', value: Number(inv.discount).toFixed(2) } } } } };
  }
  return payload;
}

// Create + send a PayPal invoice for a GHS invoice record. Returns the
// registry facts the system stores verbatim (exact mirror): PayPal
// invoice id, PayPal invoice number, status, payer-view link, amount.
async function paypalCreateAndSendInvoice(inv) {
  if (!inv.customerEmail) throw new Error('the invoice has no customer email — PayPal needs a recipient');
  const draft = await paypalApi('POST', '/v2/invoicing/invoices', paypalInvoicePayload(inv));
  const paypalId = draft && (draft.id || (draft.href || '').split('/').pop());
  if (!paypalId) throw new Error('PayPal did not return an invoice id');
  await paypalApi('POST', '/v2/invoicing/invoices/' + encodeURIComponent(paypalId) + '/send', { send_to_invoicer: false });
  const full = await paypalGetInvoice(paypalId);
  return full;
}

// Fetch one PayPal invoice and flatten it into registry fields.
async function paypalGetInvoice(paypalId) {
  const d = await paypalApi('GET', '/v2/invoicing/invoices/' + encodeURIComponent(paypalId));
  const links = Array.isArray(d.links) ? d.links : [];
  const payer = links.find(l => l.rel === 'payer-view') || links.find(l => l.rel === 'self');
  const recipient = (d.primary_recipients && d.primary_recipients[0] && d.primary_recipients[0].billing_info) || {};
  const amt = (d.amount && d.amount.value) || (d.due_amount && d.due_amount.value) || '';
  return {
    paypalInvoiceId: d.id || paypalId,
    paypalNumber: (d.detail && d.detail.invoice_number) || '',
    paypalStatus: d.status || '',
    paypalLink: payer ? payer.href : '',
    paypalAmount: amt === '' ? null : Number(amt),
    paypalRecipientEmail: recipient.email_address || '',
    raw: d
  };
}

// Verify a webhook delivery with PayPal (the only trustworthy check —
// the headers alone are never trusted). Requires PAYPAL_WEBHOOK_ID.
async function paypalVerifyWebhook(headers, rawBody) {
  if (!paypalWebhookConfigured()) return false;
  let event;
  try { event = JSON.parse(rawBody); } catch (e) { return false; }
  const d = await paypalApi('POST', '/v1/notifications/verify-webhook-signature', {
    auth_algo: headers['paypal-auth-algo'] || '',
    cert_url: headers['paypal-cert-url'] || '',
    transmission_id: headers['paypal-transmission-id'] || '',
    transmission_sig: headers['paypal-transmission-sig'] || '',
    transmission_time: headers['paypal-transmission-time'] || '',
    webhook_id: process.env.PAYPAL_WEBHOOK_ID,
    webhook_event: event
  });
  return !!(d && d.verification_status === 'SUCCESS');
}

module.exports = { paypalConfigured, paypalWebhookConfigured, paypalCreateAndSendInvoice, paypalGetInvoice, paypalVerifyWebhook, PAYPAL_BASE };
