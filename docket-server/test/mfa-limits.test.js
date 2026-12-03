const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/connection');
const { createChallenge, MfaError } = require('../utils/mfa');

// Limits on new sign-in codes (#55): per (email, network) so one network
// can't lock the owner out, plus a per-email daily backstop. A tiny
// in-memory mfa_challenges stands in for Postgres; each query is matched on
// its SQL text, and `clock` lets a test move time forward.
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function fakeDatabase() {
  const state = { rows: [], audit: [], clock: Date.now() };
  const lastDay = (ownerType, email) => state.rows.filter(
    (r) => r.owner_type === ownerType && r.email === email && r.created_at > state.clock - DAY
  );

  async function query(sql, params = []) {
    const s = sql.trim();
    if (/AS network_window/.test(s)) {
      const [ownerType, email, ip, windowMinutes] = params;
      const day = lastDay(ownerType, email);
      const network = day.filter((r) => r.requested_ip === ip);
      return {
        rows: [{
          network_window: String(network.filter((r) => r.created_at > state.clock - windowMinutes * MINUTE).length),
          network_day: String(network.length),
          email_day: String(day.length)
        }]
      };
    }
    if (/^SELECT COUNT\(DISTINCT requested_ip\)/.test(s)) {
      const ips = new Set(lastDay(params[0], params[1]).map((r) => r.requested_ip).filter((ip) => ip !== null));
      return { rows: [{ n: String(ips.size) }] };
    }
    if (/^DELETE FROM mfa_challenges/.test(s)) {
      state.rows = state.rows.filter((r) => r.created_at >= state.clock - DAY);
      return { rows: [] };
    }
    if (/^INSERT INTO mfa_challenges/.test(s)) {
      const [id, owner_type, owner_id, email, , , , requested_ip] = params;
      state.rows.push({ id, owner_type, owner_id, email, requested_ip, created_at: state.clock });
      return { rows: [] };
    }
    if (/^INSERT INTO audit_logs/.test(s)) {
      const [actor_type, actor_id, actor_name, action, , , details] = params;
      state.audit.push({ actor_type, actor_id, actor_name, action, details: JSON.parse(details) });
      return { rows: [] };
    }
    throw new Error(`unexpected query: ${sql}`);
  }

  return { state, query };
}

function install(t) {
  const fake = fakeDatabase();
  t.mock.method(db, 'query', fake.query);
  t.mock.method(console, 'warn', () => {}); // utils/email.js logs instead of sending
  return fake;
}

const OWNER = { ownerType: 'user', ownerId: 'USR-1', email: 'owner@example.com', fullName: 'Owner' };
const request = (ip) => createChallenge({ ...OWNER, ip });

async function assertLimited(promise, message) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof MfaError);
    assert.equal(err.status, 429);
    assert.match(err.message, message);
    return true;
  });
}

test('the requesting IP is stored on the challenge', async (t) => {
  const fake = install(t);
  const result = await request('203.0.113.7');
  assert.equal(result.mfaRequired, true);
  assert.equal(fake.state.rows.length, 1);
  assert.equal(fake.state.rows[0].requested_ip, '203.0.113.7');
});

test('five requests in 15 minutes from one network block that network only', async (t) => {
  install(t);
  for (let i = 0; i < 5; i++) await request('198.51.100.1');
  await assertLimited(request('198.51.100.1'), /Try again in 15 minutes/);

  // The owner, on another network, still gets a code.
  const result = await request('203.0.113.7');
  assert.equal(result.mfaRequired, true);
});

test('the 15-minute limit lifts once the window has passed', async (t) => {
  const fake = install(t);
  for (let i = 0; i < 5; i++) await request('198.51.100.1');
  await assertLimited(request('198.51.100.1'), /15 minutes/);
  fake.state.clock += 16 * MINUTE;
  await request('198.51.100.1');
});

test('one network can use at most 10 codes a day for an address, and the owner still signs in elsewhere', async (t) => {
  const fake = install(t);
  for (let i = 0; i < 10; i++) {
    await request('198.51.100.1');
    fake.state.clock += 16 * MINUTE; // stay under the 15-minute limit
  }
  await assertLimited(request('198.51.100.1'), /today/);

  const result = await request('203.0.113.7');
  assert.equal(result.mfaRequired, true);
  assert.equal(fake.state.audit.length, 0, 'one network alone never reaches the address-wide cap');
});

test('the address-wide cap bounds codes per day across all networks and is audited once', async (t) => {
  const fake = install(t);
  const networks = ['198.51.100.1', '198.51.100.2', '198.51.100.3'];
  for (const ip of networks) {
    for (let i = 0; i < 10; i++) {
      await request(ip);
      fake.state.clock += 4 * MINUTE;
    }
  }
  assert.equal(fake.state.rows.length, 30);

  // A fourth network is refused too: 30 codes x 5 attempts = 150 guesses a day at most.
  await assertLimited(request('203.0.113.7'), /today/);
  await assertLimited(request('203.0.113.8'), /today/);

  assert.equal(fake.state.audit.length, 1);
  assert.deepEqual(fake.state.audit[0], {
    actor_type: 'user',
    actor_id: 'USR-1',
    actor_name: 'Owner',
    action: 'auth.mfa_daily_cap',
    details: { email: 'owner@example.com', limit: 30, networks: 3 }
  });

  // A day after the first request, the earliest codes drop out of the count.
  fake.state.clock = fake.state.rows[0].created_at + DAY + MINUTE;
  await request('203.0.113.7');
});

test('limits are per address: another address on the same network is unaffected', async (t) => {
  install(t);
  for (let i = 0; i < 5; i++) await request('198.51.100.1');
  await assertLimited(request('198.51.100.1'), /15 minutes/);
  const result = await createChallenge({ ...OWNER, ownerId: 'USR-2', email: 'other@example.com', ip: '198.51.100.1' });
  assert.equal(result.mfaRequired, true);
});

test('requests with no IP share one bucket of their own', async (t) => {
  install(t);
  for (let i = 0; i < 5; i++) await request(undefined);
  await assertLimited(request(null), /15 minutes/);
  await request('203.0.113.7');
});
