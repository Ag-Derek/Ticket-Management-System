import { API_BASE, MFA_CODE_LENGTH } from './config.js';

// ---- Email MFA (every sign-in: customer, agent, admin) ----
// The sign-in endpoints no longer return a token — they email a 6-digit
// code and respond { mfaRequired, challengeId }. This opens a dialog to
// collect the code and resolves with POST /api/auth/mfa/verify's response
// ({ token, actor, record, returning }). It rejects with err.cancelled
// when the person closes the dialog, or with a normal Error (message
// ready to show) when the challenge is dead and they must sign in again.
export function postJson(path, body) {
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

export function promptForMfaCode(challenge, email) {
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
