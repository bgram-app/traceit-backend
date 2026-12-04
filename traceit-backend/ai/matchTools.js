/**
 * matchTools.js
 * -------------
 * The assistant tools that take a user past the report:
 *
 *   list_my_matches  -> "have you found anything that matches my item?"
 *   get_match        -> details of one match, redacted like the web UI
 *   claim_match      -> submit the hidden detail that proves ownership
 *
 * The matching engine and the claim rules stay the authority here: these
 * tools only read what it produced and delegate the decision to
 * matching/claimService.js. The AI never invents or decides a match.
 */

const { safeReportView } = require('../matching/matchView');

// How many matches we hand the model at once (keeps replies short).
const MAX_LISTED_MATCHES = 8;

function createdAtMillis(match) {
  const created = match.createdAt;
  if (created && typeof created.toMillis === 'function') return created.toMillis();
  if (created && typeof created.toDate === 'function') return created.toDate().getTime();
  return 0;
}

/**
 * @param {object} deps
 * @param {object} deps.firestore
 * @param {object} deps.matchView - createMatchView({ firestore }) instance
 * @param {object} deps.claimService - createClaimService(...) instance
 */
function createMatchTools({ firestore, matchView, claimService }) {
  /**
   * Every match this user takes part in, newest first, with the other
   * person's report summarised through the same redaction the UI uses.
   */
  async function listMyMatches(args, uid) {
    const snap = await firestore
      .collection('matches')
      .where('participantIds', 'array-contains', uid)
      .limit(50)
      .get();

    const rows = [];
    snap.forEach((doc) => rows.push({ id: doc.id, ...doc.data() }));
    if (rows.length === 0) return 'This user has no matches yet.';

    rows.sort((a, b) => createdAtMillis(b) - createdAtMillis(a));
    const shown = rows.slice(0, MAX_LISTED_MATCHES);

    const matches = [];
    for (const match of shown) {
      const [lostSnap, foundSnap] = await Promise.all([
        firestore.collection('lostItems').doc(match.lostItemId).get(),
        firestore.collection('foundItems').doc(match.foundItemId).get(),
      ]);
      const lost = lostSnap.exists ? { id: lostSnap.id, ...lostSnap.data() } : null;
      const found = foundSnap.exists ? { id: foundSnap.id, ...foundSnap.data() } : null;
      // Show the other person's report; if both are the user's own, show the
      // found one (the side that can be claimed).
      const counterpart = lost && lost.userId !== uid ? lost : found;
      matches.push({
        matchId: match.id,
        status: match.status || 'pending',
        confidence: match.confidence || 'possible',
        signals: match.signals || [],
        item: counterpart ? safeReportView(counterpart, uid) : null,
      });
    }

    return JSON.stringify({
      total: rows.length,
      showing: matches.length,
      matches,
    });
  }

  /** One match in detail (participants only). */
  async function getMatch(args, uid) {
    const matchId = String((args && args.matchId) || '').trim();
    if (!matchId) return 'Error: matchId is required.';
    try {
      const details = await matchView.loadMatchDetails(matchId, uid);
      return JSON.stringify(details);
    } catch (error) {
      return `Error: ${error.message || 'could not load that match.'}`;
    }
  }

  /**
   * Submit a claim on a match. Only the person who lost the item can claim,
   * and when the finder recorded a hidden detail we must have the user's
   * answer first (handing the model a clear instruction instead of guessing).
   */
  async function claimMatch(args, uid) {
    const matchId = String((args && args.matchId) || '').trim();
    if (!matchId) return 'Error: matchId is required.';

    let details;
    try {
      details = await matchView.loadMatchDetails(matchId, uid);
    } catch (error) {
      return `Error: ${error.message || 'could not load that match.'}`;
    }

    if (!details.lost || !details.lost.isMine) {
      return 'Error: only the person who lost the item can claim this match.';
    }
    if (details.matchStatus === 'verified') {
      return JSON.stringify({ result: 'already-verified', message: 'This match is already verified. The two sides can connect through TRACEIT.' });
    }

    const answer = String((args && args.answer) || '').trim();
    if (details.found && details.found.hasHiddenVerification && answer.length < 3) {
      return 'NEEDS_ANSWER: the finder recorded a hidden detail. Ask the user what was inside the item (or what is distinctive about it) before calling this tool again.';
    }

    try {
      const result = await claimService.submitClaim({ matchId, answer, uid });
      return JSON.stringify(result);
    } catch (error) {
      return `Error: ${error.message || 'the claim could not be submitted.'}`;
    }
  }

  return { listMyMatches, getMatch, claimMatch };
}

module.exports = { createMatchTools, MAX_LISTED_MATCHES };
