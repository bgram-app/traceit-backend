/**
 * matchEngine.js
 * --------------
 * The structured matching engine. This is the REAL authority on whether two
 * reports look related - the AI assistant never decides matches itself.
 *
 * WHY A SEPARATE ENGINE (AND NOT THE AI)?
 * --------------------------------------
 * AI is great at understanding language, but it can also "hallucinate" (invent
 * things). For something as important as reconnecting people with their
 * property we use a deterministic, explainable scoring system. The AI helps
 * write good reports; this engine compares them.
 *
 * HOW MATCHING WORKS
 * ------------------
 * A match is scored across several independent signals:
 *
 *   1. Category     - same item category (wallet, phone, ...) = strong signal
 *   2. Identifier   - hashed document/device identifier matches = strongest
 *   3. Location     - same building/area mentioned = helpful
 *   4. Date         - lost/found dates close together = helpful
 *   5. Description  - shared keywords (color, brand, contents) = helpful
 *
 * Each signal earns points. The total is converted into a confidence level:
 *   STRONG   - very likely the same item (e.g. identifier hash matches)
 *   POSSIBLE - worth showing both sides, verification still required
 *   NONE     - no meaningful overlap
 *
 * IMPORTANT: even a STRONG match is only a "potential" match. Human
 * verification always happens before contact details are exchanged.
 */

const { identifierMatches } = require('./identifier');

// Weights chosen so that an identifier match alone wins, and several weak
// signals can combine into a possible match.
const WEIGHTS = {
  category: 30,      // same category is a big hint
  identifier: 60,    // exact hashed identifier is the strongest signal
  location: 10,      // same place found/lost
  date: 5,           // close in time
  description: 15,   // shared descriptive keywords
};

const STRONG_THRESHOLD = 60;
const POSSIBLE_THRESHOLD = 25;

/**
 * Normalize a location string so comparisons are forgiving:
 * lowercase, strip punctuation, collapse whitespace.
 */
function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Break text into meaningful keywords (ignore very short/stop words).
 */
function extractKeywords(text, stopWords = new Set(['the', 'and', 'for', 'with', 'was', 'were', 'has', 'had', 'have', 'from', 'near', 'at', 'in', 'on', 'my', 'it', 'its', 'a', 'an', 'of', 'to', 'is'])) {
  return normalizeText(text)
    .split(' ')
    .filter((word) => word.length > 2 && !stopWords.has(word));
}

/**
 * Score the location signal: do the lost and found locations share any
 * meaningful word (library, cafeteria, bus, hostel, main, ...)?
 */
function scoreLocation(lostLocation, foundLocation) {
  if (!lostLocation || !foundLocation) return 0;
  const lostWords = extractKeywords(lostLocation);
  const foundWords = new Set(extractKeywords(foundLocation));
  if (lostWords.length === 0 || foundWords.size === 0) return 0;
  const shared = lostWords.filter((word) => foundWords.has(word));
  return shared.length > 0 ? WEIGHTS.location : 0;
}

/**
 * Score the date signal: how close are the lost and found dates?
 * Full points if within 3 days, partial up to 14 days, otherwise 0.
 */
function scoreDate(lostDate, foundDate) {
  if (!lostDate || !foundDate) return 0;
  const lost = new Date(lostDate).getTime();
  const found = new Date(foundDate).getTime();
  if (Number.isNaN(lost) || Number.isNaN(found)) return 0;
  const diffDays = Math.abs(lost - found) / (1000 * 60 * 60 * 24);
  if (diffDays <= 3) return WEIGHTS.date;
  if (diffDays <= 14) return Math.round(WEIGHTS.date / 2);
  return 0;
}

/**
 * Score the description signal: shared keywords between the two reports.
 * The more unique words they share, the more likely it is the same item.
 */
function scoreDescription(lostDescription, foundDescription, lostCharacteristics, foundCharacteristics) {
  const lostWords = new Set([
    ...extractKeywords(lostDescription),
    ...extractKeywords(lostCharacteristics),
  ]);
  const foundWords = new Set([
    ...extractKeywords(foundDescription),
    ...extractKeywords(foundCharacteristics),
  ]);
  if (lostWords.size === 0 || foundWords.size === 0) return 0;

  let shared = 0;
  lostWords.forEach((word) => {
    if (foundWords.has(word)) shared += 1;
  });

  // Require at least one shared word, and scale with how distinctive it is.
  if (shared === 0) return 0;
  // "black", "leather", "wallet" are distinctive; shared = 1 gets partial credit.
  const score = shared >= 3 ? WEIGHTS.description : Math.round(WEIGHTS.description / 2);
  return score;
}

