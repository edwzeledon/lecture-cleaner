import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { spawn, execFileSync, fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createCommandHost, createGuardRegistry } from '../lib/processing/command-host';
import { runCommand } from '../lib/processing/subprocess';
import * as groups from '../lib/processing/process-group';
import { createOperationContext, runOperation } from '../lib/processing/operation';
import { GuardFailureError, OperationTimeoutError, OutputLimitError, ShutdownError } from '../lib/processing/errors';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../lib/processing/command-types';

const fixture = 'tests/fixtures/stubborn-process.ts';
const args = (root: string, mode = 'stay')  => ['-c','exec "$@" >/dev/null 2>&1','fixture',process.execPath,'--disable-warning=ExperimentalWarning' , '--experimental-strip-types', fixture, root, mode];
const ctx = () => createOperationContext({ emit() {} });
const roots: string[] = [];
const owned = new Set<number>();
const root = () => { const dir = mkdtempSync(path.join(tmpdir(), 'lc-guard-')); roots.push(dir); return dir; };
const file = (dir: string, name: string) => readFileSync(path.join(dir, name), 'utf8');
async function until<T>(read: () => T | false, limit = 12000): Promise<T> {
  const end = performance.now() + limit;
  while (performance.now() < end) { const val = read(); if (val !== false) return val; await sleep(25); }
  throw new Error('Fixture observation timed out.');
}
const waitFile = (dir: string, name: string) => until(() => existsSync(path.join(dir, name)) && file(dir, name) || false);
async function pidFile(dir: string, name: string) { const pid = Number(await waitFile(dir, name)); owned.add(pid); return pid; }
function status(pid: number) {
  if (process.platform === 'linux') {
    try { return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1)![0]; }
    catch (error) { if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return ''; throw error; }
  }
  try { return execFileSync('/bin/ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim()[0] ?? ''; }
  catch (error) { if ((error as { status?: number }).status === 1) return ''; throw error; }
}
const live = (pid: number) => !['', 'Z', 'X'].includes(status(pid));

test.skipIf(process.platform !== 'linux')('procfs observer treats ESRCH as exited and preserves inspection failures', () => {
  const read = vi.spyOn(fs, 'readFileSync');
  for (const code of ['ESRCH', 'ENOENT']) {
    read.mockImplementationOnce(() => { throw Object.assign(new Error('exited'), { code }); });
    expect(live(123)).toBe(false);
  }
  for (const code of ['EPERM', 'EIO']) {
    const error = Object.assign(new Error('inspection failed'), { code });
    read.mockImplementationOnce(() => { throw error; });
    expect(() => live(123)).toThrow(error);
  }
});

const realPython = process.env.PYTHON || 'python3';
beforeEach(() => { vi.stubEnv('LC_FOUNDATION_FIXTURE', randomUUID()); });
function kill(pid: number, signal = 'SIGKILL') {
  return execFileSync(realPython, ['-I','-S','tests/fixtures/signal-foundation-fixture.py',String(pid),signal], { timeout:2500, encoding:'utf8' }).trim();
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of owned) if (live(pid)) kill(pid);
  owned.clear();
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('complete overflow and newline-free flood reject after cleanup', async () => {
  const cleaned: WorkloadCleanupEvidence[] = [];
  const host = createCommandHost({ onWorkloadCleaned(_, data) { cleaned.push(data); } });
  for (const stdout of [undefined, { mode: 'lines' as const, onLine() { throw new Error('unexpected partial line'); } }]) {
    await expect(host.run(process.execPath, ['-e', "process.stdout.write('x'.repeat(1100000))"], ctx(), { stdout })).rejects.toBeInstanceOf(OutputLimitError);
  }
  expect(cleaned.map(x => [x.workload, x.guard])).toEqual([['terminated','reaped'],['terminated','reaped']]);
});

test('stderr is a bounded tail and complete stdout accepts a larger finite limit', async () => {
  const data = await runCommand(process.execPath, ['-e', "process.stdout.write('x'.repeat(1048580)); process.stderr.write('0123456789')"], ctx(),
    { stdout: { mode: 'complete', limitBytes: 1048580 }, stderrTailBytes: 4 });
  expect(data.stdout.length).toBe(1048580);
  expect([data.stderr, data.stderrTruncated]).toEqual(['6789', true]);
  await expect(runCommand(process.execPath, [], ctx(), { stdout: { mode: 'complete', limitBytes: Infinity } })).rejects.toThrow();
});

test('line mode decodes split UTF-8, CRLF and trailing partial line incrementally', async () => {
  const lines: string[] = [];
  const data = await runCommand(process.execPath, ['-e', "process.stdout.write(Buffer.from([0xe2]));setTimeout(()=>process.stdout.write(Buffer.from([0x82,0xac,13,10,98])),30)"], ctx(),
    { stdout: { mode: 'lines', maxLineBytes: 4, onLine(line) { lines.push(line); } } });
  expect(lines).toEqual(['€', 'b']);
  expect(data.stdout).toBe('');
});

test('callback failure and nonzero/spawn errors never expose raw payload or diagnostics', async () => {
  const sentinel = 'PRIVATE_lecture_marker';
  const cases = [
    runCommand(process.execPath, ['-e', "console.log('hi');setInterval(()=>{},10000)"], ctx(), { stdout: { mode:'lines', onLine() { throw Error(sentinel); } } }),
    runCommand(process.execPath, ['-e', "console.error('PRIVATE_lecture_marker');process.exit(3)"], ctx()),
    runCommand('/does/not/exist/' + sentinel, [], ctx()),
  ];
  const outcomes = await Promise.allSettled(cases);
  for (const outcome of outcomes) {
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(String(outcome.reason)).not.toContain(sentinel);
  }
  expect((outcomes[2] as PromiseRejectedResult).reason.code).toBe('ENOENT');
});

test('prior interruption and sealed admission never spawn', async () => {
  const register = vi.fn(async () => {});
  const host = createCommandHost({ registerGuard: register });
  const abort = new AbortController(); const reason = new ShutdownError(); abort.abort(reason);
  await expect(host.run(process.execPath, [], createOperationContext({ signal: abort.signal }))).rejects.toBe(reason);
  await host.drain();
  await expect(host.run(process.execPath, [], ctx())).rejects.toThrow();
  expect(register).not.toHaveBeenCalled();
});

test('guard crash cannot release nested scope or admit retry before evidence and direct-child reaping', async () => {
  const dir = root(); let identity!: GuardIdentity; let release!: () => void;
  const hold = new Promise<void>(r => { release = r; }); const events: string[] = [];
  const childEvents: string[] = [];
  const spawning = channel('child_process');
  const observe = (event: unknown) => {
    const child = (event as {process:ChildProcess}).process;
    child.once('exit', () => { if (child.pid === identity?.pid) childEvents.push('exit'); });
    child.once('close', () => {
      if (child.pid === identity?.pid && child.stdout?.destroyed && child.stderr?.destroyed && !child.connected) childEvents.push('close');
    });
  };
  spawning.subscribe(observe);
  const recover = groups.recoverGuard;
  vi.spyOn(groups, 'recoverGuard').mockImplementation(async (...params) => {
    events.push('observing'); await hold; return recover(...params);
  });
  const host = createCommandHost({ registerGuard: async id => { identity = id; owned.add(id.pid); spawning.unsubscribe(observe); },
    onWorkloadCleaned(_, evidence) { expect(evidence.guard).toBe('reaped'); events.push('retired'); } });
  const scope = createOperationContext({ commandHost: host, emit() {} });
  const outcome = runOperation(scope, 'scene-render', inner => runOperation(inner, 'probe', nested =>
    runCommand('/bin/sh', args(dir), nested))).catch(e => { events.push('retry'); return e; });
  const leader = await pidFile(dir, 'leader'); const descendant = await pidFile(dir, 'descendant');
  kill(identity.pid);
  await until(() => status(identity.pid) === '' && events.includes('observing') && childEvents.includes('close'));
  const drain = host.drain().then(() => events.push('drained'));
  expect(childEvents).toEqual(['exit', 'close']);
  expect(live(leader) && live(descendant)).toBe(true); expect(events).toEqual(['observing']);
  release();
  expect(await outcome).toBeInstanceOf(GuardFailureError);
  await drain;
  expect(events.filter(s => s === 'retry')).toHaveLength(1);
  expect(events.indexOf('retired')).toBeLessThan(events.indexOf('retry'));
  expect([live(leader), live(descendant), status(identity.pid)]).toEqual([false,false,'']);
});

test('self-group KILL drains without final guard acknowledgement and preserves shutdown cause', async () => {
  const dir = root(); let guard!: GuardIdentity; const abort = new AbortController();
  const reason = new ShutdownError(); const cleaned: WorkloadCleanupEvidence[] = [];
  const original = groups.recoverGuard;
  let release!: () => void; const hold = new Promise<void>(r => { release = r; });
  vi.spyOn(groups, 'recoverGuard').mockImplementation(async (...params) => { await hold; return original(...params); });
  const host = createCommandHost({ registerGuard: async id => { guard=id; owned.add(id.pid); }, onWorkloadCleaned(_, data) { cleaned.push(data); } });
  const operation = host.run('/bin/sh', args(dir), createOperationContext({ signal:abort.signal })).catch(e => e);
  const leader = await pidFile(dir, 'leader'); const descendant = await pidFile(dir, 'descendant');
  const start = performance.now(); abort.abort(reason);
  await waitFile(dir, 'descendant-term'); await until(() => status(guard.pid) === '' && !live(leader) && !live(descendant));
  expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
  expect(cleaned).toEqual([]); release();
  expect(await operation).toBe(reason);
  expect(cleaned[0]).toEqual({ guardId: guard.guardId, guard:'reaped', workload:'terminated' });
});

test('forceStop shortens an already running grace and joins descendants of an exited leader', async () => {
  const dir = root(); const host = createCommandHost(); const abort = new AbortController();
  const operation = host.run('/bin/sh', args(dir, 'leader-exit'), createOperationContext({signal:abort.signal})).catch(e => e);
  const descendant = await pidFile(dir, 'descendant');
  abort.abort(new ShutdownError()); await sleep(75);
  const start = performance.now(); await host.forceStop();
  expect(performance.now() - start).toBeLessThan(4500);
  expect(live(descendant)).toBe(false); await operation;
});

test('session-escaping descendant demonstrates the containment boundary', async () => {
  const dir = root(); await runCommand('/bin/sh', args(dir, 'escape'), ctx());
  const escaped = await pidFile(dir, 'descendant');
  expect(live(escaped)).toBe(true); kill(escaped);
});

test.each(['unacked','started'])('standalone worker loss in %s phase leaves no executing owned children', async mode => {
  const dir = root();
  const worker = spawn(process.execPath, ['--import','tsx','tests/fixtures/foundation-worker.ts',dir,mode], { stdio:'ignore' });
  owned.add(worker.pid!); const exit = once(worker, 'exit');
  const identity: GuardIdentity = JSON.parse(await waitFile(dir, 'registered')); owned.add(identity.pid);
  const workload = mode === 'started' ? [await pidFile(dir,'leader'), await pidFile(dir,'descendant')] : [];
  if (mode === 'unacked') expect(existsSync(path.join(dir,'leader'))).toBe(false);
  kill(worker.pid!); await exit;
  await until(() => !live(identity.pid) && workload.every(id => !live(id)));
  if (mode === 'unacked') expect(existsSync(path.join(dir,'leader'))).toBe(false);
});

test.each(['default-fatal','throwing'])('%s watchdog exits nonzero while unobservable cleanup stays pending', async mode => {
  const dir = root(); let errors = '';
  const worker = spawn(process.execPath, ['--import','tsx','tests/fixtures/foundation-worker.ts',dir,mode], {stdio:['ignore','ignore','pipe']});
  owned.add(worker.pid!); worker.stderr.on('data', buf => { errors += buf; }); const exit = once(worker,'exit');
  const id: GuardIdentity = JSON.parse(await waitFile(dir,'registered')); owned.add(id.pid);
  const leader = await pidFile(dir,'leader'); const stripped = await pidFile(dir,'descendant');
  kill(id.pid); kill(leader);
  await until(() => worker.exitCode !== null); expect((await exit)[0]).not.toBe(0);
  expect(existsSync(path.join(dir,'settled')) || existsSync(path.join(dir,'cleaned'))).toBe(false);
  expect(errors).toContain('cleanup-uncertain'); expect(errors).not.toContain('private diagnostic');
  expect(live(stripped)).toBe(true);
});

test('lost cleanup notification triggers independent takeover; stale and duplicate messages cannot retire a replacement', async () => {
  const dir = root(); let guard!: GuardIdentity;
  const registry = createGuardRegistry();
  const host = createCommandHost({ registerGuard: async id => { guard=id; registry.register(id); owned.add(id.pid); } });
  const result = host.run('/bin/sh', args(dir), ctx()).catch(e => e);
  const descendant = await pidFile(dir,'descendant'); await pidFile(dir,'leader');
  const other = { ...guard, guardId:'other' };
  const evidence = { guardId:other.guardId, workload:'terminated' as const, guard:'reaped' as const };
  // Simulate an old retired generation with a reused numeric PGID.
  registry.register(other); expect(registry.cleaned(other, evidence)).toBe(true);
  expect(registry.cleaned(other, evidence)).toBe(false);
  expect(registry.cleaned(guard, evidence)).toBe(false);
  expect(registry.size).toBe(1); expect(live(descendant)).toBe(true);
  kill(guard.pid);
  await registry.recoverAll({ termGraceMs:0, onCleanupUncertain() { throw Error('unexpected unknown'); } });
  expect(registry.size).toBe(0); expect(live(descendant)).toBe(false); await result;
  expect(registry.cleaned(guard,{...evidence,guardId:guard.guardId})).toBe(false);
});

test('mismatched OS birth identity stays pending without signaling live processes', async () => {
  const dir = root(); let guard!: GuardIdentity;
  const host = createCommandHost({ registerGuard:async id => { guard=id; owned.add(id.pid); } });
  const result = host.run('/bin/sh', args(dir),ctx()).catch(e => e);
  const leader = await pidFile(dir,'leader'); const descendant = await pidFile(dir,'descendant');
  let uncertain = 0; let settled = false;
  void groups.recoverGuard({...guard,processStartToken:'wrong'}, {termGraceMs:0,onCleanupUncertain() { uncertain++; }}).then(()=>{settled=true;});
  await until(() => uncertain === 1); await sleep(100);
  expect([uncertain,settled,live(leader),live(descendant)]).toEqual([1,false,true,true]);
  await host.forceStop(); await result;
});


function controlled(dir: string, mode = 'ipc') {
  const worker = fork('tests/fixtures/foundation-worker.ts', [dir, mode], {
    execArgv: ['--import','tsx'], stdio:['ignore','ignore','ignore','ipc'],
  });
  owned.add(worker.pid!);
  const cleaned: WorkloadCleanupEvidence[] = [];
  const registered = new Promise<GuardIdentity>((resolve, reject) => {
    worker.once('exit', () => reject(new Error('Worker exited before registration.')));
    worker.on('message', raw => {
      const m = raw as {type:string; protocol:number; guardId:string; identity:GuardIdentity; evidence:WorkloadCleanupEvidence};
      if (m.protocol !== 1) return;
      if (m.type === 'guard-register') {
        expect(Object.keys(m).sort()).toEqual(['guardId','identity','protocol','type']);
        expect(m.guardId).toBe(m.identity.guardId);
        resolve(m.identity); owned.add(m.identity.pid);
      }
      if (m.type === 'workload-cleaned') cleaned.push(m.evidence);
    });
  });
  return {worker, registered, cleaned, exited:once(worker,'exit')};
}

test('lost acknowledgement expires at operation deadline; stale or late acknowledgements cannot launch', async () => {
  const dir = root(); const {worker,registered,cleaned,exited} = controlled(dir,'ipc-timeout');
  const id = await registered;
  worker.send({type:'guard-registered',protocol:1,guardId:'stale'});
  worker.send({type:'guard-registered',protocol:2,guardId:id.guardId});
  await exited;
  expect(cleaned).toEqual([{guardId:id.guardId,guard:'reaped',workload:'never-started'}]);
  expect(existsSync(path.join(dir,'leader')) || live(id.pid)).toBe(false);
});

test('launcher disconnect before acknowledgement closes unstarted guard', async () => {
  const dir = root(); const {worker,registered,exited} = controlled(dir);
  const id = await registered; worker.disconnect(); await exited;
  expect(live(id.pid) || existsSync(path.join(dir,'leader'))).toBe(false);
});

test('registered worker lost before it can process acknowledgement starts no payload', async () => {
  const dir = root(); const {worker,registered,exited} = controlled(dir);
  const id = await registered; kill(worker.pid!,'SIGSTOP');
  await until(() => ['T','t'].includes(status(worker.pid!)));
  worker.send({type:'guard-registered',protocol:1,guardId:id.guardId});
  kill(worker.pid!); await exited; await until(()=>!live(id.pid));
  expect(existsSync(path.join(dir,'leader'))).toBe(false);
});

test('surviving launcher verifies a real worker crash with missing cleanup notification', async () => {
  const dir = root(); const {worker,registered,exited,cleaned} = controlled(dir);
  const id = await registered; const registry = createGuardRegistry(); registry.register(id);
  expect(existsSync(path.join(dir,'leader'))).toBe(false);
  for (let i=0; i<2; i++) worker.send({type:'guard-registered',protocol:1,guardId:id.guardId});
  const leader = await pidFile(dir,'leader'); const descendant = await pidFile(dir,'descendant');
  kill(worker.pid!); await exited;
  expect(cleaned).toEqual([]); expect(registry.size).toBe(1);
  const start = performance.now();
  await registry.recoverAll({termGraceMs:0,onCleanupUncertain() { throw Error('unknown'); }});
  expect(performance.now()-start).toBeLessThan(4500);
  expect([registry.size,live(id.pid),live(leader),live(descendant)]).toEqual([0,false,false,false]);
});

test('worker dies before registration and bootstrapping guard starts no workload', async () => {
  const dir = root();
  const worker = spawn(process.execPath, ['--import','tsx','tests/fixtures/foundation-worker.ts',dir,'before-register'], {stdio:'ignore'});
  owned.add(worker.pid!); const exited = once(worker,'exit');
  const guard = await pidFile(dir,'before-register'); kill(worker.pid!); await exited;
  await until(() => !live(guard));
  expect(existsSync(path.join(dir,'registered')) || existsSync(path.join(dir,'leader'))).toBe(false);
});

test('compound standalone supervisor loss leaves recovery unverified', async () => {
  const dir = root();
  const worker = spawn(process.execPath, ['--import','tsx','tests/fixtures/foundation-worker.ts',dir,'started'], {stdio:'ignore'});
  owned.add(worker.pid!); const exited = once(worker,'exit');
  const id: GuardIdentity = JSON.parse(await waitFile(dir,'registered')); owned.add(id.pid);
  const leader = await pidFile(dir,'leader'); const descendant = await pidFile(dir,'descendant');
  kill(id.pid,'SIGSTOP'); await until(() => ['T','t'].includes(status(id.pid)));
  kill(worker.pid!); await exited; kill(id.pid); await until(() => !live(id.pid));
  expect([live(leader),live(descendant),existsSync(path.join(dir,'cleaned'))]).toEqual([true,true,false]);
  // Only the external test harness has these PIDs now; product recovery has no proof.
});

test.each(['EPERM','oversize','hung'])('inspection %s never authorizes signaling or claim settlement', async mode => {
  const dir = root(); const python = path.join(dir,'unavailable-python');
  const body = mode === 'EPERM' ? 'raise PermissionError(1, "EPERM")' :
    mode === 'oversize' ? "print('x' * 4096)" : 'time.sleep(60)';
  writeFileSync(python, '#!/usr/bin/env python3\nimport time,os\nopen('+JSON.stringify(path.join(dir,'observer'))+
    ",'w').write(str(os.getpid()))\n"+body+'\n',{mode:0o700});
  const victim = spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{stdio:'ignore'});
  owned.add(victim.pid!);
  const previous = process.env.PYTHON; process.env.PYTHON = python;
  let unknown = 0, settled = false;
  const phases:Array<{phase:string;at:number;pid?:number}>=[],evidence=mode==='hung'?mkdtempSync(path.join(tmpdir(),'lc-inspector-order-evidence-')):undefined;
  const spawning=channel('child_process');let target:ChildProcess|undefined,restoreSpawn:(()=>void)|undefined,closed=false,matched=false,primary:unknown;
  const mark=(phase:string,pid?:number)=>phases.push({phase,at:performance.now(),pid});
  const onClose=()=>{closed=true;mark('close',target?.pid);};
  const observe=(event:unknown)=>{
    if(target)return;
    const child=(event as {process:ChildProcess}).process;
    const internal=child as unknown as {spawn:(options:{file:string;envPairs?:string[]})=>unknown},original=internal.spawn,descriptor=Object.getOwnPropertyDescriptor(child,'spawn');
    restoreSpawn=()=>{if(descriptor)Object.defineProperty(child,'spawn',descriptor);else delete (child as unknown as {spawn?:unknown}).spawn;};
    internal.spawn=function(options){
      try{
        const result=original.call(child,options);
        if(options.file===python&&options.envPairs?.includes('LC_FOUNDATION_FIXTURE='+process.env.LC_FOUNDATION_FIXTURE)){
          target=child;matched=true;owned.add(child.pid!);child.once('close',onClose);mark('native-spawn',child.pid);
          // Node arms execFile's own timeout after spawn returns. Hold only this
          // authenticated fixture setup to make the independent timer win.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);mark('setup-return',child.pid);
          spawning.unsubscribe(observe);
        }
        return result;
      }finally{restoreSpawn?.();}
    };
  };
  if(mode==='hung')spawning.subscribe(observe);
  try {
    void groups.recoverGuard({guardId:'synthetic',pid:victim.pid!,pgid:victim.pid!,processStartToken:'stale'},
      {termGraceMs:0,onCleanupUncertain() { unknown++;mark('uncertainty'); }}).then(()=>{settled=true;});
    await until(()=>unknown === 1,5000);
    const observer = await pidFile(dir,'observer');
    expect([unknown,live(victim.pid!),settled]).toEqual([1,true,false]);
    if(mode==='hung'){expect(matched).toBe(true);expect(target?.pid).toBe(observer);expect(live(observer)).toBe(true);}
    await until(()=>!live(observer)&&(mode!=='hung'||closed),2000);
    expect([live(observer),live(victim.pid!),settled,unknown]).toEqual([false,true,false,1]);
    if(mode==='hung')expect(phases.map(row=>row.phase)).toEqual(['native-spawn','setup-return','uncertainty','close']);
  }catch(error){primary=error;throw error;}
  finally {
    spawning.unsubscribe(observe);restoreSpawn?.();target?.off('close',onClose);
    if(previous===undefined)delete process.env.PYTHON;else process.env.PYTHON=previous;
    if(evidence)try{writeFileSync(path.join(evidence,'ordering.json'),JSON.stringify({node:process.version,matched,closed,phases,unknown,settled,victimPid:victim.pid,fixture:process.env.LC_FOUNDATION_FIXTURE,error:primary?String(primary):null,sourceHead:process.env.LECTURE_TEST_SOURCE_HEAD,testSourceSha256:createHash('sha256').update(readFileSync(path.resolve('tests/subprocess.test.ts'))).digest('hex')},null,2),{mode:0o600});}catch(error){if(!primary)throw error;}
  }
});

