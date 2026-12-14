// Voice call setup (#69): starting, answering and ending one-to-one calls
// between a ticket's customer and its assigned agent or an admin, and
// passing the WebRTC connection messages ("signals") between the two
// browsers. The audio itself never touches Docket. See utils/calls.js for
// the call lifecycle and expiry rules.
//
// Mounted at /api, since the routes live under two prefixes:
//   POST /api/tickets/:ticketId/calls       start a call
//   POST /api/calls/:id/accept | decline | end
//   POST /api/calls/:id/signals              { kind, payload }
//   GET  /api/calls/:id/signals?after_id=N
//
// Who can do what: starting a call takes the same ticket access as the chat
// (the customer, the assigned agent, or an admin). Every /calls/:id route
// is for the call's two participants only, and only while they can still
// open the ticket, so an agent taken off a ticket mid-call loses the call.
//
// While a call is active, each browser must keep polling GET .../signals
// (every few seconds is plenty once connected): that's how each side hears
// the other hang up, and a side silent for LOST_SECONDS ends the call.

const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db/connection');
const { requireAuth } = require('../middleware/authenticate');
const { requireTicketAccess, getTicket, canAccessTicket } = require('../middleware/authorize');
const { asyncHandler } = require('../utils/async-handler');
const { recordAuditLog, resolveActorName } = require('../utils/audit');
const { PostgresRateLimitStore } = require('../utils/rate-limit-store');
const {
  LIVE_STATUSES,
  ROLE_TO_PARTY,
  serializeCall,
  sideOf,
  auditCallEnded,
  endCall,
  expireCalls,
  expireTicketCalls
} = require('../utils/calls');

const router = express.Router();

const TICKET_ACCESS = { allowCustomer: true, allowAssignedAgent: true, allowAdmin: true };

// An offer's SDP is a few KB; this leaves plenty of room without letting
// the signals table be used as storage.
const MAX_SIGNAL_BYTES = 32 * 1024;
// Offer, answer and a few dozen ICE candidates per side is normal; a client
// far past this is broken or abusive.
const MAX_SIGNALS_PER_CALL = 300;
const MAX_SIGNALS_PER_POLL = 100;
const SIGNAL_KINDS = ['offer', 'answer', 'candidate'];

// Per account rather than per IP: a call rings someone, so this is about
// one person pestering another, not about a network.
const callStartLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${req.actor.role}:${req.actor.id}`,
  store: new PostgresRateLimitStore({ prefix: 'call-start:' }),
  passOnStoreError: true,
  message: { error: 'Too many calls started. Please wait a few minutes and try again.' }
});

function isLive(call) {
  return LIVE_STATUSES.includes(call.status);
}

// POST /api/tickets/:ticketId/calls
// The callee comes from the ticket, never the request: a customer calls the
// assigned agent; an agent or admin calls the customer.
router.post(
  '/tickets/:ticketId/calls',
  requireAuth(),
  callStartLimiter,
  requireTicketAccess(TICKET_ACCESS),
  asyncHandler(async (req, res) => {
    const ticket = req.ticket;
    const callerType = ROLE_TO_PARTY[req.actor.role];
    let callee;
    if (callerType === 'customer') {
      if (!ticket.assigned_agent_id) {
        return res.status(409).json({ error: 'No agent is assigned to this ticket yet, so there is no one to call.' });
      }
      callee = { type: 'agent', id: ticket.assigned_agent_id };
    } else {
      callee = { type: 'customer', id: ticket.user_id };
    }

    // A call that should already be missed or lost mustn't block this one.
    await expireTicketCalls(ticket.id);

    const busy = await db.query(
      `SELECT ticket_id, caller_type, caller_id, callee_type, callee_id
       FROM call_sessions
       WHERE status = ANY($1::text[])
         AND (ticket_id = $2
              OR (caller_type = $3 AND caller_id = $4) OR (callee_type = $3 AND callee_id = $4)
              OR (caller_type = $5 AND caller_id = $6) OR (callee_type = $5 AND callee_id = $6))`,
      [LIVE_STATUSES, ticket.id, callerType, req.actor.id, callee.type, callee.id]
    );
    if (busy.rows.some((c) => c.ticket_id === ticket.id)) {
      return res.status(409).json({ error: 'A call is already in progress on this ticket.' });
    }
    const involves = (party, id) => (c) =>
      (c.caller_type === party && c.caller_id === id) || (c.callee_type === party && c.callee_id === id);
    if (busy.rows.some(involves(callerType, req.actor.id))) {
      return res.status(409).json({ error: "You're already in another call." });
    }
    if (busy.rows.some(involves(callee.type, callee.id))) {
      return res.status(409).json({ error: 'The person you are calling is in another call. Please try again later.' });
    }

    let call;
    try {
      const inserted = await db.query(
        `INSERT INTO call_sessions (ticket_id, caller_type, caller_id, callee_type, callee_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [ticket.id, callerType, req.actor.id, callee.type, callee.id]
      );
      call = inserted.rows[0];
    } catch (err) {
      // idx_call_sessions_one_live: another start won the race.
      if (err && err.code === '23505') {
        return res.status(409).json({ error: 'A call is already in progress on this ticket.' });
      }
      throw err;
    }

    recordAuditLog({
      actorType: req.actor.role,
      actorId: req.actor.id,
      actorName: await resolveActorName(req.actor),
      action: 'call.started',
      entityType: 'call',
      entityId: String(call.id),
      details: { ticket_id: ticket.id, callee_type: callee.type, callee_id: callee.id }
    });

    res.status(201).json(serializeCall(call, 'caller'));
  })
);

