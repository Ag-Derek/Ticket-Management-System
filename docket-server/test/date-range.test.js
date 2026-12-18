const test = require('node:test');
const assert = require('node:assert/strict');
const { dateRange } = require('../utils/date-range');

test('to is inclusive: the upper bound is the start of the next day', () => {
  const params = [];
  const sql = dateRange({ from: '2026-11-01', to: '2026-11-20' }, params)('created_at');
  assert.equal(sql, ' AND created_at >= $1::date AND created_at < $2::date + 1');
  assert.deepEqual(params, ['2026-11-01', '2026-11-20']);
});

test('the same day for from and to covers that whole day', () => {
  const params = [];
  const sql = dateRange({ from: '2026-11-20', to: '2026-11-20' }, params)('created_at');
  // [start of the 20th, start of the 21st), not the empty range created_at
  // >= '2026-11-20' AND created_at <= '2026-11-20' gave before.
  assert.equal(sql, ' AND created_at >= $1::date AND created_at < $2::date + 1');
  assert.doesNotMatch(sql, /<=/);
});

test('either bound can be left out, and leaving out both adds nothing', () => {
  const onlyTo = [];
  assert.equal(dateRange({ to: '2026-11-20' }, onlyTo)('created_at'), ' AND created_at < $1::date + 1');
  assert.deepEqual(onlyTo, ['2026-11-20']);

  const onlyFrom = [];
  assert.equal(dateRange({ from: '2026-11-01' }, onlyFrom)('created_at'), ' AND created_at >= $1::date');

  const none = [];
  assert.equal(dateRange({}, none)('created_at'), '');
  assert.deepEqual(none, []);
});

test('numbering follows parameters already pushed by other filters', () => {
  const params = ['Waiting'];
  const sql = dateRange({ from: '2026-11-01', to: '2026-11-20' }, params)('t.created_at');
  assert.equal(sql, ' AND t.created_at >= $2::date AND t.created_at < $3::date + 1');
  assert.deepEqual(params, ['Waiting', '2026-11-01', '2026-11-20']);
});

test('two columns on one range share the same parameters, as the summary does', () => {
  const params = [];
  const range = dateRange({ from: '2026-11-01', to: '2026-11-20' }, params);
  assert.equal(range('created_at'), ' AND created_at >= $1::date AND created_at < $2::date + 1');
  assert.equal(range('t.created_at'), ' AND t.created_at >= $1::date AND t.created_at < $2::date + 1');
  assert.equal(params.length, 2);
});

const { parseDateRange, isIsoDate } = require('../utils/date-range');

test('parseDateRange keeps valid dates and skips blank ones', () => {
  assert.deepEqual(parseDateRange({ from: '2026-11-01', to: '2026-11-20' }), { from: '2026-11-01', to: '2026-11-20' });
  assert.deepEqual(parseDateRange({ from: '', to: '2026-11-20' }), { to: '2026-11-20' });
  assert.deepEqual(parseDateRange({}), {});
  assert.deepEqual(parseDateRange(), {});
});

test('parseDateRange names the bad value instead of letting Postgres throw', () => {
  assert.deepEqual(parseDateRange({ from: 'abc' }), { error: 'from must be a date in YYYY-MM-DD form' });
  assert.deepEqual(parseDateRange({ from: '2026-11-01', to: '2026-02-31' }), { error: 'to must be a date in YYYY-MM-DD form' });
  // ?to=a&to=b arrives as an array.
  assert.ok(parseDateRange({ to: ['2026-11-01', '2026-11-02'] }).error);
});

test('isIsoDate accepts only real days in YYYY-MM-DD form', () => {
  assert.equal(isIsoDate('2026-11-20'), true);
  assert.equal(isIsoDate('2028-02-29'), true);
  for (const bad of ['2026-02-29', '2026-13-01', '2026-1-5', '20/11/2026', '2026-11-20T00:00', '', undefined, 20261120]) {
    assert.equal(isIsoDate(bad), false, String(bad));
  }
});
