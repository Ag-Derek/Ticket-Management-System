const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../db/connection');
const { signToken } = require('../middleware/authenticate');
const reportsRouter = require('../routes/reports');
const auditLogsRouter = require('../routes/audit-logs');

// Report filters: bad dates are a 400, not a 500, and exports have a row
// cap (#58).

const adminToken = signToken({ ownerType: 'admin', ownerId: 'ADM-1' });

let available; // how many rows the fake tickets and audit_logs tables hold
let dataQueries;

function fakeRows(sql, params) {
  // Honour the export's LIMIT, as Postgres would.
  const limit = /LIMIT \$\d+$/.test(sql.trim()) ? params[params.length - 1] : Infinity;
  const n = Math.min(available, limit);
  return Array.from({ length: n }, (_, i) => ({
    id: `ROW-${i}`, created_at: '2026-11-20T10:00:00Z', action: 'ticket.created', details: null
  }));
}

async function fakeQuery(sql, params = []) {
  if (/SELECT token_version FROM/.test(sql)) return { rows: [{ token_version: 0 }] };
  dataQueries.push({ sql, params });
  if (/FROM tickets t\s+LEFT JOIN users/.test(sql) || /SELECT \* FROM audit_logs/.test(sql)) {
    return { rows: fakeRows(sql, params) };
  }
  if (/COUNT\(\*\) AS n FROM audit_logs/.test(sql)) return { rows: [{ n: String(available) }] };
  throw new Error(`unexpected query: ${sql}`);
}

let server;
let baseUrl;

test.before(async () => {
  const app = express();
  app.use('/api/reports', reportsRouter);
  app.use('/api/audit-logs', auditLogsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test.beforeEach((t) => {
  available = 3;
  dataQueries = [];
  t.mock.method(db, 'query', fakeQuery);
});

async function get(path) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  const type = res.headers.get('Content-Type') || '';
  return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() };
}

for (const path of [
  '/api/reports/summary?from=abc',
  '/api/reports/export?type=tickets&format=csv&to=2026-02-31',
  '/api/reports/export?type=audit-logs&format=pdf&from=yesterday',
  '/api/audit-logs?from=2026-11-01&to=not-a-date'
]) {
  test(`an invalid date is a 400 before any query runs: ${path}`, async () => {
    const res = await get(path);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /^(from|to) must be a date in YYYY-MM-DD form$/);
    assert.equal(dataQueries.length, 0);
  });
}

test('a normal CSV export is unchanged, with the date range applied', async () => {
  const res = await get('/api/reports/export?type=tickets&format=csv&from=2026-11-01&to=2026-11-20');
  assert.equal(res.status, 200);
  assert.match(res.type, /text\/csv/);
  assert.equal(res.body.trim().split('\n').length, 1 + 3); // header + rows
  const { sql, params } = dataQueries[0];
  assert.match(sql, /t\.created_at >= \$1::date AND t\.created_at < \$2::date \+ 1/);
  assert.deepEqual(params, ['2026-11-01', '2026-11-20', 50001]);
});

test('an export exactly at the cap still downloads', async () => {
  available = 5000;
  const res = await get('/api/reports/export?type=audit-logs&format=pdf');
  assert.equal(res.status, 200);
  assert.match(res.type, /application\/pdf/);
});

test('a PDF or Word export over 5,000 rows is a 400 that points at CSV', async () => {
  available = 5001;
  for (const format of ['pdf', 'docx']) {
    const res = await get(`/api/reports/export?type=tickets&format=${format}`);
    assert.equal(res.status, 400, format);
    assert.match(res.body.error, /more than 5,000 rows/);
    assert.match(res.body.error, /Narrow the date range/);
    assert.match(res.body.error, /CSV/);
    assert.equal(dataQueries.at(-1).params.at(-1), 5001, 'loads at most one row past the cap');
  }
});

test('a CSV export over 50,000 rows is a 400', async () => {
  available = 60000;
  const res = await get('/api/reports/export?type=audit-logs&format=csv&from=2020-01-01');
  assert.equal(res.status, 400);
  assert.match(res.body.error, /more than 50,000 rows/);
  assert.doesNotMatch(res.body.error, /download it as CSV/);
});

test('the audit log list still filters by valid dates', async () => {
  const res = await get('/api/audit-logs?from=2026-11-01&to=2026-11-20');
  assert.equal(res.status, 200);
  assert.deepEqual(dataQueries[0].params, ['2026-11-01', '2026-11-20']);
});
