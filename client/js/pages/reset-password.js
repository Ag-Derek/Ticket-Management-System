// Reset password page (reset-password.html).
import { postJson } from '../shared/mfa.js';

// ---- Reset password (reset-password.html): token from the emailed link's #fragment ----
var resetPasswordForm = document.getElementById('resetPasswordForm');
if (resetPasswordForm) {
  var resetToken = new URLSearchParams(window.location.hash.slice(1)).get('token');
  // Drop the token from the address bar/history now that it's been read.
  if (window.history.replaceState) window.history.replaceState(null, '', window.location.pathname);

  var newPassword = document.getElementById('newPassword');
  var confirmPassword = document.getElementById('confirmPassword');
  var newPasswordField = document.getElementById('f-newPassword');
  var confirmPasswordField = document.getElementById('f-confirmPassword');
  var newPasswordErr = document.getElementById('err-newPassword');
  var submitResetBtn = document.getElementById('submitResetPassword');
  var submitResetDefaultLabel = submitResetBtn.textContent;
  var loginPageByRole = { admin: 'admin-login.html', agent: 'agent-login.html', user: 'login.html' };

  if (!resetToken) {
    newPasswordErr.textContent = 'This reset link is incomplete. Open the link from your email again, or request a new one.';
    newPasswordField.classList.add('invalid');
    submitResetBtn.disabled = true;
  }

  function submitReset() {
    if (submitResetBtn.disabled) return;
    newPasswordErr.textContent = 'Use at least 8 characters.';
    var valid = true;
    if (newPassword.value.length < 8) { newPasswordField.classList.add('invalid'); valid = false; }
    else { newPasswordField.classList.remove('invalid'); }
    if (confirmPassword.value !== newPassword.value) { confirmPasswordField.classList.add('invalid'); valid = false; }
    else { confirmPasswordField.classList.remove('invalid'); }
    if (!valid) return;

    submitResetBtn.disabled = true;
    submitResetBtn.textContent = 'Saving…';

    postJson('/api/auth/password-reset/confirm', { token: resetToken, password: newPassword.value })
      .then(function (res) {
        if (!res.ok) throw new Error(res.data.error || 'Unable to reset your password.');
        document.getElementById('resetPasswordSignIn').href = loginPageByRole[res.data.role] || 'login.html';
        resetPasswordForm.style.display = 'none';
        document.getElementById('resetPasswordStub').classList.add('show');
      })
      .catch(function (err) {
        newPasswordErr.textContent = err.message && err.message !== 'Failed to fetch' ? err.message : 'Network error. Please try again.';
        newPasswordField.classList.add('invalid');
        submitResetBtn.disabled = false;
        submitResetBtn.textContent = submitResetDefaultLabel;
      });
  }

  submitResetBtn.addEventListener('click', submitReset);
  confirmPassword.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitReset(); });
}
