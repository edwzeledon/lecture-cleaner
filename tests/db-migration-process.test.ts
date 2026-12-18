import { fork, type ChildProcess } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createLegacyDatabase, legacyStatuses } from './helpers/legacy-db';

let dir: string;
const children: ChildProcess[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-initialize-')); });
afterEach(async () => {
  await Promise.all(children.splice(0).map(async child => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }));
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Result { ok: boolean; code?: string; message?: string; elapsedMs: number; exitCode: number | null }
async function initializer(dbPath: string) {
  const child = fork(path.resolve('tests/fixtures/initialize-db.ts'), [], {
    execArgv: ['--import', 'tsx'], env: { ...process.env, DB_PATH: dbPath },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += chunk; });
  let result: Omit<Result, 'exitCode'>;
  let ready!: () => void;
  let starting!: () => void;
  const readyPromise = new Promise<void>(resolve => { ready = resolve; });
  const started = new Promise<void>(resolve => { starting = resolve; });
  child.on('message', (message: { type: string } & Omit<Result, 'exitCode'>) => {
    if (message.type === 'ready') ready();
    if (message.type === 'starting') starting();
    if (message.type === 'result') result = message;
  });
  const completion = once(child, 'exit').then(([exitCode]) => {
    if (!result) throw new Error(`Initializer exited without a result: ${stderr}`);
    return { ...result, exitCode } as Result;
  });
  await Promise.race([readyPromise, completion.then(() => { throw new Error('Exited before barrier'); })]);
  return { release: () => child.send('initialize'), started, completion };
}

it.each(['missing', 'empty', 3, 4, 5, 6] as const)(
  'concurrent initializers create and upgrade once (%s)', async initial => {
    const dbPath = path.join(dir, 'test.db');
    if (initial === 'empty') fs.writeFileSync(dbPath, '');
    if (typeof initial === 'number') createLegacyDatabase(dbPath, initial);
    // Keep both legacy initializers contending while they enter initialization.
    // Reading the version before the writer lock would see the same old version.
    const lock = typeof initial === 'number' ? new Database(dbPath) : undefined;
    lock?.exec('BEGIN IMMEDIATE');
    try {
      const workers = await Promise.all([initializer(dbPath), initializer(dbPath)]);
      workers.forEach(worker => worker.release());
      await Promise.all(workers.map(worker => worker.started));
      await new Promise(resolve => setTimeout(resolve, 250));
      lock?.exec('COMMIT');
      const results = await Promise.all(workers.map(worker => worker.completion));
      expect(results.map(r => r.exitCode)).toEqual([0, 0]);
      expect(results.map(r => r.ok)).toEqual([true, true]);
      const db = new Database(dbPath);
      try {
        expect(db.pragma('user_version', { simple: true })).toBe(7);
        expect(db.pragma('foreign_key_check')).toEqual([]);
        const columns = db.pragma('table_info(jobs)') as { name: string }[];
        expect(new Set(columns.map(column => column.name)).size).toBe(columns.length);
        expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
          'mode', 'warnings', 'target_words', 'target_rationale', 'queue_generation', 'run_token', 'lease_until_ms',
        ]));
        expect(db.prepare('SELECT count(*) AS count FROM selected_artifacts').get()).toEqual({ count: 0 });
        if (typeof initial === 'number') {
          const get = db.prepare('SELECT * FROM jobs WHERE id=?');
          expect(get.get('COMPLETED')).toMatchObject({ status: 'COMPLETED', output_path: '/output/video.mp4',
            qa_digest_path: '/output/digest.md', transcript_path: '/input/lecture.vtt', retry_count: 2 });
          expect(get.get('UPLOADED')).toMatchObject({ status: 'UPLOADED', retry_count: 2 });
          expect(get.get('FAILED')).toMatchObject({ status: 'FAILED', retry_count: 2 });
          for (const status of legacyStatuses.slice(1, 6)) {
            expect(get.get(status)).toMatchObject(initial < 6
              ? { status: 'FAILED', error_stage: status, queue_generation: 0, retry_count: 2 }
              : { status, queue_generation: 3, run_token: 'old-worker', lease_until_ms: 1, retry_count: 2 });
          }
          if (initial >= 4) expect(get.get('COMPLETED')).toMatchObject({ mode: 'quick', warnings: '["legacy warning"]' });
          if (initial >= 5) expect(get.get('COMPLETED')).toMatchObject({ target_words: 950, target_rationale: 'Legacy target' });
          expect(db.prepare('SELECT text FROM segments').all()).toEqual([{ text: 'Legacy transcript' }]);
          expect(db.prepare('SELECT file_path, checksum FROM artifacts').all()).toEqual([
            { file_path: '/output/video.mp4', checksum: 'legacy-checksum' },
          ]);
        }
      } finally { db.close(); }
    } finally {
      if (lock?.inTransaction) lock.exec('ROLLBACK');
      lock?.close();
    }
  },
);

it('writer lock expires after five seconds', async () => {
  const dbPath = path.join(dir, 'test.db');
  createLegacyDatabase(dbPath, 6);
  const lock = new Database(dbPath);
  lock.exec('BEGIN IMMEDIATE');
  try {
    const worker = await initializer(dbPath);
    worker.release();
    const result = await worker.completion;
    expect(result.exitCode).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('SQLITE_BUSY');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(4500);
    expect(result.elapsedMs).toBeLessThan(8000);
    expect(lock.pragma('user_version', { simple: true })).toBe(6);
  } finally {
    lock.exec('ROLLBACK');
    lock.close();
  }
});
