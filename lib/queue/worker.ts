import { randomUUID } from 'node:crypto';
import { ErrorCode, Worker, UnrecoverableError, WaitingError, type JobsOptions, type WorkerOptions } from 'bullmq';
import { getJob } from '@/lib/db/jobs';
import { claimRun, renewRun, readDispatchStage, markRunStopped, markQueueRetry, markTerminalFailure, type Dispatch, type Run } from '@/lib/db/job-runs';
import { InputError, ConfigurationError, OperationTimeoutError, OwnershipLostError, ShutdownError } from '@/lib/processing/errors';
import { safeDiagnostic, writeDiagnostic } from '@/lib/processing/diagnostics';
import { abortableDelay, createOperationContext, runOperation, throwIfInterrupted, type OperationContext } from '@/lib/processing/operation';
import { withLocalWork } from '@/lib/processing/local-work';
import type { CommandHost } from '@/lib/processing/command-types';
import { startReconciliation } from './reconcile';
import { LECTURE_QUEUE_NAME, LECTURE_JOB_OPTIONS, LECTURE_WORKER_OPTIONS,
  awaitBroker, prepareQueueForWorkers, workerConnectionOptions, type DispatchQueue } from './queue';

export interface WorkerRun extends Run { signal: AbortSignal; attempt: number }
export interface WorkerJob {
  data: Dispatch;
  attemptsMade: number;
  opts: JobsOptions;
  getState(): Promise<string>;
  moveToWait(token?: string): Promise<number>;
}
export interface WorkerHandle {
  on(event: 'failed', listener: (job: WorkerJob | undefined, error: Error) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  waitUntilReady(): Promise<unknown>;
  run(): Promise<void>;
  pause(doNotWaitActive: true): Promise<void>;
  close(force?: boolean): Promise<void>;
}
export interface WorkerRuntime {
  worker: WorkerHandle;
  ready: Promise<void>;
  start(): void;
  stop(reason?: ShutdownError, budgetMs?: number): Promise<void>;
  close(): Promise<void>;
  forceClose(): Promise<void>;
}
export interface WorkerDependencies {
  queue: DispatchQueue;
  processor: (run: WorkerRun) => Promise<void>;
  commandHost?: CommandHost;
  autoStart?: boolean;
  startupContext?: OperationContext;
  clock?: () => number;
  redisUrl?: string;
  onError?: (error: unknown) => void;
  /** The intake loop itself terminated. Its service owner must also close the producer and DB. */
  onFatal?: () => void;
  /** Share the first stop deadline with the service owner in this process (performance.now clock). */
  onStopDeadline?: (deadlineMs: number) => void;
  workerFactory?: (name: string, processor: (job: WorkerJob, bullLockToken?: string) => Promise<void>, options: WorkerOptions) => WorkerHandle;
}
const abandoned = new Promise<never>(() => {});
const reportError = (error: unknown) => writeDiagnostic('worker', safeDiagnostic(error));

/** SQLite leases fence one job. Global concurrency serializes jobs sharing the Redis DB, prefix and queue.
 * Separate Redis configurations sharing a SQLite store are unsupported. The launcher lock fences duplicate launchers. */
export async function createLectureWorker({ queue, processor, commandHost, clock = Date.now, redisUrl,
  autoStart = true, startupContext, onFatal, onStopDeadline, onError = reportError,
  workerFactory = (name, process, options) => new Worker<Dispatch>(name, process, options),
}: WorkerDependencies): Promise<WorkerRuntime> {
  const lifetime = new AbortController();
  const startup = startupContext ?? createOperationContext();
  throwIfInterrupted(startup);
  const active = new Map<AbortController, Promise<void>>();
  const pendingEvents = new Set<Promise<void>>();
  let reconciliation: ReturnType<typeof startReconciliation> | undefined;
  let requested = autoStart, prepared = false, running = false, forced = false;
  let pausing: Promise<void> | undefined, closing: Promise<void> | undefined, forcing: Promise<void> | undefined;
  let localDrain: Promise<void> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function abandonDispatch(error: unknown): Promise<never> {
    void stop().catch(reportError);
    void forceClose().catch(reportError);
    void Promise.resolve().then(() => onError(error)).catch(reportError);
    return abandoned;
  }

  async function returnDispatch(job: WorkerJob, lockToken?: string): Promise<never> {
    if (forced) return abandoned;
    try {
      if (!lockToken) throw new Error('BullMQ lock token is missing.');
      await job.moveToWait(lockToken);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code !== ErrorCode.JobLockNotExist && code !== ErrorCode.JobLockMismatch &&
          code !== ErrorCode.JobNotInState && code !== ErrorCode.JobNotExist) {
        // Redis may have performed the move before losing the reply. Never move this dispatch to failed.
        return abandonDispatch(error);
      }
      // A different delivery owns the lock, or stalled recovery will reclaim the active job.
    }
    throw new WaitingError();
  }

