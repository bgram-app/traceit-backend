/**
 * matchEngine.test.js
 * -------------------
 * Tests for the deterministic matching engine. Run with: npm test
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { evaluateMatch, findMatches } = require('../matching/matchEngine');
const { secureHash } = require('../matching/identifier');

function lost(overrides = {}) {
  return {
    type: 'lost',
    id: 'lost1',
    category: 'wallet',
    description: 'black leather wallet',
    characteristics: 'zip pocket inside',
    location: 'main library',
    dateLost: '2026-08-01T10:00:00Z',
    identifierHash: null,
    ...overrides,
  };
}

function found(overrides = {}) {
  return {
    type: 'found',
    id: 'found1',
    category: 'wallet',
    description: 'black leather wallet',
    characteristics: '',
    location: 'main library second floor',
    dateFound: '2026-08-02T10:00:00Z',
    identifierHash: null,
    ...overrides,
  };
}

test('same category + location + close dates + shared words = strong match', () => {
  const result = evaluateMatch(lost(), found());
  assert.strictEqual(result.confidence, 'strong');
  assert.ok(result.score >= 60);
  assert.ok(result.signals.includes('category'));
  assert.ok(result.signals.includes('location'));
});

test('identical identifier hash is a strong match even with no other signals', () => {
  const hash = secureHash('P1234567');
  const result = evaluateMatch(
    lost({ category: 'passport', description: 'passport', identifierHash: hash }),
    found({ category: 'passport', description: 'passport found', identifierHash: hash })
  );
  assert.strictEqual(result.confidence, 'strong');
  assert.strictEqual(result.matchType, 'identifier');
});

test('different identifiers are not treated as the same item', () => {
  const result = evaluateMatch(
    lost({ category: 'passport', description: 'passport', identifierHash: secureHash('P1111111') }),
    found({ category: 'passport', description: 'passport', identifierHash: secureHash('P2222222') })
  );
  // Category + description alone must be at most 'possible', never 'strong'.
  assert.notStrictEqual(result.confidence, 'strong');
});

test('unrelated items (keys vs phone) never match strongly', () => {
  const result = evaluateMatch(
    lost({ category: 'keys', description: 'three keys blue cover' }),
    found({ category: 'phone', description: 'samsung galaxy black' })
  );
  // Description words "blue" vs "black" do not overlap; different categories.
  assert.strictEqual(result.confidence, 'none');
  assert.strictEqual(result.score, 0);
});

test('possible match: category only, far apart in time and place', () => {
  const result = evaluateMatch(
    lost({ location: 'hostel block a', dateLost: '2026-06-01T10:00:00Z', description: 'blue bag' }),
    found({ location: 'sports field', dateFound: '2026-08-02T10:00:00Z', description: 'bag' })
  );
  assert.strictEqual(result.confidence, 'possible');
});

test('findMatches returns ranked list and skips no-matches', () => {
  const newReport = lost();
  const candidates = [
    found({ id: 'f1' }),                                    // strong
    found({ id: 'f2', category: 'phone', description: 'phone' }), // none
    found({ id: 'f3', location: 'nowhere else', description: 'black leather wallet', dateFound: '2026-01-01T00:00:00Z' }), // partial
  ];
  const results = findMatches(newReport, candidates);
  assert.strictEqual(results.length, 2);
  assert.strictEqual(results[0].score >= results[1].score, true);
  assert.ok(results.every((r) => r.confidence !== 'none'));
});
