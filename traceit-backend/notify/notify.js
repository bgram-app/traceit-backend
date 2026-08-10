/**
 * notify.js
 * ---------
 * Creates a notification for a user in the `notifications` collection.
 *
 * WHY A SEPARATE HELPER
 * ---------------------
 * Notifications will later be delivered by email, push, and eventually
 * WhatsApp. Keeping every notification creation behind ONE function means
 * we can add those delivery channels in a single place later without
 * touching the rest of the app.
 */

const { firestore, serverTimestamp } = require('../firebase');

/**
 * @param {string} userId - who receives the notification
 * @param {string} type - 'match' | 'verification' | 'message' | 'returned' | 'system'
 * @param {string} title - short headline
 * @param {string} body - friendly explanation
 * @param {object} linkData - optional data (e.g. { matchId, reportId })
 */
async function notifyUser(userId, type, title, body, linkData = {}) {
  if (!userId) return;
  try {
    await firestore.collection('notifications').add({
      forUserId: userId,
      type,
      title,
      body,
      linkData,
      read: false,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    // Notifications must never break the main flow - log and continue.
    console.error('[traceit] Failed to create notification', error && error.message ? error.message : error);
  }
}

module.exports = { notifyUser };
