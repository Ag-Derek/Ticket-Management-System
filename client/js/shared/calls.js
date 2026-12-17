// In-app voice calls (#70): the call screen and the browser side of the
// WebRTC connection. The server part (#69, routes/calls.js) only passes the
// connection messages ("signals") between the two browsers; the audio goes
// directly between them.
//
// Two ways in:
//   startCall()          the Call button on ticket-chat.html
//   handleIncomingCall() every notification poll (shared/notifications.js),
//                        so a ring pops up on any Docket page with a session
//
// One call per tab. Both use the same floating panel (#callPanel), which
// shows the incoming ring, the call in progress and how it ended.
//
// The microphone is only asked for when someone starts or accepts a call,
// never on page load. While a call is being set up its signals are polled
// every second; once connected the poll slows right down, but it doesn't
// stop: it's how each side hears the other hang up, and the server ends a
// call whose browsers stop polling (LOST_SECONDS in utils/calls.js).

import { API_BASE } from './config.js';

const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const SETUP_POLL_MS = 1000;
// Well inside the server's 45 second LOST_SECONDS.
const CONNECTED_POLL_MS = 5000;
// From the moment the call is answered: if the browsers haven't connected
// by then they almost certainly won't (strict firewalls, no TURN server).
const CONNECT_TIMEOUT_MS = 30000;
const DONE_HIDE_MS = 8000;
const FAILED_MESSAGE = "Couldn't connect. Use the chat instead.";

let current = null;      // the call this tab is in, or null
let ringing = null;      // the incoming call on show: { id, notification }
let hideTimer = null;
const declinedIds = new Set();
const listeners = [];

export function isInCall() {
  return !!current;
}

// fn(inCall) runs whenever this tab joins or leaves a call (the chat page
// uses it to disable its Call button).
export function onCallChange(fn) {
  listeners.push(fn);
}

function setCurrent(call) {
  current = call;
  listeners.forEach(function (fn) {
    try { fn(!!call); } catch (e) { console.error('Call listener:', e); }
  });
}

// ---- API ----

function api(token, method, path, body, extra) {
  return fetch(API_BASE + path, Object.assign({
    method: method,
    headers: Object.assign({ 'Authorization': 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined
  }, extra || {})).then(function (response) {
    return response.json().catch(function () { return {}; }).then(function (data) {
      if (!response.ok) {
        var err = new Error(data.error || 'Request failed (' + response.status + ')');
        err.status = response.status;
        throw err;
      }
      return data;
    });
  });
}

// ---- The panel ----

function panel() {
  var el = document.getElementById('callPanel');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'callPanel';
  el.className = 'call-panel';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Voice call');
  el.hidden = true;
  el.innerHTML =
    '<p class="call-eyebrow"></p>' +
    '<p class="call-title"></p>' +
    '<p class="call-sub"></p>' +
    '<p class="call-status" aria-live="polite"><span class="call-status-text"></span><span class="call-timer"></span></p>' +
    '<div class="call-actions"></div>';
  document.body.appendChild(el);
  return el;
}

// opts: { eyebrow, title, sub, status, tone: ''|'ok'|'bad', buttons: [{ label, kind, onClick, pressed }] }
function showPanel(opts) {
  clearTimeout(hideTimer);
  var el = panel();
  el.classList.remove('call-panel-ringing');
  el.querySelector('.call-eyebrow').textContent = opts.eyebrow || '';
  el.querySelector('.call-title').textContent = opts.title || '';
  el.querySelector('.call-sub').textContent = opts.sub || '';
  setStatusText(opts.status || '', opts.tone);
  el.querySelector('.call-timer').textContent = '';
  var actions = el.querySelector('.call-actions');
  actions.innerHTML = '';
  (opts.buttons || []).forEach(function (b) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'call-btn call-btn-' + b.kind;
    btn.textContent = b.label;
    if (b.id) btn.dataset.role = b.id;
    btn.addEventListener('click', b.onClick);
    actions.appendChild(btn);
  });
  el.hidden = false;
  return el;
}

function setStatusText(text, tone) {
  var el = panel();
  var status = el.querySelector('.call-status');
  status.className = 'call-status' + (tone ? ' call-status-' + tone : '');
  el.querySelector('.call-status-text').textContent = text;
}

function hidePanel() {
  clearTimeout(hideTimer);
  var el = document.getElementById('callPanel');
  if (el) el.hidden = true;
}

function subLine(ticketId, subject) {
  return [ticketId, subject].filter(Boolean).join(' · ');
}

// ---- Ringtone ----
// Made with the Web Audio API rather than a sound file. Browsers only let a
// page make sound after the person has clicked or typed on it, so a ring on
// a page that's just been opened may be silent; the pop-up (and a browser
// notification, if those are on) still shows. The first click anywhere on
// the page while it rings starts the sound.

var ringCtx = null;
var ringInterval = null;

function ringBurst() {
  if (!ringCtx || ringCtx.state !== 'running') return;
  var t = ringCtx.currentTime;
  [0, 0.5].forEach(function (offset) {
    var gain = ringCtx.createGain();
    gain.gain.setValueAtTime(0, t + offset);
    gain.gain.linearRampToValueAtTime(0.15, t + offset + 0.02);
    gain.gain.setValueAtTime(0.15, t + offset + 0.38);
    gain.gain.linearRampToValueAtTime(0, t + offset + 0.4);
    gain.connect(ringCtx.destination);
    [440, 480].forEach(function (freq) {
      var osc = ringCtx.createOscillator();
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(t + offset);
      osc.stop(t + offset + 0.42);
    });
  });
}

function unlockRingtone() {
  if (ringCtx && ringInterval) ringCtx.resume().then(ringBurst).catch(function () {});
}

function startRingtone() {
  stopRingtone();
  try {
    ringCtx = ringCtx || new (window.AudioContext || window.webkitAudioContext)();
  } catch (e) {
    return;
  }
  ringCtx.resume().then(ringBurst).catch(function () {});
  ringInterval = setInterval(ringBurst, 3000);
  document.addEventListener('pointerdown', unlockRingtone, { once: true });
  document.addEventListener('keydown', unlockRingtone, { once: true });
}

function stopRingtone() {
  clearInterval(ringInterval);
  ringInterval = null;
  document.removeEventListener('pointerdown', unlockRingtone);
  document.removeEventListener('keydown', unlockRingtone);
}

// ---- Microphone ----

function getMicrophone() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.RTCPeerConnection) {
    return Promise.reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
  }
  return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
}

