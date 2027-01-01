-- Limits on guessing a sign-in code that hold under load and cannot be reset.
--
-- ADDITIVE ONLY. The previous release keeps working against this schema, which
-- matters twice: migrations are applied before the code ships, and rolling the
-- code back must not need the schema rolled back.

-- SHA-256 of a random value held only by the page that asked for the code. A
-- short code can be guessed against only by whoever holds it, so knowing an
-- operator's address is no longer enough to guess at, use up, or cancel the
-- code they are waiting for. NULL on rows written by earlier releases, which
-- can therefore no longer be redeemed (they live ten minutes).
ALTER TABLE login_codes ADD COLUMN challenge_hash TEXT;

-- 'short' is the ordinary six digits. 'long' is 80 random bits, sent instead
-- once an address is under pressure: it cannot be guessed, so it needs no cap,
-- so reaching a cap never has to mean refusing the real user.
ALTER TABLE login_codes ADD COLUMN kind TEXT NOT NULL DEFAULT 'short';

-- Set when a code actually signed somebody in. consumed_at is also set on codes
-- that were merely cancelled, so it cannot tell a used code from a dead one.
ALTER TABLE login_codes ADD COLUMN redeemed_at TEXT;

-- Guesses per source per hour. Holds NO address and no hash of one: sources are
-- folded into 4096 shared groups with a keyed hash, and only the group number
-- is stored. Rows are deleted as soon as the next hour begins counting.
CREATE TABLE login_source_counters (
  scope   TEXT    NOT NULL,
  bucket  INTEGER NOT NULL,
  hour    INTEGER NOT NULL,
  n       INTEGER NOT NULL,
  PRIMARY KEY (scope, bucket, hour)
);
