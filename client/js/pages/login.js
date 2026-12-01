// Customer sign-in page (login.html).
import { saveUserSession } from '../shared/session.js';
import { postJson, promptForMfaCode } from '../shared/mfa.js';
import { showCurrentStepPill } from '../shared/step-pills.js';

showCurrentStepPill();

// Wrapped in a function so a customer who's already signed in can return
// early (straight to the portal), as the code did inside app.js's
// DOMContentLoaded callback. A module can't return at the top level.
function initSignIn() {
  // ---- Customer sign-in (login.html): email -> emailed code -> portal ----
  var signInForm = document.getElementById('signInForm');
  if (signInForm) {
    var signedInUser = null;
    try { signedInUser = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { signedInUser = null; }
    if (signedInUser && signedInUser.token) {
      window.location.replace('portal.html');
      return;
    }

    var signInEmail = document.getElementById('signInEmail');
    var signInField = document.getElementById('f-signInEmail');
    var signInErr = document.getElementById('err-signInEmail');
    var submitSignInBtn = document.getElementById('submitSignIn');
    var submitSignInDefaultLabel = submitSignInBtn.textContent;

    function showSignInError(message) {
      signInErr.textContent = message;
      signInField.classList.add('invalid');
    }

    function submitSignIn() {
      if (submitSignInBtn.disabled) return;
      var email = signInEmail.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        showSignInError('Enter a valid email address.');
        return;
      }
      signInField.classList.remove('invalid');
      submitSignInBtn.disabled = true;
      submitSignInBtn.textContent = 'Sending code…';

      postJson('/api/users/sign-in', { email: email })
        .then(function (res) {
          if (res.ok) return promptForMfaCode(res.data, email);
          if (res.data.signup) {
            // Point at "Find my account" before "Create an account", so someone
            // who's sure they've signed up before doesn't make a duplicate.
            signInErr.innerHTML = '';
            signInErr.appendChild(document.createTextNode((res.data.error || 'No account found.') + ' '));
            var helpLink = document.createElement('a');
            helpLink.href = '#';
            helpLink.className = 'account-help-link';
            helpLink.textContent = 'Find my account';
            helpLink.addEventListener('click', openAccountHelp);
            signInErr.appendChild(helpLink);
            signInErr.appendChild(document.createTextNode(' or '));
            var link = document.createElement('a');
            link.href = 'profile.html';
            link.textContent = 'create a new account';
            signInErr.appendChild(link);
            signInErr.appendChild(document.createTextNode('.'));
            signInField.classList.add('invalid');
            return null;
          }
          throw new Error(res.data.error || 'Unable to sign in.');
        })
        .then(function (verified) {
          if (!verified) return;
          saveUserSession(verified);
          window.location.href = 'portal.html';
        })
        .catch(function (err) {
          if (err.cancelled) return;
          console.error('Sign-in error:', err);
          showSignInError(err.message || 'Something went wrong. Please try again.');
        })
        .finally(function () {
          submitSignInBtn.disabled = false;
          submitSignInBtn.textContent = submitSignInDefaultLabel;
        });
    }

    submitSignInBtn.addEventListener('click', submitSignIn);
    signInEmail.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitSignIn(); });

    // ---- "Find my account" (POST /api/account-help) ----
    // For customers who can't remember which email they signed up with. The
    // server answers the same way whether or not anything matches, and an
    // admin follows up from the Account Help tab.
    var accountHelpForm = document.getElementById('accountHelpForm');
    var accountHelpDone = document.getElementById('accountHelpDone');

    function showSignInCard(which) {
      signInForm.style.display = which === 'signin' ? '' : 'none';
      accountHelpForm.style.display = which === 'help' ? '' : 'none';
      accountHelpDone.style.display = which === 'done' ? '' : 'none';
    }

    function openAccountHelp(e) {
      if (e) e.preventDefault();
      showSignInCard('help');
      document.getElementById('helpName').focus();
    }

    function backToSignIn(e) {
      if (e) e.preventDefault();
      showSignInCard('signin');
      signInEmail.focus();
    }

    document.querySelectorAll('.account-help-link').forEach(function (a) { a.addEventListener('click', openAccountHelp); });
    document.getElementById('backToSignIn').addEventListener('click', backToSignIn);
    document.getElementById('doneBackToSignIn').addEventListener('click', backToSignIn);

    var submitAccountHelpBtn = document.getElementById('submitAccountHelp');
    var accountHelpSubmitErr = document.getElementById('err-helpSubmit');

    function submitAccountHelp() {
      if (submitAccountHelpBtn.disabled) return;
      var nameEl = document.getElementById('helpName');
      var emailEl = document.getElementById('helpEmail');
      var nameOk = !!nameEl.value.trim();
      var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailEl.value.trim());
      document.getElementById('f-helpName').classList.toggle('invalid', !nameOk);
      document.getElementById('f-helpEmail').classList.toggle('invalid', !emailOk);
      accountHelpSubmitErr.style.display = 'none';
      if (!nameOk || !emailOk) return;

      submitAccountHelpBtn.disabled = true;
      submitAccountHelpBtn.textContent = 'Sending…';

      postJson('/api/account-help', {
        full_name: nameEl.value.trim(),
        contact_email: emailEl.value.trim(),
        phone: document.getElementById('helpPhone').value.trim(),
        organization: document.getElementById('helpOrganization').value.trim(),
        details: document.getElementById('helpDetails').value.trim(),
        website: document.getElementById('helpWebsite').value
      })
        .then(function (res) {
          if (!res.ok) throw new Error(res.data.error || 'Unable to send your request.');
          document.getElementById('accountHelpDoneText').textContent = res.data.message;
          showSignInCard('done');
        })
        .catch(function (err) {
          accountHelpSubmitErr.textContent = err.message && err.message !== 'Failed to fetch' ? err.message : 'Network error. Please try again.';
          accountHelpSubmitErr.style.display = 'block';
        })
        .finally(function () {
          submitAccountHelpBtn.disabled = false;
          submitAccountHelpBtn.textContent = 'Send request';
        });
    }

    submitAccountHelpBtn.addEventListener('click', submitAccountHelp);
  }
}

initSignIn();
