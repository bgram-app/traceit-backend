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
 * same interface (generateReply / analyzeImage), so one retry on it hides
 * Google's bad days from the user.
 *
 * WHAT IS *NOT* FALLEN BACK ON
 * ----------------------------
 * A 400/401/403 means our request or key is wrong. The other provider would
 * fail the same way and the real cause would be hidden, so those errors are
 * re-thrown untouched. A missing key on the secondary provider is simply
 * "no fallback configured" and the primary error is re-thrown.
 *
 * The chain keeps the name of the provider that answered last, which the
 * server logs (never the user) so a spike is visible in Render's logs.
 */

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
 * @param {object} [options.log] - console-like logger (console by default)
 */
function createProviderChain({ primary, secondary, primaryName, secondaryName, log = console }) {
  let lastProvider = primaryName;

  async function run(method, args) {
    try {
      const result = await primary[method](...args);
      lastProvider = primaryName;
      return result;
    } catch (primaryError) {
      if (!secondary || !hasKey(secondary) || !isFallbackWorthy(primaryError)) {
        throw primaryError;
      }
      const reason = primaryError && primaryError.message ? primaryError.message : primaryError;
      log.warn(`[ai] ${primaryName} failed, retrying on ${secondaryName}: ${String(reason).slice(0, 200)}`);
      try {
        const result = await secondary[method](...args);
        lastProvider = secondaryName;
        log.log(`[ai] ${secondaryName} answered after ${primaryName} failed`);
        return result;
      } catch (secondaryError) {
        // Report the primary failure: it explains why the user had to wait.
        const secondaryReason = secondaryError && secondaryError.message ? secondaryError.message : secondaryError;
        log.error(`[ai] ${secondaryName} fallback failed too: ${String(secondaryReason).slice(0, 200)}`);
        throw primaryError;
      }
    }
  }

  return {
    name: primaryName,
    fallbackName: hasKey(secondary) ? secondaryName : null,
    generateReply: (messages, options) => run('generateReply', [messages, options]),
    analyzeImage: (base64, mimeType, instruction) => run('analyzeImage', [base64, mimeType, instruction]),
    /** Which provider produced the most recent successful answer. */
    get lastProvider() {
      return lastProvider;
    },
  };
}

module.exports = { createProviderChain, isFallbackWorthy };
