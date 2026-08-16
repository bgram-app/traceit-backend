/**
 * whatsapp.js
 * -----------
 * The TRACEIT WhatsApp channel.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * TRACEIT's backend is channel-agnostic: the AI assistant, matching engine
 * and report creation all live in api.js and only need a user id. This file
 * adds WhatsApp as a SECOND frontend for that same brain, so students can
 * text the assistant instead of (or in addition to) using the website.
 *
 * HOW IT WORKS (the "free shortcut")
 * ----------------------------------
 * Instead of the official WhatsApp Business API (which needs Meta business
 * verification + documents), we use Baileys - a library that speaks the
 * WhatsApp Web protocol directly. You link the bot once by scanning a QR
 * code with any WhatsApp phone number, and from then on it answers
 * messages as that number. No Meta, no documents, no approval.
 *
 * IMPORTANT - UNOFFICIAL API (read this)
 * --------------------------------------
 * This goes against WhatsApp's terms of service, so the number you link
 * COULD be banned if it misbehaves. To keep the risk as low as possible
 * this file follows strict ANTI-BAN rules (see ANTI_BAN_RULES below):
 *   1. Only reply 1:1 to people who messaged us first. Never cold-message.
 *   2. Never broadcast, never send bulk, never message groups.
 *   3. Human-like pacing: random small delay before each reply.
 *   4. Per-user rate limits (reuses the existing rate limiter).
 *   5. We do NOT sync contacts or mark ourselves online.
 * TRACEIT is a document-recovery service - it only ever replies to a
 * person who is talking to it. There is no marketing, no blasting.
 *
 * SESSION PERSISTENCE
 * -------------------
 * Render's free servers restart (and sleep) constantly. The WhatsApp
 * "login" is a set of credentials that Baileys saves as it goes. We store
 * those credentials in Firestore so a restart logs back in automatically -
 * you only scan the QR once, ever.
 */

const { default: makeWASocket, DisconnectReason, initAuthCreds } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
// Baileys expects a pino-style logger (it calls logger.child() internally).
// pino is already a dependency of Baileys; we import it explicitly and keep
// the level at 'warn' so normal operation is quiet.
const pino = require('pino');
const { firestore, serverTimestamp } = require('./firebase');
const api = require('./api');
const { AppError } = require('./util/errors');

// ---------------------------------------------------------------------------
// Runtime state (in memory). The QR string and connection status are exposed
// to the admin page through the API.
// ---------------------------------------------------------------------------

let sock = null;          // the active Baileys socket (null = not connected)
let connected = false;    // true once the socket reports connection: 'open'
let waNumber = null;      // the linked phone number, e.g. '26097xxxxxxx'
let qrData = null;        // the raw QR string while we are waiting for a scan
let qrDataUrl = null;     // the QR rendered as a PNG data URL (for the admin page)
let qrForDataUrl = null;  // which QR string qrDataUrl was rendered from
let starting = false;     // guard so we never start two sockets at once
let reconnectTimer = null;
let pairingCode = null;    // an 8-char code to TYPE into WhatsApp (alternative to QR)
let pendingOutgoing = Promise.resolve(); // tiny queue so messages send one at a time

// WhatsApp users get a synthetic uid: 'wa_<phonenumber>'. This lets the
// WHOLE existing backend (AI chat, reports, matches, notifications) work
// with them without any changes - they are just users whose identity is
// their WhatsApp number instead of an email account.
const waUid = (jid) => 'wa_' + String(jid || '').split('@')[0].replace(/[^0-9]/g, '');
const waJid = (uid) => String(uid).replace(/^wa_/, '') + '@s.whatsapp.net';

// ---------------------------------------------------------------------------
// Firestore-backed session storage
// ---------------------------------------------------------------------------

/**
 * Baileys normally saves its login to local files (useMultiFileAuthState).
 * Render free has no persistent disk, so we keep the SAME data in
 * Firestore instead: one document for the main credentials and one
 * document per crypto key. `state` and `saveCreds` have the exact same
 * shape as what useMultiFileAuthState() returns, so Baileys does not care
 * where the data lives.
 */