function microphoneMessage(err) {
  if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
    return 'Microphone access was blocked. Allow it in your browser to make calls.';
  }
  if (err && err.name === 'NotFoundError') return 'No microphone was found on this device.';
  if (err && err.name === 'NotSupportedError') return "This browser can't make calls. Use the chat instead.";
  return "Couldn't use your microphone. Use the chat instead.";
}

// ---- A call ----

function newCall(fields) {
  return Object.assign({
    id: null,
    side: null,
    token: null,
    ticketId: null,
    title: '',
    sub: '',
    pc: null,
    stream: null,
    audio: null,
    lastSignalId: 0,
    pendingCandidates: [],
    queue: Promise.resolve(),
    pollTimer: null,
    connectTimer: null,
    clockTimer: null,
    answered: false,
    connected: false,
    connectedAt: 0,
    muted: false,
    ended: false
  }, fields);
}

function showCallControls(call, status, tone) {
  showPanel({
    eyebrow: 'Voice call',
    title: call.title,
    sub: call.sub,
    status: status,
    tone: tone,
    buttons: [
      { id: 'mute', label: call.muted ? 'Unmute' : 'Mute', kind: 'mute', onClick: function () { toggleMute(call); } },
      { label: 'Hang up', kind: 'end', onClick: function () { hangUp(call); } }
    ]
  });
  var muteBtn = panel().querySelector('[data-role="mute"]');
  muteBtn.setAttribute('aria-pressed', call.muted ? 'true' : 'false');
  muteBtn.disabled = !call.stream;
}

function toggleMute(call) {
  if (call.ended || !call.stream) return;
  call.muted = !call.muted;
  call.stream.getAudioTracks().forEach(function (t) { t.enabled = !call.muted; });
  var btn = panel().querySelector('[data-role="mute"]');
  if (btn) {
    btn.textContent = call.muted ? 'Unmute' : 'Mute';
    btn.setAttribute('aria-pressed', call.muted ? 'true' : 'false');
  }
}

function formatDuration(ms) {
  var s = Math.floor(ms / 1000);
  var m = Math.floor(s / 60);
  var h = Math.floor(m / 60);
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  return (h ? h + ':' + pad(m % 60) : m) + ':' + pad(s % 60);
}

function tickClock(call) {
  var timer = panel().querySelector('.call-timer');
  if (timer) timer.textContent = formatDuration(Date.now() - call.connectedAt);
}

