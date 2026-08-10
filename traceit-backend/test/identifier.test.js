/**
 * identifier.test.js
 * ------------------
 * Tests for secure identifier handling. Run with: npm test (in /functions)
 */

const { test } = require('node:test');
const assert = require('node:assert');
const {
  normalizeIdentifier,
  hashIdentifier,
  secureHash,
  identifierMatches,
} = require('../matching/identifier');

test('normalizeIdentifier strips spaces, dashes and lowercase', () => {
  assert.strictEqual(normalizeIdentifier('abc-123 456'), 'ABC123456');
  assert.strictEqual(normalizeIdentifier('  nrc/123/45/1 '), 'NRC123451');
  assert.strictEqual(normalizeIdentifier(''), '');
  assert.strictEqual(normalizeIdentifier(null), '');
});

test('the same identifier always produces the same hash', () => {
  const a = secureHash('P1234567');
  const b = secureHash('p-123 4567');
  assert.strictEqual(a, b);
  assert.strictEqual(a.length, 64); // SHA-256 hex digest
});

test('different identifiers produce different hashes', () => {
  assert.notStrictEqual(secureHash('P1234567'), secureHash('P1234568'));
});

test('secureHash refuses very short input (too weak to match on)', () => {
  assert.strictEqual(secureHash('AB'), '');
});

test('identifierMatches compares a typed value against a stored hash', () => {
  const storedHash = secureHash('NRC123456781');
  assert.strictEqual(identifierMatches('nrc-123456/78/1', storedHash), true);
  assert.strictEqual(identifierMatches('NRC999999', storedHash), false);
  assert.strictEqual(identifierMatches('', storedHash), false);
  assert.strictEqual(identifierMatches('NRC123456781', ''), false);
});

test('hash is one-way: the original value is never recoverable from the hash', () => {
  const hash = hashIdentifier('SECRET123');
  assert.ok(!hash.includes('SECRET'));
  assert.ok(!hash.includes('123'));
});