test('repeated launcher takeover retains one unknown record and one fatal notification', async () => {
  const victim = spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{stdio:'ignore',detached:true});
  owned.add(victim.pid!);
  const registry = createGuardRegistry();
  registry.register({guardId:'synthetic',pid:victim.pid!,pgid:victim.pid!,processStartToken:'replaced'});
  let unknown = 0, settled = false;
  const options = {termGraceMs:0,onCleanupUncertain() { unknown++; }};
  void registry.recoverAll(options).then(()=>{settled=true;});
  await until(()=>unknown === 1);
  void registry.recoverAll(options).then(()=>{settled=true;});
  await sleep(250);
  expect([unknown,settled,registry.size,live(victim.pid!)]).toEqual([1,false,1,true]);
});

test('ordinary operation timeout allows the original five-second TERM grace before releasing stubborn work', async () => {
  const dir = root(); const host = createCommandHost();
  const ctx = createOperationContext({commandHost:host,limits:{probe:1500},emit() {}});
  const result = runOperation(ctx,'probe',child=>runCommand('/bin/sh',args(dir),child)).catch(e=>e);
  const leader = await pidFile(dir,'leader'); const descendant = await pidFile(dir,'descendant');
  const termAt = Number(await waitFile(dir,'descendant-term'));
  expect(live(leader) && live(descendant)).toBe(true);
  expect(await result).toBeInstanceOf(OperationTimeoutError);
  expect(Date.now()-termAt).toBeGreaterThanOrEqual(4800);
  expect([live(leader),live(descendant)]).toEqual([false,false]);
});

