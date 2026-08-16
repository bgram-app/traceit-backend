/**
 * notify.js
 * ---------
 * Creates a notification for a user in the `notifications` collection.
 *
 * WHY A SEPARATE HELPER
 * ---------------------
 * Notifications can be delivered by multiple channels: the in-app bell,
 * and - for WhatsApp users - a direct WhatsApp message from the bot.
 * Keeping every notification creation behind ONE function means we can
 * add email and push later in a single place without touching the app.
 *
 * WHO GETS WHATSAPP DELIVERY
 * --------------------------
 * Users whose id starts with 'wa_' are WhatsApp-channel users. For them we
 * ALSO text the notification. Anti-spam guard lives in whatsapp.js: we only
 * message people who have messaged the bot first, and never broadcast.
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

  // WhatsApp users get the same message as a text from the bot.
  // Lazy requires avoid circular imports (whatsapp.js -> api.js -> notify.js).
  // Prefer the OFFICIAL Cloud API channel when it is configured; fall back
  // to the unofficial Baileys channel otherwise.
  if (String(userId).startsWith('wa_')) {
    try {
      const cloud = require('../whatsappCloud');
      if (cloud.isConfigured()) {
        await cloud.sendWhatsAppNotification(userId, `${title}\n\n${body}`);
      } else {
        const whatsapp = require('../whatsapp');
        await whatsapp.sendWhatsAppNotification(userId, `${title}\n\n${body}`);
      }
    } catch (error) {
      // A failed WhatsApp send must never break the main flow either.
      console.error('[traceit] WhatsApp notification failed', error && error.message ? error.message : error);
    }
  }
}

module.exports = { notifyUser };
