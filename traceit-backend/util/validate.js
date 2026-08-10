/**
 * validate.js
 * -----------
 * All user input arrives here before it is trusted. This is the first line
 * of defence against spam, fake reports and malicious uploads.
 *
 * The same rules run in the Cloud Functions (this file) AND roughly in the
 * browser (for a fast friendly experience) - but the server is the real gate.
 */

// The exact list of categories shown in the app. The AI can only create
// reports using these too, so the database stays clean and matchable.
const CATEGORIES = [
  'study permit',
  'passport',
  'nrc',
  'student id',
  "driver's licence",
  'phone',
  'laptop',
  'wallet',
  'keys',
  'bank card',
  'bag',
  'books',
  'electronics',
  'other',
];

// Items that usually carry a unique identifier and should be matched by hash.
const IDENTIFIER_CATEGORIES = [
  'study permit',
  'passport',
  'nrc',
  'student id',
  "driver's licence",
  'phone',
  'laptop',
  'bank card',
];

const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_LOCATION_LENGTH = 300;
const MAX_CHARACTERISTICS_LENGTH = 1000;

/**
 * Validate a single field: must exist, be a string, and be long enough.
 * Returns an error message or '' if the field is OK.
 */
function requireText(value, label, { min = 3, max = MAX_DESCRIPTION_LENGTH } = {}) {
  if (typeof value !== 'string' || value.trim().length < min) {
    return `${label} is required (at least ${min} characters).`;
  }
  if (value.trim().length > max) {
    return `${label} is too long (max ${max} characters).`;
  }
  return '';
}

function requireCategory(category) {
  if (typeof category !== 'string') return 'Please choose a category.';
  const normalized = category.trim().toLowerCase();
  if (!CATEGORIES.includes(normalized)) {
    return 'That category is not recognised.';
  }
  return '';
}

function requireDate(value, label) {
  if (!value) return `${label} is required.`;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return `${label} is not a valid date.`;
  if (time > Date.now() + 24 * 60 * 60 * 1000) {
    return `${label} cannot be in the future.`;
  }
  return '';
}

/**
 * Basic abuse check: reject reports with an obviously unrealistic amount of
 * repeated text (e.g. "aaaa....") which is a classic spam signature.
 */
function looksSpammy(text) {
  if (typeof text !== 'string' || text.length < 20) return false;
  // If one single character makes up more than 60% of the text -> spam.
  const counts = {};
  for (const ch of text.toLowerCase().trim()) {
    counts[ch] = (counts[ch] || 0) + 1;
  }
  const max = Math.max(...Object.values(counts));
  return max / text.length > 0.6;
}

/**
 * Validate the payload of a lost or found report.
 * Returns { ok: true, data } or { ok: false, error }.
 */
function validateReport(payload, { type }) {
  const errors = [];

  const categoryError = requireCategory(payload.category);
  if (categoryError) errors.push(categoryError);

  const descriptionError = requireText(payload.description, 'Description', {
    min: 10,
  });
  if (descriptionError) errors.push(descriptionError);
  if (looksSpammy(payload.description || '')) errors.push('That description looks like spam. Please write it in your own words.');

  const locationError = requireText(payload.location, 'Approximate location', {
    min: 2,
    max: MAX_LOCATION_LENGTH,
  });
  if (locationError) errors.push(locationError);

  const dateError = requireDate(
    payload.dateLost || payload.dateFound,
    type === 'lost' ? 'Date lost' : 'Date found'
  );
  if (dateError) errors.push(dateError);

  if (
    payload.characteristics &&
    payload.characteristics.length > MAX_CHARACTERISTICS_LENGTH
  ) {
    errors.push(`Characteristics are too long (max ${MAX_CHARACTERISTICS_LENGTH} characters).`);
  }

  if (payload.identifier && payload.identifier.length > 60) {
    errors.push('That identifier looks too long - please check it.');
  }

  if (errors.length > 0) {
    return { ok: false, error: errors[0] };
  }

  // Build a clean, validated data object - we never store raw user input
  // beyond these known fields.
  return {
    ok: true,
    data: {
      category: payload.category.trim().toLowerCase(),
      description: payload.description.trim(),
      dateLost: type === 'lost' ? new Date(payload.dateLost).toISOString() : null,
      dateFound: type === 'found' ? new Date(payload.dateFound).toISOString() : null,
      location: payload.location.trim(),
      characteristics: (payload.characteristics || '').trim(),
      identifier: (payload.identifier || '').trim() || null,
      // Optional hidden verification answer (wallet contents, key details...)
      verificationAnswer: (payload.verificationAnswer || '').trim() || null,
      // Cloudinary public id of the uploaded photo, e.g. "traceit/found-abc-169"
      photoPublicId: (payload.photoPublicId || '').trim() || null,
    },
  };
}

/**
 * Validate an uploaded image reference (a Cloudinary public id).
 *
 * Uploads are stored under the "traceit/" folder with a short random id
 * generated by the browser. The server double-checks the format so a user
 * can never smuggle in a path to something else (defence against abuse).
 *
 * @param {string} photoPublicId - e.g. "traceit/found-abc123-169"
 */
function validatePhotoPublicId(photoPublicId) {
  if (!photoPublicId) return { ok: true, id: null };
  if (typeof photoPublicId !== 'string') return { ok: false, error: 'Invalid photo.' };
  // Must be inside our folder, with an id of only letters/digits/_/-
  if (!/^traceit\/[A-Za-z0-9_-]{6,}$/.test(photoPublicId)) {
    return { ok: false, error: 'Invalid photo reference.' };
  }
  return { ok: true, id: photoPublicId };
}

module.exports = {
  CATEGORIES,
  IDENTIFIER_CATEGORIES,
  validateReport,
  validatePhotoPublicId,
  requireText,
  requireCategory,
  requireDate,
  looksSpammy,
};
