// Writes one row to audit_logs. Best-effort by design: a failed audit write
// must never fail (or roll back) the action it's recording, so errors are
// logged and swallowed rather than thrown.
//
// Pass `client` when called from inside a db.withTransaction() block so the
// log lands in the same transaction as the change it describes; omit it to
// run against the shared pool.

const db = require('../db/connection');

async function recordAuditLog(entry, client) {
  const runner = client || db;
  const { actorType, actorId, actorName, action, entityType, entityId, details } = entry;
  try {
    await runner.query(
      `INSERT INTO audit_logs (actor_type, actor_id, actor_name, action, entity_type, entity_id, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        actorType || null,
        actorId || null,
        actorName || null,
        action,
        entityType || null,
        entityId || null,
        details ? JSON.stringify(details) : null
      ]
    );
  } catch (err) {
    console.error('Failed to record audit log:', action, err);
  }
}

// Looks up a display name for req.actor ({ role, id }) so audit entries
// read as "Nana Boateng did X" instead of just an opaque id. Best-effort,
// same as recordAuditLog — a lookup failure just means a blank name.
const ACTOR_TABLE_BY_ROLE = { user: 'users', agent: 'agents', admin: 'admins' };

async function resolveActorName(actor, client) {
  if (!actor || !actor.id) return null;
  const table = ACTOR_TABLE_BY_ROLE[actor.role];
  if (!table) return null;
  const runner = client || db;
  try {
    const result = await runner.query(`SELECT full_name FROM ${table} WHERE id = $1`, [actor.id]);
    return result.rows[0] ? result.rows[0].full_name : null;
  } catch (err) {
    console.error('Failed to resolve actor name for audit log:', err);
    return null;
  }
}

// Retention (#31). Nothing else ever deletes audit rows, so without this the
// table grows until it uses up the database's storage. Rows are emailed to
// ADMIN_EMAIL as a CSV before they're deleted, so none are lost unseen:
//
// - Once a row is ARCHIVE_LEAD_DAYS short of the retention period (360 days
//   with the default), it's due to be emailed. Due rows go out at most once
//   a week, in one CSV per ARCHIVE_BATCH_SIZE rows.
// - Once a row is past the retention period (365 days) AND has been emailed,
//   it's deleted. A row that was never emailed is never deleted.
//
// Which rows have been emailed is tracked in app_settings as the highest
// audit_logs id sent (audit_archive_last_id), with the time of the last
// email (audit_archive_last_sent_at). Each email is sent inside a
// transaction that holds those rows locked, so two server instances can't
// both email the same rows, and the marker only moves once Resend has
// accepted the email. If sending fails, nothing moves and the same rows are
// tried again on the next run.
//
// AUDIT_RETENTION_DAYS — keep audit rows this many days, default 365. Set it
//                        to 0 to keep them forever. Anything that isn't a
//                        whole number of days also turns cleanup off, so a
//                        typo never deletes more than intended.
// ADMIN_EMAIL          — where the CSVs go. Without it (or without a
//                        RESEND_API_KEY to send with), cleanup is off.
const email = require('./email');
const { escapeHtml } = email;
const defaultSendEmail = (message) => email.sendEmail(message);
const { toCsv } = require('./report-generators');

const DEFAULT_RETENTION_DAYS = 365;
const ARCHIVE_LEAD_DAYS = 5;
const ARCHIVE_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
// About 300 bytes a row, so a full batch is roughly 6 MB of CSV: well under
// Resend's 40 MB limit. A backlog bigger than one batch goes out as several
// emails in the same run, up to MAX_BATCHES_PER_RUN.
const ARCHIVE_BATCH_SIZE = 20000;
const MAX_BATCHES_PER_RUN = 10;
const ARCHIVE_SEND_TIMEOUT_MS = 60 * 1000;

const LAST_ID_KEY = 'audit_archive_last_id';
const LAST_SENT_KEY = 'audit_archive_last_sent_at';

function auditRetentionDays(value = process.env.AUDIT_RETENTION_DAYS) {
  if (value === undefined || value.trim() === '') return DEFAULT_RETENTION_DAYS;
  const days = Number(value);
  return Number.isInteger(days) && days > 0 ? days : 0;
}

function archiveAfterDays(retentionDays) {
  return Math.max(retentionDays - ARCHIVE_LEAD_DAYS, 0);
}

// Full values, unlike the admin report's AUDIT_COLUMNS: ids and UTC
// timestamps, so the file still makes sense as a record once the rows are
// gone.
const ARCHIVE_COLUMNS = [
  { label: 'ID', value: 'id' },
  { label: 'Timestamp (UTC)', value: (r) => new Date(r.created_at).toISOString() },
  { label: 'Actor role', value: 'actor_type' },
  { label: 'Actor ID', value: 'actor_id' },
  { label: 'Actor name', value: 'actor_name' },
  { label: 'Action', value: 'action' },
  { label: 'Entity type', value: 'entity_type' },
  { label: 'Entity ID', value: 'entity_id' },
  { label: 'Details', value: (r) => (r.details ? JSON.stringify(r.details) : '') }
];

const isoDate = (value) => new Date(value).toISOString().slice(0, 10);

function archiveEmail(rows, retentionDays) {
  const first = isoDate(rows[0].created_at);
  const last = isoDate(rows[rows.length - 1].created_at);
  const range = first === last ? first : `${first} to ${last}`;
  const deleteFrom = isoDate(new Date(rows[0].created_at).getTime() + retentionDays * 24 * 60 * 60 * 1000);
  const count = `${rows.length} audit log ${rows.length === 1 ? 'entry' : 'entries'}`;
  const summary =
    `Attached are ${count} from ${range}. Docket deletes audit log entries ` +
    `${retentionDays} days after they're recorded, so these will be removed from ` +
    `Docket from ${deleteFrom}. Save this file if you need to keep them.`;
  return {
    subject: `Docket audit log archive: ${range}`,
    text: summary,
    html: `<p style="margin:0">${escapeHtml(summary)}</p>`,
    attachments: [{
      filename: `docket-audit-logs-${first}-to-${last}.csv`,
      content: toCsv(rows, ARCHIVE_COLUMNS)
    }]
  };
}

// Emails one batch of due rows, if any are due. Returns how many rows went,
// or null when the weekly email isn't due yet (only checked for the first
// batch of a run: once a run has started, it clears the whole backlog).
async function archiveBatch({ to, retentionDays, sendEmail, checkWeekly }) {
  return db.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO app_settings (key, value) VALUES ($1, '0'), ($2, '')
       ON CONFLICT (key) DO NOTHING`,
      [LAST_ID_KEY, LAST_SENT_KEY]
    );
    const { rows: settings } = await client.query(
      'SELECT key, value FROM app_settings WHERE key IN ($1, $2) FOR UPDATE',
      [LAST_ID_KEY, LAST_SENT_KEY]
    );
    const setting = Object.fromEntries(settings.map((s) => [s.key, s.value]));
    const lastId = Number(setting[LAST_ID_KEY]) || 0;
    const lastSent = setting[LAST_SENT_KEY] ? new Date(setting[LAST_SENT_KEY]).getTime() : 0;
    if (checkWeekly && lastSent && Date.now() - lastSent < ARCHIVE_EVERY_MS) return null;

    // Only ids below the first row that isn't due yet. A row's created_at is
    // its transaction's start time, so ids and times can be slightly out of
    // order; stopping there means every id up to the marker has been
    // emailed, which is what deleteOldAuditLogs relies on.
    const { rows } = await client.query(
      `WITH cutoff AS (SELECT now() - make_interval(days => $2) AS at)
       SELECT a.* FROM audit_logs a, cutoff
       WHERE a.id > $1 AND a.created_at < cutoff.at
         AND a.id < COALESCE(
           (SELECT MIN(b.id) FROM audit_logs b WHERE b.id > $1 AND b.created_at >= cutoff.at),
           9223372036854775807)
       ORDER BY a.id LIMIT $3`,
      [lastId, archiveAfterDays(retentionDays), ARCHIVE_BATCH_SIZE]
    );
    if (!rows.length) return 0;

    await sendEmail({ to, ...archiveEmail(rows, retentionDays), timeoutMs: ARCHIVE_SEND_TIMEOUT_MS });
    await client.query('UPDATE app_settings SET value = $2 WHERE key = $1', [LAST_ID_KEY, String(rows[rows.length - 1].id)]);
    await client.query('UPDATE app_settings SET value = $2 WHERE key = $1', [LAST_SENT_KEY, new Date().toISOString()]);
    return rows.length;
  });
}

async function archiveDueAuditLogs({ to, retentionDays, sendEmail = defaultSendEmail }) {
  let emailed = 0;
  let files = 0;
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const sent = await archiveBatch({ to, retentionDays, sendEmail, checkWeekly: i === 0 });
    if (!sent) break;
    emailed += sent;
    files += 1;
    if (sent < ARCHIVE_BATCH_SIZE) break;
  }
  return { emailed, files };
}

// Deletes rows past the retention period, but only ones already emailed
// (id at or below the marker). idx_audit_logs_created covers created_at.
async function deleteOldAuditLogs(retentionDays, runner = db) {
  if (!(retentionDays > 0)) return 0;
  const { rowCount } = await runner.query(
    `DELETE FROM audit_logs
     WHERE created_at < now() - make_interval(days => $1)
       AND id <= COALESCE((SELECT value::bigint FROM app_settings WHERE key = $2), 0)`,
    [retentionDays, LAST_ID_KEY]
  );
  return rowCount;
}

// One run: email what's due, then delete what's been emailed and is old
// enough. Emailing first means a backlog already past the retention period
// (the first run after deploying) is emailed and deleted in the same run.
async function runAuditRetention({ to, retentionDays, sendEmail = defaultSendEmail }) {
  const { emailed, files } = await archiveDueAuditLogs({ to, retentionDays, sendEmail });
  const deleted = await deleteOldAuditLogs(retentionDays);
  return { emailed, files, deleted };
}

function adminEmail() {
  return (process.env.ADMIN_EMAIL || '').trim();
}

// Started by server.js once the database is set up, like the message
// reminders: once now, then every 24 hours (the email itself is weekly).
// unref() so it never keeps the process alive on its own. A failed run is
// logged and tried again next time.
function startAuditRetention() {
  const raw = process.env.AUDIT_RETENTION_DAYS;
  const retentionDays = auditRetentionDays(raw);
  const to = adminEmail();
  let off = null;
  if (!retentionDays) {
    off = raw !== undefined && raw.trim() !== '0' ? `AUDIT_RETENTION_DAYS="${raw}" isn't a whole number of days` : null;
  } else if (!to) {
    off = 'ADMIN_EMAIL is not set, and audit logs are only deleted after they have been emailed';
  } else if (!email.canSendEmail) {
    off = 'RESEND_API_KEY is not set, and audit logs are only deleted after they have been emailed';
  }
  if (!retentionDays || off) {
    console.log(`Audit log cleanup is off${off ? ` (${off})` : ''}.`);
    return;
  }

  console.log(
    `Audit log cleanup on: entries are emailed to ${to} weekly once ${archiveAfterDays(retentionDays)} days old, ` +
    `and deleted at ${retentionDays} days.`
  );
  const sweep = () => runAuditRetention({ to, retentionDays })
    .then(({ emailed, files, deleted }) => console.log(
      `[audit] emailed ${emailed} audit log row(s) in ${files} file(s); deleted ${deleted} row(s) older than ${retentionDays} days`
    ))
    .catch((err) => console.error('[audit] cleanup failed:', err));
  sweep();
  setInterval(sweep, RETENTION_INTERVAL_MS).unref();
}

module.exports = {
  recordAuditLog,
  resolveActorName,
  auditRetentionDays,
  archiveDueAuditLogs,
  deleteOldAuditLogs,
  runAuditRetention,
  startAuditRetention,
  ARCHIVE_BATCH_SIZE
};
