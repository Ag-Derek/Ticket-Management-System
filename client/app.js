// Being split into page modules under client/js/ (issue #32), one page per
// PR. Pages already moved load js/pages/<page>.js instead of this file. The
// shared helpers below also exist in js/shared/ until every page has moved,
// so a change to one of them must go in both places.

// ---- API configuration ----
// Pages served from a local host talk to the local API on the same host, so
// local testing never reaches production data.
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];
const API_BASE = LOCAL_HOSTS.includes(window.location.hostname)
  ? `http://${window.location.hostname}:4000`
  : 'https://ticket-management-system-9ssy.onrender.com';

// Must match CODE_LENGTH in docket-server/utils/mfa.js.
const MFA_CODE_LENGTH = 6;

// Anything that came from the server or the user (subjects, names, emails,
// escalation reasons, audit details...) goes through this before being
// concatenated into an innerHTML string. Customers and self-sign-in
// visitors control those values, and they're rendered in the agent/admin
// consoles where a session token sits in storage.
function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

document.addEventListener('DOMContentLoaded', function () {

  // Show only the pill for the current page (based on data-step); hide the rest
  var current = Number(document.body.dataset.step || 0);
  document.querySelectorAll('.step-pill').forEach(function (el) {
    var i = Number(el.dataset.step);
    var isCurrent = i === current;
    el.classList.toggle('active', isCurrent);
    el.classList.toggle('step-hidden', !isCurrent);
  });

  // Trigger entrance/float motion on the landing page's hero boxes
  var moEls = document.querySelectorAll('.mo');
  if (moEls.length) {
    moEls.forEach(function (el, i) {
      var delay = Number(el.dataset.delay || i * 120);
      setTimeout(function () { el.classList.add('mo-in'); }, delay);
    });
  }

  // Mints a PREFIX-2026-XXXXXX id, retrying against whatever record ids you pass in
  // so two tickets/agents/users minted in this browser can't collide. After 20 misses
  // (vanishingly unlikely with 900,000 possible suffixes) it falls back to a
  // Date.now()-derived suffix so this can never loop forever.
  function genUniqueId(prefix, existingIds) {
    for (var attempt = 0; attempt < 20; attempt++) {
      var id = prefix + '-2026-' + String(Math.floor(Math.random() * 900000) + 100000);
      if (existingIds.indexOf(id) === -1) return id;
    }
    return prefix + '-2026-' + String(Date.now()).slice(-6);
  }

  // ---- Session storage: agent/admin "keep me signed in" ----
  // Both login forms offer a "keep me signed in on this device" checkbox,
  // but everything used to go straight into localStorage regardless of
  // whether it was checked — localStorage persists indefinitely either way,
  // so the checkbox had no actual effect. Checked now means localStorage
  // (survives closing the browser, same as before); unchecked means
  // sessionStorage (cleared when the tab/browser closes, like an ordinary
  // login session). saveSession clears the *other* storage on write so a
  // stale copy can't linger there from an earlier sign-in made with the
  // opposite choice; readSession checks both so a session written either
  // way is still found.
  function saveSession(key, value, persist) {
    var raw = JSON.stringify(value);
    if (persist) {
      localStorage.setItem(key, raw);
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, raw);
      localStorage.removeItem(key);
    }
  }

  function readSession(key) {
    var raw = localStorage.getItem(key) || sessionStorage.getItem(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function clearSession(key) {
    localStorage.removeItem(key);
    sessionStorage.removeItem(key);
  }

  // ---- Auth token plumbing ----
  // The backend's requireAuth() rejects any request with no
  // "Authorization: Bearer <token>" header. Every actor object
  // (docketUser/docketAgent/docketAdmin) now carries the signed session
  // `token` the backend returns on login/signup — currentActor() finds
  // whichever one is present (a given page only ever has one populated;
  // it redirects to its own login otherwise) and authHeaders() turns
  // that into a header object to merge into a fetch() call.
  function currentActor() {
    var agent = readSession('docketAgent');
    if (agent && agent.token) return agent;
    var admin = readSession('docketAdmin');
    if (admin && admin.token) return admin;
    var user = null;
    try { user = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { user = null; }
    if (user && user.token) return user;
    return null;
  }

  function authHeaders() {
    var actor = currentActor();
    return actor && actor.token ? { 'Authorization': 'Bearer ' + actor.token } : {};
  }

  // A 401 on a requireAuth()-protected call means the actor's token is
  // missing or expired (sessions last 12 hours — see AUTH_TOKEN_SECRET/
  // signToken on the backend), not that there's genuinely no data. Without
  // this, an expired token made tickets look like they'd vanished on
  // refresh — the portal/agent/admin queues all treated "the fetch failed"
  // the same as "there's nothing to show". Clears whichever session is
  // stale and sends the actor back to the right login page instead.
  function handleAuthExpired() {
    if (readSession('docketAgent')) { clearSession('docketAgent'); window.location.href = 'agent-login.html'; return true; }
    if (readSession('docketAdmin')) { clearSession('docketAdmin'); window.location.href = 'admin-login.html'; return true; }
    var hasUser = false;
    try { hasUser = !!JSON.parse(localStorage.getItem('docketUser')); } catch (e) { hasUser = false; }
    if (hasUser) { localStorage.removeItem('docketUser'); window.location.href = 'login.html'; return true; }
    return false;
  }

  // "Sign out all devices": POST /api/auth/sign-out-everywhere ends every
  // session for this account, this one included, so on success the local
  // session is cleared too and the person goes back to sign-in. `signOut`
  // is the page's own local sign-out (clear session + redirect).
  function wireSignOutEverywhere(buttonId, signOut) {
    var btn = document.getElementById(buttonId);
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (!window.confirm('Sign out of Docket on every device, including this one?')) return;
      btn.disabled = true;
      fetch(API_BASE + '/api/auth/sign-out-everywhere', { method: 'POST', headers: authHeaders() })
        .then(function (response) {
          // A 401 means this session was already revoked — the outcome the
          // person asked for, so sign out locally either way.
          if (!response.ok && response.status !== 401) {
            return response.json().catch(function () { return {}; }).then(function (data) {
              throw new Error(data.error || 'Unable to sign out of other devices.');
            });
          }
          signOut();
        })
        .catch(function (err) {
          console.error('Sign out everywhere error:', err);
          btn.disabled = false;
          alert(err.message || 'Unable to sign out of other devices.');
        });
    });
  }

  // ---- Email MFA (every sign-in: customer, agent, admin) ----
  // The sign-in endpoints no longer return a token — they email a 6-digit
  // code and respond { mfaRequired, challengeId }. This opens a dialog to
  // collect the code and resolves with POST /api/auth/mfa/verify's response
  // ({ token, actor, record, returning }). It rejects with err.cancelled
  // when the person closes the dialog, or with a normal Error (message
  // ready to show) when the challenge is dead and they must sign in again.
  function postJson(path, body) {
    return fetch(API_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        return { ok: response.ok, status: response.status, data: data };
      });
    });
  }

  function promptForMfaCode(challenge, email) {
    return new Promise(function (resolve, reject) {
      var overlay = document.createElement('div');
      overlay.className = 'mfa-overlay';
      overlay.innerHTML =
        '<div class="mfa-dialog" role="dialog" aria-modal="true" aria-labelledby="mfaTitle">' +
          '<h2 id="mfaTitle">Check your email</h2>' +
          '<p class="lead">We sent a ' + MFA_CODE_LENGTH + '-digit sign-in code to <strong></strong>. It expires in 10 minutes.</p>' +
          '<div class="field" id="f-mfaCode">' +
            '<label for="mfaCode">Sign-in code</label>' +
            '<input type="text" id="mfaCode" inputmode="numeric" autocomplete="one-time-code" maxlength="' + MFA_CODE_LENGTH + '" placeholder="••••••">' +
            '<div class="err" id="err-mfaCode"></div>' +
          '</div>' +
          '<button class="btn-amber" type="button" id="mfaVerify">Verify and sign in</button>' +
          '<div class="mfa-status" id="mfaStatus" aria-live="polite"></div>' +
          '<div class="mfa-actions">' +
            '<a href="#" id="mfaResend">Resend code</a>' +
            '<a href="#" id="mfaCancel">Cancel</a>' +
          '</div>' +
        '</div>';
      overlay.querySelector('.lead strong').textContent = email;
      document.body.appendChild(overlay);

      var input = overlay.querySelector('#mfaCode');
      var field = overlay.querySelector('#f-mfaCode');
      var errEl = overlay.querySelector('#err-mfaCode');
      var verifyBtn = overlay.querySelector('#mfaVerify');
      var resendLink = overlay.querySelector('#mfaResend');
      var statusEl = overlay.querySelector('#mfaStatus');
      var verifyLabel = verifyBtn.textContent;
      var cooldownTimer = null;
      input.focus();

      function close() {
        if (cooldownTimer) clearInterval(cooldownTimer);
        document.removeEventListener('keydown', onKeydown);
        overlay.remove();
      }
      function showError(message) {
        errEl.textContent = message;
        field.classList.add('invalid');
      }
      function fail(message) {
        close();
        reject(new Error(message));
      }
      function startResendCooldown(seconds) {
        var left = seconds;
        resendLink.setAttribute('aria-disabled', 'true');
        resendLink.textContent = 'Resend code (' + left + 's)';
        if (cooldownTimer) clearInterval(cooldownTimer);
        cooldownTimer = setInterval(function () {
          left -= 1;
          if (left <= 0) {
            clearInterval(cooldownTimer);
            cooldownTimer = null;
            resendLink.removeAttribute('aria-disabled');
            resendLink.textContent = 'Resend code';
          } else {
            resendLink.textContent = 'Resend code (' + left + 's)';
          }
        }, 1000);
      }
      startResendCooldown(60);

      function verify() {
        if (verifyBtn.disabled) return; // already checking (auto-submit + Enter)
        var code = input.value.replace(/\D/g, '');
        if (code.length !== MFA_CODE_LENGTH) { showError('Enter the ' + MFA_CODE_LENGTH + '-digit code from your email.'); return; }
        field.classList.remove('invalid');
        verifyBtn.disabled = true;
        verifyBtn.textContent = 'Verifying…';

        postJson('/api/auth/mfa/verify', { challengeId: challenge.challengeId, code: code })
          .then(function (res) {
            if (res.ok) { close(); resolve(res.data); return; }
            if (res.data.restart) { fail(res.data.error || 'Please sign in again.'); return; }
            var message = res.data.error || 'Unable to verify the code.';
            if (res.data.attemptsRemaining) {
              message += ' ' + res.data.attemptsRemaining + ' attempt' + (res.data.attemptsRemaining === 1 ? '' : 's') + ' left.';
            }
            showError(message);
            input.select();
          })
          .catch(function () { showError('Network error. Please try again.'); })
          .finally(function () {
            verifyBtn.disabled = false;
            verifyBtn.textContent = verifyLabel;
          });
      }

      function onKeydown(e) {
        if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      }
      function cancel() {
        close();
        var err = new Error('Sign-in cancelled.');
        err.cancelled = true;
        reject(err);
      }

      input.addEventListener('input', function () {
        input.value = input.value.replace(/\D/g, '').slice(0, MFA_CODE_LENGTH);
        if (input.value.length === MFA_CODE_LENGTH) verify();
      });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') verify(); });
      verifyBtn.addEventListener('click', verify);
      document.addEventListener('keydown', onKeydown);
      overlay.querySelector('#mfaCancel').addEventListener('click', function (e) { e.preventDefault(); cancel(); });

      resendLink.addEventListener('click', function (e) {
        e.preventDefault();
        if (resendLink.getAttribute('aria-disabled') === 'true') return;
        resendLink.setAttribute('aria-disabled', 'true');
        statusEl.textContent = 'Sending a new code…';
        postJson('/api/auth/mfa/resend', { challengeId: challenge.challengeId })
          .then(function (res) {
            if (res.ok) {
              statusEl.textContent = 'New code sent. The previous code no longer works.';
              input.value = '';
              input.focus();
              startResendCooldown(60);
              return;
            }
            if (res.data.restart) { fail(res.data.error || 'Please sign in again.'); return; }
            statusEl.textContent = res.data.error || 'Unable to resend the code.';
            startResendCooldown(res.data.retryAfterSeconds || 10);
          })
          .catch(function () {
            statusEl.textContent = 'Network error. Please try again.';
            resendLink.removeAttribute('aria-disabled');
          });
      });
    });
  }

  // ---- Real file uploads (phase 1D-vi) ----
  // Attachments used to be filenames-only — chosen in the browser, never
  // actually read or sent anywhere, so there was nothing to open or
  // download later. Files are now read as base64 client-side and POSTed
  // as part of ticket creation / chat comments; the server stores the
  // bytes in `ticket_attachments` and serves them back from
  // GET /api/attachments/:id. Kept small (base64 in a JSON body, not a
  // real multipart upload) to match the rest of this app's SQLite-only,
  // no-object-storage architecture — fine for the file sizes a support
  // ticket realistically carries, not meant for large uploads.

  // GET /api/attachments/:id requires an Authorization header, which a
  // plain <a href> navigation can't send — so a chip with a real id
  // fetches the bytes itself (with the current actor's token) and hands
  // the browser a local blob: URL to save, instead of linking straight
  // at the API.
  function downloadAttachment(id, filename) {
    fetch(API_BASE + '/api/attachments/' + encodeURIComponent(id), { headers: authHeaders() })
      .then(function (response) {
        if (!response.ok) throw new Error('Unable to download this file.');
        return response.blob();
      })
      .then(function (blob) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = filename || 'download';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      })
      .catch(function (err) {
        console.error('Attachment download error:', err);
        alert(err.message || 'Unable to download this file.');
      });
  }

  // Opens an attachment in an in-page preview window instead of forcing a
  // download. Same auth-header fetch as downloadAttachment, then the blob is
  // shown according to what it is (picked from the filename's extension,
  // falling back to the stored mime type):
  //   - images, PDFs, audio, video -> rendered from a blob: URL
  //   - plain-text formats         -> read and shown as text (textContent,
  //     so an uploaded .html/.js is displayed, never run)
  //   - anything else              -> "no preview" plus the download button
  // A blob: URL inherits this page's origin, so the blob is always re-typed
  // to the format we decided on rather than trusting the uploader's
  // mime_type — a file claiming text/html must never be loaded into a frame.
  var PREVIEW_TYPES = {
    image: { exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'], mime: /^image\// },
    pdf: { exts: ['pdf'], mime: /^application\/pdf$/ },
    video: { exts: ['mp4', 'webm', 'mov'], mime: /^video\// },
    audio: { exts: ['mp3', 'wav', 'ogg', 'm4a'], mime: /^audio\// },
    text: { exts: ['txt', 'log', 'csv', 'json', 'md', 'xml', 'yml', 'yaml', 'ini', 'html', 'htm', 'js', 'css', 'sql'], mime: /^text\/|^application\/json$/ }
  };
  var IMAGE_MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml' };

  function previewKindFor(filename, mime) {
    var ext = String(filename || '').toLowerCase().split('.').pop();
    var kinds = Object.keys(PREVIEW_TYPES);
    for (var i = 0; i < kinds.length; i++) {
      if (PREVIEW_TYPES[kinds[i]].exts.indexOf(ext) !== -1) return { kind: kinds[i], ext: ext };
    }
    for (var j = 0; j < kinds.length; j++) {
      if (PREVIEW_TYPES[kinds[j]].mime.test(mime || '')) return { kind: kinds[j], ext: ext };
    }
    return { kind: null, ext: ext };
  }

  function previewAttachment(id, filename) {
    var objectUrl = null;
    var overlay = document.createElement('div');
    overlay.className = 'attachment-preview-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML =
      '<div class="attachment-preview-dialog">' +
        '<div class="attachment-preview-header">' +
          '<span class="attachment-preview-title"></span>' +
          '<div class="attachment-preview-actions">' +
            '<button class="btn-ghost btn-inline" type="button" data-preview-download>Download</button>' +
            '<button class="attachment-preview-close" type="button" aria-label="Close preview">×</button>' +
          '</div>' +
        '</div>' +
        '<div class="attachment-preview-body"><p class="attachment-preview-note">Loading preview…</p></div>' +
      '</div>';
    overlay.querySelector('.attachment-preview-title').textContent = '📎 ' + (filename || 'Attachment');
    var body = overlay.querySelector('.attachment-preview-body');

    function close() {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    overlay.querySelector('.attachment-preview-close').addEventListener('click', close);
    overlay.querySelector('[data-preview-download]').addEventListener('click', function () {
      downloadAttachment(id, filename);
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    overlay.querySelector('.attachment-preview-close').focus();

    function showNote(text) {
      body.innerHTML = '';
      var p = document.createElement('p');
      p.className = 'attachment-preview-note';
      p.textContent = text;
      body.appendChild(p);
    }

    fetch(API_BASE + '/api/attachments/' + encodeURIComponent(id), { headers: authHeaders() })
      .then(function (response) {
        if (!response.ok) throw new Error('Unable to load this file.');
        return response.blob();
      })
      .then(function (blob) {
        if (!document.body.contains(overlay)) return; // closed while loading
        var detected = previewKindFor(filename, blob.type);
        var el;
        if (detected.kind === 'text') {
          return blob.text().then(function (text) {
            body.innerHTML = '';
            var pre = document.createElement('pre');
            pre.className = 'attachment-preview-text';
            pre.textContent = text;
            body.appendChild(pre);
          });
        }
        if (detected.kind === 'image') {
          var imageMime = IMAGE_MIME_BY_EXT[detected.ext] ||
            (/^image\//.test(blob.type) ? blob.type : 'image/' + detected.ext);
          objectUrl = URL.createObjectURL(new Blob([blob], { type: imageMime }));
          el = document.createElement('img');
          el.alt = filename || 'Attachment preview';
        } else if (detected.kind === 'pdf') {
          objectUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
          el = document.createElement('iframe');
          el.title = filename || 'Attachment preview';
        } else if (detected.kind === 'video' || detected.kind === 'audio') {
          objectUrl = URL.createObjectURL(blob);
          el = document.createElement(detected.kind);
          el.controls = true;
        } else {
          showNote('No preview is available for this file type. Use Download to open it.');
          return;
        }
        el.className = 'attachment-preview-media attachment-preview-' + detected.kind;
        el.src = objectUrl;
        body.innerHTML = '';
        body.appendChild(el);
      })
      .catch(function (err) {
        console.error('Attachment preview error:', err);
        showNote(err.message || 'Unable to load this file.');
      });
  }

  // Same "fetch with auth header, hand the browser a blob: URL" trick as
  // downloadAttachment, generalized for the admin console's report exports
  // — the server names the file via Content-Disposition, but that's only
  // reachable from JS, never from a plain <a href>, since a real download
  // link would carry no Authorization header at all.
  function downloadReportFile(url, fallbackFilename) {
    return fetch(url, { headers: authHeaders() })
      .then(function (response) {
        if (!response.ok) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            throw new Error(data.error || 'Unable to generate this report.');
          });
        }
        var disposition = response.headers.get('Content-Disposition') || '';
        var match = /filename="([^"]+)"/.exec(disposition);
        var filename = match ? match[1] : fallbackFilename;
        return response.blob().then(function (blob) { return { blob: blob, filename: filename }; });
      })
      .then(function (result) {
        var objectUrl = URL.createObjectURL(result.blob);
        var a = document.createElement('a');
        a.href = objectUrl;
        a.download = result.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
      });
  }

  // Renders a row of "📎 filename" chips for the attachments a ticket/comment
  // carries. Each entry is either a real attachment ({ id, filename }, once
  // it has an id it can be downloaded from GET /api/attachments/:id) or —
  // for anything written before this feature existed — a bare filename
  // string with nothing to link to. No-op if the container isn't on this
  // page, or there's nothing to show.
  function renderAttachmentChips(container, items) {
    if (!container) return;
    container.innerHTML = '';
    (items || []).forEach(function (item) {
      var isObj = item && typeof item === 'object';
      var name = isObj ? item.filename : item;
      var id = isObj ? item.id : null;
      var chip = id != null ? document.createElement('a') : document.createElement('span');
      chip.className = 'chat-attachment-chip';
      if (id != null) {
        chip.href = '#';
        chip.addEventListener('click', function (e) {
          e.preventDefault();
          previewAttachment(id, name);
        });
      }
      chip.textContent = '📎 ' + name;
      container.appendChild(chip);
    });
  }

  // ---- Agent directory: shared by agent sign-in, the agent dashboard's reassign
  // panel, and the admin console. Now backed by GET /api/agents on Render/SQLite —
  // the seeded five agents (Maya Owusu, Kwame Boateng, Ama Serwaa, Yaw Mensah, Efia
  // Asante) already live there via db/seed.js, so the client no longer seeds or
  // mints AGT ids itself.
  //
  // loadAgents() stays a *synchronous* read of a local cache — every existing call
  // site (reassign dropdown, admin assign dropdown, admin directory tab, stats
  // counts) reads it that way, several of them on every 4s poll tick. Hitting the
  // network that often would be wasteful, so refreshAgentDirectory() is what
  // actually talks to the API; call it once when a page needs the directory, then
  // read loadAgents() afterward. It's safe to call again any time (e.g. after
  // adding an agent) to pick up the latest list.
  var agentDirectoryCache = [];

  function loadAgents() {
    return agentDirectoryCache;
  }

  function normalizeAgent(a) {
    return { id: a.id, name: a.full_name, email: a.email, createdAt: a.created_at, createdBy: a.created_by };
  }

  function refreshAgentDirectory(onDone, onError) {
    fetch(API_BASE + '/api/agents', { headers: authHeaders() })
      .then(function (response) {
        if (!response.ok) throw new Error('Unable to load the agent directory.');
        return response.json();
      })
      .then(function (agents) {
        agentDirectoryCache = agents.map(normalizeAgent);
        if (onDone) onDone(agentDirectoryCache);
      })
      .catch(function (err) {
        console.error('Agent directory load error:', err);
        if (onError) onError(err);
      });
  }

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
  function withDirectories(onReady) {
    refreshAgentDirectory(onReady, onReady);
  }

  function agentNameForId(id) {
    if (!id) return null;
    var match = loadAgents().filter(function (a) { return a.id === id; })[0];
    return match ? match.name : id;
  }

  function normalizeTicket(row) {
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
      // Sent back with assign/status updates so the server can refuse one
      // based on a stale copy (see rejectStaleTicket in routes/tickets.js).
      version: row.version
    };
  }

  // What the agent/admin queue polls compare to decide whether a ticket
  // changed enough to re-render. The version keeps each ticket's copy current
  // even for changes that leave status and assignee alone.
  function ticketSignature(t) {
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

  // "in 2h 5m" / "3d 4h ago" relative to now.
  function fmtSlaRelative(ms, now) {
    var diff = ms - now;
    var mins = Math.round(Math.abs(diff) / 60000);
    var text;
    if (mins < 60) text = mins + 'm';
    else if (mins < 24 * 60) text = Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
    else text = Math.floor(mins / 1440) + 'd ' + Math.floor((mins % 1440) / 60) + 'h';
    return diff >= 0 ? 'in ' + text : text + ' ago';
  }

  // The single most urgent SLA warning for an open ticket, for its queue
  // row and the "SLA breached" stat: { level: 'breached'|'due-soon', text },
  // or null when nothing needs attention.
  function slaAlert(t, now) {
    if (t.status === 'Resolved' || t.status === 'Closed') return null;
    now = now || Date.now();
    var s = slaInfo(t, now);
    if (s.resolution === 'breached') return { level: 'breached', text: 'SLA breached' };
    if (s.resolution === 'due-soon') return { level: 'due-soon', text: 'Due ' + fmtSlaRelative(s.resolutionDue, now) };
    return null;
  }

  function slaAlertChipHtml(t, now) {
    var alertInfo = slaAlert(t, now);
    if (!alertInfo) return '';
    return '<span class="history-chip sla-chip sla-' + alertInfo.level + '">' + escapeHtml(alertInfo.text) + '</span>';
  }

  // Fills a ticket detail's SLA box: the target, then the clock's state.
  function renderSlaBox(el, t) {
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
  function assignTicket(t, agentId, onDone, onError) {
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

  // POST /api/tickets/:id/comments. `visibility` defaults to 'public'
  // server-side; the server also rejects an internal comment authored by a
  // customer, matching the chat composer's own toggle being agent/admin-only.
  function postComment(ticketId, authorType, authorName, text, visibility, files, onDone, onError) {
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
  function postInternalNote(ticketId, authorType, authorName, text) {
    postComment(ticketId, authorType, authorName, text, 'internal', null, function () {}, function (err) {
      console.error('Internal note error:', err);
    });
  }

  // ---- Unread badges (WhatsApp-style) ----
  // The notification poll below gets { total, tickets: { id: n } } back with
  // every response (customers and assigned agents only — see
  // utils/unread.js). applyUnreadBadges() paints it onto whatever is on the
  // page: a count bubble on each ticket row (rows already carry
  // data-ticket-id) and on the "Message support" / "Message customer"
  // button, plus "(3) " in the tab title. The queue renderers call it after
  // each re-render so the badges survive the 4s refresh.
  var unreadState = { total: 0, tickets: {} };
  var unreadOpenChatTicket = window.location.pathname.split('/').pop() === 'ticket-chat.html'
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

  function applyUnreadBadges() {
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
  (function startMessageNotifier() {
    var page = window.location.pathname.split('/').pop();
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
  })();

  // Swap a server-updated ticket into an in-memory list, in place.
  function replaceTicketIn(list, updated) {
    var idx = list.findIndex(function (x) { return x.id === updated.id; });
    if (idx !== -1) list[idx] = updated;
    return list;
  }

  // The inline assign/reassign panels only had field-level `.err` slots, with
  // nothing for a failed request, so the error element is created on first use.
  function showPanelError(panel, message) {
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

  function clearPanelError(panel) {
    if (!panel) return;
    var box = panel.querySelector('.panel-error');
    if (box) box.remove();
  }

  // The agent and admin queues load this many tickets at a time.
  var QUEUE_PAGE_SIZE = 50;

  // GET /api/tickets, optionally filtered — e.g. { user_id: 'USR-000001' } for
  // the customer portal, or { limit, offset, search, status, ... } for one
  // page of the agent/admin queues. onDone gets the rows and the total number
  // of matching tickets (X-Total-Count when paging, else the row count).
  function fetchTickets(query, onDone, onError) {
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

  // GET /api/tickets/:id — the queues use it for a selected ticket that isn't
  // on the page they have loaded. onError gets the HTTP status, so a 404 (or
  // 403, once it's no longer the agent's) can drop the selection.
  function fetchTicketById(id, onDone, onError) {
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
  function fetchTicketStats(onDone) {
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
  function debounce(fn, ms) {
    var timer = null;
    return function () {
      clearTimeout(timer);
      timer = setTimeout(fn, ms);
    };
  }

  // Fills a queue's page controls ("1–50 of 312", Previous/Next) and wires
  // the buttons on first use. onPage(offset) loads another page.
  function renderQueuePager(el, offset, count, total, onPage) {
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
  function fetchTicketsWithRetry(query, onDone, onError, attempt) {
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

});
