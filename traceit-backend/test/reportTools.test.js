/**
 * reportTools.test.js
 * -------------------
 * The assistant may only see the asking user's own reports, and a reference
 * that belongs to somebody else must be indistinguishable from a missing one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createReportTools } = require('../ai/reportTools');

/** A tiny in-memory Firestore stand-in for the two queries these tools make. */
function fakeFirestore({ lost = [], found = [] } = {}) {
  const collections = { lostItems: lost, foundItems: found };
  const toDoc = (row) => ({
    id: row.id,
    exists: true,
    data: () => row,
  });
  return {
    collection(name) {
      return {
        where(field, op, value) {
          const rows = collections[name].filter((row) => row[field] === value);
          return {
            limit: (n) => ({ get: async () => ({ forEach: (fn) => rows.slice(0, n).forEach((row) => fn(toDoc(row))) }) }),
          };
        },
        doc(id) {
          return {
            get: async () => {
              const row = collections[name].find((item) => item.id === id);
              return row ? toDoc(row) : { id, exists: false, data: () => ({}) };
            },
          };
        },
      };
    },
  };
}

const lostReports = [
  { id: 'r1', userId: 'u1', category: 'wallet', description: 'black leather wallet', location: 'Library', dateLost: '2026-12-01', status: 'Active', createdAt: '2026-12-01T09:00:00.000Z' },
  { id: 'r2', userId: 'u1', category: 'keys', description: 'two keys on a red tag', location: 'Cafeteria', dateLost: '2026-12-03', status: 'Potential Match', createdAt: '2026-12-03T09:00:00.000Z' },
  { id: 'r3', userId: 'u2', category: 'phone', description: 'blue phone', location: 'Hostel', dateLost: '2026-12-02', status: 'Active', createdAt: '2026-12-02T09:00:00.000Z' },
];
const foundReports = [
  { id: 'f1', userId: 'u1', category: 'bag', description: 'green backpack', location: 'Gate', dateFound: '2026-12-02', status: 'Active', createdAt: '2026-12-02T12:00:00.000Z' },
];

test('list_my_reports returns only the user\'s own reports, newest first', async () => {
  const tools = createReportTools({ firestore: fakeFirestore({ lost: lostReports, found: foundReports }) });
  const parsed = JSON.parse(await tools.listMyReports({}, 'u1'));

  assert.equal(parsed.total, 3);
  assert.deepEqual(parsed.reports.map((r) => r.reference), ['r2', 'f1', 'r1']);
  assert.equal(parsed.reports[0].status, 'Potential Match');
});

test('list_my_reports can be filtered by type', async () => {
  const tools = createReportTools({ firestore: fakeFirestore({ lost: lostReports, found: foundReports }) });
  const parsed = JSON.parse(await tools.listMyReports({ type: 'found' }, 'u1'));

  assert.deepEqual(parsed.reports.map((r) => r.reference), ['f1']);
});

test('list_my_reports says so when the user has filed nothing', async () => {
  const tools = createReportTools({ firestore: fakeFirestore({ lost: lostReports, found: foundReports }) });
  assert.match(await tools.listMyReports({}, 'u3'), /no reports yet/i);
});

test('get_report returns the owner\'s report with its status', async () => {
  const tools = createReportTools({ firestore: fakeFirestore({ lost: lostReports, found: foundReports }) });
  const parsed = JSON.parse(await tools.getReport({ reportId: 'r2' }, 'u1'));

  assert.equal(parsed.reference, 'r2');
  assert.equal(parsed.status, 'Potential Match');
  assert.equal(parsed.date, '2026-12-03');
  assert.equal(parsed.type, 'lost');
});

test('get_report finds a found report too', async () => {
  const tools = createReportTools({ firestore: fakeFirestore({ lost: lostReports, found: foundReports }) });
  const parsed = JSON.parse(await tools.getReport({ reportId: 'f1' }, 'u1'));

  assert.equal(parsed.type, 'found');
  assert.equal(parsed.date, '2026-12-02');
});

test('another user\'s reference looks exactly like a missing one', async () => {
  const tools = createReportTools({ firestore: fakeFirestore({ lost: lostReports, found: foundReports }) });
  const foreign = await tools.getReport({ reportId: 'r3' }, 'u1');
  const missing = await tools.getReport({ reportId: 'does-not-exist' }, 'u1');

  assert.match(foreign, /No report found/);
  assert.equal(foreign.replace('r3', 'ID'), missing.replace('does-not-exist', 'ID'));
});

test('get_report asks for a reference when none is given', async () => {
  const tools = createReportTools({ firestore: fakeFirestore() });
  assert.match(await tools.getReport({}, 'u1'), /reportId is required/);
});
