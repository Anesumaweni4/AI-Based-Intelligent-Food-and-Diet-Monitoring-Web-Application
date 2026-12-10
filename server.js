const express = require('express');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { initializeDatabase, get, all, run, withTransaction, replaceMenuSchedule } = require('./db');
const { hashPassword, verifyPassword, passwordNeedsRehash } = require('./passwords');
const { getNutrition, GOALS, MEAL_SLOTS, BODY_GOALS } = require('./diet-model');
const dietService = require('./diet-service');
const { applyMenuImages } = require('./menu-images');
const reminders = require('./reminders');
const delivery = require('./delivery');
const paynow = require('./paynow');

const app = express();
app.disable('x-powered-by');

// Browser security headers. The policy only limits framing, plugins, <base> and
// form targets, so the pages' own scripts, fonts and map tiles keep working.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  }
  next();
});
// Trust the reverse proxy in front of the app so req.ip is the visitor's
// address (used by the login lockout and rate limits). On a VPS behind Nginx
// set TRUST_PROXY=loopback; on Render one proxy hop is trusted automatically.
// Locally nothing is trusted.
const TRUST_PROXY = String(process.env.TRUST_PROXY || '').trim();
if (TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);
else if (process.env.RENDER) app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
// On a VPS set HOST=127.0.0.1 so only Nginx can reach the app directly.
const HOST = String(process.env.HOST || '').trim() || '0.0.0.0';
const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ADMIN_SESSION_COOKIE = 'foodieAdminSession';
const ACCOUNT_SESSION_COOKIE = 'foodieAccountSession';
const ADMIN_SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const FITBIT_STATE_COOKIE = 'fitbitOAuthState';
const FITBIT_OAUTH_STATE_DURATION_MS = 10 * 60 * 1000;
const fitbitRefreshRequests = new Map();
const PASSWORD_RESET_DURATION_MS = 60 * 60 * 1000;
const passwordResetRequests = new Map();
const CLIENT_FEEDBACK_CATEGORIES = new Set(['food', 'order', 'service', 'website', 'other']);
const CLIENT_FEEDBACK_STATUSES = new Set(['new', 'reviewing', 'resolved']);
const MAX_CLIENT_FEEDBACK_PHOTO_SIZE = 5 * 1024 * 1024;

if (SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters long.');
}
// Production safety checks: without a fixed secret every restart would log
// everyone out, and without HTTPS location, push reminders and secure cookies fail.
if (process.env.NODE_ENV === 'production') {
  if (!process.env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET must be set in production so sessions survive restarts.');
  }
  if (!process.env.RENDER && !/^https:\/\//i.test(String(process.env.APP_BASE_URL || ''))) {
    throw new Error('APP_BASE_URL must be set to the https:// address of the site in production.');
  }
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidEmail(email) {
  return email.length <= 255 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getFitbitConfig() {
  const clientId = process.env.FITBIT_CLIENT_ID;
  const clientSecret = process.env.FITBIT_CLIENT_SECRET;
  const redirectUri = process.env.FITBIT_REDIRECT_URI;
  const encryptionSecret = process.env.FITBIT_TOKEN_ENCRYPTION_KEY;
  if (!clientId || !clientSecret || !redirectUri || !encryptionSecret || encryptionSecret.length < 32) {
    return null;
  }

  let redirectUrl;
  try {
    redirectUrl = new URL(redirectUri);
  } catch {
    return null;
  }
  const isLocalHttp = redirectUrl.protocol === 'http:' &&
    ['localhost', '127.0.0.1'].includes(redirectUrl.hostname);
  if (redirectUrl.protocol !== 'https:' && !isLocalHttp) return null;
  if (redirectUrl.username || redirectUrl.password || redirectUrl.hash) return null;

  return {
    clientId,
    clientSecret,
    redirectUri: redirectUrl.toString(),
    encryptionKey: crypto.createHash('sha256').update(encryptionSecret).digest()
  };
}

function encryptFitbitToken(token, encryptionKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64url')).join('.');
}

function decryptFitbitToken(encryptedToken, encryptionKey) {
  const [encodedIv, encodedTag, encodedCiphertext, ...unexpectedParts] = encryptedToken.split('.');
  if (!encodedIv || !encodedTag || !encodedCiphertext || unexpectedParts.length) {
    throw new Error('Stored Fitbit credentials are invalid.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(encodedIv, 'base64url'));
  decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

function createFitbitOAuthState(userId) {
  const payload = Buffer.from(JSON.stringify({
    userId: Number(userId),
    expiresAt: Date.now() + FITBIT_OAUTH_STATE_DURATION_MS,
    nonce: crypto.randomBytes(24).toString('base64url')
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyFitbitOAuthState(state) {
  if (typeof state !== 'string') return null;
  const [payload, providedSignature, ...unexpectedParts] = state.split('.');
  if (!payload || !providedSignature || unexpectedParts.length) return null;
  const expectedSignature = Buffer.from(
    crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url')
  );
  const actualSignature = Buffer.from(providedSignature);
  if (actualSignature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(actualSignature, expectedSignature)) {
    return null;
  }
  try {
    const stateData = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(stateData.userId) || stateData.userId <= 0 ||
        !Number.isFinite(stateData.expiresAt) || stateData.expiresAt <= Date.now() ||
        typeof stateData.nonce !== 'string') {
      return null;
    }
    return stateData;
  } catch {
    return null;
  }
}

function finishFitbitAuthorization(res, result) {
  const destination = `/diet-monitoring.html?fitbit=${encodeURIComponent(result)}`;
  res.type('html').send(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Fitbit connection</title></head><body>' +
    '<p>Fitbit connection finished. Returning to Diet Monitoring…</p>' +
    `<p><a href="${destination}">Continue to Diet Monitoring</a></p>` +
    `<script>window.location.replace(${JSON.stringify(destination)});</script>` +
    '</body></html>'
  );
}

async function requestFitbitToken(config, parameters) {
  const response = await fetch('https://api.fitbit.com/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams(parameters),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const error = new Error(`Fitbit token endpoint returned HTTP ${response.status}.`);
    error.statusCode = response.status;
    throw error;
  }

  const token = await response.json();
  if (typeof token.access_token !== 'string' || typeof token.refresh_token !== 'string' ||
      typeof token.user_id !== 'string' || !Number.isFinite(Number(token.expires_in)) ||
      Number(token.expires_in) <= 0) {
    throw new Error('Fitbit returned an incomplete token response.');
  }
  return token;
}

async function storeFitbitTokens(userId, fitbitUserId, accessToken, refreshToken, expiresIn, config) {
  const expiresAt = Date.now() + Number(expiresIn) * 1000;
  await withTransaction(async (transaction) => {
    const result = await transaction.run(
      `UPDATE fitbit_connections
       SET fitbit_user_id = ?, access_token = ?, refresh_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ?`,
      [
        fitbitUserId,
        encryptFitbitToken(accessToken, config.encryptionKey),
        encryptFitbitToken(refreshToken, config.encryptionKey),
        expiresAt,
        userId
      ]
    );
    if (result.changes === 0) {
      await transaction.run(
        `INSERT INTO fitbit_connections
         (user_id, fitbit_user_id, access_token, refresh_token, token_expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        [
          userId,
          fitbitUserId,
          encryptFitbitToken(accessToken, config.encryptionKey),
          encryptFitbitToken(refreshToken, config.encryptionKey),
          expiresAt
        ]
      );
    }
  });
}

async function refreshFitbitTokens(userId, connection, config) {
  const refreshToken = decryptFitbitToken(connection.refresh_token, config.encryptionKey);
  const token = await requestFitbitToken(config, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken
  });
  await storeFitbitTokens(
    userId,
    token.user_id || connection.fitbit_user_id,
    token.access_token,
    token.refresh_token,
    token.expires_in,
    config
  );
  return token.access_token;
}

async function getFitbitAccessToken(userId, config) {
  const connection = await get(
    'SELECT fitbit_user_id, access_token, refresh_token, token_expires_at FROM fitbit_connections WHERE user_id = ?',
    [userId]
  );
  if (!connection) return null;

  if (Number(connection.token_expires_at) > Date.now() + 60000) {
    return decryptFitbitToken(connection.access_token, config.encryptionKey);
  }

  if (!fitbitRefreshRequests.has(String(userId))) {
    fitbitRefreshRequests.set(
      String(userId),
      refreshFitbitTokens(userId, connection, config).finally(() => fitbitRefreshRequests.delete(String(userId)))
    );
  }
  return fitbitRefreshRequests.get(String(userId));
}

async function fetchFitbitDailyResource(accessToken, resource) {
  const response = await fetch(`https://api.fitbit.com/1/user/-/${resource}/date/today/1d.json`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const error = new Error(`Fitbit data endpoint returned HTTP ${response.status}.`);
    error.statusCode = response.status;
    throw error;
  }
  return response.json();
}

function getPasswordResetBaseUrl() {
  const baseUrl = process.env.APP_BASE_URL;
  if (!baseUrl) return null;

  let appUrl;
  try {
    appUrl = new URL(baseUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(appUrl.protocol) ||
      (process.env.NODE_ENV === 'production' && appUrl.protocol !== 'https:') ||
      appUrl.username || appUrl.password) {
    return null;
  }
  return appUrl.origin;
}

// Sends email through a Google Apps Script web app over HTTPS (see README).
// Useful where outgoing SMTP ports are blocked, e.g. Render's free plan.
function getWebhookMailer(baseUrl) {
  const url = process.env.MAIL_WEBHOOK_URL;
  const secret = process.env.MAIL_WEBHOOK_SECRET;
  if (!url || !secret || !baseUrl) return null;
  try {
    if (new URL(url).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return {
    baseUrl,
    async send({ to, subject, text }) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ secret, to, subject, text, fromName: process.env.MAIL_FROM_NAME || 'THE KITCHEN' }),
        redirect: 'follow',
        signal: AbortSignal.timeout(20000)
      });
      const body = await response.text();
      let result = null;
      try { result = JSON.parse(body); } catch { result = null; }
      if (!response.ok || !result || result.ok !== true) {
        throw new Error(`Mail webhook failed (HTTP ${response.status}): ${(result && result.error) || body.slice(0, 200)}`);
      }
    }
  };
}

function getPasswordResetMailer() {
  const webhook = getWebhookMailer(getPasswordResetBaseUrl());
  if (webhook) return webhook;

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || user;
  const baseUrl = getPasswordResetBaseUrl();
  if (!host || !Number.isInteger(port) || port <= 0 || !user || !pass || !from || !baseUrl) {
    return null;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user, pass }
  });
  return {
    baseUrl,
    send: ({ to, subject, text }) => transporter.sendMail({ from, to, subject, text })
  };
}

function allowPasswordResetRequest(ip) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const previous = passwordResetRequests.get(ip) || [];
  const recent = previous.filter((timestamp) => now - timestamp < windowMs);
  if (recent.length >= 5) {
    passwordResetRequests.set(ip, recent);
    return false;
  }
  recent.push(now);
  passwordResetRequests.set(ip, recent);
  if (passwordResetRequests.size > 10000) {
    for (const [address, timestamps] of passwordResetRequests) {
      if (!timestamps.some((timestamp) => now - timestamp < windowMs)) {
        passwordResetRequests.delete(address);
      }
    }
  }
  return true;
}

// Login brute-force protection: 5 wrong passwords for one username, or 50
// from one address, within 15 minutes blocks further tries for 15 minutes.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES_PER_USERNAME = 5;
const LOGIN_MAX_FAILURES_PER_IP = 50;
const loginFailures = new Map();

function recentLoginFailures(key, now = Date.now()) {
  const recent = (loginFailures.get(key) || []).filter((timestamp) => now - timestamp < LOGIN_WINDOW_MS);
  if (recent.length) loginFailures.set(key, recent); else loginFailures.delete(key);
  return recent;
}

function loginBlockedFor(ip, username) {
  const userFailures = recentLoginFailures(`user:${username.toLowerCase()}`);
  const ipFailures = recentLoginFailures(`ip:${ip}`);
  const blocked = (userFailures.length >= LOGIN_MAX_FAILURES_PER_USERNAME && userFailures) ||
    (ipFailures.length >= LOGIN_MAX_FAILURES_PER_IP && ipFailures);
  if (!blocked) return 0;
  return Math.max(1, Math.ceil((blocked[0] + LOGIN_WINDOW_MS - Date.now()) / 60000));
}

function recordLoginFailure(ip, username) {
  const now = Date.now();
  for (const key of [`user:${username.toLowerCase()}`, `ip:${ip}`]) {
    const recent = recentLoginFailures(key, now);
    recent.push(now);
    loginFailures.set(key, recent);
  }
  if (loginFailures.size > 20000) {
    for (const key of loginFailures.keys()) recentLoginFailures(key, now);
  }
}

function clearLoginFailures(username) {
  loginFailures.delete(`user:${username.toLowerCase()}`);
}

// Order limits stop one student from emptying the stock with unpaid cash
// orders or flooding the kitchen. Each can be changed with an environment
// variable of the same name.
const positiveIntFromEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};
const MAX_PLATES_PER_ITEM = positiveIntFromEnv('MAX_PLATES_PER_ITEM', 10);
const MAX_ACTIVE_CASH_ORDERS = positiveIntFromEnv('MAX_ACTIVE_CASH_ORDERS', 3);
const MAX_ORDERS_PER_10_MINUTES = positiveIntFromEnv('MAX_ORDERS_PER_10_MINUTES', 5);
const ORDER_RATE_WINDOW_MS = 10 * 60 * 1000;
const recentOrderTimes = new Map();

function recentOrdersFor(userId, now = Date.now()) {
  return (recentOrderTimes.get(String(userId)) || []).filter((timestamp) => now - timestamp < ORDER_RATE_WINDOW_MS);
}

function canPlaceAnotherOrder(userId) {
  return recentOrdersFor(userId).length < MAX_ORDERS_PER_10_MINUTES;
}

// Only orders that were actually placed count towards the limit.
function recordPlacedOrder(userId) {
  const now = Date.now();
  const recent = recentOrdersFor(userId, now);
  recent.push(now);
  recentOrderTimes.set(String(userId), recent);
  if (recentOrderTimes.size > 20000) {
    for (const [id, times] of recentOrderTimes) {
      if (!times.some((timestamp) => now - timestamp < ORDER_RATE_WINDOW_MS)) recentOrderTimes.delete(id);
    }
  }
}

function getCurrentMenuDay() {
  const now = new Date();
  const dayOfWeek = (now.getDay() + 6) % 7;
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-');
  return { dayOfWeek, date, dayName: WEEKDAY_NAMES[dayOfWeek] };
}

function parseInventoryQuantity(value) {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1000000 ||
      Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-7) {
    return null;
  }
  return Number(quantity.toFixed(3));
}

// Today in the kitchen's time zone (a server in another time zone, such as
// Render's UTC, would otherwise start the day at 02:00 Harare time).
function getCurrentRevenueDayRange() {
  return kitchenDayRange(kitchenDateString());
}

function getBillingPeriodRange(period) {
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    return null;
  }
  const [year, month] = period.split('-').map(Number);
  if (year < 2000) return null;
  const nextMonth = month === 12
    ? `${year + 1}-01`
    : `${year}-${String(month + 1).padStart(2, '0')}`;
  const now = new Date();
  const currentPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  return {
    period,
    start: `${period}-01 00:00:00`,
    end: `${nextMonth}-01 00:00:00`,
    isClosed: period < currentPeriod
  };
}

function signAdminSession(user) {
  const payload = Buffer.from(JSON.stringify({
    userId: Number(user.id),
    sessionVersion: Number(user.session_version),
    passwordHash: crypto.createHash('sha256').update(user.password).digest('hex'),
    expiresAt: Date.now() + ADMIN_SESSION_DURATION_MS
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie || '';
  const cookie = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return cookie ? cookie.slice(name.length + 1) : null;
}

function setAdminSessionCookie(req, res, user) {
  clearAccountSessionCookie(req, res);
  res.cookie(ADMIN_SESSION_COOKIE, signAdminSession(user), {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: ADMIN_SESSION_DURATION_MS
  });
}

function setAccountSessionCookie(res, user) {
  const payload = Buffer.from(JSON.stringify({
    userId: Number(user.id),
    sessionVersion: Number(user.session_version),
    expiresAt: Date.now() + ADMIN_SESSION_DURATION_MS
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  res.cookie(ACCOUNT_SESSION_COOKIE, `${payload}.${signature}`, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: ADMIN_SESSION_DURATION_MS
  });
}

function clearAccountSessionCookie(req, res) {
  res.clearCookie(ACCOUNT_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/'
  });
}

function clearAdminSessionCookie(req, res) {
  res.clearCookie(ADMIN_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/'
  });
}

function getPublicUser(user) {
  return {
    id: user.id,
    fullName: user.full_name,
    username: user.username,
    age: user.age,
    weight: user.weight,
    height: user.height,
    walletBalanceCents: Number(user.wallet_balance_cents || 0),
    role: user.role
  };
}

function establishAuthenticatedSession(req, res, user) {
  if (user.role === 'admin') {
    setAdminSessionCookie(req, res, user);
  } else {
    clearAdminSessionCookie(req, res);
    setAccountSessionCookie(res, user);
  }
}

async function getAuthenticatedAdmin(req) {
  const token = getCookie(req, ADMIN_SESSION_COOKIE);
  if (!token) return null;

  const [payload, providedSignature, extra] = token.split('.');
  if (!payload || !providedSignature || extra !== undefined) return null;

  const expectedSignature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
  let actualSignature;
  try {
    actualSignature = Buffer.from(providedSignature, 'base64url');
  } catch {
    return null;
  }
  if (actualSignature.length !== expectedSignature.length || !crypto.timingSafeEqual(actualSignature, expectedSignature)) {
    return null;
  }

  let session;
  try {
    session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!Number.isSafeInteger(session.userId) ||
      !Number.isSafeInteger(session.sessionVersion) ||
      !Number.isSafeInteger(session.expiresAt) ||
      session.expiresAt <= Date.now()) {
    return null;
  }

  const user = await get('SELECT id, role, password, session_version FROM users WHERE id = ?', [session.userId]);
  if (!user || user.role !== 'admin' || Number(user.session_version) !== session.sessionVersion) return null;

  const currentPasswordHash = crypto.createHash('sha256').update(user.password).digest('hex');
  const sessionPasswordHash = Buffer.from(String(session.passwordHash || ''), 'hex');
  const currentPasswordHashBuffer = Buffer.from(currentPasswordHash, 'hex');
  if (sessionPasswordHash.length !== currentPasswordHashBuffer.length ||
      !crypto.timingSafeEqual(sessionPasswordHash, currentPasswordHashBuffer)) {
    return null;
  }

  return user;
}

async function getAuthenticatedAccount(req) {
  const token = getCookie(req, ACCOUNT_SESSION_COOKIE);
  if (!token) return null;

  const [payload, providedSignature, extra] = token.split('.');
  if (!payload || !providedSignature || extra !== undefined) return null;

  const expectedSignature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
  const actualSignature = Buffer.from(providedSignature, 'base64url');
  if (actualSignature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(actualSignature, expectedSignature)) {
    return null;
  }

  let session;
  try {
    session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(session.userId) ||
      !Number.isSafeInteger(session.sessionVersion) ||
      !Number.isSafeInteger(session.expiresAt) ||
      session.expiresAt <= Date.now()) {
    return null;
  }

  const user = await get(
    'SELECT id, full_name, username, role, session_version FROM users WHERE id = ?',
    [session.userId]
  );
  if (!user || Number(user.session_version) !== session.sessionVersion ||
      !['staff', 'cashier', 'rider'].includes(user.role)) {
    return null;
  }
  return user;
}

async function requireAdminApi(req, res, next) {
  try {
    const user = await getAuthenticatedAdmin(req);
    if (!user) {
      return res.status(401).json({ message: 'Administrator login is required.' });
    }
    req.adminUser = user;
    next();
  } catch (error) {
    console.error('Error verifying administrator session:', error);
    res.status(500).json({ message: 'Unable to verify administrator access.' });
  }
}

async function requireCashierOrAdminApi(req, res, next) {
  try {
    const admin = await getAuthenticatedAdmin(req);
    if (admin) {
      req.accountUser = admin;
      return next();
    }
    const account = await getAuthenticatedAccount(req);
    if (!account || account.role !== 'cashier') {
      return res.status(401).json({ message: 'Cashier or administrator login is required.' });
    }
    req.accountUser = account;
    next();
  } catch (error) {
    console.error('Error verifying cashier access:', error);
    res.status(500).json({ message: 'Unable to verify cashier access.' });
  }
}

async function requireCashierOrAdminPage(req, res, next) {
  try {
    const admin = await getAuthenticatedAdmin(req);
    const account = admin ? null : await getAuthenticatedAccount(req);
    if (!admin && (!account || account.role !== 'cashier')) {
      return res.redirect('/login.html');
    }
    next();
  } catch (error) {
    console.error('Error verifying staff dashboard access:', error);
    res.status(500).send('Unable to verify staff dashboard access.');
  }
}

// Riders, plus cashiers and admins so the kitchen can deliver when no rider is on shift.
async function getRiderAccount(req) {
  const admin = await getAuthenticatedAdmin(req);
  if (admin) return admin;
  const account = await getAuthenticatedAccount(req);
  return account && ['rider', 'cashier'].includes(account.role) ? account : null;
}

async function requireRiderApi(req, res, next) {
  try {
    const account = await getRiderAccount(req);
    if (!account) return res.status(401).json({ message: 'Rider login is required.' });
    req.accountUser = account;
    next();
  } catch (error) {
    console.error('Error verifying rider access:', error);
    res.status(500).json({ message: 'Unable to verify rider access.' });
  }
}

async function requireRiderPage(req, res, next) {
  try {
    if (!await getRiderAccount(req)) return res.redirect('/login.html');
    next();
  } catch (error) {
    console.error('Error verifying rider page access:', error);
    res.status(500).send('Unable to verify rider access.');
  }
}

async function requireStudentPage(req, res, next) {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account || account.role !== 'staff') {
      return res.redirect('/login.html');
    }
    next();
  } catch (error) {
    console.error('Error verifying customer page access:', error);
    res.status(500).send('Unable to verify customer login.');
  }
}

async function requireStudentApi(req, res, next) {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account || account.role !== 'staff') {
      return res.status(401).json({ message: 'Student login is required.' });
    }
    req.accountUser = account;
    next();
  } catch (error) {
    console.error('Error verifying student account:', error);
    res.status(500).json({ message: 'Unable to verify student account.' });
  }
}

const jsonBodyParser = express.json();
const feedbackJsonBodyParser = express.json({ limit: '7mb' });
app.use((req, res, next) => {
  const isFeedbackSubmission = req.method === 'POST' && req.path === '/api/feedback';
  const parser = isFeedbackSubmission
    ? feedbackJsonBodyParser
    : jsonBodyParser;
  parser(req, res, (error) => {
    if (error && isFeedbackSubmission && error.status === 413) {
      return res.status(413).json({ message: 'That photo is too large. Please choose a smaller photo.' });
    }
    next(error);
  });
});
app.get('/cashier-login.html', (req, res) => {
  res.redirect('/login.html');
});
// Pages that need a login are checked by the routes below. The same page can be
// asked for in other spellings (/%68ome.html, /HOME.html, //home.html/), which
// would skip those checks and reach the static files directly, so every
// spelling is sent to the one checked address first.
const PROTECTED_PAGES = new Set(['admin.html', 'cashier.html', 'restaurant.html', 'rider.html', 'home.html', 'diet-monitoring.html']);
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let decoded;
  try {
    decoded = decodeURIComponent(req.path);
  } catch {
    return res.status(400).send('Bad request');
  }
  const page = decoded.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (PROTECTED_PAGES.has(page) && req.path !== `/${page}`) {
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(`/${page}${query}`);
  }
  next();
});
// Browser caching: pages, scripts, styles and the service worker are always
// re-checked with the server (a quick 304 when nothing changed), so phones never
// keep an old version after a deploy. Photos and icons may be kept for a day.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const pathname = req.path;
    if (pathname === '/' || pathname === '/login' || /\.(html|js|css|webmanifest|json)$/i.test(pathname)) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(pathname)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  }
  next();
});
app.get('/admin-login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-login.html'));
});

