import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { UnrecoverableError, WaitingError, type JobsOptions } from 'bullmq';
import * as db from '@/lib/db';
import type { Dispatch, Run } from '@/lib/db';
import { createLectureWorker, type WorkerRuntime, type WorkerRun, type WorkerJob, type WorkerHandle, type WorkerDependencies } from '@/lib/queue/worker';
import { InputError, ConfigurationError, OperationTimeoutError, ShutdownError } from '@/lib/processing/errors';
import { createOperationContext, runOperation } from '@/lib/processing/operation';
import { publishArtifact } from '@/lib/processing/artifact-store';
import { reconcileOnce } from '@/lib/queue/reconcile';
import { queueJobId } from '@/lib/queue/dispatch';
import type { DispatchQueue, QueueRecord } from '@/lib/queue/queue';

class MemoryQueue implements DispatchQueue {
  records = new Map<string, QueueRecord>();
  globalConcurrency = 0;
  async setGlobalConcurrency(value: number) { this.globalConcurrency = value; }
  async getJob(id: string) { return this.records.get(id); }
  async add(_name: string, data: Dispatch, opts: JobsOptions) {
    this.records.set(opts.jobId!, { data, getState: async () => 'waiting', remove: async () => {} });
  }
  async getFailed() { return []; }
}
let queue: MemoryQueue;
let runtime: WorkerRuntime | undefined;
let dir: string;
let oldPath: string | undefined;
let execute: (job: WorkerJob, lockToken?: string) => Promise<void>;
let failure: (job: WorkerJob | undefined, error: Error) => void;
let workerClosed: boolean;
let allowClose: () => Promise<void>;
const now = 1_800_000_000_000;
function queued(): Dispatch {
  return db.markInputsReady(db.createJob('slides.pdf').id, { slidesPath: '/input/slides.pdf' });
}
function job(data: Dispatch, attemptsMade = 0): WorkerJob {
  return { data, attemptsMade, opts: { attempts: 3 }, getState: async () => 'failed', moveToWait: vi.fn(async () => 0) };
}
function complete(run: Run) {
  expect(db.completeRun(run, { duration: 10, artifacts: ['final_video', 'scenes_manifest'].map(logicalKey => ({
    jobId: run.jobId, logicalKey, outcome: 'available' as const, filePath: '/output/' + logicalKey,
    sha256: 'fixture', size: 10, fingerprint: 'fixture', producerToken: run.token, generation: run.generation,
  })) })).toBe(true);
}
const runs = vi.fn(async () => {});
const pauses = vi.fn<(local: boolean) => Promise<void>>(async () => {});
let autorun: boolean | undefined;
let connectionReady: () => Promise<void>;
async function start(processor: (run: WorkerRun) => Promise<void>, extra: Partial<WorkerDependencies> = {}) {
  runtime = await createLectureWorker({ queue, processor, clock: Date.now, ...extra, workerFactory: (_name, process, options) => {
    autorun = options.autorun;
    expect(options).toMatchObject({ concurrency: 1, maxStalledCount: 2, connection: { maxRetriesPerRequest: null } });
    execute = process;
    const handle: WorkerHandle = {
      waitUntilReady: connectionReady, run: runs, pause: pauses,
      on(event, listener) { if (event === 'failed') failure = listener as typeof failure; return handle; },
      async close() { await allowClose(); workerClosed = true; },
    };
    return handle;
  } });
  await runtime.ready;
  return runtime;
}
beforeEach(() => {
  db.closeDatabase(); oldPath = process.env.DB_PATH;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-worker-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  vi.useFakeTimers(); vi.setSystemTime(now);
  runs.mockClear(); pauses.mockReset(); connectionReady = async () => {};
  queue = new MemoryQueue(); workerClosed = false; allowClose = async () => {};
});
afterEach(async () => {
  await runtime?.close(); runtime = undefined;
  db.closeDatabase();
  if (oldPath === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = oldPath;
  vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true });
});

