-- prism-control-plane 0013: the unmetered ceiling and a suspension that has a reason (prism-control-plane#148).
--
-- THREE COLUMNS AND TWO PARTIAL INDEXES. No new counter table: the ceiling is counted from `usage_events`
-- inside the gate, so the number the gate acts on is the ledger itself and cannot drift from it.
--
-- accounts.suspended_reason
--   `suspended_at` was always a timestamp with no writer. This adds the reason beside it. NULL on a
--   not-suspended account. A fixed word, never request content.
--
-- usage_events.unmetered_class
--   Why an unmetered row counts toward the ceiling or does not.
--     provider  the provider failed or timed out (upstream_error, timeout, provider_failed, a chat
--               timeout, a stream that broke). An honest user hits these during an outage, so they do NOT
--               count toward the ceiling.
--     counted   anything else the plane could not price. These count.
--   NULL on a metered row. One fixed word, so it cannot carry prompt or completion text. Written at
--   insert time by one function (src/unmetered.ts classifyUnmetered); the backfill below applies the
--   same rule to old rows with the same patterns.

ALTER TABLE accounts ADD COLUMN suspended_reason TEXT;

-- accounts.unmetered_reset_at
--   Set when an operator lifts a suspension (or clears a lockout). The ceiling counts only rows at or
--   after this instant. Without it a lifted suspension would be undone by the very next request: the
--   repeat check still sees the old ceiling days and suspends again. A timestamp, not request content.
ALTER TABLE accounts ADD COLUMN unmetered_reset_at TEXT;
ALTER TABLE usage_events ADD COLUMN unmetered_class TEXT;

UPDATE usage_events
   SET unmetered_class = CASE
         WHEN unmetered_reason IN ('upstream_error', 'timeout', 'provider_failed')
           OR unmetered_reason LIKE 'upstream did not %'
           OR unmetered_reason LIKE 'the stream failed (upstream or transport error)%'
         THEN 'provider'
         ELSE 'counted'
       END
 WHERE metered = 0;

-- The gate counts one account's unmetered rows today, and the alert counts the deployment's in the last
-- hour. Partial on metered = 0 so the index holds only the rare rows these queries read.
CREATE INDEX IF NOT EXISTS idx_usage_events_unmetered_account
  ON usage_events(account_id, created_at) WHERE metered = 0;
CREATE INDEX IF NOT EXISTS idx_usage_events_unmetered_time
  ON usage_events(created_at) WHERE metered = 0;
