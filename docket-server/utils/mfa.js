// Email MFA: every sign-in (user, agent, admin) ends with a 6-digit code
// emailed to the account's address, and no session token is issued until
// it's entered. The routes that used to mint a token directly
// (POST /api/auth/login, POST /api/users, POST /api/agents) now call
// createChallenge() instead; POST /api/auth/mfa/verify is the one place a
// token comes out.
//
// For customers and agents the code is the *only* credential (they have no
// password), so the limits below are what make it safe, not the code
// length alone:
//   - MAX_ATTEMPTS wrong guesses burn the challenge (start over from login);
//     a resend gives a new code but not new attempts
//   - new challenges are limited per email *and network* (the requesting
//     IP): MAX_CHALLENGES_PER_WINDOW per window and
//     MAX_NETWORK_CHALLENGES_PER_DAY per 24h. Counting per network means
//     someone who knows an address can't use up its allowance and lock the
//     owner out (#55): the owner signing in from elsewhere has their own.
//   - MAX_CHALLENGES_PER_DAY per email per 24h across all networks is the
//     backstop, so an attacker can't keep requesting fresh codes to guess
//     against. That's at most 30 x 5 = 150 guesses a day against
//     1,000,000 codes. Reaching it takes requests from at least three
//     networks, and it's written to the audit log when it happens.
//   - a new challenge leaves older unused ones working, so a code that
//     arrives late still signs you in; once any code for an email is used,
//     the rest of that email's unused codes are expired
//   - codes expire after CODE_TTL_MINUTES and are single-use
// Only an HMAC of the code is stored — a database leak doesn't expose
// live codes.

const crypto = require('crypto');
const db = require('../db/connection');
const { sendEmail, escapeHtml, greetingFor, MUTED } = require('./email');
const { recordAuditLog } = require('./audit');

const CODE_LENGTH = 6;
const CODE_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const MAX_SENDS = 3;                 // initial send + 2 resends
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_CHALLENGES_PER_WINDOW = 5;
const CHALLENGE_WINDOW_MINUTES = 15;
const MAX_NETWORK_CHALLENGES_PER_DAY = 10;   // per email per IP
const MAX_CHALLENGES_PER_DAY = 30;           // per email, all networks

const SECRET = process.env.AUTH_TOKEN_SECRET;

// Thrown for anything the route should turn into a specific HTTP status
// rather than a generic 500.
class MfaError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

function generateCode() {
  return String(crypto.randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, '0');
}

// Salted with the challenge id so the same code on two challenges never
// hashes the same.
function hashCode(challengeId, code) {
  return crypto.createHmac('sha256', SECRET).update(`${challengeId}:${code}`).digest('hex');
}

