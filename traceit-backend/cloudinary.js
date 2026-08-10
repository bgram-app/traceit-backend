/**
 * cloudinary.js
 * -------------
 * The ONLY place that talks to Cloudinary (the free image host that
 * replaces Firebase Storage on the no-credit-card setup).
 *
 * WHY CLOUDINARY
 * --------------
 * Firebase Storage needs the paid Blaze plan on new projects. Cloudinary's
 * free plan needs no credit card, so photos move here. The app keeps the
 * same privacy promise: uploads use Cloudinary's "authenticated" delivery
 * type, which means the images are NOT publicly fetchable - only the
 * backend can produce signed (temporary) viewing URLs.
 *
 * SECURITY
 * --------
 * The Cloudinary API Secret lives ONLY here (server-side env vars), never
 * in the browser. The browser asks THIS module for an upload signature,
 * then uploads the file directly to Cloudinary - the secret never leaves
 * the server.
 *
 * ENV VARS (set in Render / functions/.env):
 *   CLOUDINARY_CLOUD_NAME  - shown in the Cloudinary dashboard, e.g. xwqrrcsa
 *   CLOUDINARY_API_KEY     - from Cloudinary dashboard -> View API Keys
 *   CLOUDINARY_API_SECRET  - from Cloudinary dashboard -> View API Keys
 */

const cloudinary = require('cloudinary').v2;
const { AppError } = require('./util/errors');

// The folder every TRACEIT photo lives in (inside your Cloudinary account).
const FOLDER = 'traceit';

/** Lazily configure the SDK from environment variables. */
function getConfigured() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      'CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must be configured on the server.',
      'internal'
    );
  }
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
  });
  return { cloudName, apiKey };
}

/**
 * Build an upload signature for the browser.
 *
 * The browser generates its own random `publicId` (e.g. "found-abc123-169"),
 * then calls POST /api/uploads/signature. We return the signature + params;
 * the browser POSTs the file + these params to Cloudinary. Because the
 * signature is made with our API secret, Cloudinary accepts the upload -
 * but the secret itself never appears in the browser.
 *
 * @param {string} publicId - short unique id WITHOUT the traceit/ folder
 * @returns {object} { cloudName, apiKey, timestamp, signature, params }
 */
function signUpload(publicId) {
  const { cloudName, apiKey } = getConfigured();
  const timestamp = Math.round(Date.now() / 1000);
  // `type: 'authenticated'` = only signed URLs can view the image.
  const params = {
    timestamp,
    public_id: publicId,
    folder: FOLDER,
    type: 'authenticated',
  };
  const signature = cloudinary.utils.api_sign_request(params, process.env.CLOUDINARY_API_SECRET);
  return { cloudName, apiKey, timestamp, signature, params };
}

/**
 * Produce a signed viewing URL for an authenticated image.
 * Only someone with this URL (owner / verified match partner / admin) can
 * load the image - it is never publicly guessable.
 *
 * @param {string} publicId - full public id, e.g. "traceit/found-abc123-169"
 * @returns {string} signed https URL
 */
function signedUrl(publicId) {
  getConfigured();
  return cloudinary.url(publicId, {
    type: 'authenticated',
    sign_url: true,
    secure: true,
    transformation: { width: 1200, crop: 'limit', quality: 'auto' },
  });
}

/**
 * Download an uploaded image (used by the AI to look at photos).
 * The backend can do this because it owns the API secret.
 *
 * @param {string} publicId - full public id
 * @returns {Promise<{buffer: Buffer, mimeType: string}>}
 */
async function download(publicId) {
  const url = signedUrl(publicId);
  const response = await fetch(url);
  if (!response.ok) {
    throw new AppError('Could not read that image from the photo host.', 'internal');
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const mimeType = response.headers.get('content-type') || 'image/jpeg';
  return { buffer, mimeType };
}

module.exports = { signUpload, signedUrl, download, FOLDER };
