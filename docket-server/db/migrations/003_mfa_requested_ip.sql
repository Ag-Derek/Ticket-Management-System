-- The address each sign-in code was requested from (#55). utils/mfa.js
-- counts requests per (email, IP) as well as per email, so someone who
-- knows an address can't use up its allowance from their own network and
-- lock the owner out. Rows from before this column existed are null and
-- count as one network of their own; they're gone within a day anyway.
ALTER TABLE mfa_challenges ADD COLUMN IF NOT EXISTS requested_ip TEXT;

CREATE INDEX IF NOT EXISTS idx_mfa_challenges_email_ip
  ON mfa_challenges(owner_type, email, requested_ip, created_at DESC);
