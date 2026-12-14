const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../db/connection');
const { signToken } = require('../middleware/authenticate');
const callsRouter = require('../routes/calls');
const notificationsRouter = require('../routes/notifications');
const { RING_SECONDS } = require('../utils/calls');

// Voice call setup (#69): who can start, answer and signal a call, one live
// call per ticket, and missed calls.

const token = (ownerType, ownerId) => signToken({ ownerType, ownerId });
const customer = token('user', 'USR-1');
const otherCustomer = token('user', 'USR-2');
const agent = token('agent', 'AGT-1');
const otherAgent = token('agent', 'AGT-2');
const admin = token('admin', 'ADM-1');

const LIVE = ['ringing', 'active'];

let tickets;
let calls;
let signals;
let auditRows;
let rateHits;
let nextCallId;
let nextSignalId;

const isLive = (c) => LIVE.includes(c.status);
const secondsAgo = (s) => new Date(Date.now() - s * 1000);

function finish(call, status, reason) {
  Object.assign(call, { status, end_reason: reason, ended_at: new Date() });
  signals = signals.filter((s) => s.call_id !== call.id);
  return { ...call };
}

// Answers the queries the call routes make, against the in-memory tables
// above. Specific patterns come first: several queries mention more than
// one table.
async function fakeQuery(sql, params = []) {
  if (/SELECT token_version FROM/.test(sql)) return { rows: [{ token_version: 0 }] };
  if (/rate_limits/.test(sql)) {
    rateHits[params[0]] = (rateHits[params[0]] || 0) + 1;
    return { rows: [{ hits: rateHits[params[0]], reset_at: new Date(Date.now() + 600000) }] };
  }
  if (/INSERT INTO audit_logs/.test(sql)) {
    auditRows.push({ action: params[3], entityId: params[5], details: JSON.parse(params[6]) });
    return { rows: [] };
  }
  if (/FROM call_sessions cs/.test(sql)) {
    const [party, id] = params;
    const ringing = Object.values(calls).filter((c) =>
      c.callee_type === party && c.callee_id === id && c.status === 'ringing' &&
      c.created_at > secondsAgo(RING_SECONDS) &&
      (party !== 'agent' || tickets[c.ticket_id].assigned_agent_id === id));
    const c = ringing.sort((a, b) => b.id - a.id)[0];
    return { rows: c ? [{ id: c.id, ticket_id: c.ticket_id, subject: 'Help', caller_type: c.caller_type, caller_name: 'Someone' }] : [] };
  }
  if (/WITH expired AS/.test(sql)) {
    const [id, ringSeconds] = params;
    const rows = Object.values(calls)
      .filter((c) => (id === null || c.id === id) && c.status === 'ringing' && c.created_at < secondsAgo(ringSeconds))
      .map((c) => finish(c, 'missed', 'no_answer'));
    return { rows };
  }
  if (/WITH ended AS/.test(sql)) {
    const [id, status, reason, from] = params;
    const c = calls[id];
    return { rows: c && from.includes(c.status) ? [finish(c, status, reason)] : [] };
  }
  if (/SELECT id FROM call_sessions WHERE ticket_id/.test(sql)) {
    return { rows: Object.values(calls).filter((c) => c.ticket_id === params[0] && isLive(c)).map((c) => ({ id: c.id })) };
  }
  if (/SELECT ticket_id, caller_type/.test(sql)) return { rows: Object.values(calls).filter(isLive) };
  if (/INSERT INTO call_sessions/.test(sql)) {
    const [ticket_id, caller_type, caller_id, callee_type, callee_id] = params;
    if (Object.values(calls).some((c) => c.ticket_id === ticket_id && isLive(c))) {
      throw Object.assign(new Error('duplicate key'), { code: '23505' });
    }
    const call = {
      id: nextCallId++, ticket_id, caller_type, caller_id, callee_type, callee_id,
      status: 'ringing', created_at: new Date(), answered_at: null, ended_at: null, end_reason: null
    };
    calls[call.id] = call;
    return { rows: [{ ...call }] };
  }
  if (/SELECT \* FROM call_sessions WHERE id/.test(sql)) return { rows: calls[params[0]] ? [{ ...calls[params[0]] }] : [] };
  if (/UPDATE call_sessions SET status = 'active'/.test(sql)) {
    const c = calls[params[0]];
    if (!c || c.status !== 'ringing') return { rows: [] };
    Object.assign(c, { status: 'active', answered_at: new Date() });
    return { rows: [{ ...c }] };
  }
  if (/UPDATE call_sessions SET (caller|callee)_seen_at/.test(sql)) return { rows: [] };
  if (/INSERT INTO call_signals/.test(sql)) {
    const [call_id, from_side, kind, payload, max] = params;
    if (signals.filter((s) => s.call_id === call_id).length >= max) return { rows: [] };
    const s = { id: nextSignalId++, call_id, from_side, kind, payload: JSON.parse(payload), created_at: new Date() };
    signals.push(s);
    return { rows: [{ id: s.id }] };
  }
  if (/FROM call_signals/.test(sql)) {
    const [call_id, from_side, afterId] = params;
    return { rows: signals.filter((s) => s.call_id === call_id && s.from_side === from_side && s.id > afterId) };
  }
  if (/SELECT full_name FROM/.test(sql)) return { rows: [{ full_name: 'Someone' }] };
  if (/SELECT \* FROM tickets WHERE id = \$1/.test(sql)) return { rows: tickets[params[0]] ? [{ ...tickets[params[0]] }] : [] };
  // The rest of the notification poll.
  if (/MAX\(id\), 0\) AS id FROM ticket_comments/.test(sql)) return { rows: [{ id: 0 }] };
  if (/FROM app_settings/.test(sql)) return { rows: [] };
  if (/FROM ticket_comments c/.test(sql)) return { rows: [] };
  throw new Error(`unexpected query: ${sql}`);
}

