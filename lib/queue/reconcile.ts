import { getAllJobs, getJob } from '@/lib/db/jobs';
import { safeRun } from '@/lib/db/client';
import type { Dispatch } from '@/lib/db/job-runs';
import type { JobStage } from '@/lib/types';
import { ShutdownError } from '@/lib/processing/errors';
import { enqueueDispatch, isDispatchReady, queueJobId } from './dispatch';
import { awaitBroker, waitForBroker, type DispatchQueue, type QueueRecord } from './queue';

export interface ReconcileSummary {
  added: number;
  present: number;
  deferred: number;
  failed: number;
  uploadsFailed: number;
  pruned: number;
}
const active = "status IN ('QUEUED','PARSING_INPUTS','SCRIPT_GENERATION','AUDIO_SYNTHESIS','VIDEO_RENDER')";
const terminalOrAbsent = (status?: JobStage) => status === undefined || status === 'FAILED' || status === 'COMPLETED';

function failDispatch(dispatch: Dispatch, message: string, nowMs: number): boolean {
  // Use the supplied reconciliation clock and recheck generation/ownership in
  // the write itself, after the asynchronous queue lookup.
  return safeRun(`UPDATE jobs SET status='FAILED', error_message=@message,
    error_stage=status, current_step='Failed', retry_count=retry_count+1,
    run_token=NULL, lease_until_ms=NULL
    WHERE id=@jobId AND queue_generation=@generation AND ${active}
    AND (run_token IS NULL OR lease_until_ms<=@now)`, { ...dispatch, message, now: nowMs }).changes > 0;
}

function failInterruptedUploads(nowMs: number): number {
  let count = 0;
  for (const job of getAllJobs('UPLOADED')) {
    // SQLite CURRENT_TIMESTAMP is UTC but omits a timezone suffix.
    const created = Date.parse(job.createdAt.includes('T') ? job.createdAt : `${job.createdAt.replace(' ', 'T')}Z`);
    if (!(created < nowMs - 3_600_000)) continue;
    count += safeRun(`UPDATE jobs SET status='FAILED', error_stage='UPLOADED',
      error_message='Upload interrupted before inputs were ready', current_step='Failed',
      retry_count=retry_count+1, run_token=NULL, lease_until_ms=NULL
      WHERE id=@id AND status='UPLOADED' AND created_at=@created`, { id: job.id, created: job.createdAt }).changes;
  }
  return count;
}

async function pruneFailures(queue: DispatchQueue, nowMs: number, summary: ReconcileSummary, signal?: AbortSignal): Promise<void> {
  // Never queue.clean('failed'): it cannot check SQLite before deletion.
  const eligible: QueueRecord[] = [];
  for (const record of await awaitBroker(queue.getFailed(0, -1), signal)) {
    signal?.throwIfAborted();
    if (record.data && terminalOrAbsent(getJob(record.data.jobId)?.status)) eligible.push(record);
  }
  eligible.sort((a, b) => (b.finishedOn ?? Infinity) - (a.finishedOn ?? Infinity));
  for (const [index, record] of eligible.entries()) {
    if (index < 1_000 && !(record.finishedOn !== undefined && record.finishedOn < nowMs - 30 * 86_400_000)) continue;
    try {
      // A manual retry can change SQLite while Redis is being read.
      const state = await awaitBroker(record.getState(), signal);
      signal?.throwIfAborted();
      if (state !== 'failed' || !terminalOrAbsent(getJob(record.data.jobId)?.status)) continue;
      await awaitBroker(record.remove(), signal);
      summary.pruned++;
    } catch { signal?.throwIfAborted(); summary.deferred++; }
  }
}

export async function reconcileOnce(queue: DispatchQueue, nowMs = Date.now(), signal?: AbortSignal): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { added: 0, present: 0, deferred: 0, failed: 0, uploadsFailed: 0, pruned: 0 };
  signal?.throwIfAborted();
  summary.uploadsFailed = failInterruptedUploads(nowMs);
  try { queue = await waitForBroker(queue, signal); } catch { signal?.throwIfAborted(); summary.deferred++; return summary; }
  signal?.throwIfAborted();
  for (const job of getAllJobs()) {
    const dispatch = { jobId: job.id, generation: job.queueGeneration };
    if (!isDispatchReady(dispatch, nowMs)) continue;
    try {
      const record = await awaitBroker(queue.getJob(queueJobId(dispatch)), signal);
      signal?.throwIfAborted();
      if (!record) {
        summary[await enqueueDispatch(dispatch, queue, nowMs, signal)]++;
        continue;
      }
      const state = await awaitBroker(record.getState(), signal);
      signal?.throwIfAborted();
      if (state === 'failed') {
        if (failDispatch(dispatch, record.failedReason || 'Queue processing failed', nowMs)) summary.failed++;
      } else if (state === 'completed') {
        // A queue acknowledgement cannot stand in for the atomic SQLite package
        // completion. Surface the inconsistent result rather than invent success.
        if (failDispatch(dispatch, 'Queue completed without a durable output package', nowMs)) summary.failed++;
      } else {
        summary.present++;
      }
    } catch { signal?.throwIfAborted(); summary.deferred++; }
  }
  try { await pruneFailures(queue, nowMs, summary, signal); } catch { signal?.throwIfAborted(); summary.deferred++; }
  return summary;
}

/** Starts once at worker startup, then keeps repairing handoff gaps independently. */
export function startReconciliation(queue: DispatchQueue, options: {
  requireInitialSuccess?: boolean;
  clock?: () => number;
  onError?: (error: unknown) => void;
} = {}): { ready: Promise<void>; stop: () => Promise<void> } {
  const controller = new AbortController();
  let pending: Promise<void> | undefined;
  const tick = (initial = false): Promise<void> => {
    if (controller.signal.aborted) return Promise.resolve();
    if (pending) return pending;
    pending = reconcileOnce(queue, (options.clock ?? Date.now)(), controller.signal)
      .then(summary => {
        if (initial && options.requireInitialSuccess && summary.deferred) throw new Error('Initial queue reconciliation deferred.');
      })
      .catch(error => {
        if (initial && options.requireInitialSuccess) throw error;
        if (!controller.signal.aborted) options.onError?.(error);
      })
      .finally(() => { pending = undefined; });
    return pending;
  };
  const ready = tick(true);
  const timer = setInterval(() => { void tick(); }, 30_000);
  timer.unref();
  return {
    ready,
    async stop() {
      clearInterval(timer);
      controller.abort(new ShutdownError());
      await pending?.catch(() => {});
    },
  };
}
