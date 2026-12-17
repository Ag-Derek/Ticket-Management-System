import { API_BASE } from './config.js';
import { readSession } from './session.js';
import { handleIncomingCall } from './calls.js';

// ---- Unread badges (WhatsApp-style) ----
// The notification poll below gets { total, tickets: { id: n } } back with
// every response (customers and assigned agents only — see
// utils/unread.js). applyUnreadBadges() paints it onto whatever is on the
// page: a count bubble on each ticket row (rows already carry
// data-ticket-id) and on the "Message support" / "Message customer"
// button, plus "(3) " in the tab title. The queue renderers call it after
// each re-render so the badges survive the 4s refresh.
var unreadState = { total: 0, tickets: {} };

// The current page's file name, e.g. 'ticket-chat.html'. Vercel serves
// clean URLs (/ticket-chat, see client/vercel.json), so add .html back.
function currentPage() {
  return window.location.pathname.split('/').pop().replace(/\.html$/, '') + '.html';
}

var unreadOpenChatTicket = currentPage() === 'ticket-chat.html'
  ? new URLSearchParams(window.location.search).get('ticket')
  : null;
var baseDocumentTitle = document.title;

function setUnreadBadge(container, n, prepend) {
  if (!container) return;
  var badge = container.querySelector(':scope > .unread-badge');
  if (!n) { if (badge) badge.remove(); return; }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'unread-badge';
    if (prepend) container.insertBefore(badge, container.firstChild);
    else container.appendChild(badge);
  }
  badge.textContent = n > 99 ? '99+' : String(n);
  badge.setAttribute('aria-label', n + ' unread message' + (n === 1 ? '' : 's'));
}

export function applyUnreadBadges() {
  var counts = unreadState.tickets || {};
  document.querySelectorAll('.history-row[data-ticket-id]').forEach(function (row) {
    var n = counts[row.dataset.ticketId] || 0;
    row.classList.toggle('has-unread', n > 0);
    setUnreadBadge(row.querySelector('.history-meta') || row, n, true);
  });
  ['messageAgentBtn', 'messageCustomerBtn'].forEach(function (id) {
    var btn = document.getElementById(id);
    if (!btn) return;
    var href = btn.getAttribute('href') || '';
    var match = href.match(/[?&]ticket=([^&]+)/);
    setUnreadBadge(btn, match ? counts[decodeURIComponent(match[1])] || 0 : 0, false);
  });
  // The conversation open in the chat page is being read right now.
  var total = unreadState.total - (unreadOpenChatTicket ? counts[unreadOpenChatTicket] || 0 : 0);
  document.title = total > 0 ? '(' + (total > 99 ? '99+' : total) + ') ' + baseDocumentTitle : baseDocumentTitle;
}

