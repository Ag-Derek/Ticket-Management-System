const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const db = require('../db/connection');

const BASELINE_SQL = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '001_baseline.sql'), 'utf8');

// A stand-in for Postgres that tracks schema_migrations and records every
// statement. `recorded` is what the table really holds (rolled back on
// failure); `seenBeforeLock` is what the first SELECT reports, so a test can
// act out another instance applying a file in between.
function fakeDatabase(t, { applied = [], seenBeforeLock, failOn } = {}) {
  const recorded = new Set(applied);
  const statements = [];

  t.mock.method(db, 'query', async (sql) => {
    statements.push(sql);
    if (/SELECT name FROM schema_migrations/.test(sql)) {
      const names = seenBeforeLock || [...recorded];
      return { rows: names.map((name) => ({ name })) };
    }
    throw new Error(`unexpected pool query: ${sql}`);
  });

  t.mock.method(db, 'connect', async () => {
    let pending = [];
    return {
      async query(sql, params) {
        statements.push(sql);
        if (sql === 'COMMIT') { pending.forEach((name) => recorded.add(name)); pending = []; }
        if (sql === 'ROLLBACK') pending = [];
        if (/SELECT 1 FROM schema_migrations/.test(sql)) {
          return { rowCount: recorded.has(params[0]) ? 1 : 0, rows: [] };
        }
        if (/INSERT INTO schema_migrations/.test(sql)) pending.push(params[0]);
        if (failOn && sql === failOn) throw new Error('migration failed');
        return { rowCount: 0, rows: [] };
      },
      release() {}
    };
  });

  return { recorded, statements };
}

test('a fresh database runs the baseline and records it', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { recorded, statements } = fakeDatabase(t);

  await db.ensureSchema();

  assert.ok(statements.some((s) => /CREATE TABLE IF NOT EXISTS schema_migrations/.test(s)));
  assert.ok(statements.includes(BASELINE_SQL));
  assert.deepEqual([...recorded], ['001_baseline']);
});

test('a second boot applies nothing', async (t) => {
  const { statements } = fakeDatabase(t, { applied: ['001_baseline'] });

  await db.ensureSchema();

  assert.ok(!statements.includes(BASELINE_SQL));
  assert.ok(!statements.some((s) => /INSERT INTO schema_migrations/.test(s)));
});

test('a failing migration rolls back unrecorded and runs again next time', async (t) => {
  const first = fakeDatabase(t, { failOn: BASELINE_SQL });

  await assert.rejects(db.ensureSchema(), /migration failed/);
  assert.equal(first.recorded.size, 0);
  assert.ok(first.statements.includes('ROLLBACK'));

  t.mock.restoreAll();
  t.mock.method(console, 'log', () => {});
  const second = fakeDatabase(t);
  await db.ensureSchema();
  assert.deepEqual([...second.recorded], ['001_baseline']);
});

test('a file another instance applied while this one waited for the lock is skipped', async (t) => {
  const { statements } = fakeDatabase(t, { applied: ['001_baseline'], seenBeforeLock: [] });

  await db.ensureSchema();

  assert.ok(statements.some((s) => /pg_advisory_xact_lock/.test(s)));
  assert.ok(!statements.includes(BASELINE_SQL));
});
