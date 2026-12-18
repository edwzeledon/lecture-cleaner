import { getJob } from '@/lib/db/jobs';
import type { Dispatch } from '@/lib/db/job-runs';
import { awaitBroker, getLectureQueue, LECTURE_JOB_OPTIONS, waitForBroker, type DispatchQueue } from './queue';

export function queueJobId(dispatch: Dispatch): string {
  if (!dispatch.jobId || dispatch.jobId.includes(':') || !Number.isSafeInteger(dispatch.generation) || dispatch.generation < 1) {
    throw new Error('Invalid queue dispatch identity');
  }
  return `lecture-${dispatch.jobId}-g${dispatch.generation}`;
}

export function isDispatchReady(dispatch: Dispatch, nowMs: number): boolean {
  const job = getJob(dispatch.jobId);
  return !!job && job.queueGeneration === dispatch.generation && dispatch.generation > 0
    && job.status !== 'UPLOADED' && job.status !== 'COMPLETED' && job.status !== 'FAILED'
    && (!job.runToken || (job.leaseUntilMs !== undefined && job.leaseUntilMs <= nowMs));
}

/** `present` also means SQLite already owns or finished this dispatch; no add is needed. */
export async function enqueueDispatch(
  dispatch: Dispatch, queue?: DispatchQueue, nowMs?: number, signal?: AbortSignal,
): Promise<'present' | 'added' | 'deferred'> {
  signal?.throwIfAborted();
  const id = queueJobId(dispatch);
  if (!isDispatchReady(dispatch, nowMs ?? Date.now())) return 'present';
  try {
    const broker = await waitForBroker(queue ?? getLectureQueue(), signal);
    signal?.throwIfAborted();
    const record = await awaitBroker(broker.getJob(id), signal);
    signal?.throwIfAborted();
    if (record) return 'present';
    // Recheck after network I/O: a worker may have claimed/completed the row.
    if (!isDispatchReady(dispatch, nowMs ?? Date.now())) return 'present';
    await awaitBroker(broker.add('lecture', { jobId: dispatch.jobId, generation: dispatch.generation }, {
      ...LECTURE_JOB_OPTIONS, jobId: id,
    }), signal);
    signal?.throwIfAborted();
    return 'added';
  } catch {
    signal?.throwIfAborted();
    // SQLite's ready transaction is the outbox. A later worker timer retries it.
    return 'deferred';
  }
}
