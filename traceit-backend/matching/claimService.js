/**
 * claimService.js
 * ---------------
 * The one place that decides whether a claim on a match is verified.
 *
 * Shared by the HTTP API (`/api/matches/claim`) and the AI assistant's
 * `claim_match` tool so the same rules apply whichever way a user claims:
 *
 *   - only a participant may claim,
 *   - the submitted answer is hashed and compared with the hidden answer the
 *     finder recorded (never stored in plaintext, never echoed back),
 *   - a verified claim marks the match verified and tells the finder,
 *   - a mismatch shares nothing and warns the finder,
 *   - if the finder recorded no hidden answer, the claim is accepted and the
 *     two sides talk through the TRACEIT relay (MVP compromise).
 */

const { identifierMatches, secureHash } = require('./identifier');
const { AppError } = require('../util/errors');

/**
 * @param {object} deps
 * @param {object} deps.firestore
 * @param {function} deps.notify - notifyUser(userId, type, title, body, data)
 * @param {function} deps.serverTimestamp - FieldValue.serverTimestamp
 */
function createClaimService({ firestore, notify, serverTimestamp }) {
  /**
   * @param {object} input
   * @param {string} input.matchId
   * @param {string} input.answer - what the claimant says was inside / distinctive
   * @param {string} input.uid - the claimant
   * @returns {Promise<{result: 'verified'|'mismatch', message: string}>}
   */
  async function submitClaim({ matchId, answer, uid }) {
    if (!uid) throw new AppError('Please sign in first.', 'unauthenticated');
    if (!matchId) throw new AppError('Missing match id.', 'invalid-argument');

    const matchSnap = await firestore.collection('matches').doc(matchId).get();
    if (!matchSnap.exists) throw new AppError('Match not found.', 'not-found');
    const match = matchSnap.data();
    if (!(match.participantIds || []).includes(uid)) {
      throw new AppError('You cannot verify this match.', 'permission-denied');
    }

    // The hidden answer lives on the FOUND report.
    const foundSnap = await firestore.collection('foundItems').doc(match.foundItemId).get();
    if (!foundSnap.exists) throw new AppError('Found item report not found.', 'not-found');
    const foundItem = foundSnap.data();

    const text = String(answer || '').trim();
    if (foundItem.verificationAnswerHash && text.length < 3) {
      throw new AppError('Please describe what was inside or distinctive about the item.', 'invalid-argument');
    }

    // Decide the result.
    let result;
    if (foundItem.verificationAnswerHash) {
      // Compare by hash - the plaintext answer never touches the database.
      result = identifierMatches(text, foundItem.verificationAnswerHash) ? 'verified' : 'mismatch';
    } else {
      // No hidden details were provided by the finder - accept the claim
      // and let the humans talk via the relay.
      result = 'verified';
    }

    // Record the attempt (for audit and dispute handling).
    // We store only the HASH of the answer - never the answer itself.
    await firestore.collection('verificationRequests').add({
      matchId,
      claimantId: uid,
      answerHash: foundItem.verificationAnswerHash ? secureHash(text) : null,
      result,
      createdAt: serverTimestamp(),
    });

    if (result === 'verified') {
      await firestore.collection('matches').doc(matchId).update({
        status: 'verified',
        verifiedAt: serverTimestamp(),
        verifiedBy: uid,
      });
      await notify(
        foundItem.userId,
        'verification',
        '🛡️ A claim has been verified',
        'The owner verified their claim on an item you found. You can now connect with them.',
        { matchId }
      );
      return { result, message: 'Your claim has been verified. You can now connect with the finder.' };
    }

    // Mismatch: do NOT open the connection. The finder is warned.
    await notify(
      foundItem.userId,
      'verification',
      '⚠️ Someone tried to claim your find',
      'Someone claimed an item you found, but their answer did not match your hidden details. No contact details were shared.',
      { matchId }
    );
    return {
      result,
      message: "Your answer did not match the finder's hidden details. Contact the TRACEIT team if you believe this is a mistake.",
    };
  }

  return { submitClaim };
}

module.exports = { createClaimService };
