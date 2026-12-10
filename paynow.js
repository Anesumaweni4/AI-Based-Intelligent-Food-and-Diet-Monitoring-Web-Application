// EcoCash payments through Paynow (https://www.paynow.co.zw).
//
// Follows the message format of Paynow's official Node library (paynow on npm,
// v2.2.2), using Node's own fetch and crypto instead of adding packages:
//  - requests and replies are URL-encoded forms;
//  - every message carries a "hash": SHA-512 of all its values in order
//    (except the hash itself) followed by the integration key, in upper-case hex.
//
// Settings (environment variables, typed on the server, never in the code):
//   PAYNOW_INTEGRATION_ID    from the Paynow merchant account
//   PAYNOW_INTEGRATION_KEY   from the Paynow merchant account (keep secret)
//   PAYNOW_AUTH_EMAIL        optional; in Paynow's test mode this must be the
//                            email of the Paynow merchant account
//   APP_BASE_URL             the site's https address, for Paynow's result call
const crypto = require('crypto');

const PAYNOW_BASE_URL = (process.env.PAYNOW_BASE_URL || 'https://www.paynow.co.zw').replace(/\/+$/, '');
const MOBILE_URL = `${PAYNOW_BASE_URL}/interface/remotetransaction`;
const REQUEST_TIMEOUT_MS = 20000;

// Paynow statuses that mean the money has been received.
const PAID_STATUSES = new Set(['paid', 'awaiting delivery', 'delivered']);
// Statuses that mean it will never be paid.
const FAILED_STATUSES = new Set(['cancelled', 'failed', 'disputed', 'refunded']);

function settings() {
  return {
    id: String(process.env.PAYNOW_INTEGRATION_ID || '').trim(),
    key: String(process.env.PAYNOW_INTEGRATION_KEY || '').trim(),
    authEmail: String(process.env.PAYNOW_AUTH_EMAIL || '').trim()
  };
}

function isConfigured() {
  const { id, key } = settings();
  return Boolean(id && key);
}

function makeHash(values, key) {
  let text = '';
  for (const [name, value] of values) {
    if (name.toLowerCase() !== 'hash') text += value;
  }
  text += key.toLowerCase();
  return crypto.createHash('sha512').update(text, 'utf8').digest('hex').toUpperCase();
}

function hashesMatch(expected, received) {
  const a = Buffer.from(String(expected || ''));
  const b = Buffer.from(String(received || '').toUpperCase());
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

// Parses a Paynow reply or result message and checks its hash.
// Returns a plain object with lower-case keys, or throws.
function parseSigned(body) {
  const params = new URLSearchParams(String(body || ''));
  const entries = Array.from(params.entries());
  const values = Object.fromEntries(entries.map(([name, value]) => [name.toLowerCase(), value]));
  if (!values.status) throw new Error('Paynow sent an empty reply.');
  // Error replies are not signed.
  if (values.status.toLowerCase() === 'error') return values;
  const { key } = settings();
  if (!hashesMatch(makeHash(entries, key), values.hash)) {
    throw new Error('Paynow reply failed the security check.');
  }
  return values;
}

async function postForm(url, entries) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: entries ? new URLSearchParams(entries).toString() : '',
      signal: controller.signal
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Paynow answered with HTTP ${response.status}.`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

// Zimbabwe EcoCash numbers are Econet lines: 077 or 078, ten digits.
// Accepts 0771234567, 771234567, +263771234567 or 263 77 123 4567.
function normaliseEcocashNumber(value) {
  const digits = String(value || '').replace(/[\s()-]/g, '').replace(/^\+/, '');
  let local = digits;
  if (/^263\d{9}$/.test(digits)) local = `0${digits.slice(3)}`;
  else if (/^7\d{8}$/.test(digits)) local = `0${digits}`;
  return /^07[78]\d{7}$/.test(local) ? local : null;
}

// Asks Paynow to send the EcoCash PIN prompt to the customer's phone.
// Returns { pollUrl, instructions } or throws with a message for the customer.
async function startEcocashPayment({ reference, amount, phone, email, resultUrl, returnUrl, description }) {
  const { id, key, authEmail } = settings();
  if (!id || !key) throw new Error('EcoCash payments are not set up yet.');
  const payerEmail = authEmail || email;
  if (!payerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail)) {
    throw new Error('EcoCash payments are not set up yet.');
  }
  // Values are kept free of spaces and symbols so they read the same on both sides.
  const entries = [
    ['resulturl', resultUrl],
    ['returnurl', returnUrl],
    ['reference', reference],
    ['amount', Number(amount).toFixed(2)],
    ['id', id],
    ['additionalinfo', String(description || reference).replace(/[^A-Za-z0-9._-]/g, '-')],
    ['authemail', payerEmail],
    ['phone', phone],
    ['method', 'ecocash'],
    ['status', 'Message']
  ];
  entries.push(['hash', makeHash(entries, key)]);
  const reply = parseSigned(await postForm(MOBILE_URL, entries));
  if (reply.status.toLowerCase() !== 'ok') {
    const error = new Error(reply.error || 'EcoCash could not start the payment. Please try again.');
    error.fromPaynow = true;
    throw error;
  }
  if (!reply.pollurl || !/^https?:\/\//i.test(reply.pollurl)) {
    throw new Error('Paynow did not return a payment status link.');
  }
  return { pollUrl: reply.pollurl, instructions: reply.instructions || '' };
}

// Reads the current state of a payment from its poll link.
function describeStatus(values) {
  const status = String(values.status || '').toLowerCase();
  return {
    status,
    paid: PAID_STATUSES.has(status),
    failed: FAILED_STATUSES.has(status) || status === 'error',
    amount: values.amount !== undefined ? Number(values.amount) : null,
    reference: values.reference || '',
    paynowReference: values.paynowreference || '',
    pollUrl: values.pollurl || ''
  };
}

async function checkPayment(pollUrl) {
  if (!isPaynowUrl(pollUrl)) throw new Error('Unexpected payment status link.');
  return describeStatus(parseSigned(await postForm(pollUrl)));
}

// The result message Paynow posts to our server when the status changes.
function readResultMessage(rawBody) {
  return describeStatus(parseSigned(rawBody));
}

// Only ever contact Paynow itself with the stored link.
function isPaynowUrl(value) {
  try {
    const url = new URL(String(value));
    const base = new URL(PAYNOW_BASE_URL);
    return url.protocol === base.protocol && url.host === base.host;
  } catch (error) {
    return false;
  }
}

module.exports = {
  isConfigured,
  normaliseEcocashNumber,
  startEcocashPayment,
  checkPayment,
  readResultMessage,
  makeHash
};
