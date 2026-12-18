import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as db from '@/lib/db';
import type { Dispatch } from '@/lib/db';
import { enqueueDispatch, queueJobId } from '@/lib/queue/dispatch';
import { reconcileOnce, startReconciliation } from '@/lib/queue/reconcile';
import { createLectureQueue, createRecoverableQueue, prepareQueueForWorkers, workerConnectionOptions, LECTURE_WORKER_OPTIONS, type DispatchQueue, type QueueRecord } from '@/lib/queue/queue';

const now = 1_800_000_000_000;
const day = 86_400_000;
let dir: string;
let oldPath: string | undefined;
let queue: MemoryQueue;
// Only the external broker is replaced; status/leases and reconciliation use real SQLite.
class MemoryQueue implements DispatchQueue {
  records = new Map<string, QueueRecord>();
  offline = false;
  globalConcurrency = 0;
  adds: { name: string; data: Dispatch; opts: { jobId?: string } }[] = [];
  removed: { id: string; status: string | undefined }[] = [];
  check() { if (this.offline) throw new Error('Redis unavailable'); }
  async setGlobalConcurrency(value: number) { this.check(); this.globalConcurrency = value; }
  async getJob(id: string) { this.check(); return this.records.get(id); }
  async add(name: string, data: Dispatch, opts: { jobId?: string }) {
    this.check();
    this.adds.push({ name, data, opts });
    return this.records.get(opts.jobId!) ?? this.record(data, 'waiting');
  }
  async getFailed(start = 0, end = -1) {
    this.check();
    const failed = [];
    for (const record of this.records.values()) if (await record.getState() === 'failed') failed.push(record);
    failed.sort((a, b) => (b.finishedOn ?? 0) - (a.finishedOn ?? 0));
    return failed.slice(start, end < 0 ? undefined : end + 1);
  }
  record(data: Dispatch, state: string, finishedOn = now, reason = 'exhausted attempts') {
    const id = `lecture-${data.jobId}-g${data.generation}`;
    const record: QueueRecord = { id, data, finishedOn, failedReason: reason,
      getState: async () => { this.check(); return state; },
      remove: async () => {
        this.check();
        this.removed.push({ id, status: db.getJob(data.jobId)?.status });
        this.records.delete(id);
      },
    };
    this.records.set(id, record);
    return record;
  }
}
function queued() {
  const job = db.createJob('lecture.vtt');
  return db.markInputsReady(job.id, { transcriptPath: '/private/input/lecture.vtt' });
}
beforeEach(() => {
  db.closeDatabase(); oldPath = process.env.DB_PATH;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-reconcile-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  vi.useFakeTimers(); vi.setSystemTime(now); queue = new MemoryQueue();
});
afterEach(() => {
  db.closeDatabase();
  if (oldPath === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = oldPath;
  vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true });
});

describe('durable queue dispatch', () => {
  it('uses deterministic IDs and sends only identity with bounded retries and retained failures', async () => {
    const dispatch = queued();
    expect(queueJobId(dispatch)).toBe(`lecture-${dispatch.jobId}-g1`);
    expect(await enqueueDispatch({ ...dispatch, secret: 'never serialize' } as Dispatch, queue)).toBe('added');
    expect(await enqueueDispatch(dispatch, queue)).toBe('present');
    expect(queue.adds).toEqual([{ name: 'lecture', data: dispatch, opts: {
      jobId: `lecture-${dispatch.jobId}-g1`, attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { age: 604800, count: 1000 }, removeOnFail: false,
    } }]);
  });
  it('defers promptly when the broker is still connecting without issuing a late add', async () => {
    const dispatch = queued();
    let ready!: () => void;
    const connecting = Object.assign(queue, { waitUntilReady: () => new Promise<void>(resolve => { ready = resolve; }) });
    const result = enqueueDispatch(dispatch, connecting);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe('deferred');
    ready();
    await Promise.resolve();
    expect(queue.adds).toHaveLength(0);
  });
  it('returns deferred on broker failure without failing the durable job', async () => {
    const dispatch = queued(); queue.offline = true;
    expect(await enqueueDispatch(dispatch, queue)).toBe('deferred');
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
  });
  it('sets queue-wide concurrency before worker startup and uses distinct connection policies', async () => {
    await prepareQueueForWorkers(queue);
    expect(queue.globalConcurrency).toBe(1);
    expect(LECTURE_WORKER_OPTIONS).toMatchObject({ concurrency: 1, maxStalledCount: 2 });
    expect(workerConnectionOptions('redis://127.0.0.1:6379/4')).toMatchObject({ maxRetriesPerRequest: null, db: 4 });
    const producer = createLectureQueue('redis://127.0.0.1:6379/4');
    expect(producer.opts.connection).toMatchObject({ options: { enableOfflineQueue: false, maxRetriesPerRequest: 1, db: 4 } });
    expect(producer.opts.skipWaitingForReady).not.toBe(true);
    await producer.close();
  });
});