let server;
let baseUrl;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/notifications', notificationsRouter);
  app.use('/api', callsRouter);
  // So a failing route shows its error instead of Express's HTML page.
  app.use((err, req, res, next) => res.status(500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test.beforeEach((t) => {
  tickets = {
    'TKT-1': { id: 'TKT-1', user_id: 'USR-1', assigned_agent_id: 'AGT-1', status: 'In Progress' },
    'TKT-2': { id: 'TKT-2', user_id: 'USR-2', assigned_agent_id: null, status: 'Created' },
    'TKT-3': { id: 'TKT-3', user_id: 'USR-2', assigned_agent_id: 'AGT-2', status: 'In Progress' }
  };
  calls = {};
  signals = [];
  auditRows = [];
  rateHits = {};
  nextCallId = 1;
  nextSignalId = 1;
  t.mock.method(db, 'query', fakeQuery);
});

async function send(method, path, auth, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

// Audit writes aren't awaited by the routes; give them a tick to land.
const settle = () => new Promise((resolve) => setImmediate(resolve));

const startCall = (auth = customer, ticketId = 'TKT-1') => send('POST', `/api/tickets/${ticketId}/calls`, auth);

async function activeCall() {
  const started = await startCall();
  await send('POST', `/api/calls/${started.body.id}/accept`, agent);
  return started.body.id;
}

test('a customer calls the assigned agent on their own ticket', async () => {
  const res = await startCall();
  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'ringing');
  assert.equal(res.body.side, 'caller');
  assert.deepEqual([res.body.callee_type, res.body.callee_id], ['agent', 'AGT-1']);
  await settle();
  assert.equal(auditRows[0].action, 'call.started');
  assert.equal(auditRows[0].details.ticket_id, 'TKT-1');
});

test('the assigned agent and an admin both call the customer', async () => {
  const byAgent = await startCall(agent);
  assert.equal(byAgent.status, 201);
  assert.deepEqual([byAgent.body.callee_type, byAgent.body.callee_id], ['customer', 'USR-1']);

  const byAdmin = await startCall(admin, 'TKT-3');
  assert.equal(byAdmin.status, 201);
  assert.deepEqual([byAdmin.body.callee_type, byAdmin.body.callee_id], ['customer', 'USR-2']);
});

test("nobody else can start a call on a ticket", async () => {
  assert.equal((await startCall(otherCustomer)).status, 403);
  assert.equal((await startCall(otherAgent)).status, 403);
  assert.equal((await startCall(customer, 'TKT-9')).status, 404);
  assert.deepEqual(calls, {});
});

test('a customer has no one to call before an agent is assigned', async () => {
  const res = await startCall(otherCustomer, 'TKT-2');
  assert.equal(res.status, 409);
  assert.deepEqual(calls, {});
});

test('a second call on the same ticket is refused while one is ringing or active', async () => {
  const first = await startCall();
  assert.equal((await startCall(agent)).status, 409);
  await send('POST', `/api/calls/${first.body.id}/accept`, agent);
  const again = await startCall(admin);
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already in progress/);
  assert.equal(Object.keys(calls).length, 1);
});

test("an agent who's already in a call can't be rung on another ticket", async () => {
  await startCall();
  tickets['TKT-2'].assigned_agent_id = 'AGT-1';
  const res = await startCall(otherCustomer, 'TKT-2');
  assert.equal(res.status, 409);
  assert.match(res.body.error, /another call/);
});

test('an unanswered call becomes missed after 30 seconds, and the ticket is free again', async () => {
  const started = await startCall();
  calls[started.body.id].created_at = secondsAgo(RING_SECONDS + 1);

  const poll = await send('GET', `/api/calls/${started.body.id}/signals`, customer);
  assert.equal(poll.status, 200);
  assert.equal(poll.body.call.status, 'missed');
  assert.equal(poll.body.call.end_reason, 'no_answer');

  const accept = await send('POST', `/api/calls/${started.body.id}/accept`, agent);
  assert.equal(accept.status, 409);

  await settle();
  const ended = auditRows.find((r) => r.action === 'call.ended');
  assert.deepEqual(ended.details, { ticket_id: 'TKT-1', status: 'missed', end_reason: 'no_answer', duration_seconds: 0 });

  assert.equal((await startCall()).status, 201);
});

test('only the callee can answer or decline', async () => {
  const { body: call } = await startCall();
  assert.equal((await send('POST', `/api/calls/${call.id}/accept`, customer)).status, 403);
  assert.equal((await send('POST', `/api/calls/${call.id}/decline`, customer)).status, 403);
  assert.equal((await send('POST', `/api/calls/${call.id}/accept`, otherAgent)).status, 403);
  // An admin can open the ticket but isn't on this call.
  assert.equal((await send('POST', `/api/calls/${call.id}/accept`, admin)).status, 403);

  const res = await send('POST', `/api/calls/${call.id}/accept`, agent);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'active');
  await settle();
  assert.ok(auditRows.some((r) => r.action === 'call.answered'));
});