test('launcher control loss after payload admission seals worker and cleans group', async () => {
  const dir = root(); const {worker,registered,exited} = controlled(dir);
  const id = await registered; worker.send({protocol:1,type:'guard-registered',guardId:id.guardId});
  const leader = await pidFile(dir,'leader'); const descendant = await pidFile(dir,'descendant');
  const disconnectedAt = performance.now();
  worker.disconnect(); await exited;
  expect(performance.now()-disconnectedAt).toBeGreaterThanOrEqual(4900);
  expect(existsSync(path.join(dir,'descendant-term'))).toBe(true);
  expect([live(id.pid),live(leader),live(descendant),existsSync(path.join(dir,'settled'))]).toEqual([false,false,false,true]);
});

test('a throwing launcher takeover callback cannot disable its fatal watchdog', async () => {
  const dir = root();
  const program = `const {recoverGuard}=require('./lib/processing/process-group.ts');
    recoverGuard({pid:0,pgid:0,guardId:'fixture',processStartToken:'invalid'},{
      termGraceMs:0,onCleanupUncertain(){throw Error('private callback');}
    }).then(()=>require('fs').writeFileSync(process.argv[1],'incorrect settlement'));`;
  const child = spawn(process.execPath,['--import','tsx','-e',program,path.join(dir,'settled')],{
    stdio:['ignore','ignore','pipe'],env:{...process.env,LECTURE_TIMEOUT_SHUTDOWN_MS:'120'},
  });
  let errors = ''; child.stderr.on('data', b=>{errors+=b;});
  const [code] = await once(child,'exit');
  expect(code).toBe(1); expect(errors).toContain('cleanup-uncertain');
  expect(errors).not.toContain('private callback'); expect(existsSync(path.join(dir,'settled'))).toBe(false);
});

