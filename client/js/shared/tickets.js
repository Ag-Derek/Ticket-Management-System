import { API_BASE, escapeHtml } from './config.js';
import { authHeaders } from './session.js';
import { loadAgents, refreshAgentDirectory } from './agents.js';

// ---- Ticket data access (phase 1D-i) ----
// Tickets now come from the API instead of the `docketTickets` localStorage
// array. Server rows are snake_case and reference the requester/assignee by
// id, while every render function in this file was written against the old
// client-side shape — normalizeTicket() bridges the two, so nothing
// downstream of it needed rewriting.
//
// Two things the API doesn't return yet, each noted at its use site below:
//   - creation-time attachment filenames (only attachment_count comes back)
//   - who escalated / who resolved (only the target and the text)
// The requester's email now comes back on the ticket row itself
// (requester_email, via tickets.js's LEFT JOIN to users) so there's no
// need to fetch the whole users table just to reconstruct it client-side.

// normalizeTicket() reads the agent cache, so it has to be warm before any
// ticket is mapped. A failed directory load is non-fatal — tickets still
// render, just with an id where a name would be — so the callback still runs.
export function withDirectories(onReady) {
  refreshAgentDirectory(onReady, onReady);
}

export function agentNameForId(id) {
  if (!id) return null;
  var match = loadAgents().filter(function (a) { return a.id === id; })[0];
  return match ? match.name : id;
}

export function normalizeTicket(row) {
  return {
    id: row.id,
    subject: row.subject,
    description: row.description,
    category: row.category,
    priority: row.priority,
    service: row.affected_service || '',
    team: row.assigned_team,
    sla: row.sla_summary,
    files: row.attachment_count || 0,
    // Only the count comes back from the API, not the filenames, so the
    // attachment *chips* stay hidden even when the count is non-zero. The
    // `Array.isArray` check means they light up on their own if tickets.js
    // later starts returning an `attachments` array.
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    userId: row.user_id,
    email: row.requester_email || row.user_id,
    status: row.status,
    assignedAgentId: row.assigned_agent_id || null,
    assignedAgent: agentNameForId(row.assigned_agent_id),
    suggestedAgentId: row.suggested_agent_id || null,
    suggestedAgent: agentNameForId(row.suggested_agent_id),
    createdAt: row.created_at,
    // `by` is blank because the API records what was written, not who wrote
    // it; the render sites below omit the attribution when it's empty.
    resolutionSummary: row.resolution_summary ? { text: row.resolution_summary, by: '' } : null,
    escalation: row.escalated_to ? { to: row.escalated_to, reason: row.escalation_reason || '', by: '' } : null,
    csat: row.csat_rating != null ? { score: row.csat_rating, comment: row.csat_comment || '' } : null,
    // SLA clock — the server sets these; see docket-server/utils/sla.js.
    resolutionDueAt: row.resolution_due_at || null,
    resolvedAt: row.resolved_at || null,
    slaPausedAt: row.sla_paused_at || null,
    // Admin only: set while the ticket waits for an admin to route it (see
    // docket-server/utils/incoming.js). The Incoming tab's rows also carry
    // why they're listed and when the wait started.
    awaitingAdminSince: row.awaiting_admin_since || null,
    incomingReason: row.incoming_reason || null,
    waitingSince: row.waiting_since || null,
    // Sent back with assign/status updates so the server can refuse one
    // based on a stale copy (see rejectStaleTicket in routes/tickets.js).
    version: row.version
  };
}

// What the agent/admin queue polls compare to decide whether a ticket
// changed enough to re-render. The version keeps each ticket's copy current
// even for changes that leave status and assignee alone.
export function ticketSignature(t) {
  return t.status + '|' + (t.assignedAgent || '') + '|' + t.version;
}

// Reads a ticket update response. A 409 means the ticket changed since it
// was loaded: the error carries the server's current copy as `latest` so the
// caller can show it in place of the stale one.
function readTicketUpdate(response, fallbackMessage) {
  return response.json().then(function (data) {
    if (response.status === 409) {
      var conflict = new Error(data.error || 'This ticket has changed.');
      if (data.ticket) conflict.latest = normalizeTicket(data.ticket);
      throw conflict;
    }
    if (!response.ok) throw new Error(data.error || fallbackMessage);
    return data;
  });
}

