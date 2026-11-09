import { Queue, type JobsOptions } from 'bullmq';
import type { RedisOptions } from 'ioredis';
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
    host: url.hostname, port: Number(url.port || 6379), db: Number(database || 0),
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
type QueueHolder = { current?: ClosableQueue; factory: () => ClosableQueue; closed: boolean };
const queueHolders = new WeakMap<DispatchQueue, QueueHolder>();

/** Keep a stable handle while replacing a permanently rejected BullMQ initialization. */
export function createRecoverableQueue<T extends ClosableQueue>(factory: () => T): T {
  const first = factory();
  const holder: QueueHolder = { current: first, factory, closed: false };
  queueHolders.set(first, holder);
  const closeFirst = first.close.bind(first);
  first.close = async () => {
    if (holder.closed) return;
    holder.closed = true;
    const current = holder.current;
    holder.current = undefined;
    if (current === first) await closeFirst();
    else if (current) await current.close();
  };
  // Closing a rejected first instance must bypass the stable handle above.
  firstClose.set(first, closeFirst);
  return first;
}
const firstClose = new WeakMap<ClosableQueue, () => Promise<void>>();

export function createLectureQueue(redisUrl?: string): Queue<Dispatch> {
  return createRecoverableQueue(() => {
    const queue = new Queue<Dispatch>(LECTURE_QUEUE_NAME, {
      connection: producerConnectionOptions(redisUrl),
      defaultJobOptions: LECTURE_JOB_OPTIONS,
    });
    queue.on('error', () => {});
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
  if (holder?.closed) throw new Error('Queue is closed');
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
      const close = firstClose.get(current as ClosableQueue) ?? (current as ClosableQueue).close.bind(current);
      void close().catch(() => {});
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
