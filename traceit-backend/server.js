/**
 * server.js
 * ---------
 * The plain Node/Express entry point of the TRACEIT backend.
 *
 * WHY IT EXISTS
 * -------------
 * Firebase Cloud Functions need the paid Blaze plan on new projects. This
 * server runs the EXACT same business logic (functions/api.js) on free
 * hosting like Render - no credit card required. It is what the website
 * talks to instead of Cloud Functions.
 *
 * SECURITY
 * --------
 * Every /api route (except /api/health) verifies the caller's Firebase ID
 * token (sent as "Authorization: Bearer <token>"). The token proves who the
 * user is; api.js then checks what they may do. The Gemini key and the
 * Cloudinary secret live only in this server's environment variables.
 *
 * ENV VARS REQUIRED IN PRODUCTION (set them in Render -> Environment):
 *   GEMINI_API_KEY             - your Google Gemini key (server-side secret)
 *   FIREBASE_SERVICE_ACCOUNT   - the JSON of a Firebase service-account key
 *   CLOUDINARY_CLOUD_NAME      - from your Cloudinary dashboard
 *   CLOUDINARY_API_KEY         - from Cloudinary -> View API Keys
 *   CLOUDINARY_API_SECRET      - from Cloudinary -> View API Keys
 */

require('dotenv').config();

const express = require('express');
const { auth } = require('./firebase');
const api = require('./api');
const cloudinary = require('./cloudinary');
const whatsapp = require('./whatsapp');
const whatsappCloud = require('./whatsappCloud');
const { AppError } = require('./util/errors');

const app = express();
const PORT = process.env.PORT || 8080;

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

// CORS: the website (Firebase Hosting) is a different origin, so allow any
// origin to call this API. Authentication still protects every route.
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------------------
// WhatsApp Cloud API webhook (Meta calls this - NO auth token, it is verified
// by signature instead).
// ---------------------------------------------------------------------------

// GET: Meta verifies the webhook by sending a challenge; we only answer it
// when the verify token matches the one we configured.
app.get('/api/whatsapp/webhook', whatsappCloud.handleWebhookGet);

// POST: Meta posts inbound messages here. The body must stay RAW so we can
// verify Meta's HMAC signature over the exact bytes, so this route parses
// the body itself (express.raw) and is registered BEFORE the global JSON
// parser below - otherwise the signature check could never pass.
app.post('/api/whatsapp/webhook', express.raw({ type: '*/*' }), whatsappCloud.handleWebhookPost);

app.use(express.json({ limit: '1mb' }));

/** Verify the Firebase ID token and attach the user's uid to the request. */
async function requireUser(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Please sign in first.', code: 'unauthenticated' });
  }
  try {
    const decoded = await auth.verifyIdToken(token);
    req.uid = decoded.uid;
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Your session is not valid. Please sign in again.', code: 'unauthenticated' });
  }
}

/**
 * Wrap an async handler: run it, send its result, and convert AppErrors
 * into proper HTTP status codes with friendly messages. Technical details
 * stay in the server log - never sent to the browser.
 */
