import { Queue, isNotConnectionError, type JobsOptions } from 'bullmq';
import Redis, { type RedisOptions } from 'ioredis';
import type { Dispatch } from '@/lib/db/job-runs';

export const LECTURE_QUEUE_NAME = 'lectures';
export const LECTURE_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 7 * 24 * 60 * 60, count: 1_000 },
  // Automatic removal could erase the only evidence of a missed failure event.
  removeOnFail: false,
};
export const LECTURE_WORKER_OPTIONS = { concurrency: 1, maxStalledCount: 2 } as const;

/** The small broker boundary also allows deterministic, offline recovery tests. */
export interface QueueRecord {
  id?: string;
  data: Dispatch;
  finishedOn?: number;
  failedReason?: string;
  getState(): Promise<string>;
  remove(): Promise<void>;
}
export interface DispatchQueue {
  waitUntilReady?(): Promise<unknown>;
  getJob(id: string): Promise<QueueRecord | undefined>;
  add(name: string, data: Dispatch, options: JobsOptions): Promise<unknown>;
  getFailed(start?: number, end?: number): Promise<QueueRecord[]>;
  setGlobalConcurrency(concurrency: number): Promise<unknown>;
}

function redisConnectionOptions(redisUrl: string): RedisOptions {
  const url = new URL(redisUrl);
  if (!['redis:', 'rediss:'].includes(url.protocol)) throw new Error('REDIS_URL must use redis:// or rediss://');
  const database = url.pathname.slice(1);
  if (database && !/^\d+$/.test(database)) throw new Error('REDIS_URL database must be a nonnegative integer');
  return {
    host: url.hostname.replace(/^\[(.*)\]$/, '$1'), port: Number(url.port || 6379), db: Number(database || 0),
    ...(url.username && { username: decodeURIComponent(url.username) }),
    ...(url.password && { password: decodeURIComponent(url.password) }),
    ...(url.protocol === 'rediss:' && { tls: {} }),
    connectTimeout: 5_000,
  };
}
export function producerConnectionOptions(redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'): RedisOptions {
  return { ...redisConnectionOptions(redisUrl), enableOfflineQueue: false, maxRetriesPerRequest: 1 };
}
export function workerConnectionOptions(redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'): RedisOptions {
  return { ...redisConnectionOptions(redisUrl), enableOfflineQueue: true, maxRetriesPerRequest: null };
}
type ClosableQueue = DispatchQueue & { close(): Promise<void> };
type QueueHolder = {
  current?: ClosableQueue;
  factory: () => ClosableQueue;
  pendingCloses: Set<Promise<void>>;
  closeFailed: boolean;
  closing?: Promise<void>;
};
const queueHolders = new WeakMap<DispatchQueue, QueueHolder>();

const firstClose = new WeakMap<ClosableQueue, () => Promise<void>>();

function retireQueue(holder: QueueHolder, queue: ClosableQueue) {
  const close = firstClose.get(queue) ?? queue.close.bind(queue);
  const pending = Promise.resolve().then(close)
    .catch(() => { holder.closeFailed = true; })
    .finally(() => { holder.pendingCloses.delete(pending); });
  holder.pendingCloses.add(pending);
}

/** Keep a stable handle while replacing a permanently rejected BullMQ initialization. */
export function createRecoverableQueue<T extends ClosableQueue>(factory: () => T): T {
  const first = factory();
  const holder: QueueHolder = { current: first, factory, pendingCloses: new Set(), closeFailed: false };
  queueHolders.set(first, holder);
  firstClose.set(first, first.close.bind(first));
  first.close = () => {
    if (!holder.closing) {
      if (holder.current) retireQueue(holder, holder.current);
      holder.current = undefined;
      holder.closing = Promise.all(holder.pendingCloses).then(() => {
        if (holder.closeFailed) throw new Error('Producer connection close failed.');
      });
    }
    return holder.closing;
  };
  return first;
}

