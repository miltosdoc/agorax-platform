/**
 * Job Queue for Async Tasks
 * 
 * Simple Postgres-based job queue for async tasks like:
 * - LLM proposal structuring
 * - Notification delivery
 * - Sortition body creation
 * - Democracy score recalculation
 * 
 * Design: Postgres-based (no Redis/BullMQ) to avoid premature complexity.
 * Jobs are stored in a jobs table and processed by a worker loop.
 * 
 * Job states: pending → processing → completed | failed
 * Failed jobs are retried with exponential backoff (30 s, 2 min, 8 min; max
 * 3 retries). Finished jobs are deleted after 7 days (failed: 30 days).
 */

import { db } from '../db';
import { sql } from 'drizzle-orm';

// ─── Types ──────────────────────────────────────────────────────────────────

export type JobType =
  | 'structure_proposal'    // LLM proposal structuring
  | 'send_notification'     // Notification delivery
  | 'create_sortition'      // Sortition body creation
  | 'recalculate_score'     // Democracy score recalculation
  | 'cleanup_expired'       // Cleanup expired sessions/votes
  | 'sortition_timeout'     // Sortition deadline sweep & completion
  | 'phase_auto_advance'    // Advance proposals past expired phase deadlines
  | 'conference_reminder'   // "Starts soon" fan-out for scheduled meetings
  | 'refresh_final_text'    // Live re-merge of the AI final text during deliberation
  | 'send_email'            // One optional notification email to one member
  | 'send_juror_email'      // "You were drawn by lot" — always sent, ignores preferences
  | 'chain_anchor'          // Publish vote-chain head hashes to the external anchor repo
  | 'removal_vote_sweep'    // Settle member-removal votes past their deadline
  | 'discord_closing_sweep'; // "Vote closes soon" posts to connected Discord channels

export interface JobPayload {
  type: JobType;
  data: Record<string, any>;
  priority?: 'low' | 'normal' | 'high';
  retryCount?: number;
  maxRetries?: number;
}

export interface Job {
  id: string;
  type: JobType;
  payload: JobPayload;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
  retryCount: number;
  maxRetries: number;
}

// ─── Job Queue ──────────────────────────────────────────────────────────────

/**
 * Enqueue a job for async processing.
 * 
 * @param payload - Job payload with type and data
 * @returns Job ID for tracking
 */
export async function enqueueJob(payload: JobPayload): Promise<string> {
  const jobId = generateJobId();
  const priority = payload.priority || 'normal';
  const maxRetries = payload.maxRetries || 3;
  
  await db.execute(sql`
    INSERT INTO jobs (id, type, payload, status, priority, retry_count, max_retries, created_at)
    VALUES (${jobId}, ${payload.type}, ${JSON.stringify(payload)}, 'pending', ${priority}, 0, ${maxRetries}, NOW())
  `);
  
  return jobId;
}

/** Map a raw `jobs` row (snake_case) to a Job. */
function rowToJob(r: any): Job {
  return {
    id: r.id,
    type: r.type,
    payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
    status: r.status,
    createdAt: r.created_at,
    startedAt: r.started_at ?? undefined,
    completedAt: r.completed_at ?? undefined,
    error: r.error ?? undefined,
    retryCount: Number(r.retry_count ?? 0),
    maxRetries: Number(r.max_retries ?? 3),
  };
}

/**
 * Claim the next pending job.
 *
 * Priority order (high > normal > low), then FIFO; a job waiting out a retry
 * delay (run_after in the future) is skipped. Selecting and marking happen
 * in ONE statement, so the row lock from SKIP LOCKED is held until the job
 * is marked 'processing' — two workers can never claim the same job. (The
 * old version selected and updated in separate autocommit statements, so
 * the lock was gone before the update.)
 */
export async function getNextJob(): Promise<Job | null> {
  const result = await db.execute(sql`
    UPDATE jobs SET status = 'processing', started_at = NOW()
    WHERE id = (
      SELECT id FROM jobs
      WHERE status = 'pending' AND (run_after IS NULL OR run_after <= NOW())
      ORDER BY
        CASE priority WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *
  `);
  if (result.rows.length === 0) return null;
  return rowToJob(result.rows[0]);
}

/**
 * Mark a job as completed.
 */
