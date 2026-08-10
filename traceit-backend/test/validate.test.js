/**
 * validate.test.js
 * ----------------
 * Tests for input validation. Run with: npm test
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { validateReport, validatePhotoPublicId, looksSpammy } = require('../util/validate');

const goodPayload = {
  category: 'wallet',
  description: 'Black leather wallet with a zip pocket.',
  dateLost: '2026-08-01',
  location: 'Main library',
  characteristics: 'Slightly worn edges',
};

test('a well-formed report passes validation', () => {
  const result = validateReport(goodPayload, { type: 'lost' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.category, 'wallet');
  // The identifier is hashed upstream; validation keeps it as-is for hashing.
});

test('rejects unknown categories', () => {
  const result = validateReport({ ...goodPayload, category: 'diamond ring' }, { type: 'lost' });
  assert.strictEqual(result.ok, false);
});

test('rejects missing or too-short descriptions', () => {
  assert.strictEqual(validateReport({ ...goodPayload, description: 'x' }, { type: 'lost' }).ok, false);
  assert.strictEqual(validateReport({ ...goodPayload, description: '' }, { type: 'lost' }).ok, false);
});

test('rejects future dates', () => {
  const future = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString();
  const result = validateReport({ ...goodPayload, dateLost: future }, { type: 'lost' });
  assert.strictEqual(result.ok, false);
});

test('rejects spammy repeated-character descriptions', () => {
  assert.strictEqual(looksSpammy('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), true);
  assert.strictEqual(looksSpammy('This is a perfectly normal description.'), false);
});

test('photo public id must be inside the traceit folder and well-formed', () => {
  assert.strictEqual(validatePhotoPublicId('traceit/found-abc123-169').ok, true);
  assert.strictEqual(validatePhotoPublicId('traceit/chat-abc123').ok, true);
  assert.strictEqual(validatePhotoPublicId('uploads/abc123/photo.jpg').ok, false); // old storage path
  assert.strictEqual(validatePhotoPublicId('traceit/evil.exe').ok, false);
  assert.strictEqual(validatePhotoPublicId('traceit/x').ok, false); // too short
  assert.strictEqual(validatePhotoPublicId('').ok, true); // photo optional
  assert.strictEqual(validatePhotoPublicId(null).ok, true); // photo optional
});