describe('worker runtime', () => {
  it('arms bounded local shutdown even if a fatal notification throws', async () => {
    const observed = vi.fn();
    const onFatal = vi.fn(() => { throw new Error('private-owner-error'); });
    const handle = await start(async () => {}, {autoStart:false, onError:observed, onFatal});
    runs.mockRejectedValueOnce(new Error('intake terminated'));
    handle.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFatal).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledOnce();
    expect(workerClosed).toBe(true);
  });
  it('keeps the runtime watchdog when its deadline observer fails', async () => {
    const onStopDeadline = vi.fn(() => { throw new Error('private-owner-error'); });
    const handle = await start(async () => {}, { autoStart: false, onStopDeadline });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    allowClose = () => gate;
    const deadline = performance.now() + 1000;
    const stopping = handle.stop(undefined, 1000);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(handle.stop()).toBe(stopping);
      expect(onStopDeadline).toHaveBeenCalledExactlyOnceWith(deadline);
      expect(vi.getTimerCount()).toBe(1);
    } finally { release(); await stopping; }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('gates intake on readiness and an idempotent explicit start', async () => {
    let connected!: () => void;
    connectionReady = () => new Promise(resolve => { connected = resolve; });
    const starting = start(async () => {}, { autoStart: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(autorun).toBe(false);
    expect(runs).not.toHaveBeenCalled();
    connected(); const handle = await starting;
    expect(runs).not.toHaveBeenCalled();
    handle.start(); handle.start();
    expect(runs).toHaveBeenCalledTimes(1);
  });
  it('closes a partially ready worker when startup is interrupted', async () => {
    connectionReady = () => new Promise(() => {});
    const controller = new AbortController();
    const context = createOperationContext({ signal: controller.signal });
    const starting = start(async () => {}, { startupContext: context });
    const failed = starting.then(() => 'resolved', error => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new ShutdownError());
    expect(await failed).toBeInstanceOf(ShutdownError);
    expect(workerClosed).toBe(true);
    expect(runs).not.toHaveBeenCalled();
  });
  it('joins partially constructed local resources in the supplied startup scope', async () => {
    connectionReady = () => new Promise(() => {});
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    allowClose = () => hold;
    const root = createOperationContext({limits:{startup:25}});
    let ended = false;
    const pending = runOperation(root, 'startup', ctx => start(async () => {}, {startupContext:ctx}))
      .catch(error => error).finally(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(30);
    const earlyEnd = ended;
    release();
    expect(await pending).toBeInstanceOf(OperationTimeoutError);
    expect(earlyEnd).toBe(false);
    expect(workerClosed).toBe(true);
    await root.scope.close();
  });
  it('removes the queue initialization timer when broker readiness never resolves', async () => {
    Object.assign(queue, {waitUntilReady: () => new Promise(() => {})});
    const controller = new AbortController();
    const context = createOperationContext({signal:controller.signal});
    const pending = start(async () => {}, {startupContext:context}).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new ShutdownError());
    expect(await pending).toBeInstanceOf(ShutdownError);
    expect(vi.getTimerCount()).toBe(0);
    expect(workerClosed).toBe(true);
  });
  it('stops before claim contention ends without changing the foreign owner', async () => {
    const dispatch = queued(); db.claimRun(dispatch.jobId, 1, 'foreign', now);
    const processor = vi.fn(async () => {});
    const handle = await start(processor);
    const record = job(dispatch);
    const result = execute(record, 'broker-lock').catch(error => error);
    const stopping = handle.stop();
    expect(handle.stop()).toBe(stopping);
    await stopping; expect(await result).toBeInstanceOf(WaitingError);
    expect(pauses).toHaveBeenCalledWith(true);
    expect(processor).not.toHaveBeenCalled();
    expect(record.moveToWait).toHaveBeenCalledWith('broker-lock');
    expect(db.getJob(dispatch.jobId)?.runToken).toBe('foreign');
  });
  it('pauses broker intake before interrupting an admitted run', async () => {
    const dispatch = queued();
    let signal!: AbortSignal, releasePause!: () => void;
    pauses.mockImplementationOnce(() => new Promise(resolve => { releasePause = resolve; }));
    const handle = await start(async run => {
      signal = run.signal;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const result = execute(job(dispatch), 'broker-lock').catch(error => error);
    const stopping = handle.stop();
    const interruptedBeforePause = signal.aborted;
    releasePause();
    await stopping;
    expect(await result).toBeInstanceOf(WaitingError);
    expect(interruptedBeforePause).toBe(false);
  });
  it('keeps the owner and broker lock until the worker host has drained', async () => {
    const dispatch = queued(); let verify!: () => void;
    const barrier = new Promise<void>(resolve => { verify = resolve; });
    const commandHost = {run: vi.fn(), drain: () => barrier, forceStop: () => barrier};
    const handle = await start(async run => {
      await new Promise<void>(resolve => run.signal.addEventListener('abort', () => resolve(), {once: true}));
      run.signal.throwIfAborted();
    }, { commandHost });
    const record = job(dispatch);
    const result = execute(record, 'broker-lock').catch(error => error);
    const owner = db.getJob(dispatch.jobId)?.runToken;
    const stopping = handle.stop();
    await vi.advanceTimersByTimeAsync(0);
    const held = db.getJob(dispatch.jobId)?.runToken;
    const earlyMoves = vi.mocked(record.moveToWait).mock.calls.length;
    verify(); await stopping;
    expect(await result).toBeInstanceOf(WaitingError);
    expect(held).toBe(owner);
    expect(earlyMoves).toBe(0);
  });
  it.each(['commit','timeout'] as const)('preserves a prior %s when shutdown reaches the unwinding processor', async mode => {
    const dispatch = queued(); let finish!: () => void;
    const handle = await start(async run => {
      expect(run.attempt).toBe(2);
      if (mode === 'commit') complete(run);
      await new Promise<void>(resolve => { finish = resolve; });
      if (mode === 'timeout') throw new OperationTimeoutError('model');
      run.signal.throwIfAborted();
    });
    const record = job(dispatch, 1);
    const result = execute(record, 'broker-lock');
    const outcome = result.catch(error => error);
    const stop = handle.stop(); await vi.advanceTimersByTimeAsync(0);
    finish();
    if (mode === 'commit') expect(await outcome).toBeUndefined();
    else expect(await outcome).toBeInstanceOf(OperationTimeoutError);
    await stop;
    expect(record.moveToWait).not.toHaveBeenCalled();
    expect(db.getJob(dispatch.jobId)?.status).toBe(mode === 'commit' ? 'COMPLETED' : 'QUEUED');
  });
  it('prepares global/local concurrency before construction and awaits startup reconciliation', async () => {
    const dispatch = queued();
    await start(async () => {});
    expect(queue.records.has(queueJobId(dispatch))).toBe(true);
    expect(queue.globalConcurrency).toBe(1);
  });
  it('acknowledges durable completion and makes redelivery a no-op', async () => {
    const dispatch = queued(); let calls = 0;
    await start(async run => { calls++; complete(run); });
    await execute(job(dispatch)); await execute(job(dispatch));
    expect(calls).toBe(1);
    expect(db.getJob(dispatch.jobId)?.status).toBe('COMPLETED');
  });
  it('renews ownership every 15 seconds through a long processor call', async () => {
    const dispatch = queued(); let finish!: () => void;
    await start(async run => {
      await new Promise<void>(resolve => { finish = resolve; });
      expect(db.updateRunProgress(run, 'VIDEO_RENDER', 95, 'Finishing')).toBe(true);
      complete(run);
    });
    const result = execute(job(dispatch));
    await vi.advanceTimersByTimeAsync(105_000);
    expect(db.getJob(dispatch.jobId)?.leaseUntilMs).toBe(now + 105_000 + 90_000);
    finish(); await result;
    expect(vi.getTimerCount()).toBe(1); // Reconciliation only.
  });
  it('waits on a live foreign claim without acknowledging or starting another processor', async () => {
    const dispatch = queued(); const foreign = { ...dispatch, token: 'foreign' };
    db.claimRun(dispatch.jobId, 1, foreign.token, Date.now());
    let calls = 0; let acknowledged = false;
    await start(async run => { calls++; complete(run); });
    const result = execute(job(dispatch)).then(() => { acknowledged = true; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(0); expect(acknowledged).toBe(false);
    complete(foreign);
    await vi.advanceTimersByTimeAsync(1_000); await result;
    expect(calls).toBe(0); expect(acknowledged).toBe(true);
  });
  it('takes over only after a foreign lease expires', async () => {
    const dispatch = queued(); db.claimRun(dispatch.jobId, 1, 'foreign', Date.now());
    let calls = 0;
    await start(async run => { calls++; expect(run.token).not.toBe('foreign'); complete(run); });
    const result = execute(job(dispatch));
    await vi.advanceTimersByTimeAsync(89_000); expect(calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000); await result; expect(calls).toBe(1);
  });
  it('aborts on ownership loss and rejects stale progress and publication without affecting the new owner', async () => {
    const dispatch = queued(); let oldRun!: WorkerRun; let finish!: () => void;
    await start(async run => { oldRun = run; await new Promise<void>(resolve => { finish = resolve; }); });
    const result = execute(job(dispatch), 'broker-lock');
    const rejected = expect(result).rejects.toBeInstanceOf(WaitingError);
    db.safeRun('UPDATE jobs SET lease_until_ms=@now WHERE id=@id', { now: Date.now(), id: dispatch.jobId });
    expect(db.claimRun(dispatch.jobId, 1, 'replacement', Date.now()).status).toBe('claimed');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(oldRun.signal.aborted).toBe(true);
    expect(db.updateRunProgress(oldRun, 'VIDEO_RENDER', 99, 'stale')).toBe(false);
    const temp = path.join(dir, 'stale.json'); fs.writeFileSync(temp, '{}');
    expect(await publishArtifact(oldRun, 'script', temp, 'stale', async () => {})).toBe('lost-ownership');
    finish(); await rejected;
    expect(db.getJob(dispatch.jobId)).toMatchObject({ status: 'QUEUED', runToken: 'replacement' });
  });
  it.each([
    { error: new InputError('stale invalid input'), attemptsMade: 0 },
    { error: new Error('stale exhausted attempt'), attemptsMade: 2 },
    { error: new Error('stale retry attempt'), attemptsMade: 0 },
  ])('does not sync $error.message after a replacement owner releases its claim', async ({ error, attemptsMade }) => {
    const dispatch = queued(); let reject!: (error: Error) => void;
    await start(async () => { await new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise; }); });
    const result = execute(job(dispatch, attemptsMade), 'broker-lock');
    const rejected = expect(result).rejects.toBeInstanceOf(WaitingError);
    db.safeRun('UPDATE jobs SET lease_until_ms=@now WHERE id=@id', { now: Date.now(), id: dispatch.jobId });
    const replacement = { ...dispatch, token: 'replacement' };
    expect(db.claimRun(dispatch.jobId, 1, replacement.token, Date.now()).status).toBe('claimed');
    expect(db.updateRunProgress(replacement, 'VIDEO_RENDER', 80, 'Replacement rendering')).toBe(true);
    expect(db.releaseRun(replacement)).toBe(true);
    expect(db.markQueueRetry(dispatch.jobId, 1, 'Replacement queued a retry')).toBe(true);
    const before = db.getJob(dispatch.jobId);
    reject(error); await rejected;
    expect(db.getJob(dispatch.jobId)).toEqual(before);
  });
  it('releases the claim and keeps retry attempts nonterminal, failing only the third attempt', async () => {
    const dispatch = queued(); let calls = 0;
    await start(async run => { calls++; db.updateRunProgress(run, 'AUDIO_SYNTHESIS', 50, 'Narrating'); throw new Error('temporary'); });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(execute(job(dispatch, attempt))).rejects.toThrow('temporary');
      expect(db.getJob(dispatch.jobId)?.runToken).toBeUndefined();
      expect(db.getJob(dispatch.jobId)?.status).toBe(attempt < 2 ? 'QUEUED' : 'FAILED');
      if (attempt < 2) expect(db.getJob(dispatch.jobId)?.currentStep).toMatch(/retry/i);
    }
    expect(calls).toBe(3);
    expect(db.getJob(dispatch.jobId)?.errorStage).toBe('AUDIO_SYNTHESIS');
  });
  it.each([InputError, ConfigurationError])('does not retry typed deterministic %s errors', async ErrorType => {
    const dispatch = queued(); await start(async () => { throw new ErrorType('fix input/config'); });
    await expect(execute(job(dispatch))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(db.getJob(dispatch.jobId)?.status).toBe('FAILED');
  });
  it('rejects a processor return without durable completion instead of acknowledging success', async () => {
    const dispatch = queued(); await start(async () => {});
    await expect(execute(job(dispatch))).rejects.toThrow(/complet/i);
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
  });
  it('synchronizes broker terminal failures but fences late failure events after retry or completion', async () => {
    const dispatch = queued(); await start(async run => complete(run));
    failure(job(dispatch, 3), new Error('stalled too often'));
    await Promise.resolve(); await Promise.resolve();
    expect(db.getJob(dispatch.jobId)?.status).toBe('FAILED');
    const retry = db.beginManualRetry(dispatch.jobId) as Dispatch;
    failure(job(dispatch, 3), new Error('late old failure'));
    await Promise.resolve(); await Promise.resolve();
    expect(db.getJob(dispatch.jobId)).toMatchObject({ status: 'QUEUED', queueGeneration: 2 });
    await execute(job(retry)); failure(job(retry, 3), new Error('late failure'));
    await Promise.resolve(); await Promise.resolve();
    expect(db.getJob(dispatch.jobId)?.status).toBe('COMPLETED');
  });
  it('repairs a lost terminal event only after any live claim expires', async () => {
    const dispatch = queued(); await start(async () => {});
    db.claimRun(dispatch.jobId, 1, 'foreign', now);
    queue.records.set(queueJobId(dispatch), { data: dispatch, failedReason: 'stalled too often', getState: async () => 'failed', remove: async () => {} });
    await reconcileOnce(queue); expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
    vi.setSystemTime(now + 90_000);
    await reconcileOnce(queue); expect(db.getJob(dispatch.jobId)?.status).toBe('FAILED');
  });
  it('waits for active work on close and stops the reconciliation timer', async () => {
    const dispatch = queued(); let finish!: () => void;
    await start(async run => { await new Promise<void>(resolve => { finish = resolve; }); complete(run); });
    const active = execute(job(dispatch)); allowClose = () => active;
    const closing = runtime!.close(); await Promise.resolve(); expect(workerClosed).toBe(false);
    finish(); await closing;
    expect(workerClosed).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
});