app.get('/admin.html', async (req, res) => {
  try {
    if (!await getAuthenticatedAdmin(req)) {
      return res.redirect('/admin-login.html');
    }
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
  } catch (error) {
    console.error('Error verifying administrator page access:', error);
    res.status(500).send('Unable to verify administrator access.');
  }
});

app.get('/cashier.html', async (req, res) => {
  try {
    const admin = await getAuthenticatedAdmin(req);
    const account = admin ? null : await getAuthenticatedAccount(req);
    if (!admin && (!account || account.role !== 'cashier')) {
      return res.redirect('/login.html');
    }
    res.sendFile(path.join(__dirname, 'public', 'cashier.html'));
  } catch (error) {
    console.error('Error verifying cashier page access:', error);
    res.status(500).send('Unable to verify cashier access.');
  }
});
app.get('/api/staff/session', requireCashierOrAdminApi, (req, res) => {
  res.json({ role: req.accountUser.role });
});
app.get('/api/student/session', requireStudentApi, (req, res) => {
  res.json({ role: req.accountUser.role });
});
app.get('/restaurant.html', requireCashierOrAdminPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'restaurant.html'));
});
app.get('/delivery.html', (req, res) => res.redirect('/rider.html'));
app.get('/rider.html', requireRiderPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'rider.html'));
});
app.get('/home.html', requireStudentPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'home.html'));
});
app.get('/diet-monitoring.html', requireStudentPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'diet-monitoring.html'));
});
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'register.html'));
});

app.get('/home', requireStudentPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'home.html'));
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Food ordering app is running' });
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    // Ending the session on the server (not just deleting the cookie) means a
    // copied cookie stops working too, for students, cashiers and riders as well.
    const admin = await getAuthenticatedAdmin(req);
    const account = await getAuthenticatedAccount(req);
    for (const user of [admin, account]) {
      if (user) {
        await run('UPDATE users SET session_version = session_version + 1 WHERE id = ?', [user.id]);
      }
    }
    clearAdminSessionCookie(req, res);
    clearAccountSessionCookie(req, res);
    res.json({ message: 'Logged out.' });
  } catch (error) {
    console.error('Error logging out:', error);
    res.status(500).json({ message: 'Unable to safely end the session.' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const fullName = typeof req.body.fullName === 'string' ? req.body.fullName.replace(/\s+/g, ' ').trim() : '';
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const { password } = req.body;
    const email = normalizeEmail(req.body.email);

    if (!fullName || !username || !password || !email) {
      return res.status(400).json({ message: 'Full name, username, email, and password are required.' });
    }
    if (fullName.length < 2 || fullName.length > 100) {
      return res.status(400).json({ message: 'Enter your full name (2 to 100 characters).' });
    }
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) {
      return res.status(400).json({ message: 'Choose a username of 3 to 40 letters or numbers (you can also use . _ and -).' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: 'Enter a valid email address.' });
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
      return res.status(400).json({ message: 'Choose a password of at least 8 characters.' });
    }
    // Diet records are health data (Cyber and Data Protection Act), so students
    // must agree to the privacy notice before an account is created.
    if (req.body.acceptPrivacy !== true) {
      return res.status(400).json({ message: 'Please read and accept the privacy notice to create an account.' });
    }

    const bodyProfile = parseBodyProfile(req.body);
    if (bodyProfile.error) {
      return res.status(400).json({ message: bodyProfile.error });
    }
    const { age: parsedAge, weight: parsedWeight, height: parsedHeight, sex } = bodyProfile;

    const existingUser = await get('SELECT id FROM users WHERE username = ?', [username.trim()]);
    if (existingUser) {
      return res.status(409).json({ message: 'That username already exists.' });
    }
    if (await get('SELECT id FROM users WHERE email = ?', [email])) {
      return res.status(409).json({ message: 'That email address is already linked to an account.' });
    }

    const user = await run(
      'INSERT INTO users (full_name, username, password, role, email, age, weight, height, sex, privacy_accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
      [fullName.trim(), username.trim(), await hashPassword(password), 'staff', email, parsedAge, parsedWeight, parsedHeight, sex]
    );

    res.status(201).json({
      message: 'Account created successfully.',
      user: {
        id: user.id,
        fullName: fullName.trim(),
        username: username.trim(),
        age: parsedAge,
        weight: parsedWeight,
        height: parsedHeight,
        sex,
        role: 'staff'
      }
    });
  } catch (error) {
    console.error('Error registering user:', error);
    res.status(500).json({ message: 'Registration failed.' });
  }
});

app.post('/api/auth/password-reset/request', async (req, res) => {
  if (!allowPasswordResetRequest(req.ip)) {
    return res.status(429).json({ message: 'Too many reset requests. Please wait 15 minutes and try again.' });
  }

  // Password resets are delivered by email only.
  if (req.body.delivery !== undefined && req.body.delivery !== 'email') {
    return res.status(400).json({ message: 'Password reset links are sent by email only.' });
  }
  const mailer = getPasswordResetMailer();
  if (!mailer) {
    return res.status(503).json({ message: 'Password reset email is not configured. Please contact the administrator.' });
  }
  const email = normalizeEmail(req.body.email);
  if (!isValidEmail(email)) {
    return res.status(400).json({ message: 'Enter a valid email address.' });
  }

  try {
    const user = await get(
      "SELECT id, full_name, email FROM users WHERE email = ? AND role = 'staff'",
      [email]
    );
    if (user && user.email) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      await withTransaction(async (transaction) => {
        await transaction.run('DELETE FROM password_reset_tokens WHERE user_id = ?', [user.id]);
        await transaction.run('DELETE FROM password_reset_tokens WHERE expires_at_ms <= ?', [Date.now()]);
        await transaction.run(
          'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at_ms) VALUES (?, ?, ?)',
          [user.id, tokenHash, Date.now() + PASSWORD_RESET_DURATION_MS]
        );
      });

      const resetUrl = new URL('/reset-password.html', mailer.baseUrl);
      resetUrl.searchParams.set('token', rawToken);
      try {
        await mailer.send({
          to: user.email,
          subject: 'Reset your THE KITCHEN password',
          text: `Hello ${user.full_name},\n\nUse this link within one hour to reset your password:\n${resetUrl.toString()}\n\nIf you did not request a password reset, you can ignore this email.`
        });
      } catch (error) {
        await run('DELETE FROM password_reset_tokens WHERE token_hash = ?', [tokenHash]);
        throw error;
      }
    }
    // Same reply whether or not the email is registered, so accounts cannot be discovered.
    res.json({ message: 'If an account is registered with that email, a password reset link will be sent shortly.' });
  } catch (error) {
    console.error('Error sending password reset email:', error);
    res.status(500).json({ message: 'Unable to send the password reset email right now. Please try again later.' });
  }
});

app.post('/api/auth/password-reset/complete', async (req, res) => {
  if (!allowPasswordResetRequest(req.ip)) {
    return res.status(429).json({ message: 'Too many reset attempts. Please wait 15 minutes and try again.' });
  }
  const token = typeof req.body.token === 'string' ? req.body.token : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return res.status(400).json({ message: 'This reset link is invalid or has expired. Request a new one.' });
  }
  if (password.length < 8 || password.length > 256) {
    return res.status(400).json({ message: 'Your new password must be between 8 and 256 characters.' });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const passwordHash = await hashPassword(password);
    const updated = await withTransaction(async (transaction) => {
      const reset = await transaction.get(
        `SELECT t.id, t.user_id
         FROM password_reset_tokens t
         JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ? AND t.expires_at_ms > ? AND u.role = 'staff'`,
        [tokenHash, Date.now()]
      );
      if (!reset) return false;
      await transaction.run(
        'UPDATE users SET password = ?, session_version = session_version + 1 WHERE id = ?',
        [passwordHash, reset.user_id]
      );
      await transaction.run('DELETE FROM password_reset_tokens WHERE user_id = ?', [reset.user_id]);
      return true;
    });
    if (!updated) {
      return res.status(400).json({ message: 'This reset link is invalid or has expired. Request a new one.' });
    }
    res.json({ message: 'Your password has been reset. You can now log in with your new password.' });
  } catch (error) {
    console.error('Error resetting student password:', error);
    res.status(500).json({ message: 'Unable to reset the password right now. Please try again later.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password, role } = req.body;
    const requestedRole = String(role || 'user').toLowerCase();

    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
      return res.status(400).json({ message: 'Username and password are required.' });
    }
    if (!['admin', 'cashier', 'user', 'auto'].includes(requestedRole)) {
      return res.status(400).json({ message: 'Choose a valid account type.' });
    }

    const blockedMinutes = loginBlockedFor(req.ip, username.trim());
    if (blockedMinutes) {
      return res.status(429).json({
        message: `Too many wrong passwords. Please wait ${blockedMinutes} minute${blockedMinutes === 1 ? '' : 's'} and try again, or reset your password.`
      });
    }

    const user = await get('SELECT * FROM users WHERE username = ?', [username.trim()]);
    if (!user || !await verifyPassword(password, user.password)) {
      recordLoginFailure(req.ip, username.trim());
      return res.status(401).json({ message: 'Invalid username or password.' });
    }
    clearLoginFailures(username.trim());

    if (requestedRole === 'admin' && user.role !== 'admin') {
      return res.status(403).json({ message: 'This account does not have admin access.' });
    }

    if (requestedRole === 'cashier' && user.role !== 'cashier') {
      return res.status(403).json({ message: 'This account does not have cashier access.' });
    }

    if (requestedRole === 'user' && user.role !== 'staff') {
      return res.status(403).json({ message: 'Use the appropriate login page for this account.' });
    }

    if (requestedRole === 'auto' && !['admin', 'cashier', 'staff', 'rider'].includes(user.role)) {
      return res.status(403).json({ message: 'This account type cannot sign in here.' });
    }

    if (passwordNeedsRehash(user.password)) {
      user.password = await hashPassword(password);
      await run('UPDATE users SET password = ? WHERE id = ?', [user.password, user.id]);
    }

    establishAuthenticatedSession(req, res, user);
    res.json({ message: 'Login successful.', user: getPublicUser(user) });
  } catch (error) {
    console.error('Error logging in:', error);
    res.status(500).json({ message: 'Login failed.' });
  }
});

