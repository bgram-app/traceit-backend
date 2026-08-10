/**
 * rateLimit.js
 * ------------
 * A tiny per-user rate limiter.
 *
 * WHY IT EXISTS
 * -------------
 * Without limits, a malicious user could spam AI requests (costing money)
 * or flood the database with fake reports. We count how many times a user
 * has called an operation inside a rolling time window and reject calls
 * that go over the limit.
 *
 * Implementation: a Firestore document per user per operation keeps a list
 * of recent timestamps. We trim old ones, count the rest, and save back.
 * This is intentionally simple and good enough for an MVP.
 */

const { firestore } = require('../firebase'); // admin Firestore instance

const LIMITS = {
  aiChat: { windowMs: 60 * 1000, max: 12 },      // 12 AI calls / minute
  createReport: { windowMs: 60 * 60 * 1000, max: 20 }, // 20 reports / hour
  verification: { windowMs: 60 * 60 * 1000, max: 15 },
};

/**
 * Check and record a call. Throws a friendly error if over the limit.
 *
 * @param {string} uid - authenticated user id
 * @param {string} operation - key into LIMITS
 */
async function checkRateLimit(uid, operation) {
  const config = LIMITS[operation];
  if (!config) return; // unknown operations are not limited

  const now = Date.now();
  const docRef = firestore
    .collection('rateLimits')
    .doc(`${uid}_${operation}`);

  // Firestore transactions guarantee the read-modify-write is atomic,
  // so two simultaneous calls cannot both slip past the limit.
  await firestore.runTransaction(async (transaction) => {
    const snap = await transaction.get(docRef);
    let times = snap.exists ? snap.data().times || [] : [];

    // Drop timestamps outside the window.
    times = times.filter((t) => now - t < config.windowMs);

    if (times.length >= config.max) {
      throw new Error(`rate_limited:${operation}`);
    }

    times.push(now);
    transaction.set(docRef, { times, updatedAt: now }, { merge: true });
  });
}

module.exports = { checkRateLimit, LIMITS };
