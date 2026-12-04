/**
 * dateNormalize.test.js
 * ---------------------
 * Relative dates ("yesterday") must resolve to the real date, and a wrong
 * year guessed by the model must never reach a report.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { todayISO, resolveReportDate } = require('../util/dateNormalize');

// A fixed "now": Thursday, 3 December 2026, mid-morning in Lusaka.
const NOW = new Date('2026-12-03T09:00:00+02:00');

test('todayISO uses the Lusaka calendar day', () => {
  // 23:30 UTC on 2 Dec is already 01:30 on 3 Dec in Lusaka.
  assert.equal(todayISO(new Date('2026-12-02T23:30:00Z')), '2026-12-03');
});

test('"yesterday" overrides a wrong year from the model', () => {
  assert.equal(
    resolveReportDate('2025-05-14', { userMessage: 'I lost my wallet yesterday', now: NOW }),
    '2026-12-02'
  );
});

test('relative phrases resolve against today', () => {
  const cases = [
    ['I lost it today', '2026-12-03'],
    ['it was last night', '2026-12-02'],
    ['the day before yesterday', '2026-12-01'],
    ['I lost it 3 days ago', '2026-11-30'],
    ['I lost it last week', '2026-11-26'],
    ['lost it on Monday', '2026-11-30'],
    ['lost it last Thursday', '2026-11-26'],
  ];
  for (const [message, expected] of cases) {
    assert.equal(resolveReportDate('', { userMessage: message, now: NOW }), expected, message);
  }
});

test('future dates are clamped to today', () => {
  assert.equal(
    resolveReportDate('2027-01-01', { userMessage: 'I lost my keys', now: NOW }),
    '2026-12-03'
  );
});

test('an invented year with no year in the message is pulled into the last year', () => {
  assert.equal(
    resolveReportDate('2025-05-14', { userMessage: 'I lost my wallet on May 14', now: NOW }),
    '2026-05-14'
  );
});

test('a year the user actually said is kept', () => {
  assert.equal(
    resolveReportDate('2025-05-14', { userMessage: 'I lost my wallet on 14 May 2025', now: NOW }),
    '2025-05-14'
  );
});

test('a date stated a turn earlier still applies when the tool runs later', () => {
  // The user said "today", then answered a follow-up question; the model
  // guessed 10 Aug from thin air. The earlier "today" must win.
  const result = resolveReportDate('2026-08-10', {
    userMessage: 'A student ID card and 200 kwacha.',
    userMessages: ['I found a black leather wallet at the library today.', 'A student ID card and 200 kwacha.'],
    now: NOW,
  });
  assert.equal(result, '2026-12-03');
});

test('the most recent date statement wins', () => {
  const result = resolveReportDate('', {
    userMessage: 'please file it',
    userMessages: ['I lost it today', 'Actually it was yesterday'],
    now: NOW,
  });
  assert.equal(result, '2026-12-02');
});

test('a year the user gave earlier is still respected', () => {
  const result = resolveReportDate('2025-05-14', {
    userMessage: 'yes, file it',
    userMessages: ['I lost it on 14 May 2025'],
    now: NOW,
  });
  assert.equal(result, '2025-05-14');
});

/** Append-style tests above; the original single-message tests stay below. */
test('missing or unreadable dates fall back to today', () => {
  assert.equal(resolveReportDate(undefined, { now: NOW }), '2026-12-03');
  assert.equal(resolveReportDate('sometime', { userMessage: 'no date here', now: NOW }), '2026-12-03');
});