/**
 * Classify a total score into a confidence level.
 *
 * @returns {string} 'strong' | 'possible' | 'none'
 */
function classify(score, identifierHit) {
  if (identifierHit || score >= STRONG_THRESHOLD) return 'strong';
  if (score >= POSSIBLE_THRESHOLD) return 'possible';
  return 'none';
}

/**
 * Compare one lost item report with one found item report.
 *
 * @param {object} lostItem - document data of a lostItem report
 * @param {object} foundItem - document data of a foundItem report
 * @returns {object} { score, confidence, signals, matchType }
 */
function evaluateMatch(lostItem, foundItem) {
  // --- Identifier signal (strongest) --------------------------------
  // We only compare hashes. The plaintext identifiers never exist here.
  let identifierHit = false;
  let identifierScore = 0;
  const lostHash = lostItem.identifierHash;
  const foundHash = foundItem.identifierHash;
  if (lostHash && foundHash && lostHash === foundHash) {
    // Equal hashes mean the exact same identifier was entered.
    identifierHit = true;
    identifierScore = WEIGHTS.identifier;
  }

  // --- Category signal ----------------------------------------------
  // Same exact category string (e.g. both "wallet").
  const categoryHit = lostItem.category === foundItem.category;

  // --- Other signals -------------------------------------------------
  const locationScore = scoreLocation(lostItem.location, foundItem.location);
  const dateScore = scoreDate(lostItem.dateLost || lostItem.dateFound, foundItem.dateFound || foundItem.dateLost);
  const descriptionScore = scoreDescription(
    lostItem.description,
    foundItem.description,
    lostItem.characteristics,
    foundItem.characteristics
  );

  let score = 0;
  const signals = [];

  if (categoryHit) {
    score += WEIGHTS.category;
    signals.push('category');
  }
  if (identifierHit) {
    score += WEIGHTS.identifier;
    signals.push('identifier');
  }
  if (locationScore > 0) {
    score += locationScore;
    signals.push('location');
  }
  if (dateScore > 0) {
    score += dateScore;
    signals.push('date');
  }
  if (descriptionScore > 0) {
    score += descriptionScore;
    signals.push('description');
  }

  // Strong matches need at least a category OR identifier agreement.
  // This stops random items (phone vs keys) from ever matching strongly.
  const confidence = classify(score, identifierHit);
  const usable =
    confidence !== 'none' && (categoryHit || identifierHit);

  return {
    score: usable ? score : 0,
    confidence: usable ? confidence : 'none',
    signals,
    // 'document' items match via identifier; everything else via description.
    matchType: identifierHit ? 'identifier' : 'description',
  };
}

/**
 * Run the engine over a list of candidate reports and return ranked matches.
 *
 * @param {object} newReport - the report that was just created
 * @param {Array<object>} candidates - list of opposite-type reports
 * @returns {Array<object>} matches sorted best first, each with lostItemId,
 *                          foundItemId, score, confidence, signals
 */
function findMatches(newReport, candidates) {
  const results = [];
  for (const candidate of candidates) {
    const evaluation =
      newReport.type === 'lost'
        ? evaluateMatch(newReport, candidate)
        : evaluateMatch(candidate, newReport);

    if (evaluation.confidence !== 'none') {
      results.push({
        lostItemId: newReport.type === 'lost' ? newReport.id : candidate.id,
        foundItemId: newReport.type === 'found' ? newReport.id : candidate.id,
        score: evaluation.score,
        confidence: evaluation.confidence,
        signals: evaluation.signals,
        matchType: evaluation.matchType,
      });
    }
  }
  // Sort strongest first; ties broken by most signals.
  return results.sort((a, b) => b.score - a.score || b.signals.length - a.signals.length);
}

module.exports = {
  evaluateMatch,
  findMatches,
  classify,
  normalizeText,
  extractKeywords,
};
