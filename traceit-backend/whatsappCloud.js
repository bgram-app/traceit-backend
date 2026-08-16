/**
 * whatsappCloud.js
 * ----------------
 * The OFFICIAL WhatsApp Cloud API channel for TRACEIT.
 *
 * WHY THIS FILE EXISTS (alongside whatsapp.js)
 * --------------------------------------------
 * whatsapp.js uses Baileys, the UNOFFICIAL shortcut (WhatsApp Web protocol).
 * It is free and needs no Meta approval, but WhatsApp's mid-2026 passkey
 * rollout can block NEW device links - so linking may fail for some numbers.
 *
 * whatsappCloud.js is the OFFICIAL alternative: Meta's WhatsApp Cloud API.
 * There is NO linking, NO QR code, NO session to keep alive - Meta simply
 * forwards messages to our server (webhook) and we send replies through
 * their Graph API. You get a free test number from Meta (or use your own
 * number - verified with an SMS code, no business documents needed).
 *
 * Both files drive the EXACT same brain: incoming messages go through
 * api.handleAiChat(), the same assistant the website uses. A WhatsApp user
 * is identified by their phone number ('wa_<number>'), so reports, matches
 * and notifications work identically no matter which channel is used.
 *
 * ENV VARS REQUIRED (set them in Render -> Environment, and locally in
 * functions/.env for development):
 *   WHATSAPP_CLOUD_TOKEN         - Meta system-user access token
 *   WHATSAPP_CLOUD_PHONE_ID      - the phone number ID (from API Setup)
 *   WHATSAPP_CLOUD_VERIFY_TOKEN  - any secret string YOU choose; Meta sends
 *                                  it back when verifying the webhook
 *   WHATSAPP_CLOUD_APP_SECRET    - your Meta app secret; used to verify
 *                                  that webhook calls really come from Meta
 *   WHATSAPP_CLOUD_NUMBER        - optional: the display number, e.g. '26097xxxxxxx'
 *
 * SECURITY
 * --------
 * - The webhook GET must answer Meta's challenge with our verify token, so
 *   only the real Meta dashboard can subscribe.
 * - Every webhook POST is checked against the X-Hub-Signature-256 header
 *   (HMAC of the raw body with the app secret). Requests without a valid
 *   signature are rejected - random people cannot spam the bot.
 * - The access token never leaves the server and never reaches the browser.
 */

const crypto = require('crypto');
const { firestore, serverTimestamp } = require('./firebase');
const api = require('./api');
const { AppError } = require('./util/errors');

// Meta's Graph API version (see the Cloud API docs for the current one).
const GRAPH_VERSION = 'v23.0';
const GRAPH_URL = `https://graph.facebook.com/${GRAPH_VERSION}`;

// Public URL of this backend - used to show the webhook address in the
// admin page. Override with PUBLIC_BASE_URL if the URL ever changes.
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'https://traceit-api.onrender.com';

// ---------------------------------------------------------------------------
// Configuration (all from environment variables - server-side secrets)
// ---------------------------------------------------------------------------

const token = () => process.env.WHATSAPP_CLOUD_TOKEN || '';
const phoneId = () => process.env.WHATSAPP_CLOUD_PHONE_ID || '';
const verifyToken = () => process.env.WHATSAPP_CLOUD_VERIFY_TOKEN || '';
const appSecret = () => process.env.WHATSAPP_CLOUD_APP_SECRET || '';
const displayNumber = () => process.env.WHATSAPP_CLOUD_NUMBER || '';

/** True when the channel is fully configured (token + phone number id). */
function isConfigured() {
  return Boolean(token() && phoneId());
}

// WhatsApp users are identified by their phone number, exactly like the
// Baileys channel: 'wa_<number>'. Same identity space = the whole backend
// (reports, matches, notifications) works unchanged.
const waUid = (from) => 'wa_' + String(from || '').replace(/[^0-9]/g, '');
const numberFromUid = (uid) => String(uid).replace(/^wa_/, '');

// Serializes outbound messages so replies never overlap or burst.
let pendingOutgoing = Promise.resolve();

