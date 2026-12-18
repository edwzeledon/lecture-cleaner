import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import Redis from 'ioredis';
import { Queue } from 'bullmq';
import { createLectureQueue, producerConnectionOptions } from '../lib/queue/queue';
import { enqueueDispatch, queueJobId } from '../lib/queue/dispatch';
import { ProcessingOrchestrator } from '../lib/processing/orchestrator';
import { claimRun, safeRun, closeDatabase, getJob, markInputsReady, type Dispatch } from '../lib/db';
import { cleanupWorkerFixture, createWorkerFixture, createWorkerObservation } from './helpers/worker-fixture-cleanup';
import { withFailureSnapshot } from './helpers/failure-snapshot';
import { captureReadinessStopFailure } from './helpers/readiness-stop-evidence';
import { independentCleanup } from './helpers/independent-cleanup';
import { redisQuitPeer } from './helpers/redis-quit-peer';

const container = 'lc-stop-' + randomUUID();
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
let port: string, root: string, index = 0, owned = false, ownedRedisId:string;
let queue: ReturnType<typeof createLectureQueue>;
let child: ChildProcess | undefined;
let output = {text:'',chunks:[] as Buffer[]}, messages: string[] = [], rawMessages:unknown[]=[];
let fixture:ReturnType<typeof createWorkerFixture>;
const python = process.env.PYTHON || path.resolve('.venv/bin/python3');
const file = (name: string) => path.join(root, name);
const poll = (fn: () => unknown, timeout = 15000) => expect.poll(fn, { timeout, interval: 30 });
beforeAll(() => {
  ownedRedisId=docker('run', '-d', '--rm', '--name', container, '-p', '127.0.0.1::6379', 'redis:7-alpine', 'redis-server', '--databases', '64');
  owned = true; port = docker('port', container, '6379/tcp').split(':').at(-1)!;
});
afterAll(async() => { if (owned) {
  const failures=await independentCleanup([
    ()=>{const row=JSON.parse(execFileSync('docker',['inspect',ownedRedisId],{encoding:'utf8',timeout:750}))[0];if(row.Id!==ownedRedisId)throw Error('Redis identity changed');if(row.State.Paused)execFileSync('docker',['unpause',ownedRedisId],{timeout:2500});},
    ()=>execFileSync('docker',['stop','-t','0',ownedRedisId],{timeout:5000}),
  ]);if(failures.length)throw new AggregateError(failures,'Owned Redis fixture cleanup incomplete');
} });
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-worker-stop-'));
  fixture=createWorkerFixture(root);
  ({output,messages,rawMessages}=fixture);
  vi.stubEnv('JOBS_DATA_DIR', file('jobs'));
  vi.stubEnv('OUTPUTS_DIR', file('outputs'));
  vi.stubEnv('DB_PATH', file('db.sqlite'));
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:' + port + '/' + ++index);
  queue = createLectureQueue();
  const client = await queue.waitUntilReady();
  docker('exec', container, 'redis-cli', '-n', String(index), 'SET', 'fixture:db', String(index));
  expect(await client.get('fixture:db')).toBe(String(index));
  execFileSync(python, ['-c', "from PIL import Image; import sys; a=Image.new('RGB',(320,180),'white'); a.save(sys.argv[1],save_all=True,append_images=[a]); a.save(sys.argv[2])", file('slides.pdf'), file('fixture.png')]);
  // Interpose only on the real inspector's final observation for the registered
  // fixture group. All actual verification and signaling still use its OS checks.
  await fs.writeFile(file('python'), `#!/bin/sh
if [ "$4" = scan ] && [ -f "$RECOVERY_TEST_ROOT/hold-scan" ] && [ "$7" = "$(cat "$RECOVERY_TEST_ROOT/hold-scan")" ]; then
  result=$("$FIXTURE_PYTHON" "$@") || exit $?
  if [ "$result" = '"absent"' ]; then
    touch "$RECOVERY_TEST_ROOT/scanning"
    while [ -f "$RECOVERY_TEST_ROOT/hold-scan" ]; do sleep 0.02; done
  fi
  echo "$result"
  exit 0
fi
exec "$FIXTURE_PYTHON" "$@"
`, { mode: 0o755 });
});
afterEach(async () => {
  const owner=fixture,ownedQueue=queue;
  try {await cleanupWorkerFixture({root:owner.root,python,guards:owner.guards,child,closeQueue:()=>ownedQueue.close(),closeDatabase,restoreEnvironment:()=>vi.unstubAllEnvs()});}
  finally {child=undefined;}
});

