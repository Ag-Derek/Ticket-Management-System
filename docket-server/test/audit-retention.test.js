const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/connection');
const email = require('../utils/email');
const {
  auditRetentionDays, runAuditRetention, startAuditRetention, ARCHIVE_BATCH_SIZE
} = require('../utils/audit');

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY);
const ADMIN = 'admin@example.com';

// An in-memory stand-in for the two tables the job touches. It answers the
// job's statements by matching their SQL, and rolls app_settings back when a
// transaction throws, like Postgres would.
function fakeDatabase(t, ages) {
  const state = {
    rows: ages.map((age, i) => ({ id: i + 1, created_at: daysAgo(age), action: 'ticket.created', details: null })),
    settings: new Map()
  };

  function cutoff(days) { return Date.now() - days * DAY; }

  async function query(sql, params = []) {
    if (/INSERT INTO app_settings/.test(sql)) {
      if (!state.settings.has(params[0])) state.settings.set(params[0], '0');
      if (!state.settings.has(params[1])) state.settings.set(params[1], '');
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT key, value FROM app_settings/.test(sql)) {
      return { rows: params.map((key) => ({ key, value: state.settings.get(key) })) };
    }
    if (/WITH cutoff/.test(sql)) {
      const [lastId, days, limit] = params;
      const at = cutoff(days);
      const later = state.rows.filter((r) => r.id > lastId);
      const firstNotDue = later.find((r) => r.created_at.getTime() >= at);
      const due = later.filter((r) => r.created_at.getTime() < at && (!firstNotDue || r.id < firstNotDue.id));
      return { rows: due.slice(0, limit) };
    }
    if (/UPDATE app_settings/.test(sql)) {
      state.settings.set(params[0], params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (/DELETE FROM audit_logs/.test(sql)) {
      const [days, key] = params;
      const marker = Number(state.settings.get(key) || 0);
      const before = state.rows.length;
      state.rows = state.rows.filter((r) => !(r.created_at.getTime() < cutoff(days) && r.id <= marker));
      return { rowCount: before - state.rows.length };
    }
    throw new Error(`unexpected query: ${sql}`);
  }

  t.mock.method(db, 'query', query);
  t.mock.method(db, 'withTransaction', async (fn) => {
    const saved = new Map(state.settings);
    try {
      return await fn({ query });
    } catch (err) {
      state.settings = saved;
      throw err;
    }
  });
  return state;
}

function recordSends(t) {
  return t.mock.fn(async () => {});
}

const ids = (state) => state.rows.map((r) => r.id);

test('AUDIT_RETENTION_DAYS defaults to 365 and only accepts whole days', () => {
  assert.equal(auditRetentionDays(undefined), 365);
  assert.equal(auditRetentionDays(''), 365);
  assert.equal(auditRetentionDays('90'), 90);
  assert.equal(auditRetentionDays('0'), 0);
  assert.equal(auditRetentionDays('-5'), 0);
  assert.equal(auditRetentionDays('30.5'), 0);
  assert.equal(auditRetentionDays('a year'), 0);
});

test('rows 360+ days old are emailed, and only rows past 365 days are deleted', async (t) => {
  const state = fakeDatabase(t, [400, 362, 100]);
  const sendEmail = recordSends(t);

  const result = await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });

  assert.deepEqual(result, { emailed: 2, files: 1, deleted: 1 });
  assert.deepEqual(ids(state), [2, 3]);
  const message = sendEmail.mock.calls[0].arguments[0];
  assert.equal(message.to, ADMIN);
  const csv = message.attachments[0].content.split('\r\n');
  assert.match(csv[0], /^ID,Timestamp \(UTC\),/);
  assert.equal(csv.filter((line) => /^\d+,/.test(line)).length, 2);
  assert.match(message.attachments[0].filename, /^docket-audit-logs-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
});

test('a row is never deleted before it has been emailed', async (t) => {
  const state = fakeDatabase(t, [400, 380]);
  const failing = t.mock.fn(async () => { throw new Error('Resend is down'); });

  await assert.rejects(runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail: failing }), /Resend is down/);
  assert.deepEqual(ids(state), [1, 2]);

  const sendEmail = recordSends(t);
  const result = await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });
  assert.deepEqual(result, { emailed: 2, files: 1, deleted: 2 });
});

