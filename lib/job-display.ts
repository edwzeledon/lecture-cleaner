import type { Job, JobActivity, JobStage } from '@/lib/types';

/**
 * Presentation helpers for job data. Pure and React-free so they stay unit-testable
 * and usable from both server and client components.
 */

/**
 * SQLite writes `DATETIME DEFAULT CURRENT_TIMESTAMP` as a UTC string with no `T`
 * and no `Z` ("2026-07-24 06:11:57"). `new Date()` parses that shape as *local*
 * time, so a naive parse is wrong by the host's UTC offset — which silently
 * breaks staleness and elapsed-time maths. Normalize to ISO-with-Z first.
 */
export function parseDbDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const iso = value.includes('T') ? value : value.replace(' ', 'T') + 'Z';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Elapsed milliseconds as "2m 29s", or "1h 4m" once past the hour. */
export function formatElapsed(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}m ${totalSeconds % 60}s`;
}

/**
 * Whole minutes since a DB timestamp. Future timestamps clamp to 0 rather than
 * reporting negative staleness (clock skew between the DB host and the browser
 * is normal and must never read as "updated -3 minutes ago").
 */
export function minutesSince(value: string | null | undefined, now: number): number | null {
  const d = parseDbDate(value);
  if (!d) return null;
  return Math.max(0, Math.floor((now - d.getTime()) / 60_000));
}

/**
 * Staleness for humans. A job stuck for three days must not read as
 * "4668 minutes" — roll up to the largest unit that still reads honestly.
 */
export function formatStaleness(minutes: number): string {
  if (minutes >= 1440) {
    const days = Math.floor(minutes / 1440);
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

// Status codes are word-bounded: an unbounded /529/ also matches "code 5290"
// and "scene 1429". `network` is deliberately absent — this is an LLM pipeline,
// where "neural network" is ordinary vocabulary in an otherwise unrelated error.
const BUSY = /overloaded|rate.?limit|too many requests|\b(?:429|529)\b/i;
const TIMEOUT = /timed?.?out|\betimedout\b/i;
const CONNECTION = /\beconnreset\b|\beconnrefused\b|socket hang up|fetch failed/i;

/**
 * Upstream failures name vendors, HTTP codes and retry counts — none of which
 * tell a student whether to retry now, retry later, or re-upload. Map the classes
 * we know to actionable copy; the raw string stays available behind a
 * `<details>` disclosure so it is never actually lost.
 */
export function humanizeError(message: string | null | undefined): string {
  const msg = message?.trim();
  if (msg) {
    if (BUSY.test(msg)) return 'The writing service was temporarily busy — retrying usually works.';
    if (TIMEOUT.test(msg)) return 'The job timed out waiting on an external service — retrying usually works.';
    if (CONNECTION.test(msg)) return 'The connection to an external service dropped — retrying usually works.';
  }
  return 'Something went wrong during processing.';
}

/** Queue backoff and lease recovery remain active until SQLite records a terminal result. */
export function isJobActive(status: JobStage | undefined): boolean {
  return status !== 'COMPLETED' && status !== 'FAILED';
}

export function getJobActivity(
  job: Pick<Job, 'status' | 'currentStep'> & Partial<Pick<Job, 'runToken' | 'leaseUntilMs'>>,
  nowMs: number = Date.now(),
): JobActivity {
  if (job.status === 'COMPLETED') return 'completed';
  if (job.status === 'FAILED') return 'failed';
  if (job.status === 'UPLOADED') return 'uploading';
  if (job.runToken && job.leaseUntilMs !== undefined && job.leaseUntilMs > nowMs) return 'processing';
  if (job.status === 'QUEUED') return job.currentStep === 'Queued for retry' ? 'retrying' : 'queued';
  return 'recovering';
}

export function jobActivityMessage(activity: JobActivity): string | null {
  switch (activity) {
    case 'uploading': return 'Saving inputs before this review can be queued.';
    case 'queued': return 'Queued — waiting for the worker. Processing starts when the worker and queue are available.';
    case 'retrying': return 'A processing attempt failed. Waiting to retry automatically.';
    case 'recovering': return 'Waiting for worker recovery. Processing resumes when the worker and queue are available.';
    default: return null;
  }
}

export function jobStatusLabel(job: { status: JobStage; activity: JobActivity; progress: number }): string {
  if (job.status === 'COMPLETED') return 'Done';
  if (job.status === 'FAILED') return 'Failed';
  if (job.activity === 'retrying') return 'Retrying automatically';
  if (job.activity === 'queued') return 'Queued';
  if (job.activity === 'recovering') return 'Waiting for recovery';
  if (job.activity === 'uploading') return 'Saving inputs';
  return `${job.progress}%`;
}
