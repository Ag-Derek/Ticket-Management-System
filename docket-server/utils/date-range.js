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

module.exports = { dateRange };