function launch(extra: Record<string, string> = {}) {
  const observation=createWorkerObservation();({output,messages,rawMessages}=observation);
  child = fork('scripts/worker.ts', [], { execArgv: ['--import', 'tsx', ...(existsSync(file('broker-fault')) ? ['--import', './tests/fixtures/worker-broker-faults.mjs'] : [])], silent: true, env: {
    PATH: process.env.PATH, HOME: root, NODE_ENV: 'test', DB_PATH: file('db.sqlite'), REDIS_URL: process.env.REDIS_URL,
    JOBS_DATA_DIR: file('jobs'), OUTPUTS_DIR: file('outputs'), RECOVERY_TEST_ROOT: root,
    LC_FOUNDATION_FIXTURE: path.basename(root), FIXTURE_PYTHON: python, PYTHON: file('python'), LECTURE_TEST_ADAPTER: 'frozen', LECTURE_WORKER_START_PAUSED: '1',
    ...extra,
  }});
  child.stdout!.on('data', observation.capture);
  child.stderr!.on('data', observation.capture);
  const owner=fixture,worker=child,mailbox=messages;
  const receive=owner.listen(guardId=>{
    if(worker.connected)worker.send({protocol:1,type:'guard-registered',guardId});
  },type=>mailbox.push(type));
  worker.on('message',raw=>{observation.observe(raw);receive(raw);});

}
function send(type: string, fields = {}) { child!.send({protocol: 1, type, ...fields}); }
async function ready(extra?: Record<string, string>) {
  launch(extra);
  await poll(() => messages.includes('worker-ready'), 4000).toBe(true);
}
async function dispatch() {
  const id = await new ProcessingOrchestrator().prepareJob({ slides: { name: 'slides.pdf',
    content: await fs.readFile(file('slides.pdf')) }, lectureContext: {} });
  const d = markInputsReady(id, getJob(id)!);
  await enqueueDispatch(d, queue);
  return d;
}
async function snapshot(d: Dispatch) {
  const job = (await queue.getJob(queueJobId(d)))!;
  return { id: job.id, state: await job.getState(), attemptsMade: job.attemptsMade, generation: job.data.generation,
    status: getJob(d.jobId)?.status, token: getJob(d.jobId)?.runToken };
}
async function stopped() {
  await poll(() => child!.exitCode).toBe(0);
  expect(messages).toContain('worker-stopped');
}
it('keeps Redis attempts and dispatch identity across four stops and acknowledges a committed completion during stop', async () => {
  await ready();
  const d = await dispatch(), before = await snapshot(d);
  await fs.writeFile(file('model-control'), 'hold');
  for (let cycle = 0; cycle < 4; cycle++) {
    if (cycle) await ready();
    expect((await snapshot(d)).state).toBe('waiting');
    send('worker-start');
    await poll(() => existsSync(file('model-reached'))).toBe(true);
    expect(JSON.parse(await fs.readFile(file('model-reached'), 'utf8'))).toMatchObject({ attempt: 1, generation: 1 });
    send('worker-stop', {budgetMs: 10000}); await stopped();
    const after = await snapshot(d);
    expect(after).toMatchObject({id: before.id, state: 'waiting', attemptsMade: 0, status: 'QUEUED'});
    expect(getJob(d.jobId)?.currentStep).toBe('Stopped; waiting for restart');
    await fs.rm(file('model-reached'));
  }
  const afterFourStops = await snapshot(d);
  expect(afterFourStops.attemptsMade).toBe(before.attemptsMade);
  expect(afterFourStops.generation).toBe(before.generation);
  await fs.rm(file('model-control')); await fs.writeFile(file('stop-at-commit'), '');
  await ready(); send('worker-start'); await poll(() => messages.includes('worker-stopped'), 120000).toBe(true);
  await stopped(); expect(await snapshot(d)).toMatchObject({state:'completed', status:'COMPLETED', attemptsMade:1});
});
it('counts each of three model deadlines once and admits a subsequent job', async () => {
  await ready({ LECTURE_TIMEOUT_MODEL_MS: '500' }); await fs.writeFile(file('model-control'), 'hold');
  const d = await dispatch(); send('worker-start');
  for (const attemptsMade of [1, 2, 3]) {
    await poll(async () => (await snapshot(d)).attemptsMade, 25000).toBe(attemptsMade);
  }
  const afterThreeTimeouts = await snapshot(d);
  expect(afterThreeTimeouts.status).toBe('FAILED');
  expect(afterThreeTimeouts.attemptsMade).toBe(3);
  const next = await dispatch(); await poll(() => getJob(next.jobId)?.runToken).toBeTruthy();
  send('worker-stop', { budgetMs: 10000 }); await stopped();
});
it.each(['guard-death', 'shutdown-guard-death', 'self-escalation', 'unknown'] as const)(
  'holds broker and owner through the real host termination barrier for %s', async mode => {
    await ready({ LECTURE_TIMEOUT_SHUTDOWN_MS: mode === 'unknown' ? '700' : '15000' });
    await fs.writeFile(file('model-control'), 'guard');
    const d = await dispatch(), next = await dispatch(); send('worker-start');
    await poll(() => existsSync(file('descendant'))).toBe(true);
    const [id] = fixture.guards.values();
    expect(id).toBeDefined();
    const before = await snapshot(d);
    await fs.writeFile(file('hold-scan'), id.guardId);
    const stop = mode === 'shutdown-guard-death' || mode === 'self-escalation';
    if (stop) send('worker-stop', { budgetMs: 14000 });
    if (mode === 'shutdown-guard-death') await poll(() => existsSync(file('leader-term'))).toBe(true);
    if (mode !== 'self-escalation') {
      const matched = execFileSync(python, ['-I', '-S', 'tests/fixtures/signal-foundation-fixture.py',
        String(id.pid), 'SIGKILL'], { env: {...process.env, LC_FOUNDATION_FIXTURE: path.basename(root)}, encoding: 'utf8' });
      expect(matched.trim()).toBe('matched');
    }
    await poll(() => existsSync(file('scanning'))).toBe(true);
    expect(await snapshot(d)).toMatchObject({ state:'active', attemptsMade:0, token:before.token });
    expect(before.token).toBeTruthy();
    expect(getJob(next.jobId)?.runToken).toBeUndefined();
    expect(messages).not.toContain('worker-stopped');
    expect(fixture.guards.has(id.guardId)).toBe(true);
    if (mode === 'unknown') {
      await poll(() => child!.exitCode, 6000).toBe(1);
      expect(await snapshot(d)).toMatchObject({state:'active', attemptsMade:0, token:before.token});
      expect(messages).not.toContain('worker-stopped'); expect(fixture.guards.has(id.guardId)).toBe(true);
      expect(output.text).toContain('"service":"worker","code":"cleanup-uncertain"');
      return;
    }
    await fs.rm(file('hold-scan'));
    if (stop) {
      await stopped(); expect(await snapshot(d)).toMatchObject({state:'waiting', attemptsMade:0});
      expect(getJob(next.jobId)?.runToken).toBeUndefined();
    } else {
      await poll(async () => (await snapshot(d)).attemptsMade).toBe(1);
      await poll(() => getJob(next.jobId)?.runToken).toBeTruthy();
      send('worker-stop', {budgetMs: 14000}); await stopped();
    }
    expect(fixture.guards.has(id.guardId)).toBe(false);
  });
