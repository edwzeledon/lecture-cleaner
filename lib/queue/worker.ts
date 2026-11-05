import { randomUUID } from 'crypto';
import { Worker, UnrecoverableError, type JobsOptions, type WorkerOptions } from 'bullmq';
import { getJob } from '@/lib/db/jobs';
import { claimRun, renewRun, releaseRun, markQueueRetry, markTerminalFailure, type Dispatch, type Run } from '@/lib/db/job-runs';
import { InputError, ConfigurationError } from '@/lib/processing/errors';
import { startReconciliation } from './reconcile';
import { LECTURE_QUEUE_NAME, LECTURE_JOB_OPTIONS, LECTURE_WORKER_OPTIONS,
  prepareQueueForWorkers, workerConnectionOptions, type DispatchQueue } from './queue';

export interface WorkerRun extends Run { signal: AbortSignal }
export interface WorkerJob {
  data: Dispatch;
  attemptsMade: number;
  opts: JobsOptions;
  getState(): Promise<string>;
}
export interface WorkerHandle {
  on(event: 'failed', listener: (job: WorkerJob | undefined, error: Error) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  close(): Promise<void>;
}
export interface WorkerRuntime { worker: WorkerHandle; close(): Promise<void> }
export interface WorkerDependencies {
  queue: DispatchQueue;
  processor: (run: WorkerRun) => Promise<void>;
  clock?: () => number;
  redisUrl?: string;
  onError?: (error: unknown) => void;
  workerFactory?: (name: string, processor: (job: WorkerJob) => Promise<void>, options: WorkerOptions) => WorkerHandle;
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The caller owns the queue and SQLite connection and closes them after this runtime. */
export async function createLectureWorker({ queue, processor, clock = Date.now, redisUrl,
  onError = error => console.error('[worker]', error),
  workerFactory = (name, process, options) => new Worker<Dispatch>(name, process, options),
}: WorkerDependencies): Promise<WorkerRuntime> {
  // Setting this after constructing an autorunning Worker would leave a race.
  await prepareQueueForWorkers(queue);
  const reconciliation = startReconciliation(queue, { clock, onError });
  await reconciliation.ready;
  const pendingEvents = new Set<Promise<void>>();

  const process = async (job: WorkerJob): Promise<void> => {
    const { jobId, generation } = job.data;
    const token = randomUUID();
    let claim;
    for (;;) {
      claim = claimRun(jobId, generation, token, clock());
      if (claim.status === 'claimed') break;
      if (claim.status === 'busy') {
        // Keep the BullMQ lock/attempt active while a previous execution settles.
        await new Promise(resolve => setTimeout(resolve, 1_000));
        continue;
      }
      if (claim.status === 'stale' || claim.status === 'missing') return;
      if (claim.status === 'terminal' && getJob(jobId)?.status === 'COMPLETED') return;
      throw new UnrecoverableError(claim.status === 'terminal' ? 'Dispatch is already failed' : 'Dispatch inputs are not ready');
    }
    const controller = new AbortController();
    const run: WorkerRun = { ...claim.run, signal: controller.signal };
    const heartbeat = setInterval(() => {
      try {
        if (renewRun(jobId, generation, token, clock())) return;
        // Completion clears ownership intentionally; it is safe to acknowledge.
        const current = getJob(jobId);
        if (current?.queueGeneration === generation && current.status === 'COMPLETED') return;
        controller.abort(new Error('Run lost ownership'));
      } catch (error) {
        controller.abort(new Error('Run ownership renewal failed', { cause: error }));
        // If the failure was transient, fence any in-flight publication immediately.
        try { releaseRun(run); } catch (releaseError) { onError(releaseError); }
      }
      clearInterval(heartbeat);
    }, 15_000);
    heartbeat.unref();
    try {
      await processor(run);
      run.signal.throwIfAborted();
      const current = getJob(jobId);
      if (current?.queueGeneration !== generation || current.status !== 'COMPLETED') {
        throw new Error('Processor returned without durable completion');
      }
    } catch (error) {
      const failure = error instanceof InputError || error instanceof ConfigurationError
        ? new UnrecoverableError(message(error)) : error instanceof Error ? error : new Error(message(error));
      const stage = getJob(jobId)?.status ?? 'QUEUED';
      // Check this exact owner and clear its claim in the same status UPDATE.
      // A stale processor must leave synchronization to broker-verified events
      // or reconciliation, even if its replacement has already released.
      if (failure instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? LECTURE_JOB_OPTIONS.attempts!)) {
        markTerminalFailure(jobId, generation, failure.message, stage, token);
      } else {
        markQueueRetry(jobId, generation, failure.message, token);
      }
      throw failure;
    } finally {
      clearInterval(heartbeat);
      releaseRun(run);
    }
  };

  let worker: WorkerHandle;
  try {
    worker = workerFactory(LECTURE_QUEUE_NAME, process, {
      ...LECTURE_WORKER_OPTIONS, connection: workerConnectionOptions(redisUrl),
    });
    worker.on('error', onError);
    worker.on('failed', (job, error) => {
      if (!job) return;
      // Covers terminal stalls and errors outside our processor. Do not infer
      // finality from a failed event alone: BullMQ also emits it before retries.
      const pending = (async () => {
        if (await job.getState() !== 'failed') return;
        const { jobId, generation } = job.data;
        markTerminalFailure(jobId, generation, error.message, getJob(jobId)?.status ?? 'QUEUED');
      })().catch(onError).finally(() => { pendingEvents.delete(pending); });
      pendingEvents.add(pending);
    });
  } catch (error) {
    await reconciliation.stop();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    worker,
    close() {
      return closing ??= (async () => {
        // BullMQ close waits for the current processor and lock renewal to settle.
        try { await worker.close(); }
        finally { await reconciliation.stop(); }
        await Promise.all(pendingEvents);
      })();
    },
  };
}