// ---- SLA tracking ----
// The server stores absolute due times and pauses/resumes the resolution
// clock (docket-server/utils/sla.js); this only compares them to the
// current time. The clock comes back as one of:
//   met | breached   — final outcome
//   pending          — running, plenty of time left
//   due-soon         — running, under a quarter of the window left
//   paused           — waiting on the customer
// or null for a ticket with no SLA data.
var SLA_DUE_SOON_FRACTION = 0.25;

function slaTime(v) { return v ? new Date(v).getTime() : null; }

function runningClock(due, start, now) {
  if (now > due) return 'breached';
  return (due - now) < (due - start) * SLA_DUE_SOON_FRACTION ? 'due-soon' : 'pending';
}

function slaInfo(t, now) {
  now = now || Date.now();
  var created = slaTime(t.createdAt);
  var resolutionDue = slaTime(t.resolutionDueAt);
  var info = { resolution: null, resolutionDue: null };

  if (resolutionDue) {
    var resolved = slaTime(t.resolvedAt);
    var paused = slaTime(t.slaPausedAt);
    // While paused, the due time slides forward with the clock, so the
    // ticket can't breach while it's waiting on the customer.
    var effectiveDue = paused ? resolutionDue + (now - paused) : resolutionDue;
    info.resolutionDue = effectiveDue;
    if (resolved && (t.status === 'Resolved' || t.status === 'Closed')) {
      info.resolution = resolved <= resolutionDue ? 'met' : 'breached';
    } else if (now > effectiveDue) {
      info.resolution = 'breached';
    } else {
      info.resolution = paused ? 'paused' : runningClock(effectiveDue, created, now);
    }
  }
  return info;
}

// A length of time as "45m", "2h 5m" or "3d 4h".
export function fmtDuration(ms) {
  var mins = Math.round(Math.abs(ms) / 60000);
  if (mins < 60) return mins + 'm';
  if (mins < 24 * 60) return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
  return Math.floor(mins / 1440) + 'd ' + Math.floor((mins % 1440) / 60) + 'h';
}

// "in 2h 5m" / "3d 4h ago" relative to now.
export function fmtSlaRelative(ms, now) {
  var diff = ms - now;
  var text = fmtDuration(diff);
  return diff >= 0 ? 'in ' + text : text + ' ago';
}

// The single most urgent SLA warning for an open ticket, for its queue
// row and the "SLA breached" stat: { level: 'breached'|'due-soon', text },
// or null when nothing needs attention.
export function slaAlert(t, now) {
  if (t.status === 'Resolved' || t.status === 'Closed') return null;
  now = now || Date.now();
  var s = slaInfo(t, now);
  if (s.resolution === 'breached') return { level: 'breached', text: 'SLA breached' };
  if (s.resolution === 'due-soon') return { level: 'due-soon', text: 'Due ' + fmtSlaRelative(s.resolutionDue, now) };
  return null;
}

export function slaAlertChipHtml(t, now) {
  var alertInfo = slaAlert(t, now);
  if (!alertInfo) return '';
  return '<span class="history-chip sla-chip sla-' + alertInfo.level + '">' + escapeHtml(alertInfo.text) + '</span>';
}

// Fills a ticket detail's SLA box: the target, then the clock's state.
export function renderSlaBox(el, t) {
  if (!el) return;
  var now = Date.now();
  var s = slaInfo(t, now);
  if (!s.resolution) { el.textContent = t.sla || '—'; return; }

  function line(label, state, due) {
    var text;
    if (state === 'met') text = 'met';
    else if (state === 'breached') text = 'breached' + (due && t.status !== 'Resolved' && t.status !== 'Closed' ? ' (due ' + fmtSlaRelative(due, now) + ')' : '');
    else if (state === 'paused') text = 'paused, waiting on customer';
    else text = 'due ' + fmtSlaRelative(due, now);
    return '<span class="sla-line sla-' + (state || 'pending') + '">' + label + ': ' + escapeHtml(text) + '</span>';
  }

  el.innerHTML =
    '<span class="sla-targets">' + escapeHtml(t.sla || '') + '</span>' +
    line('Resolution', s.resolution, s.resolutionDue);
}