it.each([{NODE_ENV:'production', LECTURE_TEST_ADAPTER:'frozen'}, {NODE_ENV:'test', LECTURE_TEST_ADAPTER:'./private-DO-NOT-LOG'}])(
  'rejects an unauthorized adapter before readiness', async overrides => {
    launch(overrides); await poll(() => child!.exitCode, 4000).toBe(1);
    expect(messages).not.toContain('worker-ready'); expect(output.text).not.toContain('private-DO-NOT-LOG');
  });
it('preserves the nonterminal dispatch when Redis stops answering during shutdown', async () => {
  await ready(); await fs.writeFile(file('model-control'), 'hold');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  docker('pause', container);
  try {
    send('worker-stop', { budgetMs: 900 });
    await poll(() => child!.exitCode, 5000).toBe(1);
    expect(messages).not.toContain('worker-stopped');
    expect(getJob(d.jobId)).toMatchObject({status:'QUEUED', runToken:undefined, retryCount:0, queueGeneration:1});
  } finally { docker('unpause', container); }
  const after = await snapshot(d);
  // A sent Redis script can still commit after the client disconnects.
  expect(['active','waiting']).toContain(after.state);
  expect(after.attemptsMade).toBe(0);
});
it('drains a parent-controlled worker after its IPC channel disconnects', async () => {
  await ready(); await fs.writeFile(file('model-control'), 'hold');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  child!.disconnect(); await poll(() => child!.exitCode).toBe(0);
  expect(await snapshot(d)).toMatchObject({state:'waiting', status:'QUEUED', attemptsMade:0});
});
it('can be stopped during a Redis readiness wait', async () => {
  let primary:unknown,stage='pause',evidence:string|undefined;
  try {
    await withFailureSnapshot(async()=>{
      try{
      execFileSync('docker',['pause',ownedRedisId],{timeout:2500});stage='startup-observation';
      launch();
      await poll(() => output.text.includes('"operation":"startup"')).toBe(true);
      stage='stop-result';send('worker-stop', {budgetMs: 4000});
      await stopped();
      stage='no-ready';expect(messages).not.toContain('worker-ready');
      expect(fixture.guards.size).toBe(0);
      expect(existsSync(file('db.sqlite'))).toBe(false);
      expect(output.text).not.toMatch(/Unhandled error event|Emitted 'error' event|Stream isn't writeable/);
      }catch(error){primary=error;throw error;}
    },async()=>{
      evidence=await captureReadinessStopFailure({root,dbPath:file('db.sqlite'),logs:Buffer.concat(output.chunks),messages:[...rawMessages],snapshot:{stage,sourceHead:process.env.LECTURE_TEST_SOURCE_HEAD,child:{pid:child?.pid,exitCode:child?.exitCode,signalCode:child?.signalCode,connected:child?.connected},guards:[...fixture.guards.values()],ownedRedisId,container,port},error:primary,inspectRedis(){
        const row=JSON.parse(execFileSync('docker',['inspect',ownedRedisId],{encoding:'utf8',timeout:750,maxBuffer:1024*1024}))[0];
        if(row.Id!==ownedRedisId||row.Name!=='/'+container)throw Error('Redis ownership changed');return row;
      }});console.info('Readiness-stop evidence '+evidence);
    },async error=>{console.error('Readiness-stop capture error',String(error));});
  }catch(error){primary=error;throw error;}
  finally{
    try{execFileSync('docker',['unpause',ownedRedisId],{timeout:2500});}
    catch(error){if(evidence)await fs.appendFile(path.join(evidence,'cleanup-errors.log'),String(error)+'\n').catch(()=>{});if(!primary)throw error;}
  }
});

it('joins the owned ready producer through QUIT and can reopen the same Redis database', async () => {
  const connection=queue.opts.connection;
  if(!(connection instanceof Redis))throw Error('Producer connection is not owned');
  const legacy=new Queue('lectures',{connection:producerConnectionOptions(process.env.REDIS_URL)});
  legacy.on('error',()=>{});
  try{
    const legacyOptions=(await legacy.waitUntilReady()).options;
    expect(connection.options).toEqual({...legacyOptions,retryStrategy:expect.any(Function)});
    for(const attempt of [1,2,3,4,5,7,9,10,20,30]){
      expect(connection.options.retryStrategy?.(attempt)).toBe(legacyOptions.retryStrategy?.(attempt));
    }
  }finally{await legacy.close();}
  const id=Number(await connection.client('ID'));
  let ended=false;connection.once('end',()=>{ended=true;});
  const quit=vi.spyOn(connection,'quit');
  const first=queue.close(),second=queue.close();
  expect(first).toBe(second);
  await first;
  expect(ended).toBe(true);expect(connection.status).toBe('end');expect(quit).toHaveBeenCalledTimes(1);
  const clients=docker('exec',container,'redis-cli','CLIENT','LIST').split('\n');
  expect(clients.some(line=>line.startsWith('id='+id+' '))).toBe(false);
  const reopened=createLectureQueue();
  try{
    await reopened.waitUntilReady();
    const nextConnection=reopened.opts.connection;
    if(!(nextConnection instanceof Redis))throw Error('Reopened producer connection is not owned');
    expect(await nextConnection.get('fixture:db')).toBe(String(index));
    expect(Number(await nextConnection.client('ID'))).not.toBe(id);
  }finally{await reopened.close();}
});

it('keeps a replacement SQLite claim untouched when the stale delivery returns to waiting', async () => {
  await ready(); await fs.writeFile(file('model-control'), 'hold');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  safeRun('UPDATE jobs SET lease_until_ms=@expired WHERE id=@id', {expired:Date.now()-1, id:d.jobId});
  expect(claimRun(d.jobId, 1, 'replacement', Date.now()).status).toBe('claimed');
  const before = getJob(d.jobId);
  child!.kill('SIGTERM'); await stopped();
  expect(getJob(d.jobId)).toEqual(before);
  expect(await snapshot(d)).toMatchObject({state:'waiting', attemptsMade:0, token:'replacement'});
});
it('starts standalone intake after readiness and drains on SIGINT', async () => {
  await fs.writeFile(file('model-control'), 'hold');
  launch({LECTURE_WORKER_START_PAUSED: '0'});
  await poll(() => output.text.includes('[worker] ready')).toBe(true);
  const d = await dispatch();
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  child!.kill('SIGINT');
  await poll(() => child!.exitCode).toBe(0);
  expect(await snapshot(d)).toMatchObject({state:'waiting', attemptsMade:0});
  expect(messages).not.toContain('worker-ready');
});
it('forces a blocked drain on a second signal without acknowledging the delivery', async () => {
  await ready(); await fs.writeFile(file('model-control'), 'guard');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('descendant'))).toBe(true);
  const [identity] = fixture.guards.values();
  await fs.writeFile(file('hold-scan'), identity.guardId);
  const before = await snapshot(d);
  child!.kill('SIGTERM'); await poll(() => existsSync(file('scanning'))).toBe(true);
  child!.kill('SIGINT'); await poll(() => child!.exitCode, 1500).toBe(1);
  expect(await snapshot(d)).toMatchObject({state:'active', attemptsMade:0, token:before.token});
  expect(messages).not.toContain('worker-stopped');
  expect(fixture.guards.has(identity.guardId)).toBe(true);
});

