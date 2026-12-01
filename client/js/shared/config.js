// Shared settings every page module imports.

// ---- API configuration ----
// Pages served from a local host talk to the local API on the same host, so
// local testing never reaches production data.
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];
export const API_BASE = LOCAL_HOSTS.includes(window.location.hostname)
  ? `http://${window.location.hostname}:4000`
  : 'https://ticket-management-system-9ssy.onrender.com';

// Must match CODE_LENGTH in docket-server/utils/mfa.js.
export const MFA_CODE_LENGTH = 6;

// Anything that came from the server or the user (subjects, names, emails,
// escalation reasons, audit details...) goes through this before being
// concatenated into an innerHTML string. Customers and self-sign-in
// visitors control those values, and they're rendered in the agent/admin
// consoles where a session token sits in storage.
export function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
