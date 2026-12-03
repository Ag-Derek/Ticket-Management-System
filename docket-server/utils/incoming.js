// Which tickets need an admin to route them, for the admin console's Incoming
// tab (GET /api/tickets/incoming). Conditions read tickets as alias `t`.
//
// - Created with no assignee: new, or sent back to Unassigned.
// - Escalated and not yet re-routed: an escalated ticket keeps the escalating
//   agent as its assignee, so awaiting_admin_since (set on escalation,
//   cleared by PATCH /:id/assign) is what says it is still waiting.
// Resolved and Closed tickets never match either branch.
const INCOMING_WHERE = `WHERE ((t.status = 'Created' AND t.assigned_agent_id IS NULL)
  OR (t.status = 'Escalated' AND t.awaiting_admin_since IS NOT NULL))`;

// Why each ticket is listed; the client turns this into the row's label.
const INCOMING_REASON_SQL = "CASE WHEN t.status = 'Escalated' THEN 'escalated' ELSE 'unassigned' END";

// created_at covers a ticket written before awaiting_admin_since existed.
const WAITING_SINCE_SQL = 'COALESCE(t.awaiting_admin_since, t.created_at)';

// Critical first, then longest waiting; t.id breaks ties so the order is stable.
const PRIORITY_RANK_SQL = `CASE t.priority WHEN 'Critical' THEN 0 WHEN 'High' THEN 1
  WHEN 'Medium' THEN 2 WHEN 'Low' THEN 3 ELSE 4 END`;
const INCOMING_ORDER_SQL = `ORDER BY ${PRIORITY_RANK_SQL}, ${WAITING_SINCE_SQL} ASC, t.id ASC`;

module.exports = { INCOMING_WHERE, INCOMING_REASON_SQL, WAITING_SINCE_SQL, INCOMING_ORDER_SQL };
