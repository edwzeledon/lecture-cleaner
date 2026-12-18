import { expect, test } from 'vitest';
import { Queue, Worker, WaitingError, Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { runCommand } from '../lib/processing/subprocess';
import { createOperationContext, runOperation } from '../lib/processing/operation';

test('two BullMQ workers serialize separate jobs and local pause returns a dispatch with its lock token', async () => {
  const name = 'lc-foundation-' + randomUUID();
  const docker = (...args: string[]) => execFileSync('docker', args, {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const port = process.env.FOUNDATION_TEST_REDIS_PORT;
  let started = false; let queue: Queue | undefined;
  const workers: Worker[] = [];
  let release!: () => void; const hold = new Promise<void>(res => { release=res; });
  try {
    if (!port) {
      docker('run','-d','--rm','--name',name,'-p','127.0.0.1::6379','redis:7-alpine'); started=true;
    }
    const connection = { host:'127.0.0.1', port:Number(port ?? docker('port',name,'6379/tcp').split(':').at(-1)), maxRetriesPerRequest:null };
    queue = new Queue(name,{connection});
    await queue.setGlobalConcurrency(1);
    let active = 0, maximum = 0; const consumed: string[] = []; const attempts: number[] = [];
    let claiming!: () => void; const claimed = new Promise<void>(r => { claiming=r; });
    async function processJob(job: Job, workerName: string, lockToken?: string) {
      maximum = Math.max(maximum, ++active); consumed.push(workerName + '/' + job.name);
      try {
        if (workerName === 'first') {
          claiming(); await hold; attempts.push(job.attemptsMade);
          if (!lockToken) throw Error('No BullMQ lock token.');
          await job.moveToWait(lockToken); throw new WaitingError();
        }
        if (job.name === 'returned') attempts.push(job.attemptsMade);
        await delay(60);
        if (job.name === 'timeout') {
          const ctx = createOperationContext({ limits: { probe: 350 }, emit() {} });
          await runOperation(ctx,'probe', child => runCommand(process.execPath,['-e','setInterval(()=>{},10000)'],child));
        }
      } finally { active--; }
    }
    const first = new Worker(name,(job, token)=>processJob(job,'first',token),{connection}); workers.push(first);
    const returned = await queue.add('returned',{}); await claimed;
    const second = new Worker(name,(job,token)=>processJob(job,'second',token),{connection}); workers.push(second);
    const failed = await queue.add('timeout',{},{attempts:1});
    await second.waitUntilReady(); await delay(150);
    expect(consumed).toEqual(['first/returned']);
    await first.pause(true); expect(await queue.isPaused()).toBe(false);
    release();
    await expect.poll(async () => [await returned.getState(), await failed.getState()],{timeout:10000}).toEqual(['completed','failed']);
    expect(maximum).toBe(1); expect(consumed).toContain('second/returned');
    expect(attempts).toEqual([0,0]); expect((await failed.getState())).toBe('failed');
    const timeoutJob = await queue.getJob(failed.id!);
    expect(timeoutJob?.attemptsMade).toBe(1);
    expect(timeoutJob?.failedReason).toBe('Operation deadline exceeded.');
  } finally {
    release(); await Promise.all(workers.map(w=>w.close(true))); await queue?.close();
    if (started) docker('stop','-t','0',name);
  }
}, 30000);

test.skipIf(process.env.FOUNDATION_ADAPTER_AUDIT !== '1')('installed foreground adapters retain a readable witness through live guard takeover', async () => {
  const { auditAdapterTakeover } = await import('./fixtures/adapter-takeover');
  const observations = await auditAdapterTakeover();
  expect(observations).toHaveLength(7);
  console.info(observations.join(' | '));
}, 120000);
