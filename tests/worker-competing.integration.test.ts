import { test, expect } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import net from 'net';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(fn: () => Promise<T | false>, timeout = 30_000): Promise<T> {
  // Exclude host sleep, which suspends the workers and Redis together.
  for (let elapsed = 0; elapsed < timeout; elapsed += 100) { try { const value = await fn(); if (value) return value; } catch { /* retry */ } await pause(100); }
  throw new Error('Timed out waiting for competing worker');
}
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
  await new Promise<void>(resolve => child.once('exit', () => resolve()));
}

test('two isolated queue workers contend for one SQLite lease and fence the stale worker', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lecture-competing-'));
  const project = `lc-recovery-${randomUUID().replaceAll('-', '')}`;
  const port = String(await freePort());
  const compose = (...args: string[]) => execFileSync('docker', ['compose', '-p', project, '-f', 'compose.test.yaml', ...args], { env: { ...process.env, REDIS_TEST_PORT: port }, stdio: 'pipe', encoding: 'utf8' }).trim();
  let a: ChildProcess | undefined, b: ChildProcess | undefined, closeDb: (() => void) | undefined;
  let log = '';
  try {
    compose('up', '-d', '--wait');
    const env = { PATH: process.env.PATH, HOME: root, NODE_ENV: 'test' as const, DB_PATH: path.join(root, 'db.sqlite'), JOBS_DATA_DIR: path.join(root, 'jobs'), OUTPUTS_DIR: path.join(root, 'outputs'), REDIS_URL: `redis://127.0.0.1:${port}`, RECOVERY_TEST_ROOT: root, GOOGLE_API_KEY: '' };
    Object.assign(process.env, { DB_PATH: env.DB_PATH, REDIS_URL: env.REDIS_URL });
    const { createJob, getJob } = await import('../lib/db/jobs');
    const { markInputsReady } = await import('../lib/db/job-runs');
    const { getDatabase, closeDatabase } = await import('../lib/db/client');
    closeDb = closeDatabase;
    const { hashFile } = await import('../lib/processing/artifact-store');
    const { Queue } = await import('bullmq');
    const { producerConnectionOptions } = await import('../lib/queue/queue');
    const queueA = `test-a-${randomUUID()}`, queueB = `test-b-${randomUUID()}`;
    const launch = (role: string, queue: string) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/competing-worker.ts'], { env: { ...env, COMPETING_ROLE: role, COMPETING_QUEUE: queue }, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', chunk => { log += chunk; });
      child.stderr.on('data', chunk => { log += chunk; });
      return child;
    };
    const job = createJob('fixture.pdf');
    const dispatch = markInputsReady(job.id, { slidesPath: path.join(root, 'fixture.pdf') });
    a = launch('a', queueA);
    const orphan = await until(async () => (await fs.readFile(path.join(root, 'a-renamed'), 'utf8')) || false);
    const first = JSON.parse(await fs.readFile(path.join(root, 'a-started'), 'utf8'));
    const orphanHash = await hashFile(orphan);
    expect(getJob(job.id)?.runToken).toBe(first.token);
    b = launch('b', queueB);
    await until(async () => (await fs.readFile(path.join(root, 'b-ready'), 'utf8')) || false);
    expect(a.pid).not.toBe(b.pid);
    const duplicate = new Queue(queueB, { connection: producerConnectionOptions(env.REDIS_URL) });
    duplicate.on('error', () => {});
    try {
      expect(await duplicate.getGlobalConcurrency()).toBe(1);
      await duplicate.add('lecture', dispatch, { jobId: 'duplicate' });
      await until(async () => (await (await duplicate.getJob('duplicate'))?.getState()) === 'active');
      await pause(2_500);
      await expect(fs.access(path.join(root, 'b-started'))).rejects.toThrow();
      expect(getJob(job.id)?.runToken).toBe(first.token);
      const takeover = Date.now();
      expect(getDatabase().prepare('UPDATE jobs SET lease_until_ms=? WHERE id=? AND run_token=?').run(Date.now() - 1, job.id, first.token).changes).toBe(1);
      const second = JSON.parse(await until(async () => (await fs.readFile(path.join(root, 'b-started'), 'utf8')) || false));
      expect(second.token).not.toBe(first.token);
      const replacement = JSON.parse(await until(async () => (await fs.readFile(path.join(root, 'b-result'), 'utf8')) || false));
      expect(replacement).toEqual({ result: 'available', completed: true });
      expect(getJob(job.id)?.status).toBe('COMPLETED');
      const snapshot = getDatabase().prepare('SELECT logical_key,file_path,sha256,producer_token FROM selected_artifacts WHERE job_id=? ORDER BY logical_key').all(job.id) as { logical_key: string; file_path: string; sha256: string; producer_token: string }[];
      expect(snapshot.map(row => row.logical_key)).toEqual(['audio/0', 'final_video', 'scenes_manifest']);
      expect(snapshot.every(row => row.producer_token === second.token)).toBe(true);
      for (const row of snapshot) expect(await hashFile(row.file_path)).toBe(row.sha256);
      await fs.writeFile(path.join(root, 'a-release'), 'release');
      const stale = JSON.parse(await until(async () => (await fs.readFile(path.join(root, 'a-result'), 'utf8')) || false));
      expect(stale).toEqual({ result: 'lost-ownership', completed: false });
      expect(getJob(job.id)?.status).toBe('COMPLETED');
      expect(getDatabase().prepare('SELECT logical_key,file_path,sha256,producer_token FROM selected_artifacts WHERE job_id=? ORDER BY logical_key').all(job.id)).toEqual(snapshot);
      expect(await hashFile(orphan)).toBe(orphanHash);
      for (const row of snapshot) expect(await hashFile(row.file_path)).toBe(row.sha256);
      process.stdout.write(`two-worker forced-expiry takeover ${Date.now() - takeover} ms; A live-lease wait 2500 ms\n`);
    } finally { await duplicate.close(); }
  } catch (error) { throw new Error(`competing-worker test failed:\n${log}`, { cause: error }); }
  finally { await stop(a); await stop(b); closeDb?.(); try { compose('down', '-v', '--remove-orphans'); } finally { await fs.rm(root, { recursive: true, force: true }); } }
});