async function useFirestoreAuthState() {
  const credsRef = firestore.collection('whatsappSession').doc('creds');
  const keysRef = firestore.collection('whatsappSessionKeys');

  // Load the saved credentials (null on the very first run -> Baileys will
  // generate a fresh session and emit a QR code for us).
  const credsSnap = await credsRef.get();
  const creds = credsSnap.exists ? credsSnap.data() : null;

  const state = {
    creds,
    keys: {
      /**
       * Baileys asks for some crypto keys by id. We store each key in its
       * own Firestore doc named '<category>:<id>' (ids can repeat across
       * categories, so the category is part of the key).
       */
      async get(type, ids) {
        const out = {};
        if (!ids || ids.length === 0) return out;
        const fullIds = ids.map((id) => `${type}:${id}`);
        // Firestore 'in' queries accept max 30 values - read in chunks.
        for (let i = 0; i < fullIds.length; i += 30) {
          const chunk = fullIds.slice(i, i + 30);
          const snap = await keysRef.where('id', 'in', chunk).get();
          snap.forEach((doc) => {
            const d = doc.data();
            out[d.id.replace(`${type}:`, '')] = d.value;
          });
        }
        return out;
      },
      /**
       * Baileys hands us a batch of keys to remember. Write them in small
       * batches so we never hammer Firestore with one giant write.
       */
      async set(data) {
        const writes = [];
        for (const category of Object.keys(data || {})) {
          const entries = data[category] || {};
          for (const id of Object.keys(entries)) {
            const docId = `${category}:${id}`;
            writes.push(keysRef.doc(docId).set({ id: docId, category, value: entries[id] }));
          }
        }
        for (let i = 0; i < writes.length; i += 20) {
          await Promise.all(writes.slice(i, i + 20));
        }
      },
    },
  };

  /** Baileys calls this whenever the main credentials change. */
  const saveCreds = async () => {
    if (state.creds) await credsRef.set(state.creds);
  };

  return { state, saveCreds };
}

/** Delete the stored session (used when the admin unlinks the bot). */
async function clearStoredSession() {
  try {
    await firestore.collection('whatsappSession').doc('creds').delete();
    const keys = await firestore.collection('whatsappSessionKeys').get();
    await Promise.all(keys.docs.map((doc) => doc.ref.delete()));
  } catch (error) {
    console.error('[wa] Failed to clear stored session', error && error.message ? error.message : error);
  }
}

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

/** Create the WhatsApp socket and start listening. Safe to call repeatedly. */
async function startSocket() {
  if (sock || starting) return;
  starting = true;
  try {
    const { state, saveCreds } = await useFirestoreAuthState();
    // pino logger - Baileys uses it for its own diagnostics. Level 'warn'
    // hides routine chatter; real problems still show up.
    const logger = pino({ level: 'warn' });

    sock = makeWASocket({
      // On the very first run there is no saved session, so we give Baileys
      // a fresh set of credentials (it fills in the details as it connects).
      auth: {
        creds: state.creds || initAuthCreds(),
        keys: state.keys,
      },
      logger,
      printQRInTerminal: false,     // the QR is shown in the admin page instead
      browser: ['TRACEIT', 'Chrome', '120.0'], // looks like a normal WhatsApp Web client
      syncFullHistory: false,       // ANTI-BAN: do not pull/sync contact history
      markOnlineOnConnect: false,   // ANTI-BAN: do not announce "online" presence
      generateHighQualityLinkPreview: false,
    });

    // Save credentials whenever they change (e.g. after the first scan).
    sock.ev.on('creds.update', saveCreds);

    // Connection events: QR codes while waiting, 'open' when linked.
    sock.ev.on('connection.update', (update) => {
      if (update.qr) {
        // A new QR code is ready - remember it so the admin page can show it.
        // A fresh QR supersedes any pending pairing code, so clear that too.
        qrData = update.qr;
        qrDataUrl = null;
        qrForDataUrl = null;
        pairingCode = null;
      }
      if (update.connection === 'open') {
        connected = true;
        qrData = null;
        qrDataUrl = null;
        pairingCode = null;
        // sock.user.id looks like '26097xxxxxxx:3@s.whatsapp.net' -> take the number.
        waNumber = sock && sock.user ? String(sock.user.id || '').split(':')[0] : null;
        console.log(`[wa] ✅ WhatsApp connected as ${waNumber}`);
      }
      if (update.connection === 'close') {
        connected = false;
        pairingCode = null;
        const statusCode = update.lastDisconnect && update.lastDisconnect.error
          ? update.lastDisconnect.error.output && update.lastDisconnect.error.output.statusCode
          : null;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log(`[wa] Connection closed (code ${statusCode}) - logged out: ${loggedOut}`);
        sock = null;
        if (loggedOut) {
          // The user unlinked the number from their phone - start clean.
          qrData = null;
          clearStoredSession();
        } else {
          // Transient disconnect (sleep, network blip) - reconnect shortly.
          scheduleReconnect();
        }
      }
    });

    // Incoming messages -> the TRACEIT assistant.
    sock.ev.on('messages.upsert', (event) => {
      if (event.type !== 'notify') return;
      for (const msg of event.messages || []) {
        handleIncomingMessage(msg);
      }
    });

    // If there is already a saved session, Baileys logs straight in (no QR).
    if (state.creds) console.log('[wa] Restoring saved WhatsApp session...');
  } catch (error) {
    console.error('[wa] Failed to start WhatsApp socket', error && error.message ? error.message : error);
    sock = null;
    scheduleReconnect();
  } finally {
    starting = false;
  }
}