// For every /calls/:id route: brings the call's status up to date, then
// checks the caller is one of its two participants and can still open its
// ticket. Sets req.call and req.side.
function requireCallParticipant() {
  return asyncHandler(async (req, res, next) => {
    const callId = Number(req.params.id);
    if (!Number.isInteger(callId) || callId <= 0) {
      return res.status(404).json({ error: 'call not found' });
    }
    await expireCalls(callId);
    const result = await db.query('SELECT * FROM call_sessions WHERE id = $1', [callId]);
    const call = result.rows[0];
    if (!call) return res.status(404).json({ error: 'call not found' });

    const side = sideOf(call, req.actor);
    if (!side) return res.status(403).json({ error: 'Not authorized for this call' });
    const ticket = await getTicket(call.ticket_id);
    if (!canAccessTicket(req.actor, ticket, TICKET_ACCESS)) {
      return res.status(403).json({ error: 'Not authorized for this call' });
    }

    req.call = call;
    req.side = side;
    next();
  });
}

// POST /api/calls/:id/accept — callee only, while ringing.
router.post('/calls/:id/accept', requireAuth(), requireCallParticipant(), asyncHandler(async (req, res) => {
  if (req.side !== 'callee') {
    return res.status(403).json({ error: 'Only the person being called can answer.' });
  }
  const { rows } = await db.query(
    `UPDATE call_sessions SET status = 'active', answered_at = now(), callee_seen_at = now()
     WHERE id = $1 AND status = 'ringing' RETURNING *`,
    [req.call.id]
  );
  const call = rows[0];
  if (!call) {
    return res.status(409).json({ error: 'This call is no longer ringing.', status: req.call.status });
  }

  recordAuditLog({
    actorType: req.actor.role,
    actorId: req.actor.id,
    actorName: await resolveActorName(req.actor),
    action: 'call.answered',
    entityType: 'call',
    entityId: String(call.id),
    details: { ticket_id: call.ticket_id }
  });

  res.json(serializeCall(call, req.side));
}));

// POST /api/calls/:id/decline — callee only, while ringing.
router.post('/calls/:id/decline', requireAuth(), requireCallParticipant(), asyncHandler(async (req, res) => {
  if (req.side !== 'callee') {
    return res.status(403).json({ error: 'Only the person being called can decline. Use end to cancel a call you started.' });
  }
  const call = await endCall(req.call.id, { status: 'declined', reason: 'declined', fromStatus: 'ringing' });
  if (!call) {
    return res.status(409).json({ error: 'This call is no longer ringing.', status: req.call.status });
  }
  auditCallEnded(call, req.actor, await resolveActorName(req.actor));
  res.json(serializeCall(call, req.side));
}));

