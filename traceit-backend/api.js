/**
 * api.js
 * ------
 * ALL of TRACEIT's backend business logic, written framework-agnostic.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * TRACEIT can run its backend in two places:
 *   1. Firebase Cloud Functions (functions/index.js) - needs the paid
 *      Blaze plan on new projects.
 *   2. A plain Node/Express server (functions/server.js) on free hosting
 *      like Render - the no-credit-card path.
 *
 * Both entry points call the SAME functions in this file. The entry points
 * only differ in how they receive the caller's identity and how they format
 * errors. Here we use our own AppError (see util/errors.js), and each entry
 * point converts it to its own error format.
 *
 * SECURITY MODEL
 * --------------
 * The Admin SDK bypasses security rules, so EVERY handler here checks
 * authorization itself (is the user signed in? is the user a participant?
 * is the user an admin?) before touching data.
 */

const { auth, firestore, serverTimestamp } = require('./firebase');
const { handleChat } = require('./ai/chatHandler');
const { createReport } = require('./reports/reportService');
const { runMatchingForNewReport } = require('./matching/runMatching');
const { identifierMatches, secureHash } = require('./matching/identifier');
const { checkRateLimit } = require('./util/rateLimit');
const { throwFriendly, AppError } = require('./util/errors');
const { notifyUser } = require('./notify/notify');
const cloudinary = require('./cloudinary');

// Small helpers to throw typed application errors.
const deny = (message) => { throw new AppError(message, 'permission-denied'); };
const notFound = (message) => { throw new AppError(message, 'not-found'); };
const invalid = (message) => { throw new AppError(message, 'invalid-argument'); };

// ---------------------------------------------------------------------------
// AUTH HELPERS
// ---------------------------------------------------------------------------

/**
 * Read a user's public profile. Returns null if it does not exist.
 * The `role` field is what decides admin access.
 */
async function getUserProfile(uid) {
  if (!uid) return null;
  const snap = await firestore.collection('users').doc(uid).get();
  return snap.exists ? snap.data() : null;
}

/**
 * Server-side admin check. Frontend hiding is just cosmetics - every
 * admin operation re-checks this on the server.
 */
async function requireAdmin(uid) {
  const profile = await getUserProfile(uid);
  if (!profile || profile.role !== 'admin') {
    deny('You do not have permission to do this.');
  }
  return profile;
}

// ---------------------------------------------------------------------------
// SHARED VIEW HELPERS
// ---------------------------------------------------------------------------

/**
 * Strip sensitive tokens from free text. We never return identifiers (they
 * are only stored as hashes), but users sometimes type numbers inside
 * descriptions - hide those too when showing a report to the other side.
 */
function redactNumbers(text) {
  return String(text || '')
    .replace(/\b[A-Z]{1,4}[- ]?\d{4,}[A-Z0-9]*\b/gi, '•••••')
    .replace(/\b\d{6,}\b/g, '•••••');
}

/**
 * A report view safe to show to the OTHER participant: no userId of the
 * counterpart, no identifier hashes (useless anyway), numbers redacted.
 */
function safeReportView(report, viewerUid) {
  const isOwner = report.userId === viewerUid;
  return {
    reportId: report.id,
    type: report.type,
    category: report.category,
    description: isOwner ? report.description : redactNumbers(report.description),
    characteristics: isOwner ? report.characteristics : redactNumbers(report.characteristics),
    location: report.location,
    dateLost: report.dateLost || null,
    dateFound: report.dateFound || null,
    status: report.status,
    hasPhoto: Boolean(report.photoPublicId),
    hasHiddenVerification: Boolean(report.verificationAnswerHash),
    // The owner sees their own id so the UI can highlight "this is yours".
    isMine: isOwner,
  };
}

// ---------------------------------------------------------------------------
// AI CHAT (the TRACEIT assistant)
// ---------------------------------------------------------------------------

/**
 * The assistant. The browser sends a message (and optionally a photo),
 * the backend talks to Groq, and returns the reply.
 *
 * Flow: browser -> entry point -> this function -> chatHandler -> Groq API
 *
 * @param {object} data - { message, photoPublicId?, conversationId? }
 * @param {object} context - { auth: { uid } } (same shape as callable auth)
 * @param {object} options - { runMatching } passed by the Express server so
 *   reports created via chat tools also get matched (Cloud Functions uses
 *   Firestore triggers instead, so it passes nothing).
 */
