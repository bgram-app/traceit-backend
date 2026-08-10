/**
 * firebase.js
 * -----------
 * Creates the single Firebase Admin SDK instance used by the backend.
 * The Admin SDK runs with full (server-side) privileges - it can
 * read/write Firestore regardless of security rules. That is why we must
 * be extra careful that all access checks happen in OUR code, and that
 * the admin SDK is NEVER exposed to the browser.
 *
 * WHERE THE CREDENTIALS COME FROM
 * -------------------------------
 *  - Firebase Cloud Functions : ambient runtime credentials (no setup).
 *  - Render (free hosting)    : the FIREBASE_SERVICE_ACCOUNT environment
 *    variable holds the JSON of a service-account key. Generate it in the
 *    Firebase console: Project settings -> Service accounts -> Generate
 *    new private key. Paste the whole JSON into the Render env var.
 */

const admin = require('firebase-admin');

let app = null;

/**
 * Initialise the Admin SDK exactly once. Called lazily so the server can
 * still boot (and answer /api/health) even when credentials are missing.
 */
function ensureApp() {
  if (app) return app;
  const projectId = process.env.FIREBASE_PROJECT_ID || 'traceit-76f3e';
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (serviceAccount) {
    app = admin.initializeApp({
      projectId,
      credential: admin.credential.cert(JSON.parse(serviceAccount)),
    });
  } else {
    // Cloud Functions / emulators: ambient Application Default Credentials.
    app = admin.initializeApp({ projectId });
  }
  return app;
}

module.exports = {
  admin,
  // Lazy getters: each service is created only when it is first used.
  get firestore() { return admin.firestore(ensureApp()); },
  get auth() { return admin.auth(ensureApp()); },
  get storage() { return admin.storage(ensureApp()); },
  FieldValue: admin.firestore.FieldValue,
  // Server timestamp helper - writes the CURRENT server time into documents
  // so clients cannot fake timestamps.
  serverTimestamp: admin.firestore.FieldValue.serverTimestamp,
};
