import { getJob } from '@/lib/db/jobs';
import type { Dispatch } from '@/lib/db/job-runs';
import { getLectureQueue, LECTURE_JOB_OPTIONS, waitForBroker, type DispatchQueue } from './queue';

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
  dispatch: Dispatch, queue?: DispatchQueue, nowMs?: number,
): Promise<'present' | 'added' | 'deferred'> {
  const id = queueJobId(dispatch);
  if (!isDispatchReady(dispatch, nowMs ?? Date.now())) return 'present';
  try {
    const broker = await waitForBroker(queue ?? getLectureQueue());
    if (await broker.getJob(id)) return 'present';
    // Recheck after network I/O: a worker may have claimed/completed the row.
    if (!isDispatchReady(dispatch, nowMs ?? Date.now())) return 'present';
    await broker.add('lecture', { jobId: dispatch.jobId, generation: dispatch.generation }, {
      ...LECTURE_JOB_OPTIONS, jobId: id,
    });
    return 'added';
  } catch {
    // SQLite's ready transaction is the outbox. A later worker timer retries it.
    return 'deferred';
  }
}
