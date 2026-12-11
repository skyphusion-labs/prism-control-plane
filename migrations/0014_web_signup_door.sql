-- prism-control-plane 0014: the web signup door (prism-control-plane#135, #160).
--
-- Four things, all for POST /v1/signup with provider "playground" and POST /v1/signup/close. Apple and
-- Google doors are not built here. Nothing in this file can hold request content: every column is an
-- id, a keyed hash, a count or a timestamp.
--
-- accounts.door
--   Which door the account came through: 'ios', 'android' or 'web'. NULL for an account an operator
--   made. The close route reads it and refuses to close an account whose door is not 'web'.
--
-- accounts.closed_at
--   Set when the account is closed (POST /v1/signup/close). A closed account refuses every route. A
--   timestamp, not a boolean, like suspended_at.
ALTER TABLE accounts ADD COLUMN door TEXT;
ALTER TABLE accounts ADD COLUMN closed_at TEXT;

-- One row per signup subject: HMAC-SHA256(key, provider || ":" || subject). Never the subject.
--
-- hmac_version
--   The version of the HMAC key that made subject_hash. A lookup tries EVERY live version, so rotating
--   the secret does not make a known subject look new (a second trial for every user).
-- trial_granted
--   1 when this subject has taken a trial. The Later grant rule reads it.
-- account_id
--   The account this subject owns. NULL after the account is closed: the link is removed, and the row
--   stays as a tombstone so a second close answers 200 and a signup for a closed id is refused.
-- closed_on
--   The day the account was closed (YYYY-MM-DD). The only date kept after a close.
CREATE TABLE IF NOT EXISTS signup_subjects (
  provider      TEXT NOT NULL,
  subject_hash  TEXT NOT NULL,
  hmac_version  TEXT NOT NULL,
  door          TEXT NOT NULL,
  account_id    TEXT,
  trial_granted INTEGER NOT NULL DEFAULT 0,
  trial_reason  TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  closed_on     TEXT,
  PRIMARY KEY (provider, subject_hash)
);
CREATE INDEX IF NOT EXISTS idx_signup_subjects_account ON signup_subjects(account_id);

-- The playground credential (pcs_<id>_<secret>). Only the SHA-256 of the secret is stored, so a
-- leaked table is not a set of usable credentials. `id` is NOT secret: it selects the one candidate
-- row, and the secret is then compared in constant time. Two credentials may be active at once, so
-- rotation is mint, deploy, revoke. last_used_at shows an operator which one is still in use.
CREATE TABLE IF NOT EXISTS signup_credentials (
  id           TEXT PRIMARY KEY,
  secret_hash  TEXT NOT NULL,
  door         TEXT NOT NULL DEFAULT 'web',
  label        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked_at   TEXT
);

-- The daily trial budget and the per-credential daily grant count. One row per (UTC day, scope).
-- scope is 'door:web', 'total' or 'cred:<credential id>'. A claim is one conditional UPDATE that adds
-- only if the result stays at or under the cap, so a broken counter grants nothing. Counts and
-- micro-USD only; no account id, subject or address.
CREATE TABLE IF NOT EXISTS signup_budget (
  day       TEXT NOT NULL,
  scope     TEXT NOT NULL,
  micro_usd INTEGER NOT NULL DEFAULT 0,
  grants    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, scope)
);
