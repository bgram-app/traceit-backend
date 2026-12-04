/**
 * matchView.js
 * ------------
 * The safe view of a match: who may see it, what may be shown, and which
 * fields must be redacted.
 *
 * Shared by the HTTP API (`/api/matches/details`) and the AI assistant's
 * `get_match` tool, so both surfaces apply exactly the same privacy rules.
 */

const { AppError } = require('../util/errors');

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

function createMatchView({ firestore }) {
  /**
   * Load one match with both report views.
   *
   * @param {string} matchId
   * @param {string} uid - the viewer
   * @param {object} [options] - { isAdmin } skips the participant check
   */
  async function loadMatchDetails(matchId, uid, { isAdmin = false } = {}) {
    if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
    if (!matchId) throw new AppError('Missing match id.', 'invalid-argument');

    const matchSnap = await firestore.collection('matches').doc(matchId).get();
    if (!matchSnap.exists) throw new AppError('Match not found.', 'not-found');
    const match = { id: matchSnap.id, ...matchSnap.data() };

    if (!isAdmin && !(match.participantIds || []).includes(uid)) {
      throw new AppError('You cannot view this match.', 'permission-denied');
    }

    const [lostSnap, foundSnap] = await Promise.all([
      firestore.collection('lostItems').doc(match.lostItemId).get(),
      firestore.collection('foundItems').doc(match.foundItemId).get(),
    ]);
    const lost = lostSnap.exists ? { id: lostSnap.id, ...lostSnap.data() } : null;
    const found = foundSnap.exists ? { id: foundSnap.id, ...foundSnap.data() } : null;

    return {
      matchId,
      confidence: match.confidence,
      matchStatus: match.status,
      signals: match.signals || [],
      matchType: match.matchType || 'description',
      lost: lost ? safeReportView(lost, uid) : null,
      found: found ? safeReportView(found, uid) : null,
    };
  }

  return { loadMatchDetails };
}

module.exports = { redactNumbers, safeReportView, createMatchView };