async function handleAiChat(data, context, options = {}) {
  if (!context || !context.auth) {
    throw new AppError('Please sign in to use the assistant.', 'unauthenticated');
  }
  return handleChat(data || {}, context, options);
}

// ---------------------------------------------------------------------------
// REPORT CREATION (used by the guided forms)
// ---------------------------------------------------------------------------

/**
 * Run the matching engine for a report right after it was created.
 * Used by the Express server (no database triggers there).
 */
async function runMatchingForReport(reportId, type) {
  const collection = type === 'lost' ? 'lostItems' : 'foundItems';
  const snap = await firestore.collection(collection).doc(reportId).get();
  if (snap.exists) {
    await runMatchingForNewReport({ id: snap.id, ...snap.data() }, type);
  }
}

/**
 * Create a LOST or FOUND item report. Identifiers are hashed here,
 * server-side, so the plaintext never enters Firestore.
 *
 * @param {'lost'|'found'} type - which kind of report
 * @param {object} data - the validated client payload
 * @param {string} uid - authenticated user id
 * @param {object} options - { runMatching: boolean }
 */
async function handleCreateReport(type, data, uid, options = {}) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  try {
    await checkRateLimit(uid, 'createReport');
  } catch (error) {
    throwFriendly(error, 'You have created too many reports recently. Please wait and try again.', { uid });
  }
  const result = await createReport(type, data || {}, uid);
  // Free hosting has no Firestore triggers, so we match inline.
  if (options.runMatching) {
    await runMatchingForReport(result.id, type);
  }
  return result;
}

// ---------------------------------------------------------------------------
// MATCHES & VERIFICATION
// ---------------------------------------------------------------------------

/**
 * Get the safe, non-sensitive details of a match for one of the participants
 * (or an admin). Private fields are redacted before returning.
 */
async function handleGetMatchDetails(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const matchId = data && data.matchId;
  if (!matchId) invalid('Missing match id.');

  const matchSnap = await firestore.collection('matches').doc(matchId).get();
  if (!matchSnap.exists) notFound('Match not found.');
  const match = { id: matchSnap.id, ...matchSnap.data() };

  // Authorization: only participants or admins may view a match.
  const profile = await getUserProfile(uid);
  const isAdmin = profile && profile.role === 'admin';
  if (!isAdmin && !(match.participantIds || []).includes(uid)) {
    deny('You cannot view this match.');
  }

  // Load both reports and strip sensitive tokens from free text.
  const [lostSnap, foundSnap] = await Promise.all([
    firestore.collection('lostItems').doc(match.lostItemId).get(),
    firestore.collection('foundItems').doc(match.foundItemId).get(),
  ]);
  const lost = lostSnap.exists ? lostSnap.data() : null;
  const found = foundSnap.exists ? foundSnap.data() : null;

  return {
    matchId,
    confidence: match.confidence,
    matchStatus: match.status,
    signals: match.signals || [],
    matchType: match.matchType || 'description',
    // Redact anything that looks like a document/device number.
    lost: lost ? safeReportView(lost, uid) : null,
    found: found ? safeReportView(found, uid) : null,
  };
}

/**
 * The owner of a lost item claims a found item as theirs.
 *
 * If the finder provided hidden verification details (e.g. wallet contents),
 * the claimant's answer is hashed and compared. Only on success do we let
 * the two sides connect. This prevents casual identity fishing.
 */
