// New ticket page (ticket.html).
import { API_BASE, escapeHtml } from '../shared/config.js';
import { authHeaders } from '../shared/session.js';
import { readFilesAsAttachments } from '../shared/attachments.js';
import { startMessageNotifier } from '../shared/notifications.js';
import { showCurrentStepPill } from '../shared/step-pills.js';

showCurrentStepPill();
startMessageNotifier();

// ---- Ticket creation (ticket.html): form + submitting animation, then hands off to portal.html ----
var ticketForm = document.getElementById('ticketForm');
if (ticketForm) {
  var user = null;
  try { user = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { user = null; }
  if (user && document.getElementById('requesterLine')) {
    document.getElementById('requesterLine').textContent = 'Filing as ' + user.name + ' (' + user.id + ')';
  }

  // The portal's help bot links here with ?priority=, ?category= and
  // ?service= to pre-fill the form. A select only takes a value that's one
  // of its own options; the customer can still change anything.
  var prefill = new URLSearchParams(window.location.search);
  ['priority', 'category'].forEach(function (key) {
    var select = document.getElementById(key);
    var value = prefill.get(key);
    if (select && value && Array.prototype.some.call(select.options, function (o) { return o.value === value; })) {
      select.value = value;
    }
  });
  var serviceInput = document.getElementById('service');
  if (serviceInput && prefill.get('service')) serviceInput.value = prefill.get('service').slice(0, 120);

  var files = [];
  var fileInput = document.getElementById('attachments');
  var fileList = document.getElementById('fileList');
  if (fileInput) {
    fileInput.addEventListener('change', function () {
      Array.prototype.forEach.call(fileInput.files, function (f) { files.push(f); });
      fileInput.value = '';
      renderFiles();
    });
  }
  function renderFiles() {
    fileList.innerHTML = '';
    files.forEach(function (file, i) {
      var chip = document.createElement('span');
      chip.className = 'file-chip';
      chip.innerHTML = '<span>' + escapeHtml(file.name) + '</span>';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Remove ' + file.name);
      btn.textContent = '✕';
      btn.addEventListener('click', function () { files.splice(i, 1); renderFiles(); });
      chip.appendChild(btn);
      fileList.appendChild(chip);
    });
  }

  // The category -> team and priority -> SLA tables used to live here and
  // are now owned by the server (see TEAM_BY_CATEGORY / SLA_BY_PRIORITY in
  // routes/tickets.js), so the client no longer keeps its own copies.

  document.getElementById('submitTicket').addEventListener('click', function () {
    var subject = document.getElementById('subject');
    var description = document.getElementById('description');
    var category = document.getElementById('category');
    var priority = document.getElementById('priority');
    var service = document.getElementById('service');
    var valid = true;

    [[subject, 'f-subject'], [description, 'f-description'], [category, 'f-category'], [priority, 'f-priority']]
      .forEach(function (pair) {
        var field = document.getElementById(pair[1]);
        if (!pair[0].value.trim()) { field.classList.add('invalid'); valid = false; }
        else { field.classList.remove('invalid'); }
      });

    if (!valid) return;

    ticketForm.style.display = 'none';
    var pipeline = document.getElementById('pipeline');
    pipeline.classList.add('show');

    var steps = document.querySelectorAll('.pipe-step');
    var delays = [0, 500, 1000, 1500, 2000];
    steps.forEach(function (s, i) {
      setTimeout(function () { s.classList.add('active'); }, delays[i] || i * 500);
    });

    // The POST fires immediately and the pipeline animation runs alongside
    // it; the redirect waits for whichever finishes last, so the row really
    // exists in the database before portal.html tries to read it back.
    var animationDone = false;
    var createdTicket = null;

    function maybeGoToPortal() {
      if (!animationDone || !createdTicket) return;
      // The portal used to be handed a whole ticket object through
      // `docketLatestTicket`; now it only needs to know which of the
      // tickets it fetches should open as the headline card.
      localStorage.setItem('docketLatestTicketId', createdTicket.id);
      window.location.href = 'portal.html';
    }

    // ticket.html has no error slot of its own — the form only had per-field
    // `.err` messages — so on failure we drop back to the form and put a
    // message above it rather than leaving the user on a stalled pipeline.
    function showSubmitError(message) {
      pipeline.classList.remove('show');
      ticketForm.style.display = '';
      var box = document.getElementById('ticketSubmitError');
      if (!box) {
        box = document.createElement('p');
        box.id = 'ticketSubmitError';
        box.className = 'err';
        box.style.display = 'block';
        box.style.marginBottom = '16px';
        ticketForm.insertBefore(box, document.getElementById('f-subject'));
      }
      box.textContent = message;
    }

    setTimeout(function () { animationDone = true; maybeGoToPortal(); }, 2600);

    // Read every selected file into base64 before the POST — a read
    // failure (e.g. over the 5MB-per-file or 7MB-total cap) aborts the
    // submission the same way a validation error does, rather than
    // sending a partial attachment list.
    readFilesAsAttachments(files)
      .then(function (attachments) {
        return fetch(API_BASE + '/api/tickets', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
          body: JSON.stringify({
            user_id: user ? user.id : null,
            subject: subject.value.trim(),
            description: description.value.trim(),
            category: category.value,
            priority: priority.value,
            affected_service: service && service.value.trim() ? service.value.trim() : null,
            attachments: attachments
          })
        });
      })
      .then(function (response) {
        return response.json().then(function (data) {
          if (!response.ok) throw new Error(data.error || 'Unable to create the ticket.');
          return data;
        });
      })
      .then(function (data) {
        createdTicket = data;
        maybeGoToPortal();
      })
      .catch(function (err) {
        console.error('Ticket create error:', err);
        showSubmitError(err.message || 'Unable to create the ticket. Please try again.');
      });
  });
}
