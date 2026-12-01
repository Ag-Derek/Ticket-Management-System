import { API_BASE } from './config.js';
import { authHeaders } from './session.js';

// ---- Ticket comments (phase 1D-v) ----
// Public messages, reassignment notes, escalation notes, and resolution
// notes now live server-side in `ticket_comments` via GET/POST
// /api/tickets/:id/comments, replacing the old `docketChat:<id>`
// localStorage thread. That thread never left the browser that wrote it —
// an agent on a different machine than the one a customer used could never
// see their messages, and vice versa. Routing everything through the API
// means every viewer of a ticket (customer, any agent, any admin) now sees
// the same conversation.

// The API returns SQLite's `datetime('now')` as "YYYY-MM-DD HH:MM:SS" (UTC,
// no 'T' separator, no zone) — coerce it into something `Date` parses
// correctly before formatting, the same h:mm AM/PM format the old chat used.
function formatCommentTime(raw) {
  // The API now returns real ISO-8601 timestamps (Postgres timestamptz,
  // JSON-serialized) — parses directly, no reformatting needed.
  var d = new Date(String(raw || ''));
  if (isNaN(d.getTime())) return '';
  var h = d.getHours(); var m = d.getMinutes();
  var ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return h + ':' + (m < 10 ? '0' : '') + m + ' ' + ampm;
}

// Bridges a `ticket_comments` row into the shape the chat thread (and the
// internal-note callers below) already render: `from`/`name` line up with
// author_type/author_name, and author_type's values ('customer'/'agent'/
// 'admin') already match the chat page's own `chatRole` values 1:1.
function normalizeComment(c) {
  return {
    id: c.id,
    from: c.author_type,
    name: c.author_name,
    text: c.body,
    time: formatCommentTime(c.created_at),
    visibility: c.visibility,
    files: Array.isArray(c.files) ? c.files : []
  };
}

// GET /api/tickets/:id/comments — fetched without a `visibility` filter so
// agent/admin viewers get both public and internal comments in one call;
// the chat thread itself filters internal notes out for the customer role,
// same as before.
export function fetchComments(ticketId, onDone, onError) {
  fetch(API_BASE + '/api/tickets/' + encodeURIComponent(ticketId) + '/comments', { headers: authHeaders() })
    .then(function (response) {
      if (!response.ok) {
        var err = new Error('Unable to load messages.');
        err.status = response.status;
        throw err;
      }
      return response.json();
    })
    .then(function (rows) { onDone(rows.map(normalizeComment)); })
    .catch(function (err) {
      console.error('Comment load error:', err);
      if (onError) onError(err);
    });
}

// POST /api/tickets/:id/comments. `visibility` defaults to 'public'
// server-side; the server also rejects an internal comment authored by a
// customer, matching the chat composer's own toggle being agent/admin-only.
export function postComment(ticketId, authorType, authorName, text, visibility, files, onDone, onError) {
  fetch(API_BASE + '/api/tickets/' + encodeURIComponent(ticketId) + '/comments', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
    body: JSON.stringify({
      author_type: authorType,
      author_name: authorName,
      visibility: visibility || 'public',
      body: text || '',
      files: files && files.length ? files : undefined
    })
  })
    .then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || 'Unable to send that message.');
        return data;
      });
    })
    .then(function (row) { onDone(normalizeComment(row)); })
    .catch(function (err) {
      console.error('Comment post error:', err);
      if (onError) onError(err);
    });
}

// Shorthand for the system notes the reassign/escalate/resolve/assign
// flows leave behind — same internal visibility the chat's own toggle
// uses, just posted directly instead of typed into the composer. Best
// effort: the underlying assignment/status change has already succeeded
// by the time this is called, so a note failure is logged, not surfaced,
// rather than rolling back or blocking on it.
export function postInternalNote(ticketId, authorType, authorName, text) {
  postComment(ticketId, authorType, authorName, text, 'internal', null, function () {}, function (err) {
    console.error('Internal note error:', err);
  });
}
