-- In-app voice calls (#69). One-to-one WebRTC audio calls between a ticket's
-- customer and its assigned agent or an admin. The audio goes directly
-- between the two browsers; Docket only passes the connection messages
-- ("signals") between them, through routes/calls.js. See utils/calls.js for
-- the lifecycle.
--
-- caller_type / callee_type use the chat's naming (customer | agent | admin).
-- caller_seen_at / callee_seen_at are when each side last polled the call,
-- so a call left active by a closed browser is ended instead of blocking the
-- ticket forever.
CREATE TABLE IF NOT EXISTS call_sessions (
  id              INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id       TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  caller_type     TEXT NOT NULL CHECK (caller_type IN ('customer', 'agent', 'admin')),
  caller_id       TEXT NOT NULL,
  callee_type     TEXT NOT NULL CHECK (callee_type IN ('customer', 'agent', 'admin')),
  callee_id       TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'ringing'
                  CHECK (status IN ('ringing', 'active', 'ended', 'declined', 'missed', 'failed')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at     TIMESTAMPTZ,
  ended_at        TIMESTAMPTZ,
  end_reason      TEXT,
  caller_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  callee_seen_at  TIMESTAMPTZ
);

-- Only one ringing or active call per ticket. The routes check first, and
-- this index settles a race between two starts at the same moment.
CREATE UNIQUE INDEX IF NOT EXISTS idx_call_sessions_one_live
  ON call_sessions(ticket_id) WHERE status IN ('ringing', 'active');
-- The notification poll's "is anyone ringing me?" lookup.
CREATE INDEX IF NOT EXISTS idx_call_sessions_callee_live
  ON call_sessions(callee_type, callee_id) WHERE status IN ('ringing', 'active');
CREATE INDEX IF NOT EXISTS idx_call_sessions_caller_live
  ON call_sessions(caller_type, caller_id) WHERE status IN ('ringing', 'active');

-- WebRTC offer/answer/ICE candidates in transit. Deleted as soon as the call
-- ends, so this table only ever holds rows for live calls.
CREATE TABLE IF NOT EXISTS call_signals (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id     INTEGER NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
  from_side   TEXT NOT NULL CHECK (from_side IN ('caller', 'callee')),
  kind        TEXT NOT NULL CHECK (kind IN ('offer', 'answer', 'candidate')),
  payload     JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_call_signals_call ON call_signals(call_id, id);
