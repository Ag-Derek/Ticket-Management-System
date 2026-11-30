// Shared Postgres connection pool (Supabase). Replaces the old
// better-sqlite3 file — the app is now stateless with respect to Render's
// filesystem, so a redeploy/restart can no longer wipe ticket data the way
// a plain SQLite file on an unmounted disk could.
//
// Queries are async (pg.Pool.query returns a Promise), unlike
// better-sqlite3's synchronous API — every route/middleware that touches
// the database is `async` now and uses `$1, $2, ...` placeholders instead
// of `?`.

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error('DATABASE_URL must be set');
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Supabase's Postgres requires TLS; rejectUnauthorized: false avoids
  // needing its CA bundle installed locally/on Render. The connection
  // itself is still encrypted — this only skips verifying the certificate
  // chain, standard practice for connecting to Supabase from app code.
  // DATABASE_SSL=false is only for a local Postgres with no TLS, such as a
  // database used to test a restore.
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  // Fail rather than wait forever when the database doesn't answer, so
  // /api/health and startup can report the problem.
  connectionTimeoutMillis: 10 * 1000
});

pool.on('error', (err) => {
  // A background/idle client emitting an error (e.g. the connection was
  // dropped) would otherwise crash the whole process as an uncaught
  // exception — log it and let the pool reconnect on the next query.
  console.error('Unexpected Postgres pool error:', err);
});

// Versioned migrations. Each file in db/migrations runs once, in filename
// order, and is recorded in schema_migrations under its name without ".sql"
// (001_baseline etc.).
//
// To change the schema, add a new file with the next number, such as
// 002_add_ticket_tags.sql. Never edit a file that has already been applied:
// databases that ran it won't run it again, so the edit would only reach new
// databases. A file doesn't need to be safe to repeat, so renames, drops and
// one-off data fixes are fine.
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const MIGRATION_FILE_RE = /^\d+_[\w-]+\.sql$/;

// Any fixed number works; it only has to be the same in every instance.
// pg_advisory_xact_lock is released with its transaction, so it also works
// through Supabase's transaction-mode pooler.
const MIGRATION_LOCK_KEY = '7348210001';

function listMigrations() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((file) => MIGRATION_FILE_RE.test(file))
    .sort()
    .map((file) => ({ name: file.replace(/\.sql$/, ''), file: path.join(MIGRATIONS_DIR, file) }));
}

// Kept under this name so seed.js, scripts/backup.js and
// db/migrate-to-postgres.js keep calling it as before. Runs each unapplied
// migration in its own transaction together with its schema_migrations row,
// so a failing file leaves nothing behind and is tried again on the next
// call. The lock plus the second "already applied?" check stop two
// instances booting at once from both running the same file.
//
// client.query() with no parameters uses Postgres's simple query protocol,
// which (unlike a parameterized query) allows a file of several
// semicolon-separated statements in one call.
async function ensureSchema() {
  await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name        TEXT PRIMARY KEY,
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
  });

  const { rows } = await pool.query('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));

  for (const { name, file } of listMigrations()) {
    if (applied.has(name)) continue;
    const sql = fs.readFileSync(file, 'utf8');
    const ran = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (done.rowCount) return false;
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      return true;
    });
    if (ran) console.log(`Applied migration ${name}`);
  }
}

// Runs `fn` against a single checked-out client inside BEGIN/COMMIT —
// unlike better-sqlite3's synchronous db.transaction(), a Postgres
// transaction needs one dedicated connection for its whole lifetime
// rather than pool.query()'s "any connection, per call" default, or two
// statements in the "same transaction" could actually land on different
// connections. Rolls back and rethrows on any failure inside `fn`.
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = pool;
module.exports.ensureSchema = ensureSchema;
module.exports.withTransaction = withTransaction;
