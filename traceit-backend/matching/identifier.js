/**
 * identifier.js
 * -------------
 * Secure handling of document identifiers (passport number, NRC number,
 * study permit number, student ID, driver's licence number, IMEI, ...).
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Identifiers are sensitive. If we stored "Passport AB1234567" in Firestore,
 * anyone with read access to the database could look up a person by number.
 * Instead we only ever store a one-way cryptographic hash of the identifier.
 * A hash cannot be turned back into the original number, but two people who
 * enter the SAME number will produce the SAME hash, so we can still match.
 *
 * HOW IT WORKS
 * ------------
 *   User enters:  "nrc-123456/78/1"
 *        |  (normalize: uppercase, remove spaces/dashes, keep digits/letters)
 *        v
 *   "NRC123456781"
 *        |  (SHA-256, hex)
 *        v
 *   "9f2c...a1"  <-- this string is what gets stored in Firestore
 *
 * The plaintext identifier NEVER reaches Firestore. The client sends it to a
 * Cloud Function, the function hashes it, and only the hash is written.
 */

const crypto = require('crypto');

/**
 * Normalize an identifier so that "AB 123-456" and "ab123456" match.
 * We keep only letters and digits and uppercase everything.
 *
 * @param {string} raw - the identifier typed by the user
 * @returns {string} normalized identifier, or '' if nothing usable
 */
function normalizeIdentifier(raw) {
  if (typeof raw !== 'string') return '';
  // Uppercase and strip everything that is not a letter or a digit.
  // This handles spaces, dashes, slashes and dots found in real IDs.
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Hash a normalized identifier with SHA-256.
 * SHA-256 is one-way: you cannot recover the identifier from the hash.
 * Two identical identifiers always produce two identical hashes.
 *
 * @param {string} normalized - output of normalizeIdentifier()
 * @returns {string} hex SHA-256 digest
 */
function hashIdentifier(normalized) {
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/**
 * One-stop helper: normalize + hash in a single call.
 * Returns '' for empty input so callers can skip hashing safely.
 *
 * @param {string} rawIdentifier - identifier typed by the user
 * @returns {string} SHA-256 hash of the normalized identifier ('' if empty)
 */
function secureHash(rawIdentifier) {
  const normalized = normalizeIdentifier(rawIdentifier);
  if (normalized.length < 4) {
    // Very short "identifiers" are too weak to match on (e.g. "AB").
    return '';
  }
  return hashIdentifier(normalized);
}

/**
 * Compare a newly-typed identifier against the stored hash.
 * This is the ONLY way we compare identifiers - we never compare
 * plaintext numbers.
 *
 * @param {string} rawIdentifier - identifier typed by a user
 * @param {string} storedHash - hash saved on a lost/found report
 * @returns {boolean} true if they refer to the same identifier
 */
function identifierMatches(rawIdentifier, storedHash) {
  if (!storedHash) return false;
  const candidateHash = secureHash(rawIdentifier);
  if (!candidateHash) return false;
  // Timing-safe comparison - prevents subtle side-channel attacks.
  return crypto.timingSafeEqual(
    Buffer.from(candidateHash, 'hex'),
    Buffer.from(storedHash, 'hex')
  );
}

module.exports = {
  normalizeIdentifier,
  hashIdentifier,
  secureHash,
  identifierMatches,
};
