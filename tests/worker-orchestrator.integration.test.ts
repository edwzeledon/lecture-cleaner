import { independentCleanup } from './helpers/independent-cleanup';
import { test, expect, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import net from 'net';
import Database from 'better-sqlite3';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(fn: () => Promise<T | false>, timeout = 60_000): Promise<T> {
  // Count scheduled polls rather than wall time: a sleeping laptop suspends both
  // the worker and Redis, so time asleep must not consume recovery's budget.
  for (let elapsed = 0; elapsed < timeout; elapsed += 250) { try { const value = await fn(); if (value) return value; } catch { /* retry */ } await pause(250); }
  throw new Error('Timed out waiting for orchestrator checkpoint');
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
async function stopWeb(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), pause(5_000)]);
  await stop(child);
}

test('real orchestrator checkpoints preserve selected inputs across process crashes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lecture-orchestrator-'));
  const project = `lc-recovery-${randomUUID().replaceAll('-', '')}`;
  const port = String(await freePort());
  const compose = (...args: string[]) => execFileSync('docker', ['compose', '-p', project, '-f', 'compose.test.yaml', ...args], { env: { ...process.env, REDIS_TEST_PORT: port }, stdio: 'pipe', encoding: 'utf8' }).trim();
  let worker: ChildProcess | undefined, web: ChildProcess | undefined, closeDb: (() => void) | undefined;
  let events: import('bullmq').QueueEvents | undefined;
  let log = '';
  try {
    compose('up', '-d', '--wait');
    const python = process.env.PYTHON || (await fs.access('.venv/bin/python3').then(() => path.resolve('.venv/bin/python3'), () => 'python3'));
    execFileSync(python, ['-c', "from PIL import Image\nimport sys\na=[Image.new('RGB',(320,180),'white') for _ in range(2)]\na[0].save(sys.argv[1],save_all=True,append_images=a[1:])\na[0].save(sys.argv[2])", path.join(root, 'fixture.pdf'), path.join(root, 'fixture.png')]);
    const env = { PATH: process.env.PATH, HOME: root, PYTHON: python, NODE_ENV: 'test' as const, DB_PATH: path.join(root, 'db.sqlite'), JOBS_DATA_DIR: path.join(root, 'jobs'), OUTPUTS_DIR: path.join(root, 'outputs'), REDIS_URL: `redis://127.0.0.1:${port}`, RECOVERY_TEST_ROOT: root, GOOGLE_API_KEY: '' };
    Object.assign(process.env, { DB_PATH: env.DB_PATH, JOBS_DATA_DIR: env.JOBS_DATA_DIR, OUTPUTS_DIR: env.OUTPUTS_DIR, REDIS_URL: env.REDIS_URL });
    const { ProcessingOrchestrator } = await import('../lib/processing/orchestrator');
    const { observeSqliteBusy } = await import('./fixtures/sqlite-observer');
    observeSqliteBusy(path.join(root, 'sqlite-busy'));
    const { getJob } = await import('../lib/db/jobs');
    const { closeDatabase, getDatabase } = await import('../lib/db/client');
    closeDb = closeDatabase;
    const { markInputsReady, claimRun, releaseRun } = await import('../lib/db/job-runs');
    const { enqueueDispatch, queueJobId } = await import('../lib/queue/dispatch');
    const { createLectureQueue } = await import('../lib/queue/queue');
    const { LECTURE_QUEUE_NAME, workerConnectionOptions } = await import('../lib/queue/queue');
    const { readArtifactSelection, selectArtifact } = await import('../lib/db/artifacts');
    const { hashFile } = await import('../lib/processing/artifact-store');
    const { QueueEvents } = await import('bullmq');
    events = new QueueEvents(LECTURE_QUEUE_NAME, { connection: workerConnectionOptions(env.REDIS_URL) });
    let stalls = 0, busyFailures = 0;
    events.on('stalled', () => { stalls++; });
    events.on('failed', ({ failedReason }) => { if (/SQLITE_BUSY|database is locked/i.test(failedReason)) busyFailures++; });
    await events.waitUntilReady();
    const start = () => {
      const process = spawn(processExec, ['--import', 'tsx', 'tests/fixtures/orchestrator-worker.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      process.stdout.on('data', chunk => { log += chunk; });
      process.stderr.on('data', chunk => { log += chunk; });
      return process;
    };
    const processExec = process.execPath;
    worker = start();
    await until(async () => (await fs.readFile(path.join(root, 'worker-ready'), 'utf8')) || false);
    const webPort = await freePort();
    web = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-p', String(webPort), '-H', '127.0.0.1'], { env: { ...env, NODE_ENV: 'development' }, stdio: ['ignore', 'pipe', 'pipe'] });
    web.stdout?.on('data', chunk => { log += chunk; });
    web.stderr?.on('data', chunk => { log += chunk; });
    await until(async () => { const response = await fetch(`http://127.0.0.1:${webPort}/api/jobs/nonexistent`); return response.status === 404; });
    const orch = new ProcessingOrchestrator();
    const competingDb = new Database(env.DB_PATH);
    competingDb.pragma('busy_timeout = 0');
    getDatabase().exec('BEGIN IMMEDIATE');
    try { expect(() => competingDb.prepare('UPDATE jobs SET progress=progress').run()).toThrow(); }
    finally { getDatabase().exec('ROLLBACK'); competingDb.close(); }
    expect((await fs.readFile(path.join(root, 'sqlite-busy'), 'utf8')).trim()).toBe('run');
    const cases = process.env.RECOVERY_CASES === 'none' ? [] : process.env.RECOVERY_CASES?.split(',') ?? ['generated_slide_0', 'script', 'quiz', 'slide/1', 'audio/0', 'clip/0', 'thumb/0', 'final_package', 'renamed:quiz', 'package_thumb/0', 'package_video', 'package_manifest', 'package_quiz', 'package_qa_digest'];
    for (const key of cases) {
      const stallsBefore = stalls;
      const busyBefore = (await fs.readFile(path.join(root, 'sqlite-busy'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
      const jobId = await orch.prepareJob({ slides: { name: 'fixture.pdf', content: await fs.readFile(path.join(root, 'fixture.pdf')) },
        ...(key === 'package_qa_digest' ? { transcript: { name: 'fixture.vtt', content: Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nProfessor: This is a lesson.\n') } } : {}), lectureContext: {} });
      const job = getJob(jobId)!;
      const dispatch = markInputsReady(jobId, { slidesPath: job.slidesPath, transcriptPath: job.transcriptPath });
      await fs.writeFile(path.join(root, 'checkpoint-target'), key);
      await fs.rm(path.join(root, 'checkpoint-reached'), { force: true });
      const queue = createLectureQueue(env.REDIS_URL);
      expect(await enqueueDispatch(dispatch, queue)).toBe('added');
      await queue.close();
      const checkpoint = JSON.parse(await until(async () => (await fs.readFile(path.join(root, 'checkpoint-reached'), 'utf8')) || false, 90_000));
      expect(checkpoint.key).toBe(key);
      expect((await fs.stat(checkpoint.file)).size).toBeGreaterThan(0);
      if (key === 'slide/1') expect(await fs.readFile(checkpoint.file)).toEqual(await fs.readFile(path.join(root, 'fixture.png')));
      const selectedKey = key.startsWith('renamed:') ? key.slice('renamed:'.length)
        : key.startsWith('package_') || key === 'final_package' ? 'final_video' : key;
      expect(readArtifactSelection(jobId, selectedKey)).toBeNull();
      if (key === 'package_quiz') expect(readArtifactSelection(jobId, 'output_quiz')).toBeNull();
      if (key === 'package_qa_digest') expect(readArtifactSelection(jobId, 'qa_digest')).toBeNull();
      const orphanHash = key.startsWith('renamed:') || key.startsWith('package_') ? await hashFile(checkpoint.file) : undefined;
      if (key.startsWith('renamed:')) expect(checkpoint.file).toContain('.artifact-g');
      const before = getDatabase().prepare('SELECT logical_key, file_path, sha256 FROM selected_artifacts WHERE job_id=? AND outcome=?').all(jobId, 'available') as { logical_key: string; file_path: string; sha256: string }[];
      const sizesBefore = Number(execFileSync('du', ['-sk', path.join(env.JOBS_DATA_DIR, jobId), path.join(env.OUTPUTS_DIR, jobId)], { encoding: 'utf8' }).trim().split('\n').reduce((sum, line) => sum + Number(line.split(/\s/)[0]), 0)) * 1024;
      const api = `http://127.0.0.1:${webPort}/api/jobs/${jobId}`;
      const partial = await until(async () => { const response = await fetch(api); return response.ok ? response.json() : false; });
      expect([partial.outputUrl, partial.qaDigestUrl, partial.scenesUrl, partial.quizUrl]).toEqual([null, null, null, null]);
      const crash = Date.now();
      await stop(worker);
      await fs.rm(path.join(root, 'checkpoint-target'));
      worker = start();
      let complete;
      try {
        complete = await until(async () => { const state = getJob(jobId); return state && ['COMPLETED', 'FAILED'].includes(state.status) ? state : false; }, 180_000);
      } catch (error) {
        const diagnosticQueue = createLectureQueue(env.REDIS_URL);
        try {
          const record = await diagnosticQueue.getJob(queueJobId(dispatch));
          const claims = await fs.readFile(path.join(root, 'claims.jsonl'), 'utf8').catch(() => '');
          throw new Error(`recovery timeout for ${key}; sqlite=${JSON.stringify(getJob(jobId))}; queue=${record ? await record.getState() : 'missing'}; attemptsMade=${record?.attemptsMade}; stalledCounter=${record?.stalledCounter}; failedReason=${record?.failedReason}; workerExit=${worker?.exitCode}/${worker?.signalCode}; workerPid=${worker?.pid}; now=${Date.now()}; claims=${claims}`, { cause: error });
        } finally { await diagnosticQueue.close(); }
      }
      if (complete.status === 'FAILED') throw new Error(`job failed at ${key}: ${complete.errorMessage}`);
      expect(complete.status).toBe('COMPLETED');
      const after = await (await fetch(api)).json();
      expect(after.outputUrl).toBeTruthy();
      if (key === 'package_quiz' || key === 'package_qa_digest') {
        const video = readArtifactSelection(jobId, 'final_video');
        const quiz = readArtifactSelection(jobId, 'output_quiz');
        expect(video?.outcome).toBe('available');
        expect(quiz?.outcome).toBe('available');
        if (video?.outcome !== 'available' || quiz?.outcome !== 'available') throw new Error('missing package selection');
        expect(path.dirname(quiz.filePath)).toBe(path.dirname(video.filePath));
        if (key === 'package_quiz') expect(quiz.filePath).not.toBe(checkpoint.file);
        if (key === 'package_qa_digest') {
          const digest = readArtifactSelection(jobId, 'qa_digest');
          expect(digest?.outcome).toBe('available');
          if (digest?.outcome !== 'available') throw new Error('missing digest selection');
          expect(path.dirname(digest.filePath)).toBe(path.dirname(video.filePath));
          expect(digest.filePath).not.toBe(checkpoint.file);
          expect(after.qaDigestUrl).toBeTruthy();
        }
      }
      if (orphanHash) {
        expect(await hashFile(checkpoint.file)).toBe(orphanHash);
        const selected = readArtifactSelection(jobId, selectedKey);
        expect(selected?.outcome).toBe('available');
        if (selected?.outcome !== 'available') throw new Error('missing authoritative selection');
        expect(selected.filePath).not.toBe(checkpoint.file);
      }
      for (const selected of before) {
        const current = readArtifactSelection(jobId, selected.logical_key);
        expect(current?.outcome).toBe('available');
        if (current?.outcome !== 'available') throw new Error('selected artifact unavailable');
        expect([current.filePath, current.sha256]).toEqual([selected.file_path, selected.sha256]);
        expect(await hashFile(current.filePath)).toBe(selected.sha256);
      }
      const selections = getDatabase().prepare("SELECT logical_key FROM selected_artifacts WHERE job_id=? AND logical_key IN ('final_video','scenes_manifest')").all(jobId);
      expect(selections).toHaveLength(2);
      const sizesAfter = Number(execFileSync('du', ['-sk', path.join(env.JOBS_DATA_DIR, jobId), path.join(env.OUTPUTS_DIR, jobId)], { encoding: 'utf8' }).trim().split('\n').reduce((sum, line) => sum + Number(line.split(/\s/)[0]), 0)) * 1024;
      const busyAfter = (await fs.readFile(path.join(root, 'sqlite-busy'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
      process.stdout.write(`${key}: recovery ${Date.now() - crash} ms; disk before ${sizesBefore}, after ${sizesAfter} bytes; stalled ${stalls - stallsBefore}; SQLite BUSY ${busyAfter - busyBefore}\n`);
    }
    await stop(worker); worker = undefined;
    const staleJob = await orch.prepareJob({ slides: { name: 'fixture.pdf', content: await fs.readFile(path.join(root, 'fixture.pdf')) }, lectureContext: {} });
    const staleDispatch = markInputsReady(staleJob, { slidesPath: getJob(staleJob)!.slidesPath });
    const staleWorker = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/stale-claim.ts'], { env: { ...env, CLAIM_JOB_ID: staleJob, CLAIM_GENERATION: String(staleDispatch.generation) }, stdio: 'pipe' });
    try {
      expect(await until(async () => (await fs.readFile(path.join(root, 'stale-claimed'), 'utf8')) || false)).toBe('claimed');
      getDatabase().prepare('UPDATE jobs SET lease_until_ms=? WHERE id=?').run(Date.now() - 1, staleJob);
      const replacement = claimRun(staleJob, staleDispatch.generation, 'replacement-token', Date.now());
      expect(replacement.status).toBe('claimed');
      if (replacement.status !== 'claimed') throw new Error('replacement did not claim');
      const replacementFile = path.join(root, 'replacement.mp4');
      await fs.writeFile(replacementFile, 'replacement');
      expect(selectArtifact(replacement.run, { jobId: staleJob, generation: staleDispatch.generation,
        producerToken: replacement.run.token, logicalKey: 'final_video', outcome: 'available',
        filePath: replacementFile, sha256: await hashFile(replacementFile), size: 11, fingerprint: 'replacement' })).toBe(true);
      expect(releaseRun(replacement.run)).toBe(true);
      await fs.writeFile(path.join(root, 'stale-release'), 'release');
      const staleResult = JSON.parse(await until(async () => (await fs.readFile(path.join(root, 'stale-result'), 'utf8')) || false));
      expect(staleResult).toEqual({ selected: false, completed: false });
      expect(readArtifactSelection(staleJob, 'final_video')).toMatchObject({ filePath: replacementFile, producerToken: 'replacement-token' });
      expect(getJob(staleJob)?.status).toBe('QUEUED');
    } finally { await stop(staleWorker); }
    process.stdout.write(`QueueEvents stalled=${stalls}; QueueEvents failed SQLITE_BUSY=${busyFailures}\n`);
  } catch (error) { throw new Error(`orchestrator integration failed:\n${log}`, { cause: error }); }
  finally { await stopWeb(web); await stop(worker); await events?.close(); closeDb?.(); try { compose('down', '-v', '--remove-orphans'); } finally { await fs.rm(root, { recursive: true, force: true }); } }
});

test('compatibility submissions await real BullMQ delivery behind an active worker', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lecture-wrapper-'));
  const project = `lc-wrapper-${randomUUID().replaceAll('-', '')}`;
  const port = String(await freePort());
  const redisUrl = `redis://127.0.0.1:${port}`;
  const compose = (...args: string[]) => execFileSync('docker', ['compose', '-p', project, '-f', 'compose.test.yaml', ...args],
    { env: { ...process.env, REDIS_TEST_PORT: port }, stdio: 'pipe' });
  const db = await import('../lib/db');
  const queues = await import('../lib/queue/queue');
  const { queueJobId } = await import('../lib/queue/dispatch');
  const { ProcessingOrchestrator } = await import('../lib/processing/orchestrator');
  const { createLectureWorker } = await import('../lib/queue/worker');
  let runtime: Awaited<ReturnType<typeof createLectureWorker>> | undefined;
  let queue: ReturnType<typeof queues.createLectureQueue> | undefined;
  let release!: () => void;
  let primary:unknown;
  const gate = new Promise<void>(resolve => { release = resolve; });
  db.closeDatabase();
  vi.stubEnv('DB_PATH', path.join(root, 'db.sqlite'));
  vi.stubEnv('JOBS_DATA_DIR', path.join(root, 'jobs'));
  vi.stubEnv('OUTPUTS_DIR', path.join(root, 'outputs'));
  try {
    compose('up', '-d', '--wait');
    queue = queues.createLectureQueue(redisUrl);
    vi.spyOn(queues, 'getLectureQueue').mockReturnValue(queue);
    const orch = new ProcessingOrchestrator();
    const inline = vi.spyOn(orch, 'processRun').mockRejectedValue(new Error('inline processing'));
    const entries: string[] = [];
    let active = 0;
    let peak = 0;
    const inputs = { slides: { name: 'deck.pdf', content: Buffer.from('fake processor input') }, lectureContext: {} };
    runtime = await createLectureWorker({ queue, redisUrl, processor: async run => {
      entries.push(run.jobId);
      active++;
      peak = Math.max(peak, active);
      try {
        await gate;
        expect(db.completeRun(run, { duration: 10, artifacts: ['final_video', 'scenes_manifest'].map(logicalKey => ({
          logicalKey, jobId: run.jobId, generation: run.generation, producerToken: run.token, outcome: 'available',
          filePath: path.join(root, logicalKey), fingerprint: 'fixture', sha256: 'fixture', size: 10,
        })) })).toBe(true);
      } finally { active--; }
    } });
    const blocker = await orch.startJob(inputs);
    await until(async () => entries.includes(blocker));
    const first = await orch.startJob(inputs);
    const second = await orch.prepareJob(inputs);
    await orch.resumeJob(second);
    for (const id of [first, second]) {
      const record = await queue.getJob(queueJobId({ jobId: id, generation: 1 }));
      expect(await record?.getState()).toBe('waiting');
      expect(db.getJob(id)?.runToken).toBeUndefined();
    }
    expect(entries).toEqual([blocker]);
    expect(await queue.getGlobalConcurrency()).toBe(1);
    release();
    await until(async () => [first, second].every(id => db.getJob(id)?.status === 'COMPLETED'));
    expect(entries).toEqual([blocker, first, second]);
    expect(peak).toBe(1);
    expect(inline).not.toHaveBeenCalled();
  } catch(error) { primary=error;throw error; }
  finally {
    const failures=await independentCleanup([
      ()=>release?.(),()=>runtime?.close(),()=>queue?.close(),()=>db.closeDatabase(),
      ()=>{vi.restoreAllMocks();vi.unstubAllEnvs();},()=>compose('down','-v','--remove-orphans'),
    ]);
    if(failures.length){
      await fs.writeFile(path.join(root,'cleanup-errors.json'),JSON.stringify(failures.map(String))).catch(error=>{failures.push(error);});
      if(!primary)throw new AggregateError(failures,'Fixture cleanup incomplete; retained '+root);
    }else await fs.rm(root,{recursive:true,force:true});
  }
});

test('actual standalone entrypoint preserves a renamed final package interruption and completes on restart',async()=>{
  const {startLocalApp,waitFor}=await import('./helpers/local-app');
  const {createHash}=await import('node:crypto');
  const app=await startLocalApp({start:false});
  try{
    await app.checkpoint.set('final_package');let worker=app.standalone();
    await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
    const id=execFileSync(process.execPath,['--import','tsx','tests/fixtures/launcher-checkpoint.ts','--seed'],{cwd:app.root,env:app.env,encoding:'utf8'}).trim();
    const reached=await app.checkpoint.reached();expect(reached.key).toBe('final_package');
    const before=app.read("SELECT logical_key,file_path,sha256 FROM selected_artifacts WHERE job_id=? AND outcome='available' ORDER BY logical_key",id);
    expect(before.some(row=>row.logical_key==='final_video')).toBe(false);
    worker.child.kill('SIGINT');expect((await worker.exit).code).toBe(0);
    const dispatch=(await app.queue.getJob('lecture-'+id+'-g1'))!;
    expect(await dispatch.getState()).toBe('waiting');expect(dispatch.attemptsMade).toBe(0);
    expect(app.read('SELECT status,queue_generation,retry_count FROM jobs WHERE id=?',id)[0]).toEqual({status:'QUEUED',queue_generation:1,retry_count:0});
    await app.checkpoint.release();worker=app.standalone();
    await waitFor(()=>app.read('SELECT status FROM jobs WHERE id=?',id)[0]?.status,status=>status==='COMPLETED',180000);
    const after=app.read("SELECT logical_key,file_path,sha256 FROM selected_artifacts WHERE job_id=? AND outcome='available' ORDER BY logical_key",id);
    for(const selected of before){expect(after).toContainEqual(selected);expect(createHash('sha256').update(await fs.readFile(String(selected.file_path))).digest('hex')).toBe(selected.sha256);}
    const video=String(after.find(row=>row.logical_key==='final_video')?.file_path);expect(video.startsWith(path.join(app.root,'public/outputs'))).toBe(true);
    execFileSync('ffmpeg',['-v','error','-xerror','-i',video,'-map','0:v:0','-map','0:a:0','-f','null','-'],{stdio:'pipe'});
    worker.child.kill('SIGINT');expect((await worker.exit).code).toBe(0);
  }finally{await app.dispose();}
});

test('actual standalone entrypoint keeps captured subprocess output and raw provider errors private',async()=>{
  const {startLocalApp,waitFor}=await import('./helpers/local-app');
  const app=await startLocalApp({start:false});
  try{
    await fs.writeFile(path.join(app.root,'model-control'),'error-canary');const worker=app.standalone();
    await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
    const id=execFileSync(process.execPath,['--import','tsx','tests/fixtures/launcher-checkpoint.ts','--seed'],{cwd:app.root,env:app.env,encoding:'utf8'}).trim();
    await waitFor(()=>app.read('SELECT status FROM jobs WHERE id=?',id)[0]?.status,status=>status==='FAILED',90000);
    const row=app.read('SELECT error_message,retry_count,queue_generation FROM jobs WHERE id=?',id)[0];
    expect(row).toMatchObject({retry_count:1,queue_generation:1});
    const reached=(await fs.readFile(path.join(app.root,'raw-canary-reached.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));expect(reached.map(row=>row.attempt)).toEqual([1,2,3]);
    expect(String(row.error_message)+worker.logs).not.toMatch(/PRIVATE_(?:PROVIDER|CREDENTIAL|LECTURE|STDOUT|STDERR)_CANARY|private\.invalid/);
    const dispatch=(await app.queue.getJob('lecture-'+id+'-g1'))!;expect(dispatch.attemptsMade).toBe(3);expect(await dispatch.getState()).toBe('failed');
    worker.child.kill('SIGINT');expect((await worker.exit).code).toBe(0);
  }finally{await app.dispose();}
});