export function createLectureQueue(redisUrl?: string): Queue<Dispatch> {
  return createRecoverableQueue(() => {
    const connection = new Redis({
      // Preserve the default supplied by the pinned BullMQ connection owner.
      retryStrategy: times => Math.max(Math.min(Math.exp(times), 20_000), 1_000),
      ...producerConnectionOptions(redisUrl),
    });
    const queue = new Queue<Dispatch>(LECTURE_QUEUE_NAME, {
      connection,
      defaultJobOptions: LECTURE_JOB_OPTIONS,
    });
    queue.on('error', () => {});
    let initialized = false, closing: Promise<void> | undefined;
    const initializing = queue.client.then(client => { initialized = true; return client; });
    void initializing.catch(() => {}); // The original readiness promise still reports startup failures.
    const close = queue.close.bind(queue);
    queue.close = () => closing ??= (async () => {
      const ended = connection.status === 'end' ? Promise.resolve()
        : new Promise<void>(resolve => connection.once('end', resolve));
      let cancelling: Promise<void> | undefined;
      const disconnect = () => {
        if (connection.status === 'reconnecting') {
          // Pinned ioredis 5.11.1 cancels reconnect delay without emitting end.
          // Its standalone dial is deferred to nextTick: cancel the public
          // connect in this same turn to settle init without another TCP/TLS dial.
          cancelling = connection.connect().catch(() => {});
        }
        connection.disconnect();
      };
      let failure: unknown, quitFailed = false;
      if (initialized && connection.status === 'ready') {
        try { await connection.quit(); }
        catch (error) { failure = error; quitFailed = true; disconnect(); }
      } else disconnect();
      // BullMQ's initializing close removes forwarding listeners before its
      // pending connect/SELECT/INFO callbacks settle. Own and join that lifetime.
      await ended;
      await cancelling;
      await initializing.catch(() => {});
      await close();
      // Match pinned BullMQ's close-time connection-error policy after joining.
      if (quitFailed && (!(failure instanceof Error) || isNotConnectionError(failure))) throw failure;
    })();
    return queue;
  });
}
let producerQueue: Queue<Dispatch> | undefined;
export function getLectureQueue(): Queue<Dispatch> {
  return producerQueue ??= createLectureQueue();
}
/** Cancel a broker wait and observe its late result. Callers fence subsequent local work. */
export async function awaitBroker<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  let interrupt!: () => void;
  const cancelled = new Promise<never>((_, reject) => { interrupt = () => reject(signal.reason); });
  signal.addEventListener('abort', interrupt, { once: true });
  if (signal.aborted) interrupt();
  try {
    const value = await Promise.race([pending, cancelled]);
    signal.throwIfAborted();
    return value;
  } finally { signal.removeEventListener('abort', interrupt); }
}

/** Set shared queue concurrency before starting intake. */
export async function prepareQueueForWorkers(queue: DispatchQueue, signal?: AbortSignal): Promise<void> {
  const broker = await waitForBroker(queue, signal);
  signal?.throwIfAborted();
  await awaitBroker(broker.setGlobalConcurrency(1), signal);
}

/** Bound initial connection waits without allowing a timed-out add to execute later. */
export async function waitForBroker(queue: DispatchQueue, signal?: AbortSignal): Promise<DispatchQueue> {
  signal?.throwIfAborted();
  const holder = queueHolders.get(queue);
  if (holder?.closing) throw new Error('Queue is closed');
  const current = holder ? (holder.current ??= holder.factory()) : queue;
  if (!current.waitUntilReady) return current;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Error('Redis connection timed out');
  try {
    await awaitBroker(Promise.race([
      current.waitUntilReady(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout), 5_000); }),
    ]), signal);
    return current;
  } catch (error) {
    signal?.throwIfAborted();
    if (holder && error !== timeout && holder.current === current) {
      holder.current = undefined;
      retireQueue(holder, current as ClosableQueue);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
