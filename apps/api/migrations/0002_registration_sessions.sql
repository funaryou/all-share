-- T04 additive migration: credential storage, registration idempotency, sessions.
-- Existing users/shares rows are kept exactly as they are (legacy rows may
-- contain case-variant duplicate emails, which the old schema allowed);
-- seeded users keep password_hash NULL (no credentials).

ALTER TABLE users ADD COLUMN password_hash TEXT;

-- Lookup-only (non-unique) index: new registrations reject any normalized
-- email that already exists (see the atomic NOT EXISTS insert in the API),
-- but legacy rows are neither rewritten nor constrained by this index.
CREATE INDEX IF NOT EXISTS idx_users_email_normalized ON users(lower(email));

-- One row per successful registration, written in the same D1 batch
-- transaction as the user insert. Replay checks compare the name snapshot
-- and normalized email, and verify the password against the user's slow
-- Argon2id hash -- no fast password digest is stored.
CREATE TABLE IF NOT EXISTS registration_requests (
  idempotency_key TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  name_snapshot TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- T05/T06 sessions: only the columns needed for revocation and expiry checks.
-- T04 issues no sessions and no cookies; tokens (issued in T05) are stored
-- only as SHA-256 digests in token_hash.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
