-- Retry delay for the job queue: a failed job waits until run_after before
-- the worker picks it up again (exponential backoff in server/utils/job-queue.ts).
-- The partial index serves the worker's "next pending job" query.

BEGIN;

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS run_after timestamp;

COMMIT;

CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_pending_idx
  ON jobs (priority, created_at) WHERE status = 'pending';
