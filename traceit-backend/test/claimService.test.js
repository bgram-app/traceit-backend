/**
 * claimService.test.js
 * --------------------
 * The claim rules are shared by the HTTP API and the assistant's
 * `claim_match` tool, so they are tested once here: hash comparison, the
 * mismatch warning, the no-hidden-detail path, and participant-only access.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createClaimService } = require('../matching/claimService');
const { secureHash } = require('../matching/identifier');

const SERVER_TS = { __serverTimestamp: true };

function snapshot(rows) {
  return {
    forEach: (fn) => rows.forEach((row) => fn({ id: row.id, data: () => row })),
  };
}

/** Minimal in-memory Firestore for the collections claims touch. */
function fakeDb({ matches = [], lostItems = [], foundItems = [] } = {}) {
  const db = { matches: [...matches], lostItems: [...lostItems], foundItems: [...foundItems], verificationRequests: [] };
  return {
    collections: db,
    collection(name) {
      db[name] = db[name] || [];
      return {
        doc(id) {
          return {
            get: async () => {
              const row = db[name].find((item) => item.id === id);
              return row ? { id, exists: true, data: () => row } : { id, exists: false, data: () => ({}) };
            },
            update: async (patch) => {
              const row = db[name].find((item) => item.id === id);
              Object.assign(row, patch);
            },
          };
        },
        add: async (doc) => {
          db[name].push({ id: `new-${db[name].length + 1}`, ...doc });
          return { id: `new-${db[name].length}` };
        },
        where() {
          return { limit: () => ({ get: async () => snapshot(db[name]) }) };
        },
      };
    },
  };
}

function seed({ withHiddenDetail = true } = {}) {
  return {
    matches: [{
      id: 'm1',
      lostItemId: 'l1',
      foundItemId: 'f1',
      participantIds: ['owner', 'finder'],
      status: 'pending',
    }],
    lostItems: [{ id: 'l1', userId: 'owner', category: 'wallet', description: 'black wallet' }],
    foundItems: [{
      id: 'f1',
      userId: 'finder',
      category: 'wallet',
      description: 'black wallet',
      verificationAnswerHash: withHiddenDetail ? secureHash('student ID and 200 kwacha') : null,
    }],
  };
}

function build(options) {
  const db = fakeDb(seed(options));
  const notes = [];
  const service = createClaimService({
    firestore: db,
    notify: async (...args) => notes.push(args),
    serverTimestamp: () => SERVER_TS,
  });
  return { db, notes, service };
}

test('a correct hidden answer verifies the match and tells the finder', async () => {
  const { db, notes, service } = build();
  const result = await service.submitClaim({ matchId: 'm1', answer: 'student id and 200 kwacha', uid: 'owner' });

  assert.equal(result.result, 'verified');
  assert.equal(db.collections.matches[0].status, 'verified');
  assert.equal(db.collections.matches[0].verifiedBy, 'owner');
  assert.equal(notes.length, 1);
  assert.equal(notes[0][0], 'finder');
});

test('a wrong answer is a mismatch: nothing is verified and the finder is warned', async () => {
  const { db, notes, service } = build();
  const result = await service.submitClaim({ matchId: 'm1', answer: 'just a phone charger', uid: 'owner' });

  assert.equal(result.result, 'mismatch');
  assert.equal(db.collections.matches[0].status, 'pending');
  assert.match(notes[0][2], /tried to claim/i);
});

test('the answer is stored only as a hash', async () => {
  const { db, service } = build();
  await service.submitClaim({ matchId: 'm1', answer: 'student ID and 200 kwacha', uid: 'owner' });

  const attempt = db.collections.verificationRequests[0];
  assert.equal(attempt.answerHash, secureHash('student ID and 200 kwacha'));
  assert.ok(!JSON.stringify(attempt).includes('200 kwacha'));
});

test('with no hidden detail recorded, the claim is accepted without an answer', async () => {
  const { service } = build({ withHiddenDetail: false });
  const result = await service.submitClaim({ matchId: 'm1', uid: 'owner' });

  assert.equal(result.result, 'verified');
});

test('a hidden detail still requires the claimant to answer', async () => {
  const { service } = build();
  await assert.rejects(
    () => service.submitClaim({ matchId: 'm1', answer: '  ', uid: 'owner' }),
    /what was inside or distinctive/i
  );
});

test('somebody outside the match cannot claim it', async () => {
  const { service } = build();
  await assert.rejects(
    () => service.submitClaim({ matchId: 'm1', answer: 'student id and 200 kwacha', uid: 'stranger' }),
    /cannot verify/i
  );
});

test('a missing match is reported as not found', async () => {
  const { service } = build();
  await assert.rejects(() => service.submitClaim({ matchId: 'nope', answer: 'anything', uid: 'owner' }), /not found/i);
});
