-- Restore indexes defined by earlier migrations that were missing from prod
-- on 2026-11-29. Cause: `drizzle-kit push` syncs the DB to shared/schema.ts
-- and drops every index not declared there (see drizzle.config.ts guard).
--
-- Skipped on purpose:
--   group_member_unique            — table group_members no longer exists
--   community_setting_votes_unique — present as community_setting_votes_unique_idx
--   proposal_votes_token_unique    — restored by 0071
--
-- CONCURRENTLY: builds without blocking writes. It cannot run inside a
-- transaction, so apply WITHOUT -1:  psql -v ON_ERROR_STOP=1 -f this_file
-- A failed concurrent build leaves an INVALID index: drop it and re-run.
-- Unique indexes below were checked against prod data first (no duplicates).

CREATE INDEX CONCURRENTLY IF NOT EXISTS "admin_audit_log_action_idx" ON "admin_audit_log" ("action", "created_at" DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "admin_audit_log_admin_idx" ON "admin_audit_log" ("admin_id", "created_at" DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "admin_audit_log_target_idx" ON "admin_audit_log" ("target_user_id", "created_at" DESC);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "communities_is_general_unique" ON "communities" ("is_general") WHERE "is_general" = true;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "community_join_requests_by_community" ON "community_join_requests" ("community_id", "status");
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "community_join_requests_one_pending" ON "community_join_requests" ("community_id", "user_id") WHERE "status" = 'pending';
CREATE INDEX CONCURRENTLY IF NOT EXISTS "community_setting_votes_lookup" ON "community_setting_votes" ("community_id", "setting_key");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "debate_threads_parent_id_idx" ON "debate_threads" ("parent_id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "debate_threads_proposal_id_idx" ON "debate_threads" ("proposal_id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "eg_ballots_current_idx" ON "eg_ballots" ("election_id", "user_id") WHERE "superseded_by_id" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "eg_ballots_erased_idx" ON "eg_ballots" ("user_id") WHERE "erased_at" IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "erasure_requests_pending_idx" ON "erasure_requests" ("requested_at") WHERE "processed_at" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_communities_merged_into ON communities(merged_into);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "jobs_status_completed_at_idx" ON "jobs" ("status", "completed_at");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "jobs_status_priority_created_at_idx" ON "jobs" ("status", "priority", "created_at");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "point_redemptions_erased_idx" ON "point_redemptions" ("user_id") WHERE "user_id" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "point_transactions_erased_idx" ON "point_transactions" ("user_id") WHERE "user_id" IS NULL;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "proposal_media_featured_unique" ON "proposal_media" ("proposal_id", "kind") WHERE "is_featured" = true;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "proposal_votes_current_idx" ON "proposal_votes" ("proposal_id", "user_id") WHERE "superseded_by_id" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "proposal_votes_erased_idx" ON "proposal_votes" ("user_id") WHERE "erased_at" IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "proposal_votes_proposal_idx" ON "proposal_votes" ("proposal_id");
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "sortition_attendance_member_unique" ON "sortition_attendance" ("body_id", "member_id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sortition_attendance_user_idx" ON "sortition_attendance" ("user_id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "user_consents_active_idx" ON "user_consents" ("user_id", "consent_version") WHERE "withdrawn_at" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "user_consents_user_idx" ON "user_consents" ("user_id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "validation_results_proposal_id_idx" ON "validation_results" ("proposal_id");
