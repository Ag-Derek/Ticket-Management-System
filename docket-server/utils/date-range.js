// The from/to date filter shared by the Reports tab (summary and both
// exports) and the Audit Logs tab. Kept in one place so every query reads a
// range the same way, and so it can be tested without a database.
//
// from and to are YYYY-MM-DD values from the date pickers, and both days are
// inclusive: from=2026-11-01&to=2026-11-20 covers everything created on the
// 20th, and from and to set to the same day cover that whole day. The upper
// bound is therefore "before the start of the day after to"; comparing
// created_at <= to would read to as midnight at the start of that day and
// leave the day itself out.
//
// Day boundaries follow the database session's timezone, which is UTC on
// Supabase.
//
// Routes run the query through parseDateRange first and pass its result to
// dateRange, never the raw query string.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// True for a real calendar day in YYYY-MM-DD form. The round trip catches
// dates like 2026-02-31, which Date would roll over into March but Postgres
// refuses.
function isIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

// Reads from and to from a query string. Returns { from, to } (either may be
// undefined when left blank) or { error } with a message for a 400, so a bad
// value never reaches Postgres and turns into a 500.
function parseDateRange(query = {}) {
  const range = {};
  for (const key of ['from', 'to']) {
    const value = query[key];
    if (value === undefined || value === '') continue;
    if (!isIsoDate(value)) return { error: `${key} must be a date in YYYY-MM-DD form` };
    range[key] = value;
  }
  return range;
}

// Pushes the range values onto params once and returns a function that gives
// the matching SQL (" AND ..." or "") for a column. A query that filters two
// columns on the same range, like the summary's tickets and agent join, calls
// it once per column and reuses the same parameters.
function dateRange({ from, to } = {}, params) {
  const fromIdx = from ? params.push(from) : null;
  const toIdx = to ? params.push(to) : null;
  return (column) => {
    let sql = '';
    if (fromIdx) sql += ` AND ${column} >= $${fromIdx}::date`;
    if (toIdx) sql += ` AND ${column} < $${toIdx}::date + 1`;
    return sql;
  };
}

module.exports = { dateRange, parseDateRange, isIsoDate };