export async function completeJob(jobId: string, result?: any): Promise<void> {
  await db.execute(sql`
    UPDATE jobs SET status = 'completed', completed_at = NOW(), result = ${result ? JSON.stringify(result) : null} WHERE id = ${jobId}
  `);
}

/** Delay before retry n (1-based): 30 s, 2 min, 8 min, … capped at 1 hour. */
export function retryDelaySeconds(retryNumber: number): number {
  return Math.min(30 * 4 ** (retryNumber - 1), 3600);
}

/**
 * Mark a job as failed and schedule a retry with exponential backoff if
 * retries remain. (The old version read camelCase fields off a snake_case
 * row, so retryCount was undefined and every failure was final.)
 */
export async function failJob(jobId: string, error: string, retry: boolean = true): Promise<void> {
  const job = await getJob(jobId);
  if (!job) return;

  if (retry && job.retryCount < job.maxRetries) {
    const next = job.retryCount + 1;
    await db.execute(sql`
      UPDATE jobs
      SET status = 'pending', error = ${error}, retry_count = ${next}, started_at = NULL,
          run_after = NOW() + make_interval(secs => ${retryDelaySeconds(next)})
      WHERE id = ${jobId}
    `);
  } else {
    // Out of retries — permanently failed. completed_at is set so the
    // cleanup below can age it out.
    await db.execute(sql`
      UPDATE jobs SET status = 'failed', error = ${error}, completed_at = NOW() WHERE id = ${jobId}
    `);
  }
}

/**
 * Get a job by ID.
 */
export async function getJob(jobId: string): Promise<Job | null> {
  const result = await db.execute(sql`
    SELECT * FROM jobs WHERE id = ${jobId}
  `);
  return result.rows[0] ? rowToJob(result.rows[0]) : null;
}

/**
 * Get all pending jobs (for monitoring).
 */
export async function getPendingJobs(): Promise<Job[]> {
  const result = await db.execute(sql`
    SELECT * FROM jobs WHERE status = 'pending' ORDER BY created_at ASC
  `);
  return result.rows.map(rowToJob);
}

/**
 * Get all failed jobs (for monitoring/retry).
 */
export async function getFailedJobs(): Promise<Job[]> {
  const result = await db.execute(sql`
    SELECT * FROM jobs WHERE status = 'failed' ORDER BY created_at DESC
  `);
  return result.rows.map(rowToJob);
}

/**
 * Retry all failed jobs.
 */
export async function retryFailedJobs(): Promise<number> {
  const result = await db.execute(sql`
    UPDATE jobs SET status = 'pending', retry_count = 0, error = NULL, started_at = NULL,
                    completed_at = NULL, run_after = NULL
    WHERE status = 'failed'
    RETURNING id
  `);
  return result.rows.length;
}

/**
 * Delete finished jobs: completed ones after `completedDays`, failed ones
 * after `failedDays` (kept longer for debugging). Deletes in batches so a
 * large backlog never holds locks for long. Returns rows deleted.
 */
export async function cleanupOldJobs(completedDays: number = 7, failedDays: number = 30): Promise<number> {
  let total = 0;
  for (;;) {
    const result = await db.execute(sql`
      DELETE FROM jobs WHERE id IN (
        SELECT id FROM jobs
        WHERE (status = 'completed' AND completed_at < NOW() - make_interval(days => ${completedDays}))
           OR (status = 'failed'    AND COALESCE(completed_at, created_at) < NOW() - make_interval(days => ${failedDays}))
        LIMIT 5000
      )
      RETURNING id
    `);
    total += result.rows.length;
    if (result.rows.length < 5000) return total;
  }
}

/**
 * Put jobs stuck in 'processing' back in line. A job is left there when the
 * server restarts mid-job. The threshold is far above the slowest handler
 * (AI drafting has taken ~4 minutes), so a job still running is not touched.
 * Counts as a failed attempt, so a job that kills the process every time
 * still ends up 'failed'.
 */
export async function recoverStuckJobs(stuckMinutes: number = 30): Promise<number> {
  const result = await db.execute(sql`
    SELECT id FROM jobs
    WHERE status = 'processing' AND started_at < NOW() - make_interval(mins => ${stuckMinutes})
  `);
  for (const r of result.rows as any[]) {
    await failJob(r.id, `stuck in processing for over ${stuckMinutes} minutes (server restart?)`);
  }
  return result.rows.length;
}

// ─── Worker ─────────────────────────────────────────────────────────────────

/**
 * Job handler function signature.
 */