// PATCH /api/tickets/:id/assign — pass a falsy agentId to send the ticket
// back to the pool. The server owns the status side-effects here (claiming a
// Created ticket makes it Assigned; unassigning anything that isn't
// Resolved/Closed drops it back to Created), so the handlers below no longer
// repeat that logic client-side — they render whatever comes back.
export function assignTicket(t, agentId, onDone, onError) {
  fetch(API_BASE + '/api/tickets/' + encodeURIComponent(t.id) + '/assign', {
    method: 'PATCH',
    headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
    body: JSON.stringify({ assigned_agent_id: agentId || null, version: t.version })
  })
    .then(function (response) { return readTicketUpdate(response, 'Unable to update the assignment.'); })
    .then(function (row) { onDone(normalizeTicket(row)); })
    .catch(function (err) {
      console.error('Assign error:', err);
      if (onError) onError(err);
    });
}

// PATCH /api/tickets/:id/status — body is whatever tickets.js's /status
// route expects for the move being made: { status } for a plain transition,
// plus resolution_summary for Resolved or escalated_to/escalation_reason
// for Escalated. Same shape as assignTicket(): the server is the source of
// truth for the resulting row, so callers render whatever comes back
// instead of trusting their own local mutation.
export function changeTicketStatus(t, body, onDone, onError) {
  fetch(API_BASE + '/api/tickets/' + encodeURIComponent(t.id) + '/status', {
    method: 'PATCH',
    headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
    body: JSON.stringify(Object.assign({}, body, { version: t.version }))
  })
    .then(function (response) { return readTicketUpdate(response, 'Unable to update the ticket status.'); })
    .then(function (row) { onDone(normalizeTicket(row)); })
    .catch(function (err) {
      console.error('Status change error:', err);
      if (onError) onError(err);
    });
}

// PATCH /api/tickets/:id/csat — same pattern as assignTicket()/
// changeTicketStatus(): the server is the source of truth, so the caller
// renders whatever row comes back instead of trusting its own local `t.csat`.
export function submitCsat(ticketId, rating, comment, onDone, onError) {
  fetch(API_BASE + '/api/tickets/' + encodeURIComponent(ticketId) + '/csat', {
    method: 'PATCH',
    headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
    body: JSON.stringify({ csat_rating: rating, csat_comment: comment || null })
  })
    .then(function (response) { return readTicketUpdate(response, 'Unable to submit feedback.'); })
    .then(function (row) { onDone(normalizeTicket(row)); })
    .catch(function (err) {
      console.error('CSAT submit error:', err);
      if (onError) onError(err);
    });
}

// Swap a server-updated ticket into an in-memory list, in place.
export function replaceTicketIn(list, updated) {
  var idx = list.findIndex(function (x) { return x.id === updated.id; });
  if (idx !== -1) list[idx] = updated;
  return list;
}

// The inline assign/reassign panels only had field-level `.err` slots, with
// nothing for a failed request, so the error element is created on first use.
export function showPanelError(panel, message) {
  if (!panel) return;
  var box = panel.querySelector('.panel-error');
  if (!box) {
    box = document.createElement('p');
    box.className = 'err panel-error';
    box.style.display = 'block';
    box.style.marginBottom = '12px';
    panel.insertBefore(box, panel.firstChild);
  }
  box.textContent = message;
}

export function clearPanelError(panel) {
  if (!panel) return;
  var box = panel.querySelector('.panel-error');
  if (box) box.remove();
}

// The agent and admin queues load this many tickets at a time.
export var QUEUE_PAGE_SIZE = 50;

// GET /api/tickets, optionally filtered — e.g. { user_id: 'USR-000001' } for
// the customer portal, or { limit, offset, search, status, ... } for one
// page of the agent/admin queues. onDone gets the rows and the total number
// of matching tickets (X-Total-Count when paging, else the row count).
export function fetchTickets(query, onDone, onError) {
  var qs = '';
  if (query) {
    var parts = [];
    Object.keys(query).forEach(function (k) {
      if (query[k] || query[k] === 0) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(query[k]));
    });
    if (parts.length) qs = '?' + parts.join('&');
  }
  fetch(API_BASE + '/api/tickets' + qs, { headers: authHeaders() })
    .then(function (response) {
      if (!response.ok) {
        var err = new Error('Unable to load tickets.');
        err.status = response.status;
        throw err;
      }
      var totalHeader = response.headers.get('X-Total-Count');
      return response.json().then(function (rows) {
        return { rows: rows, total: totalHeader !== null ? Number(totalHeader) : rows.length };
      });
    })
    .then(function (page) { onDone(page.rows.map(normalizeTicket), page.total); })
    .catch(function (err) {
      console.error('Ticket load error:', err);
      if (onError) onError(err);
    });
}

