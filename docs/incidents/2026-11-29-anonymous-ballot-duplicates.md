# 2026-11-29 — Anonymous-ballot double-spend guards

## Summary

Two independent holes in anonymous voting were found and closed on 2026-11-29.

1. **`verify()` ignored the token** (`shared/blind-sig.ts`). The RSA signature
   covers `32 random bytes ‖ token`, but `verify` only checked the signature on
   the prepared message and never checked that it ended with the submitted
   token. One valid `(preparedMsg, signature)` pair therefore accepted any
   number of made-up tokens on the unauthenticated
   `POST /api/proposals/:id/anonymous-vote` (and panel registration). The
   server also reads `minCastTime` from that token, so the anonymity delay
   could be skipped too.
2. **The unique index `proposal_votes_token_unique` was missing in prod.**
   Migration 0021 creates it and the code relied on it alone to refuse a
   re-used token, but only the index declared in `shared/schema.ts`
   (`proposal_votes_proposal_id_idx`) existed. The other migration-defined
   indexes on `proposal_votes` were also absent — most likely a
   `drizzle-kit push` synced the table to the schema file (not verified).

## Impact found

Checked by comparing anonymous ballots with signatures issued
(`blind_sig_issuance`), and ballots with distinct tokens.

**Hole 1:** no evidence of use. No ballot uses a token without a matching
duplicate or signature. Caveat: a forged ballot built from a signature whose
owner never voted leaves no trace (the prepared message is not stored), so
this is "no proof", not "proven clean".

**Hole 2:** 8 ballots were stored as exact repeats of an already-stored token
(same token string, same embedded `minCastTime`, same choice, 10–350 ms apart
in most cases). This fits the client casting one pending ballot twice
concurrently (app-start flush + proposal page) rather than an attack.

| Proposal | Duplicate row ids | Counted | Real | Outcome changed? |
|---|---|---|---|---|
| 98  | 125      | yes 2                          | yes 1                          | no (single option) |
| 107 | 132, 134 | opt_2 4, opt_3 1               | opt_2 2, opt_3 1               | no (2–1) |
| 108 | 137      | counter_238 3                  | counter_238 2                  | no (single option) |
| 111 | 139, 142 | opt_3 2, status_quo 2          | opt_3 1, status_quo 1          | no (tie either way) |
| 114 | 141, 154 | opt_1 3                        | opt_1 1                        | no (single option) |

**Decision (owner, 2026-11-29): document only.** The rows stay in
`proposal_votes` and in the stored tallies. Deleting them would break the
`prev_hash` chain and the externally anchored head hashes.

Other count mismatches that are not duplicates:

- **Proposal 17**: 26 ballots vs 2 signatures. 24 rows share one second on
  2026-07-13 20:11:22, two days before the first signature, with the older
  32-byte (42-char) token format — seed/test data from before issuance was
  recorded.
- **Panel**: 28 panelists vs 16 enrollments — consistent with
  `scripts/e2e-poll-test.ts`, which registers panelists by script.
- Ballots can also legitimately exceed signatures when a user account is
  deleted: `blind_sig_issuance.user_id` is `ON DELETE CASCADE`, the anonymous
  ballot is not.

## Fix

- `shared/blind-sig.ts`: `verify` refuses a prepared message that is not
  exactly `32 bytes ‖ token`. Already-issued ballots keep working.
- `migrations/0071_restore_vote_token_unique.sql`: restores the unique index,
  excluding the 8 ids above so it can be built without touching the chain.
- `shared/schema.ts`: declares the same index so a push can't drop it again.
- `server/utils/vote-chain.ts`: checks for an already-used token under the
  proposal row lock before inserting, independent of the index.

## Re-check queries

```sql
-- Repeated tokens (should list only the 5 proposals above)
SELECT proposal_id, count(*), count(DISTINCT vote_token)
FROM proposal_votes WHERE vote_token IS NOT NULL
GROUP BY 1 HAVING count(*) <> count(DISTINCT vote_token);

-- Ballots vs signatures
SELECT p.id,
  (SELECT count(*) FROM proposal_votes v WHERE v.proposal_id = p.id AND v.vote_token IS NOT NULL) ballots,
  (SELECT count(*) FROM blind_sig_issuance i WHERE i.proposal_id = p.id) signatures
FROM proposals p WHERE p.voting_mode = 'anonymous' ORDER BY p.id;
```

## Follow-up: all missing indexes (same day)

A full comparison of every index the migrations create against prod found 28
missing, not just those on `proposal_votes`. Cause confirmed: `drizzle-kit
push` (documented in README/CONTRIBUTING as the setup step) drops every index
not declared in `shared/schema.ts`.

- `migrations/0072_restore_missing_indexes.sql` restored 26 with
  `CREATE INDEX CONCURRENTLY` (no write lock; 2.5 s; all valid). Four are
  unique guards: one General community, one pending join request per user
  and community, one featured media item per proposal and kind, one
  attendance row per sortition member. Prod data was checked first: no
  duplicates. The two `jobs` indexes cover a 300k-row table the job worker
  polls.
- Skipped: `group_member_unique` (table no longer exists) and
  `community_setting_votes_unique` (present under another name).
- `drizzle.config.ts` + `scripts/db-push-guard.mjs` now refuse `push` when the
  database has users (override `ALLOW_DB_PUSH=1`). A push against prod would
  also have offered to drop 11 tables that are not in `shared/schema.ts`,
  among them `user_sessions`, `user_events` and `notification_preferences`.

Still open: `shared/schema.ts` does not declare those 11 tables or most of
these indexes, so a fresh database built with `db:push` (dev, CI) lacks them.