async function handleSubmitVerificationClaim(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const matchId = data && data.matchId;
  const answer = data && data.answer;
  if (!matchId) invalid('Missing match id.');
  if (!answer || String(answer).trim().length < 3) {
    invalid('Please describe what was inside or distinctive about the item.');
  }
  try {
    await checkRateLimit(uid, 'verification');
  } catch (error) {
    throwFriendly(error, 'Too many verification attempts. Please wait a moment.', { uid });
  }

  const matchSnap = await firestore.collection('matches').doc(matchId).get();
  if (!matchSnap.exists) notFound('Match not found.');
  const match = matchSnap.data();
  if (!(match.participantIds || []).includes(uid)) {
    deny('You cannot verify this match.');
  }

  // The hidden answer lives on the FOUND report.
  const foundSnap = await firestore.collection('foundItems').doc(match.foundItemId).get();
  if (!foundSnap.exists) notFound('Found item report not found.');
  const foundItem = foundSnap.data();

  // Decide the result.
  let result;
  if (foundItem.verificationAnswerHash) {
    // Compare by hash - the plaintext answer never touches the database.
    const ok = identifierMatches(answer, foundItem.verificationAnswerHash);
    result = ok ? 'verified' : 'mismatch';
  } else {
    // No hidden details were provided by the finder - accept the claim
    // and let the humans talk via the relay. This is an MVP compromise.
    result = 'verified';
  }

  // Record the attempt (for audit and dispute handling).
  // We store only the HASH of the answer - never the answer itself.
  await firestore.collection('verificationRequests').add({
    matchId,
    claimantId: uid,
    answerHash: foundItem.verificationAnswerHash ? secureHash(answer) : null,
    result,
    createdAt: serverTimestamp(),
  });

  if (result === 'verified') {
    await firestore.collection('matches').doc(matchId).update({
      status: 'verified',
      verifiedAt: serverTimestamp(),
      verifiedBy: uid,
    });
    // Tell the finder someone credible is claiming the item.
    const lostSnap = await firestore.collection('lostItems').doc(match.lostItemId).get();
    if (lostSnap.exists) {
      await notifyUser(foundItem.userId, 'verification', '🛡️ A claim has been verified',
        'The owner verified their claim on an item you found. You can now connect with them.',
        { matchId });
    }
    return { result: 'verified', message: 'Your claim has been verified. You can now connect with the finder.' };
  }

  // Mismatch: do NOT open the connection. The finder is warned.
  await notifyUser(foundItem.userId, 'verification', '⚠️ Someone tried to claim your find',
    'Someone claimed an item you found, but their answer did not match your hidden details. No contact details were shared.',
    { matchId });
  return {
    result: 'mismatch',
    message: 'Your answer did not match the finder\'s hidden details. Contact the TRACEIT team if you believe this is a mistake.',
  };
}

// ---------------------------------------------------------------------------
// OWNER / FINDER CONNECTION (relay messaging)
// ---------------------------------------------------------------------------

/**
 * Open (or reuse) the relay conversation for a verified match.
 * Returns the conversation id. Contact details are NOT exchanged - both
 * sides talk through TRACEIT until they arrange recovery.
 */
async function handleOpenConversation(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const matchId = data && data.matchId;
  if (!matchId) invalid('Missing match id.');

  const matchSnap = await firestore.collection('matches').doc(matchId).get();
  if (!matchSnap.exists) notFound('Match not found.');
  const match = matchSnap.data();
  if (!(match.participantIds || []).includes(uid)) {
    deny('You cannot open this conversation.');
  }
  // Only verified matches can connect (privacy guardrail).
  if (match.status !== 'verified' && match.status !== 'resolved') {
    throw new AppError('This match is not verified yet.', 'failed-precondition');
  }

  // Idempotent: reuse an existing conversation for this match.
  const existing = await firestore
    .collection('conversations')
    .where('matchId', '==', matchId)
    .limit(1)
    .get();
  if (!existing.empty) {
    return { conversationId: existing.docs[0].id };
  }

  const convRef = await firestore.collection('conversations').add({
    matchId,
    participantIds: match.participantIds,
    createdAt: serverTimestamp(),
    lastMessageAt: null,
  });
  return { conversationId: convRef.id };
}

/**
 * Send a relay message inside a conversation. Used by the Express server
 * (on Cloud Functions, the browser writes messages directly and a trigger
 * creates the notification). Writes the message and notifies the other
 * participant in one place.
 */