app.get('/api/account', requireStudentApi, async (req, res) => {
  try {
    const user = await get(
      'SELECT id, full_name, username, wallet_balance_cents, monthly_account_enabled FROM users WHERE id = ?',
      [req.accountUser.id]
    );
    const transactions = await all(
      `SELECT amount_cents, type, created_at
       FROM account_transactions
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 10`,
      [req.accountUser.id]
    );
    const monthlyBalance = await get(
      `SELECT COALESCE(ROUND(SUM(o.total * 100)), 0) AS balance_cents
       FROM orders o
       WHERE o.user_id = ?
         AND o.payment_method = 'monthly'
         AND o.status IN ('Collected', 'Delivered')
         AND NOT EXISTS (
           SELECT 1 FROM monthly_invoice_orders mio WHERE mio.order_id = o.id
         )`,
      [req.accountUser.id]
    );
    const unpaidInvoices = await get(
      "SELECT COALESCE(SUM(total_cents), 0) AS balance_cents FROM monthly_invoices WHERE user_id = ? AND status = 'unpaid'",
      [req.accountUser.id]
    );
    res.json({
      user: {
        id: user.id,
        fullName: user.full_name,
        username: user.username,
        balanceCents: Number(user.wallet_balance_cents),
        monthlyAccountEnabled: Boolean(user.monthly_account_enabled),
        monthlyBalanceCents: Number(monthlyBalance.balance_cents) + Number(unpaidInvoices.balance_cents)
      },
      transactions
    });
  } catch (error) {
    console.error('Error loading student account:', error);
    res.status(500).json({ message: 'Unable to load your account balance.' });
  }
});

// ---------------------------------------------------------------------------
// Privacy controls: a student can erase their diet records, or close their
// account. Both need the student's password. Closing an account removes the
// diary, reminders and feedback, and strips name, contact and location details
// from past orders; order totals stay for the kitchen's accounts.
// ---------------------------------------------------------------------------
const DIET_DATA_TABLES = [
  'diet_meal_logs', 'diet_activity_logs', 'diet_step_logs', 'diet_feedback',
  'diet_health_keys', 'diet_profiles', 'fitbit_connections'
];
const ACTIVE_ORDER_STATUSES_SQL = "('Pending', 'Preparing', 'Ready for Pickup', 'Out for Delivery')";
const dataRequestAttempts = new Map();

function allowDataRequest(key) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const recent = (dataRequestAttempts.get(key) || []).filter((timestamp) => now - timestamp < windowMs);
  if (recent.length >= 5) {
    dataRequestAttempts.set(key, recent);
    return false;
  }
  recent.push(now);
  dataRequestAttempts.set(key, recent);
  return true;
}

async function confirmStudentPassword(req, res) {
  if (!allowDataRequest(`${req.ip}:${req.accountUser.id}`)) {
    res.status(429).json({ message: 'Too many attempts. Please wait 15 minutes and try again.' });
    return null;
  }
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = await get("SELECT id, password, wallet_balance_cents FROM users WHERE id = ? AND role = 'staff'", [req.accountUser.id]);
  if (!user || !password || !await verifyPassword(password, user.password)) {
    res.status(403).json({ message: 'That password is not correct.' });
    return null;
  }
  return user;
}

app.post('/api/account/delete-diet-data', requireStudentApi, async (req, res) => {
  try {
    const user = await confirmStudentPassword(req, res);
    if (!user) return;
    await withTransaction(async (transaction) => {
      for (const table of DIET_DATA_TABLES) {
        await transaction.run(`DELETE FROM ${table} WHERE user_id = ?`, [user.id]);
      }
    });
    res.json({ message: 'Your food diary, activity, meal ratings and diet settings have been deleted.' });
  } catch (error) {
    console.error('Error deleting diet data:', error);
    res.status(500).json({ message: 'Unable to delete your diet data right now. Please try again later.' });
  }
});

app.post('/api/account/delete', requireStudentApi, async (req, res) => {
  try {
    const user = await confirmStudentPassword(req, res);
    if (!user) return;

    const active = await get(
      `SELECT COUNT(*) AS count FROM orders WHERE user_id = ? AND status IN ${ACTIVE_ORDER_STATUSES_SQL}`,
      [user.id]
    );
    if (Number(active.count) > 0) {
      return res.status(409).json({ message: 'You still have an order in progress. Close your account after it has been collected or delivered.' });
    }
    if (Number(user.wallet_balance_cents) > 0) {
      return res.status(409).json({ message: 'You still have student credit. Ask the kitchen to refund or use it before closing your account.' });
    }
    const monthly = await get(
      `SELECT COALESCE(ROUND(SUM(o.total * 100)), 0) AS balance_cents
       FROM orders o
       WHERE o.user_id = ? AND o.payment_method = 'monthly' AND o.status IN ('Collected', 'Delivered')
         AND NOT EXISTS (SELECT 1 FROM monthly_invoice_orders mio WHERE mio.order_id = o.id)`,
      [user.id]
    );
    const unpaid = await get(
      "SELECT COALESCE(SUM(total_cents), 0) AS balance_cents FROM monthly_invoices WHERE user_id = ? AND status = 'unpaid'",
      [user.id]
    );
    if (Number(monthly.balance_cents) + Number(unpaid.balance_cents) > 0) {
      return res.status(409).json({ message: 'You still owe money on your monthly account. Please settle it with the kitchen first.' });
    }

    const placeholderPassword = await hashPassword(crypto.randomBytes(32).toString('hex'));
    const placeholderUsername = `deleted-${user.id}-${crypto.randomBytes(4).toString('hex')}`;
    await withTransaction(async (transaction) => {
      for (const table of DIET_DATA_TABLES) {
        await transaction.run(`DELETE FROM ${table} WHERE user_id = ?`, [user.id]);
      }
      for (const table of ['push_subscriptions', 'reminder_settings', 'reminder_log', 'password_reset_tokens']) {
        await transaction.run(`DELETE FROM ${table} WHERE user_id = ?`, [user.id]);
      }
      await transaction.run(
        'DELETE FROM client_feedback_photos WHERE feedback_id IN (SELECT id FROM client_feedback WHERE user_id = ?)',
        [user.id]
      );
      await transaction.run('DELETE FROM client_feedback WHERE user_id = ?', [user.id]);
      await transaction.run(
        `UPDATE orders
         SET customer_name = 'Deleted student', phone = '', note = NULL,
             address = CASE WHEN order_type = 'delivery' THEN 'Removed' ELSE address END,
             delivery_lat = NULL, delivery_lng = NULL, rider_lat = NULL, rider_lng = NULL, delivery_code = NULL
         WHERE user_id = ?`,
        [user.id]
      );
      await transaction.run(
        `UPDATE users
         SET full_name = 'Deleted student', username = ?, email = NULL, password = ?,
             age = NULL, weight = NULL, height = NULL, sex = NULL, recovery_whatsapp = NULL,
             privacy_accepted_at = NULL, session_version = session_version + 1
         WHERE id = ?`,
        [placeholderUsername, placeholderPassword, user.id]
      );
    });
    clearAccountSessionCookie(req, res);
    res.json({ message: 'Your account has been closed and your personal data deleted.' });
  } catch (error) {
    console.error('Error closing student account:', error);
    res.status(500).json({ message: 'Unable to close your account right now. Please try again later.' });
  }
});

app.get('/api/account/orders', requireStudentApi, async (req, res) => {
  try {
    const orders = await all(
      `SELECT id, status, total, created_at, order_type, address, delivery_fee, delivery_code, rider_id
       FROM orders
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 20`,
      [req.accountUser.id]
    );
    if (orders.length) {
      const orderItems = await all(
        `SELECT oi.order_id, oi.quantity, oi.unit_price, mi.name AS item_name
         FROM order_items oi
         JOIN menu_items mi ON mi.id = oi.menu_item_id
         WHERE oi.order_id IN (${orders.map(() => '?').join(', ')})
         ORDER BY oi.id`,
        orders.map(order => order.id)
      );
      const itemsByOrderId = new Map();
      orderItems.forEach(item => {
        const items = itemsByOrderId.get(Number(item.order_id)) || [];
        items.push(item);
        itemsByOrderId.set(Number(item.order_id), items);
      });
      orders.forEach(order => {
        order.items = itemsByOrderId.get(Number(order.id)) || [];
      });
    }
    res.json(orders);
  } catch (error) {
    console.error('Error loading student orders:', error);
    res.status(500).json({ message: 'Unable to load your order updates.' });
  }
});

app.get('/api/feedback', requireStudentApi, async (req, res) => {
  try {
    const feedback = await all(
      `SELECT f.id, f.category, f.message, f.status, f.created_at,
              EXISTS (
                SELECT 1 FROM client_feedback_photos p WHERE p.feedback_id = f.id
              ) AS has_photo
       FROM client_feedback f
       WHERE f.user_id = ?
       ORDER BY f.id DESC
       LIMIT 20`,
      [req.accountUser.id]
    );
    res.json(feedback);
  } catch (error) {
    console.error('Error loading client feedback:', error);
    res.status(500).json({ message: 'Unable to load your feedback history.' });
  }
});

app.get('/api/feedback/:id/photo', requireStudentApi, async (req, res) => {
  const feedbackId = Number(req.params.id);
  if (!Number.isSafeInteger(feedbackId) || feedbackId <= 0) {
    return res.status(400).json({ message: 'Choose a valid feedback item.' });
  }
  try {
    const photo = await get(
      `SELECT p.mime_type, p.photo_data
       FROM client_feedback_photos p
       JOIN client_feedback f ON f.id = p.feedback_id
       WHERE f.id = ? AND f.user_id = ?`,
      [feedbackId, req.accountUser.id]
    );
    if (!photo) return res.status(404).json({ message: 'No photo was found for that feedback.' });
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff'
    });
    res.type(photo.mime_type).send(photo.photo_data);
  } catch (error) {
    console.error('Error loading client feedback photo:', error);
    res.status(500).json({ message: 'Unable to load that feedback photo.' });
  }
});

app.post('/api/feedback', requireStudentApi, async (req, res) => {
  const category = typeof req.body.category === 'string' ? req.body.category : '';
  const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (!CLIENT_FEEDBACK_CATEGORIES.has(category)) {
    return res.status(400).json({ message: 'Choose a feedback topic before sending your message.' });
  }
  if (!message || message.length > 2000) {
    return res.status(400).json({ message: 'Write feedback of up to 2,000 characters.' });
  }

  let photo = null;
  if (req.body.photo !== undefined && req.body.photo !== null) {
    if (typeof req.body.photo !== 'string') {
      return res.status(400).json({ message: 'The attached photo must be a JPEG, PNG, or WebP image.' });
    }
    const match = req.body.photo.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) {
      return res.status(400).json({ message: 'The attached photo must be a JPEG, PNG, or WebP image.' });
    }
    const [, mimeType, encodedPhoto] = match;
    const photoData = Buffer.from(encodedPhoto, 'base64');
    if (
      photoData.length === 0 ||
      photoData.length > MAX_CLIENT_FEEDBACK_PHOTO_SIZE ||
      photoData.toString('base64') !== encodedPhoto
    ) {
      return res.status(400).json({ message: 'The attached photo must be smaller than 5 MB.' });
    }
    const isJpeg = photoData[0] === 0xff && photoData[1] === 0xd8 && photoData[2] === 0xff;
    const isPng = photoData.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isWebp = photoData.toString('ascii', 0, 4) === 'RIFF' &&
      photoData.toString('ascii', 8, 12) === 'WEBP';
    if (
      (mimeType === 'image/jpeg' && !isJpeg) ||
      (mimeType === 'image/png' && !isPng) ||
      (mimeType === 'image/webp' && !isWebp)
    ) {
      return res.status(400).json({ message: 'The photo contents do not match the selected image type.' });
    }
    photo = { mimeType, photoData };
  }

  try {
    const result = await withTransaction(async (transaction) => {
      const feedback = await transaction.run(
        'INSERT INTO client_feedback (user_id, category, message) VALUES (?, ?, ?)',
        [req.accountUser.id, category, message]
      );
      if (photo) {
        await transaction.run(
          'INSERT INTO client_feedback_photos (feedback_id, mime_type, photo_data) VALUES (?, ?, ?)',
          [feedback.id, photo.mimeType, photo.photoData]
        );
      }
      return feedback;
    });
    res.status(201).json({
      message: 'Thank you for sharing your feedback. The team will review it.',
      feedback: { id: result.id, category, message, status: 'new', has_photo: Boolean(photo) }
    });
  } catch (error) {
    console.error('Error saving client feedback:', error);
    res.status(500).json({ message: 'Unable to send your feedback right now.' });
  }
});

app.get('/api/diet/fitbit/connect', requireStudentApi, (req, res) => {
  const config = getFitbitConfig();
  if (!config) {
    return res.status(503).json({
      message: 'Fitbit connection is not configured yet. Add the Fitbit app credentials in the server environment.'
    });
  }

  const state = createFitbitOAuthState(req.accountUser.id);
  res.cookie(FITBIT_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/diet/fitbit/callback',
    maxAge: FITBIT_OAUTH_STATE_DURATION_MS
  });

  const authorizationUrl = new URL('https://www.fitbit.com/oauth2/authorize');
  authorizationUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: 'activity heartrate',
    state
  }).toString();
  res.json({ authorizationUrl: authorizationUrl.toString() });
});

app.get('/api/diet/fitbit/callback', async (req, res) => {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const oauthState = verifyFitbitOAuthState(state);
  res.clearCookie(FITBIT_STATE_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/diet/fitbit/callback'
  });

  if (!oauthState || getCookie(req, FITBIT_STATE_COOKIE) !== state) {
    return finishFitbitAuthorization(res, 'invalid-state');
  }
  if (typeof req.query.error === 'string') {
    return finishFitbitAuthorization(res, 'denied');
  }
  if (typeof req.query.code !== 'string' || !req.query.code) {
    return finishFitbitAuthorization(res, 'failed');
  }

  const config = getFitbitConfig();
  if (!config) {
    return finishFitbitAuthorization(res, 'not-configured');
  }
  try {
    const token = await requestFitbitToken(config, {
      grant_type: 'authorization_code',
      code: req.query.code,
      redirect_uri: config.redirectUri
    });
    await storeFitbitTokens(
      oauthState.userId,
      token.user_id,
      token.access_token,
      token.refresh_token,
      token.expires_in,
      config
    );
    finishFitbitAuthorization(res, 'connected');
  } catch (error) {
    console.error('Error completing Fitbit authorization:', error.message);
    finishFitbitAuthorization(res, 'failed');
  }
});

app.get('/api/diet/fitbit/data', requireStudentApi, async (req, res) => {
  const config = getFitbitConfig();
  if (!config) {
    return res.json({
      configured: false,
      connected: false,
      message: 'Fitbit is not configured on this server yet.'
    });
  }

  try {
    const connection = await get(
      'SELECT fitbit_user_id FROM fitbit_connections WHERE user_id = ?',
      [req.accountUser.id]
    );
    if (!connection) return res.json({ configured: true, connected: false });

    const accessToken = await getFitbitAccessToken(req.accountUser.id, config);
    if (!accessToken) return res.json({ configured: true, connected: false });
    const [stepsData, heartData] = await Promise.all([
      fetchFitbitDailyResource(accessToken, 'activities/steps'),
      fetchFitbitDailyResource(accessToken, 'activities/heart')
    ]);
    const stepEntry = Array.isArray(stepsData['activities-steps'])
      ? stepsData['activities-steps'][0]
      : null;
    const heartEntry = Array.isArray(heartData['activities-heart'])
      ? heartData['activities-heart'][0]
      : null;
    const parsedSteps = stepEntry && /^\d+$/.test(String(stepEntry.value))
      ? Number(stepEntry.value)
      : null;
    const restingHeartRateValue = heartEntry && heartEntry.value
      ? heartEntry.value.restingHeartRate
      : null;
    const restingHeartRate = restingHeartRateValue !== null &&
      Number.isSafeInteger(Number(restingHeartRateValue)) && Number(restingHeartRateValue) > 0
      ? Number(restingHeartRateValue)
      : null;

    res.json({
      configured: true,
      connected: true,
      date: stepEntry && typeof stepEntry.dateTime === 'string' ? stepEntry.dateTime : null,
      steps: Number.isSafeInteger(parsedSteps) ? parsedSteps : null,
      restingHeartRate
    });
  } catch (error) {
    console.error('Error loading Fitbit health metrics:', error.message);
    res.status(502).json({
      message: 'Unable to retrieve Fitbit data right now. Check your Fitbit connection and try again.'
    });
  }
});

app.delete('/api/diet/fitbit/connection', requireStudentApi, async (req, res) => {
  try {
    await run('DELETE FROM fitbit_connections WHERE user_id = ?', [req.accountUser.id]);
    res.json({
      message: 'Fitbit was disconnected from this account. You can also remove this app from your Fitbit account’s connected apps.'
    });
  } catch (error) {
    console.error('Error disconnecting Fitbit:', error);
    res.status(500).json({ message: 'Unable to disconnect Fitbit right now.' });
  }
});

app.get('/api/diet', requireStudentApi, async (req, res) => {
  try {
    res.json(await dietService.getStudentDashboard(req.accountUser.id));
  } catch (error) {
    console.error('Error loading diet monitoring data:', error);
    res.status(500).json({ message: 'Unable to load diet monitoring data.' });
  }
});

function parseDietDay(value) {
  return value === 'yesterday' ? 'yesterday' : 'today';
}

app.post('/api/diet/meals', requireStudentApi, async (req, res) => {
  const menuItemId = Number(req.body.menuItemId);
  const foodKey = typeof req.body.foodKey === 'string' ? req.body.foodKey : '';
  const servings = Number(req.body.servings);
  const slot = typeof req.body.slot === 'string' && req.body.slot ? req.body.slot : null;
  if (!foodKey && (!Number.isSafeInteger(menuItemId) || menuItemId <= 0)) {
    return res.status(400).json({ message: 'Choose a food to log.' });
  }
  if (!Number.isFinite(servings) || servings <= 0 || servings > 5 || Math.round(servings * 2) !== servings * 2) {
    return res.status(400).json({ message: 'Enter a serving amount from 0.5 to 5.' });
  }
  if (slot && !MEAL_SLOTS.includes(slot)) {
    return res.status(400).json({ message: 'Choose breakfast, lunch, supper, snack or late night.' });
  }

  try {
    const result = await dietService.logMeal(req.accountUser.id, {
      menuItemId, foodKey, servings, slot, day: parseDietDay(req.body.day)
    });
    res.status(result.status).json({ message: result.message, id: result.id });
  } catch (error) {
    console.error('Error recording diet meal:', error);
    res.status(500).json({ message: 'Unable to record that meal.' });
  }
});

