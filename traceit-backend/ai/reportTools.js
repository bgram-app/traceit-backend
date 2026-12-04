/**
 * reportTools.js
 * --------------
 * The two AI tools that let a user ask about reports they already filed:
 *   list_my_reports  -> "what have I reported?"
 *   get_report       -> "what is the status of <reference>?"
 *
 * WHY A FACTORY
 * -------------
 * The Firestore instance is injected instead of required, so the ownership
 * rules below can be tested without a database (see
 * test/reportTools.test.js). Every read is scoped to the asking user: a
 * reference that belongs to somebody else is reported as "not found", so the
 * model can never learn that another person's report exists.
 */

// Cap on how many reports we hand to the model at once (keeps the reply short
// and the prompt small - the total tells the model whether there are more).
const MAX_LISTED_REPORTS = 10;

/** A Firestore Timestamp, Date or ISO string -> 'YYYY-MM-DD' (or null). */
function isoDay(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString().slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string') return value.slice(0, 10);
  return null;
}

/**
 * One report, summarised for the model. Only ever built for the report's own
 * owner, so the details do not need redacting (it is their own data).
 */
function summariseReport(id, type, data) {
  const doc = data || {};
  const created = isoDay(doc.createdAt);
  return {
    reference: id,
    type,
    category: doc.category || '',
    description: String(doc.description || '').slice(0, 160),
    location: String(doc.location || '').slice(0, 120),
    date: (type === 'lost' ? doc.dateLost : doc.dateFound) || null,
    status: doc.status || 'Active',
    hasPhoto: Boolean(doc.photoPublicId),
    createdAt: created,
  };
}

/** Report collection + type pairs, optionally narrowed to one type. */
function reportCollections(type) {
  if (type === 'lost') return [['lostItems', 'lost']];
  if (type === 'found') return [['foundItems', 'found']];
  return [['lostItems', 'lost'], ['foundItems', 'found']];
}

function createReportTools({ firestore }) {
  /**
   * List the current user's own reports, newest first.
   *
   * We query by userId only (a single-field index that always exists) and
   * sort in memory, so this cannot fail on a missing composite index.
   */
  async function listMyReports(args, uid) {
    const wanted = args && args.type;
    const rows = [];
    for (const [collection, type] of reportCollections(wanted)) {
      const snap = await firestore.collection(collection).where('userId', '==', uid).limit(50).get();
      snap.forEach((doc) => rows.push(summariseReport(doc.id, type, doc.data())));
    }

    if (rows.length === 0) return 'This user has no reports yet.';

    rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return JSON.stringify({
      total: rows.length,
      showing: Math.min(rows.length, MAX_LISTED_REPORTS),
      reports: rows.slice(0, MAX_LISTED_REPORTS),
    });
  }

  /** Show one report the user owns, by reference id. */
  async function getReport(args, uid) {
    const reportId = String((args && args.reportId) || '').trim();
    if (!reportId) return 'Error: reportId is required.';

    for (const [collection, type] of reportCollections(args && args.type)) {
      const snap = await firestore.collection(collection).doc(reportId).get();
      if (!snap.exists) continue;
      const data = snap.data() || {};
      // Not theirs: answer exactly like a missing report, never a denial
      // that would confirm the id exists.
      if (data.userId !== uid) break;
      return JSON.stringify(summariseReport(snap.id, type, data));
    }

    return `No report found with reference ${reportId} on this account.`;
  }

  return { listMyReports, getReport };
}

module.exports = { createReportTools, summariseReport, MAX_LISTED_REPORTS };
