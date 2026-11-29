-- Restore the anonymous-ballot double-spend guard from 0021.
--
-- Found missing from prod on 2026-11-29 (only the index declared in
-- shared/schema.ts survived — most likely dropped by a drizzle-kit push).
-- While it was missing, 8 anonymous ballots were stored as exact repeats of
-- an already-stored token (same token string, ms apart — most likely the
-- client casting one pending ballot twice concurrently):
--
--   proposal  98: id 125           (+1 yes)
--   proposal 107: ids 132, 134     (+2 opt_2)
--   proposal 108: id 137           (+1 counter_238)
--   proposal 111: ids 139, 142     (+1 opt_3, +1 status_quo)
--   proposal 114: ids 141, 154     (+2 opt_1)
--
-- None changed an outcome (107 stays 2–1, 111 stays a 1–1 tie, the rest are
-- single-option). The rows are kept, not deleted: removing them would break
-- the prev_hash chain and the published anchors. They are excluded from the
-- index by id so every NEW repeat is refused.
-- See docs/incidents/2026-11-29-anonymous-ballot-duplicates.md.

BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS "proposal_votes_token_unique"
  ON "proposal_votes" ("proposal_id", "vote_token")
  WHERE "vote_token" IS NOT NULL
    AND "id" NOT IN (125, 132, 134, 137, 139, 141, 142, 154);

COMMIT;