app.delete('/api/diet/meals/:id', requireStudentApi, async (req, res) => {
  const logId = Number(req.params.id);
  if (!Number.isSafeInteger(logId) || logId <= 0) {
    return res.status(400).json({ message: 'Invalid diary entry.' });
  }
  try {
    const removed = await dietService.deleteMeal(req.accountUser.id, logId);
    if (!removed) return res.status(404).json({ message: 'That diary entry was not found.' });
    res.json({ message: 'Removed from your food diary.' });
  } catch (error) {
    console.error('Error removing diet meal:', error);
    res.status(500).json({ message: 'Unable to remove that entry.' });
  }
});

app.post('/api/diet/activity', requireStudentApi, async (req, res) => {
  const minutes = Number(req.body.minutes);
  const intensity = typeof req.body.intensity === 'string' ? req.body.intensity : '';
  const type = typeof req.body.type === 'string' && req.body.type ? req.body.type : 'other';
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 300) {
    return res.status(400).json({ message: 'Enter between 5 and 300 minutes of activity.' });
  }
  if (!Object.prototype.hasOwnProperty.call(dietService.INTENSITY_WEIGHT, intensity)) {
    return res.status(400).json({ message: 'Choose light, moderate or vigorous.' });
  }
  if (!dietService.ACTIVITY_TYPES.includes(type)) {
    return res.status(400).json({ message: 'Choose an activity type from the list.' });
  }
  try {
    const id = await dietService.logActivity(req.accountUser.id, { minutes, intensity, type, day: parseDietDay(req.body.day) });
    res.status(201).json({ message: `${minutes} minutes of activity saved. Nice work!`, id });
  } catch (error) {
    console.error('Error recording activity:', error);
    res.status(500).json({ message: 'Unable to save that activity.' });
  }
});

app.delete('/api/diet/activity/:id', requireStudentApi, async (req, res) => {
  const activityId = Number(req.params.id);
  if (!Number.isSafeInteger(activityId) || activityId <= 0) {
    return res.status(400).json({ message: 'Invalid activity entry.' });
  }
  try {
    const removed = await dietService.deleteActivity(req.accountUser.id, activityId);
    if (!removed) return res.status(404).json({ message: 'That activity was not found.' });
    res.json({ message: 'Activity removed.' });
  } catch (error) {
    console.error('Error removing activity:', error);
    res.status(500).json({ message: 'Unable to remove that activity.' });
  }
});

function parseBodyProfile(body) {
  const age = Number(body.age);
  const weight = Number(body.weight);
  const height = Number(body.height);
  const sex = body.sex;
  if (!Number.isInteger(age) || age < 10 || age > 100) return { error: 'Enter an age between 10 and 100.' };
  if (!Number.isFinite(weight) || weight < 25 || weight > 250) return { error: 'Enter a weight between 25 and 250 kg.' };
  if (!Number.isFinite(height) || height < 100 || height > 230) return { error: 'Enter a height between 100 and 230 cm.' };
  if (sex !== 'female' && sex !== 'male') return { error: 'Choose female or male.' };
  return { age, weight: Math.round(weight * 10) / 10, height: Math.round(height * 10) / 10, sex };
}

app.put('/api/diet/profile', requireStudentApi, async (req, res) => {
  const profile = parseBodyProfile(req.body);
  if (profile.error) return res.status(400).json({ message: profile.error });
  try {
    await dietService.updateProfile(req.accountUser.id, profile);
    res.json({ message: 'Your body profile was saved. Targets updated.' });
  } catch (error) {
    console.error('Error saving body profile:', error);
    res.status(500).json({ message: 'Unable to save your profile.' });
  }
});

// Phone step sync. The iPhone Shortcuts app posts here with the student's
// personal key (no browser session), so the key itself is the credential.
const healthSyncAttempts = new Map();
function allowHealthSync(ip) {
  const now = Date.now();
  const recent = (healthSyncAttempts.get(ip) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 60) {
    healthSyncAttempts.set(ip, recent);
    return false;
  }
  recent.push(now);
  healthSyncAttempts.set(ip, recent);
  return true;
}

