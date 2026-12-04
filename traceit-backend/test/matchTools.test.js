/**
 * matchTools.test.js
 * ------------------
 * The assistant may only list and claim matches the asking user is part of,
 * only the owner of the lost report may claim, and the hidden detail must be
 * collected before a claim is submitted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMatchTools } = require('../ai/matchTools');
const { createMatchView } = require('../matching/matchView');
const { secureHash } = require('../matching/identifier');

function snapshot(rows) {
  return { forEach: (fn) => rows.forEach((row) => fn({ id: row.id, data: () => row })) };
}

function fakeDb({ matches = [], lostItems = [], foundItems = [] } = {}) {
  const db = { matches: [...matches], lostItems: [...lostItems], foundItems: [...foundItems] };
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
            update: async (patch) => Object.assign(db[name].find((item) => item.id === id), patch),
          };
        },
        add: async () => ({ id: 'new' }),
        where(field, op, value) {
          const rows = op === 'array-contains'
            ? db[name].filter((row) => (row[field] || []).includes(value))
            : db[name].filter((row) => row[field] === value);
          return { limit: (n) => ({ get: async () => snapshot(rows.slice(0, n)) }) };
        },
      };
    },
  };
}

const seed = {
  matches: [
    { id: 'm1', lostItemId: 'l1', foundItemId: 'f1', participantIds: ['owner', 'finder'], status: 'pending', confidence: 'strong', signals: ['category', 'location'] },
    { id: 'm2', lostItemId: 'l2', foundItemId: 'f2', participantIds: ['other', 'someone'], status: 'pending', confidence: 'possible', signals: ['category'] },
  ],
  lostItems: [
    { id: 'l1', userId: 'owner', type: 'lost', category: 'wallet', description: 'black wallet', location: 'Library', dateLost: '2026-12-01', status: 'Potential Match' },
    { id: 'l2', userId: 'other', type: 'lost', category: 'phone', description: 'blue phone', location: 'Hostel', status: 'Active' },
  ],
  foundItems: [
    { id: 'f1', userId: 'finder', type: 'found', category: 'wallet', description: 'black wallet found near library call 0977123456', location: 'Library', dateFound: '2026-12-02', status: 'Active', verificationAnswerHash: secureHash('student ID and 200 kwacha') },
    { id: 'f2', userId: 'someone', type: 'found', category: 'phone', description: 'blue phone', location: 'Hostel', status: 'Active' },
  ],
};

function build(overrides = {}) {
  const db = fakeDb(seed);
  const claims = [];
  const tools = createMatchTools({
    firestore: db,
    matchView: createMatchView({ firestore: db }),
    claimService: {
      submitClaim: async ({ matchId, answer, uid }) => {
        claims.push({ matchId, answer, uid });
        return { result: 'verified', message: 'ok' };
      },
    },
    ...overrides,
  });
  return { db, claims, tools };
}

test('list_my_matches shows only the user\'s matches, with the other side redacted', async () => {
  const { tools } = build();
  const parsed = JSON.parse(await tools.listMyMatches({}, 'owner'));

  assert.equal(parsed.total, 1);
  assert.equal(parsed.matches[0].matchId, 'm1');
  // The finder's phone number in the description must be hidden from the owner.
  assert.ok(!parsed.matches[0].item.description.includes('0977123456'));
  assert.equal(parsed.matches[0].item.isMine, false);
});

test('list_my_matches says so when there are no matches', async () => {
  const { tools } = build();
  assert.match(await tools.listMyMatches({}, 'nobody'), /no matches yet/i);
});

test('get_match returns the match for a participant', async () => {
  const { tools } = build();
  const parsed = JSON.parse(await tools.getMatch({ matchId: 'm1' }, 'owner'));

  assert.equal(parsed.matchId, 'm1');
  assert.equal(parsed.confidence, 'strong');
  assert.equal(parsed.lost.isMine, true);
  assert.equal(parsed.found.isMine, false);
});

test('get_match refuses a user who is not part of it', async () => {
  const { tools } = build();
  assert.match(await tools.getMatch({ matchId: 'm1' }, 'stranger'), /^Error: .*cannot view/i);
});

test('claim_match asks for the hidden detail before claiming', async () => {
  const { tools, claims } = build();
  const result = await tools.claimMatch({ matchId: 'm1' }, 'owner');

  assert.match(result, /^NEEDS_ANSWER/);
  assert.equal(claims.length, 0);
});

test('claim_match submits the answer once the user gives one', async () => {
  const { tools, claims } = build();
  const result = JSON.parse(await tools.claimMatch({ matchId: 'm1', answer: 'student ID and 200 kwacha' }, 'owner'));

  assert.equal(result.result, 'verified');
  assert.deepEqual(claims[0], { matchId: 'm1', answer: 'student ID and 200 kwacha', uid: 'owner' });
});

test('the finder cannot claim their own find', async () => {
  const { tools, claims } = build();
  const result = await tools.claimMatch({ matchId: 'm1', answer: 'anything' }, 'finder');

  assert.match(result, /^Error: .*only the person who lost/i);
  assert.equal(claims.length, 0);
});

test('a verified match is not claimed twice', async () => {
  const { tools, claims } = build();
  tools.verifiedOverride = null;
  const db = fakeDb(seed);
  db.collections.matches[0].status = 'verified';
  const verifiedTools = createMatchTools({
    firestore: db,
    matchView: createMatchView({ firestore: db }),
    claimService: { submitClaim: async (input) => { claims.push(input); return { result: 'verified' }; } },
  });

  const result = JSON.parse(await verifiedTools.claimMatch({ matchId: 'm1', answer: 'student ID and 200 kwacha' }, 'owner'));
  assert.equal(result.result, 'already-verified');
  assert.equal(claims.length, 0);
});