export type JobHandler = (payload: JobPayload) => Promise<any>;

/**
 * Register a job handler for a specific job type.
 */
const handlers: Map<JobType, JobHandler> = new Map();

export function registerHandler(type: JobType, handler: JobHandler): void {
  handlers.set(type, handler);
}

/**
 * Process the next pending job.
 * 
 * Returns true if a job was processed, false if no pending jobs.
 */
export async function processNextJob(): Promise<boolean> {
  const job = await getNextJob();
  if (!job) return false;
  
  try {
    const handler = handlers.get(job.type);
    if (!handler) {
      throw new Error(`No handler registered for job type: ${job.type}`);
    }
    
    await handler(job.payload);
    await completeJob(job.id);
    
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[job-queue] ${job.type} ${job.id} failed (attempt ${job.retryCount + 1}): ${message}`);
    await failJob(job.id, message);
    return true; // Still counts as processed (even though it failed)
  }
}

/** Most jobs one tick works through before yielding to the next tick. */
const MAX_JOBS_PER_TICK = 200;

/**
 * Start the job worker loop.
 *
 * Every `intervalMs` it works through pending jobs one after another until
 * the queue is empty (or MAX_JOBS_PER_TICK), instead of one job per tick —
 * the old one-per-5-s pace capped the queue at 12 jobs a minute, so a
 * notice to 200 members took ~17 minutes and held up everything behind it.
 * Jobs still run one at a time, and a tick never starts while the previous
 * one is busy. Once an hour it also recovers stuck jobs and deletes old
 * finished ones.
 * Returns a cleanup function to stop the worker.
 */
export function startWorker(intervalMs: number = 5000): () => void {
  let busy = false;
  let lastMaintenance = 0;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (Date.now() - lastMaintenance > 60 * 60_000) {
        lastMaintenance = Date.now();
        try {
          const recovered = await recoverStuckJobs();
          const deleted = await cleanupOldJobs();
          if (recovered || deleted) console.log(`[job-queue] maintenance: recovered ${recovered} stuck, deleted ${deleted} old jobs`);
        } catch (error) {
          console.error('[job-queue] maintenance failed:', error instanceof Error ? error.message : error);
        }
      }
      for (let i = 0; i < MAX_JOBS_PER_TICK; i++) {
        if (!(await processNextJob())) break;
      }
    } catch (error) {
      console.error('[job-queue] worker tick failed:', error instanceof Error ? error.message : error);
    } finally {
      busy = false;
    }
  };

  const interval = setInterval(tick, intervalMs);
  return () => clearInterval(interval);
}

/**
 * Generate a unique job ID.
 */
function generateJobId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ─── Convenience Functions ──────────────────────────────────────────────────

/**
 * Enqueue a proposal structuring job.
 */
export async function enqueueStructureProposal(
  proposalId: number,
  question: string,
  solution: string,
): Promise<string> {
  return enqueueJob({
    type: 'structure_proposal',
    data: { proposalId, question, solution },
    priority: 'normal',
  });
}

/**
 * Enqueue a notification job.
 */
export async function enqueueNotification(
  userId: number,
  type: string,
  message: string,
  data?: Record<string, any>,
): Promise<string> {
  return enqueueJob({
    type: 'send_notification',
    data: { userId, type, message, ...data },
    priority: 'low',
  });
}

/**
 * Enqueue a sortition creation job. The handler reads the jury's size, mode
 * and response time from the community's settings at draw time.
 */
export async function enqueueCreateSortition(
  communityId: number,
  proposalId?: number,
  purpose: string = 'text_synthesis',
): Promise<string> {
  return enqueueJob({
    type: 'create_sortition',
    data: { communityId, proposalId, purpose },
    priority: 'high',
  });
}

/**
 * Enqueue a democracy score recalculation job.
 */
export async function enqueueRecalculateScore(
  communityId: number,
): Promise<string> {
  return enqueueJob({
    type: 'recalculate_score',
    data: { communityId },
    priority: 'low',
  });
}

/**
 * Enqueue a sortition timeout sweep job.
 * Sweeps all active sortition bodies, checks deadlines, replaces
 * non-responders, and completes bodies that have timed out.
 */
export async function enqueueSortitionTimeout(): Promise<string> {
  return enqueueJob({
    type: 'sortition_timeout',
    data: {},
    priority: 'normal',
  });
}