  async function processJob(job: WorkerJob, controller: AbortController, lockToken?: string) {
    const { jobId, generation } = job.data;
    const token = randomUUID(), attempt = job.attemptsMade + 1;
    const ctx = createOperationContext({ signal: controller.signal });
    let owned: WorkerRun | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      let processingError: Error | undefined;
      try {
        if (pausing) { await pausing; throw new ShutdownError(); }
        for (;;) {
          throwIfInterrupted(ctx);
          const claim = claimRun(jobId, generation, token, clock());
          if (claim.status === 'claimed') { owned = { ...claim.run, signal: ctx.signal, attempt }; break; }
          if (claim.status === 'busy') { await abortableDelay(1000, ctx); continue; }
          if (claim.status === 'stale' || claim.status === 'missing') return;
          if (claim.status === 'terminal' && readDispatchStage(job.data) === 'COMPLETED') return;
          throw new UnrecoverableError(claim.status === 'terminal' ? 'Dispatch is already failed' : 'Dispatch inputs are not ready');
        }
        heartbeat = setInterval(() => {
          try {
            if (renewRun(jobId, generation, token, clock())) return;
            if (readDispatchStage(job.data) === 'COMPLETED') return;
          } catch (error) { onError(error); }
          controller.abort(new OwnershipLostError('Run lost ownership'));
          clearInterval(heartbeat);
        }, 15000);
        heartbeat.unref();
        await processor(owned); // The orchestrator joins its operation scope and every command barrier.
      } catch (error) {
        processingError = error instanceof Error ? error : new Error('Processing failed');
      }

      if (localDrain) await localDrain;
      if (forced) return abandoned;
      const cause = processingError instanceof OperationTimeoutError || processingError instanceof OwnershipLostError
        ? processingError : ctx.signal.aborted ? ctx.signal.reason : processingError;
      let stage;
      try {
        stage = readDispatchStage(job.data);
        if (stage === 'COMPLETED') return;
        if (owned && cause instanceof ShutdownError) markRunStopped(owned);
      } catch (error) {
        // Authority is indeterminate. Preserve the active delivery for stalled recovery.
        return abandonDispatch(error);
      }
      if (cause instanceof ShutdownError || cause instanceof OwnershipLostError) return returnDispatch(job, lockToken);
      if (!owned) throw cause;
      const failure = cause instanceof InputError || cause instanceof ConfigurationError
        ? new UnrecoverableError(cause.message) : cause instanceof Error ? cause : new Error('Processor returned without durable completion');
      const terminal = failure instanceof UnrecoverableError || attempt >= (job.opts.attempts ?? LECTURE_JOB_OPTIONS.attempts!);
      const updated = terminal
        ? markTerminalFailure(jobId, generation, failure.message, stage ?? 'QUEUED', token)
        : markQueueRetry(jobId, generation, failure.message, token);
      if (!updated) return returnDispatch(job, lockToken);
      throw failure;
    } finally {
      clearInterval(heartbeat);
      await ctx.scope.close();
    }
  }

  const worker = workerFactory(LECTURE_QUEUE_NAME, (job, lockToken) => {
    const controller = new AbortController();
    if (lifetime.signal.aborted) controller.abort(lifetime.signal.reason);
    const result = processJob(job, controller, lockToken).finally(() => active.delete(controller));
    active.set(controller, result);
    return result;
  }, { ...LECTURE_WORKER_OPTIONS, autorun: false, connection: workerConnectionOptions(redisUrl) });
  worker.on('error', onError);
  worker.on('failed', (job, error) => {
    if (!job || forced) return;
    const pending = (async () => {
      if (await job.getState() !== 'failed' || forced) return;
      const { jobId, generation } = job.data;
      markTerminalFailure(jobId, generation, error.message, getJob(jobId)?.status ?? 'QUEUED');
    })().catch(onError).finally(() => { pendingEvents.delete(pending); });
    pendingEvents.add(pending);
  });

  function start() {
    requested = true;
    if (!prepared || running || pausing || forced || lifetime.signal.aborted) return;
    running = true;
    void worker.run().catch(error => Promise.all([
      stop(), // Arm the watchdog before either notification can run.
      Promise.resolve().then(onFatal),
      Promise.resolve().then(() => onError(error)),
    ])).catch(reportError);
  }
  function forceClose(): Promise<void> {
    forced = true;
    lifetime.abort(new ShutdownError());
    for (const controller of active.keys()) controller.abort(lifetime.signal.reason);
    return forcing ??= Promise.all([worker.close(true), commandHost?.forceStop(), reconciliation?.stop()]).then(() => {});
  }
  function stop(reason = new ShutdownError(), budgetMs = startup.limits.shutdown): Promise<void> {
    if (closing) return closing;
    const remaining = Math.max(0, Math.min(budgetMs, startup.limits.shutdown));
    const deadline = performance.now() + remaining;
    watchdog = setTimeout(() => {
      void forceClose().catch(onError);
      process.exit(1);
    }, remaining);
    // The fallback remains armed regardless of whether the owner observes this handoff.
    void Promise.resolve().then(() => onStopDeadline?.(deadline)).catch(reportError);
    closing = (async () => {
      pausing = worker.pause(true);
      const reconciled = reconciliation?.stop();
      localDrain = pausing.then(async () => {
        lifetime.abort(reason);
        for (const controller of active.keys()) controller.abort(reason);
        await commandHost?.drain();
      });
      await localDrain;
      await Promise.all([Promise.allSettled(active.values()), reconciled]);
      if (forced) return abandoned;
      // Once processing started, join BullMQ's acknowledgement after the processor returns.
      await worker.close(!prepared);
      await Promise.all(pendingEvents);
      clearTimeout(watchdog);
    })();
    return closing;
  }
  const ready = runOperation(startup, 'startup', ctx => withLocalWork(ctx, async () => {
    const signal = AbortSignal.any([lifetime.signal, ctx.signal]);
    try {
      await prepareQueueForWorkers(queue, signal);
      signal.throwIfAborted();
      await awaitBroker(worker.waitUntilReady(), signal);
      signal.throwIfAborted();
      reconciliation = startReconciliation(queue, {clock, onError, requireInitialSuccess: true});
      await awaitBroker(reconciliation.ready, signal);
      signal.throwIfAborted();
    } catch (error) {
      // The parent startup scope must join the close of partially opened local connections.
      await stop();
      throw error;
    }
  })).then(() => {
    prepared = true;
    if (requested) start();
  }).catch(async error => {
    await stop();
    throw error;
  }).finally(() => { if (!startupContext) return startup.scope.close(); });
  const runtime = { worker, ready, start, stop, close: stop, forceClose };
  // Existing auto-start callers await a prepared worker. Gated callers can stop or force it during startup.
  if (autoStart) await ready;
  return runtime;
}
