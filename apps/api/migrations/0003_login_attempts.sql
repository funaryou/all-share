-- T05 additive migration: login attempt limiting, stored in the same D1
-- database as sessions. Plaintext emails, IP addresses and passwords are
-- never stored: subject_hash is the SHA-256 hex digest of a domain-separated
-- subject ("email:<normalized email>" or "ip:<CF-Connecting-IP>").
-- Thresholds and the fixed 15-minute window are enforced in src/index.ts;
-- locked_until is set when a subject reaches its failure threshold.

CREATE TABLE IF NOT EXISTS login_attempts (
  subject_hash TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_started_at TEXT NOT NULL,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
