/**
 * errors.js
 * ---------
 * Turns internal errors into safe, friendly messages for users.
 *
 * RULES:
 *  - Never leak internal details (stack traces, error codes, API keys).
 *  - Technical details go to the server log for the developer only.
 *  - Users see short, human messages they can act on.
 *
 * This file is intentionally framework-agnostic: it is used BOTH by the
 * Firebase Cloud Functions entry point (functions/index.js) and by the
 * plain Node/Express server (functions/server.js) that runs on free
 * hosting like Render. Instead of throwing firebase-functions HttpsErrors,
 * we throw our own AppError; each entry point converts it to its own
 * error format (HttpsError or an HTTP response).
 */

/**
 * Our own application error. Carries a stable `code` that the entry
 * points map to the right HTTP status / HttpsError code:
 *   unauthenticated | permission-denied | not-found | invalid-argument
 *   resource-exhausted | failed-precondition | internal
 */
class AppError extends Error {
  constructor(message, code = 'internal') {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

/**
 * Recognize our own sentinel errors (prefix "rate_limited:") and generic
 * Firebase errors, and return an appropriate error code.
 */
function mapErrorToCode(error) {
  const msg = error && error.message ? error.message : '';
  if (msg.startsWith('rate_limited:')) return 'resource-exhausted';
  if (msg.includes('permission-denied') || msg.includes('PERMISSION_DENIED')) {
    return 'permission-denied';
  }
  if (msg.includes('already exists') || msg.includes('ALREADY_EXISTS')) {
    return 'already-exists';
  }
  if (msg.includes('not found') || msg.includes('NOT_FOUND')) {
    return 'not-found';
  }
  return 'internal';
}

/**
 * Wrap an error for the caller. `context` should contain { uid }.
 * Throws an AppError with a friendly message - it never returns.
 */
function throwFriendly(error, message, context) {
  // Log the technical detail server-side only. Never send it to the client.
  console.error(`[traceit] ${message} :: ${error && error.message ? error.message : error}`, {
    uid: context && context.uid,
  });
  throw new AppError(message, mapErrorToCode(error));
}

module.exports = { AppError, mapErrorToCode, throwFriendly };
