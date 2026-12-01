// Admin sign-in page (admin-login.html).
import { API_BASE } from '../shared/config.js';
import { saveSession } from '../shared/session.js';
import { postJson, promptForMfaCode } from '../shared/mfa.js';

// ---- Admin sign-in (admin-login.html): single seeded super account, validation + confirmation stub ----
var adminLoginForm = document.getElementById('adminLoginForm');
if (adminLoginForm) {
  var submitAdminLoginBtn = document.getElementById('submitAdminLogin');
  var submitAdminLoginDefaultLabel = submitAdminLoginBtn.textContent;

  submitAdminLoginBtn.addEventListener('click', function () {
    var email = document.getElementById('adminEmail');
    var password = document.getElementById('adminPassword');
    var emailField = document.getElementById('f-adminEmail');
    var passwordField = document.getElementById('f-adminPassword');
    var emailErr = document.getElementById('err-adminEmail');
    var passwordErr = document.getElementById('err-adminPassword');

    // Reset to the default "required" messaging before re-checking
    emailErr.textContent = 'Enter your admin email address.';
    passwordErr.textContent = 'Enter your password.';

    var valid = true;
    if (!email.value.trim()) { emailField.classList.add('invalid'); valid = false; }
    else { emailField.classList.remove('invalid'); }

    if (!password.value.trim()) { passwordField.classList.add('invalid'); valid = false; }
    else { passwordField.classList.remove('invalid'); }

    if (!valid) return;

    submitAdminLoginBtn.disabled = true;
    submitAdminLoginBtn.textContent = 'Signing in…';

    // Real bcrypt check on Render now — this is the one login the backend
    // actually verifies (agents.js has no password at all; see Phase 1B).
    // Same generic "incorrect email or password" message either way, since
    // the server itself doesn't say which one was wrong.
    fetch(API_BASE + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.value.trim(), password: password.value, role: 'admin' })
    })
      .then(function (response) {
        return response.json().then(function (data) {
          // 401 stays generic (don't say which half was wrong); anything
          // else — rate limit, email send failure — shows the real reason.
          if (response.status === 401) throw new Error('Incorrect email or password.');
          if (!response.ok) throw new Error(data.error || 'Unable to sign in.');
          return data;
        });
      })
      .then(function (challenge) {
        return promptForMfaCode(challenge, email.value.trim());
      })
      .then(function (data) {
        var admin = { id: data.actor.id, name: data.actor.full_name, email: data.actor.email, token: data.token };

        document.getElementById('adminStubId').textContent = admin.id;
        document.getElementById('adminStubName').textContent = ', ' + admin.name.split(' ')[0];
        adminLoginForm.style.display = 'none';
        document.getElementById('adminStub').classList.add('show');

        saveSession('docketAdmin', {
          id: admin.id,
          name: admin.name,
          email: admin.email,
          token: admin.token
        }, document.getElementById('adminKeepSignedIn').checked);
      })
      .catch(function (err) {
        if (err.cancelled) return;
        emailField.classList.add('invalid');
        passwordField.classList.add('invalid');
        emailErr.textContent = err.message || 'Incorrect email or password.';
        passwordErr.textContent = err.message || 'Incorrect email or password.';
      })
      .finally(function () {
        submitAdminLoginBtn.disabled = false;
        submitAdminLoginBtn.textContent = submitAdminLoginDefaultLabel;
      });
  });

  var adminForgotLink = document.getElementById('adminForgotPassword');
  if (adminForgotLink) {
    adminForgotLink.addEventListener('click', function (e) {
      e.preventDefault();
      promptForPasswordReset('admin', document.getElementById('adminEmail').value.trim());
    });
  }
}

// ---- Forgot password: emails a reset link (POST /api/auth/password-reset/request) ----
// Reuses the MFA dialog's overlay styling. The server answers the same way
// whether or not the email has an account, so the dialog does too.
function promptForPasswordReset(role, prefillEmail) {
  var overlay = document.createElement('div');
  overlay.className = 'mfa-overlay';
  overlay.innerHTML =
    '<div class="mfa-dialog" role="dialog" aria-modal="true" aria-labelledby="resetTitle">' +
      '<h2 id="resetTitle">Reset your password</h2>' +
      '<p class="lead">Enter your account email and we\'ll send you a link to choose a new password.</p>' +
      '<div class="field" id="f-resetEmail">' +
        '<label for="resetEmail">Email</label>' +
        '<input type="email" id="resetEmail" autocomplete="email">' +
        '<div class="err" id="err-resetEmail">Enter a valid email address.</div>' +
      '</div>' +
      '<button class="btn-amber" type="button" id="resetSend">Send reset link</button>' +
      '<div class="mfa-status" id="resetStatus" aria-live="polite"></div>' +
      '<div class="mfa-actions"><span></span><a href="#" id="resetClose">Close</a></div>' +
    '</div>';
  document.body.appendChild(overlay);

  var input = overlay.querySelector('#resetEmail');
  var field = overlay.querySelector('#f-resetEmail');
  var errEl = overlay.querySelector('#err-resetEmail');
  var sendBtn = overlay.querySelector('#resetSend');
  var statusEl = overlay.querySelector('#resetStatus');
  input.value = prefillEmail || '';
  input.focus();

  function close() {
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
  }
  function onKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  }

  function send() {
    if (sendBtn.disabled) return;
    var email = input.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errEl.textContent = 'Enter a valid email address.';
      field.classList.add('invalid');
      return;
    }
    field.classList.remove('invalid');
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending…';
    statusEl.textContent = '';

    postJson('/api/auth/password-reset/request', { email: email, role: role })
      .then(function (res) {
        if (!res.ok) throw new Error(res.data.error || 'Unable to send a reset link.');
        statusEl.textContent = res.data.message || 'Check your inbox for a reset link.';
        sendBtn.textContent = 'Link sent';
      })
      .catch(function (err) {
        errEl.textContent = err.message && err.message !== 'Failed to fetch' ? err.message : 'Network error. Please try again.';
        field.classList.add('invalid');
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send reset link';
      });
  }

  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') send(); });
  overlay.querySelector('#resetClose').addEventListener('click', function (e) { e.preventDefault(); close(); });
  document.addEventListener('keydown', onKeydown);
}