function handler(fn) {
  return async (req, res) => {
    try {
      const result = await fn({ data: req.body || {}, uid: req.uid });
      // The frontend expects the same { data: ... } shape the Firebase
      // callable SDK used, so switching hosting didn't change the app code.
      res.json({ data: result });
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'internal';
      const statusMap = {
        unauthenticated: 401,
        'permission-denied': 403,
        'not-found': 404,
        'invalid-argument': 400,
        'resource-exhausted': 429,
        'failed-precondition': 409,
        'already-exists': 409,
      };
      const status = statusMap[code] || 500;
      const message = code === 'internal'
        ? 'Something went wrong. Please try again.'
        : error.message;
      console.error(`[traceit] ${req.method} ${req.path} ->`, error && error.message ? error.message : error);
      res.status(status).json({ error: message, code });
    }
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Health check - lets Render confirm the server is alive.
app.get('/api/health', (req, res) => {
  // The assistant runs on Google Gemini when that key is set.
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  res.json({
    ok: true,
    name: 'traceit-backend',
    time: new Date().toISOString(),
    aiProvider: geminiConfigured ? 'gemini' : 'groq',
    geminiConfigured,
    groqConfigured: Boolean(process.env.GROQ_API_KEY),
    cloudinaryConfigured: Boolean(
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    ),
    whatsapp: whatsapp.getStatus(),
    whatsappCloud: whatsappCloud.getStatus(),
  });
});

// AI assistant (the browser never talks to Groq directly).
app.post('/api/chat', requireUser, handler(async ({ data, uid }) => {
  // Reports created through chat tools also need matching on free hosting.
  const result = await api.handleAiChat(data, { auth: { uid } }, {
    runMatching: (reportId, type) => api.runMatchingForReport(reportId, type),
  });
  return result;
}));

// Create a lost/found report (guided forms). Matching runs inline here.
app.post('/api/reports/create', requireUser, handler(async ({ data, uid }) => {
  const type = data && data.type === 'found' ? 'found' : 'lost';
  return api.handleCreateReport(type, data, uid, { runMatching: true });
}));

// Matches & verification.
app.post('/api/matches/details', requireUser, handler(({ data, uid }) => api.handleGetMatchDetails(data, uid)));
app.post('/api/matches/claim', requireUser, handler(({ data, uid }) => api.handleSubmitVerificationClaim(data, uid)));

// Relay conversations (messages are written by the backend so the other
// side can be notified - free hosting has no database triggers).
app.post('/api/conversations/open', requireUser, handler(({ data, uid }) => api.handleOpenConversation(data, uid)));
app.post('/api/conversations/send', requireUser, handler(({ data, uid }) => api.handleSendConversationMessage(data, uid)));

// Report status changes.
app.post('/api/reports/mark-returned', requireUser, handler(({ data, uid }) => api.handleMarkReturned(data, uid)));
app.post('/api/reports/close', requireUser, handler(({ data, uid }) => api.handleCloseReport(data, uid)));

// Photo access: signed URL for an authorized viewer.
app.post('/api/photos/signed-url', requireUser, handler(({ data, uid }) => api.handleGetReportPhoto(data, uid)));

// Upload signature: the browser gets a one-time signature so it can upload
// its photo straight to Cloudinary (the API secret never leaves the server).
app.post('/api/uploads/signature', requireUser, handler(async ({ data, uid }) => {
  const publicId = String((data && data.publicId) || '').trim();
  if (!/^[A-Za-z0-9_-]{6,}$/.test(publicId)) {
    throw new AppError('Invalid upload id.', 'invalid-argument');
  }
  return cloudinary.signUpload(publicId);
}));

// Admin dashboard.
app.post('/api/admin/status', requireUser, handler(({ uid }) => api.handleGetAdminStatus(uid)));
app.post('/api/admin/stats', requireUser, handler(({ uid }) => api.handleGetAdminStats(uid)));
app.post('/api/admin/reports', requireUser, handler(({ data, uid }) => api.handleAdminListReports(data, uid)));
app.post('/api/admin/report-status', requireUser, handler(({ data, uid }) => api.handleAdminSetReportStatus(data, uid)));
app.post('/api/admin/users', requireUser, handler(({ data, uid }) => api.handleAdminListUsers(data, uid)));
app.post('/api/admin/user-role', requireUser, handler(({ data, uid }) => api.handleAdminSetUserRole(data, uid)));

// ---------------------------------------------------------------------------
// WhatsApp bot (linking controls are sensitive -> admins only)
// ---------------------------------------------------------------------------

// Current bot status: the official Cloud API channel plus (if linked) the
// unofficial Baileys channel. connected / waiting for a scan / offline.
app.post('/api/whatsapp/status', requireUser, handler(async ({ uid }) => {
  await api.requireAdmin(uid);
  return {
    ...whatsapp.getStatus(),
    cloud: whatsappCloud.getStatus(),
  };
}));

// Start (or resume) the linking flow so a fresh QR code is produced.
app.post('/api/whatsapp/start', requireUser, handler(async ({ uid }) => {
  await api.requireAdmin(uid);
  return whatsapp.startLinking();
}));

// The current QR code as a PNG data URL (polled by the admin page).
app.post('/api/whatsapp/qr', requireUser, handler(async ({ uid }) => {
  await api.requireAdmin(uid);
  return whatsapp.getQr();
}));

// Pairing code: link by typing an 8-char code into WhatsApp instead of
// scanning a QR. The phone number is the one being linked as the bot.
app.post('/api/whatsapp/pairing', requireUser, handler(async ({ data, uid }) => {
  await api.requireAdmin(uid);
  return whatsapp.requestPairingCode((data || {}).number);
}));

// Unlink the bot: end the WhatsApp session and delete stored credentials.
app.post('/api/whatsapp/logout', requireUser, handler(async ({ uid }) => {
  await api.requireAdmin(uid);
  await whatsapp.logout();
  return { ok: true };
}));

// Start listening (Render sets PORT automatically).
app.listen(PORT, () => {
  console.log(`[traceit] TRACEIT backend listening on port ${PORT}`);
});

module.exports = app;
