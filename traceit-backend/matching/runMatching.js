/**
 * runMatching.js
 * --------------
 * Runs the matching engine whenever a new report is created and saves any
 * potential matches to Firestore, notifying both sides.
 *
 * FLOW (triggered by Firestore onCreate):
 *
 *   new lost report created
 *        |
 *        v
 *   load all active found reports
 *        |
 *        v
 *   matchEngine.findMatches(...)  <- deterministic scoring, no AI here
 *        |
 *        v
 *   save matches to `matches` collection
 *        |
 *        v
 *   notify the owner and the finder
 */

const { firestore, serverTimestamp } = require('../firebase');
const { findMatches } = require('./matchEngine');
const { notifyUser } = require('../notify/notify');

/**
 * Run the matching engine for a newly created report and save any
 * potential matches, notifying both sides.
 *
 * Called by the Firestore onCreate triggers (Cloud Functions) AND directly
 * by the Express server after a report is created (free hosting has no
 * database triggers). Both callers pass the same plain report object.
 *
 * @param {object} reportData - the report document: { id, ...fields }
 * @param {'lost'|'found'} type - which collection it landed in
 * @returns {Promise<number>} how many matches were saved
 */
async function runMatchingForNewReport(reportData, type) {
  const newReport = reportData || {};
  if (!newReport.category) return 0; // safety: malformed report, skip

  // Find candidate reports of the OPPOSITE type.
  const candidatesCollection = type === 'lost' ? 'foundItems' : 'lostItems';
  const candidatesQuery = await firestore
    .collection(candidatesCollection)
    .where('status', '==', 'Active')
    .get();

  const candidates = [];
  candidatesQuery.forEach((doc) => {
    candidates.push({ id: doc.id, ...doc.data() });
  });

  const matches = findMatches(newReport, candidates);

  // Persist each potential match (strong or possible only - 'none' is dropped).
  for (const match of matches) {
    // Load both reports so we can record WHO the participants are.
    // participantIds lets security rules and authorization checks decide
    // who may see this match without reading the reports again.
    const { lostItems, foundItems } = await loadBothReports(
      match.lostItemId,
      match.foundItemId
    );
    if (!lostItems || !foundItems) continue; // malformed side - skip

    const matchRef = await firestore.collection('matches').add({
      lostItemId: match.lostItemId,
      foundItemId: match.foundItemId,
      participantIds: [lostItems.userId, foundItems.userId],
      score: match.score,
      confidence: match.confidence, // 'strong' | 'possible'
      signals: match.signals,
      matchType: match.matchType,   // 'identifier' | 'description'
      status: 'pending',            // pending -> verified -> resolved
      createdAt: serverTimestamp(),
    });

    // Tell both sides. Match details are safe to notify about - they only
    // reference report ids, never identifiers or private info.
    if (lostItems) {
      await notifyUser(
        lostItems.userId,
        'match',
        '🎉 We may have found your item',
        'A found item report could match what you lost. Open it to verify.',
        { matchId: matchRef.id, reportId: lostItems.id }
      );
    }
    if (foundItems) {
      await notifyUser(
        foundItems.userId,
        'match',
        '🔎 Someone may have lost this item',
        'A lost item report could match what you found. Open it to verify.',
        { matchId: matchRef.id, reportId: foundItems.id }
      );
    }
  }

  return matches.length;
}

/**
 * Load the two report docs involved in a match (by id).
 */
async function loadBothReports(lostItemId, foundItemId) {
  const lostSnap = await firestore.collection('lostItems').doc(lostItemId).get();
  const foundSnap = await firestore.collection('foundItems').doc(foundItemId).get();
  return {
    lostItems: lostSnap.exists ? { id: lostSnap.id, ...lostSnap.data() } : null,
    foundItems: foundSnap.exists ? { id: foundSnap.id, ...foundSnap.data() } : null,
  };
}

module.exports = { runMatchingForNewReport };
