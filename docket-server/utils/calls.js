// Voice call lifecycle (#69), shared by routes/calls.js, the notification
// poll and the background sweep started by server.js.
//
// A call starts 'ringing'. The callee accepts it ('active') or declines it
// ('declined'); either side can end it ('ended', or 'failed' when the
// browsers couldn't connect). Nobody answering within RING_SECONDS makes it
// 'missed'. An active call whose browsers stop polling for LOST_SECONDS is
// ended too, so a closed tab can't leave a ticket blocked by a call that's
// still "active". Once a call is over its signals are deleted, in the same
// statement that ends it.
//
// Expiry runs in two places: lazily, at the start of every call request (so
// what a caller sees is always current), and every SWEEP_INTERVAL_MS in the
// background (so an abandoned call still gets its audit entry).

const db = require('../db/connection');
const { recordAuditLog } = require('./audit');

const RING_SECONDS = 30;
const LOST_SECONDS = 45;
const SWEEP_INTERVAL_MS = 15 * 1000;
const LIVE_STATUSES = ['ringing', 'active'];

// The auth layer's role names, mapped to the call (and chat) party names.
const ROLE_TO_PARTY = { user: 'customer', agent: 'agent', admin: 'admin' };

// What a participant gets back about a call. The seen_at columns are
// bookkeeping and stay on the server.
function serializeCall(call, side) {
  return {
    id: call.id,
    ticket_id: call.ticket_id,
    caller_type: call.caller_type,
    caller_id: call.caller_id,
    callee_type: call.callee_type,
    callee_id: call.callee_id,
    status: call.status,
    created_at: call.created_at,
    answered_at: call.answered_at,
    ended_at: call.ended_at,
    end_reason: call.end_reason,
    ...(side ? { side } : {})
  };
}

// 'caller', 'callee', or null when the actor isn't part of this call.
function sideOf(call, actor) {
  const party = ROLE_TO_PARTY[actor.role];
  if (call.caller_type === party && call.caller_id === actor.id) return 'caller';
  if (call.callee_type === party && call.callee_id === actor.id) return 'callee';
  return null;
}

function durationSeconds(call) {
  if (!call.answered_at || !call.ended_at) return 0;
  return Math.max(0, Math.round((new Date(call.ended_at) - new Date(call.answered_at)) / 1000));
}

// One call.ended entry. actor is req.actor, or omitted for the system.
function auditCallEnded(call, actor, actorName) {
  return recordAuditLog({
    actorType: actor ? actor.role : 'system',
    actorId: actor ? actor.id : null,
    actorName: actor ? actorName : null,
    action: 'call.ended',
    entityType: 'call',
    entityId: String(call.id),
    details: {
      ticket_id: call.ticket_id,
      status: call.status,
      end_reason: call.end_reason,
      duration_seconds: durationSeconds(call)
    }
  });
}

// Ends one live call and deletes its signals, in one statement. Returns the
// ended row, or null if the call was no longer ringing or active (someone
// else ended it first).
async function endCall(callId, { status, reason, fromStatus }, runner = db) {
  const { rows } = await runner.query(
    `WITH ended AS (
       UPDATE call_sessions
       SET status = $2, end_reason = $3, ended_at = now()
       WHERE id = $1 AND status = ANY($4::text[])
       RETURNING *
     ), cleared AS (
       DELETE FROM call_signals s USING ended e WHERE s.call_id = e.id
     )
     SELECT * FROM ended`,
    [callId, status, reason, fromStatus ? [fromStatus] : LIVE_STATUSES]
  );
  return rows[0] || null;
}

// Marks unanswered calls missed and abandoned active calls ended, deletes
// their signals, and audits each. Pass callId to only look at that call
// (what the routes do); omit it to sweep every call.
async function expireCalls(callId = null, runner = db) {
  const { rows } = await runner.query(
    `WITH expired AS (
       UPDATE call_sessions
       SET status     = CASE WHEN status = 'ringing' THEN 'missed' ELSE 'ended' END,
           end_reason = CASE WHEN status = 'ringing' THEN 'no_answer' ELSE 'connection_lost' END,
           ended_at   = now()
       WHERE ($1::int IS NULL OR id = $1)
         AND (   (status = 'ringing' AND created_at < now() - make_interval(secs => $2))
              OR (status = 'active'  AND LEAST(caller_seen_at, callee_seen_at) < now() - make_interval(secs => $3)))
       RETURNING *
     ), cleared AS (
       DELETE FROM call_signals s USING expired e WHERE s.call_id = e.id
     )
     SELECT * FROM expired`,
    [callId, RING_SECONDS, LOST_SECONDS]
  );
  for (const call of rows) await auditCallEnded(call);
  return rows;
}

// Same as expireCalls, but for every call on one ticket: run before
// starting a call, so a stale ringing call doesn't block a new one.
async function expireTicketCalls(ticketId, runner = db) {
  const { rows } = await runner.query(
    `SELECT id FROM call_sessions WHERE ticket_id = $1 AND status = ANY($2::text[])`,
    [ticketId, LIVE_STATUSES]
  );
  for (const { id } of rows) await expireCalls(id, runner);
}

// The newest call ringing for this actor, for the notification poll, or
// null. Only calls still within the ring window, and only on tickets the
// callee can still open (an agent unassigned since the ring doesn't see it).
async function incomingCall(actor, runner = db) {
  const party = ROLE_TO_PARTY[actor.role];
  if (!party) return null;
  const { rows } = await runner.query(
    `SELECT cs.id, cs.ticket_id, t.subject, cs.caller_type, cs.created_at,
            CASE cs.caller_type
              WHEN 'customer' THEN (SELECT full_name FROM users  WHERE id = cs.caller_id)
              WHEN 'agent'    THEN (SELECT full_name FROM agents WHERE id = cs.caller_id)
              ELSE                 (SELECT full_name FROM admins WHERE id = cs.caller_id)
            END AS caller_name
     FROM call_sessions cs
     JOIN tickets t ON t.id = cs.ticket_id
     WHERE cs.callee_type = $1 AND cs.callee_id = $2
       AND cs.status = 'ringing'
       AND cs.created_at > now() - make_interval(secs => $3)
       AND (   cs.callee_type = 'admin'
            OR (cs.callee_type = 'agent'    AND t.assigned_agent_id = cs.callee_id)
            OR (cs.callee_type = 'customer' AND t.user_id = cs.callee_id))
     ORDER BY cs.id DESC
     LIMIT 1`,
    [party, actor.id, RING_SECONDS]
  );
  return rows[0] || null;
}

// Started by server.js once the database is set up. unref() so it never
// keeps the process alive on its own.
function startCallSweeper() {
  const tick = () => expireCalls()
    .catch((err) => console.error('[calls] expiry sweep failed:', err));
  setInterval(tick, SWEEP_INTERVAL_MS).unref();
}

module.exports = {
  RING_SECONDS,
  LOST_SECONDS,
  LIVE_STATUSES,
  ROLE_TO_PARTY,
  serializeCall,
  sideOf,
  durationSeconds,
  auditCallEnded,
  endCall,
  expireCalls,
  expireTicketCalls,
  incomingCall,
  startCallSweeper
};
