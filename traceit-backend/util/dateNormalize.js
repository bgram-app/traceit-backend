/**
 * dateNormalize.js
 * ----------------
 * Turns whatever date the AI sends us into a real calendar date.
 *
 * WHY THIS EXISTS
 * ---------------
 * Models are bad at "today". When a user says "I lost it yesterday" the model
 * may answer with a date from an earlier year (e.g. 2025-05-14 while it is
 * actually December 2026), and that wrong year is then stored on the report.
 *
 * The rules here are deliberately simple and predictable:
 *   1. If the user's own words contain a relative date ("yesterday", "today",
 *      "3 days ago", "last friday"), THAT wins - it is computed here on the
 *      server, where we know the real date. The model's guess is ignored.
 *   2. A missing or unreadable date falls back to today instead of failing.
 *   3. A future date is clamped to today (you cannot lose something tomorrow).
 *   4. If the user never mentioned a year, a date more than a year in the past
 *      is treated as a guessed year and pulled into the last 12 months.
 *
 * "Today" is the date in Africa/Lusaka (CAT, UTC+2), which is where TRACEIT's
 * users are, so a report filed at 01:00 local time is not dated "yesterday".
 */

const TIME_ZONE = 'Africa/Lusaka';
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function pad(value) {
  return String(value).padStart(2, '0');
}

/** Today's calendar date in Lusaka, as YYYY-MM-DD. */
function todayISO(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** A friendly label for the system prompt, e.g. "Thursday, 3 December 2026". */
function todayLabel(now = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);
}

/** Shift a YYYY-MM-DD date by a number of days. */
function addDays(iso, days) {
  const [year, month, day] = iso.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day) + days * DAY_MS);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/** Weekday index (0 = Sunday) of a YYYY-MM-DD date. */
function weekdayOf(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * Find a relative date in the user's message and resolve it against today.
 * Returns YYYY-MM-DD or null when the message has no relative date.
 */
function relativeDateFromMessage(userMessage, nowISO) {
  const text = String(userMessage || '').toLowerCase();
  if (!text) return null;

  // Most specific phrases first ("day before yesterday" contains "yesterday").
  if (/\bday before yesterday\b/.test(text)) return addDays(nowISO, -2);
  if (/\byesterday\b|\blast night\b/.test(text)) return addDays(nowISO, -1);
  if (/\b(today|this morning|this afternoon|this evening|tonight|just now|right now)\b/.test(text)) {
    return nowISO;
  }

  const daysAgo = text.match(/\b(\d{1,2})\s+days?\s+ago\b/);
  if (daysAgo) return addDays(nowISO, -Math.min(Number(daysAgo[1]), 365));

  if (/\blast week\b/.test(text)) return addDays(nowISO, -7);

  // "last friday", "on monday", "this tuesday" -> the most recent such day.
  const weekday = text.match(/\b(?:(last|this|on)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (weekday) {
    const target = WEEKDAYS.indexOf(weekday[2]);
    let diff = (weekdayOf(nowISO) - target + 7) % 7;
    if (weekday[1] === 'last' && diff === 0) diff = 7;
    return addDays(nowISO, -diff);
  }

  return null;
}

/** Treat YYYY-MM-DD or a full timestamp as a calendar date in Lusaka. */
function toISODate(value) {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return todayISO(parsed);
}

/**
 * A guessed year (the user never said one) is pulled forward year by year
 * until the date sits inside the last 12 months.
 */
function pullIntoLastYear(iso, nowISO) {
  const oneYearAgo = addDays(nowISO, -365);
  let out = iso;
  for (let guard = 0; out < oneYearAgo && guard < 5; guard += 1) {
    const [year, month, day] = out.split('-').map(Number);
    out = `${year + 1}-${pad(month)}-${pad(day)}`;
  }
  // Never move a date into the future - keep the original if that would happen.
  return out > nowISO ? iso : out;
}

/**
 * Resolve the date for an AI-created report.
 *
 * The date can be stated several turns before the tool runs: "I lost my
 * wallet yesterday" is often followed by "a student ID and 200 kwacha" and
 * only THEN does the model file the report. So we look at the recent user
 * messages, newest first, and take the first relative date we find. The most
 * recent statement wins ("yesterday" after an earlier "today" means
 * yesterday). The model's guess is only used when the user never said a date.
 *
 * @param {string} value - the date the model proposed (usually YYYY-MM-DD)
 * @param {{ userMessage?: string, userMessages?: string[], now?: Date }} options
 *   userMessages is the recent conversation, oldest first; userMessage is the
 *   newest one and is still accepted on its own for older callers.
 * @returns {string} a YYYY-MM-DD date that is never in the future
 */
function resolveReportDate(value, { userMessage = '', userMessages = [], now = new Date() } = {}) {
  const nowISO = todayISO(now);

  // Oldest -> newest, so scanning backwards finds the most recent statement.
  const said = [];
  for (const entry of [...userMessages, userMessage]) {
    const text = String(entry || '').trim();
    if (text) said.push(text);
  }

  // 1. The user's own words beat the model's guess.
  for (let i = said.length - 1; i >= 0; i -= 1) {
    const relative = relativeDateFromMessage(said[i], nowISO);
    if (relative) return relative;
  }

  // 2. No date at all -> today.
  const text = String(value == null ? '' : value).trim();
  if (!text) return nowISO;

  // 3. "05-14" (month-day without a year) means this year.
  const monthDay = text.match(/^(\d{1,2})[-/](\d{1,2})$/);
  let iso = monthDay
    ? `${nowISO.slice(0, 4)}-${pad(Number(monthDay[1]))}-${pad(Number(monthDay[2]))}`
    : toISODate(text);
  if (!iso) return nowISO;

  // 4. No future reports.
  if (iso > nowISO) iso = nowISO;

  // 5. Correct an invented year when the user never mentioned one.
  const userSaidYear = said.some((text) => /\b(?:19|20)\d{2}\b/.test(text));
  const modelSaidYear = /\b(?:19|20)\d{2}\b/.test(text);
  if (!userSaidYear && modelSaidYear) iso = pullIntoLastYear(iso, nowISO);

  return iso;
}

module.exports = { TIME_ZONE, todayISO, todayLabel, addDays, relativeDateFromMessage, resolveReportDate };