function codesMatch(challengeId, code, storedHash) {
  const a = Buffer.from(hashCode(challengeId, code), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function sendCodeEmail(email, fullName, code) {
  // fullName can come straight from an unauthenticated sign-up form, so it
  // must be escaped before it lands in the html body.
  const greeting = greetingFor(fullName);
  await sendEmail({
    to: email,
    subject: `Your Docket sign-in code: ${code}`,
    text:
      `${greeting}\n\nYour Docket sign-in code is ${code}. It expires in ${CODE_TTL_MINUTES} minutes.\n\n` +
      `If you didn't try to sign in, you can ignore this email — no one can get in without this code.`,
    html:
      `<p>${escapeHtml(greeting)}</p>` +
      `<p>Your Docket sign-in code is:</p>` +
      `<p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">${code}</p>` +
      `<p>It expires in ${CODE_TTL_MINUTES} minutes.</p>` +
      `<p style="color:${MUTED}">If you didn't try to sign in, you can ignore this email — no one can get in without this code.</p>`
  });
}

// ownerId is null for a first-time sign-up; context.pending then carries
// the profile to create once the code is verified. ip is the requester's
// address (req.ip); a missing one counts as a network of its own.
async function createChallenge({ ownerType, ownerId, email, fullName, context, ip }) {
  const requestedIp = ip || null;

  // Relies on the housekeeping DELETE below keeping at least a day of rows.
  const counts = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE requested_ip IS NOT DISTINCT FROM $3
                          AND created_at > now() - make_interval(mins => $4)) AS network_window,
       COUNT(*) FILTER (WHERE requested_ip IS NOT DISTINCT FROM $3) AS network_day,
       COUNT(*) AS email_day
     FROM mfa_challenges
     WHERE owner_type = $1 AND email = $2 AND created_at > now() - interval '1 day'`,
    [ownerType, email, requestedIp, CHALLENGE_WINDOW_MINUTES]
  );
  const { network_window, network_day, email_day } = counts.rows[0];
  if (Number(network_window) >= MAX_CHALLENGES_PER_WINDOW) {
    throw new MfaError(429, `Too many sign-in attempts. Try again in ${CHALLENGE_WINDOW_MINUTES} minutes.`);
  }
  if (Number(network_day) >= MAX_NETWORK_CHALLENGES_PER_DAY || Number(email_day) >= MAX_CHALLENGES_PER_DAY) {
    throw new MfaError(429, 'Too many sign-in attempts today. Try again tomorrow or contact your administrator.');
  }

  // Housekeeping. Older unused codes for this email are left alone; they
  // expire on their own, or when any one of them is used (verifyChallenge).
  await db.query(`DELETE FROM mfa_challenges WHERE created_at < now() - interval '1 day'`);

  const id = crypto.randomUUID();
  const code = generateCode();
  await db.query(
    `INSERT INTO mfa_challenges (id, owner_type, owner_id, email, code_hash, context, expires_at, requested_ip)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7), $8)`,
    [id, ownerType, ownerId || null, email, hashCode(id, code), JSON.stringify({ ...context, full_name: fullName || null }), CODE_TTL_MINUTES, requestedIp]
  );

  // This request used the address's last code for the day: tell admins,
  // since it may mean someone else is requesting codes for it. Written once,
  // by the request that fills the cap, not by each refused one after it.
  if (Number(email_day) + 1 === MAX_CHALLENGES_PER_DAY) {
    const networks = await db.query(
      `SELECT COUNT(DISTINCT requested_ip) AS n FROM mfa_challenges
       WHERE owner_type = $1 AND email = $2 AND created_at > now() - interval '1 day'`,
      [ownerType, email]
    );
    await recordAuditLog({
      actorType: ownerType,
      actorId: ownerId || null,
      actorName: fullName || null,
      action: 'auth.mfa_daily_cap',
      details: { email, limit: MAX_CHALLENGES_PER_DAY, networks: Number(networks.rows[0].n) }
    });
  }

  try {
    await sendCodeEmail(email, fullName, code);
  } catch (err) {
    console.error('MFA: failed to send code email:', err);
    await db.query('UPDATE mfa_challenges SET expires_at = now() WHERE id = $1', [id]);
    throw new MfaError(502, "We couldn't send your sign-in code. Please try again shortly.");
  }

  return { mfaRequired: true, challengeId: id, expiresInSeconds: CODE_TTL_MINUTES * 60 };
}

// Returns the challenge row on success; throws MfaError otherwise.
async function verifyChallenge(challengeId, code) {
  if (typeof challengeId !== 'string' || typeof code !== 'string' || !new RegExp(`^\\d{${CODE_LENGTH}}$`).test(code.trim())) {
    throw new MfaError(400, `Enter the ${CODE_LENGTH}-digit code from your email.`);
  }

  // Count the attempt atomically before checking it, so parallel guesses
  // can't slip past MAX_ATTEMPTS.
  const claimed = await db.query(
    `UPDATE mfa_challenges SET attempts = attempts + 1
     WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() AND attempts < $2
     RETURNING *`,
    [challengeId, MAX_ATTEMPTS]
  );
  const challenge = claimed.rows[0];

  if (!challenge) {
    const existing = await db.query('SELECT attempts, consumed_at, expires_at FROM mfa_challenges WHERE id = $1', [challengeId]);
    const row = existing.rows[0];
    if (row && !row.consumed_at && row.attempts >= MAX_ATTEMPTS) {
      throw new MfaError(429, 'Too many incorrect codes. Please sign in again.', { restart: true });
    }
    throw new MfaError(401, 'This code has expired. Please sign in again.', { restart: true });
  }

  if (!codesMatch(challengeId, code.trim(), challenge.code_hash)) {
    const attemptsRemaining = MAX_ATTEMPTS - challenge.attempts;
    if (attemptsRemaining <= 0) {
      throw new MfaError(429, 'Too many incorrect codes. Please sign in again.', { restart: true, challenge });
    }
    throw new MfaError(401, 'Incorrect code.', { attemptsRemaining, challenge });
  }

  const consumed = await db.query(
    'UPDATE mfa_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id',
    [challengeId]
  );
  if (!consumed.rows[0]) {
    throw new MfaError(401, 'This code has already been used. Please sign in again.', { restart: true });
  }

  // Signed in: any other code still outstanding for this email stops working.
  await db.query(
    `UPDATE mfa_challenges SET expires_at = now()
     WHERE owner_type = $1 AND email = $2 AND id <> $3 AND consumed_at IS NULL AND expires_at > now()`,
    [challenge.owner_type, challenge.email, challengeId]
  );

  return challenge;
}

async function resendChallenge(challengeId) {
  if (typeof challengeId !== 'string') throw new MfaError(400, 'challengeId is required');

  const result = await db.query(
    `SELECT *, EXTRACT(EPOCH FROM (now() - last_sent_at)) AS seconds_since_send
     FROM mfa_challenges
     WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() AND attempts < $2`,
    [challengeId, MAX_ATTEMPTS]
  );
  const challenge = result.rows[0];
  if (!challenge) {
    throw new MfaError(401, 'This sign-in has expired. Please sign in again.', { restart: true });
  }
  if (challenge.send_count >= MAX_SENDS) {
    throw new MfaError(429, "You've requested too many codes. Please sign in again.", { restart: true });
  }
  const wait = Math.ceil(RESEND_COOLDOWN_SECONDS - Number(challenge.seconds_since_send));
  if (wait > 0) {
    throw new MfaError(429, `Please wait ${wait}s before requesting another code.`, { retryAfterSeconds: wait });
  }

  // A fresh code (the old one stops working) and a fresh expiry. The
  // send_count guard makes two simultaneous resend clicks send only once.
  const code = generateCode();
  const updated = await db.query(
    `UPDATE mfa_challenges
     SET code_hash = $2, send_count = send_count + 1, last_sent_at = now(),
         expires_at = now() + make_interval(mins => $3)
     WHERE id = $1 AND send_count = $4
     RETURNING id`,
    [challengeId, hashCode(challengeId, code), CODE_TTL_MINUTES, challenge.send_count]
  );
  if (!updated.rows[0]) {
    throw new MfaError(429, 'A new code is already on its way.');
  }

  try {
    await sendCodeEmail(challenge.email, challenge.context.full_name, code);
  } catch (err) {
    console.error('MFA: failed to resend code email:', err);
    throw new MfaError(502, "We couldn't send your sign-in code. Please try again shortly.");
  }

  return { challengeId, expiresInSeconds: CODE_TTL_MINUTES * 60 };
}

// Shared by every route that can throw MfaError.
function sendMfaError(res, err) {
  const { challenge, ...extra } = err.extra;
  return res.status(err.status).json({ error: err.message, ...extra });
}

module.exports = { createChallenge, verifyChallenge, resendChallenge, MfaError, sendMfaError };