// GET /api/tickets/incoming — the admin's Incoming tab. onDone gets the
// tickets that need routing, most urgent first, and the counts over all of
// them: { total, unassigned, escalated, oldest_waiting_since }.
export function fetchIncomingTickets(onDone, onError) {
  fetch(API_BASE + '/api/tickets/incoming', { headers: authHeaders() })
    .then(function (response) {
      if (!response.ok) {
        var err = new Error('Unable to load incoming tickets.');
        err.status = response.status;
        throw err;
      }
      return response.json();
    })
    .then(function (data) { onDone(data.tickets.map(normalizeTicket), data.counts); })
    .catch(function (err) {
      console.error('Incoming load error:', err);
      if (onError) onError(err);
    });
}

// GET /api/tickets/:id — the queues use it for a selected ticket that isn't
// on the page they have loaded. onError gets the HTTP status, so a 404 (or
// 403, once it's no longer the agent's) can drop the selection.
export function fetchTicketById(id, onDone, onError) {
  fetch(API_BASE + '/api/tickets/' + encodeURIComponent(id), { headers: authHeaders() })
    .then(function (response) {
      if (!response.ok) {
        var err = new Error('Unable to load the ticket.');
        err.status = response.status;
        throw err;
      }
      return response.json();
    })
    .then(function (row) { onDone(normalizeTicket(row)); })
    .catch(function (err) {
      console.error('Ticket load error:', err);
      if (onError) onError(err);
    });
}

// GET /api/tickets/stats — the queue stat cards, counted over every ticket
// the signed-in agent/admin can see rather than the loaded page.
export function fetchTicketStats(onDone) {
  fetch(API_BASE + '/api/tickets/stats', { headers: authHeaders() })
    .then(function (response) {
      if (!response.ok) throw new Error('Unable to load ticket stats (' + response.status + ').');
      return response.json();
    })
    .then(onDone)
    .catch(function (err) { console.error('Ticket stats error:', err); });
}

// Calls fn once input has paused for `ms` — for the queue search boxes,
// so each keystroke doesn't become a request.
export function debounce(fn, ms) {
  var timer = null;
  return function () {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

// Fills a queue's page controls ("1–50 of 312", Previous/Next) and wires
// the buttons on first use. onPage(offset) loads another page.
export function renderQueuePager(el, offset, count, total, onPage) {
  if (!el) return;
  if (!el.dataset.wired) {
    el.innerHTML =
      '<button class="btn-ghost btn-small queue-pager-prev" type="button">← Previous</button>' +
      '<span class="queue-pager-range" aria-live="polite"></span>' +
      '<button class="btn-ghost btn-small queue-pager-next" type="button">Next →</button>';
    el.dataset.wired = '1';
    el.querySelector('.queue-pager-prev').addEventListener('click', function () {
      onPage(Math.max(0, Number(el.dataset.offset) - QUEUE_PAGE_SIZE));
    });
    el.querySelector('.queue-pager-next').addEventListener('click', function () {
      onPage(Number(el.dataset.offset) + QUEUE_PAGE_SIZE);
    });
  }
  el.dataset.offset = String(offset);
  el.style.display = total > QUEUE_PAGE_SIZE ? '' : 'none';
  el.querySelector('.queue-pager-range').textContent = count
    ? (offset + 1) + '–' + (offset + count) + ' of ' + total
    : '0 of ' + total;
  el.querySelector('.queue-pager-prev').disabled = offset === 0;
  el.querySelector('.queue-pager-next').disabled = offset + count >= total;
}

// Retries a failed fetchTickets() with backoff before finally calling
// onError — used for the agent/admin queues' initial load, where a Render
// free-tier cold start can make the very first request time out even
// though the API is otherwise fine. Without this, that timeout renders
// exactly like a genuinely empty queue (see showAgentQueueState/
// showAdminQueueState and their separate `failed` state, which this feeds).
export function fetchTicketsWithRetry(query, onDone, onError, attempt) {
  attempt = attempt || 0;
  var delays = [2000, 5000]; // wait 2s, then 5s, before giving up
  fetchTickets(query, onDone, function (err) {
    // A 401 (expired/missing token) will never succeed on retry — only
    // retry for a transient failure (e.g. a Render cold start).
    if (err.status !== 401 && attempt < delays.length) {
      setTimeout(function () {
        fetchTicketsWithRetry(query, onDone, onError, attempt + 1);
      }, delays[attempt]);
    } else if (onError) {
      onError(err);
    }
  });
}
