import { API_BASE } from './config.js';
import { authHeaders } from './session.js';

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
export function readFilesAsAttachments(files) {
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
export function downloadAttachment(id, filename) {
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

export function previewAttachment(id, filename) {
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
export function downloadReportFile(url, fallbackFilename) {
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
export function renderAttachmentChips(container, items) {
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
