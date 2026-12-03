const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../db/connection');
const mfa = require('../utils/mfa');
const authenticate = require('../middleware/authenticate');

// Agent lookups ignore case (#56): an agent saved with capitals before
// emails were normalized can still sign in, and an admin can't add the same
// address twice by changing its case.

// routes/agents.js takes these when it loads, so stub them before requiring
// the router.
const CHALLENGE = { mfaRequired: true, challengeId: 'test-challenge' };
test.mock.method(mfa, 'createChallenge', async () => CHALLENGE);
test.mock.method(authenticate, 'authenticateToken', async (token) =>
  token === 'admin-token' ? { ownerType: 'admin', ownerId: 'ADM-1' } : null
);
const agentsRouter = require('../routes/agents');

// Stored before emails were lower-cased on save.
const AGENTS = [{ id: 'AGT-1', email: 'Jane@Example.com', full_name: 'Jane Agent' }];

// Behaves like Postgres: `email = $1` is case-sensitive, `lower(email) = $1`
// is not.
async function fakeQuery(sql, params = []) {
  if (/FROM agents WHERE lower\(email\) = \$1/.test(sql)) {
    return { rows: AGENTS.filter((a) => a.email.toLowerCase() === params[0]) };
  }
  if (/FROM agents WHERE email = \$1/.test(sql)) {
    return { rows: AGENTS.filter((a) => a.email === params[0]) };
  }
  return { rows: [] }; // audit log writes
}

let server;
let baseUrl;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agents', agentsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test.beforeEach((t) => {
  t.mock.method(db, 'query', fakeQuery);
});

function postAgent(body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${baseUrl}/api/agents`, { method: 'POST', headers, body: JSON.stringify(body) });
}

test('an agent stored with capitals can sign in with the lower-case email', async () => {
  const res = await postAgent({ email: 'jane@example.com' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), CHALLENGE);

  const call = mfa.createChallenge.mock.calls.at(-1);
  assert.equal(call.arguments[0].ownerId, 'AGT-1');
});

test('adding an agent whose email differs only in case returns 409', async () => {
  const res = await postAgent(
    { full_name: 'Jane Again', email: 'JANE@example.com', created_by: 'admin' },
    'admin-token'
  );
  assert.equal(res.status, 409);
});
