/**
 * providerChain.js
 * ----------------
 * Keeps the assistant answering when the primary AI provider cannot.
 *
 * WHY THIS EXISTS
 * ---------------
 * Gemini answers 503 "This model is currently experiencing high demand"
 * during demand spikes, sometimes for minutes at a time. Before this file
 * that meant every chat and WhatsApp message got "Something went wrong."
 * The fallback provider (Groq) is already a dependency and speaks the exact
 * same interface (generateReply / analyzeImage), so retrying on it hides
 * Google's bad days from the user.
 *
 * WHY THE FALLBACK IS STICKY FOR A WHILE
 * --------------------------------------
 * One chat message can need several provider calls (tool use: the model asks
 * for a tool, we run it, the model writes the answer). If round 1 falls back
 * to Groq but round 2 tries Gemini again, Gemini is handed a history built by
 * another provider and rejects it ("Function call is missing a
 * thought_signature"), which made the whole message fail anyway. So after a
 * primary failure we stay on the secondary for a cooldown window, then give
 * the primary another chance.
 *
 * WHAT IS *NOT* FALLEN BACK ON
 * ----------------------------
 * A 400/401/403 means our request or key is wrong. The other provider would
 * fail the same way and the real cause would be hidden, so those errors are
 * re-thrown untouched. A missing key on the secondary provider is simply
 * "no fallback configured" and the primary error is re-thrown.
 */

const DEFAULT_COOLDOWN_MS = 2 * 60 * 1000;

/** Should this error be retried on the other provider? */
function isFallbackWorthy(error) {
  const message = String((error && error.message) || '');
  if (/HTTP (400|401|403)\b/.test(message)) return false;
  if (/is not configured/i.test(message)) return false;
  return true;
}

function hasKey(provider) {
  if (!provider) return false;
  if (typeof provider.hasApiKey !== 'function') return true;
  return Boolean(provider.hasApiKey());
}

/**
 * Wrap two AI services into one object with the same interface.
 *
 * @param {object} options
 * @param {object} options.primary - the preferred provider service
 * @param {object} options.secondary - used when primary throws a retryable error
 * @param {string} options.primaryName - label for logs, e.g. 'gemini'
 * @param {string} options.secondaryName - label for logs, e.g. 'groq'
 * @param {number} [options.cooldownMs] - how long to stay on the secondary
 * @param {function} [options.now] - clock (tests inject one)
 * @param {object} [options.log] - console-like logger (console by default)
 */
function createProviderChain({
  primary,
  secondary,
  primaryName,
  secondaryName,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = () => Date.now(),
  log = console,
}) {
  let lastProvider = primaryName;
  // While this is in the future, requests skip the primary entirely so a
  // multi-round reply cannot mix providers.
  let primaryDownUntil = 0;
  const fallbackAvailable = hasKey(secondary);

  const short = (value) => String(value && value.message ? value.message : value).slice(0, 200);

  async function callSecondary(method, args) {
    const result = await secondary[method](...args);
    lastProvider = secondaryName;
    return result;
  }

  async function run(method, args) {
    if (fallbackAvailable && now() < primaryDownUntil) {
      return callSecondary(method, args);
    }

    try {
      const result = await primary[method](...args);
      lastProvider = primaryName;
      primaryDownUntil = 0; // the primary is healthy again
      return result;
    } catch (primaryError) {
      if (!fallbackAvailable || !isFallbackWorthy(primaryError)) {
        throw primaryError;
      }
      primaryDownUntil = now() + cooldownMs;
      log.warn(`[ai] ${primaryName} failed, staying on ${secondaryName} for ${Math.round(cooldownMs / 1000)}s: ${short(primaryError)}`);
      try {
        return await callSecondary(method, args);
      } catch (secondaryError) {
        // Report the primary failure: it explains why the user had to wait.
        log.error(`[ai] ${secondaryName} fallback failed too: ${short(secondaryError)}`);
        throw primaryError;
      }
    }
  }

  return {
    name: primaryName,
    fallbackName: fallbackAvailable ? secondaryName : null,
    generateReply: (messages, options) => run('generateReply', [messages, options]),
    analyzeImage: (base64, mimeType, instruction) => run('analyzeImage', [base64, mimeType, instruction]),
    /** Which provider produced the most recent successful answer. */
    get lastProvider() {
      return lastProvider;
    },
  };
}

module.exports = { createProviderChain, isFallbackWorthy, DEFAULT_COOLDOWN_MS };