test('the email goes out at most weekly; emailed rows are still deleted daily', async (t) => {
  const state = fakeDatabase(t, [363, 361]);
  const sendEmail = recordSends(t);
  await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });
  assert.equal(sendEmail.mock.callCount(), 1);

  // Five days later: both emailed rows are now past 365, and a new row is due.
  state.rows.forEach((r) => { r.created_at = new Date(r.created_at.getTime() - 5 * DAY); });
  state.rows.push({ id: 3, created_at: daysAgo(361), action: 'ticket.created', details: null });

  const result = await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });
  assert.deepEqual(result, { emailed: 0, files: 0, deleted: 2 });
  assert.equal(sendEmail.mock.callCount(), 1);
  assert.deepEqual(ids(state), [3]);

  // A week after the first email, the waiting row goes out.
  state.settings.set('audit_archive_last_sent_at', new Date(Date.now() - 8 * DAY).toISOString());
  const later = await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });
  assert.equal(later.emailed, 1);
});

test('a due row after one that is not due yet waits, so the marker never skips a row', async (t) => {
  const state = fakeDatabase(t, [361, 100, 362]);
  const sendEmail = recordSends(t);

  const result = await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });

  assert.equal(result.emailed, 1);
  assert.equal(state.settings.get('audit_archive_last_id'), '1');
});

test('a backlog bigger than one email is split across several emails in one run', async (t) => {
  fakeDatabase(t, Array(ARCHIVE_BATCH_SIZE + 5).fill(400));
  const sendEmail = recordSends(t);

  const result = await runAuditRetention({ to: ADMIN, retentionDays: 365, sendEmail });

  assert.equal(sendEmail.mock.callCount(), 2);
  assert.deepEqual(result, { emailed: ARCHIVE_BATCH_SIZE + 5, files: 2, deleted: ARCHIVE_BATCH_SIZE + 5 });
});

// Sets env vars for one test and puts the originals back.
function withEnv(t, vars) {
  for (const [name, value] of Object.entries(vars)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function stubStart(t, { canSend = true } = {}) {
  const previous = email.canSendEmail;
  email.canSendEmail = canSend;
  t.after(() => { email.canSendEmail = previous; });
  const interval = t.mock.method(global, 'setInterval', () => ({ unref() {} }));
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const transaction = t.mock.method(db, 'withTransaction', async () => { throw new Error('database down'); });
  return { interval, log, error, transaction };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('cleanup stays off with AUDIT_RETENTION_DAYS=0, no ADMIN_EMAIL, or no way to send email', async (t) => {
  for (const [vars, canSend, reason] of [
    [{ AUDIT_RETENTION_DAYS: '0', ADMIN_EMAIL: ADMIN }, true, /cleanup is off\.$/],
    [{ AUDIT_RETENTION_DAYS: undefined, ADMIN_EMAIL: undefined }, true, /ADMIN_EMAIL is not set/],
    [{ AUDIT_RETENTION_DAYS: undefined, ADMIN_EMAIL: ADMIN }, false, /RESEND_API_KEY is not set/]
  ]) {
    await t.test(String(reason), (st) => {
      withEnv(st, vars);
      const { interval, log, transaction } = stubStart(st, { canSend });
      startAuditRetention();
      assert.equal(interval.mock.callCount(), 0);
      assert.equal(transaction.mock.callCount(), 0);
      assert.match(log.mock.calls[0].arguments[0], reason);
    });
  }
});

test('the job runs at startup and daily, and a failed run is logged without throwing', async (t) => {
  withEnv(t, { AUDIT_RETENTION_DAYS: undefined, ADMIN_EMAIL: ADMIN });
  const { interval, log, error } = stubStart(t);

  assert.doesNotThrow(() => startAuditRetention());
  await settle();

  assert.match(log.mock.calls[0].arguments[0], /emailed to admin@example.com weekly once 360 days old, and deleted at 365 days/);
  assert.equal(interval.mock.calls[0].arguments[1], DAY);
  assert.match(error.mock.calls[0].arguments[0], /\[audit\] cleanup failed/);
});