it('counts a model timeout already in guard cleanup when shutdown arrives', async () => {
  await ready({LECTURE_TIMEOUT_MODEL_MS: '1200'}); await fs.writeFile(file('model-control'), 'guard');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('leader-term'))).toBe(true);
  expect((await snapshot(d)).attemptsMade).toBe(0);
  send('worker-stop', {budgetMs:12000});
  await stopped();
  expect(await snapshot(d)).toMatchObject({state:'delayed', attemptsMade:1, status:'QUEUED'});
  expect(getJob(d.jobId)?.currentStep).toBe('Queued for retry');
});
it('leaves an active delivery with a missing queue lock for stalled recovery', async () => {
  await ready(); await fs.writeFile(file('model-control'), 'hold');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  const client = await queue.client;
  expect(await client.del(queue.toKey(queueJobId(d) + ':lock'))).toBe(1);
  send('worker-stop', {budgetMs:10000}); await stopped();
  expect(await snapshot(d)).toMatchObject({state:'active', attemptsMade:0, status:'QUEUED', token:undefined});
});


it.each([0, 2])('preserves %i previous attempts when a competing SQLite writer blocks stop', async previous => {
  const d = await dispatch();
  await fs.writeFile(file('model-control'), 'hold');
  const client = await queue.client;
  const key = queue.toKey(queueJobId(d));
  const attempts = async () => Number(await client.hget(key, 'atm') ?? 0);
  if (previous) {
    await ready({LECTURE_TIMEOUT_MODEL_MS:'300'}); send('worker-start');
    await poll(attempts, 25000).toBe(previous);
    send('worker-stop', {budgetMs:10000}); await stopped();
    await fs.rm(file('model-reached'), {force:true});
  }
  await ready(); send('worker-start');
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  expect(await attempts()).toBe(previous);
  const next = await dispatch();
  const before = getJob(d.jobId)!;
  expect(before.runToken).toBeTruthy();
  const writer = new Database(file('db.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    send('worker-stop', {budgetMs:7000});
    // Observe the bug promptly even on the final attempt, when the failed-event
    // handler could also be waiting for this writer.
    await poll(async () => child!.exitCode !== null || await attempts() !== previous, 12000).toBe(true);
    expect(await attempts()).toBe(previous);
    expect(child!.exitCode).toBe(1);
    expect(messages).not.toContain('worker-stopped');
    expect(await snapshot(d)).toMatchObject({state:'active', token:before.runToken, status:before.status});
    expect(getJob(d.jobId)).toEqual(before);
    expect(getJob(next.jobId)?.runToken).toBeUndefined();
    expect(output.text).not.toMatch(/SQLITE_BUSY|SqliteError|Database error:|database is locked/);
  } finally { if (writer.inTransaction) writer.exec('ROLLBACK'); writer.close(); }
});
it('preserves the dispatch on an indeterminate SQLite completion recheck', async () => {
  await fs.writeFile(file('broker-fault'), 'read');
  await ready(); await fs.writeFile(file('model-control'), 'hold');
  const d = await dispatch(); send('worker-start');
  await poll(() => existsSync(file('model-reached'))).toBe(true);
  const before = getJob(d.jobId);
  await fs.writeFile(file('break-authority-read'), '');
  send('worker-stop', {budgetMs:900});
  await poll(() => child!.exitCode !== null).toBe(true);
  expect(await snapshot(d)).toMatchObject({state:'active', token:before!.runToken, attemptsMade:0});
  expect(child!.exitCode).toBe(1);
  expect(messages).not.toContain('worker-stopped');
  expect(output.text).not.toContain('private-settlement-read');
});
it.each(['release','withhold'])('joins a retired producer close on startup failure (%s)', async mode => {
  await fs.writeFile(file('broker-fault'), 'init');
  launch({LECTURE_TIMEOUT_SHUTDOWN_MS:'1200'});
  await poll(() => existsSync(file('producer-closing'))).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(messages).not.toContain('worker-stopped');
  expect(messages).not.toContain('worker-ready');
  if (mode === 'release') await fs.writeFile(file('release-close'), '');
  await poll(() => child!.exitCode, 3000).toBe(1);
  expect(existsSync(file('producer-closed'))).toBe(mode === 'release');
  expect(messages.includes('worker-stopped')).toBe(mode === 'release');
  expect(output.text).not.toContain('private-init-failure');
});
it('closes the service after a rejected intake loop and survives a transient error event', async () => {
  await fs.writeFile(file('broker-fault'), 'run');
  await ready(); send('worker-start');
  await poll(() => existsSync(file('transient-event'))).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(existsSync(file('producer-closing'))).toBe(false);
  expect(child!.exitCode).toBeNull();
  await fs.writeFile(file('reject-run'), '');
  await poll(() => child!.exitCode, 2500).toBe(1);
  expect(existsSync(file('producer-closed'))).toBe(true);
  expect(existsSync(file('database-closed'))).toBe(true);
  expect(output.text).not.toMatch(/private-intake-failure|private-transient-event/);
});

it.each(['within', 'late'])('shares the first startup teardown deadline across both closes (%s)', async timing => {
  await fs.writeFile(file('broker-fault'), 'startup-' + timing);
  launch({LECTURE_TIMEOUT_SHUTDOWN_MS:'1000'});
  await poll(() => child!.exitCode, 4000).toBe(1);
  const times = JSON.parse(await fs.readFile(file('teardown-times'), 'utf8'));
  console.info('Startup teardown timings (ms)', timing, times);
  expect(times.workerClosed).toBeGreaterThanOrEqual(640);
  expect(messages).not.toContain('worker-ready');
  expect(messages.includes('worker-stopped')).toBe(timing === 'within');
  if (timing === 'late') {
    expect(times.producerClosed).toBeUndefined();
    expect(times.exit).toBeGreaterThanOrEqual(980);
    expect(times.exit).toBeLessThan(1250); // scheduling tolerance is below the 1400-ms producer release
  } else {
    expect(times.producerClosed).toBeGreaterThanOrEqual(790);
    expect(times.exit).toBeLessThan(1000);
  }
});


it('acknowledges a ready worker stop when its real Redis peer closes during QUIT without a reply',async()=>{
  const peer=await redisQuitPeer('peer-close',{host:'127.0.0.1',port:Number(port)});
  try{
    launch({REDIS_URL:'redis://127.0.0.1:'+peer.port+'/'+index});
    await poll(()=>messages.includes('worker-ready')).toBe(true);
    const started=performance.now();send('worker-stop',{budgetMs:4000});await stopped();
    expect(performance.now()-started).toBeLessThan(4000);
    expect(messages.filter(type=>type==='worker-stopped')).toHaveLength(1);
    expect(fixture.guards.size).toBe(0);
    expect(peer.commands.some(args=>args[0].toLowerCase()==='quit')).toBe(true);
    expect(output.text).not.toContain('Producer connection close failed');
  }finally{await peer.close();}
});