app.post('/api/diet/health-sync', async (req, res) => {
  if (!allowHealthSync(req.ip)) {
    return res.status(429).json({ message: 'Too many syncs. Please try again in an hour.' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const key = req.get('X-Health-Key') || body.key;
  try {
    const result = await dietService.syncHealth({ key, steps: body.steps, kcal: body.kcal, date: body.date });
    const { status, ...payload } = result;
    res.status(status).json(payload);
  } catch (error) {
    console.error('Error syncing phone steps:', error);
    res.status(500).json({ message: 'Unable to sync steps right now.' });
  }
});

app.post('/api/diet/health-key', requireStudentApi, async (req, res) => {
  try {
    const key = await dietService.createHealthKey(req.accountUser.id);
    res.status(201).json({
      message: 'Your personal key is ready. Copy it into the shortcut now; it is only shown once.',
      key
    });
  } catch (error) {
    console.error('Error creating health key:', error);
    res.status(500).json({ message: 'Unable to create a personal key.' });
  }
});

app.delete('/api/diet/health-key', requireStudentApi, async (req, res) => {
  try {
    await dietService.revokeHealthKey(req.accountUser.id);
    res.json({ message: 'iPhone sync turned off. The old key no longer works.' });
  } catch (error) {
    console.error('Error revoking health key:', error);
    res.status(500).json({ message: 'Unable to turn off iPhone sync.' });
  }
});

// ---------------------------------------------------------------------------
// Free phone notifications (Web Push) for meal, water and exercise reminders
// ---------------------------------------------------------------------------
app.get('/api/reminders', requireStudentApi, async (req, res) => {
  try {
    res.json(await reminders.getStatus(req.accountUser.id));
  } catch (error) {
    console.error('Error loading reminders:', error);
    res.status(500).json({ message: 'Unable to load reminders.' });
  }
});

app.post('/api/reminders/subscribe', requireStudentApi, async (req, res) => {
  try {
    const result = await reminders.saveSubscription(req.accountUser.id, req.body && req.body.subscription, req.get('User-Agent'));
    if (result.error) return res.status(400).json({ message: result.error });
    res.status(201).json({ message: 'Reminders are on for this phone.', ...(await reminders.getStatus(req.accountUser.id)) });
  } catch (error) {
    console.error('Error saving push subscription:', error);
    res.status(500).json({ message: 'Unable to turn on reminders.' });
  }
});

app.post('/api/reminders/unsubscribe', requireStudentApi, async (req, res) => {
  try {
    await reminders.removeSubscription(req.accountUser.id, req.body && req.body.endpoint);
    res.json({ message: 'Reminders are off for this phone.', ...(await reminders.getStatus(req.accountUser.id)) });
  } catch (error) {
    console.error('Error removing push subscription:', error);
    res.status(500).json({ message: 'Unable to turn off reminders.' });
  }
});

app.put('/api/reminders/settings', requireStudentApi, async (req, res) => {
  try {
    const result = await reminders.saveSettings(req.accountUser.id, req.body);
    if (result.error) return res.status(400).json({ message: result.error });
    res.json({ message: 'Reminder times saved.', settings: result.settings });
  } catch (error) {
    console.error('Error saving reminder settings:', error);
    res.status(500).json({ message: 'Unable to save reminder times.' });
  }
});

const testPushTimes = new Map();
app.post('/api/reminders/test', requireStudentApi, async (req, res) => {
  const userId = req.accountUser.id;
  const last = testPushTimes.get(userId) || 0;
  if (Date.now() - last < 10 * 1000) {
    return res.status(429).json({ message: 'Please wait a few seconds before sending another test.' });
  }
  testPushTimes.set(userId, Date.now());
  try {
    const result = await reminders.sendTest(userId);
    if (!result.devices) return res.status(400).json({ message: 'Turn on reminders on this phone first.' });
    if (!result.sent) return res.status(502).json({ message: 'The test could not be delivered. Turn reminders off and on again on this phone.' });
    res.json({ message: `Test sent to ${result.sent} device${result.sent === 1 ? '' : 's'}.`, ...result });
  } catch (error) {
    console.error('Error sending test push:', error);
    res.status(500).json({ message: 'Unable to send a test notification.' });
  }
});

// "Send my weekly summary now": the Monday Weekly Summary for the last 7 days.
const weeklyPushTimes = new Map();
app.post('/api/reminders/weekly', requireStudentApi, async (req, res) => {
  const userId = req.accountUser.id;
  const last = weeklyPushTimes.get(userId) || 0;
  if (Date.now() - last < 10 * 1000) {
    return res.status(429).json({ message: 'Please wait a few seconds before sending another summary.' });
  }
  weeklyPushTimes.set(userId, Date.now());
  try {
    const result = await reminders.sendWeeklyNow(userId);
    if (!result.devices) return res.status(400).json({ message: 'Turn on reminders on this phone first.' });
    if (!result.sent) return res.status(502).json({ message: 'The summary could not be delivered. Turn reminders off and on again on this phone.' });
    res.json({ message: 'Weekly summary sent.', ...result });
  } catch (error) {
    console.error('Error sending weekly summary:', error);
    res.status(500).json({ message: 'Unable to send the weekly summary.' });
  }
});

// Lets a free cron service (e.g. cron-job.org) wake the server so reminders are
// still sent when the free hosting plan has put it to sleep. Sending is
// idempotent: each reminder goes out at most once a day.
// With REMINDER_CRON_SECRET set, only callers with the key are accepted. Without
// it, anyone may wake the server, but the job runs at most once a minute and the
// reply says nothing about it.
let lastOpenReminderTick = 0;
app.all('/api/reminders/tick', async (req, res) => {
  try {
    const secret = process.env.REMINDER_CRON_SECRET;
    if (secret) {
      const provided = String(req.query.key || req.get('X-Cron-Key') || '');
      const expected = Buffer.from(secret);
      const given = Buffer.from(provided);
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
        return res.status(401).json({ message: 'Invalid cron key.' });
      }
      const result = await reminders.safeTick();
      return res.json({ ok: true, ...(result || { busy: true }) });
    }
    if (Date.now() - lastOpenReminderTick < 55 * 1000) {
      return res.json({ ok: true });
    }
    lastOpenReminderTick = Date.now();
    await reminders.safeTick();
    res.json({ ok: true });
  } catch (error) {
    console.error('Error running the reminder tick:', error);
    res.status(500).json({ message: 'Unable to run reminders right now.' });
  }
});

app.put('/api/diet/body-goal', requireStudentApi, async (req, res) => {
  const bodyGoal = typeof req.body.bodyGoal === 'string' ? req.body.bodyGoal : '';
  if (!Object.prototype.hasOwnProperty.call(BODY_GOALS, bodyGoal)) {
    return res.status(400).json({ message: 'Choose one of the body goals.' });
  }
  try {
    await dietService.saveDietProfile(req.accountUser.id, { body_goal: bodyGoal });
    res.json({ message: `Goal set: ${BODY_GOALS[bodyGoal].label}. Your targets were updated.`, bodyGoal });
  } catch (error) {
    console.error('Error saving body goal:', error);
    res.status(500).json({ message: 'Unable to save your goal.' });
  }
});

app.get('/api/diet/plan', requireStudentApi, async (req, res) => {
  const seed = Number(req.query.seed);
  try {
    res.json(await dietService.getMealPlan(req.accountUser.id, Number.isSafeInteger(seed) && seed >= 0 ? seed % 1000 : 0));
  } catch (error) {
    console.error('Error building meal plan:', error);
    res.status(500).json({ message: 'Unable to build a meal plan right now.' });
  }
});

app.put('/api/diet/goal', requireStudentApi, async (req, res) => {
  const goal = typeof req.body.goal === 'string' ? req.body.goal : '';
  if (!GOALS.has(goal)) {
    return res.status(400).json({ message: 'Choose one of the available general nutrition focus options.' });
  }

  try {
    await dietService.saveDietProfile(req.accountUser.id, { goal });
    res.json({ message: 'Your recommendation focus was saved.', goal });
  } catch (error) {
    console.error('Error saving diet recommendation focus:', error);
    res.status(500).json({ message: 'Unable to save your recommendation focus.' });
  }
});

app.post('/api/diet/feedback', requireStudentApi, async (req, res) => {
  const menuItemId = Number(req.body.menuItemId);
  const rating = Number(req.body.rating);
  if (!Number.isSafeInteger(menuItemId) || menuItemId <= 0 || ![-1, 1].includes(rating)) {
    return res.status(400).json({ message: 'Choose a recommendation and mark it helpful or not helpful.' });
  }

  try {
    const food = await get('SELECT id, name, category FROM menu_items WHERE id = ?', [menuItemId]);
    if (!food) {
      return res.status(404).json({ message: 'That recommendation is no longer available.' });
    }
    const nutrition = getNutrition(food);
    await withTransaction(async (transaction) => {
      await transaction.run(
        'DELETE FROM diet_feedback WHERE user_id = ? AND menu_item_id = ?',
        [req.accountUser.id, food.id]
      );
      await transaction.run(
        `INSERT INTO diet_feedback
         (user_id, menu_item_id, rating, calories, protein, carbohydrates, fat, fiber)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.accountUser.id, food.id, rating,
          nutrition.calories, nutrition.protein, nutrition.carbohydrates, nutrition.fat, nutrition.fiber
        ]
      );
    });
    res.json({ message: 'Thanks. Your feedback will help personalize future suggestions.' });
  } catch (error) {
    console.error('Error saving diet recommendation feedback:', error);
    res.status(500).json({ message: 'Unable to save your recommendation feedback.' });
  }
});

app.use('/api/admin', requireAdminApi);

app.get('/api/admin/diet-insights', async (req, res) => {
  try {
    res.json(await dietService.getAdminInsights());
  } catch (error) {
    console.error('Error loading diet insights:', error);
    res.status(500).json({ message: 'Unable to load diet insights.' });
  }
});

app.get('/api/admin/feedback', async (req, res) => {
  try {
    const feedback = await all(
      `SELECT f.id, f.category, f.message, f.status, f.created_at,
              u.full_name, u.username,
              EXISTS (
                SELECT 1 FROM client_feedback_photos p WHERE p.feedback_id = f.id
              ) AS has_photo
       FROM client_feedback f
       JOIN users u ON u.id = f.user_id
       ORDER BY CASE f.status WHEN 'new' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END, f.id DESC
       LIMIT 200`
    );
    res.json(feedback);
  } catch (error) {
    console.error('Error loading submitted client feedback:', error);
    res.status(500).json({ message: 'Unable to load submitted client feedback.' });
  }
});

app.get('/api/admin/feedback/:id/photo', async (req, res) => {
  const feedbackId = Number(req.params.id);
  if (!Number.isSafeInteger(feedbackId) || feedbackId <= 0) {
    return res.status(400).json({ message: 'Choose a valid feedback item.' });
  }
  try {
    const photo = await get(
      'SELECT mime_type, photo_data FROM client_feedback_photos WHERE feedback_id = ?',
      [feedbackId]
    );
    if (!photo) return res.status(404).json({ message: 'No photo was found for that feedback.' });
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff'
    });
    res.type(photo.mime_type).send(photo.photo_data);
  } catch (error) {
    console.error('Error loading submitted client feedback photo:', error);
    res.status(500).json({ message: 'Unable to load that feedback photo.' });
  }
});

app.patch('/api/admin/feedback/:id/status', async (req, res) => {
  const feedbackId = Number(req.params.id);
  const status = typeof req.body.status === 'string' ? req.body.status : '';
  if (!Number.isSafeInteger(feedbackId) || feedbackId <= 0 || !CLIENT_FEEDBACK_STATUSES.has(status)) {
    return res.status(400).json({ message: 'Choose a valid feedback item and review status.' });
  }

  try {
    const existing = await get('SELECT id FROM client_feedback WHERE id = ?', [feedbackId]);
    if (!existing) {
      return res.status(404).json({ message: 'That feedback item could not be found.' });
    }
    await run('UPDATE client_feedback SET status = ? WHERE id = ?', [status, feedbackId]);
    res.json({ message: 'Feedback review status updated.', id: feedbackId, status });
  } catch (error) {
    console.error('Error updating client feedback status:', error);
    res.status(500).json({ message: 'Unable to update the feedback review status.' });
  }
});

app.patch('/api/admin/users/:id/email', async (req, res) => {
  const userId = Number(req.params.id);
  const email = normalizeEmail(req.body.email);
  if (!Number.isSafeInteger(userId) || userId <= 0 || !isValidEmail(email)) {
    return res.status(400).json({ message: 'Enter a valid student email address.' });
  }

  try {
    const student = await get("SELECT id, email FROM users WHERE id = ? AND role = 'staff'", [userId]);
    if (!student) {
      return res.status(404).json({ message: 'Student account not found.' });
    }
    const existingEmail = await get('SELECT id FROM users WHERE email = ? AND id <> ?', [email, userId]);
    if (existingEmail) {
      return res.status(409).json({ message: 'That email address is already linked to another account.' });
    }
    await withTransaction(async (transaction) => {
      await transaction.run('UPDATE users SET email = ? WHERE id = ?', [email, userId]);
      if (student.email !== email) {
        await transaction.run('DELETE FROM password_reset_tokens WHERE user_id = ?', [userId]);
      }
    });
    res.json({ message: 'Student recovery email saved.' });
  } catch (error) {
    console.error('Error saving student recovery email:', error);
    res.status(500).json({ message: 'Unable to save the student recovery email.' });
  }
});

app.patch('/api/admin/users/:id/recovery-whatsapp', async (req, res) => {
  const userId = Number(req.params.id);
  const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
  if (!Number.isSafeInteger(userId) || userId <= 0 ||
      (phone && !/^\+[1-9]\d{7,14}$/.test(phone))) {
    return res.status(400).json({ message: 'Enter a WhatsApp number in international format, for example +263771234567.' });
  }
  if (phone && req.body.confirmed !== true) {
    return res.status(400).json({ message: 'Confirm that the student agreed to use this number for password recovery.' });
  }

  try {
    const student = await get(
      "SELECT id, recovery_whatsapp FROM users WHERE id = ? AND role = 'staff'",
      [userId]
    );
    if (!student) {
      return res.status(404).json({ message: 'Student account not found.' });
    }
    await withTransaction(async (transaction) => {
      await transaction.run(
        'UPDATE users SET recovery_whatsapp = ? WHERE id = ?',
        [phone || null, userId]
      );
      if (student.recovery_whatsapp !== (phone || null)) {
        await transaction.run('DELETE FROM password_reset_tokens WHERE user_id = ?', [userId]);
      }
    });
    res.json({ message: phone ? 'Confirmed WhatsApp recovery number saved.' : 'WhatsApp recovery number removed.' });
  } catch (error) {
    console.error('Error saving student WhatsApp recovery number:', error);
    res.status(500).json({ message: 'Unable to save the WhatsApp recovery number.' });
  }
});

app.patch('/api/admin/users/:id/monthly-account', async (req, res) => {
  const userId = Number(req.params.id);
  const enabled = req.body.enabled;
  if (!Number.isSafeInteger(userId) || userId <= 0 || typeof enabled !== 'boolean') {
    return res.status(400).json({ message: 'Choose a valid client and monthly billing approval setting.' });
  }

  try {
    const client = await get("SELECT id FROM users WHERE id = ? AND role = 'staff'", [userId]);
    if (!client) {
      return res.status(404).json({ message: 'Client account not found.' });
    }
    await run('UPDATE users SET monthly_account_enabled = ? WHERE id = ?', [enabled, userId]);
    res.json({
      message: enabled ? 'Monthly billing approved for this client.' : 'Monthly billing disabled for this client.',
      enabled
    });
  } catch (error) {
    console.error('Error updating client monthly billing approval:', error);
    res.status(500).json({ message: 'Unable to update monthly billing approval.' });
  }
});

app.get('/api/admin/summary', async (req, res) => {
  try {
    const revenueDay = getCurrentRevenueDayRange();
    const totals = await get(`
      SELECT
        SUM(CASE WHEN created_at >= ? AND created_at < ? AND status NOT IN ('Awaiting Payment', 'Payment Failed') THEN 1 ELSE 0 END) AS total_orders,
        COALESCE(SUM(
          CASE
            WHEN status = 'Collected' AND collected_at >= ? AND collected_at < ? THEN total
            ELSE 0
          END
        ), 0) AS revenue,
        SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'Delivered' AND delivered_at >= ? AND delivered_at < ? THEN 1 ELSE 0 END) AS delivered
      FROM orders
    `, [revenueDay.start, revenueDay.end, revenueDay.start, revenueDay.end, revenueDay.start, revenueDay.end]);

    const users = await all(
      'SELECT id, full_name, username, role, email, recovery_whatsapp, wallet_balance_cents, monthly_account_enabled FROM users ORDER BY created_at DESC'
    );

    res.json({
      totals,
      users
    });
  } catch (error) {
    console.error('Error loading admin summary:', error);
    res.status(500).json({ message: 'Unable to load admin summary.' });
  }
});

app.get('/api/admin/monthly-invoices', async (req, res) => {
  const range = getBillingPeriodRange(req.query.period);
  if (!range) {
    return res.status(400).json({ message: 'Choose a billing month in YYYY-MM format.' });
  }

  try {
    const invoices = await all(
      `SELECT i.id, i.user_id, i.billing_period, i.total_cents, i.status,
              i.created_at, i.paid_at, u.full_name, u.username
       FROM monthly_invoices i
       JOIN users u ON u.id = i.user_id
       WHERE i.billing_period = ?
       ORDER BY CASE i.status WHEN 'unpaid' THEN 0 ELSE 1 END, u.full_name, i.id`,
      [range.period]
    );
    if (invoices.length) {
      const invoiceOrders = await all(
        `SELECT mio.invoice_id, o.id AS order_id, o.total, o.status, o.created_at
         FROM monthly_invoice_orders mio
         JOIN orders o ON o.id = mio.order_id
         WHERE mio.invoice_id IN (${invoices.map(() => '?').join(', ')})
         ORDER BY o.created_at, o.id`,
        invoices.map((invoice) => invoice.id)
      );
      const ordersByInvoice = new Map();
      for (const order of invoiceOrders) {
        const key = String(order.invoice_id);
        const orders = ordersByInvoice.get(key) || [];
        orders.push(order);
        ordersByInvoice.set(key, orders);
      }
      invoices.forEach((invoice) => {
        invoice.orders = ordersByInvoice.get(String(invoice.id)) || [];
        invoice.total_cents = Number(invoice.total_cents);
      });
    }
    res.json({ period: range.period, invoices });
  } catch (error) {
    console.error('Error loading monthly invoices:', error);
    res.status(500).json({ message: 'Unable to load monthly invoices.' });
  }
});

app.post('/api/admin/monthly-invoices/generate', async (req, res) => {
  const range = getBillingPeriodRange(req.body.period);
  if (!range) {
    return res.status(400).json({ message: 'Choose a billing month in YYYY-MM format.' });
  }
  if (!range.isClosed) {
    return res.status(400).json({ message: 'Statements can only be generated for a month that has ended.' });
  }

  try {
    const result = await withTransaction(async (transaction) => {
      const eligibleOrders = await transaction.all(
        `SELECT o.id, o.user_id, o.total
         FROM orders o
         WHERE o.payment_method = 'monthly'
           AND o.status IN ('Collected', 'Delivered')
           AND o.user_id IS NOT NULL
           AND o.created_at >= ? AND o.created_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM monthly_invoice_orders mio WHERE mio.order_id = o.id
           )
         ORDER BY o.user_id, o.id`,
        [range.start, range.end]
      );
      const ordersByClient = new Map();
      for (const order of eligibleOrders) {
        const key = String(order.user_id);
        const orders = ordersByClient.get(key) || [];
        const totalCents = Math.round(Number(order.total) * 100);
        if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
          throw new Error(`Order ${order.id} has an invalid total and cannot be invoiced.`);
        }
        orders.push({ id: order.id, totalCents });
        ordersByClient.set(key, orders);
      }

      let statementsUpdated = 0;
      for (const [userId, orders] of ordersByClient) {
        let invoice = await transaction.get(
          `SELECT id, total_cents
           FROM monthly_invoices
           WHERE user_id = ? AND billing_period = ? AND status = 'unpaid'
           ORDER BY id DESC
           LIMIT 1`,
          [userId, range.period]
        );
        if (!invoice) {
          const createdInvoice = await transaction.run(
            `INSERT INTO monthly_invoices (user_id, billing_period, created_by)
             VALUES (?, ?, ?)`,
            [userId, range.period, req.adminUser.id]
          );
          invoice = { id: createdInvoice.id, total_cents: 0 };
        }

        let addedCents = 0;
        for (const order of orders) {
          addedCents += order.totalCents;
          await transaction.run(
            'INSERT INTO monthly_invoice_orders (invoice_id, order_id) VALUES (?, ?)',
            [invoice.id, order.id]
          );
        }
        const updatedCents = Number(invoice.total_cents) + addedCents;
        if (!Number.isSafeInteger(updatedCents)) {
          throw new Error(`Invoice for client ${userId} exceeds the supported total.`);
        }
        await transaction.run(
          'UPDATE monthly_invoices SET total_cents = ? WHERE id = ? AND status = \'unpaid\'',
          [updatedCents, invoice.id]
        );
        statementsUpdated += 1;
      }
      return { statementsUpdated, ordersAdded: eligibleOrders.length };
    });
    res.json({
      message: result.ordersAdded
        ? `Added ${result.ordersAdded} completed order${result.ordersAdded === 1 ? '' : 's'} to ${result.statementsUpdated} monthly statement${result.statementsUpdated === 1 ? '' : 's'}.`
        : 'No completed, unbilled monthly orders were found for that month.',
      ...result
    });
  } catch (error) {
    console.error('Error generating monthly invoices:', error);
    res.status(500).json({ message: 'Unable to generate monthly statements.' });
  }
});

app.patch('/api/admin/monthly-invoices/:id/pay', async (req, res) => {
  const invoiceId = Number(req.params.id);
  if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
    return res.status(400).json({ message: 'Choose a valid monthly statement.' });
  }

  try {
    const result = await withTransaction(async (transaction) => {
      const update = await transaction.run(
        `UPDATE monthly_invoices
         SET status = 'paid', paid_at = CURRENT_TIMESTAMP, paid_by = ?
         WHERE id = ? AND status = 'unpaid'`,
        [req.adminUser.id, invoiceId]
      );
      if (update.changes !== 1) {
        const invoice = await transaction.get('SELECT status FROM monthly_invoices WHERE id = ?', [invoiceId]);
        const error = new Error(invoice ? 'This statement has already been paid.' : 'Monthly statement not found.');
        error.statusCode = invoice ? 409 : 404;
        throw error;
      }
      return transaction.get('SELECT id, status, paid_at FROM monthly_invoices WHERE id = ?', [invoiceId]);
    });
    res.json({ message: 'Monthly statement marked as paid.', invoice: result });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error recording monthly invoice payment:', error);
    res.status(500).json({ message: 'Unable to record statement payment.' });
  }
});

app.post('/api/admin/cashiers', async (req, res) => {
  try {
    const fullName = typeof req.body.fullName === 'string' ? req.body.fullName.trim() : '';
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const password = req.body.password;
    const role = req.body.role === 'rider' ? 'rider' : 'cashier';
    const roleLabel = role === 'rider' ? 'Rider' : 'Cashier';
    if (!fullName || !username || typeof password !== 'string') {
      return res.status(400).json({ message: 'Enter the name, username, and password.' });
    }
    if (password.length < 14) {
      return res.status(400).json({ message: `${roleLabel} passwords must be at least 14 characters long.` });
    }
    if (username.length > 100 || fullName.length > 255) {
      return res.status(400).json({ message: 'The name or username is too long.' });
    }
    if (await get('SELECT id FROM users WHERE username = ?', [username])) {
      return res.status(409).json({ message: 'That username is already in use.' });
    }

    await run(
      'INSERT INTO users (full_name, username, password, role) VALUES (?, ?, ?, ?)',
      [fullName, username, await hashPassword(password), role]
    );
    res.status(201).json({ message: `${roleLabel} account created for ${fullName}.` });
  } catch (error) {
    console.error('Error creating cashier account:', error);
    res.status(500).json({ message: 'Unable to create cashier account.' });
  }
});

app.get('/api/cashier/inventory', requireCashierOrAdminApi, async (req, res) => {
  try {
    const items = await all(
      'SELECT id, name, unit, current_quantity, reorder_level FROM inventory_items ORDER BY name'
    );
    const movements = await all(
      `SELECT m.id, m.inventory_item_id, m.movement_date, m.quantity, m.type,
              i.name AS item_name, i.unit, u.full_name AS recorder_name,
              u.username AS recorder_username, u.role AS recorder_role
       FROM inventory_movements m
       JOIN inventory_items i ON i.id = m.inventory_item_id
       LEFT JOIN users u ON u.id = m.created_by
       ORDER BY m.movement_date, m.id`
    );
    const balances = new Map(items.map((item) => [
      Number(item.id),
      Math.round(Number(item.current_quantity) * 1000)
    ]));
    for (const movement of movements) {
      const itemId = Number(movement.inventory_item_id);
      const quantity = Math.round(Number(movement.quantity) * 1000);
      const currentOpening = balances.get(itemId);
      if (currentOpening === undefined) continue;
      balances.set(
        itemId,
        currentOpening + (movement.type === 'used' ? quantity : movement.type === 'received' ? -quantity : 0)
      );
    }

    const ledgerByDay = new Map();
    for (const movement of movements) {
      const itemId = Number(movement.inventory_item_id);
      const movementDate = movement.movement_date;
      const date = movement.movement_date instanceof Date
        ? [
          movementDate.getFullYear(),
          String(movementDate.getMonth() + 1).padStart(2, '0'),
          String(movementDate.getDate()).padStart(2, '0')
        ].join('-')
        : String(movementDate).slice(0, 10);
      const key = `${date}:${itemId}`;
      let ledger = ledgerByDay.get(key);
      if (!ledger) {
        const opening = balances.get(itemId);
        if (opening === undefined) continue;
        ledger = {
          date,
          item_name: movement.item_name,
          unit: movement.unit,
          opening,
          used: 0,
          added: 0,
          closing: opening,
          recorded_by: []
        };
        ledgerByDay.set(key, ledger);
      }
      // Who recorded the stock on this day: "Admin" for administrators,
      // otherwise the staff member's name.
      const recorder = movement.recorder_role === 'admin'
        ? 'Admin'
        : String(movement.recorder_name || movement.recorder_username || '').trim();
      if (recorder && !ledger.recorded_by.includes(recorder)) ledger.recorded_by.push(recorder);

      const quantity = Math.round(Number(movement.quantity) * 1000);
      if (movement.type === 'used') {
        ledger.used += quantity;
        ledger.closing -= quantity;
      } else if (movement.type === 'received') {
        ledger.added += quantity;
        ledger.closing += quantity;
      }
      balances.set(itemId, ledger.closing);
    }

    const ledger = Array.from(ledgerByDay.values(), (entry) => ({
      ...entry,
      opening: entry.opening / 1000,
      used: entry.used / 1000,
      added: entry.added / 1000,
      closing: entry.closing / 1000
    }))
      .sort((left, right) => right.date.localeCompare(left.date) || left.item_name.localeCompare(right.item_name));
    res.json({ items, ledger });
  } catch (error) {
    console.error('Error loading stock inventory:', error);
    res.status(500).json({ message: 'Unable to load stock inventory.' });
  }
});

async function recordInventoryMovement(req, res, type) {
  try {
    const inventoryItemId = Number(req.body.inventoryItemId);
    const quantity = parseInventoryQuantity(req.body.quantity);
    if (!Number.isSafeInteger(inventoryItemId) || inventoryItemId <= 0 || quantity === null) {
      return res.status(400).json({ message: 'Select a stock item and enter a quantity up to three decimal places.' });
    }

    const item = await withTransaction(async (transaction) => {
      const existing = await transaction.get(
        'SELECT id, name, unit, current_quantity FROM inventory_items WHERE id = ?',
        [inventoryItemId]
      );
      if (!existing) {
        const error = new Error('That stock item could not be found.');
        error.statusCode = 404;
        throw error;
      }

      const update = type === 'used'
        ? await transaction.run(
          'UPDATE inventory_items SET current_quantity = current_quantity - ? WHERE id = ? AND current_quantity >= ?',
          [quantity, inventoryItemId, quantity]
        )
        : await transaction.run(
          'UPDATE inventory_items SET current_quantity = current_quantity + ? WHERE id = ? AND current_quantity <= ?',
          [quantity, inventoryItemId, 999999999.999 - quantity]
        );
      if (update.changes !== 1) {
        const error = type === 'used'
          ? new Error(`Only ${Number(existing.current_quantity)} ${existing.unit} of ${existing.name} are currently in stock.`)
          : new Error('The resulting stock quantity is too large to save.');
        error.statusCode = type === 'used' ? 409 : 400;
        throw error;
      }

      await transaction.run(
        `INSERT INTO inventory_movements
          (inventory_item_id, movement_date, quantity, type, created_by)
         VALUES (?, ?, ?, ?, ?)`,
        [inventoryItemId, getCurrentMenuDay().date, quantity, type, req.accountUser.id]
      );
      return transaction.get(
        'SELECT id, name, unit, current_quantity FROM inventory_items WHERE id = ?',
        [inventoryItemId]
      );
    });

    res.status(201).json({
      message: type === 'used'
        ? `Recorded ${quantity} ${item.unit} of ${item.name} used.`
        : `Added ${quantity} ${item.unit} of ${item.name} to stock.`,
      item
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error(`Error recording inventory ${type}:`, error);
    res.status(500).json({ message: 'Unable to update stock inventory.' });
  }
}

app.post('/api/cashier/stock-usage', requireCashierOrAdminApi, (req, res) => {
  return recordInventoryMovement(req, res, 'used');
});

app.post('/api/cashier/stock-receipts', requireCashierOrAdminApi, (req, res) => {
  return recordInventoryMovement(req, res, 'received');
});

// Admin sets the amount at which a stock item shows "Running low" (0 = no warning).
app.put('/api/admin/inventory/:id/reorder-level', async (req, res) => {
  const itemId = Number(req.params.id);
  const level = Number(req.body?.reorderLevel);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ message: 'Choose a stock item.' });
  }
  if (!Number.isFinite(level) || level < 0 || level > 100000) {
    return res.status(400).json({ message: 'Enter a warning level between 0 and 100000.' });
  }
  try {
    const item = await get('SELECT id, name, unit FROM inventory_items WHERE id = ?', [itemId]);
    if (!item) return res.status(404).json({ message: 'That stock item was not found.' });
    const rounded = Math.round(level * 1000) / 1000;
    await run('UPDATE inventory_items SET reorder_level = ? WHERE id = ?', [rounded, itemId]);
    return res.json({ id: itemId, reorder_level: rounded });
  } catch (error) {
    console.error('Unable to save the low-stock level:', error.message);
    return res.status(500).json({ message: 'Unable to save the low-stock level.' });
  }
});

app.get('/api/cashier/students', requireCashierOrAdminApi, async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    if (search.length < 2) {
      return res.status(400).json({ message: 'Enter at least two characters to find a student.' });
    }
    const students = await all(
      `SELECT id, full_name, username, wallet_balance_cents
       FROM users
       WHERE role = 'staff' AND (username LIKE ? OR full_name LIKE ?)
       ORDER BY full_name
       LIMIT 25`,
      [`%${search}%`, `%${search}%`]
    );
    res.json({
      students: students.map((student) => ({
        id: student.id,
        fullName: student.full_name,
        username: student.username,
        balanceCents: Number(student.wallet_balance_cents)
      }))
    });
  } catch (error) {
    console.error('Error searching student accounts:', error);
    res.status(500).json({ message: 'Unable to search student accounts.' });
  }
});

app.post('/api/cashier/deposits', requireCashierOrAdminApi, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const amount = typeof req.body.amount === 'string' || typeof req.body.amount === 'number'
      ? String(req.body.amount).trim()
      : '';
    if (!username || !/^\d+(?:\.\d{1,2})?$/.test(amount)) {
      return res.status(400).json({ message: 'Select a student and enter a valid deposit amount.' });
    }
    const amountCents = Math.round(Number(amount) * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return res.status(400).json({ message: 'Deposit amount must be greater than zero.' });
    }

    const result = await withTransaction(async (transaction) => {
      const student = await transaction.get(
        "SELECT id, full_name, username FROM users WHERE username = ? AND role = 'staff'",
        [username]
      );
      if (!student) {
        const error = new Error('Student account not found. Check the username and try again.');
        error.statusCode = 404;
        throw error;
      }
      await transaction.run(
        'UPDATE users SET wallet_balance_cents = wallet_balance_cents + ? WHERE id = ?',
        [amountCents, student.id]
      );
      await transaction.run(
        `INSERT INTO account_transactions (user_id, amount_cents, type, created_by)
         VALUES (?, ?, 'deposit', ?)`,
        [student.id, amountCents, req.accountUser.id]
      );
      const updated = await transaction.get(
        'SELECT wallet_balance_cents FROM users WHERE id = ?',
        [student.id]
      );
      return { student, balanceCents: Number(updated.wallet_balance_cents) };
    });
    res.status(201).json({
      message: `Deposited $${(amountCents / 100).toFixed(2)} for ${result.student.full_name}.`,
      student: {
        fullName: result.student.full_name,
        username: result.student.username,
        balanceCents: result.balanceCents
      }
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error recording student deposit:', error);
    res.status(500).json({ message: 'Unable to record deposit.' });
  }
});

app.get('/api/cashier/transactions', requireCashierOrAdminApi, async (req, res) => {
  try {
    const students = await all(
      `SELECT full_name, username, wallet_balance_cents AS balance_cents
       FROM users
       WHERE role = 'staff'
       ORDER BY full_name`
    );
    const transactions = await all(
      `SELECT t.id, t.amount_cents, t.type, t.created_at,
              u.full_name AS student_name, u.username AS student_username,
              c.full_name AS recorded_by
       FROM account_transactions t
       JOIN users u ON u.id = t.user_id
       LEFT JOIN users c ON c.id = t.created_by
       ORDER BY t.id DESC
       LIMIT 40`
    );
    const accountsByUsername = new Map(students.map((student) => [
      student.username,
      {
        student_name: student.full_name,
        student_username: student.username,
        balance_cents: Number(student.balance_cents),
        transactions: []
      }
    ]));
    for (const transaction of transactions) {
      accountsByUsername.get(transaction.student_username)?.transactions.push(transaction);
    }
    res.json({ accounts: Array.from(accountsByUsername.values()) });
  } catch (error) {
    console.error('Error loading credit transactions:', error);
    res.status(500).json({ message: 'Unable to load recent credit transactions.' });
  }
});

app.get('/api/admin/revenue', async (req, res) => {
  try {
    const revenueDay = getCurrentRevenueDayRange();
    const sales = await all(`
      SELECT
        o.id AS order_id,
        o.customer_name,
        o.collected_at,
        mi.name AS item_name,
        oi.quantity,
        oi.unit_price
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      JOIN menu_items mi ON mi.id = oi.menu_item_id
      WHERE o.status = 'Collected'
        AND o.collected_at >= ?
        AND o.collected_at < ?
      ORDER BY o.collected_at DESC, o.id DESC, mi.name
    `, [revenueDay.start, revenueDay.end]);

    res.json({
      sales: sales.map((sale) => ({
        ...sale,
        quantity: Number(sale.quantity),
        unit_price: Number(sale.unit_price),
        line_total: Number(sale.quantity) * Number(sale.unit_price)
      }))
    });
  } catch (error) {
    console.error('Error loading revenue details:', error);
    res.status(500).json({ message: 'Unable to load purchased items.' });
  }
});

app.post('/api/admin/password', async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ message: 'Enter your current password and a new password.' });
    }
    if (newPassword.length < 14) {
      return res.status(400).json({ message: 'Your new password must be at least 14 characters long.' });
    }
    if (!await verifyPassword(currentPassword, req.adminUser.password)) {
      return res.status(401).json({ message: 'Your current password is incorrect.' });
    }

    const updatedPasswordHash = await hashPassword(newPassword);
    await run(
      'UPDATE users SET password = ?, session_version = session_version + 1 WHERE id = ?',
      [updatedPasswordHash, req.adminUser.id]
    );
    const updatedAdmin = await get(
      'SELECT id, role, password, session_version FROM users WHERE id = ?',
      [req.adminUser.id]
    );
    setAdminSessionCookie(req, res, updatedAdmin);
    res.json({ message: 'Administrator password updated.' });
  } catch (error) {
    console.error('Error changing administrator password:', error);
    res.status(500).json({ message: 'Unable to update administrator password.' });
  }
});

app.get('/api/menu', async (req, res) => {
  try {
    const today = getCurrentMenuDay();
    const menuItems = await all(
      `SELECT mi.id, mi.name, mi.description, mi.price, mi.category, mi.image, mi.stock_quantity
       FROM menu_items mi
       JOIN menu_schedule ms ON ms.menu_item_id = mi.id
       WHERE ms.day_of_week = ?
       ORDER BY mi.category, mi.id`,
      [today.dayOfWeek]
    );
    res.json({ ...today, items: menuItems });
  } catch (error) {
    console.error('Error fetching menu:', error);
    res.status(500).json({ message: 'Failed to load menu items' });
  }
});

app.get('/api/admin/menu-schedule', async (req, res) => {
  try {
    const menuItems = await all(
      'SELECT id, name, description, price, category, image, stock_quantity FROM menu_items ORDER BY category, id'
    );
    const schedule = await all('SELECT day_of_week, menu_item_id FROM menu_schedule');
    res.json({
      weekdays: WEEKDAY_NAMES,
      menuItems,
      schedule: schedule.map((entry) => ({
        dayOfWeek: Number(entry.day_of_week),
        menuItemId: Number(entry.menu_item_id)
      }))
    });
  } catch (error) {
    console.error('Error fetching weekly menu schedule:', error);
    res.status(500).json({ message: 'Failed to load weekly menu schedule.' });
  }
});

app.put('/api/admin/menu-schedule', async (req, res) => {
  try {
    const { schedule } = req.body;
    if (!Array.isArray(schedule)) {
      return res.status(400).json({ message: 'A weekly menu schedule is required.' });
    }

    const menuItems = await all('SELECT id FROM menu_items');
    const menuItemIds = new Set(menuItems.map((item) => Number(item.id)));
    const entries = [];
    const seen = new Set();

    for (const assignment of schedule) {
      if (!assignment || typeof assignment !== 'object') {
        return res.status(400).json({ message: 'The schedule contains an invalid meal assignment.' });
      }

      const dayOfWeek = Number(assignment.dayOfWeek);
      const menuItemId = Number(assignment.menuItemId);
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6 || !menuItemIds.has(menuItemId)) {
        return res.status(400).json({ message: 'The schedule contains an invalid weekday or menu item.' });
      }

      const key = `${dayOfWeek}:${menuItemId}`;
      if (seen.has(key)) {
        return res.status(400).json({ message: 'The schedule contains a duplicate meal assignment.' });
      }
      seen.add(key);
      entries.push({ dayOfWeek, menuItemId });
    }

    if (entries.length === 0) {
      return res.status(400).json({ message: 'Schedule at least one meal before saving.' });
    }

    await replaceMenuSchedule(entries);
    res.json({ message: 'Weekly menu schedule saved.' });
  } catch (error) {
    console.error('Error saving weekly menu schedule:', error);
    res.status(500).json({ message: 'Failed to save weekly menu schedule.' });
  }
});

app.put('/api/admin/menu-stock', async (req, res) => {
  try {
    const { stockQuantities } = req.body;
    if (!Array.isArray(stockQuantities)) {
      return res.status(400).json({ message: 'Meal plate counts are required.' });
    }

    const menuItems = await all('SELECT id FROM menu_items');
    const menuItemIds = new Set(menuItems.map((item) => Number(item.id)));
    const seen = new Set();
    for (const entry of stockQuantities) {
      const menuItemId = Number(entry?.menuItemId);
      const quantity = Number(entry?.quantity);
      if (!Number.isSafeInteger(menuItemId) || !menuItemIds.has(menuItemId) ||
          !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1000000 || seen.has(menuItemId)) {
        return res.status(400).json({ message: 'Enter a valid whole-number plate count for each meal.' });
      }
      seen.add(menuItemId);
    }

    await withTransaction(async (transaction) => {
      for (const entry of stockQuantities) {
        await transaction.run(
          'UPDATE menu_items SET stock_quantity = ? WHERE id = ?',
          [Number(entry.quantity), Number(entry.menuItemId)]
        );
      }
    });

    res.json({ message: 'Meal plate counts saved.' });
  } catch (error) {
    console.error('Error saving meal plate counts:', error);
    res.status(500).json({ message: 'Unable to save meal plate counts.' });
  }
});

// Loads the items of many orders in a few queries (not one query per order),
// so the kitchen screen and admin page stay quick as the order history grows.
async function attachOrderItems(orders, { withDescription = false } = {}) {
  const itemsByOrderId = new Map();
  const ids = orders.map((order) => order.id);
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    const rows = await all(
      `SELECT oi.*, mi.name AS item_name${withDescription ? ', mi.description' : ''}
       FROM order_items oi
       JOIN menu_items mi ON mi.id = oi.menu_item_id
       WHERE oi.order_id IN (${chunk.map(() => '?').join(', ')})
       ORDER BY oi.id`,
      chunk
    );
    for (const row of rows) {
      const key = String(row.order_id);
      if (!itemsByOrderId.has(key)) itemsByOrderId.set(key, []);
      itemsByOrderId.get(key).push(row);
    }
  }
  return orders.map((order) => ({ ...order, items: itemsByOrderId.get(String(order.id)) || [] }));
}

// ---------------------------------------------------------------------------
// Which orders the kitchen screen and admin load. By default only today's
// orders plus any still in progress from earlier days, so the lists stay small
// as the history grows. ?date=YYYY-MM-DD loads one past day (the history view).
// "Today" is the kitchen's day (APP_TIMEZONE, Africa/Harare), not the server's.
// ---------------------------------------------------------------------------
const KITCHEN_TIME_ZONE = dietService.TIME_ZONE || 'Africa/Harare';
const ACTIVE_ORDER_STATUS_LIST = ['Pending', 'Preparing', 'Ready for Pickup', 'Out for Delivery'];
// EcoCash orders the customer has not paid (yet) never reach the kitchen.
const UNPAID_STATUSES_SQL = "('Awaiting Payment', 'Payment Failed')";

function kitchenDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: KITCHEN_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Start and end of a kitchen day as UTC database timestamps (orders are saved in UTC).
function kitchenDayRange(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  const noonUtc = new Date(Date.UTC(year, month - 1, day, 12));
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: KITCHEN_TIME_ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(noonUtc).map((part) => [part.type, part.value]));
  const offsetMs = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - noonUtc.getTime();
  const start = new Date(Date.UTC(year, month - 1, day) - offsetMs);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const toDb = (date) => date.toISOString().slice(0, 19).replace('T', ' ');
  return { start: toDb(start), end: toDb(end) };
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Returns the orders for the request's scope, or null if ?date= is invalid.
async function loadOrdersForScope(query) {
  if (query.scope === 'all') {
    return all('SELECT * FROM orders ORDER BY created_at DESC, id DESC');
  }
  if (query.date !== undefined && query.date !== '') {
    if (!isValidDateString(query.date)) return null;
    const range = kitchenDayRange(query.date);
    return all(
      `SELECT * FROM orders WHERE created_at >= ? AND created_at < ? AND status NOT IN ${UNPAID_STATUSES_SQL}
       ORDER BY created_at DESC, id DESC`,
      [range.start, range.end]
    );
  }
  const today = kitchenDayRange(kitchenDateString());
  return all(
    `SELECT * FROM orders
     WHERE ((created_at >= ? AND created_at < ?) OR status IN (${ACTIVE_ORDER_STATUS_LIST.map(() => '?').join(', ')}))
       AND status NOT IN ${UNPAID_STATUSES_SQL}
     ORDER BY created_at DESC, id DESC`,
    [today.start, today.end, ...ACTIVE_ORDER_STATUS_LIST]
  );
}

app.get('/api/orders', requireAdminApi, async (req, res) => {
  try {
    const orders = await loadOrdersForScope(req.query);
    if (!orders) return res.status(400).json({ message: 'Choose a valid date.' });
    res.json(await attachOrderItems(orders, { withDescription: true }));
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ message: 'Failed to load orders' });
  }
});

// ---------------------------------------------------------------------------
// Shared order helpers (student app and self-order kiosk)
// ---------------------------------------------------------------------------
// Checks the requested items against today's menu and prices them from the
// database (never from the browser). Returns { lines, totalCents } or { error }.
async function priceOrderLines(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return { error: 'Please select at least one item.' };
  }
  const today = getCurrentMenuDay();
  const menuItems = await all(
    `SELECT mi.id, mi.name, mi.price
     FROM menu_items mi
     JOIN menu_schedule ms ON ms.menu_item_id = mi.id
     WHERE ms.day_of_week = ?`,
    [today.dayOfWeek]
  );
  const menuMap = new Map(menuItems.map((item) => [Number(item.id), item]));
  let totalCents = 0;
  const linesById = new Map();

  for (const item of items) {
    const menuItem = menuMap.get(Number(item && item.id));
    if (!menuItem) {
      return { error: `Menu item ${item && item.id} is not available.` };
    }
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      return { error: 'Each item must have a quantity greater than zero.' };
    }
    const key = Number(menuItem.id);
    const combinedQuantity = (linesById.get(key)?.quantity || 0) + quantity;
    if (!Number.isSafeInteger(combinedQuantity)) {
      return { error: 'The requested meal quantity is invalid.' };
    }
    if (combinedQuantity > MAX_PLATES_PER_ITEM) {
      return { error: `You can order up to ${MAX_PLATES_PER_ITEM} plates of ${menuItem.name} at a time.` };
    }
    const unitPriceCents = Math.round(Number(menuItem.price) * 100);
    if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents < 0 || !Number.isSafeInteger(unitPriceCents * quantity)) {
      return { error: 'The order total is invalid.' };
    }
    totalCents += unitPriceCents * quantity;
    linesById.set(key, { menu_item_id: menuItem.id, quantity: combinedQuantity, unit_price: menuItem.price });
  }
  if (!Number.isSafeInteger(totalCents)) {
    return { error: 'The order total is invalid.' };
  }
  return { lines: Array.from(linesById.values()), totalCents };
}

// Takes the plates out of stock and saves the order lines, inside the order's
// transaction. Throws a 409 error if a meal has run out.
async function reserveOrderLines(transaction, orderId, lines, createdBy) {
  for (const line of lines) {
    const stockUpdate = await transaction.run(
      `UPDATE menu_items
       SET stock_quantity = stock_quantity - ?
       WHERE id = ? AND stock_quantity >= ?`,
      [line.quantity, line.menu_item_id, line.quantity]
    );
    if (stockUpdate.changes !== 1) {
      const meal = await transaction.get('SELECT name, stock_quantity FROM menu_items WHERE id = ?', [line.menu_item_id]);
      const message = !meal || Number(meal.stock_quantity) === 0
        ? `Sorry, ${meal?.name || 'this meal'} is sold out. Please choose another meal.`
        : Number(meal.stock_quantity) === 1
          ? `Sorry, only 1 plate of ${meal.name} is available. Please reduce the quantity or choose another meal.`
          : `Sorry, only ${Number(meal.stock_quantity)} plates of ${meal.name} are available. Please reduce the quantity or choose another meal.`;
      const error = new Error(message);
      error.statusCode = 409;
      throw error;
    }
    await transaction.run(
      `INSERT INTO stock_movements (menu_item_id, quantity_change, type, order_id, created_by)
       VALUES (?, ?, 'order', ?, ?)`,
      [line.menu_item_id, -line.quantity, orderId, createdBy]
    );
    await transaction.run(
      'INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price) VALUES (?, ?, ?, ?)',
      [orderId, line.menu_item_id, line.quantity, line.unit_price]
    );
  }
}

// ---------------------------------------------------------------------------
// Self-order kiosk: a tablet in the kitchen where walk-in customers without an
// account order and pay at the counter. An administrator turns a tablet into a
// kiosk once (its own long-lived device cookie, no admin session is left on
// it). "Sign out all kiosks" in the admin page invalidates every kiosk cookie.
// ---------------------------------------------------------------------------
const KIOSK_COOKIE = 'foodieKioskDevice';
const KIOSK_DEVICE_DURATION_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_KIOSK_ORDERS = positiveIntFromEnv('MAX_ACTIVE_KIOSK_ORDERS', 20);
const MAX_KIOSK_ORDERS_PER_10_MINUTES = positiveIntFromEnv('MAX_KIOSK_ORDERS_PER_10_MINUTES', 40);

async function getKioskVersion() {
  const row = await get('SELECT setting_value FROM app_settings WHERE setting_key = ?', ['kiosk_version']);
  return row ? String(row.setting_value) : '1';
}

function signKioskToken(payloadObject) {
  const payload = Buffer.from(JSON.stringify(payloadObject)).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(`kiosk.${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}

async function getKioskDevice(req) {
  const token = getCookie(req, KIOSK_COOKIE);
  if (!token) return null;
  const [payload, providedSignature, extra] = token.split('.');
  if (!payload || !providedSignature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(`kiosk.${payload}`).digest();
  const actual = Buffer.from(providedSignature, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || !data.deviceId || Number(data.expiresAt) < Date.now()) return null;
  if (String(data.version) !== await getKioskVersion()) return null;
  return data;
}

async function requireKioskApi(req, res, next) {
  try {
    const device = await getKioskDevice(req);
    if (!device) {
      return res.status(401).json({ message: 'This tablet is not set up as a kiosk. Ask the kitchen manager.' });
    }
    req.kioskDevice = device;
    next();
  } catch (error) {
    console.error('Error verifying kiosk device:', error);
    res.status(500).json({ message: 'Unable to check this kiosk right now.' });
  }
}

// Confirms an administrator's username and password without signing them in,
// using the same lockout as the normal login.
async function confirmAdminCredentials(req, res) {
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!username || !password) {
    res.status(400).json({ message: 'Enter the administrator username and password.' });
    return null;
  }
  const blockedMinutes = loginBlockedFor(req.ip, username);
  if (blockedMinutes) {
    res.status(429).json({ message: `Too many wrong passwords. Please wait ${blockedMinutes} minute${blockedMinutes === 1 ? '' : 's'} and try again.` });
    return null;
  }
  const user = await get('SELECT * FROM users WHERE username = ?', [username]);
  if (!user || user.role !== 'admin' || !await verifyPassword(password, user.password)) {
    recordLoginFailure(req.ip, username);
    res.status(401).json({ message: 'Only an administrator can do this. Check the username and password.' });
    return null;
  }
  clearLoginFailures(username);
  return user;
}

app.get('/api/kiosk/status', async (req, res) => {
  try {
    res.json({ active: Boolean(await getKioskDevice(req)) });
  } catch (error) {
    console.error('Error checking kiosk status:', error);
    res.status(500).json({ message: 'Unable to check this kiosk right now.' });
  }
});

app.post('/api/kiosk/activate', async (req, res) => {
  try {
    const admin = await confirmAdminCredentials(req, res);
    if (!admin) return;
    const token = signKioskToken({
      deviceId: crypto.randomBytes(8).toString('hex'),
      version: await getKioskVersion(),
      activatedBy: Number(admin.id),
      expiresAt: Date.now() + KIOSK_DEVICE_DURATION_MS
    });
    res.cookie(KIOSK_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: KIOSK_DEVICE_DURATION_MS
    });
    // A public tablet must never stay signed in as staff.
    clearAdminSessionCookie(req, res);
    clearAccountSessionCookie(req, res);
    res.json({ message: 'This tablet is now a self-order kiosk.' });
  } catch (error) {
    console.error('Error activating kiosk:', error);
    res.status(500).json({ message: 'Unable to set up the kiosk right now.' });
  }
});

app.post('/api/kiosk/deactivate', async (req, res) => {
  try {
    const admin = await confirmAdminCredentials(req, res);
    if (!admin) return;
    res.clearCookie(KIOSK_COOKIE, { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/' });
    res.json({ message: 'Kiosk mode is off on this tablet.' });
  } catch (error) {
    console.error('Error deactivating kiosk:', error);
    res.status(500).json({ message: 'Unable to turn off the kiosk right now.' });
  }
});

app.post('/api/admin/kiosk/sign-out-all', requireAdminApi, async (req, res) => {
  try {
    const next = String(Number(await getKioskVersion()) + 1 || Date.now());
    await withTransaction(async (transaction) => {
      await transaction.run('DELETE FROM app_settings WHERE setting_key = ?', ['kiosk_version']);
      await transaction.run('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)', ['kiosk_version', next]);
    });
    res.json({ message: 'Every kiosk tablet has been signed out. Set each one up again to use it.' });
  } catch (error) {
    console.error('Error signing out kiosks:', error);
    res.status(500).json({ message: 'Unable to sign out the kiosks right now.' });
  }
});

app.post('/api/kiosk/orders', requireKioskApi, async (req, res) => {
  try {
    const name = typeof req.body.customerName === 'string' ? req.body.customerName.replace(/\s+/g, ' ').trim() : '';
    if (name.length < 2 || name.length > 40) {
      return res.status(400).json({ message: 'Please enter your name (2 to 40 letters) so we can call you.' });
    }
    const dining = req.body.dining === 'eat-in' ? 'Eat in' : req.body.dining === 'takeaway' ? 'Takeaway' : null;
    if (!dining) {
      return res.status(400).json({ message: 'Choose eat in or takeaway.' });
    }
    const priced = await priceOrderLines(req.body.items);
    if (priced.error) {
      return res.status(400).json({ message: priced.error });
    }
    const rateKey = `kiosk:${req.kioskDevice.deviceId}`;
    if (recentOrdersFor(rateKey).length >= MAX_KIOSK_ORDERS_PER_10_MINUTES) {
      return res.status(429).json({ message: 'The kitchen is very busy. Please order at the counter.' });
    }
    const order = await withTransaction(async (transaction) => {
      const active = await transaction.get(
        `SELECT COUNT(*) AS count FROM orders
         WHERE order_source = 'kiosk' AND status IN ('Pending', 'Preparing', 'Ready for Pickup')`
      );
      if (Number(active.count) >= MAX_ACTIVE_KIOSK_ORDERS) {
        const error = new Error('The kitchen is very busy. Please order at the counter.');
        error.statusCode = 429;
        throw error;
      }
      const created = await transaction.run(
        `INSERT INTO orders (user_id, customer_name, phone, address, note, total, payment_method, status,
                             order_type, delivery_fee, order_source)
         VALUES (NULL, ?, '', 'Pickup', ?, ?, 'cash', 'Pending', 'pickup', 0, 'kiosk')`,
        [name, `Kiosk · ${dining}`, (priced.totalCents / 100).toFixed(2)]
      );
      await reserveOrderLines(transaction, created.id, priced.lines, null);
      return transaction.get('SELECT id, customer_name, note, total, status, created_at FROM orders WHERE id = ?', [created.id]);
    });
    recordPlacedOrder(rateKey);
    res.status(201).json({ message: 'Order placed.', order });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error creating kiosk order:', error);
    res.status(500).json({ message: 'Sorry, the order could not be placed. Please try again or order at the counter.' });
  }
});

app.post('/api/orders', requireStudentApi, async (req, res) => {
  try {
    const { phone, address, note, items, orderType, paymentMethod, deliveryLat, deliveryLng } = req.body;
    if (!['cash', 'credit', 'monthly', 'ecocash'].includes(paymentMethod)) {
      return res.status(400).json({ message: 'Choose cash, EcoCash, student credit, or monthly billing to place the order.' });
    }
    const isEcocash = paymentMethod === 'ecocash';
    let ecocashNumber = null;
    if (isEcocash) {
      if (!paynow.isConfigured()) {
        return res.status(503).json({ message: 'EcoCash payments are not available yet. Please choose another way to pay.' });
      }
      ecocashNumber = paynow.normaliseEcocashNumber(req.body.ecocashPhone || phone);
      if (!ecocashNumber) {
        return res.status(400).json({ message: 'Enter your EcoCash number, for example 0771 234 567 or 0781 234 567.' });
      }
    }
    const selectedOrderType = String(orderType || 'pickup').toLowerCase();
    const isDelivery = selectedOrderType === 'delivery';

    if (!['pickup', 'delivery'].includes(selectedOrderType)) {
      return res.status(400).json({ message: 'Choose pickup or delivery.' });
    }
    const latitude = isDelivery ? delivery.parseCoordinate(deliveryLat, 90) : null;
    const longitude = isDelivery ? delivery.parseCoordinate(deliveryLng, 180) : null;
    if (latitude === undefined || longitude === undefined || (latitude === null) !== (longitude === null)) {
      return res.status(400).json({ message: 'Your live location is invalid. Please share it again.' });
    }
    if (isDelivery && latitude === null) {
      return res.status(400).json({ message: 'Share your live location so the rider can find you.' });
    }

    if (typeof phone !== 'string' || !phone.trim() || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'Please complete the form and select at least one item.' });
    }
    if (!/^\+?[0-9][0-9 -]{6,18}$/.test(phone.trim())) {
      return res.status(400).json({ message: 'Enter a valid phone number, for example 0771 234 567 or +263 771 234 567.' });
    }

    if (isDelivery && (typeof address !== 'string' || address.trim().length < 3)) {
      return res.status(400).json({ message: 'Enter the name of your residence for delivery.' });
    }
    if (isDelivery && address.trim().length > 200) {
      return res.status(400).json({ message: 'The residence name is too long.' });
    }

    const finalAddress = isDelivery ? String(address).trim() : 'Pickup';
    const deliveryFeeCents = isDelivery ? delivery.DELIVERY_FEE_CENTS : 0;

    const priced = await priceOrderLines(items);
    if (priced.error) {
      return res.status(400).json({ message: priced.error });
    }
    const orderItems = priced.lines;
    const totalCents = deliveryFeeCents + priced.totalCents;

    if (!Number.isSafeInteger(totalCents)) {
      return res.status(400).json({ message: 'The order total is invalid.' });
    }
    if (!canPlaceAnotherOrder(req.accountUser.id)) {
      return res.status(429).json({
        message: `You have placed ${MAX_ORDERS_PER_10_MINUTES} orders in the last 10 minutes. Please wait a few minutes before ordering again.`
      });
    }
    const orderResult = await withTransaction(async (transaction) => {
      if (paymentMethod === 'cash') {
        const active = await transaction.get(
          `SELECT COUNT(*) AS count FROM orders
           WHERE user_id = ? AND payment_method = 'cash'
             AND status IN ('Pending', 'Preparing', 'Ready for Pickup', 'Out for Delivery')`,
          [req.accountUser.id]
        );
        if (Number(active.count) >= MAX_ACTIVE_CASH_ORDERS) {
          const error = new Error(
            `You already have ${Number(active.count)} unpaid cash orders waiting. ` +
            'Collect or pay for them before placing another cash order, or pay with student credit.'
          );
          error.statusCode = 409;
          throw error;
        }
      }
      if (isEcocash) {
        const waiting = await transaction.get(
          "SELECT id FROM orders WHERE user_id = ? AND status = 'Awaiting Payment'",
          [req.accountUser.id]
        );
        if (waiting) {
          const error = new Error('You already have an EcoCash payment waiting. Approve or cancel it before placing another order.');
          error.statusCode = 409;
          throw error;
        }
      }
      if (paymentMethod === 'monthly') {
        const client = await transaction.get(
          "SELECT monthly_account_enabled FROM users WHERE id = ? AND role = 'staff'",
          [req.accountUser.id]
        );
        if (!client || !client.monthly_account_enabled) {
          const error = new Error('Monthly billing is available only to clients approved by an administrator.');
          error.statusCode = 403;
          throw error;
        }
      }
      const orderResult = await transaction.run(
        `INSERT INTO orders (user_id, customer_name, phone, address, note, total, payment_method, status,
                             order_type, delivery_fee, delivery_code, delivery_lat, delivery_lng, payment_phone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.accountUser.id,
          req.accountUser.full_name,
          String(phone).trim(),
          finalAddress,
          typeof note === 'string' ? note.slice(0, 500) : '',
          (totalCents / 100).toFixed(2),
          paymentMethod,
          isEcocash ? 'Awaiting Payment' : 'Pending',
          isDelivery ? 'delivery' : 'pickup',
          (deliveryFeeCents / 100).toFixed(2),
          isDelivery ? delivery.newDeliveryCode() : null,
          latitude,
          longitude,
          ecocashNumber
        ]
      );
      await reserveOrderLines(transaction, orderResult.id, orderItems, req.accountUser.id);
      if (isEcocash) {
        await transaction.run('UPDATE orders SET payment_reference = ? WHERE id = ?', [
          `TK-${orderResult.id}-${crypto.randomBytes(3).toString('hex')}`,
          orderResult.id
        ]);
      }
      if (paymentMethod === 'credit') {
        const debit = await transaction.run(
          `UPDATE users
           SET wallet_balance_cents = wallet_balance_cents - ?
           WHERE id = ? AND wallet_balance_cents >= ?`,
          [totalCents, req.accountUser.id, totalCents]
        );
        if (debit.changes !== 1) {
          const student = await transaction.get(
            'SELECT wallet_balance_cents FROM users WHERE id = ?',
            [req.accountUser.id]
          );
          const error = new Error(
            `Not enough credit. This order costs $${(totalCents / 100).toFixed(2)}; ` +
            `your balance is $${(Number(student.wallet_balance_cents) / 100).toFixed(2)}.`
          );
          error.statusCode = 402;
          throw error;
        }
        const student = await transaction.get(
          'SELECT wallet_balance_cents FROM users WHERE id = ?',
          [req.accountUser.id]
        );
        await transaction.run(
          `INSERT INTO account_transactions (user_id, amount_cents, type, order_id)
           VALUES (?, ?, 'purchase', ?)`,
          [req.accountUser.id, -totalCents, orderResult.id]
        );
        const order = await transaction.get('SELECT * FROM orders WHERE id = ?', [orderResult.id]);
        return { order, balanceCents: Number(student.wallet_balance_cents) };
      }
      const order = await transaction.get('SELECT * FROM orders WHERE id = ?', [orderResult.id]);
      const student = await transaction.get(
        'SELECT wallet_balance_cents FROM users WHERE id = ?',
        [req.accountUser.id]
      );
      return { order, balanceCents: Number(student.wallet_balance_cents) };
    });
    recordPlacedOrder(req.accountUser.id);
    if (isEcocash) {
      // The order is saved and the plates are held; now ask EcoCash to charge the phone.
      const started = await startOrderEcocashPayment(req, orderResult.order, req.accountUser);
      if (!started.ok) {
        return res.status(502).json({ message: started.message });
      }
      return res.status(202).json({
        message: 'Check your phone and enter your EcoCash PIN to pay.',
        order: { ...orderResult.order, status: 'Awaiting Payment' },
        payment: { status: 'awaiting', instructions: started.instructions },
        balanceCents: orderResult.balanceCents
      });
    }
    const createdItems = await all(
      `SELECT oi.*, mi.name AS item_name
       FROM order_items oi
       JOIN menu_items mi ON mi.id = oi.menu_item_id
       WHERE oi.order_id = ?`,
      [orderResult.order.id]
    );

    res.status(201).json({
      message: 'Order placed successfully.',
      order: { ...orderResult.order, items: createdItems },
      balanceCents: orderResult.balanceCents
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error creating order:', error);
    res.status(500).json({ message: 'Failed to place order.' });
  }
});

// Puts the plates of a cancelled or unpaid order back into stock.
async function releaseOrderStock(transaction, orderId, by) {
  const reservation = await transaction.get(
    "SELECT id FROM stock_movements WHERE order_id = ? AND type = 'order' LIMIT 1",
    [orderId]
  );
  if (!reservation) return;
  const items = await transaction.all(
    'SELECT menu_item_id, quantity FROM order_items WHERE order_id = ?',
    [orderId]
  );
  for (const item of items) {
    await transaction.run(
      'UPDATE menu_items SET stock_quantity = stock_quantity + ? WHERE id = ?',
      [item.quantity, item.menu_item_id]
    );
    await transaction.run(
      `INSERT INTO stock_movements (menu_item_id, quantity_change, type, order_id, created_by)
       VALUES (?, ?, 'restock', ?, ?)`,
      [item.menu_item_id, item.quantity, orderId, by]
    );
  }
}

// ---------------------------------------------------------------------------
// EcoCash at checkout (through Paynow). The order is saved as
// "Awaiting Payment" with its plates held. It moves to "Pending" (and onto the
// kitchen screen) only when Paynow confirms the money; a cancelled, failed or
// expired payment becomes "Payment Failed" and the plates go back into stock.
// ---------------------------------------------------------------------------
const ECOCASH_PAYMENT_WINDOW_MS = 15 * 60 * 1000;
const ECOCASH_MIN_CHECK_GAP_MS = 4000;

function dbNow() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

// Database times are UTC; Postgres hands them back as Date objects, the others as text.
function dbTimeMs(value) {
  if (!value) return 0;
  if (value instanceof Date) return value.getTime();
  const time = new Date(`${String(value).replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(String(value)) ? '' : 'Z'}`).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function publicBaseUrl(req) {
  const configured = String(process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return `${req.protocol}://${req.get('host')}`;
}

async function failEcocashOrder(orderId, reason) {
  return withTransaction(async (transaction) => {
    const update = await transaction.run(
      "UPDATE orders SET status = 'Payment Failed', payment_checked_at = ? WHERE id = ? AND status = 'Awaiting Payment'",
      [dbNow(), orderId]
    );
    if (update.changes === 1) {
      await releaseOrderStock(transaction, orderId, null);
      console.log(`EcoCash order ${orderId} not paid: ${reason}`);
    }
    return transaction.get('SELECT * FROM orders WHERE id = ?', [orderId]);
  });
}

async function markEcocashOrderPaid(order, result) {
  const expectedCents = Math.round(Number(order.total) * 100);
  if (result.amount !== null && Math.round(result.amount * 100) !== expectedCents) {
    console.error(`EcoCash order ${order.id}: Paynow amount ${result.amount} does not match ${order.total}; left for a manual check.`);
    return order;
  }
  if (result.reference && order.payment_reference && result.reference !== order.payment_reference) {
    console.error(`EcoCash order ${order.id}: Paynow reference does not match; left for a manual check.`);
    return order;
  }
  const now = dbNow();
  await run(
    "UPDATE orders SET status = 'Pending', paid_at = ?, payment_checked_at = ? WHERE id = ? AND status = 'Awaiting Payment'",
    [now, now, order.id]
  );
  return get('SELECT * FROM orders WHERE id = ?', [order.id]);
}

// Asks Paynow how an "Awaiting Payment" order stands and updates it.
async function refreshEcocashOrder(order, { force = false } = {}) {
  if (!order || order.status !== 'Awaiting Payment') return order;
  const age = Date.now() - dbTimeMs(order.created_at);
  const lastCheck = dbTimeMs(order.payment_checked_at);
  if (!force && Date.now() - lastCheck < ECOCASH_MIN_CHECK_GAP_MS) return order;
  if (!order.payment_poll_url) {
    return age > 2 * 60 * 1000 ? failEcocashOrder(order.id, 'payment never started') : order;
  }
  try {
    await run('UPDATE orders SET payment_checked_at = ? WHERE id = ?', [dbNow(), order.id]);
    const result = await paynow.checkPayment(order.payment_poll_url);
    if (result.paid) return markEcocashOrderPaid(order, result);
    if (result.failed) return failEcocashOrder(order.id, `Paynow status "${result.status}"`);
  } catch (error) {
    console.error(`Unable to check EcoCash order ${order.id}:`, error.message);
  }
  if (age > ECOCASH_PAYMENT_WINDOW_MS) return failEcocashOrder(order.id, 'not approved within 15 minutes');
  return get('SELECT * FROM orders WHERE id = ?', [order.id]);
}

async function startOrderEcocashPayment(req, order, account) {
  try {
    const user = await get('SELECT email FROM users WHERE id = ?', [account.id]);
    const base = publicBaseUrl(req);
    const started = await paynow.startEcocashPayment({
      reference: order.payment_reference,
      amount: Number(order.total),
      phone: order.payment_phone,
      email: user && user.email,
      resultUrl: `${base}/api/paynow/result`,
      returnUrl: `${base}/home.html`,
      description: `THE-KITCHEN-order-${order.id}`
    });
    await run('UPDATE orders SET payment_poll_url = ? WHERE id = ?', [started.pollUrl, order.id]);
    return { ok: true, instructions: started.instructions };
  } catch (error) {
    console.error(`Unable to start EcoCash payment for order ${order.id}:`, error.message);
    await failEcocashOrder(order.id, 'payment could not start');
    return {
      ok: false,
      message: error.fromPaynow
        ? `EcoCash: ${error.message}`
        : 'EcoCash could not start the payment right now. Please try again or choose another way to pay.'
    };
  }
}

function describeEcocashOrder(order) {
  if (order.status === 'Awaiting Payment') {
    return { status: 'awaiting', orderStatus: order.status, message: 'Waiting for you to enter your EcoCash PIN on your phone.' };
  }
  if (order.status === 'Payment Failed') {
    return { status: 'failed', orderStatus: order.status, message: 'The EcoCash payment was not completed, so the order was not sent to the kitchen.' };
  }
  return { status: 'paid', orderStatus: order.status, message: 'Payment received. Your order has gone to the kitchen.' };
}

app.get('/api/payments/options', (req, res) => {
  res.json({ ecocash: paynow.isConfigured() });
});

app.get('/api/orders/:id/payment', requireStudentApi, async (req, res) => {
  try {
    const order = await get(
      "SELECT * FROM orders WHERE id = ? AND user_id = ? AND payment_method = 'ecocash'",
      [req.params.id, req.accountUser.id]
    );
    if (!order) return res.status(404).json({ message: 'Order not found.' });
    res.json(describeEcocashOrder(await refreshEcocashOrder(order)));
  } catch (error) {
    console.error('Error checking EcoCash payment:', error);
    res.status(500).json({ message: 'Unable to check the payment right now.' });
  }
});

app.post('/api/orders/:id/payment/cancel', requireStudentApi, async (req, res) => {
  try {
    let order = await get(
      "SELECT * FROM orders WHERE id = ? AND user_id = ? AND payment_method = 'ecocash'",
      [req.params.id, req.accountUser.id]
    );
    if (!order) return res.status(404).json({ message: 'Order not found.' });
    // Check first, in case the customer paid a moment ago.
    order = await refreshEcocashOrder(order, { force: true });
    if (order.status === 'Awaiting Payment') {
      order = await failEcocashOrder(order.id, 'cancelled by the customer');
    }
    res.json(describeEcocashOrder(order));
  } catch (error) {
    console.error('Error cancelling EcoCash payment:', error);
    res.status(500).json({ message: 'Unable to cancel the payment right now.' });
  }
});

// Paynow calls this when a payment changes. The message is only a nudge:
// after its signature is checked we ask Paynow again through the stored link.
app.post('/api/paynow/result', express.text({ type: () => true, limit: '20kb' }), async (req, res) => {
  try {
    const result = paynow.readResultMessage(req.body);
    const order = result.reference
      ? await get("SELECT * FROM orders WHERE payment_reference = ? AND payment_method = 'ecocash'", [result.reference])
      : null;
    if (order) await refreshEcocashOrder(order, { force: true });
    res.type('text/plain').send('OK');
  } catch (error) {
    console.error('Rejected Paynow result message:', error.message);
    res.status(400).type('text/plain').send('Rejected');
  }
});

// Safety net in case Paynow's result call never arrives: check waiting
// payments every minute and close those older than 15 minutes.
async function sweepEcocashPayments() {
  try {
    const waiting = await all("SELECT * FROM orders WHERE status = 'Awaiting Payment' ORDER BY id LIMIT 50");
    for (const order of waiting) {
      await refreshEcocashOrder(order, { force: true });
    }
  } catch (error) {
    console.error('Error checking waiting EcoCash payments:', error.message);
  }
}

app.patch('/api/orders/:id/status', requireCashierOrAdminApi, async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['Pending', 'Preparing', 'Ready for Pickup', 'Out for Delivery', 'Delivered', 'Collected', 'Cancelled'];

    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status provided.' });
    }

    let codeError = null;
    const updatedOrder = await withTransaction(async (transaction) => {
      const order = await transaction.get('SELECT * FROM orders WHERE id = ?', [req.params.id]);
      if (!order) {
        const error = new Error('Order not found.');
        error.statusCode = 404;
        throw error;
      }
      if (order.status === status) return order;
      if (['Awaiting Payment', 'Payment Failed'].includes(order.status)) {
        const error = new Error('This EcoCash order has not been paid, so the kitchen cannot change it.');
        error.statusCode = 409;
        throw error;
      }
      if (order.status === 'Cancelled') {
        const error = new Error('A cancelled order cannot be changed.');
        error.statusCode = 409;
        throw error;
      }
      if (['Collected', 'Delivered'].includes(order.status)) {
        const error = new Error('A completed order cannot be changed.');
        error.statusCode = 409;
        throw error;
      }
      if (status === 'Collected' && !['Pending', 'Preparing', 'Ready for Pickup'].includes(order.status)) {
        const error = new Error('Only an active pickup order can be marked collected.');
        error.statusCode = 409;
        throw error;
      }
      const isDeliveryOrder = order.order_type === 'delivery';
      if (isDeliveryOrder && status === 'Collected') {
        const error = new Error("This is a delivery order. The rider marks it delivered with the student's code.");
        error.statusCode = 409;
        throw error;
      }
      if (!isDeliveryOrder && ['Out for Delivery', 'Delivered'].includes(status)) {
        const error = new Error('This is a pickup order. Mark it collected instead.');
        error.statusCode = 409;
        throw error;
      }
      if (status === 'Out for Delivery' && order.status !== 'Ready for Pickup') {
        const error = new Error('Mark the order ready before it goes out for delivery.');
        error.statusCode = 409;
        throw error;
      }
      if (status === 'Delivered') {
        if (order.status !== 'Out for Delivery') {
          const error = new Error('Only an order that is out for delivery can be marked delivered.');
          error.statusCode = 409;
          throw error;
        }
        // Administrators can already see the code, so only cashiers are locked out.
        codeError = await delivery.checkDeliveryCode(transaction, order, req.body.code, {
          exempt: req.accountUser.role === 'admin'
        });
        if (codeError) return null;
      }
      const nowUtc = new Date().toISOString().slice(0, 19).replace('T', ' ');
      let update;
      if (status === 'Collected') {
        update = await transaction.run(
          'UPDATE orders SET status = ?, collected_at = ? WHERE id = ? AND status = ?',
          [status, nowUtc, req.params.id, order.status]
        );
      } else if (status === 'Delivered') {
        update = await transaction.run(
          'UPDATE orders SET status = ?, collected_at = ?, delivered_at = ? WHERE id = ? AND status = ?',
          [status, nowUtc, nowUtc, req.params.id, order.status]
        );
      } else if (status === 'Out for Delivery') {
        update = await transaction.run(
          'UPDATE orders SET status = ?, dispatched_at = ? WHERE id = ? AND status = ?',
          [status, nowUtc, req.params.id, order.status]
        );
      } else {
        update = await transaction.run(
          'UPDATE orders SET status = ? WHERE id = ? AND status = ?',
          [status, req.params.id, order.status]
        );
      }
      if (update.changes !== 1) {
        const error = new Error('The order changed before this update. Refresh and try again.');
        error.statusCode = 409;
        throw error;
      }
      // Paid EcoCash orders are refunded as student credit (the money is already in the business account).
      const paidEcocash = order.payment_method === 'ecocash' && order.paid_at;
      if (status === 'Cancelled' && order.user_id && (order.payment_method === 'credit' || paidEcocash)) {
        const refundCents = Math.round(Number(order.total) * 100);
        await transaction.run(
          'UPDATE users SET wallet_balance_cents = wallet_balance_cents + ? WHERE id = ?',
          [refundCents, order.user_id]
        );
        await transaction.run(
          `INSERT INTO account_transactions (user_id, amount_cents, type, order_id, created_by)
           VALUES (?, ?, 'refund', ?, ?)`,
          [order.user_id, refundCents, order.id, req.accountUser.id]
        );
      }
      if (status === 'Cancelled') {
        await releaseOrderStock(transaction, order.id, req.accountUser.id);
      }
      return transaction.get('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    });
    if (codeError) throw codeError;
    delivery.notifyOrder(updatedOrder);
    if (updatedOrder && updatedOrder.user_id && ['Collected', 'Delivered'].includes(updatedOrder.status)) {
      dietService.syncOrderMeals(Number(updatedOrder.user_id))
        .then(() => dietService.invalidateCohort())
        .catch((error) => console.error('Error adding collected order to food diary:', error));
    }
    res.json({ message: 'Order status updated.', order: updatedOrder });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Error updating status:', error);
    res.status(500).json({ message: 'Failed to update order status.' });
  }
});

// ---------------------------------------------------------------------------
// Delivery: Kitchen Runner (rider app) and live tracking
// ---------------------------------------------------------------------------
app.get('/api/rider/jobs', requireRiderApi, async (req, res) => {
  try {
    let name = req.accountUser.full_name || req.accountUser.username;
    if (!name) {
      // Admin sessions only load the id and role, so look the name up.
      const row = await get('SELECT full_name, username FROM users WHERE id = ?', [req.accountUser.id]);
      name = (row && (row.full_name || row.username)) || 'Kitchen staff';
    }
    res.json({ rider: { id: Number(req.accountUser.id), name, role: req.accountUser.role || 'admin' }, ...(await delivery.riderJobs(req.accountUser.id)) });
  } catch (error) {
    console.error('Error loading rider jobs:', error);
    res.status(500).json({ message: 'Unable to load delivery jobs.' });
  }
});

app.post('/api/rider/jobs/:id/:action', requireRiderApi, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || !['accept', 'release', 'pickup', 'deliver'].includes(req.params.action)) {
    return res.status(404).json({ message: 'Not found.' });
  }
  try {
    const order = await delivery.changeJob(orderId, req.accountUser.id, req.params.action, req.body || {});
    if (req.params.action === 'deliver' && order.user_id) {
      dietService.syncOrderMeals(Number(order.user_id))
        .then(() => dietService.invalidateCohort())
        .catch((error) => console.error('Error adding delivered order to food diary:', error));
    }
    const messages = { accept: 'Order accepted.', release: 'Order released for another rider.', pickup: 'Picked up. Drive safely!', deliver: 'Delivered. Great job!' };
    res.json({ message: messages[req.params.action], status: order.status });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
    console.error('Error updating delivery job:', error);
    res.status(500).json({ message: 'Unable to update the delivery.' });
  }
});

const riderLocationTimes = new Map();
app.post('/api/rider/location', requireRiderApi, async (req, res) => {
  const last = riderLocationTimes.get(req.accountUser.id) || 0;
  if (Date.now() - last < 3000) return res.json({ updated: 0, throttled: true });
  riderLocationTimes.set(req.accountUser.id, Date.now());
  try {
    res.json(await delivery.updateRiderLocation(req.accountUser.id, req.body || {}));
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
    console.error('Error saving rider location:', error);
    res.status(500).json({ message: 'Unable to save location.' });
  }
});

app.get('/api/account/orders/:id/track', requireStudentApi, async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId)) return res.status(404).json({ message: 'Order not found.' });
  try {
    const tracking = await delivery.trackOrder(orderId, req.accountUser.id);
    if (!tracking) return res.status(404).json({ message: 'Order not found.' });
    res.json(tracking);
  } catch (error) {
    console.error('Error tracking order:', error);
    res.status(500).json({ message: 'Unable to load tracking.' });
  }
});

app.get('/api/delivery/config', (req, res) => {
  res.json({ fee: delivery.DELIVERY_FEE_CENTS / 100, kitchen: delivery.KITCHEN });
});

app.get('/api/restaurant/orders', requireCashierOrAdminApi, async (req, res) => {
  try {
    // The full history (scope=all) is only for the admin's CSV download.
    const orders = await loadOrdersForScope({ date: req.query.date });
    if (!orders) return res.status(400).json({ message: 'Choose a valid date.' });
    if (req.accountUser.role !== 'admin') orders.forEach((order) => { delete order.delivery_code; });
    res.json(await attachOrderItems(orders));
  } catch (error) {
    console.error('Error fetching restaurant orders:', error);
    res.status(500).json({ message: 'unable to load restaurant orders' });
  }
});

// Admin delivery board: live delivery orders, riders and today's totals.
app.get('/api/admin/deliveries', async (req, res) => {
  try {
    const view = ['active', 'today', 'all'].includes(req.query.view) ? req.query.view : 'active';
    res.set('Cache-Control', 'private, no-store');
    res.json(await delivery.adminBoard(view));
  } catch (error) {
    console.error('Error loading the delivery board:', error);
    res.status(500).json({ message: 'Unable to load deliveries.' });
  }
});

app.post('/api/admin/deliveries/:id/rider', async (req, res) => {
  const orderId = Number(req.params.id);
  const raw = req.body ? req.body.riderId : undefined;
  const riderId = raw === null || raw === '' ? null : Number(raw);
  if (!Number.isInteger(orderId) || orderId < 1 || (riderId !== null && (!Number.isInteger(riderId) || riderId < 1))) {
    return res.status(400).json({ message: 'Invalid order or rider.' });
  }
  try {
    const order = await delivery.assignRider(orderId, riderId);
    res.json({ message: riderId ? `Order #${order.id} was given to the rider.` : `Order #${order.id} is open for any rider again.` });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
    console.error('Error assigning a rider:', error);
    res.status(500).json({ message: 'Unable to assign the rider.' });
  }
});

// Anything not matched above: a plain "not found" (no server details).
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ message: 'Not found.' });
  }
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

// Last safety net for unexpected errors (for example broken JSON in a request):
// a short message for the browser, the details only in the server log.
// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  const status = Number(error.status || error.statusCode) || 500;
  if (status >= 500) console.error('Unhandled error:', error);
  const message = status === 400 && error.type === 'entity.parse.failed'
    ? 'The request could not be read. Please try again.'
    : status === 413 ? 'That request is too large.'
      : status < 500 ? 'The request could not be completed.' : 'Something went wrong. Please try again.';
  if (res.headersSent) return next(error);
  if (req.path.startsWith('/api/') || req.is('application/json')) {
    return res.status(status).json({ message });
  }
  res.status(status).type('text/plain').send(message);
});

async function startServer() {
  await initializeDatabase();
  try {
    await applyMenuImages();
  } catch (error) {
    console.error('Unable to update menu photos:', error);
  }
  try {
    await reminders.ensureVapidKeys();
    reminders.startScheduler();
  } catch (error) {
    console.error('Unable to start phone reminders:', error);
  }
  setInterval(sweepEcocashPayments, 60 * 1000).unref();
  app.listen(PORT, HOST, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Network access: http://YOUR_PC_IP:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