describe('live reconciliation', () => {
  it('fences queue preparation after late broker readiness', async () => {
    let answer!: () => void;
    const gated = Object.assign(queue, { waitUntilReady: () => new Promise<void>(resolve => { answer = resolve; }) });
    const stop = new AbortController();
    const reason = new Error('stopping startup');
    const prep = prepareQueueForWorkers(gated, stop.signal).catch(error => error);
    stop.abort(reason); answer();
    expect(await prep).toBe(reason);
    expect(queue.globalConcurrency).toBe(0);
  });
  it('stops awaiting a dispatch lookup and fences late admission', async () => {
    const dispatch = queued();
    let answer!: (record: undefined) => void;
    queue.getJob = () => new Promise(resolve => { answer = resolve; });
    const stop = new AbortController();
    const reason = new Error('closing reconciliation');
    const added = enqueueDispatch(dispatch, queue, now, stop.signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort(reason);
    expect(await added).toBe(reason);
    answer(undefined); await vi.advanceTimersByTimeAsync(0);
    expect(queue.adds).toEqual([]);
  });
  it('rejects worker readiness on a deferred initial reconciliation', async () => {
    queue.offline = true;
    const loop = startReconciliation(queue, { requireInitialSuccess: true });
    try { await expect(loop.ready).rejects.toThrow(); }
    finally { await loop.stop(); }
  });
  it('interrupts a blocked initial reconciliation and fences its late failed result', async () => {
    const dispatch = queued();
    let finish!: (state: string) => void;
    const record = queue.record(dispatch, 'failed');
    record.getState = vi.fn(record.getState).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const loop = startReconciliation(queue, { requireInitialSuccess: true });
    const outcome = loop.ready.catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    const closed = loop.stop();
    finish('failed'); await closed; await outcome;
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
  });
  it('joins every retired producer and the active replacement for concurrent close callers', async () => {
    const releases: (() => void)[] = [];
    const closed: number[] = [];
    let instances = 0;
    const stable = createRecoverableQueue(() => {
      const index = instances++;
      return Object.assign(new MemoryQueue(), {
        async waitUntilReady() { if (index < 2) throw new Error('Initialization failed'); },
        async close() {
          if (index < 2) await new Promise<void>(resolve => { releases[index] = resolve; });
          closed.push(index);
        },
      });
    });
    for (let i = 0; i < 2; i++) await expect(prepareQueueForWorkers(stable)).rejects.toThrow();
    await prepareQueueForWorkers(stable);
    let acknowledgements = 0;
    const stops = [stable.close(), stable.close()].map(close => close.then(() => { acknowledgements++; }));
    await vi.advanceTimersByTimeAsync(0);
    releases[0](); await vi.advanceTimersByTimeAsync(0);
    const early = acknowledgements;
    releases[1](); await Promise.all(stops);
    expect(early).toBe(0);
    expect(acknowledgements).toBe(2);
    expect(closed.sort()).toEqual([0,1,2]);
  });
  it('reports an already rejected retired close after its replacement becomes ready', async () => {
    let instances = 0, rejected = false, replacementClosed = false;
    const stable = createRecoverableQueue(() => {
      const first = instances++ === 0;
      return Object.assign(new MemoryQueue(), {
        async waitUntilReady() { if (first) throw new Error('Initialization failed'); },
        async close() {
          if (first) { rejected = true; throw new Error('private close details'); }
          replacementClosed = true;
        },
      });
    });
    await expect(prepareQueueForWorkers(stable)).rejects.toThrow('Initialization failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toBe(true);
    await prepareQueueForWorkers(stable);
    await expect(stable.close()).rejects.toThrow('Producer connection close failed.');
    expect(replacementClosed).toBe(true);
    await expect(stable.close()).rejects.toThrow('Producer connection close failed.');
  });
  it('recovers from a rejected broker initialization using the queue retained by the timer', async () => {
    const dispatch = queued();
    let brokerRecovered = false;
    let closed = 0;
    const instances: MemoryQueue[] = [];
    const retained = createRecoverableQueue(() => {
      const failsInitialization = !brokerRecovered;
      const instance = Object.assign(new MemoryQueue(), {
        waitUntilReady: async () => { if (failsInitialization) throw new Error('INFO failed'); },
        close: async () => { closed++; },
      });
      instances.push(instance);
      return instance;
    });
    const loop = startReconciliation(retained);
    await loop.ready;
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
    brokerRecovered = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
    expect(await enqueueDispatch(dispatch, retained)).toBe('present');
    await prepareQueueForWorkers(retained);
    expect(instances[1].globalConcurrency).toBe(1);
    await loop.stop();
    await retained.close();
    expect(closed).toBe(2);
  });
  it('recovers a handoff gap on a later timer tick without restarting the running service', async () => {
    const loop = startReconciliation(queue);
    await loop.ready;
    const dispatch = queued(); queue.offline = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
    expect(queue.records.size).toBe(0);
    queue.offline = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(queue.records.has(`lecture-${dispatch.jobId}-g1`)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(queue.adds).toHaveLength(1);
    await loop.stop();
    const afterStop = queued();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(queue.records.has(queueJobId(afterStop))).toBe(false);
  });
  it('restores missing Redis records after expiry but never queues a live owner', async () => {
    const dispatch = queued(); db.claimRun(dispatch.jobId, 1, 'owner', now);
    db.updateRunProgress({ ...dispatch, token: 'owner' }, 'AUDIO_SYNTHESIS', 50, 'Narrating');
    await reconcileOnce(queue, now + 89_999);
    expect(queue.records.size).toBe(0);
    await reconcileOnce(queue, now + 90_000);
    expect(queue.records.has(queueJobId(dispatch))).toBe(true);
  });
  it('repairs a missed final-failure event only after a live owner expires', async () => {
    const dispatch = queued(); db.claimRun(dispatch.jobId, 1, 'owner', now);
    queue.record(dispatch, 'failed');
    await reconcileOnce(queue, now);
    expect(db.getJob(dispatch.jobId)?.status).toBe('QUEUED');
    vi.setSystemTime(now + 90_000);
    await reconcileOnce(queue, now + 90_000);
    expect(db.getJob(dispatch.jobId)).toMatchObject({ status: 'FAILED', errorMessage: 'exhausted attempts' });
    expect(queue.adds).toHaveLength(0);
  });
  it('leaves delayed retry and offline processing nonterminal', async () => {
    const delayed = queued(); queue.record(delayed, 'delayed');
    const processing = queued(); db.claimRun(processing.jobId, 1, 'old', now - 90_000);
    db.safeRun("UPDATE jobs SET status='VIDEO_RENDER' WHERE id=@id", { id: processing.jobId });
    await reconcileOnce(queue, now);
    expect(db.getJob(delayed.jobId)?.status).toBe('QUEUED');
    queue.records.delete(queueJobId(processing)); queue.offline = true;
    await reconcileOnce(queue, now);
    expect(db.getJob(processing.jobId)?.status).toBe('VIDEO_RENDER');
  });
  it('never resurrects terminal SQLite rows after Redis retention deletes their records', async () => {
    const done = queued(); const failed = queued();
    db.completeJob(done.jobId, '/output/video.mp4', null, 30);
    db.markTerminalFailure(failed.jobId, 1, 'terminal', 'QUEUED');
    await reconcileOnce(queue, now);
    expect(await enqueueDispatch(done, queue)).toBe('present');
    expect(await enqueueDispatch(failed, queue)).toBe('present');
    expect(queue.adds).toHaveLength(0);
  });
  it('fails only incomplete uploads strictly older than one hour even during a Redis outage', async () => {
    const old = db.createJob('interrupted.vtt'); const recent = db.createJob('uploading.vtt');
    db.safeRun('UPDATE jobs SET created_at=@at WHERE id=@id', { id: old.id, at: new Date(now - 3_600_001).toISOString() });
    db.safeRun('UPDATE jobs SET created_at=@at WHERE id=@id', { id: recent.id, at: new Date(now - 3_600_000).toISOString() });
    queue.offline = true;
    await reconcileOnce(queue, now);
    expect(db.getJob(old.id)).toMatchObject({ status: 'FAILED', errorStage: 'UPLOADED' });
    expect(db.getJob(old.id)?.errorMessage).toMatch(/upload.*interrupted/i);
    expect(db.getJob(recent.id)?.status).toBe('UPLOADED');
  });
  it('records terminal SQLite failure before pruning expired queue diagnostics', async () => {
    const expired = queued(); queue.record(expired, 'failed', now - 31 * day);
    const live = queued(); db.claimRun(live.jobId, 1, 'owner', now); queue.record(live, 'failed', now - 31 * day);
    const fresh = queued(); queue.record(fresh, 'failed', now - day);
    await reconcileOnce(queue, now);
    expect(queue.removed).toEqual([{ id: queueJobId(expired), status: 'FAILED' }]);
    expect(queue.records.has(queueJobId(live))).toBe(true);
    expect(queue.records.has(queueJobId(fresh))).toBe(true);
  });
  it('prunes expired failed records after their terminal job is deleted while protecting retries', async () => {
    const deleted = queued(); db.markTerminalFailure(deleted.jobId, 1, 'failed', 'QUEUED');
    queue.record(deleted, 'failed', now - 31 * day);
    expect(db.deleteJob(deleted.jobId)).toBe(true);
    const retry = queued(); db.markTerminalFailure(retry.jobId, 1, 'failed', 'QUEUED');
    queue.record(retry, 'failed', now - 31 * day); db.beginManualRetry(retry.jobId);
    const result = await reconcileOnce(queue, now);
    expect(result.pruned).toBe(1);
    expect(queue.records.has(queueJobId(deleted))).toBe(false);
    expect(queue.records.has(queueJobId(retry))).toBe(true);
  });
  it('retains the newest 1000 failures and does not prune a previous generation while its row is active', async () => {
    const retry = queued(); db.markTerminalFailure(retry.jobId, 1, 'failed', 'QUEUED');
    const retryRecord = queue.record(retry, 'failed', now - 31 * day); db.beginManualRetry(retry.jobId);
    for (let i = 0; i < 1001; i++) {
      const dispatch = queued(); db.markTerminalFailure(dispatch.jobId, 1, 'failed', 'QUEUED');
      queue.record(dispatch, 'failed', now - i);
    }
    await reconcileOnce(queue, now);
    expect(queue.removed).toHaveLength(1);
    expect(queue.records.has(retryRecord.id!)).toBe(true);
    expect(queue.removed[0].status).toBe('FAILED');
  });
});