function setConnected(call) {
  if (call.connected || call.ended) return;
  call.connected = true;
  call.connectedAt = Date.now();
  clearTimeout(call.connectTimer);
  setStatusText('Connected', 'ok');
  tickClock(call);
  call.clockTimer = setInterval(function () { tickClock(call); }, 1000);
}

function sendSignal(call, kind, payload) {
  if (call.ended || !call.id) return Promise.resolve();
  return api(call.token, 'POST', '/api/calls/' + call.id + '/signals', { kind: kind, payload: payload })
    .catch(function (err) {
      // 409 just means the call ended meanwhile; the next poll says how.
      if (err.status !== 409) console.error('Call signal (' + kind + '):', err);
    });
}

function setUpConnection(call) {
  var pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  call.pc = pc;
  call.stream.getTracks().forEach(function (track) { pc.addTrack(track, call.stream); });

  call.audio = document.createElement('audio');
  call.audio.autoplay = true;
  call.audio.hidden = true;
  document.body.appendChild(call.audio);

  pc.onicecandidate = function (e) {
    if (e.candidate) sendSignal(call, 'candidate', e.candidate.toJSON());
  };
  pc.ontrack = function (e) {
    call.audio.srcObject = e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]);
    var played = call.audio.play();
    if (played && played.catch) played.catch(function (err) { console.error('Call audio:', err); });
  };
  function onState() {
    if (call.ended) return;
    var state = pc.connectionState || pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') setConnected(call);
    else if (state === 'failed') failCall(call);
  }
  pc.onconnectionstatechange = onState;
  // Older browsers only have the ICE state.
  if (!('connectionState' in pc)) pc.oniceconnectionstatechange = onState;
}

function startConnectTimer(call) {
  clearTimeout(call.connectTimer);
  call.connectTimer = setTimeout(function () {
    if (!call.ended && !call.connected) failCall(call);
  }, CONNECT_TIMEOUT_MS);
}

function addCandidate(call, candidate) {
  return call.pc.addIceCandidate(candidate).catch(function (err) {
    console.error('Call ICE candidate:', err);
  });
}

function flushCandidates(call) {
  var pending = call.pendingCandidates;
  call.pendingCandidates = [];
  return Promise.all(pending.map(function (c) { return addCandidate(call, c); }));
}

function handleSignal(call, signal) {
  if (call.ended) return Promise.resolve();
  var pc = call.pc;
  if (signal.kind === 'offer' && call.side === 'callee') {
    if (pc.remoteDescription) return Promise.resolve();
    return pc.setRemoteDescription(signal.payload)
      .then(function () { return flushCandidates(call); })
      .then(function () { return pc.createAnswer(); })
      .then(function (answer) { return pc.setLocalDescription(answer); })
      .then(function () {
        return sendSignal(call, 'answer', { type: pc.localDescription.type, sdp: pc.localDescription.sdp });
      });
  }
  if (signal.kind === 'answer' && call.side === 'caller') {
    if (pc.signalingState !== 'have-local-offer') return Promise.resolve();
    return pc.setRemoteDescription(signal.payload).then(function () { return flushCandidates(call); });
  }
  if (signal.kind === 'candidate') {
    // A candidate can arrive before the offer or answer it belongs to.
    if (!pc.remoteDescription) {
      call.pendingCandidates.push(signal.payload);
      return Promise.resolve();
    }
    return addCandidate(call, signal.payload);
  }
  return Promise.resolve();
}

// How a call that's over is described to this side.
function endedMessage(row, side) {
  if (row.status === 'declined') return side === 'caller' ? 'Declined' : 'Call declined';
  if (row.status === 'missed') return side === 'caller' ? 'No answer' : 'Missed call';
  if (row.status === 'failed') return FAILED_MESSAGE;
  if (row.end_reason === 'connection_lost') return 'The call dropped';
  if (row.end_reason === 'cancelled' && side === 'callee') return 'The caller hung up';
  return 'Call ended';
}

function schedulePoll(call, delay) {
  clearTimeout(call.pollTimer);
  call.pollTimer = setTimeout(function () { pollSignals(call); }, delay);
}