/** Reconnect after a short pause (only if we are not already trying). */
function scheduleReconnect() {
  if (reconnectTimer || sock) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startSocket();
  }, 5000);
}

/** Unlink the bot: end the session and delete stored credentials. */
async function logout() {
  try {
    if (sock) await sock.logout();
  } catch (error) {
    console.error('[wa] logout error', error && error.message ? error.message : error);
  } finally {
    sock = null;
    connected = false;
    qrData = null;
    qrDataUrl = null;
    await clearStoredSession();
  }
}

// ---------------------------------------------------------------------------
// Inbound messages -> the same AI brain as the website
// ---------------------------------------------------------------------------

/**
 * Process ONE inbound WhatsApp message. ANTI-BAN guards happen first:
 *  - ignore our own messages
 *  - ignore group chats and status broadcasts entirely
 *  - only answer people who wrote to us (we never initiate)
 *  - one message at a time, with a human-like pause before replying
 */
function handleIncomingMessage(msg) {
  const key = msg.key || {};
  if (key.fromMe) return;                      // our own outgoing message
  const jid = String(key.remoteJid || '');
  if (jid.endsWith('@g.us')) return;           // ANTI-BAN: no group replies
  if (jid.endsWith('@broadcast')) return;      // status updates - ignore
  if (!jid.endsWith('@s.whatsapp.net')) return;

  const text = (
    (msg.message && msg.message.conversation) ||
    (msg.message && msg.message.extendedTextMessage && msg.message.extendedTextMessage.text) ||
    ''
  ).trim();
  if (!text) return;

  // Run each message through the queue so replies never overlap or burst.
  pendingOutgoing = pendingOutgoing.then(() => replyToMessage(jid, text));
}

async function replyToMessage(jid, text) {
  const uid = waUid(jid);
  try {
    // Create (or refresh) this user's profile so every part of the backend
    // (reports, matches, notifications) recognizes them. We never overwrite
    // an existing role - merge:true only adds missing fields.
    const profileSnap = await firestore.collection('users').doc(uid).get();
    if (profileSnap.exists) {
      await firestore.collection('users').doc(uid).set({ waMessaged: true }, { merge: true });
    } else {
      await firestore.collection('users').doc(uid).set({
        source: 'whatsapp',
        waNumber: uid.replace(/^wa_/, ''),
        displayName: 'WhatsApp user',
        role: 'user',
        waMessaged: true,
        createdAt: serverTimestamp(),
      });
    }

    // Send the message to the SAME assistant the website uses. It keeps its
    // own memory (aiConversations), can create reports, check matches, etc.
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
      console.error('[wa] assistant error:', error && error.message ? error.message : error);
    }

    // ANTI-BAN: human-like pause (300-800ms) before replying.
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 500));

    // Send the reply (if the connection dropped meanwhile, skip quietly).
    if (sock && connected) {
      await sock.sendMessage(jid, { text: String(reply).slice(0, 4000) });
    }
  } catch (error) {
    console.error('[wa] failed to handle message', error && error.message ? error.message : error);
  }
}

// ---------------------------------------------------------------------------
// WhatsApp notifications (matches, verification, messages, returned items)
// ---------------------------------------------------------------------------

/**
 * Deliver a backend notification to a WhatsApp user by texting them.
 *
 * ANTI-BAN: we ONLY text people who have messaged the bot first
 * (waMessaged: true). This means the bot never cold-messages anyone - it
 * only talks back to people who started a conversation, which is exactly
 * what a document-recovery service does.
 */
