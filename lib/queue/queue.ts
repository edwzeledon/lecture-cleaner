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
export function createLectureQueue(redisUrl?: string): Queue<Dispatch> {
  const queue = new Queue<Dispatch>(LECTURE_QUEUE_NAME, {
    connection: producerConnectionOptions(redisUrl),
    defaultJobOptions: LECTURE_JOB_OPTIONS,
  });
  // ioredis/BullMQ still emit errors when no command is in flight. Commands
  // reject normally; reconciliation retries them on its next independent tick.
  queue.on('error', () => {});
  return queue;
}
let producerQueue: Queue<Dispatch> | undefined;
export function getLectureQueue(): Queue<Dispatch> {
  return producerQueue ??= createLectureQueue();
}
/** Await this before constructing/running any Worker. */
export async function prepareQueueForWorkers(queue: Pick<DispatchQueue, 'setGlobalConcurrency'>): Promise<void> {
  await queue.setGlobalConcurrency(1);
}

/** Bound initial connection waits without allowing a timed-out add to execute later. */
export async function waitForBroker(queue: DispatchQueue): Promise<void> {
  if (!queue.waitUntilReady) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      queue.waitUntilReady(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis connection timed out')), 5_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
