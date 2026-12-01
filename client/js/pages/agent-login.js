// Agent sign-in page (agent-login.html).
import { API_BASE } from '../shared/config.js';
import { saveSession } from '../shared/session.js';
import { promptForMfaCode } from '../shared/mfa.js';
import { normalizeAgent } from '../shared/agents.js';

// Agent sign-in (agent-login.html): POST /api/agents looks the agent up by
// email (agents are invite-only — an unknown email gets an error, not a new
// account), and there's no agent password on the backend — the emailed MFA
// code is what actually proves the agent owns the address. The client-side
// password check stays as-is (just requires something typed).
function loginOrCreateAgentByEmail(email, fallbackName, onDone, onError) {
  fetch(API_BASE + '/api/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ full_name: fallbackName, email: email, created_by: 'self-signup' })
  })
    .then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || 'Unable to sign in.');
        return data;
      });
    })
    .then(function (challenge) {
      return promptForMfaCode(challenge, email);
    })
    .then(function (verified) {
      var agent = normalizeAgent(verified.record);
      agent.token = verified.token;
      onDone(agent);
    })
    .catch(onError);
}

// ---- Agent sign-in (agent-login.html): validation + confirmation stub ----
var agentLoginForm = document.getElementById('agentLoginForm');
if (agentLoginForm) {
  var submitAgentLoginBtn = document.getElementById('submitAgentLogin');
  var submitAgentLoginDefaultLabel = submitAgentLoginBtn.textContent;

  // Agents are added by an admin, so "forgot which email" just points
  // them back to that admin rather than to the customer account-help form.
  var agentForgotEmail = document.getElementById('agentForgotEmail');
  var agentEmailHint = document.getElementById('agentEmailHint');
  agentForgotEmail.addEventListener('click', function (e) {
    e.preventDefault();
    agentEmailHint.hidden = !agentEmailHint.hidden;
    agentForgotEmail.setAttribute('aria-expanded', String(!agentEmailHint.hidden));
  });

  submitAgentLoginBtn.addEventListener('click', function () {
    var email = document.getElementById('agentEmail');

    var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim());
    if (!emailOk) {
      document.getElementById('f-agentEmail').classList.add('invalid');
      return;
    }
    document.getElementById('f-agentEmail').classList.remove('invalid');

    var namePart = email.value.trim().split('@')[0].replace(/[._]/g, ' ');
    var displayName = namePart.replace(/\b\w/g, function (c) { return c.toUpperCase(); });

    submitAgentLoginBtn.disabled = true;
    submitAgentLoginBtn.textContent = 'Signing in…';

    // Only works for an email an admin has already added from the admin console.
    loginOrCreateAgentByEmail(email.value.trim(), displayName, function (record) {
      submitAgentLoginBtn.disabled = false;
      submitAgentLoginBtn.textContent = submitAgentLoginDefaultLabel;

      document.getElementById('agentStubId').textContent = record.id;
      document.getElementById('agentStubName').textContent = ', ' + record.name.split(' ')[0];
      agentLoginForm.style.display = 'none';
      document.getElementById('agentStub').classList.add('show');

      saveSession('docketAgent', {
        id: record.id,
        name: record.name,
        email: record.email,
        token: record.token
      }, document.getElementById('keepSignedIn').checked);
    }, function (err) {
      submitAgentLoginBtn.disabled = false;
      submitAgentLoginBtn.textContent = submitAgentLoginDefaultLabel;
      if (err.cancelled) return;
      console.error('Agent sign-in error:', err);
      document.getElementById('f-agentEmail').classList.add('invalid');
      alert(err.message || 'Unable to sign in. Please try again.');
    });
  });
}