async function handleSendConversationMessage(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const conversationId = data && data.conversationId;
  const text = String((data && data.text) || '').trim().slice(0, 1000);
  if (!conversationId) invalid('Missing conversation id.');
  if (!text) invalid('Message cannot be empty.');

  const convSnap = await firestore.collection('conversations').doc(conversationId).get();
  if (!convSnap.exists) notFound('Conversation not found.');
  const conv = convSnap.data();
  if (!(conv.participantIds || []).includes(uid)) {
    deny('You cannot send messages here.');
  }

  await firestore.collection('conversations').doc(conversationId).collection('messages').add({
    senderId: uid,
    text,
    createdAt: serverTimestamp(),
  });
  await convSnap.ref.update({ lastMessageAt: serverTimestamp() });

  // Notify the other participant (this used to be a Firestore trigger).
  const otherUid = (conv.participantIds || []).find((id) => id !== uid);
  if (otherUid) {
    await notifyUser(otherUid, 'message', '💬 New message',
      'You have a new message about a potential match.', { conversationId });
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// REPORTS: status changes (returned / closed)
// ---------------------------------------------------------------------------

/**
 * Find a report document across both collections.
 * Returns { report, collection } or null.
 */
async function findReport(reportId) {
  for (const collection of ['lostItems', 'foundItems']) {
    const snap = await firestore.collection(collection).doc(reportId).get();
    if (snap.exists) return { report: snap.data(), collection, ref: snap.ref };
  }
  return null;
}

/**
 * Mark an item as RETURNED. Only the report owner or an admin can do this.
 * Notifies the other side and resolves any connected matches.
 */
async function handleMarkReturned(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const reportId = data && data.reportId;
  if (!reportId) invalid('Missing report id.');

  const found = await findReport(reportId);
  if (!found) notFound('Report not found.');
  const { report, collection } = found;

  const profile = await getUserProfile(uid);
  const isAdmin = profile && profile.role === 'admin';
  if (!isAdmin && report.userId !== uid) {
    deny('You can only mark your own reports as returned.');
  }

  await firestore.collection(collection).doc(reportId).update({
    status: 'Returned',
    returnedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  // Resolve matches involving this report and notify the other side.
  const matches = await firestore
    .collection('matches')
    .where('status', 'in', ['pending', 'verified'])
    .get();
  const updates = [];
  matches.forEach((doc) => {
    const m = doc.data();
    if (m.lostItemId === reportId || m.foundItemId === reportId) {
      updates.push(doc.ref.update({ status: 'resolved', resolvedAt: serverTimestamp() }));
      const otherId = m.lostItemId === reportId ? m.foundItemId : m.lostItemId;
      const otherColl = m.lostItemId === reportId ? 'foundItems' : 'lostItems';
      firestore.collection(otherColl).doc(otherId).get().then((otherSnap) => {
        if (otherSnap.exists) {
          notifyUser(otherSnap.data().userId, 'returned', '✅ Item returned!',
            'An item you reported has been marked as returned. Thank you for using TRACEIT!',
            { reportId });
        }
      });
    }
  });
  await Promise.all(updates);

  return { ok: true, message: 'Marked as returned. 🎉' };
}

/** Owner closes their own report (item found elsewhere / no longer needed). */
async function handleCloseReport(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const reportId = data && data.reportId;
  if (!reportId) invalid('Missing report id.');

  const found = await findReport(reportId);
  if (!found) notFound('Report not found.');
  if (found.report.userId !== uid) {
    deny('You can only close your own reports.');
  }
  await found.ref.update({ status: 'Closed', updatedAt: serverTimestamp() });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// PHOTO ACCESS (signed, authorized, short-lived)
// ---------------------------------------------------------------------------

/**
 * Return a signed viewing URL for a report photo, ONLY if the caller is
 * allowed to see it (owner, admin, or a verified match participant).
 * Photos are stored with Cloudinary "authenticated" delivery - nothing is
 * publicly readable without a signature from this backend.
 */
async function handleGetReportPhoto(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const reportId = data && data.reportId;
  if (!reportId) invalid('Missing report id.');

  const found = await findReport(reportId);
  if (!found || !found.report.photoPublicId) notFound('No photo on this report.');

  // Authorization.
  const profile = await getUserProfile(uid);
  const isAdmin = profile && profile.role === 'admin';
  let allowed = isAdmin || found.report.userId === uid;
  if (!allowed) {
    const matches = await firestore
      .collection('matches')
      .where('participantIds', 'array-contains', uid)
      .where('status', 'in', ['verified', 'resolved'])
      .limit(10)
      .get();
    matches.forEach((doc) => {
      const m = doc.data();
      if (m.lostItemId === reportId || m.foundItemId === reportId) {
        allowed = true;
      }
    });
  }
  if (!allowed) {
    deny('You cannot view this photo.');
  }

  // Signed URL: only the backend can create it, and it is tied to the
  // Cloudinary account's secret. Nothing here is publicly guessable.
  const url = cloudinary.signedUrl(found.report.photoPublicId);
  return { url };
}

// ---------------------------------------------------------------------------
// ADMIN DASHBOARD
// ---------------------------------------------------------------------------

/** Returns { isAdmin } so the UI can show/hide the admin entry point. */
async function handleGetAdminStatus(uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  const profile = await getUserProfile(uid);
  return { isAdmin: Boolean(profile && profile.role === 'admin') };
}

/** Dashboard statistics + recent activity (admins only). */
async function handleGetAdminStats(uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  await requireAdmin(uid);

  const [lost, found, matches, returned, users] = await Promise.all([
    firestore.collection('lostItems').count().get(),
    firestore.collection('foundItems').count().get(),
    firestore.collection('matches').count().get(),
    firestore.collection('lostItems').where('status', '==', 'Returned').count().get(),
    firestore.collection('users').count().get(),
  ]);

  // A small sample of the most recent reports (admin view).
  const recent = [];
  for (const coll of ['lostItems', 'foundItems']) {
    const snap = await firestore.collection(coll).orderBy('createdAt', 'desc').limit(5).get();
    snap.forEach((doc) => recent.push({ id: doc.id, collection: coll, ...doc.data() }));
  }

  return {
    counts: {
      lost: lost.data().count,
      found: found.data().count,
      matches: matches.data().count,
      returned: returned.data().count,
      users: users.data().count,
    },
    recent,
  };
}

/** List reports with optional filters (admins only). */
async function handleAdminListReports(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  await requireAdmin(uid);

  const { type, status, limit = 50 } = data || {};
  const collection = type === 'found' ? 'foundItems' : 'lostItems';
  let query = firestore.collection(collection).orderBy('createdAt', 'desc').limit(Number(limit) || 50);
  if (status) {
    query = firestore.collection(collection).where('status', '==', status).orderBy('createdAt', 'desc').limit(Number(limit) || 50);
  }

  const snap = await query.get();
  const reports = [];
  snap.forEach((doc) => reports.push({ id: doc.id, collection, ...doc.data() }));
  return { reports };
}

/** Admin changes a report's status (mark returned, suspend fraud, ...). */
async function handleAdminSetReportStatus(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  await requireAdmin(uid);

  const { reportId, status } = data || {};
  const allowed = ['Active', 'Returned', 'Closed', 'Suspended', 'Matched'];
  if (!reportId || !allowed.includes(status)) {
    invalid('Invalid status.');
  }
  const found = await findReport(reportId);
  if (!found) notFound('Report not found.');
  await found.ref.update({ status, updatedAt: serverTimestamp() });
  return { ok: true };
}

/** Admin promotes/demotes a user. Only an existing admin can do this. */
async function handleAdminSetUserRole(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  await requireAdmin(uid);

  const { uid: targetUid, role } = data || {};
  if (!targetUid || !['user', 'admin'].includes(role)) {
    invalid('Invalid role.');
  }
  await firestore.collection('users').doc(targetUid).update({ role });
  return { ok: true };
}

/** Admin lists users. */
async function handleAdminListUsers(data, uid) {
  if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
  await requireAdmin(uid);

  const limit = Math.min(Number((data || {}).limit) || 50, 200);
  const snap = await firestore.collection('users').orderBy('createdAt', 'desc').limit(limit).get();
  const users = [];
  snap.forEach((doc) => users.push({ uid: doc.id, ...doc.data() }));
  return { users };
}

module.exports = {
  handleAiChat,
  handleCreateReport,
  runMatchingForReport,
  handleGetMatchDetails,
  handleSubmitVerificationClaim,
  handleOpenConversation,
  handleSendConversationMessage,
  handleMarkReturned,
  handleCloseReport,
  handleGetReportPhoto,
  handleGetAdminStatus,
  handleGetAdminStats,
  handleAdminListReports,
  handleAdminSetReportStatus,
  handleAdminSetUserRole,
  handleAdminListUsers,
  // Helpers (also used by tests / entry points)
  getUserProfile,
  requireAdmin,
  redactNumbers,
  safeReportView,
  auth,
};