test('declining ends the call and clears its signals', async () => {
  const { body: call } = await startCall();
  await send('POST', `/api/calls/${call.id}/signals`, customer, { kind: 'offer', payload: { sdp: 'v=0' } });
  const res = await send('POST', `/api/calls/${call.id}/decline`, agent);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'declined');
  assert.deepEqual(signals, []);
});

test('signals pass between the two participants only', async () => {
  const { body: call } = await startCall();
  const offer = await send('POST', `/api/calls/${call.id}/signals`, customer, { kind: 'offer', payload: { type: 'offer', sdp: 'v=0' } });
  assert.equal(offer.status, 201);

  const forAgent = await send('GET', `/api/calls/${call.id}/signals?after_id=0`, agent);
  assert.equal(forAgent.status, 200);
  assert.deepEqual(forAgent.body.signals.map((s) => [s.kind, s.payload.sdp]), [['offer', 'v=0']]);

  const forCaller = await send('GET', `/api/calls/${call.id}/signals`, customer);
  assert.deepEqual(forCaller.body.signals, [], "a side doesn't get its own signals back");

  const later = await send('GET', `/api/calls/${call.id}/signals?after_id=${offer.body.id}`, agent);
  assert.deepEqual(later.body.signals, []);

  for (const outsider of [otherCustomer, otherAgent, admin]) {
    assert.equal((await send('GET', `/api/calls/${call.id}/signals`, outsider)).status, 403);
    assert.equal((await send('POST', `/api/calls/${call.id}/signals`, outsider, { kind: 'candidate', payload: {} })).status, 403);
  }
  assert.equal(signals.length, 1);
});

