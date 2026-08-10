/**
 * reportService.js
 * ----------------
 * The single place where lost/found reports are created.
 *
 * WHY BOTH THE APP AND THE AI USE THIS FILE
 * -----------------------------------------
 * Whether a user fills in the form or tells the chatbot about their item,
 * the report goes through the exact same validation and security steps:
 *
 *   1. Validate input (category, description, dates, spam check).
 *   2. Hash any identifier (passport, NRC, IMEI...) - plaintext never stored.
 *   3. Check the photo path belongs to the uploader.
 *   4. Write the report to Firestore with the user's id and a status.
 *   5. Return the new report id so the caller can react to it.
 */

const { firestore, serverTimestamp } = require('../firebase');
const { secureHash } = require('../matching/identifier');
const { validateReport, validatePhotoPublicId } = require('../util/validate');
const { throwFriendly } = require('../util/errors');

const STATUS = {
  ACTIVE: 'Active',
  POTENTIAL_MATCH: 'Potential Match',
  VERIFICATION_REQUIRED: 'Verification Required',
  MATCHED: 'Matched',
  RETURNED: 'Returned',
  CLOSED: 'Closed',
  SUSPENDED: 'Suspended',
};

/**
 * Create a report. Collection is 'lostItems' or 'foundItems'.
 *
 * @param {string} type - 'lost' | 'found'
 * @param {object} payload - validated client payload
 * @param {string} uid - authenticated user id
 * @returns {Promise<{id: string}>} the new report document id
 */
async function createReport(type, payload, uid) {
  // 1. Validate ----------------------------------------------------------
  const checked = validateReport(payload, { type });
  if (!checked.ok) {
    const error = new Error(checked.error);
    throwFriendly(error, checked.error, { uid });
  }
  const data = checked.data;

  // 2. Validate the photo reference (defence against malicious uploads) ---
  // The photo itself lives in Cloudinary (private/authenticated); the report
  // only stores its public id so the backend can produce signed URLs later.
  const photo = validatePhotoPublicId(data.photoPublicId);
  if (!photo.ok) {
    throwFriendly(new Error(photo.error), photo.error, { uid });
  }

  // 3. Hash any identifier -----------------------------------------------
  // The plaintext identifier exists only in memory here and is discarded.
  // Firestore stores ONLY the SHA-256 hash.
  const identifierHash = data.identifier ? secureHash(data.identifier) : null;

  // 4. Build the document ------------------------------------------------
  const report = {
    type,
    userId: uid,
    category: data.category,
    description: data.description,
    location: data.location,
    characteristics: data.characteristics || '',
    dateLost: type === 'lost' ? data.dateLost : null,
    dateFound: type === 'found' ? data.dateFound : null,
    // Hash only - never the real identifier.
    identifierHash,
    // Cloudinary public id of the photo. Kept private (authenticated type);
    // only the owner, a matched counterpart, or an admin may fetch it
    // (see handleGetReportPhoto -> signed URL).
    photoPublicId: data.photoPublicId,
    // Hidden verification answer (e.g. what was inside the wallet).
    // Stored hashed so even we cannot peek - the claimant must prove
    // knowledge by typing the real answer, which is compared by hash.
    verificationAnswerHash: data.verificationAnswer
      ? secureHash(data.verificationAnswer)
      : null,
    status: STATUS.ACTIVE,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    // 5. Write to Firestore ----------------------------------------------
    const collection = type === 'lost' ? 'lostItems' : 'foundItems';
    const docRef = await firestore.collection(collection).add(report);
    return { id: docRef.id };
  } catch (error) {
    throwFriendly(error, 'Something went wrong while saving your report. Please try again.', { uid });
  }
}

/**
 * Fetch the documents for a list of report ids.
 * Used by the matching trigger to load the opposite side of a match.
 */
async function getReportsByIds(collection, ids) {
  if (!ids || ids.length === 0) return [];
  const snapshots = await firestore.collection(collection).get();
  const byId = {};
  snapshots.forEach((doc) => {
    byId[doc.id] = doc.data();
  });
  return ids
    .map((id) => ({ id, ...byId[id] }))
    .filter((item) => item.category); // only real reports
}

module.exports = { createReport, getReportsByIds, STATUS };
