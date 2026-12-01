import { API_BASE } from './config.js';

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
export function saveSession(key, value, persist) {
  var raw = JSON.stringify(value);
  if (persist) {
    localStorage.setItem(key, raw);
    sessionStorage.removeItem(key);
  } else {
    sessionStorage.setItem(key, raw);
    localStorage.removeItem(key);
  }
}

export function readSession(key) {
  var raw = localStorage.getItem(key) || sessionStorage.getItem(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

export function clearSession(key) {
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
export function currentActor() {
  var agent = readSession('docketAgent');
  if (agent && agent.token) return agent;
  var admin = readSession('docketAdmin');
  if (admin && admin.token) return admin;
  var user = null;
  try { user = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { user = null; }
  if (user && user.token) return user;
  return null;
}

export function authHeaders() {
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
export function handleAuthExpired() {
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
export function wireSignOutEverywhere(buttonId, signOut) {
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

// Stores a customer's POST /api/auth/mfa/verify response as the
// `docketUser` session (shared by sign-up and sign-in). Normalizes the
// API's `full_name` into the `name` field the rest of app.js (ticket
// creation, portal, chat) already reads. The server record is the source
// of truth; this is just a session cache.
export function saveUserSession(verified) {
  var data = verified.record;
  var user = {
    id: data.id,
    name: data.full_name,
    email: data.email,
    phone: data.phone,
    department: data.department,
    organization: data.organization,
    token: verified.token
  };
  localStorage.setItem('docketUser', JSON.stringify(user));
  return user;
}