async function sendWhatsAppNotification(uid, text) {
  if (!sock || !connected) return; // bot not linked / offline -> skip silently
  try {
    const profileSnap = await firestore.collection('users').doc(uid).get();
    if (!profileSnap.exists || !profileSnap.data().waMessaged) return;
    const jid = waJid(uid);
    await sock.sendMessage(jid, { text: String(text).slice(0, 4000) });
  } catch (error) {
    console.error('[wa] notification send failed', error && error.message ? error.message : error);
  }
}

// ---------------------------------------------------------------------------
// Admin API (used by server.js - all routes re-check admin server-side)
// ---------------------------------------------------------------------------

/** Current bot state, safe for the admin page. */
function getStatus() {
  return {
    connected: Boolean(sock && connected),
    linking: Boolean(qrData),       // true = a QR is waiting to be scanned
    pairing: pairingCode || null,   // a pairing code to type instead of QR
    started: Boolean(sock),
    waNumber,
  };
}

/** Begin the linking flow (starts the socket if needed and shows a QR). */
async function startLinking() {
  if (!sock) await startSocket();
  return getStatus();
}

/**
 * Ask WhatsApp for an 8-character PAIRING CODE instead of a QR code.
 *
 * WHY THIS EXISTS: QR scanning can fail for several reasons (the code
 * expired between refreshes, the camera struggles, or WhatsApp's new
 * passkey gate on some numbers). A pairing code is TYPED into WhatsApp
 * (Settings → Linked devices → Link with phone number instead), so there
 * is nothing to scan at all - the code is simply entered on the phone.
 *
 * @param {string} number - the bot's phone number, international digits
 *        only (no +, spaces or dashes), e.g. '26097xxxxxxx'
 * @returns {Promise<{code: string}>} the code to type into WhatsApp
 */
async function requestPairingCode(number) {
  const digits = String(number || '').replace(/[^0-9]/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new AppError('Enter the number in international format, digits only (e.g. 26097xxxxxxx).', 'invalid-argument');
  }
  if (connected) {
    throw new AppError('The bot is already connected to a number. Unlink it first to switch numbers.', 'failed-precondition');
  }
  if (!sock) await startSocket();

  // A pairing code only works while the socket is mid-linking (a QR is
  // waiting). Give Baileys a few seconds to reach that state (this also
  // covers the moment where startSocket() is still in progress).
  for (let i = 0; i < 20 && !qrData; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!sock) {
    throw new AppError('The WhatsApp bot could not start. Try again in a moment.', 'unavailable');
  }
  if (!qrData) {
    throw new AppError('The bot is not in linking mode. Click "Link WhatsApp" first, then request a code.', 'failed-precondition');
  }

  // Baileys sends the pairing request to WhatsApp and returns the code.
  pairingCode = await sock.requestPairingCode(digits);
  console.log(`[wa] Pairing code requested for +${digits}`);
  return { code: pairingCode };
}

/** The current QR as a PNG data URL, or null if none is waiting. */
async function getQr() {
  if (!qrData) return { qr: null };
  if (qrForDataUrl !== qrData) {
    qrForDataUrl = qrData;
    // Render the QR string into a small PNG the admin page can display.
    qrDataUrl = await QRCode.toDataURL(qrData, {
      width: 400,
      margin: 2,
      color: { dark: '#0b1020', light: '#ffffff' },
    });
  }
  return { qr: qrDataUrl };
}

/**
 * Auto-start on boot unless disabled. The bot reconnects after Render
 * restarts because its session lives in Firestore, not on the disk.
 * Guarded so a missing Firebase credential never blocks the HTTP server.
 */
// Auto-start on boot unless disabled. When the OFFICIAL Cloud API channel
// (whatsappCloud.js) is configured we skip the unofficial Baileys socket so
// we do not run two channels at once (and do not waste a QR flow).
if (process.env.WHATSAPP_ENABLED !== 'false') {
  const cloudConfigured = Boolean(
    process.env.WHATSAPP_CLOUD_TOKEN && process.env.WHATSAPP_CLOUD_PHONE_ID
  );
  if (!cloudConfigured) {
    setTimeout(() => {
      startSocket().catch(() => {});
    }, 1500);
  }
}

module.exports = {
  getStatus,
  startLinking,
  getQr,
  requestPairingCode,
  logout,
  sendWhatsAppNotification,
  waUid,
  waJid,
  // Exposed for tests.
  _startSocket: startSocket,
  _isConnected: () => Boolean(sock && connected),
};