test('teardown refuses a live PID lacking this fixture identity', async () => {
  const unrelated = spawn(process.execPath,['-e','setTimeout(()=>{},350)'], {
    env:{...process.env,LC_FOUNDATION_FIXTURE:randomUUID()}, stdio:'ignore',
  });
  const exited = once(unrelated,'exit');
  expect(kill(unrelated.pid!)).toBe('skipped');
  expect(live(unrelated.pid!)).toBe(true);
  expect(await exited).toEqual([0,null]);
});

test('OS verifier rejects fork/exit churn and same-tick PID replacement', () => {
  execFileSync(realPython, ['-I','-S','tests/fixtures/process-group-inspection.py'], {stdio:'pipe'});
});

test('a repeatedly observed survivor after KILL triggers fatal shutdown and retains its barrier', async () => {
  const dir = root(); const inspector = path.join(dir,'stuck');
  writeFileSync(inspector, '#!/bin/sh\necho \'"live"\'\n', {mode:0o700});
  let unknown = 0, settled = false;
  vi.stubEnv('PYTHON', inspector);
  void groups.recoverGuard({guardId:'synthetic',pid:333,pgid:333,processStartToken:'fixture'},
    {termGraceMs:0,onCleanupUncertain() { unknown++; }}).then(()=>{ settled=true; });
  await until(()=>unknown === 1,3500);
  expect(settled).toBe(false);
});

