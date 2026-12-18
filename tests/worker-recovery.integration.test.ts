import { test, expect } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import net from 'net';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(fn: () => Promise<T | false>, timeout = 60_000): Promise<T> {
  // Worker and Redis cannot recover while the host is asleep.
  for (let elapsed = 0; elapsed < timeout; elapsed += 250) { try { const value = await fn(); if (value) return value; } catch { /* retry */ } await pause(250); }
  throw new Error('Timed out waiting for recovery condition');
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
  child.kill('SIGTERM');
  await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), pause(5_000)]);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise<void>(resolve => child.once('exit', () => resolve())); }
}

test('isolated Redis and process restarts recover a ready job', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lecture-recovery-'));
  const project = `lc-recovery-${randomUUID().replaceAll('-', '')}`;
  const redisPort = String(await freePort());
  const compose = (...args: string[]) => execFileSync('docker', ['compose', '-p', project, '-f', 'compose.test.yaml', ...args], { encoding: 'utf8', env: { ...process.env, REDIS_TEST_PORT: redisPort }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let worker: ChildProcess | undefined, web: ChildProcess | undefined;
  let closeDb: (() => void) | undefined;
  let log = '';
  const child = (command: string, args: string[], env: NodeJS.ProcessEnv) => {
    const process = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    process.stdout?.on('data', chunk => { log += chunk; });
    process.stderr?.on('data', chunk => { log += chunk; });
    return process;
  };
  try {
    compose('up', '-d', '--wait');
    const settings = compose('exec', '-T', 'redis', 'redis-cli', '--raw', 'CONFIG', 'GET', 'appendonly', 'appendfsync', 'maxmemory-policy');
    expect(settings).toContain('appendonly\nyes');
    expect(settings).toContain('appendfsync\neverysec');
    expect(settings).toContain('maxmemory-policy\nnoeviction');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, NODE_ENV: 'test',
      DB_PATH: path.join(root, 'db.sqlite'), JOBS_DATA_DIR: path.join(root, 'jobs'), OUTPUTS_DIR: path.join(root, 'outputs'),
      RECOVERY_TEST_ROOT: root, REDIS_URL: `redis://127.0.0.1:${redisPort}`, GOOGLE_API_KEY: '' };
    Object.assign(process.env, { DB_PATH: env.DB_PATH, JOBS_DATA_DIR: env.JOBS_DATA_DIR,
      OUTPUTS_DIR: env.OUTPUTS_DIR, REDIS_URL: env.REDIS_URL });
    const { createJob, getJob } = await import('../lib/db/jobs');
    const { markInputsReady } = await import('../lib/db/job-runs');
    const { closeDatabase, getDatabase } = await import('../lib/db/client');
    closeDb = closeDatabase;
    const { enqueueDispatch } = await import('../lib/queue/dispatch');
    const { createLectureQueue } = await import('../lib/queue/queue');
    const { readArtifactSelection, selectArtifact } = await import('../lib/db/artifacts');
    const startWorker = () => child(process.execPath, ['--import', 'tsx', 'tests/fixtures/recovery-worker.ts'], env);
    worker = startWorker();
    await until(async () => (await fs.readFile(path.join(root, 'worker-ready'), 'utf8')) || false);
    const workerPid = worker.pid;
    compose('stop', 'redis');
    const job = createJob('fixture.pdf');
    const dispatch = markInputsReady(job.id, { slidesPath: path.join(root, 'fixture.pdf') });
    const start = Date.now();
    const queue = createLectureQueue(env.REDIS_URL);
    expect(await enqueueDispatch(dispatch, queue)).toBe('deferred');
    await queue.close();
    expect(getJob(job.id)?.status).toBe('QUEUED');
    compose('start', 'redis');
    const selectedPath = await until(async () => (await fs.readFile(path.join(root, 'audio-selected'), 'utf8')) || false, 65_000);
    const handoffMs = Date.now() - start;
    expect(worker.pid).toBe(workerPid);
    expect(worker.exitCode).toBeNull();
    expect(await fs.readFile(selectedPath, 'utf8')).toBe('fixture-audio');
    const duplicate = createLectureQueue(env.REDIS_URL);
    expect(await enqueueDispatch(dispatch, duplicate)).toBe('present');
    await duplicate.add('lecture', dispatch, { jobId: `duplicate-${job.id}` });
    await duplicate.close();
    const port = await freePort();
    const startWeb = () => child(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-p', String(port), '-H', '127.0.0.1'], { ...env, NODE_ENV: 'development' });
    web = startWeb();
    const url = `http://127.0.0.1:${port}/api/jobs/${job.id}`;
    const first = await until(async () => { const response = await fetch(url); return response.ok ? response.json() : false; });
    expect(first.job.status).toBe('AUDIO_SYNTHESIS');
    await stop(web); web = startWeb();
    const reopened = await until(async () => { const response = await fetch(url); return response.ok ? response.json() : false; });
    expect(reopened.job.status).toBe('AUDIO_SYNTHESIS');
    expect(worker.pid).toBe(workerPid);
    const oldSelection = readArtifactSelection(job.id, 'audio/0');
    expect(oldSelection?.outcome).toBe('available');
    const crashAudio = Date.now();
    worker.kill('SIGKILL');
    await new Promise<void>(resolve => worker!.once('exit', () => resolve()));
    await fs.rm(path.join(root, 'audio-selected'));
    worker = startWorker();
    const reusedPath = await until(async () => (await fs.readFile(path.join(root, 'audio-selected'), 'utf8')) || false, 150_000);
    const audioRecoveryMs = Date.now() - crashAudio;
    expect(reusedPath).toBe(selectedPath);
    expect(await fs.readFile(reusedPath, 'utf8')).toBe('fixture-audio');
    if (!oldSelection || oldSelection.outcome !== 'available') throw new Error('missing selection');
    expect(selectArtifact({ ...dispatch, token: oldSelection.producerToken }, oldSelection)).toBe(false);
    await fs.writeFile(path.join(root, 'release'), 'go');
    await until(async () => (await fs.readFile(path.join(root, 'render-start'), 'utf8')) || false);
    await fs.writeFile(path.join(root, 'render-release'), 'go');
    await fs.writeFile(path.join(root, 'package-release'), 'go');
    const done = await until(async () => { const response = await fetch(url); const data = await response.json(); return data.job?.status === 'COMPLETED' && data; });
    expect(done.outputUrl).toContain('fixture-package');
    expect(await fs.readFile(selectedPath, 'utf8')).toBe('fixture-audio');
    const rows = getDatabase().prepare("SELECT logical_key FROM selected_artifacts WHERE job_id=? AND logical_key IN ('final_video','scenes_manifest')").all(job.id);
    expect(rows).toHaveLength(2);
    const verifyDuplicate = createLectureQueue(env.REDIS_URL);
    await until(async () => (await (await verifyDuplicate.getJob(`duplicate-${job.id}`))?.getState()) === 'completed');
    await verifyDuplicate.close();
    for (const name of ['audio-selected', 'render-start', 'package-written', 'package-release']) await fs.rm(path.join(root, name));
    const renderJob = createJob('fixture-render.pdf');
    const renderDispatch = markInputsReady(renderJob.id, { slidesPath: path.join(root, 'fixture-render.pdf') });
    const renderQueue = createLectureQueue(env.REDIS_URL);
    expect(await enqueueDispatch(renderDispatch, renderQueue)).toBe('added');
    await renderQueue.close();
    const orphan = await until(async () => (await fs.readFile(path.join(root, 'package-written'), 'utf8')) || false);
    const audioBefore = await fs.readFile(path.join(root, 'audio-selected'), 'utf8');
    expect(getJob(renderJob.id)?.status).toBe('VIDEO_RENDER');
    expect(readArtifactSelection(renderJob.id, 'final_video')).toBeNull();
    const crashRender = Date.now();
    worker.kill('SIGKILL');
    await new Promise<void>(resolve => worker!.once('exit', () => resolve()));
    await fs.rm(path.join(root, 'package-written'));
    worker = startWorker();
    const replacement = await until(async () => (await fs.readFile(path.join(root, 'package-written'), 'utf8')) || false, 150_000);
    const renderRecoveryMs = Date.now() - crashRender;
    expect(replacement).not.toBe(orphan);
    expect(await fs.readFile(path.join(root, 'audio-selected'), 'utf8')).toBe(audioBefore);
    await fs.writeFile(path.join(root, 'package-release'), 'go');
    await until(async () => getJob(renderJob.id)?.status === 'COMPLETED');
    const video = readArtifactSelection(renderJob.id, 'final_video');
    expect(video?.outcome).toBe('available');
    if (video?.outcome !== 'available') throw new Error('missing final selection');
    expect(video.filePath).toBe(path.join(replacement, 'condensed_lecture.mp4'));
    expect(getDatabase().prepare("SELECT logical_key FROM selected_artifacts WHERE job_id=? AND logical_key IN ('final_video','scenes_manifest')").all(renderJob.id)).toHaveLength(2);
    await fs.writeFile(path.join(root, 'hold-audio-write'), 'hold');
    await fs.writeFile(path.join(root, 'script-quiz-case'), 'enabled');
    const writeJob = createJob('fixture-write.pdf');
    const writeDispatch = markInputsReady(writeJob.id, { slidesPath: path.join(root, 'fixture-write.pdf') });
    const writeQueue = createLectureQueue(env.REDIS_URL);
    expect(await enqueueDispatch(writeDispatch, writeQueue)).toBe('added');
    await writeQueue.close();
    const unselected = await until(async () => (await fs.readFile(path.join(root, 'audio-written'), 'utf8')) || false);
    expect(await fs.readFile(unselected, 'utf8')).toBe('fixture-audio');
    expect(readArtifactSelection(writeJob.id, 'audio/0')).toBeNull();
    const selectedScript = readArtifactSelection(writeJob.id, 'script');
    expect(selectedScript?.outcome).toBe('available');
    if (selectedScript?.outcome !== 'available') throw new Error('missing script selection');
    const scriptBytes = await fs.readFile(selectedScript.filePath);
    expect(readArtifactSelection(writeJob.id, 'quiz')).toBeNull();
    const crashWrite = Date.now();
    worker.kill('SIGKILL');
    await new Promise<void>(resolve => worker!.once('exit', () => resolve()));
    await fs.rm(path.join(root, 'hold-audio-write'));
    worker = startWorker();
    await until(async () => getJob(writeJob.id)?.status === 'COMPLETED', 150_000);
    const writeRecoveryMs = Date.now() - crashWrite;
    const audioAfter = readArtifactSelection(writeJob.id, 'audio/0');
    expect(audioAfter?.outcome).toBe('available');
    if (audioAfter?.outcome !== 'available') throw new Error('missing audio selection');
    expect(audioAfter.filePath).not.toBe(unselected);
    expect(await fs.readFile(audioAfter.filePath, 'utf8')).toBe('fixture-audio');
    const resumedScript = readArtifactSelection(writeJob.id, 'script');
    expect(resumedScript?.outcome).toBe('available');
    if (resumedScript?.outcome !== 'available') throw new Error('missing resumed script');
    expect(resumedScript.filePath).toBe(selectedScript.filePath);
    expect(await fs.readFile(resumedScript.filePath)).toEqual(scriptBytes);
    expect(readArtifactSelection(writeJob.id, 'quiz')?.outcome).toBe('available');
    const diskBytes = Number((await import('child_process')).execFileSync('du', ['-sk', root], { encoding: 'utf8' }).split(/\s/)[0]) * 1024;
    process.stdout.write(`handoff ${handoffMs} ms; audio recovery ${audioRecoveryMs} ms; render recovery ${renderRecoveryMs} ms; audio write recovery ${writeRecoveryMs} ms; SQLite BUSY ${(log.match(/SQLITE_BUSY/g) ?? []).length}; stalled log events ${(log.match(/stalled/gi) ?? []).length}; final temporary disk ${diskBytes} bytes\n`);
  } catch (error) {
    throw new Error(`Recovery test failed. Child output:\n${log}`, { cause: error });
  } finally {
    await stop(web); await stop(worker);
    closeDb?.();
    try { compose('down', '-v', '--remove-orphans'); } finally { await fs.rm(root, { recursive: true, force: true }); }
  }
});
