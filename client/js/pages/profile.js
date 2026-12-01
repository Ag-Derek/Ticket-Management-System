// Customer profile / sign-up page (profile.html).
import { API_BASE } from '../shared/config.js';
import { saveUserSession } from '../shared/session.js';
import { promptForMfaCode } from '../shared/mfa.js';
import { showCurrentStepPill } from '../shared/step-pills.js';

showCurrentStepPill();

// Profile form validation + confirmation stub
var profileForm = document.getElementById('profileForm');
if (profileForm) {

  // Returning-user check: if a profile already exists on this device, show it
  // straight away instead of minting a brand-new USR id every time someone
  // passes through login -> profile.
  function showProfileStub(user, isReturning) {
    document.getElementById('stubId').textContent = user.id;
    document.getElementById('stubName').textContent = ', ' + user.name.trim().split(' ')[0];
    document.getElementById('stubLead').textContent = isReturning
      ? 'Welcome back — we found a saved profile on this device.'
      : 'Your details are saved.';
    profileForm.style.display = 'none';
    document.getElementById('stub').classList.add('show');
    var notYouLink = document.getElementById('notYouLink');
    notYouLink.style.display = isReturning ? 'block' : 'none';
    var stubCta = document.getElementById('stubCta');
    stubCta.href = 'portal.html';
    stubCta.textContent = 'Go to my portal →';
  }

  var existingUser = null;
  try { existingUser = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { existingUser = null; }
  if (existingUser && existingUser.id && existingUser.name) {
    showProfileStub(existingUser, true);
  }

  document.getElementById('notYouLink').addEventListener('click', function (e) {
    e.preventDefault();
    localStorage.removeItem('docketUser');
    document.getElementById('notYouLink').style.display = 'none';
    document.getElementById('stub').classList.remove('show');
    profileForm.style.display = '';
    document.getElementById('fullName').value = '';
    document.getElementById('email').value = '';
    document.getElementById('phone').value = '';
    document.getElementById('dept').value = '';
    document.getElementById('org').value = '';
  });

  var submitProfileBtn = document.getElementById('submitProfile');
  var submitProfileDefaultLabel = submitProfileBtn ? submitProfileBtn.textContent : '';

  // Surfaces a submission-time error near the email field (reusing the
  // f-email/err-email pattern used elsewhere, e.g. admin-login), falling
  // back to alert() if this page doesn't have an err-email element.
  function showProfileError(message) {
    var emailWrap = document.getElementById('f-email');
    var emailErr = document.getElementById('err-email');
    if (emailWrap) emailWrap.classList.add('invalid');
    if (emailErr) {
      emailErr.textContent = message;
    } else {
      alert(message);
    }
  }

  submitProfileBtn.addEventListener('click', function () {
    var name = document.getElementById('fullName');
    var email = document.getElementById('email');
    var phone = document.getElementById('phone');
    var dept = document.getElementById('dept');
    var org = document.getElementById('org');
    var valid = true;

    if (!name.value.trim()) {
      document.getElementById('f-name').classList.add('invalid');
      valid = false;
    } else {
      document.getElementById('f-name').classList.remove('invalid');
    }

    var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim());
    if (!emailOk) {
      document.getElementById('f-email').classList.add('invalid');
      valid = false;
    } else {
      document.getElementById('f-email').classList.remove('invalid');
    }

    if (!valid) return;

    submitProfileBtn.disabled = true;
    submitProfileBtn.textContent = 'Saving…';

    fetch(API_BASE + '/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: name.value.trim(),
        email: email.value.trim(),
        phone: phone && phone.value.trim() ? phone.value.trim() : null,
        department: dept && dept.value.trim() ? dept.value.trim() : null,
        organization: org && org.value.trim() ? org.value.trim() : null
      })
    })
      .then(function (response) {
        return response.json().then(function (data) {
          if (!response.ok) throw new Error(data.error || 'Unable to save your profile.');
          return data;
        });
      })
      .then(function (challenge) {
        return promptForMfaCode(challenge, email.value.trim());
      })
      .then(function (verified) {
        var newUser = saveUserSession(verified);
        document.getElementById('f-email').classList.remove('invalid');
        showProfileStub(newUser, verified.returning === true);
      })
      .catch(function (err) {
        if (err.cancelled) return;
        console.error('Profile creation error:', err);
        showProfileError(err.message || 'Something went wrong. Please try again.');
      })
      .finally(function () {
        submitProfileBtn.disabled = false;
        submitProfileBtn.textContent = submitProfileDefaultLabel;
      });
  });
}