function pollSignals(call) {
  if (call.ended) return;
  api(call.token, 'GET', '/api/calls/' + call.id + '/signals?after_id=' + call.lastSignalId)
    .then(function (data) {
      if (call.ended) return;
      var row = data.call;
      if (row.status !== 'ringing' && row.status !== 'active') {
        finish(call, endedMessage(row, call.side), { tone: row.status === 'failed' ? 'bad' : '' });
        return;
      }
      if (row.status === 'active' && !call.answered) {
        call.answered = true;
        setStatusText('Connecting…');
        startConnectTimer(call);
      }
      (data.signals || []).forEach(function (signal) {
        if (signal.id > call.lastSignalId) call.lastSignalId = signal.id;
        call.queue = call.queue
          .then(function () { return handleSignal(call, signal); })
          .catch(function (err) { console.error('Call signal handling:', err); });
      });
      schedulePoll(call, call.connected ? CONNECTED_POLL_MS : SETUP_POLL_MS);
    })
    .catch(function (err) {
      if (call.ended) return;
      // Not a participant any more (taken off the ticket, signed out).
      if (err.status === 401 || err.status === 403 || err.status === 404) {
        finish(call, 'Call ended');
        return;
      }
      // A network blip: keep trying. The server ends the call if it lasts.
      console.error('Call poll:', err);
      schedulePoll(call, call.connected ? CONNECTED_POLL_MS : SETUP_POLL_MS);
    });
}

// Tears the call down in this tab and shows how it ended.
function finish(call, message, opts) {
  opts = opts || {};
  if (call.ended) return;
  call.ended = true;
  clearTimeout(call.pollTimer);
  clearTimeout(call.connectTimer);
  clearInterval(call.clockTimer);
  if (call.pc) { try { call.pc.close(); } catch (e) { /* already closed */ } }
  if (call.stream) call.stream.getTracks().forEach(function (t) { t.stop(); });
  if (call.audio) { call.audio.srcObject = null; call.audio.remove(); }
  if (current === call) setCurrent(null);

  var duration = call.connected ? formatDuration(Date.now() - call.connectedAt) : '';
  showPanel({
    eyebrow: 'Voice call',
    title: call.title,
    sub: call.sub,
    status: message,
    tone: opts.tone,
    buttons: [{ label: 'Close', kind: 'close', onClick: hidePanel }]
  });
  if (duration) panel().querySelector('.call-timer').textContent = duration;
  // A failure stays up until it's closed, so it isn't missed.
  if (opts.tone !== 'bad') hideTimer = setTimeout(hidePanel, DONE_HIDE_MS);
}

function failCall(call) {
  if (call.ended) return;
  if (call.id) {
    api(call.token, 'POST', '/api/calls/' + call.id + '/end', { reason: 'failed' })
      .catch(function (err) { console.error('Call end (failed):', err); });
  }
  finish(call, FAILED_MESSAGE, { tone: 'bad' });
}

function hangUp(call) {
  if (call.ended) return;
  // While ringing the server records this as cancelled (caller) or
  // declined (callee); after that, as this side hanging up.
  if (call.id) {
    api(call.token, 'POST', '/api/calls/' + call.id + '/end')
      .catch(function (err) { console.error('Call hang up:', err); });
  }
  finish(call, call.answered || call.side === 'callee' ? 'Call ended' : 'Call cancelled');
}

// Closing or leaving the page mid-call hangs up, rather than leaving the
// other side waiting for the server to notice. keepalive lets the request
// outlive the page (sendBeacon can't carry the Authorization header).
window.addEventListener('pagehide', function () {
  var call = current;
  if (!call || !call.id) return;
  try {
    fetch(API_BASE + '/api/calls/' + call.id + '/end', {
      method: 'POST',
      keepalive: true,
      headers: { 'Authorization': 'Bearer ' + call.token, 'Content-Type': 'application/json' },
      body: '{}'
    });
  } catch (e) { /* nothing more we can do */ }
});