test('an agent taken off the ticket loses the call', async () => {
  const id = await activeCall();
  tickets['TKT-1'].assigned_agent_id = 'AGT-2';
  assert.equal((await send('GET', `/api/calls/${id}/signals`, agent)).status, 403);
  assert.equal((await send('POST', `/api/calls/${id}/end`, agent)).status, 403);
});

test('bad signals are refused', async () => {
  const { body: call } = await startCall();
  assert.equal((await send('POST', `/api/calls/${call.id}/signals`, customer, { kind: 'chat', payload: {} })).status, 400);
  assert.equal((await send('POST', `/api/calls/${call.id}/signals`, customer, { kind: 'offer', payload: 'v=0' })).status, 400);
  const big = { sdp: 'x'.repeat(40 * 1024) };
  assert.equal((await send('POST', `/api/calls/${call.id}/signals`, customer, { kind: 'offer', payload: big })).status, 413);
  assert.equal((await send('GET', `/api/calls/${call.id}/signals?after_id=-1`, customer)).status, 400);
  assert.equal((await send('GET', '/api/calls/abc/signals', customer)).status, 404);
  assert.equal((await send('GET', '/api/calls/999/signals', customer)).status, 404);
});

test('hanging up ends the call, clears signals and records the end', async () => {
  const id = await activeCall();
  await send('POST', `/api/calls/${id}/signals`, agent, { kind: 'answer', payload: { sdp: 'v=0' } });

  const res = await send('POST', `/api/calls/${id}/end`, agent);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ended');
  assert.equal(res.body.end_reason, 'callee_hung_up');
  assert.deepEqual(signals, []);

  // The other side hanging up too is harmless.
  const again = await send('POST', `/api/calls/${id}/end`, customer);
  assert.equal(again.status, 200);
  assert.equal(again.body.end_reason, 'callee_hung_up');

  assert.equal((await send('POST', `/api/calls/${id}/signals`, customer, { kind: 'candidate', payload: {} })).status, 409);

  await settle();
  const ended = auditRows.filter((r) => r.action === 'call.ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].details.status, 'ended');
  assert.equal(typeof ended[0].details.duration_seconds, 'number');
});

test('the caller hanging up while it rings cancels the call; a failed connection is recorded as failed', async () => {
  const { body: first } = await startCall();
  const cancelled = await send('POST', `/api/calls/${first.id}/end`, customer);
  assert.deepEqual([cancelled.body.status, cancelled.body.end_reason], ['ended', 'cancelled']);

  const id = await activeCall();
  const failed = await send('POST', `/api/calls/${id}/end`, customer, { reason: 'failed' });
  assert.deepEqual([failed.body.status, failed.body.end_reason], ['failed', 'connection_failed']);

  assert.equal((await send('POST', `/api/calls/${id}/end`, customer, { reason: 'bored' })).status, 400);
});

test('the notification poll rings the callee only', async () => {
  const { body: call } = await startCall();

  const forAgent = await send('GET', '/api/notifications/messages?after_id=0', agent);
  assert.equal(forAgent.status, 200);
  assert.equal(forAgent.body.incoming_call.id, call.id);
  assert.equal(forAgent.body.incoming_call.ticket_id, 'TKT-1');

  const forCustomer = await send('GET', '/api/notifications/messages', customer);
  assert.equal(forCustomer.body.incoming_call, null);

  calls[call.id].created_at = secondsAgo(RING_SECONDS + 1);
  const later = await send('GET', '/api/notifications/messages?after_id=0', agent);
  assert.equal(later.body.incoming_call, null);
});

test('call starts are rate-limited per account', async () => {
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await startCall()).status);
  assert.equal(statuses[0], 201);
  assert.equal(statuses[10], 429);
  // Another account isn't affected.
  assert.equal((await startCall(admin, 'TKT-3')).status, 201);
});