test('confirmation deadline fires while inspection is in flight and fences late absence', () => {
  const probe = `
    const assert = require('node:assert/strict');
    let scans = 0, fatals = 0, forcedFatals = 0, overdueFatals = 0, settled = false, finish;
    let clockOffset = 0;
    const now = performance.now.bind(performance);
    Object.defineProperty(performance,'now',{value:()=>now()+clockOffset});
    require('node:child_process').execFile = (bin,args,opts,callback) => {
      if (args.includes('forced')) return; // no inspection callback, even before KILL
      if (args.includes('overdue')) { clockOffset+=2100; callback(null,'"absent"'); return; }
      if (++scans === 1) callback(null, '"live"'); else finish = callback;
    };
    const {recoverGuard} = require('./lib/processing/process-group.ts');
    const id = {pid:700, pgid:700, guardId:'fixture', processStartToken:'7'};
    recoverGuard(id, {termGraceMs:0,onCleanupUncertain(){fatals++;}}).then(()=>{settled=true;});
    const force = new AbortController();
    recoverGuard({...id,guardId:'forced'}, {termGraceMs:5000,force:force.signal,onCleanupUncertain(){forcedFatals++;}}).then(()=>{settled=true;});
    force.abort();
    setTimeout(() => {
      assert.deepEqual([scans,fatals,forcedFatals,settled], [2,1,1,false]);
      finish(null, '"absent"');
      // The response runs after the monotonic cutoff, before its queued timer.
      recoverGuard({...id,guardId:'overdue'}, {termGraceMs:0,onCleanupUncertain(){overdueFatals++;}}).then(()=>{settled=true;});
      setImmediate(() => assert.deepEqual([scans,fatals,forcedFatals,overdueFatals,settled], [2,1,1,1,false]));
    }, 2300);
  `;
  execFileSync(process.execPath, ['--import','tsx','-e',probe], {stdio:'pipe',timeout:5000});
});
