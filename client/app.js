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
  var MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5MB per file — matches the server-side cap
  // 7MB across all files in one message. The server's express.json()
  // limit is 10MB for the whole body; base64 inflates 7MB to ~9.3MB,
  // which leaves room for the message text and the rest of the JSON.
  var MAX_TOTAL_ATTACHMENT_BYTES = 7 * 1024 * 1024;

  // Reads a single File into the shape the API expects:
  // { filename, content_base64, mime_type, size_bytes }. Rejects anything
  // over the cap before ever touching the network.
  function readFileAsAttachment(file) {
    return new Promise(function (resolve, reject) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        reject(new Error('"' + file.name + '" is larger than 5MB — attachments are capped at 5MB each.'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        // reader.result is a data URL ("data:<mime>;base64,<data>") —
        // only the part after the comma is the actual payload.
        var raw = String(reader.result);
        var content = raw.slice(raw.indexOf(',') + 1);
        resolve({
          filename: file.name,
          content_base64: content,
          mime_type: file.type || 'application/octet-stream',
          size_bytes: file.size
        });
      };
      reader.onerror = function () { reject(new Error('Unable to read "' + file.name + '".')); };
      reader.readAsDataURL(file);
    });
  }

  // Reads every selected file for one ticket or chat message. Checks each
  // file's size first (so a single oversized file gets the per-file
  // message), then the combined size, before reading anything — so an
  // upload the server would reject with a 413 never gets sent.
  function readFilesAsAttachments(files) {
    for (var i = 0; i < files.length; i++) {
      // readFileAsAttachment rejects an oversized file without reading it.
      if (files[i].size > MAX_ATTACHMENT_BYTES) return readFileAsAttachment(files[i]);
    }
    var total = files.reduce(function (sum, f) { return sum + f.size; }, 0);
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
      return Promise.reject(new Error('Attachments can total up to 7MB per message.'));
    }
    return Promise.all(files.map(readFileAsAttachment));
  }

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

  // PATCH /api/tickets/:id/status — body is whatever tickets.js's /status
  // route expects for the move being made: { status } for a plain transition,
  // plus resolution_summary for Resolved or escalated_to/escalation_reason
  // for Escalated. Same shape as assignTicket(): the server is the source of
  // truth for the resulting row, so callers render whatever comes back
  // instead of trusting their own local mutation.
  function changeTicketStatus(t, body, onDone, onError) {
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
  function fetchComments(ticketId, onDone, onError) {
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

  // ---- Agent queue (agent-dashboard.html): stats + filterable list + ticket actions ----
  var agentQueue = document.getElementById('agentQueue');
  if (agentQueue) {
    var agent = readSession('docketAgent');
    if (!agent) {
      window.location.href = 'agent-login.html';
      return;
    }

    // Agent profile (sidebar + topbar chip)
    var agentInitials = agent.name.trim().split(/\s+/).map(function (p) { return p[0]; }).slice(0, 2).join('').toUpperCase() || '?';
    document.getElementById('agentInitials').textContent = agentInitials;
    document.getElementById('agentName').textContent = agent.name;
    document.getElementById('agentId').textContent = agent.id;
    document.getElementById('agentEmailDisplay').textContent = agent.email;
    document.getElementById('agentChipInitials').textContent = agentInitials;
    document.getElementById('agentChipName').textContent = agent.name.split(' ')[0];

    function agentSignOut() {
      clearSession('docketAgent');
      window.location.href = 'agent-login.html';
    }
    document.getElementById('agentLogoutBtn').addEventListener('click', agentSignOut);
    wireSignOutEverywhere('agentSignOutAllBtn', agentSignOut);

    // Tickets are fetched from the API at the bottom of this block; the old
    // localStorage read (and the backfill defaults it needed for records
    // predating the status/assignment fields) is gone, since every row now
    // comes out of the database with those columns already populated.
    // `tickets` is the loaded page only (QUEUE_PAGE_SIZE rows); queueTotal is
    // how many tickets match the current search and filters in all.
    var tickets = [];
    var queueOffset = 0;
    var queueTotal = 0;
    var agentStats = null; // GET /api/tickets/stats, for the stat cards

    var currentFilter = 'All';
    var searchQuery = '';
    var statusFilter = '';
    var categoryFilter = '';
    var dateFilter = '';
    var selectedId = null; // set once the fetch below resolves
    // The selected ticket's latest copy. Kept apart from `tickets` because the
    // selection stays put when a page or filter change leaves it off the list.
    var selectedTicket = null;

    function currentTicket() {
      return selectedTicket && selectedTicket.id === selectedId ? selectedTicket : null;
    }

    function selectTicket(t) {
      selectedId = t ? t.id : null;
      selectedTicket = t || null;
    }

    // Takes in a ticket this tab just changed, wherever it's shown.
    function storeAgentTicket(updated) {
      replaceTicketIn(tickets, updated);
      if (selectedTicket && selectedTicket.id === updated.id) selectedTicket = updated;
      agentKnownSignature[updated.id] = ticketSignature(updated);
    }

    // The page the list shows, as GET /api/tickets query parameters. The
    // server only gives an agent their own tickets, so "Assigned to me" has
    // nothing to add; the other chips filter by priority.
    function agentQueueQuery() {
      return {
        limit: QUEUE_PAGE_SIZE,
        offset: queueOffset,
        search: searchQuery.trim(),
        status: statusFilter,
        category: categoryFilter,
        created_on: dateFilter,
        priority: currentFilter !== 'All' && currentFilter !== 'Mine' ? currentFilter : ''
      };
    }

    function agentFiltersActive() {
      return !!(searchQuery.trim() || statusFilter || categoryFilter || dateFilter || currentFilter !== 'All');
    }

    function statusClass(status) {
      if (status === 'Resolved') return 'status-resolved';
      if (status === 'Closed') return 'status-closed';
      if (status === 'Reopened') return 'status-reopened';
      if (status === 'In Progress') return 'status-progress';
      if (status === 'Waiting') return 'status-waiting';
      if (status === 'Escalated') return 'status-escalated';
      return '';
    }

    // ---- Ticket status state machine ----
    // Each key is a status an agent can act on; the value lists every status
    // it's allowed to move to next, with the button label to show for that move.
    // Anything not listed here (e.g. from Resolved/Closed) has no agent-facing
    // action — those only change via the customer's confirm/reopen on the portal.
    var STATUS_TRANSITIONS = {
      // No entry for 'Created': a ticket must be assigned to an agent (via
      // "Assign to me") before any status action becomes available.
      'Assigned': [
        { to: 'In Progress', label: 'Start progress' }
      ],
      'In Progress': [
        { to: 'Waiting', label: 'Mark waiting on customer' },
        { to: 'Escalated', label: 'Escalate' },
        { to: 'Resolved', label: 'Mark resolved' }
      ],
      'Waiting': [
        { to: 'In Progress', label: 'Resume progress' }
      ],
      'Escalated': [
        { to: 'In Progress', label: 'Resume progress' }
      ],
      'Reopened': [
        { to: 'In Progress', label: 'Resume progress' }
      ]
    };

    // True only if `to` is one of the moves STATUS_TRANSITIONS allows from `from`.
    // This is the single gate everything else in the agent view goes through, so
    // there's no path in the UI that can set a status out of sequence.
    function canTransition(from, to) {
      var moves = STATUS_TRANSITIONS[from] || [];
      return moves.some(function (m) { return m.to === to; });
    }

    // A refused update (409) carries the ticket as it is now: show that in
    // place of the stale copy and say why nothing happened. False for any
    // other error, which the caller reports as before.
    function showLatestAgentTicket(err) {
      if (!err || !err.latest) return false;
      storeAgentTicket(err.latest);
      closePanels();
      renderDetail(); renderList(); refreshAgentQueue();
      alert(err.message);
      return true;
    }

    function changeStatus(t, toStatus) {
      if (!isMine(t)) return;
      if (!canTransition(t.status, toStatus)) return;
      changeTicketStatus(t, { status: toStatus }, function (updated) {
        storeAgentTicket(updated);
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        if (showLatestAgentTicket(err)) return;
        alert(err.message || 'Unable to update the ticket status.');
      });
    }

    // Only the agent a ticket is currently assigned to may move its status,
    // escalate it, or resolve it. Everyone else gets a locked notice instead
    // of live controls — "Assign to me" (or the owner's "Reassign…") is the
    // only way in.
    function isMine(t) {
      // Compared by id rather than name now that the API supplies one — two
      // agents sharing a display name would otherwise both "own" the ticket.
      return !!t.assignedAgentId && t.assignedAgentId === agent.id;
    }

    // Handing a ticket to a specific agent is allowed either as a genuine
    // reassignment (you currently own it) or as a direct claim-for-someone-
    // else on a ticket nobody has touched yet — so a teammate's ticket
    // doesn't have to be "assigned to me" first just to hand it over.
    function canReassign(t) {
      // Resolved means the ticket is sitting with the customer awaiting their
      // confirm-fix/reopen decision — swapping the owning agent mid-confirmation
      // doesn't make sense, so it's locked the same as Closed.
      if (t.status === 'Closed' || t.status === 'Resolved') return false;
      return isMine(t) || !t.assignedAgentId;
    }

    function renderStatusActions(t) {
      var wrap = document.getElementById('statusActions');
      wrap.innerHTML = '';

      if (!isMine(t)) {
        var lock = document.createElement('span');
        lock.className = 'history-status';
        lock.textContent = t.assignedAgent
          ? 'Assigned to ' + t.assignedAgent + ' — assign to yourself to act on it'
          : 'Unassigned — assign to yourself to act on it';
        wrap.appendChild(lock);
        return;
      }

      var moves = STATUS_TRANSITIONS[t.status] || [];
      moves.forEach(function (m) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost btn-inline';
        btn.textContent = m.label;
        // Escalating needs a target + reason first, and resolving needs a
        // summary first, so open the relevant panel instead of transitioning
        // straight away like every other status move does.
        if (m.to === 'Escalated') {
          btn.addEventListener('click', function () { openEscalatePanel(t); });
        } else if (m.to === 'Resolved') {
          btn.addEventListener('click', function () { openResolvePanel(t); });
        } else {
          btn.addEventListener('click', function () { changeStatus(t, m.to); });
        }
        wrap.appendChild(btn);
      });
      if (!moves.length) {
        var note = document.createElement('span');
        note.className = 'history-status';
        note.textContent = t.status === 'Resolved' ? 'Awaiting customer' : (t.status === 'Closed' ? 'Closed' : '');
        if (note.textContent) wrap.appendChild(note);
      }
    }

    // ---- Reassign / escalate ----
    // The reassign select is built from the shared agent directory (GET
    // /api/agents) at open time, so an agent added from the admin console shows
    // up here with no change to this file. It replaced AGENT_ROSTER, a
    // names-only copy with its own fetch — PATCH /assign takes an agent id, so
    // the select needs the full record. The directory has long since loaded by
    // the time a click opens the panel.
    // Drops an internal-only note into the ticket's real comment thread (see
    // postInternalNote above), so reassignments/escalations/resolutions leave
    // the same kind of trail agents already see for internal comments — now
    // visible to every agent/admin viewing this ticket, not just this browser.
    function addInternalNote(ticketId, text) {
      postInternalNote(ticketId, 'agent', agent.name, text);
    }

    var reassignPanel = document.getElementById('reassignPanel');
    var reassignSelect = document.getElementById('reassignSelect');
    var reassignNote = document.getElementById('reassignNote');
    var escalatePanel = document.getElementById('escalatePanel');
    var escalateSelect = document.getElementById('escalateSelect');
    var escalateReason = document.getElementById('escalateReason');
    var resolvePanel = document.getElementById('resolvePanel');
    var resolveSummaryField = document.getElementById('f-resolveSummary');
    var resolveSummaryInput = document.getElementById('resolveSummary');

    function closePanels() {
      reassignPanel.style.display = 'none';
      escalatePanel.style.display = 'none';
      if (resolvePanel) resolvePanel.style.display = 'none';
    }

    function openReassignPanel(t) {
      escalatePanel.style.display = 'none';
      if (resolvePanel) resolvePanel.style.display = 'none';
      reassignSelect.innerHTML = '';
      var unassignedOpt = document.createElement('option');
      unassignedOpt.value = '';
      unassignedOpt.textContent = 'Unassigned';
      if (!t.assignedAgent) unassignedOpt.selected = true;
      reassignSelect.appendChild(unassignedOpt);
      // Option values are agent ids — that's what PATCH /assign takes — with
      // the name shown as the label.
      loadAgents().filter(function (a) { return a.id !== agent.id; }).forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name;
        if (a.id === t.assignedAgentId) opt.selected = true;
        reassignSelect.appendChild(opt);
      });
      reassignNote.value = '';
      clearPanelError(reassignPanel);
      var prompt = document.getElementById('reassignPrompt');
      if (prompt) prompt.textContent = t.assignedAgent ? 'Hand this ticket to another agent' : 'Assign this unclaimed ticket to an agent';
      reassignPanel.style.display = 'block';
    }

    function openEscalatePanel(t) {
      reassignPanel.style.display = 'none';
      if (resolvePanel) resolvePanel.style.display = 'none';
      clearPanelError(escalatePanel);
      escalateSelect.innerHTML = '';
      // An agent can't assign/reassign directly (PATCH /:id/assign stays
      // admin-only) — escalating just picks who it should go to next, and
      // the admin console's reassign dropdown pre-fills from this same
      // choice (suggested_agent_id) instead of showing a blank one.
      var otherAgents = loadAgents().filter(function (a) { return a.id !== agent.id; });
      otherAgents.forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name;
        escalateSelect.appendChild(opt);
      });
      if (!otherAgents.length) {
        var noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'No other agents available';
        escalateSelect.appendChild(noneOpt);
      }
      escalateReason.value = '';
      escalatePanel.style.display = 'block';
    }

    function openResolvePanel(t) {
      if (!resolvePanel) return;
      reassignPanel.style.display = 'none';
      escalatePanel.style.display = 'none';
      resolveSummaryInput.value = '';
      if (resolveSummaryField) resolveSummaryField.classList.remove('invalid');
      resolvePanel.style.display = 'block';
    }

    document.getElementById('reassignBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t) return;
      if (reassignPanel.style.display === 'block') { closePanels(); return; }
      openReassignPanel(t);
    });
    document.getElementById('reassignCancelBtn').addEventListener('click', closePanels);
    document.getElementById('reassignConfirmBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t || !canReassign(t)) { closePanels(); return; }
      var toId = reassignSelect.value; // '' means the Unassigned option was picked
      if (toId === (t.assignedAgentId || '')) { closePanels(); return; }

      // Captured before the request so the note reads correctly regardless of
      // what the server hands back.
      var wasUnassigned = !t.assignedAgentId;
      var from = t.assignedAgent || 'Unassigned';
      var toName = toId ? agentNameForId(toId) : null;
      var note = reassignNote.value.trim();
      var confirmBtn = document.getElementById('reassignConfirmBtn');

      clearPanelError(reassignPanel);
      confirmBtn.disabled = true;
      assignTicket(t, toId, function (updated) {
        confirmBtn.disabled = false;
        storeAgentTicket(updated);
        var noteText = toName
          ? (wasUnassigned ? 'Assigned to ' + toName : 'Reassigned from ' + from + ' to ' + toName)
          : 'Unassigned (was ' + from + ')';
        addInternalNote(updated.id, noteText + (note ? ' — ' + note : '.'));
        closePanels();
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        confirmBtn.disabled = false;
        if (showLatestAgentTicket(err)) return;
        showPanelError(reassignPanel, err.message || 'Unable to update the assignment.');
      });
    });

    document.getElementById('escalateCancelBtn').addEventListener('click', closePanels);
    document.getElementById('escalateConfirmBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t || !isMine(t)) { closePanels(); return; }
      var toId = escalateSelect.value;
      var reason = escalateReason.value.trim();
      clearPanelError(escalatePanel);
      if (!toId) { showPanelError(escalatePanel, 'Choose which agent to escalate this to.'); return; }
      if (!reason) { showPanelError(escalatePanel, 'Enter a reason for escalating.'); return; }
      if (!canTransition(t.status, 'Escalated')) { closePanels(); return; }

      var toName = agentNameForId(toId);
      var escalateConfirmBtnEl = document.getElementById('escalateConfirmBtn');
      escalateConfirmBtnEl.disabled = true;
      changeTicketStatus(t, { status: 'Escalated', escalated_to: toName, escalation_reason: reason, suggested_agent_id: toId }, function (updated) {
        escalateConfirmBtnEl.disabled = false;
        storeAgentTicket(updated);
        addInternalNote(updated.id, 'Escalated to ' + toName + ' — ' + reason);
        closePanels();
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        escalateConfirmBtnEl.disabled = false;
        if (showLatestAgentTicket(err)) return;
        showPanelError(escalatePanel, err.message || 'Unable to escalate this ticket.');
      });
    });

    // Resolving requires a summary — this is the only path that can set a
    // ticket to Resolved, so there's no way to skip leaving one.
    var resolveCancelBtn = document.getElementById('resolveCancelBtn');
    var resolveConfirmBtn = document.getElementById('resolveConfirmBtn');
    if (resolveCancelBtn) resolveCancelBtn.addEventListener('click', closePanels);
    if (resolveConfirmBtn) {
      resolveConfirmBtn.addEventListener('click', function () {
        var t = currentTicket();
        if (!t || !isMine(t)) { closePanels(); return; }
        var summary = resolveSummaryInput.value.trim();
        if (!summary) {
          if (resolveSummaryField) resolveSummaryField.classList.add('invalid');
          resolveSummaryInput.focus();
          return;
        }
        if (resolveSummaryField) resolveSummaryField.classList.remove('invalid');
        if (!canTransition(t.status, 'Resolved')) { closePanels(); return; }

        clearPanelError(resolvePanel);
        resolveConfirmBtn.disabled = true;
        changeTicketStatus(t, { status: 'Resolved', resolution_summary: summary }, function (updated) {
          resolveConfirmBtn.disabled = false;
          storeAgentTicket(updated);
          addInternalNote(updated.id, 'Marked resolved — ' + summary);
          closePanels();
          renderDetail(); renderList(); refreshAgentQueue();
        }, function (err) {
          resolveConfirmBtn.disabled = false;
          if (showLatestAgentTicket(err)) return;
          showPanelError(resolvePanel, err.message || 'Unable to resolve this ticket.');
        });
      });
    }

    // Counted by the server over every ticket this agent can see (GET
    // /api/tickets/stats), not just the loaded page; refreshed with each poll.
    function renderStats() {
      if (!agentStats) return;
      document.getElementById('statOpen').textContent = agentStats.open;
      document.getElementById('statCritical').textContent = agentStats.critical_open;
      document.getElementById('statSlaBreached').textContent = agentStats.sla_breached;
      document.getElementById('statUnassigned').textContent = agentStats.unassigned_open;
      document.getElementById('statResolved').textContent = agentStats.resolved;
      document.getElementById('agentMineCount').textContent = agentStats.mine;
    }

    function renderDetail() {
      var dash = document.getElementById('agentDash');
      var t = currentTicket();

      if (!t) {
        dash.style.display = 'none';
        return;
      }
      dash.style.display = 'block';
      closePanels();

      document.getElementById('dashId').textContent = t.id;
      document.getElementById('dashSubject').textContent = t.subject;
      document.getElementById('dashDescription').textContent = t.description ? t.description : 'No description provided.';
      document.getElementById('dashCategory').textContent = t.category;
      document.getElementById('dashPriority').textContent = t.priority;
      document.getElementById('dashTeam').textContent = t.team;
      renderSlaBox(document.getElementById('dashSla'), t);
      document.getElementById('dashFiles').textContent = t.files ? t.files + ' attached' : 'None';
      document.getElementById('dashEmail').textContent = t.email;
      document.getElementById('dashAgent').textContent = t.assignedAgent || 'Unassigned';

      var dashAttBlock = document.getElementById('dashAttachmentsBlock');
      if (dashAttBlock) {
        if (t.attachments && t.attachments.length) {
          renderAttachmentChips(document.getElementById('dashAttachmentsList'), t.attachments);
          dashAttBlock.style.display = '';
        } else {
          dashAttBlock.style.display = 'none';
        }
      }

      var serviceBox = document.getElementById('dashServiceBox');
      if (serviceBox) {
        if (t.service) {
          document.getElementById('dashService').textContent = t.service;
          serviceBox.style.display = '';
        } else {
          serviceBox.style.display = 'none';
        }
      }

      var badge = document.getElementById('dashStatusBadge');
      badge.textContent = t.status;
      badge.className = 'status-badge ' + statusClass(t.status);

      var assignBtn = document.getElementById('assignToMeBtn');
      assignBtn.disabled = isMine(t);
      assignBtn.textContent = isMine(t) ? 'Assigned to you' : 'Assign to me';
      var reassignBtn = document.getElementById('reassignBtn');
      reassignBtn.disabled = !canReassign(t);
      reassignBtn.textContent = t.assignedAgentId ? 'Reassign…' : 'Assign to…';
      renderStatusActions(t);
      document.getElementById('messageCustomerBtn').setAttribute('href', 'ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&role=agent');
      applyUnreadBadges();

      // Surface whether the customer has confirmed the fix or reopened the ticket.
      var resBanner = document.getElementById('dashResolutionBanner');
      var resText = document.getElementById('dashResolutionText');
      if (resBanner && resText) {
        if (t.status === 'Closed') {
          resBanner.style.display = 'flex';
          resText.innerHTML = 'Customer <strong>confirmed the fix</strong> — ticket closed.';
        } else if (t.status === 'Reopened') {
          resBanner.style.display = 'flex';
          resText.innerHTML = 'Customer <strong>reopened this ticket</strong> — take another look.';
        } else {
          resBanner.style.display = 'none';
        }
      }

      // Flag when the ticket is currently escalated and why.
      var escBanner = document.getElementById('dashEscalationBanner');
      var escText = document.getElementById('dashEscalationText');
      if (escBanner && escText) {
        if (t.status === 'Escalated' && t.escalation) {
          escBanner.style.display = 'flex';
          escText.innerHTML = 'Escalated to <strong>' + escapeHtml(t.escalation.to) + '</strong>' +
            (t.escalation.by ? ' by ' + escapeHtml(t.escalation.by) : '') + ': "' + escapeHtml(t.escalation.reason) + '"';
        } else {
          escBanner.style.display = 'none';
        }
      }

      // Show the resolution summary left when this ticket was marked resolved,
      // so it stays visible to any agent even after the customer reopens it.
      var resSummaryBanner = document.getElementById('dashResolutionSummaryBanner');
      var resSummaryText = document.getElementById('dashResolutionSummaryText');
      if (resSummaryBanner && resSummaryText) {
        if (t.resolutionSummary) {
          resSummaryBanner.style.display = 'flex';
          resSummaryText.textContent = t.resolutionSummary.by
            ? 'Resolution (' + t.resolutionSummary.by + '): ' + t.resolutionSummary.text
            : 'Resolution: ' + t.resolutionSummary.text;
        } else {
          resSummaryBanner.style.display = 'none';
        }
      }

      // Show the customer's CSAT rating, once they've submitted one.
      var csatBanner = document.getElementById('dashCsatBanner');
      if (csatBanner) {
        if (t.csat) {
          csatBanner.style.display = 'flex';
          var csatStars = document.getElementById('dashCsatStars');
          csatStars.innerHTML = '';
          for (var i = 1; i <= 5; i++) {
            var s = document.createElement('span');
            s.className = 'csat-star' + (i <= t.csat.score ? ' active' : '');
            s.textContent = '★';
            csatStars.appendChild(s);
          }
          var csatText = document.getElementById('dashCsatText');
          csatText.textContent = 'Customer rated this ' + t.csat.score + '/5' + (t.csat.comment ? ': "' + t.csat.comment + '"' : '.');
        } else {
          csatBanner.style.display = 'none';
        }
      }
    }

    // `tickets` is one page, already searched and filtered by the server
    // (see agentQueueQuery), so this only draws it.
    function renderList() {
      var listEl = document.getElementById('queueList');
      renderQueuePager(document.getElementById('queuePager'), queueOffset, tickets.length, queueTotal, function (offset) {
        queueOffset = offset;
        refreshAgentQueue();
      });

      listEl.innerHTML = '';

      if (!tickets.length) {
        listEl.innerHTML = '<p class="queue-no-results">No tickets match your search or filters.</p>';
        return;
      }

      var now = Date.now();
      tickets.forEach(function (t) {
        var row = document.createElement('div');
        var alertInfo = slaAlert(t, now);
        row.className = 'history-row ' + statusClass(t.status) + (alertInfo && alertInfo.level === 'breached' ? ' sla-breached-row' : '');
        row.dataset.ticketId = t.id;
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', 'View details for ' + t.subject);
        if (t.id === selectedId) row.classList.add('active');
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(t.id) + '</p>' +
            '<p class="history-subject">' + escapeHtml(t.subject) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            slaAlertChipHtml(t, now) +
            '<span class="history-chip">' + escapeHtml(t.category) + '</span>' +
            '<span class="history-chip">' + escapeHtml(t.priority) + '</span>' +
            '<span class="history-chip">' + (t.assignedAgent ? escapeHtml(t.assignedAgent) : '<span class="history-unassigned">Unassigned</span>') + '</span>' +
            '<span class="history-status">' + escapeHtml(t.status) + '</span>' +
          '</div>';
        row.addEventListener('click', function () { selectTicket(t); renderDetail(); renderList(); });
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTicket(t); renderDetail(); renderList(); }
        });
        listEl.appendChild(row);
      });
      applyUnreadBadges();
    }

    document.getElementById('assignToMeBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t) return;
      var btn = document.getElementById('assignToMeBtn');
      btn.disabled = true; // re-enabled by renderDetail on success
      assignTicket(t, agent.id, function (updated) {
        // Also keeps the poll's signature in step, so it doesn't re-render on
        // top of a change this tab just made.
        storeAgentTicket(updated);
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        btn.disabled = false;
        if (showLatestAgentTicket(err)) return;
        alert(err.message || 'Unable to assign this ticket.');
      });
    });

    document.querySelectorAll('.filter-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        document.querySelectorAll('.filter-chip').forEach(function (c) { c.classList.remove('active'); });
        chip.classList.add('active');
        currentFilter = chip.dataset.filter;
        reloadAgentQueueFromStart();
      });
    });

    // FR-14: search by ticket number/requester/subject, plus status/category/date
    // filters. All of them run on the server, across every ticket, and send
    // the list back to its first page; the selected ticket stays selected.
    var queueSearchInput = document.getElementById('queueSearchInput');
    var queueStatusFilter = document.getElementById('queueStatusFilter');
    var queueCategoryFilter = document.getElementById('queueCategoryFilter');
    var queueDateFilter = document.getElementById('queueDateFilter');
    var queueClearFilters = document.getElementById('queueClearFilters');

    function reloadAgentQueueFromStart() {
      queueOffset = 0;
      refreshAgentQueue();
    }

    if (queueSearchInput) {
      var searchAgentQueue = debounce(function () {
        if (searchQuery === queueSearchInput.value) return;
        searchQuery = queueSearchInput.value;
        reloadAgentQueueFromStart();
      }, 300);
      queueSearchInput.addEventListener('input', searchAgentQueue);
    }
    if (queueStatusFilter) {
      queueStatusFilter.addEventListener('change', function () {
        statusFilter = queueStatusFilter.value;
        reloadAgentQueueFromStart();
      });
    }
    if (queueCategoryFilter) {
      queueCategoryFilter.addEventListener('change', function () {
        categoryFilter = queueCategoryFilter.value;
        reloadAgentQueueFromStart();
      });
    }
    if (queueDateFilter) {
      queueDateFilter.addEventListener('change', function () {
        dateFilter = queueDateFilter.value;
        reloadAgentQueueFromStart();
      });
    }
    if (queueClearFilters) {
      queueClearFilters.addEventListener('click', function () {
        searchQuery = ''; statusFilter = ''; categoryFilter = ''; dateFilter = '';
        if (queueSearchInput) queueSearchInput.value = '';
        if (queueStatusFilter) queueStatusFilter.value = '';
        if (queueCategoryFilter) queueCategoryFilter.value = '';
        if (queueDateFilter) queueDateFilter.value = '';
        reloadAgentQueueFromStart();
      });
    }

    // Shows the load-error or empty state, or else lets the queue show. Pass
    // `failed: true` when the first load errored out (after retries) — kept
    // visually and semantically separate from a genuinely empty queue, which
    // used to render identically and silently. Empty means the agent has no
    // tickets at all; a search or filter that matches nothing only empties
    // the list. Returns whether the queue itself should be drawn.
    function showAgentQueueState(failed) {
      var queueEmptyEl = document.getElementById('queueEmpty');
      var queueErrorEl = document.getElementById('queueLoadError');
      var empty = !failed && !queueTotal && !agentFiltersActive() && !currentTicket();
      if (queueErrorEl) queueErrorEl.style.display = failed ? 'block' : 'none';
      if (queueEmptyEl) queueEmptyEl.style.display = empty ? 'block' : 'none';
      if (failed || empty) {
        document.getElementById('agentDash').style.display = 'none';
        return false;
      }
      return true;
    }

    // ---- FR-4 (agent side): pick up ticket changes made elsewhere ----
    // An admin reassigning/escalating a ticket, or a customer replying, happens
    // in another browser, so the queue polls: every 4s it reloads the current
    // page and the stats (never the whole ticket list). A poll only redraws
    // what changed, keyed on ticketSignature(): redrawing the detail closes
    // any reassign/escalate/resolve panel an agent is mid-typing in.
    var agentKnownSignature = {};
    var agentQueueSeq = 0; // only the newest page request gets shown
    var agentQueueLoaded = false;

    function loadAgentStats() {
      fetchTicketStats(function (stats) { agentStats = stats; renderStats(); });
    }

    // Every poll, page change and filter change comes through here.
    function refreshAgentQueue() {
      var seq = ++agentQueueSeq;
      loadAgentStats();
      fetchTickets(agentQueueQuery(), function (rows, total) {
        if (seq === agentQueueSeq) applyAgentPage(rows, total);
      });
    }

    function applyAgentPage(rows, total) {
      // Past the last page (its tickets were reassigned or filtered away):
      // step back to the last page that has any.
      if (!rows.length && total > 0 && queueOffset > 0) {
        queueOffset = Math.floor((total - 1) / QUEUE_PAGE_SIZE) * QUEUE_PAGE_SIZE;
        refreshAgentQueue();
        return;
      }

      var listChanged = !agentQueueLoaded || total !== queueTotal || rows.length !== tickets.length;
      rows.forEach(function (t, i) {
        var sig = ticketSignature(t);
        if (!tickets[i] || tickets[i].id !== t.id || agentKnownSignature[t.id] !== sig) listChanged = true;
        agentKnownSignature[t.id] = sig;
      });
      tickets = rows;
      queueTotal = total;
      agentQueueLoaded = true;

      var detailChanged = syncAgentSelection();
      if (!showAgentQueueState()) return;
      if (detailChanged) renderDetail();
      if (listChanged || detailChanged) renderList();
    }

    // Keeps the selected ticket current. On this page, its copy comes from the
    // rows; off it (another page, or filtered out) it's fetched on its own, so
    // changing page or filter never loses the selection. A selected ticket
    // that's gone (deleted, or no longer this agent's) gives way to the first
    // ticket on the page. Returns whether the detail needs redrawing now.
    function syncAgentSelection() {
      if (!selectedId) {
        selectTicket(tickets[0]);
        return !!selectedId;
      }
      var onPage = tickets.filter(function (t) { return t.id === selectedId; })[0];
      if (onPage) return takeSelectedAgentTicket(onPage);

      var id = selectedId;
      fetchTicketById(id, function (t) {
        if (selectedId === id && takeSelectedAgentTicket(t)) renderDetail();
      }, function (err) {
        if (selectedId !== id || (err.status !== 404 && err.status !== 403)) return;
        selectTicket(tickets[0]);
        if (showAgentQueueState()) { renderDetail(); renderList(); }
      });
      return false;
    }

    // Swaps in a fresher copy of the selected ticket, unless it's older than
    // the one this tab already has. True if the ticket changed.
    function takeSelectedAgentTicket(t) {
      if (selectedTicket && selectedTicket.id === t.id && t.version < selectedTicket.version) return false;
      var changed = !selectedTicket || ticketSignature(selectedTicket) !== ticketSignature(t);
      selectedTicket = t;
      return changed;
    }

    // Initial load. The agent directory is warmed first because
    // normalizeTicket() reads it to resolve assignedAgent. Wrapped in a named
    // function so the Retry button (shown on the failed-load state) can call
    // it again.
    function loadAgentQueue() {
      withDirectories(function () {
        var seq = ++agentQueueSeq;
        loadAgentStats();
        fetchTicketsWithRetry(agentQueueQuery(), function (rows, total) {
          if (seq === agentQueueSeq) applyAgentPage(rows, total);
        }, function (err) {
          if (err && err.status === 401 && handleAuthExpired()) return;
          if (!agentQueueLoaded) showAgentQueueState(true);
        });
      });
    }
    loadAgentQueue();
    var queueRetryBtn = document.getElementById('queueRetryBtn');
    if (queueRetryBtn) queueRetryBtn.addEventListener('click', loadAgentQueue);

    setInterval(refreshAgentQueue, 4000);

    // SLA warnings depend on the clock as well as the data, so refresh them
    // once a minute even when the poll above sees no change. Deliberately
    // not renderDetail(), which would close any panel mid-edit — only the
    // SLA box in the detail view is updated.
    setInterval(function () {
      if (!agentQueueLoaded) return;
      renderList();
      var t = currentTicket();
      if (t) renderSlaBox(document.getElementById('dashSla'), t);
    }, 60000);
  }

  // ---- Ticket chat (ticket-chat.html): shared thread between agent and customer ----
  var chatThread = document.getElementById('chatThread');
  if (chatThread) {
    var chatParams = new URLSearchParams(window.location.search);
    var chatTicketId = chatParams.get('ticket');
    var chatRoleParam = chatParams.get('role');
    var chatRole = chatRoleParam === 'agent' ? 'agent' : (chatRoleParam === 'admin' ? 'admin' : 'customer');

    var chatActor = null;
    if (chatRole === 'agent') {
      chatActor = readSession('docketAgent');
      if (!chatActor) { window.location.href = 'agent-login.html'; return; }
    } else if (chatRole === 'admin') {
      chatActor = readSession('docketAdmin');
      if (!chatActor) { window.location.href = 'admin-login.html'; return; }
    } else {
      try { chatActor = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { chatActor = null; }
      if (!chatActor) { window.location.href = 'landing.html'; return; }
    }
    var chatActorName = (chatRole === 'agent' || chatRole === 'admin') ? chatActor.name : chatActor.name.split(' ')[0];

    document.getElementById('chatRoleBadge').innerHTML = '<span class="dot"></span>' +
      (chatRole === 'agent' ? 'Agent Console' : chatRole === 'admin' ? 'Admin Console' : 'Customer Portal');
    document.getElementById('chatBackBtn').addEventListener('click', function () {
      window.location.href = chatRole === 'agent' ? 'agent-dashboard.html' : chatRole === 'admin' ? 'admin-dashboard.html' : 'portal.html';
    });

    // The chat header needs the ticket's subject and priority, fetched from
    // the API below. The messages themselves are now fetched the same way
    // (GET /api/tickets/:id/comments) instead of a `docketChat:<id>`
    // localStorage thread, so every viewer of this ticket sees the same
    // conversation regardless of which browser wrote each message.
    var chatTicket = null;
    var chatMessages = [];

    var chatInput = document.getElementById('chatInput');
    var chatSendBtn = document.getElementById('chatSendBtn');
    var chatVisibility = 'public';
    var visToggle = document.getElementById('chatVisibilityToggle');

    var chatEscapeHtml = function (str) {
      return str.replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    };

    // Pending attachments for the message currently being composed
    var chatFiles = [];
    var chatAttachBtn = document.getElementById('chatAttachBtn');
    var chatAttachInput = document.getElementById('chatAttachInput');
    var chatFileListEl = document.getElementById('chatFileList');

    function renderChatFiles() {
      if (!chatFileListEl) return;
      chatFileListEl.innerHTML = '';
      chatFiles.forEach(function (file, i) {
        var chip = document.createElement('span');
        chip.className = 'file-chip';
        chip.innerHTML = '<span>' + chatEscapeHtml(file.name) + '</span>';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', 'Remove ' + file.name);
        btn.textContent = '✕';
        btn.addEventListener('click', function () { chatFiles.splice(i, 1); renderChatFiles(); });
        chip.appendChild(btn);
        chatFileListEl.appendChild(chip);
      });
    }

    if (chatAttachBtn && chatAttachInput) {
      chatAttachBtn.addEventListener('click', function () { chatAttachInput.click(); });
      chatAttachInput.addEventListener('change', function () {
        Array.prototype.forEach.call(chatAttachInput.files, function (f) { chatFiles.push(f); });
        chatAttachInput.value = '';
        renderChatFiles();
      });
    }

    // The ticket's "files attached" count is computed server-side from
    // ticket_attachments (see attachmentCount() in routes/tickets.js), which
    // already only counts a chat attachment once it's on a *public* comment —
    // so there's nothing to do here on send; the portal/agent dashboard picks
    // it up next time they fetch the ticket.

    if ((chatRole === 'agent' || chatRole === 'admin') && visToggle) {
      visToggle.style.display = 'flex';
      visToggle.querySelectorAll('.vis-chip').forEach(function (chip) {
        chip.addEventListener('click', function () {
          visToggle.querySelectorAll('.vis-chip').forEach(function (c) { c.classList.remove('active'); });
          chip.classList.add('active');
          chatVisibility = chip.dataset.visibility;
          chatSendBtn.textContent = chatVisibility === 'internal' ? 'Add note' : 'Send';
          chatInput.placeholder = chatVisibility === 'internal'
            ? 'Add an internal note — not visible to the customer'
            : 'Type a message… share the steps to fix this issue';
        });
      });
    }

    // Renders whatever `chatMessages` currently holds (kept in memory,
    // refreshed from the API by the initial load and the poll below).
    function renderChatMessages() {
      var msgs = chatMessages;
      // Customers only ever see public comments; internal notes are agent/team-only.
      if (chatRole === 'customer') {
        msgs = msgs.filter(function (m) { return m.visibility !== 'internal'; });
      }
      chatThread.innerHTML = '';
      if (!msgs.length) {
        chatThread.innerHTML = '<p class="chat-empty">No messages yet — say hello or share the steps to fix this.</p>';
        return;
      }
      msgs.forEach(function (m) {
        var isInternal = m.visibility === 'internal';
        var mine = m.from === chatRole;
        var bubble = document.createElement('div');
        bubble.className = 'chat-bubble ' + (isInternal ? 'internal' : (mine ? 'out' : 'in'));
        var label = isInternal
          ? (mine ? 'You · Internal note' : chatEscapeHtml(m.name) + ' · Internal note')
          : (mine ? 'You' : chatEscapeHtml(m.name));
        var filesHtml = '';
        if (m.files && m.files.length) {
          // GET /api/attachments/:id requires an Authorization header, which
          // a plain href can't send — chips carry the id as a data attribute
          // instead, and get a click handler wired up below that fetches the
          // file with the current actor's token (see downloadAttachment()).
          filesHtml = '<div class="chat-attachments">' + m.files.map(function (f) {
            var isObj = f && typeof f === 'object';
            var name = isObj ? f.filename : f;
            var id = isObj ? f.id : null;
            return id != null
              ? '<a class="chat-attachment-chip" href="#" data-attachment-id="' + escapeHtml(id) + '">📎 ' + chatEscapeHtml(name) + '</a>'
              : '<span class="chat-attachment-chip">📎 ' + chatEscapeHtml(name) + '</span>';
          }).join('') + '</div>';
        }
        bubble.innerHTML =
          '<span class="chat-name">' + label + '</span>' +
          (m.text ? chatEscapeHtml(m.text) : '') +
          filesHtml +
          '<span class="chat-time">' + escapeHtml(m.time) + '</span>';
        var downloadableFiles = m.files.filter(function (f) { return f && typeof f === 'object' && f.id != null; });
        bubble.querySelectorAll('.chat-attachment-chip[data-attachment-id]').forEach(function (chip, i) {
          var f = downloadableFiles[i];
          chip.addEventListener('click', function (e) {
            e.preventDefault();
            previewAttachment(chip.getAttribute('data-attachment-id'), f && f.filename);
          });
        });
        chatThread.appendChild(bubble);
      });
      chatThread.scrollTop = chatThread.scrollHeight;
    }

    function sendChatMessage() {
      var text = chatInput.value.trim();
      if (!text && !chatFiles.length) return;
      var visibility = ((chatRole === 'agent' || chatRole === 'admin') && chatVisibility === 'internal') ? 'internal' : 'public';
      var filesToSend = chatFiles.slice();

      chatSendBtn.disabled = true;
      // Same read-before-send pattern as ticket creation: the files are
      // read into base64 client-side, then posted alongside the message
      // text in one comment.
      readFilesAsAttachments(filesToSend)
        .then(function (attachments) {
          postComment(chatTicket.id, chatRole, chatActorName, text, visibility, attachments, function (comment) {
            chatSendBtn.disabled = false;
            chatMessages.push(comment);
            chatInput.value = '';
            chatFiles = [];
            renderChatFiles();
            renderChatMessages();
          }, function (err) {
            chatSendBtn.disabled = false;
            alert(err.message || 'Unable to send that message. Please try again.');
          });
        })
        .catch(function (err) {
          chatSendBtn.disabled = false;
          alert(err.message || 'Unable to attach one of those files. Please try again.');
        });
    }

    function initChat() {
      if (!chatTicket) {
        document.getElementById('chatTicketId').textContent = 'Ticket not found';
        document.getElementById('chatTicketSubject').textContent = '';
        document.getElementById('chatTicketPriority').style.display = 'none';
        chatInput.disabled = true;
        chatSendBtn.disabled = true;
        if (chatAttachBtn) chatAttachBtn.disabled = true;
        chatThread.innerHTML = '<p class="chat-empty">This ticket could not be found.</p>';
        return;
      }
      document.getElementById('chatTicketId').textContent = chatTicket.id;
      document.getElementById('chatTicketSubject').textContent = chatTicket.subject;
      document.getElementById('chatTicketPriority').textContent = chatTicket.priority;

      chatSendBtn.addEventListener('click', sendChatMessage);
      chatInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChatMessage(); }
      });

      renderChatMessages();
      markChatRead();
    }

    // GET /api/tickets/:id — a 404 (or a bad ?ticket= param) falls through to
    // initChat's existing "not found" branch, which disables the composer.
    // Comments are only fetched once the ticket itself is confirmed to exist.
    fetch(API_BASE + '/api/tickets/' + encodeURIComponent(chatTicketId), { headers: authHeaders() })
      .then(function (response) {
        if (response.status === 401 && handleAuthExpired()) return null;
        return response.ok ? response.json() : null;
      })
      .then(function (row) {
        if (!row) { initChat(); return; }
        chatTicket = normalizeTicket(row);
        fetchComments(chatTicket.id, function (comments) {
          chatMessages = comments;
          initChat();
        }, function () {
          chatMessages = [];
          initChat();
        });
      })
      .catch(function (err) {
        console.error('Chat ticket load error:', err);
        initChat();
      });

    // Read receipts for the unread badges / email reminders: whatever is on
    // screen counts as read, but only while the tab is actually visible — a
    // chat left open in a background tab shouldn't swallow new messages.
    var chatLastMarkedId = 0;
    function markChatRead() {
      if (!chatTicket || document.hidden) return;
      var maxId = chatMessages.reduce(function (max, m) { return m.id > max ? m.id : max; }, 0);
      if (maxId <= chatLastMarkedId) return;
      chatLastMarkedId = maxId;
      fetch(API_BASE + '/api/tickets/' + encodeURIComponent(chatTicket.id) + '/comments/read', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({ up_to_id: maxId })
      })
        .then(function (response) { if (!response.ok) throw new Error('mark read failed (' + response.status + ')'); })
        .catch(function (err) {
          chatLastMarkedId = 0; // try again on the next poll
          console.error('Chat read receipt:', err);
        });
    }
    document.addEventListener('visibilitychange', markChatRead);

    // Live updates: the other side of this conversation (customer vs. agent/
    // admin) is very likely on a different device entirely, so — same
    // pattern as the ticket queues — poll for new comments rather than
    // relying on a same-browser signal that will never fire here.
    setInterval(function () {
      if (!chatTicket) return;
      fetchComments(chatTicket.id, function (comments) {
        if (comments.length !== chatMessages.length) {
          chatMessages = comments;
          renderChatMessages();
        }
        markChatRead();
      });
    }, 4000);
  }

  // ---- Admin console (admin-dashboard.html): sitewide queue overview, assign/reassign
  // any ticket regardless of who currently holds it, and manage the agent directory ----
  var adminConsole = document.getElementById('adminConsole');
  if (adminConsole) {
    var adminUser = readSession('docketAdmin');
    if (!adminUser) {
      window.location.href = 'admin-login.html';
      return;
    }

    var adminInitials = adminUser.name.trim().split(/\s+/).map(function (p) { return p[0]; }).slice(0, 2).join('').toUpperCase() || '?';
    document.getElementById('adminInitials').textContent = adminInitials;
    document.getElementById('adminName').textContent = adminUser.name;
    document.getElementById('adminId').textContent = adminUser.id;
    document.getElementById('adminEmailDisplay').textContent = adminUser.email;
    document.getElementById('adminChipInitials').textContent = adminInitials;
    document.getElementById('adminChipName').textContent = adminUser.name.split(' ')[0];

    function adminSignOut() {
      clearSession('docketAdmin');
      window.location.href = 'admin-login.html';
    }
    document.getElementById('adminLogoutBtn').addEventListener('click', adminSignOut);
    wireSignOutEverywhere('adminSignOutAllBtn', adminSignOut);

    // Load the agent directory once up front (see refreshAgentDirectory above);
    // everything below reads the synchronous loadAgents() cache and just gets
    // re-rendered here once the real data is in.
    refreshAgentDirectory(function () {
      renderAdminStats();
      populateAssigneeFilter();
      var agentsPanel = document.getElementById('adminAgentsPanel');
      if (agentsPanel && agentsPanel.style.display !== 'none') renderAgentDirectory();
    });

    // Tickets — fetched from the API at the bottom of this block, the same
    // GET /api/tickets the agent queue reads, so the two consoles are looking
    // at one source of truth again rather than a shared localStorage array.
    var adminTickets = [];

    // (persistAdminTickets is gone — the admin console's only write was
    // assignment, which now goes through PATCH /api/tickets/:id/assign.)

    function adminStatusClass(status) {
      if (status === 'Resolved') return 'status-resolved';
      if (status === 'Closed') return 'status-closed';
      if (status === 'Reopened') return 'status-reopened';
      if (status === 'In Progress') return 'status-progress';
      if (status === 'Waiting') return 'status-waiting';
      if (status === 'Escalated') return 'status-escalated';
      return '';
    }
    // `adminTickets` is the loaded page only; adminQueueTotal is how many
    // tickets match the current search and filters in all.
    var adminQueueOffset = 0;
    var adminQueueTotal = 0;
    var adminStats = null; // GET /api/tickets/stats, for the stat cards

    var adminSelectedId = null;
    // The selected ticket's latest copy, kept apart from `adminTickets` so the
    // selection stays put when a page or filter change leaves it off the list.
    var adminSelectedTicket = null;
    // adminAssigneeFilter is an agent id, 'unassigned', or '' for anyone.
    var adminSearchQuery = '', adminStatusFilter = '', adminCategoryFilter = '', adminAssigneeFilter = '';

    function currentAdminTicket() {
      return adminSelectedTicket && adminSelectedTicket.id === adminSelectedId ? adminSelectedTicket : null;
    }

    function selectAdminTicket(t) {
      adminSelectedId = t ? t.id : null;
      adminSelectedTicket = t || null;
    }

    // Takes in a ticket this tab just changed, wherever it's shown.
    function storeAdminTicket(updated) {
      replaceTicketIn(adminTickets, updated);
      if (adminSelectedTicket && adminSelectedTicket.id === updated.id) adminSelectedTicket = updated;
      adminKnownSignature[updated.id] = ticketSignature(updated);
    }

    // The page the list shows, as GET /api/tickets query parameters.
    function adminQueueQuery() {
      return {
        limit: QUEUE_PAGE_SIZE,
        offset: adminQueueOffset,
        search: adminSearchQuery.trim(),
        status: adminStatusFilter,
        category: adminCategoryFilter,
        assigned_agent_id: adminAssigneeFilter
      };
    }

    function adminFiltersActive() {
      return !!(adminSearchQuery.trim() || adminStatusFilter || adminCategoryFilter || adminAssigneeFilter);
    }

    // Counted by the server over every ticket (GET /api/tickets/stats), not
    // just the loaded page; refreshed with each poll.
    function renderAdminStats() {
      document.getElementById('adminSidebarAgentCount').textContent = loadAgents().length;
      if (!adminStats) return;
      document.getElementById('adminStatOpen').textContent = adminStats.open;
      document.getElementById('adminStatCritical').textContent = adminStats.critical_open;
      document.getElementById('adminStatSlaBreached').textContent = adminStats.sla_breached;
      document.getElementById('adminStatUnassigned').textContent = adminStats.unassigned_open;
      document.getElementById('adminStatResolved').textContent = adminStats.resolved;
      document.getElementById('adminSidebarTicketCount').textContent = adminStats.total;
    }

    // Same internal-note trail agents leave for reassign/escalate, so an admin's
    // assignment shows up in the ticket's real comment thread too. Posted as
    // author_type 'admin' with "(Admin)" folded into the name so agents
    // viewing the same thread can tell it apart from a regular agent note.
    function addAdminNote(ticketId, text) {
      postInternalNote(ticketId, 'admin', adminUser.name + ' (Admin)', text);
    }

    var adminAssignPanel = document.getElementById('adminAssignPanel');
    var adminAssignSelect = document.getElementById('adminAssignSelect');
    var adminAssignNote = document.getElementById('adminAssignNote');

    function openAdminAssignPanel(t) {
      adminAssignSelect.innerHTML = '';
      // An escalating agent's suggested_agent_id (see openEscalatePanel) only
      // pre-selects here when the ticket has no current assignee — an actual
      // assignment always takes priority over a stale suggestion.
      var preselectId = t.assignedAgentId || t.suggestedAgentId;
      var unassignedOpt = document.createElement('option');
      unassignedOpt.value = '';
      unassignedOpt.textContent = 'Unassigned';
      if (!preselectId) unassignedOpt.selected = true;
      adminAssignSelect.appendChild(unassignedOpt);
      // Option values are agent ids — what PATCH /assign takes — labelled by name.
      loadAgents().forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name + (!t.assignedAgentId && a.id === t.suggestedAgentId ? ' (suggested)' : '');
        if (a.id === preselectId) opt.selected = true;
        adminAssignSelect.appendChild(opt);
      });
      adminAssignNote.value = '';
      clearPanelError(adminAssignPanel);
      adminAssignPanel.style.display = 'block';
    }
    function closeAdminAssignPanel() { adminAssignPanel.style.display = 'none'; }

    document.getElementById('adminAssignBtn').addEventListener('click', function () {
      var t = currentAdminTicket();
      if (!t) return;
      if (adminAssignPanel.style.display === 'block') { closeAdminAssignPanel(); return; }
      openAdminAssignPanel(t);
    });
    document.getElementById('adminAssignCancelBtn').addEventListener('click', closeAdminAssignPanel);
    document.getElementById('adminAssignConfirmBtn').addEventListener('click', function () {
      var t = currentAdminTicket();
      if (!t) return;
      var toId = adminAssignSelect.value; // '' means the Unassigned option was picked
      if (toId === (t.assignedAgentId || '')) { closeAdminAssignPanel(); return; }

      var from = t.assignedAgent || 'Unassigned';
      var toName = toId ? agentNameForId(toId) : null;
      var note = adminAssignNote.value.trim();
      var confirmBtn = document.getElementById('adminAssignConfirmBtn');

      clearPanelError(adminAssignPanel);
      confirmBtn.disabled = true;
      assignTicket(t, toId, function (updated) {
        confirmBtn.disabled = false;
        storeAdminTicket(updated);
        var noteText = toName
          ? (from === 'Unassigned' ? 'Assigned to ' + toName : 'Reassigned from ' + from + ' to ' + toName)
          : 'Unassigned (was ' + from + ')';
        addAdminNote(updated.id, noteText + ' by an admin' + (note ? ' — ' + note : '.'));
        closeAdminAssignPanel();
        renderAdminDetail(); renderAdminList(); refreshAdminConsole();
      }, function (err) {
        confirmBtn.disabled = false;
        if (err && err.latest) {
          // Refused as stale (409): show the ticket as it is now.
          storeAdminTicket(err.latest);
          closeAdminAssignPanel();
          renderAdminDetail(); renderAdminList(); refreshAdminConsole();
          alert(err.message);
          return;
        }
        showPanelError(adminAssignPanel, err.message || 'Unable to update the assignment.');
      });
    });

    // Shared by the ticket and agent delete buttons — both are admin-only
    // DELETE routes that only need a success/failure back.
    function adminDelete(path) {
      return fetch(API_BASE + path, { method: 'DELETE', headers: authHeaders() })
        .then(function (response) {
          if (response.status === 401 && handleAuthExpired()) return new Promise(function () {});
          if (response.ok) return null;
          return response.json().catch(function () { return {}; }).then(function (data) {
            throw new Error(data.error || 'Request failed.');
          });
        });
    }

    document.getElementById('adminDeleteTicketBtn').addEventListener('click', function () {
      var t = currentAdminTicket();
      if (!t) return;
      if (!confirm('Permanently delete ' + t.id + ' ("' + t.subject + '")? Its conversation and attachments will be deleted too. This cannot be undone.')) return;

      var btn = this;
      btn.disabled = true;
      adminDelete('/api/tickets/' + encodeURIComponent(t.id))
        .then(function () {
          delete adminKnownSignature[t.id];
          // Reload so the page's next ticket moves up and gets selected.
          if (adminSelectedId === t.id) selectAdminTicket(null);
          refreshAdminConsole();
        })
        .catch(function (err) { alert(err.message || 'Unable to delete this ticket.'); })
        .finally(function () { btn.disabled = false; });
    });

    function renderAdminDetail() {
      var dash = document.getElementById('adminDash');
      var t = currentAdminTicket();
      if (!t) { dash.style.display = 'none'; return; }
      dash.style.display = 'block';
      closeAdminAssignPanel();

      document.getElementById('adminDashId').textContent = t.id;
      document.getElementById('adminDashSubject').textContent = t.subject;
      document.getElementById('adminDashDescription').textContent = t.description ? t.description : 'No description provided.';
      document.getElementById('adminDashCategory').textContent = t.category;
      document.getElementById('adminDashPriority').textContent = t.priority;
      document.getElementById('adminDashTeam').textContent = t.team;
      renderSlaBox(document.getElementById('adminDashSla'), t);
      document.getElementById('adminDashFiles').textContent = t.files ? t.files + ' attached' : 'None';
      document.getElementById('adminDashEmail').textContent = t.email;
      document.getElementById('adminDashAgent').textContent = t.assignedAgent || 'Unassigned';

      var adminAttBlock = document.getElementById('adminDashAttachmentsBlock');
      if (adminAttBlock) {
        if (t.attachments && t.attachments.length) {
          renderAttachmentChips(document.getElementById('adminDashAttachmentsList'), t.attachments);
          adminAttBlock.style.display = '';
        } else {
          adminAttBlock.style.display = 'none';
        }
      }

      var badge = document.getElementById('adminDashStatusBadge');
      badge.textContent = t.status;
      badge.className = 'status-badge ' + adminStatusClass(t.status);

      // Mirrors the server's own PATCH /:id/assign guard (and the agent
      // dashboard's canReassign) — Resolved is awaiting the customer's
      // confirm-fix/reopen call, and Closed is done, so swapping the agent
      // on either doesn't make sense.
      var assignLocked = t.status === 'Closed' || t.status === 'Resolved';
      var adminAssignBtnEl = document.getElementById('adminAssignBtn');
      adminAssignBtnEl.disabled = assignLocked;
      adminAssignBtnEl.title = assignLocked ? 'Cannot reassign a ' + t.status.toLowerCase() + ' ticket.' : '';

      var serviceBox = document.getElementById('adminDashServiceBox');
      if (t.service) {
        document.getElementById('adminDashService').textContent = t.service;
        serviceBox.style.display = '';
      } else {
        serviceBox.style.display = 'none';
      }

      var escBanner = document.getElementById('adminDashEscalationBanner');
      var escText = document.getElementById('adminDashEscalationText');
      if (t.status === 'Escalated' && t.escalation) {
        escBanner.style.display = 'flex';
        escText.innerHTML = 'Escalated to <strong>' + escapeHtml(t.escalation.to) + '</strong>' +
          (t.escalation.by ? ' by ' + escapeHtml(t.escalation.by) : '') + ': "' + escapeHtml(t.escalation.reason) + '"';
      } else {
        escBanner.style.display = 'none';
      }

      document.getElementById('adminOpenChatBtn').setAttribute('href', 'ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&role=admin');
    }

    // `adminTickets` is one page, already searched and filtered by the server
    // (see adminQueueQuery), so this only draws it.
    function renderAdminList() {
      var listEl = document.getElementById('adminQueueList');
      renderQueuePager(document.getElementById('adminQueuePager'), adminQueueOffset, adminTickets.length, adminQueueTotal, function (offset) {
        adminQueueOffset = offset;
        refreshAdminConsole();
      });

      listEl.innerHTML = '';
      if (!adminTickets.length) {
        listEl.innerHTML = '<p class="queue-no-results">No tickets match your search or filters.</p>';
        return;
      }

      var now = Date.now();
      adminTickets.forEach(function (t) {
        var row = document.createElement('div');
        var alertInfo = slaAlert(t, now);
        row.className = 'history-row ' + adminStatusClass(t.status) + (alertInfo && alertInfo.level === 'breached' ? ' sla-breached-row' : '');
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', 'View details for ' + t.subject);
        if (t.id === adminSelectedId) row.classList.add('active');
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(t.id) + '</p>' +
            '<p class="history-subject">' + escapeHtml(t.subject) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            slaAlertChipHtml(t, now) +
            '<span class="history-chip">' + escapeHtml(t.category) + '</span>' +
            '<span class="history-chip">' + escapeHtml(t.priority) + '</span>' +
            '<span class="history-chip">' + (t.assignedAgent ? escapeHtml(t.assignedAgent) : '<span class="history-unassigned">Unassigned</span>') + '</span>' +
            '<span class="history-status">' + escapeHtml(t.status) + '</span>' +
          '</div>';
        row.addEventListener('click', function () { selectAdminTicket(t); renderAdminDetail(); renderAdminList(); });
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectAdminTicket(t); renderAdminDetail(); renderAdminList(); }
        });
        listEl.appendChild(row);
      });
    }

    var aqAssignee = document.getElementById('adminQueueAssigneeFilter');
    // Re-runnable (not just a one-time forEach) so it can be called again once
    // refreshAgentDirectory's fetch resolves, without duplicating options.
    function populateAssigneeFilter() {
      if (!aqAssignee) return;
      Array.prototype.slice.call(aqAssignee.querySelectorAll('option[data-agent-option]')).forEach(function (opt) { opt.remove(); });
      // Values are agent ids, which is what the server filters on.
      loadAgents().forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name;
        opt.setAttribute('data-agent-option', '1');
        aqAssignee.appendChild(opt);
      });
      // Rebuilding the options drops the selection; put it back.
      aqAssignee.value = adminAssigneeFilter;
    }
    populateAssigneeFilter();

    // Search and filters run on the server, across every ticket, and send the
    // list back to its first page; the selected ticket stays selected.
    var aqSearch = document.getElementById('adminQueueSearchInput');
    var aqStatus = document.getElementById('adminQueueStatusFilter');
    var aqCategory = document.getElementById('adminQueueCategoryFilter');
    var aqClear = document.getElementById('adminQueueClearFilters');
    function reloadAdminConsoleFromStart() {
      adminQueueOffset = 0;
      refreshAdminConsole();
    }
    if (aqSearch) {
      aqSearch.addEventListener('input', debounce(function () {
        if (adminSearchQuery === aqSearch.value) return;
        adminSearchQuery = aqSearch.value;
        reloadAdminConsoleFromStart();
      }, 300));
    }
    if (aqStatus) aqStatus.addEventListener('change', function () { adminStatusFilter = aqStatus.value; reloadAdminConsoleFromStart(); });
    if (aqCategory) aqCategory.addEventListener('change', function () { adminCategoryFilter = aqCategory.value; reloadAdminConsoleFromStart(); });
    if (aqAssignee) aqAssignee.addEventListener('change', function () { adminAssigneeFilter = aqAssignee.value; reloadAdminConsoleFromStart(); });
    if (aqClear) {
      aqClear.addEventListener('click', function () {
        adminSearchQuery = ''; adminStatusFilter = ''; adminCategoryFilter = ''; adminAssigneeFilter = '';
        if (aqSearch) aqSearch.value = '';
        if (aqStatus) aqStatus.value = '';
        if (aqCategory) aqCategory.value = '';
        if (aqAssignee) aqAssignee.value = '';
        reloadAdminConsoleFromStart();
      });
    }

    // Shows the load-error or empty state, or else lets the queue show. Pass
    // `failed: true` when the first load errored out (after retries) — see
    // showAgentQueueState in the agent queue for why the two are kept apart.
    // Returns whether the queue itself should be drawn.
    function showAdminQueueState(failed) {
      var adminQueueEmptyEl = document.getElementById('adminQueueEmpty');
      var adminQueueErrorEl = document.getElementById('adminQueueLoadError');
      var empty = !failed && !adminQueueTotal && !adminFiltersActive() && !currentAdminTicket();
      if (adminQueueErrorEl) adminQueueErrorEl.style.display = failed ? 'block' : 'none';
      if (adminQueueEmptyEl) adminQueueEmptyEl.style.display = empty ? 'block' : 'none';
      if (failed || empty) {
        document.getElementById('adminDash').style.display = 'none';
        return false;
      }
      return true;
    }

    // ---- FR-4 (admin side): pick up ticket changes made elsewhere ----
    // Same as the agent queue: every 4s the console reloads the current page
    // and the stats, and only redraws what changed. Kept as a separate copy
    // here since it drives a different ticket array and set of render
    // functions.
    var adminKnownSignature = {};
    var adminQueueSeq = 0; // only the newest page request gets shown
    var adminQueueLoaded = false;

    function loadAdminStats() {
      fetchTicketStats(function (stats) {
        var countsChanged = !adminStats ||
          JSON.stringify(adminStats.assigned_by_agent) !== JSON.stringify(stats.assigned_by_agent);
        adminStats = stats;
        renderAdminStats();
        // The agent directory shows each agent's ticket count. Only redrawn
        // when a count moves, so the poll doesn't swap its rows mid-click.
        var agentsPanel = document.getElementById('adminAgentsPanel');
        if (countsChanged && agentsPanel && agentsPanel.style.display !== 'none') renderAgentDirectory();
      });
    }

    // Every poll, page change and filter change comes through here.
    function refreshAdminConsole() {
      var seq = ++adminQueueSeq;
      loadAdminStats();
      fetchTickets(adminQueueQuery(), function (rows, total) {
        if (seq === adminQueueSeq) applyAdminPage(rows, total);
      });
    }

    function applyAdminPage(rows, total) {
      // Past the last page (its tickets were deleted or filtered away): step
      // back to the last page that has any.
      if (!rows.length && total > 0 && adminQueueOffset > 0) {
        adminQueueOffset = Math.floor((total - 1) / QUEUE_PAGE_SIZE) * QUEUE_PAGE_SIZE;
        refreshAdminConsole();
        return;
      }

      var listChanged = !adminQueueLoaded || total !== adminQueueTotal || rows.length !== adminTickets.length;
      rows.forEach(function (t, i) {
        var sig = ticketSignature(t);
        if (!adminTickets[i] || adminTickets[i].id !== t.id || adminKnownSignature[t.id] !== sig) listChanged = true;
        adminKnownSignature[t.id] = sig;
      });
      adminTickets = rows;
      adminQueueTotal = total;
      adminQueueLoaded = true;

      var detailChanged = syncAdminSelection();
      if (!showAdminQueueState()) return;
      if (detailChanged) renderAdminDetail();
      if (listChanged || detailChanged) renderAdminList();
    }

    // Keeps the selected ticket current, fetching it on its own when it isn't
    // on this page — see syncAgentSelection in the agent queue. A deleted
    // ticket gives way to the first one on the page.
    function syncAdminSelection() {
      if (!adminSelectedId) {
        selectAdminTicket(adminTickets[0]);
        return !!adminSelectedId;
      }
      var onPage = adminTickets.filter(function (t) { return t.id === adminSelectedId; })[0];
      if (onPage) return takeSelectedAdminTicket(onPage);

      var id = adminSelectedId;
      fetchTicketById(id, function (t) {
        if (adminSelectedId === id && takeSelectedAdminTicket(t)) renderAdminDetail();
      }, function (err) {
        if (adminSelectedId !== id || err.status !== 404) return;
        selectAdminTicket(adminTickets[0]);
        if (showAdminQueueState()) { renderAdminDetail(); renderAdminList(); }
      });
      return false;
    }

    function takeSelectedAdminTicket(t) {
      if (adminSelectedTicket && adminSelectedTicket.id === t.id && t.version < adminSelectedTicket.version) return false;
      var changed = !adminSelectedTicket || ticketSignature(adminSelectedTicket) !== ticketSignature(t);
      adminSelectedTicket = t;
      return changed;
    }

    // Initial load — the agent directory first, same reason as the agent
    // queue: normalizeTicket() resolves assignee names from it. Wrapped in a
    // named function so the Retry button (shown on the failed-load state)
    // can call it again.
    function loadAdminConsole() {
      withDirectories(function () {
        var seq = ++adminQueueSeq;
        populateAssigneeFilter();
        loadAdminStats();
        fetchTicketsWithRetry(adminQueueQuery(), function (rows, total) {
          if (seq === adminQueueSeq) applyAdminPage(rows, total);
        }, function (err) {
          if (err && err.status === 401 && handleAuthExpired()) return;
          if (!adminQueueLoaded) showAdminQueueState(true);
        });
      });
    }
    loadAdminConsole();
    var adminQueueRetryBtn = document.getElementById('adminQueueRetryBtn');
    if (adminQueueRetryBtn) adminQueueRetryBtn.addEventListener('click', loadAdminConsole);

    setInterval(refreshAdminConsole, 4000);

    // Once-a-minute SLA refresh — see the matching block in the agent queue.
    setInterval(function () {
      if (!adminQueueLoaded) return;
      renderAdminList();
      var t = currentAdminTicket();
      if (t) renderSlaBox(document.getElementById('adminDashSla'), t);
    }, 60000);

    // ---- Tabs: Tickets / Agents / Audit Logs / Reports ----
    document.querySelectorAll('.admin-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('.admin-tab').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        var tab = btn.dataset.tab;
        document.getElementById('adminTicketsPanel').style.display = tab === 'tickets' ? '' : 'none';
        document.getElementById('adminAgentsPanel').style.display = tab === 'agents' ? '' : 'none';
        document.getElementById('adminAuditPanel').style.display = tab === 'audit' ? '' : 'none';
        document.getElementById('adminReportsPanel').style.display = tab === 'reports' ? '' : 'none';
        document.getElementById('adminHelpPanel').style.display = tab === 'help' ? '' : 'none';
        if (tab === 'agents') renderAgentDirectory();
        if (tab === 'audit') loadAuditFacets(function () { loadAuditLogs(); });
        if (tab === 'reports') loadReportSummary();
        if (tab === 'help') loadAccountHelp();
      });
    });

    // ---- Account Help tab: "can't remember my email" requests ----
    var accountHelpStatus = 'open';

    function setAccountHelpOpenCount(n) {
      var badge = document.getElementById('accountHelpOpenCount');
      badge.textContent = n;
      badge.style.display = n ? '' : 'none';
    }

    function updateAccountHelp(id, body) {
      return fetch(API_BASE + '/api/account-help/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify(body)
      }).then(function (response) {
        if (response.status === 401 && handleAuthExpired()) return new Promise(function () {});
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok) throw new Error(data.error || 'Unable to update this request.');
          return data;
        });
      });
    }

    function renderAccountHelpRequest(r) {
      var card = document.createElement('div');
      card.className = 'help-request' + (r.status === 'resolved' ? ' resolved' : '');

      var facts = [
        ['Contact email', r.contact_email],
        ['Phone', r.phone],
        ['Organization', r.organization]
      ].filter(function (f) { return f[1]; });

      var matches = r.possible_matches || [];
      var matchesHtml = matches.length
        ? matches.map(function (m) {
            return '<div class="help-match">' +
              '<span class="history-id">' + escapeHtml(m.id) + '</span>' +
              '<strong>' + escapeHtml(m.full_name) + '</strong>' +
              '<span>' + escapeHtml(m.email) + '</span>' +
              (m.phone ? '<span>' + escapeHtml(m.phone) + '</span>' : '') +
              (m.organization ? '<span>' + escapeHtml(m.organization) + '</span>' : '') +
              '<span class="history-chip">' + escapeHtml(m.ticket_count) + ' ticket' + (Number(m.ticket_count) === 1 ? '' : 's') + '</span>' +
              (r.status === 'open'
                ? '<button class="btn-ghost btn-small help-notify" type="button" data-user-id="' + escapeHtml(m.id) + '">Send sign-in details</button>'
                : '') +
            '</div>';
          }).join('')
        : '<p class="help-none">No customer shares this name, email or phone. Search the Tickets tab by other details they gave.</p>';

      card.innerHTML =
        '<div class="help-head">' +
          '<div>' +
            '<p class="history-id">#' + escapeHtml(r.id) + ' · ' + escapeHtml(new Date(r.created_at).toLocaleString()) + '</p>' +
            '<p class="history-subject">' + escapeHtml(r.full_name) + '</p>' +
          '</div>' +
          '<span class="history-status">' + (r.status === 'resolved' ? 'Resolved' : 'Open') + '</span>' +
        '</div>' +
        '<div class="history-meta">' +
          facts.map(function (f) { return '<span class="history-chip">' + escapeHtml(f[0]) + ': ' + escapeHtml(f[1]) + '</span>'; }).join('') +
        '</div>' +
        (r.details ? '<p class="help-details">' + escapeHtml(r.details) + '</p>' : '') +
        '<p class="help-label">Possible matches</p>' +
        '<div class="help-matches">' + matchesHtml + '</div>' +
        (r.status === 'resolved'
          ? '<p class="help-resolution">Resolved' + (r.resolved_by_name ? ' by ' + escapeHtml(r.resolved_by_name) : '') +
              (r.resolved_at ? ' on ' + escapeHtml(new Date(r.resolved_at).toLocaleString()) : '') +
              (r.resolution_note ? ': ' + escapeHtml(r.resolution_note) : '.') + '</p>' +
            '<div class="action-row"><button class="btn-ghost btn-inline help-reopen" type="button">Reopen</button></div>'
          : '<div class="field" style="margin:14px 0 10px;">' +
              '<label>Resolution note <span class="opt">(optional)</span></label>' +
              '<textarea class="help-note" maxlength="1000" placeholder="e.g. Emailed them: account is under j•••@example.com"></textarea>' +
            '</div>' +
            '<div class="err help-err"></div>' +
            '<div class="action-row"><button class="btn-amber btn-inline help-resolve" type="button">Mark resolved</button></div>');

      var errEl = card.querySelector('.help-err');
      var resolveBtn = card.querySelector('.help-resolve');
      var reopenBtn = card.querySelector('.help-reopen');
      var actionBtn = resolveBtn || reopenBtn;
      actionBtn.addEventListener('click', function () {
        actionBtn.disabled = true;
        if (errEl) errEl.style.display = 'none';
        var body = resolveBtn
          ? { status: 'resolved', note: card.querySelector('.help-note').value.trim() }
          : { status: 'open' };
        updateAccountHelp(r.id, body)
          .then(function () { loadAccountHelp(); })
          .catch(function (err) {
            actionBtn.disabled = false;
            if (errEl) { errEl.textContent = err.message; errEl.style.display = 'block'; }
            else alert(err.message);
          });
      });

      // POST /:id/notify emails the matched account its sign-in reminder
      // (plus a masked pointer to the requester's contact address) and
      // resolves the request.
      card.querySelectorAll('.help-notify').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var m = matches.filter(function (x) { return x.id === btn.dataset.userId; })[0];
          if (!m) return;
          var msg = 'Email ' + m.full_name + ' at ' + m.email + ' to remind them this is their sign-in email?' +
            (m.email.toLowerCase() !== r.contact_email ? '\n\n' + r.contact_email + ' will be told to check that inbox (shown masked).' : '') +
            '\n\nThe request will be marked resolved.';
          if (!confirm(msg)) return;

          btn.disabled = true;
          btn.textContent = 'Sending…';
          if (errEl) errEl.style.display = 'none';
          fetch(API_BASE + '/api/account-help/' + encodeURIComponent(r.id) + '/notify', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
            body: JSON.stringify({ user_id: m.id })
          })
            .then(function (response) {
              if (response.status === 401 && handleAuthExpired()) return new Promise(function () {});
              return response.json().catch(function () { return {}; }).then(function (data) {
                if (!response.ok) throw new Error(data.error || 'Unable to send the email.');
              });
            })
            .then(function () { loadAccountHelp(); })
            .catch(function (err) {
              btn.disabled = false;
              btn.textContent = 'Send sign-in details';
              if (errEl) { errEl.textContent = err.message; errEl.style.display = 'block'; }
            });
        });
      });
      return card;
    }

    function loadAccountHelp() {
      var listEl = document.getElementById('accountHelpList');
      fetch(API_BASE + '/api/account-help?status=' + encodeURIComponent(accountHelpStatus), { headers: authHeaders() })
        .then(function (response) {
          if (!response.ok) {
            if (response.status === 401 && handleAuthExpired()) return null;
            throw new Error('failed to load account help requests');
          }
          return response.json();
        })
        .then(function (data) {
          if (!data) return;
          setAccountHelpOpenCount(data.open_count);
          listEl.innerHTML = '';
          if (!data.rows.length) {
            listEl.innerHTML = '<p class="queue-no-results">' +
              (accountHelpStatus === 'open' ? 'No open requests.' : 'No requests to show.') + '</p>';
            return;
          }
          data.rows.forEach(function (r) { listEl.appendChild(renderAccountHelpRequest(r)); });
        })
        .catch(function (err) {
          console.error('Account help load error:', err);
          listEl.innerHTML = '<p class="queue-no-results">Couldn’t load account help requests. Try again in a moment.</p>';
        });
    }

    document.getElementById('accountHelpStatusFilter').addEventListener('change', function (e) {
      accountHelpStatus = e.target.value;
      loadAccountHelp();
    });

    // Fill the tab's open-count badge on load, so new requests are noticed
    // without opening the tab.
    loadAccountHelp();

    // ---- Agents: directory list + create ----
    // Tickets assigned to the agent, any status, from the server's stats
    // (assigned_by_agent) rather than the loaded page.
    function ticketCountFor(agentId) {
      return (adminStats && adminStats.assigned_by_agent && adminStats.assigned_by_agent[agentId]) || 0;
    }

    function renderAgentDirectory() {
      var agents = loadAgents();
      document.getElementById('adminAgentCountLabel').textContent = agents.length + (agents.length === 1 ? ' agent' : ' agents');
      document.getElementById('adminSidebarAgentCount').textContent = agents.length;
      var listEl = document.getElementById('adminAgentList');
      listEl.innerHTML = '';
      if (!agents.length) {
        listEl.innerHTML = '<p class="queue-no-results">No agents yet — add the first one above.</p>';
        return;
      }
      agents.forEach(function (a) {
        var row = document.createElement('div');
        row.className = 'history-row';
        var sourceLabel = a.createdBy === 'seed' ? 'Seed data' : (a.createdBy === 'admin' ? 'Added by admin' : 'Self sign-in');
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(a.id) + '</p>' +
            '<p class="history-subject">' + escapeHtml(a.name) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">' + escapeHtml(a.email) + '</span>' +
            '<span class="history-chip">' + escapeHtml(ticketCountFor(a.id)) + ' assigned</span>' +
            '<span class="history-chip">' + sourceLabel + '</span>' +
            '<button class="btn-ghost btn-danger btn-small" type="button">Remove</button>' +
          '</div>';
        row.querySelector('.btn-danger').addEventListener('click', function () {
          var assigned = ticketCountFor(a.id);
          var msg = 'Remove ' + a.name + ' (' + a.email + ')? They will no longer be able to sign in.' +
            (assigned ? ' Their ' + assigned + ' assigned ticket(s) will be moved back to Unassigned.' : '');
          if (!confirm(msg)) return;

          var btn = this;
          btn.disabled = true;
          adminDelete('/api/agents/' + encodeURIComponent(a.id))
            .then(function () {
              refreshAgentDirectory(function () {
                renderAgentDirectory();
                renderAdminStats();
                populateAssigneeFilter();
              });
              // Pick up the unassigned tickets now rather than on the next poll.
              refreshAdminConsole();
            })
            .catch(function (err) {
              btn.disabled = false;
              alert(err.message || 'Unable to remove this agent.');
            });
        });
        listEl.appendChild(row);
      });
    }
    renderAgentDirectory();

    document.getElementById('addAgentBtn').addEventListener('click', function () {
      var nameField = document.getElementById('newAgentName');
      var emailField = document.getElementById('newAgentEmail');
      var nameWrap = document.getElementById('f-newAgentName');
      var emailWrap = document.getElementById('f-newAgentEmail');
      var emailErr = document.getElementById('err-newAgentEmail');
      emailErr.textContent = 'Enter a valid work email.';
      var valid = true;

      if (!nameField.value.trim()) { nameWrap.classList.add('invalid'); valid = false; }
      else { nameWrap.classList.remove('invalid'); }

      var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailField.value.trim());
      if (!emailOk) { emailWrap.classList.add('invalid'); valid = false; }
      else { emailWrap.classList.remove('invalid'); }

      if (valid) {
        // Client-side dupe check against the cached directory for instant feedback;
        // the server enforces this too (409) as the source of truth below.
        var agents = loadAgents();
        var dupe = agents.some(function (a) { return a.email.toLowerCase() === emailField.value.trim().toLowerCase(); });
        if (dupe) {
          emailWrap.classList.add('invalid');
          emailErr.textContent = 'An agent with this email already exists.';
          valid = false;
        }
      }

      if (!valid) return;

      var addAgentBtnEl = document.getElementById('addAgentBtn');
      addAgentBtnEl.disabled = true;

      fetch(API_BASE + '/api/agents', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({
          full_name: nameField.value.trim(),
          email: emailField.value.trim(),
          created_by: 'admin'
        })
      })
        .then(function (response) {
          return response.json().then(function (data) {
            if (!response.ok) throw new Error(data.error || 'Unable to add this agent.');
            return data;
          });
        })
        .then(function () {
          nameField.value = '';
          emailField.value = '';
          refreshAgentDirectory(function () {
            renderAgentDirectory();
            renderAdminStats();
          });
        })
        .catch(function (err) {
          emailWrap.classList.add('invalid');
          emailErr.textContent = err.message || 'Unable to add this agent.';
        })
        .finally(function () {
          addAgentBtnEl.disabled = false;
        });
    });

    // ---- Audit Logs tab ----
    var auditPage = 1;
    var auditPageSize = 25;
    var auditTotal = 0;
    var auditFilters = { q: '', actor_type: '', action: '', from: '', to: '' };

    function auditQueryString(extra) {
      var params = Object.assign({}, auditFilters, extra || {});
      return Object.keys(params)
        .filter(function (k) { return params[k]; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); })
        .join('&');
    }

    function humanizeAction(action) {
      if (!action) return '—';
      return action.replace(/[._]/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    }

    function renderAuditLogList(rows) {
      var listEl = document.getElementById('auditLogList');
      listEl.innerHTML = '';
      if (!rows.length) {
        listEl.innerHTML = '<p class="queue-no-results">No audit log entries match your search or filters.</p>';
        return;
      }
      rows.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        var when = new Date(r.created_at).toLocaleString();
        var actorLabel = (r.actor_name || r.actor_id || 'Unknown') + (r.actor_type ? ' (' + r.actor_type + ')' : '');
        var entityLabel = r.entity_type ? (r.entity_type + (r.entity_id ? ' ' + r.entity_id : '')) : '';
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(when) + '</p>' +
            '<p class="history-subject">' + escapeHtml(humanizeAction(r.action)) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">' + escapeHtml(actorLabel) + '</span>' +
            (entityLabel ? '<span class="history-chip">' + escapeHtml(entityLabel) + '</span>' : '') +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function loadAuditLogs() {
      var qs = auditQueryString({ page: auditPage, page_size: auditPageSize });
      fetch(API_BASE + '/api/audit-logs?' + qs, { headers: authHeaders() })
        .then(function (response) {
          if (!response.ok) {
            if (response.status === 401 && handleAuthExpired()) return null;
            throw new Error('failed to load audit logs');
          }
          return response.json();
        })
        .then(function (data) {
          if (!data) return;
          auditTotal = data.total;
          renderAuditLogList(data.rows);
          var maxPage = Math.max(1, Math.ceil(auditTotal / auditPageSize));
          document.getElementById('auditPageInfo').textContent = 'Page ' + auditPage + ' of ' + maxPage + ' · ' + auditTotal + ' entries';
          document.getElementById('auditPrevBtn').disabled = auditPage <= 1;
          document.getElementById('auditNextBtn').disabled = auditPage >= maxPage;
        })
        .catch(function (err) {
          console.error('Audit log load error:', err);
          document.getElementById('auditLogList').innerHTML = '<p class="queue-no-results">Couldn’t load audit logs. Try again in a moment.</p>';
        });
    }

    // Action values come from whatever's actually been logged so far,
    // rather than a hardcoded list that'd drift as new actions get
    // instrumented server-side.
    function loadAuditFacets(cb) {
      fetch(API_BASE + '/api/audit-logs/facets', { headers: authHeaders() })
        .then(function (response) { return response.ok ? response.json() : { actions: [] }; })
        .then(function (data) {
          var sel = document.getElementById('auditActionFilter');
          var current = sel.value;
          Array.prototype.slice.call(sel.querySelectorAll('option[data-action-option]')).forEach(function (o) { o.remove(); });
          (data.actions || []).forEach(function (a) {
            var opt = document.createElement('option');
            opt.value = a; opt.textContent = humanizeAction(a);
            opt.setAttribute('data-action-option', '1');
            sel.appendChild(opt);
          });
          sel.value = current;
        })
        .catch(function () {})
        .then(function () { if (cb) cb(); });
    }

    document.getElementById('auditSearchInput').addEventListener('input', function (e) {
      auditFilters.q = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditActorFilter').addEventListener('change', function (e) {
      auditFilters.actor_type = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditActionFilter').addEventListener('change', function (e) {
      auditFilters.action = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditFromInput').addEventListener('change', function (e) {
      auditFilters.from = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditToInput').addEventListener('change', function (e) {
      auditFilters.to = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditClearFilters').addEventListener('click', function () {
      auditFilters = { q: '', actor_type: '', action: '', from: '', to: '' };
      document.getElementById('auditSearchInput').value = '';
      document.getElementById('auditActorFilter').value = '';
      document.getElementById('auditActionFilter').value = '';
      document.getElementById('auditFromInput').value = '';
      document.getElementById('auditToInput').value = '';
      auditPage = 1;
      loadAuditLogs();
    });
    document.getElementById('auditPrevBtn').addEventListener('click', function () {
      if (auditPage > 1) { auditPage -= 1; loadAuditLogs(); }
    });
    document.getElementById('auditNextBtn').addEventListener('click', function () {
      auditPage += 1; loadAuditLogs();
    });

    document.getElementById('auditExportBtn').addEventListener('click', function () {
      var btn = document.getElementById('auditExportBtn');
      var format = document.getElementById('auditExportFormat').value;
      var qs = auditQueryString({ type: 'audit-logs', format: format });
      btn.disabled = true;
      downloadReportFile(API_BASE + '/api/reports/export?' + qs, 'audit-logs-report.' + format)
        .catch(function (err) { alert(err.message || 'Unable to generate this report.'); })
        .finally(function () { btn.disabled = false; });
    });

    // ---- Reports tab ----
    function fmtHours(h) {
      if (h === null || h === undefined) return '—';
      if (h < 1) return Math.round(h * 60) + ' min';
      return h.toFixed(1) + ' hrs';
    }

    function renderBreakdownList(elId, rows, labelKey) {
      var listEl = document.getElementById(elId);
      listEl.innerHTML = '';
      if (!rows.length) {
        listEl.innerHTML = '<p class="queue-no-results">No data for this range.</p>';
        return;
      }
      rows.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        row.innerHTML =
          '<div class="history-main"><p class="history-subject">' + escapeHtml(r[labelKey]) + '</p></div>' +
          '<div class="history-meta"><span class="history-chip">' + escapeHtml(r.count) + '</span></div>';
        listEl.appendChild(row);
      });
    }

    function renderAgentWorkload(rows) {
      var listEl = document.getElementById('reportByAgent');
      listEl.innerHTML = '';
      if (!rows.length) {
        listEl.innerHTML = '<p class="queue-no-results">No agents yet.</p>';
        return;
      }
      rows.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        row.innerHTML =
          '<div class="history-main"><p class="history-subject">' + escapeHtml(r.agent_name) + '</p></div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">' + escapeHtml(r.open_count) + ' open</span>' +
            '<span class="history-chip">' + escapeHtml(r.resolved_count) + ' resolved</span>' +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function fmtPct(p) { return p === null || p === undefined ? '—' : p + '%'; }

    function renderSlaReport(sla) {
      if (!sla) return;
      document.getElementById('reportSlaResolution').textContent = fmtPct(sla.resolution.compliance_pct);
      document.getElementById('reportSlaBreached').textContent = sla.resolution.breached;
      document.getElementById('reportSlaOpenBreached').textContent = sla.open_breached;

      var listEl = document.getElementById('reportSlaByPriority');
      listEl.innerHTML = '';
      if (!sla.by_priority.length) {
        listEl.innerHTML = '<p class="queue-no-results">No data for this range.</p>';
        return;
      }
      sla.by_priority.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        row.innerHTML =
          '<div class="history-main"><p class="history-subject">' + escapeHtml(r.priority) + '</p></div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">Resolution ' + escapeHtml(fmtPct(r.resolution_compliance_pct)) + '</span>' +
            (r.resolution_breached ? '<span class="history-chip sla-chip sla-breached">' + escapeHtml(r.resolution_breached) + ' breached</span>' : '') +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function loadReportSummary() {
      var from = document.getElementById('reportFromInput').value;
      var to = document.getElementById('reportToInput').value;
      var params = [];
      if (from) params.push('from=' + encodeURIComponent(from));
      if (to) params.push('to=' + encodeURIComponent(to));
      fetch(API_BASE + '/api/reports/summary' + (params.length ? '?' + params.join('&') : ''), { headers: authHeaders() })
        .then(function (response) {
          if (!response.ok) {
            if (response.status === 401 && handleAuthExpired()) return null;
            throw new Error('failed to load report summary');
          }
          return response.json();
        })
        .then(function (data) {
          if (!data) return;
          document.getElementById('reportStatTotal').textContent = data.total;
          document.getElementById('reportStatResolution').textContent = fmtHours(data.avg_resolution_hours);
          document.getElementById('reportStatCsat').textContent = data.csat.average !== null ? data.csat.average + ' / 5' : '—';
          document.getElementById('reportStatCsatCount').textContent = data.csat.responses;
          renderSlaReport(data.sla);
          renderBreakdownList('reportByStatus', data.by_status, 'status');
          renderBreakdownList('reportByCategory', data.by_category, 'category');
          renderBreakdownList('reportByPriority', data.by_priority, 'priority');
          renderAgentWorkload(data.by_agent);
        })
        .catch(function (err) {
          console.error('Report summary load error:', err);
        });
    }

    document.getElementById('reportRefreshBtn').addEventListener('click', loadReportSummary);

    document.getElementById('reportExportBtn').addEventListener('click', function () {
      var btn = document.getElementById('reportExportBtn');
      var format = document.getElementById('reportExportFormat').value;
      var status = document.getElementById('reportExportStatus').value;
      var from = document.getElementById('reportFromInput').value;
      var to = document.getElementById('reportToInput').value;
      var params = ['type=tickets', 'format=' + format];
      if (status) params.push('status=' + encodeURIComponent(status));
      if (from) params.push('from=' + encodeURIComponent(from));
      if (to) params.push('to=' + encodeURIComponent(to));
      btn.disabled = true;
      downloadReportFile(API_BASE + '/api/reports/export?' + params.join('&'), 'tickets-report.' + format)
        .catch(function (err) { alert(err.message || 'Unable to generate this report.'); })
        .finally(function () { btn.disabled = false; });
    });
  }

});