// ---- Starting a call (the chat page's Call button) ----
// opts: { token, ticketId, subject, title }
export function startCall(opts) {
  if (current) return;
  hideIncoming();
  var call = newCall({
    side: 'caller',
    token: opts.token,
    ticketId: opts.ticketId,
    title: opts.title || 'Voice call',
    sub: subLine(opts.ticketId, opts.subject)
  });
  setCurrent(call);
  showCallControls(call, 'Waiting for your microphone…');

  getMicrophone()
    .then(function (stream) {
      call.stream = stream;
      if (call.ended) { stream.getTracks().forEach(function (t) { t.stop(); }); return null; }
      showCallControls(call, 'Calling…');
      return api(call.token, 'POST', '/api/tickets/' + encodeURIComponent(call.ticketId) + '/calls');
    }, function (err) {
      finish(call, microphoneMessage(err), { tone: 'bad' });
      return null;
    })
    .then(function (row) {
      if (!row) return;
      call.id = row.id;
      // Hung up while the call was being created: end it on the server too.
      if (call.ended) {
        api(call.token, 'POST', '/api/calls/' + call.id + '/end').catch(function () {});
        return;
      }
      setUpConnection(call);
      return call.pc.createOffer()
        .then(function (offer) { return call.pc.setLocalDescription(offer); })
        .then(function () {
          return sendSignal(call, 'offer', { type: call.pc.localDescription.type, sdp: call.pc.localDescription.sdp });
        })
        .then(function () { schedulePoll(call, SETUP_POLL_MS); });
    })
    .catch(function (err) {
      if (call.ended) return;
      if (call.id) {
        failCall(call);
      } else {
        finish(call, err.message || "Couldn't start the call. Please try again.", { tone: 'bad' });
      }
    });
}

// ---- Incoming calls (from the notification poll) ----

function hideIncoming() {
  if (!ringing) return;
  stopRingtone();
  if (ringing.notification) { try { ringing.notification.close(); } catch (e) { /* gone */ } }
  ringing = null;
  hidePanel();
}

function showBrowserNotification(incoming) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return null;
  try {
    var n = new Notification('Incoming call · ' + incoming.ticket_id, {
      body: (incoming.caller_name || 'Someone') + ' is calling about "' + incoming.subject + '"',
      tag: 'docket-call-' + incoming.id,
      requireInteraction: true
    });
    n.onclick = function () { window.focus(); n.close(); };
    return n;
  } catch (e) {
    return null;
  }
}

function acceptCall(incoming, token) {
  hideIncoming();
  var call = newCall({
    id: incoming.id,
    side: 'callee',
    token: token,
    ticketId: incoming.ticket_id,
    title: incoming.caller_name || 'Voice call',
    sub: subLine(incoming.ticket_id, incoming.subject)
  });
  setCurrent(call);
  showCallControls(call, 'Waiting for your microphone…');

  getMicrophone()
    .then(function (stream) {
      call.stream = stream;
      if (call.ended) { stream.getTracks().forEach(function (t) { t.stop(); }); return null; }
      showCallControls(call, 'Connecting…');
      return api(call.token, 'POST', '/api/calls/' + call.id + '/accept').then(function () { return true; }, function (err) {
        finish(call, err.status === 409 ? 'The call ended before you answered' : (err.message || "Couldn't answer the call"), { tone: 'bad' });
        return null;
      });
    }, function (err) {
      // Can't talk without a microphone: let the caller know straight away.
      api(call.token, 'POST', '/api/calls/' + call.id + '/decline').catch(function () {});
      finish(call, microphoneMessage(err), { tone: 'bad' });
      return null;
    })
    .then(function (accepted) {
      if (!accepted || call.ended) return;
      call.answered = true;
      setUpConnection(call);
      startConnectTimer(call);
      pollSignals(call);
    })
    .catch(function (err) {
      console.error('Call accept:', err);
      failCall(call);
    });
}

function declineCall(incoming, token) {
  declinedIds.add(incoming.id);
  hideIncoming();
  api(token, 'POST', '/api/calls/' + incoming.id + '/decline')
    .catch(function (err) { if (err.status !== 409) console.error('Call decline:', err); });
}

// incoming: the notification poll's incoming_call (null when nothing is
// ringing). The pop-up goes away by itself once the call stops ringing,
// whether the caller gave up, it timed out, or another tab answered it.
export function handleIncomingCall(incoming, token) {
  if (!incoming) { hideIncoming(); return; }
  if (current || declinedIds.has(incoming.id)) return;
  if (ringing && ringing.id === incoming.id) return;
  hideIncoming();

  ringing = { id: incoming.id, notification: showBrowserNotification(incoming) };
  showPanel({
    eyebrow: 'Incoming call',
    title: incoming.caller_name || 'Someone',
    sub: subLine(incoming.ticket_id, incoming.subject),
    status: 'Ringing…',
    buttons: [
      { label: 'Accept', kind: 'accept', onClick: function () { acceptCall(incoming, token); } },
      { label: 'Decline', kind: 'end', onClick: function () { declineCall(incoming, token); } }
    ]
  });
  panel().classList.add('call-panel-ringing');
  startRingtone();
}