// POST /api/calls/:id/end  { reason?: 'failed' }
// Either participant. Hanging up a ringing call cancels it (or, from the
// callee, declines it). reason 'failed' is for when the browsers couldn't
// connect. Ending a call that's already over answers with it unchanged, so
// both sides hanging up at once is fine.
router.post('/calls/:id/end', requireAuth(), requireCallParticipant(), asyncHandler(async (req, res) => {
  const { reason } = req.body || {};
  if (reason !== undefined && reason !== 'failed') {
    return res.status(400).json({ error: "reason must be 'failed' or left out" });
  }
  if (!isLive(req.call)) return res.json(serializeCall(req.call, req.side));

  let outcome;
  if (reason === 'failed') {
    outcome = { status: 'failed', reason: 'connection_failed' };
  } else if (req.call.status === 'ringing') {
    outcome = req.side === 'caller'
      ? { status: 'ended', reason: 'cancelled' }
      : { status: 'declined', reason: 'declined' };
  } else {
    outcome = { status: 'ended', reason: `${req.side}_hung_up` };
  }

  const call = await endCall(req.call.id, outcome);
  if (!call) {
    // Ended by the other side (or expired) between our read and now.
    const latest = await db.query('SELECT * FROM call_sessions WHERE id = $1', [req.call.id]);
    return res.json(serializeCall(latest.rows[0], req.side));
  }
  auditCallEnded(call, req.actor, await resolveActorName(req.actor));
  res.json(serializeCall(call, req.side));
}));

// POST /api/calls/:id/signals  { kind: 'offer'|'answer'|'candidate', payload: {...} }
// The payload is passed to the other browser as-is; Docket never reads it.
router.post('/calls/:id/signals', requireAuth(), requireCallParticipant(), asyncHandler(async (req, res) => {
  const { kind, payload } = req.body || {};
  if (!SIGNAL_KINDS.includes(kind)) {
    return res.status(400).json({ error: `kind must be one of ${SIGNAL_KINDS.join(', ')}` });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'payload must be an object' });
  }
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > MAX_SIGNAL_BYTES) {
    return res.status(413).json({ error: 'signal payload is too large' });
  }
  if (!isLive(req.call)) {
    return res.status(409).json({ error: 'This call has ended.', status: req.call.status });
  }

  // The count check and insert are one statement, so a burst can't slip
  // past the cap between them.
  const { rows } = await db.query(
    `INSERT INTO call_signals (call_id, from_side, kind, payload)
     SELECT $1::int, $2::text, $3::text, $4::jsonb
     WHERE (SELECT COUNT(*) FROM call_signals WHERE call_id = $1) < $5
     RETURNING id`,
    [req.call.id, req.side, kind, json, MAX_SIGNALS_PER_CALL]
  );
  if (!rows.length) {
    return res.status(429).json({ error: 'Too many signals for this call.' });
  }
  await db.query(`UPDATE call_sessions SET ${req.side}_seen_at = now() WHERE id = $1`, [req.call.id]);
  res.status(201).json({ id: rows[0].id });
}));

// GET /api/calls/:id/signals?after_id=N
// The other side's signals newer than after_id, plus the call itself so the
// client sees an answer, decline or hang-up on the same poll. Polling also
// tells the server this side is still there.
router.get('/calls/:id/signals', requireAuth(), requireCallParticipant(), asyncHandler(async (req, res) => {
  const afterId = req.query.after_id === undefined ? 0 : Number(req.query.after_id);
  if (!Number.isInteger(afterId) || afterId < 0) {
    return res.status(400).json({ error: 'after_id must be a whole number' });
  }

  if (!isLive(req.call)) {
    return res.json({ call: serializeCall(req.call, req.side), signals: [] });
  }

  await db.query(`UPDATE call_sessions SET ${req.side}_seen_at = now() WHERE id = $1`, [req.call.id]);
  const otherSide = req.side === 'caller' ? 'callee' : 'caller';
  const { rows } = await db.query(
    `SELECT id, kind, payload, created_at FROM call_signals
     WHERE call_id = $1 AND from_side = $2 AND id > $3
     ORDER BY id ASC LIMIT ${MAX_SIGNALS_PER_POLL}`,
    [req.call.id, otherSide, afterId]
  );
  res.json({ call: serializeCall(req.call, req.side), signals: rows });
}));

module.exports = router;
