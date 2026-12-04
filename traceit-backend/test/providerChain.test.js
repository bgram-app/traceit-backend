/**
 * providerChain.test.js
 * ---------------------
 * A Gemini "high demand" 503 must not reach the user: the chain retries on
 * the fallback provider, and stays there for the rest of a tool-using reply
 * (mixing providers breaks Gemini's thought_signature history). A bad request
 * must NOT be retried elsewhere, and a missing fallback key must not change
 * the error the caller sees.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createProviderChain, isFallbackWorthy } = require('../ai/providerChain');

const silentLog = { warn() {}, log() {}, error() {} };

function provider(impl, { key = true } = {}) {
  return {
    hasApiKey: () => key,
    generateReply: impl,
    analyzeImage: impl,
  };
}

/** A chain whose clock the test controls. */
function chainWith({ primary, secondary, clock }) {
  return createProviderChain({
    primary,
    secondary,
    primaryName: 'gemini',
    secondaryName: 'groq',
    cooldownMs: 120000,
    now: () => clock.now,
    log: silentLog,
  });
}

const highDemand = () => new Error('Gemini (gemini-3-flash-preview) failed with HTTP 503: {"status":"UNAVAILABLE"}');

test('a 503 falls back to the secondary provider', async () => {
  const calls = [];
  const chain = createProviderChain({
    primary: provider(async () => { calls.push('primary'); throw highDemand(); }),
    secondary: provider(async () => { calls.push('secondary'); return { content: 'short answer', tool_calls: [] }; }),
    primaryName: 'gemini',
    secondaryName: 'groq',
    log: silentLog,
  });

  const reply = await chain.generateReply([{ role: 'user', content: 'hi' }], { tools: [] });

  assert.deepEqual(calls, ['primary', 'secondary']);
  assert.equal(reply.content, 'short answer');
  assert.equal(chain.lastProvider, 'groq');
});

test('the answer is passed straight through when the primary works', async () => {
  const chain = createProviderChain({
    primary: provider(async () => ({ content: 'from gemini' })),
    secondary: provider(async () => ({ content: 'from groq' })),
    primaryName: 'gemini',
    secondaryName: 'groq',
    log: silentLog,
  });

  const reply = await chain.generateReply([], {});
  assert.equal(reply.content, 'from gemini');
  assert.equal(chain.lastProvider, 'gemini');
});

test('later tool rounds stay on the fallback instead of mixing providers', async () => {
  const clock = { now: 1000 };
  const calls = [];
  const chain = chainWith({
    clock,
    primary: provider(async () => { calls.push('gemini'); throw highDemand(); }),
    secondary: provider(async () => {
      calls.push('groq');
      return { content: 'tool or answer', tool_calls: [] };
    }),
  });

  await chain.generateReply([], {});   // round 1: gemini fails -> groq
  await chain.generateReply([], {});   // round 2: must not try gemini again

  assert.deepEqual(calls, ['gemini', 'groq', 'groq']);
});

test('the primary is retried once the cooldown has passed', async () => {
  const clock = { now: 1000 };
  const calls = [];
  const chain = chainWith({
    clock,
    primary: provider(async () => { calls.push('gemini'); throw highDemand(); }),
    secondary: provider(async () => { calls.push('groq'); return { content: 'x' }; }),
  });

  await chain.generateReply([], {});      // gemini down, groq answers
  clock.now += 121000;                    // cooldown over
  await chain.generateReply([], {});      // gemini tried again, then groq

  assert.deepEqual(calls, ['gemini', 'groq', 'gemini', 'groq']);
});

test('a healthy primary clears the cooldown', async () => {
  const clock = { now: 1000 };
  const calls = [];
  let geminiDown = true;
  const chain = chainWith({
    clock,
    primary: provider(async () => {
      calls.push('gemini');
      if (geminiDown) throw highDemand();
      return { content: 'gemini answer' };
    }),
    secondary: provider(async () => { calls.push('groq'); return { content: 'groq answer' }; }),
  });

  await chain.generateReply([], {});      // falls back
  clock.now += 121000;
  geminiDown = false;
  await chain.generateReply([], {});      // gemini works
  await chain.generateReply([], {});      // and is used directly

  assert.deepEqual(calls, ['gemini', 'groq', 'gemini', 'gemini']);
});

test('a 400 is not retried on the other provider', async () => {
  let secondaryCalled = false;
  const error = new Error('Gemini (gemini-3-flash-preview) failed with HTTP 400: missing thought_signature');
  const chain = createProviderChain({
    primary: provider(async () => { throw error; }),
    secondary: provider(async () => { secondaryCalled = true; return { content: 'x' }; }),
    primaryName: 'gemini',
    secondaryName: 'groq',
    log: silentLog,
  });

  await assert.rejects(() => chain.generateReply([], {}), /HTTP 400/);
  assert.equal(secondaryCalled, false);
});

test('no fallback key means the primary error is surfaced unchanged', async () => {
  const chain = createProviderChain({
    primary: provider(async () => { throw highDemand(); }),
    secondary: provider(async () => ({ content: 'should not run' }), { key: false }),
    primaryName: 'gemini',
    secondaryName: 'groq',
    log: silentLog,
  });

  assert.equal(chain.fallbackName, null);
  await assert.rejects(() => chain.generateReply([], {}), /HTTP 503/);
});

test('when both providers fail the primary error is reported', async () => {
  const chain = createProviderChain({
    primary: provider(async () => { throw highDemand(); }),
    secondary: provider(async () => { throw new Error('Groq exploded'); }),
    primaryName: 'gemini',
    secondaryName: 'groq',
    log: silentLog,
  });

  await assert.rejects(() => chain.generateReply([], {}), /HTTP 503/);
});

test('analyzeImage falls back too', async () => {
  const chain = createProviderChain({
    primary: provider(async () => { throw highDemand(); }),
    secondary: provider(async () => 'a black wallet'),
    primaryName: 'gemini',
    secondaryName: 'groq',
    log: silentLog,
  });

  assert.equal(await chain.analyzeImage('base64', 'image/jpeg', 'describe'), 'a black wallet');
  assert.equal(chain.lastProvider, 'groq');
});

test('isFallbackWorthy ignores auth and configuration problems', () => {
  assert.equal(isFallbackWorthy(highDemand()), true);
  assert.equal(isFallbackWorthy(new Error('Gemini (m) failed with HTTP 401: bad key')), false);
  assert.equal(isFallbackWorthy(new Error('GROQ_API_KEY is not configured on the server.')), false);
});