// ---- New-message pop-ups (customer portal, agent/admin consoles, chat) ----
// Polls GET /api/notifications/messages for messages someone else posted
// on a ticket this actor can see, and shows each as a toast linking to
// that ticket's conversation. The cursor (last message id seen) lives in
// localStorage per actor, so moving between the dashboard and the chat
// page neither replays old messages nor drops ones that arrived in between.
export function startMessageNotifier() {
  var page = currentPage();
  var role = null; // 'customer' | 'agent' | 'admin' — the ticket-chat.html role values
  if (page === 'portal.html' || page === 'ticket.html') role = 'customer';
  else if (page === 'agent-dashboard.html') role = 'agent';
  else if (page === 'admin-dashboard.html') role = 'admin';
  else if (page === 'ticket-chat.html') {
    var r = new URLSearchParams(window.location.search).get('role');
    role = r === 'agent' || r === 'admin' ? r : 'customer';
  }
  if (!role) return;

  // Read this page's own session rather than currentActor(), so testing
  // several roles in one browser doesn't notify the wrong one.
  var actor = null;
  if (role === 'agent') actor = readSession('docketAgent');
  else if (role === 'admin') actor = readSession('docketAdmin');
  else { try { actor = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { actor = null; } }
  if (!actor || !actor.token) return;

  // The chat page already shows new messages for its own ticket live.
  var openChatTicket = page === 'ticket-chat.html' ? new URLSearchParams(window.location.search).get('ticket') : null;
  var cursorKey = 'docketMsgCursor:' + role + ':' + actor.id;
  var cursor = null;
  try { cursor = localStorage.getItem(cursorKey); } catch (e) { cursor = null; }

  var stack = document.createElement('div');
  stack.className = 'toast-stack';
  stack.setAttribute('aria-live', 'polite');
  document.body.appendChild(stack);

  function escapeText(str) {
    var div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  // ---- Browser (system) notifications ----
  // Shown in addition to the toast whenever this tab isn't visible, so a
  // message still gets noticed with the console in a background tab or
  // behind another window. Browsers only allow asking for permission from
  // a click, so an "Enable" card is offered once until it's answered or
  // dismissed. Needs a secure context (https or localhost).
  var canNotify = 'Notification' in window && window.isSecureContext;
  var promptDismissedKey = 'docketNotifyPromptDismissed';

  function offerBrowserNotifications() {
    if (!canNotify || Notification.permission !== 'default') return;
    try { if (localStorage.getItem(promptDismissedKey)) return; } catch (e) { /* show it anyway */ }

    var card = document.createElement('div');
    card.className = 'toast toast-prompt';
    card.innerHTML =
      '<button class="toast-close" type="button" aria-label="Dismiss">×</button>' +
      '<p class="toast-from">Get notified about new messages?</p>' +
      '<p class="toast-body">Turn on browser notifications to hear about new ticket messages even when this tab is in the background.</p>' +
      '<button class="btn-amber btn-inline toast-enable" type="button">Enable notifications</button>';

    function close(remember) {
      if (remember) { try { localStorage.setItem(promptDismissedKey, '1'); } catch (e) { /* ignore */ } }
      if (card.parentNode) card.parentNode.removeChild(card);
    }
    card.querySelector('.toast-close').addEventListener('click', function () { close(true); });
    card.querySelector('.toast-enable').addEventListener('click', function () {
      // Older Safari only supports the callback form, not the Promise.
      var result = Notification.requestPermission(function () { close(false); });
      if (result && result.then) result.then(function () { close(false); });
    });
    stack.appendChild(card);
  }

  function showBrowserNotification(m, preview, link) {
    if (!canNotify || Notification.permission !== 'granted' || !document.hidden) return;
    try {
      var n = new Notification(
        (m.visibility === 'internal' ? 'Internal note' : 'New message') + ' · ' + m.ticket_id,
        {
          body: m.author_name + ': ' + (preview || m.subject),
          // Same tag in every open tab, so one message = one notification.
          tag: 'docket-msg-' + m.id
        }
      );
      n.onclick = function () { window.focus(); window.location.href = link; n.close(); };
    } catch (e) {
      // Some mobile browsers only allow notifications via a service worker.
      console.error('Browser notification failed:', e);
    }
  }

  function showToast(m) {
    var preview = m.body ? m.body : (m.file_count ? '📎 ' + m.file_count + ' attachment' + (m.file_count === 1 ? '' : 's') : '');
    if (preview.length > 140) preview = preview.slice(0, 140) + '…';
    var internal = m.visibility === 'internal';
    var link = 'ticket-chat.html?ticket=' + encodeURIComponent(m.ticket_id) + '&role=' + role;
    showBrowserNotification(m, preview, link);

    var toast = document.createElement('a');
    toast.className = 'toast' + (internal ? ' toast-internal' : '');
    toast.href = link;
    toast.innerHTML =
      '<button class="toast-close" type="button" aria-label="Dismiss">×</button>' +
      '<p class="toast-title">' + (internal ? 'New internal note' : 'New message') + ' · ' + escapeText(m.ticket_id) + '</p>' +
      '<p class="toast-from">' + escapeText(m.author_name) + ' <span>on "' + escapeText(m.subject) + '"</span></p>' +
      (preview ? '<p class="toast-body">' + escapeText(preview) + '</p>' : '') +
      '<p class="toast-cta">Open conversation →</p>';

    function dismiss() {
      toast.classList.add('toast-out');
      setTimeout(function () { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 250);
    }
    toast.querySelector('.toast-close').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation(); dismiss();
    });
    stack.appendChild(toast);
    // Keep at most 4 message toasts on screen; the oldest goes first.
    var toasts = stack.querySelectorAll('.toast:not(.toast-prompt)');
    for (var i = 0; i < toasts.length - 4; i++) stack.removeChild(toasts[i]);
    setTimeout(dismiss, 10000);
  }

  function poll() {
    var url = API_BASE + '/api/notifications/messages' + (cursor != null ? '?after_id=' + encodeURIComponent(cursor) : '');
    fetch(url, { headers: { 'Authorization': 'Bearer ' + actor.token } })
      .then(function (response) {
        if (!response.ok) throw new Error('notification poll failed (' + response.status + ')');
        return response.json();
      })
      .then(function (data) {
        (data.messages || []).forEach(function (m) {
          if (m.ticket_id !== openChatTicket) showToast(m);
        });
        // A voice call ringing for this actor (see shared/calls.js).
        handleIncomingCall(data.incoming_call || null, actor.token);
        if (data.unread) {
          unreadState = data.unread;
          applyUnreadBadges();
        }
        cursor = String(data.latest_id);
        try { localStorage.setItem(cursorKey, cursor); } catch (e) { /* cursor just won't persist */ }
      })
      .catch(function (err) { console.error('Message notifications:', err); });
  }

  offerBrowserNotifications();
  poll();
  setInterval(poll, 5000);
}