// The inbound handler is swappable so tests can observe what the webhook
// dispatches without touching the network or the database.
let inboundHandler = null; // set below (handleInbound is defined later)
function _setInboundHandler(fn) {
  inboundHandler = fn;
}

// ---------------------------------------------------------------------------
// Sending messages (Graph API)
// ---------------------------------------------------------------------------

/**
 * Send a plain text message to a WhatsApp user.
 *
 * Works whenever the user is inside the 24-hour customer service window
 * (which opens the moment they message us). Proactive notifications outside
 * that window need an approved template message - we catch the failure and
 * log it, never crashing the main flow.
 *
 * @param {string} to - recipient phone number, digits only (e.g. '26097xxxxxxx')
 * @param {string} text - the message body
 */
async function sendText(to, text) {
  if (!isConfigured()) return;
  const res = await fetch(`${GRAPH_URL}/${phoneId()}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: String(to),
      type: 'text',
      text: { body: String(text).slice(0, 4000) },
    }),
  });
  if (!res.ok) {
    // Log the reason (e.g. outside the 24h window) but never expose secrets.
    const detail = await res.text().catch(() => '');
    console.error(`[wa-cloud] send failed (${res.status})`, detail.slice(0, 300));
    throw new Error('WhatsApp send failed');
  }
}

// ---------------------------------------------------------------------------
// Receiving messages (Meta webhook)
// ---------------------------------------------------------------------------

/**
 * Webhook verification (GET). When you set up the webhook in the Meta
 * dashboard, Meta calls this URL with a challenge. We only answer it when
 * the verify token matches the one we configured - so nobody else can
 * subscribe to our bot's messages.
 */
function handleWebhookGet(req, res) {
  const mode = req.query && req.query['hub.mode'];
  const tokenParam = req.query && req.query['hub.verify_token'];
  const challenge = req.query && req.query['hub.challenge'];
  if (mode === 'subscribe' && tokenParam && verifyToken() && tokenParam === verifyToken()) {
    return res.send(challenge);
  }
  return res.sendStatus(403);
}

/**
 * Webhook receive (POST). Meta posts every inbound message here.
 *
 * The body arrives as RAW bytes (this route is registered before the global
 * JSON parser) so we can verify Meta's signature over the exact bytes.
 *
 * Security: if the app secret is not configured we refuse to process
 * anything - otherwise anyone could post fake messages and burn AI credits.
 */
async function handleWebhookPost(req, res) {
  try {
    if (!isConfigured()) return res.sendStatus(403);

    const secret = appSecret();
    if (!secret) {
      console.error('[wa-cloud] WHATSAPP_CLOUD_APP_SECRET not set - webhook rejected (needed to verify Meta signatures).');
      return res.sendStatus(403);
    }

    // X-Hub-Signature-256: sha256=<HMAC-SHA256(app secret, raw body)>
    const signature = req.headers['x-hub-signature-256'] || '';
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.body).digest('hex');
    if (signature !== expected) {
      console.error('[wa-cloud] webhook signature mismatch - ignoring request.');
      return res.sendStatus(403);
    }

    const payload = JSON.parse(req.body.toString('utf8'));

    // Walk the nested structure: entry[] -> changes[] -> value.messages[]
    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        for (const msg of value.messages || []) {
          // MVP is text-first; media messages are ignored for now.
          if (msg.type !== 'text' || !msg.text || !msg.text.body) continue;
          const from = String(msg.from || '').replace(/[^0-9]/g, '');
          // Sanity-check that it looks like a phone number (anti-abuse).
          if (from.length >= 8 && from.length <= 15) {
            enqueueInbound(from, msg.text.body);
          }
        }
      }
    }

    // Always answer 200 quickly - Meta retries non-200s and spams us.
    return res.sendStatus(200);
  } catch (error) {
    console.error('[wa-cloud] webhook error', error && error.message ? error.message : error);
    return res.sendStatus(200);
  }
}

// ---------------------------------------------------------------------------
// Inbound messages -> the same AI brain as the website
// ---------------------------------------------------------------------------

/** Queue one inbound message so replies never overlap or burst. */
function enqueueInbound(from, text) {
  pendingOutgoing = pendingOutgoing.then(() =>
    (inboundHandler || handleInbound)(from, text).catch((error) => {
      console.error('[wa-cloud] failed to handle message', error && error.message ? error.message : error);
    })
  );
}

/**
 * Process ONE inbound WhatsApp message with the TRACEIT assistant.
 *
 * Mirrors the Baileys channel (whatsapp.js): ensure a user profile exists,
 * send the text to api.handleAiChat() (which keeps conversation memory,
 * can create reports, check matches), then reply over the Cloud API.
 */
async function handleInbound(from, text) {
  const uid = waUid(from);

  // Create (or refresh) this user's profile so every part of the backend
  // (reports, matches, notifications) recognizes them. merge:true never
  // overwrites an existing role.
  const profileSnap = await firestore.collection('users').doc(uid).get();
  if (profileSnap.exists) {
    await firestore.collection('users').doc(uid).set({ waMessaged: true }, { merge: true });
  } else {
    await firestore.collection('users').doc(uid).set({
      source: 'whatsapp',
      waNumber: from,
      displayName: 'WhatsApp user',
      role: 'user',
      waMessaged: true,
      createdAt: serverTimestamp(),
    });
  }

  // Send the message to the SAME assistant the website uses.
  let reply;
  try {
    const result = await api.handleAiChat(
      { message: text },
      { auth: { uid } },
      { runMatching: (reportId, type) => api.runMatchingForReport(reportId, type) }
    );
    reply = result.reply;
  } catch (error) {
    // Friendly errors (rate limits, missing info) go to the user as-is;
    // technical errors get a plain apology - never raw details.
    reply = error instanceof AppError
      ? error.message
      : 'Sorry, something went wrong on my side. Please try again in a moment.';
    console.error('[wa-cloud] assistant error:', error && error.message ? error.message : error);
  }

  // Small human-like pause before replying (keeps it feeling natural).
  await new Promise((resolve) => setTimeout(resolve, 300 + Math.random() * 500));

  await sendText(from, String(reply));
}

// ---------------------------------------------------------------------------
// Notifications (matches, verification, messages, returned items)
// ---------------------------------------------------------------------------

/**
 * Deliver a backend notification to a WhatsApp user by texting them.
 *
 * We ONLY text people who have messaged the bot first (waMessaged: true) -
 * the bot never cold-messages anyone. Outside the 24h service window Meta
 * rejects non-template messages; we catch that and keep the in-app
 * notification (notify.js) as the fallback.
 */
async function sendWhatsAppNotification(uid, text) {
  if (!isConfigured()) return;
  try {
    const profileSnap = await firestore.collection('users').doc(uid).get();
    if (!profileSnap.exists || !profileSnap.data().waMessaged) return;
    const number = numberFromUid(uid);
    if (number.length < 8 || number.length > 15) return;
    await sendText(number, String(text).slice(0, 4000));
  } catch (error) {
    console.error('[wa-cloud] notification send failed', error && error.message ? error.message : error);
  }
}

// ---------------------------------------------------------------------------
// Admin API (used by server.js - the route re-checks admin server-side)
// ---------------------------------------------------------------------------

/** Current channel state, safe for the admin page. */
function getStatus() {
  return {
    configured: isConfigured(),
    // The Cloud API has no "connection" to babysit - when configured it is
    // online, because Meta delivers messages to us and we reply immediately.
    connected: isConfigured(),
    phoneId: isConfigured() ? phoneId() : null,
    waNumber: isConfigured() ? displayNumber() || null : null,
    webhookUrl: `${PUBLIC_BASE_URL}/api/whatsapp/webhook`,
    verifyTokenSet: Boolean(verifyToken()),
    appSecretSet: Boolean(appSecret()),
  };
}

module.exports = {
  handleWebhookGet,
  handleWebhookPost,
  sendText,
  sendWhatsAppNotification,
  getStatus,
  isConfigured,
  waUid,
  // Exposed for tests.
  _handleInbound: handleInbound,
  _enqueueInbound: enqueueInbound,
  _setInboundHandler,
  _flush: () => pendingOutgoing,
};
