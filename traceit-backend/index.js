/**
 * index.js
 * --------
 * The Firebase Cloud Functions entry point of TRACEIT. Every Cloud Function
 * is exported from here. This file is intentionally THIN: all business logic
 * lives in api.js, so the exact same backend can also run as a plain
 * Node/Express server on free hosting (see server.js).
 *
 *   - callable functions : called by the browser (aiChat, reports, admin...)
 *   - triggers           : run automatically when Firestore data changes
 *
 * The browser never touches the Groq API key - it only calls these
 * functions (or the Express server), which hold the key server-side.
 */

const functions = require('firebase-functions');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { firestore, serverTimestamp, auth } = require('./firebase');
const api = require('./api');
const { runMatchingForNewReport } = require('./matching/runMatching');
const { AppError } = require('./util/errors');

/**
 * Convert our framework-agnostic AppError into the HttpsError format
 * that the Firebase web SDK understands, so the browser can show the
 * friendly message. Unknown errors become a generic friendly message.
 */
async function wrapCallable(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AppError) {
      throw new HttpsError(error.code, error.message);
    }
    console.error('[traceit] Unexpected error:', error && error.message ? error.message : error);
    throw new HttpsError('internal', 'Something went wrong. Please try again.');
  }
}

// ---------------------------------------------------------------------------
// AI CHAT (the TRACEIT assistant)
// ---------------------------------------------------------------------------
exports.aiChat = onCall({ maxInstances: 10 }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Please sign in to use the assistant.');
  }
  return wrapCallable(() => api.handleAiChat(request.data || {}, request.auth));
});

// ---------------------------------------------------------------------------
// REPORT CREATION (used by the guided forms)
// ---------------------------------------------------------------------------
// Matching is handled by the Firestore triggers below, so we pass no
// options here (the triggers fire automatically after the write).
exports.createLostItem = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleCreateReport('lost', request.data || {}, request.auth.uid));
});

exports.createFoundItem = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleCreateReport('found', request.data || {}, request.auth.uid));
});

// ---------------------------------------------------------------------------
// MATCHES & VERIFICATION
// ---------------------------------------------------------------------------
exports.getMatchDetails = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleGetMatchDetails(request.data || {}, request.auth.uid));
});

exports.submitVerificationClaim = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleSubmitVerificationClaim(request.data || {}, request.auth.uid));
});

// ---------------------------------------------------------------------------
// OWNER / FINDER CONNECTION (relay messaging)
// ---------------------------------------------------------------------------
exports.openConversation = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleOpenConversation(request.data || {}, request.auth.uid));
});

// ---------------------------------------------------------------------------
// REPORTS: status changes (returned / closed)
// ---------------------------------------------------------------------------
exports.markReturned = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleMarkReturned(request.data || {}, request.auth.uid));
});

exports.closeReport = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleCloseReport(request.data || {}, request.auth.uid));
});

// ---------------------------------------------------------------------------
// PHOTO ACCESS (signed, authorized)
// ---------------------------------------------------------------------------
exports.getReportPhoto = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleGetReportPhoto(request.data || {}, request.auth.uid));
});

// ---------------------------------------------------------------------------
// ADMIN DASHBOARD
// ---------------------------------------------------------------------------
exports.getAdminStatus = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleGetAdminStatus(request.auth.uid));
});

exports.getAdminStats = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleGetAdminStats(request.auth.uid));
});

exports.adminListReports = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleAdminListReports(request.data || {}, request.auth.uid));
});

exports.adminSetReportStatus = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleAdminSetReportStatus(request.data || {}, request.auth.uid));
});

exports.adminSetUserRole = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleAdminSetUserRole(request.data || {}, request.auth.uid));
});

exports.adminListUsers = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  return wrapCallable(() => api.handleAdminListUsers(request.data || {}, request.auth.uid));
});

// ---------------------------------------------------------------------------
// FIRESTORE TRIGGERS (run automatically - Cloud Functions path only)
// ---------------------------------------------------------------------------

/**
 * When a new lost or found report is created, run the matching engine and
 * notify both sides about potential matches. (On the free Express server
 * there are no triggers, so matching runs inline in api.js instead.)
 */
exports.onLostItemCreated = onDocumentCreated('lostItems/{reportId}', async (event) => {
  const data = event.data.data();
  if (!data) return;
  await runMatchingForNewReport({ id: event.params.reportId, ...data }, 'lost');
});

exports.onFoundItemCreated = onDocumentCreated('foundItems/{reportId}', async (event) => {
  const data = event.data.data();
  if (!data) return;
  await runMatchingForNewReport({ id: event.params.reportId, ...data }, 'found');
});

/**
 * When a relay message is sent (client write path), notify the other
 * participant and refresh the conversation timestamp.
 */
exports.onConversationMessage = onDocumentCreated('conversations/{conversationId}/messages/{messageId}', async (event) => {
  const message = event.data.data();
  if (!message) return;
  const convSnap = await firestore.collection('conversations').doc(event.params.conversationId).get();
  if (!convSnap.exists) return;
  const conv = convSnap.data();
  const otherUid = (conv.participantIds || []).find((id) => id !== message.senderId);
  if (otherUid) {
    const { notifyUser } = require('./notify/notify');
    await notifyUser(otherUid, 'message', '💬 New message',
      'You have a new message about a potential match.', { conversationId: event.params.conversationId });
  }
  await convSnap.ref.update({ lastMessageAt: serverTimestamp() });
});

// A tiny helper export so tests can reach internals.
exports._test = { auth, redactNumbers: api.redactNumbers };
