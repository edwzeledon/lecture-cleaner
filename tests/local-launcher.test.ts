import { ShutdownError } from '../lib/processing/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveLocalConfig, type LocalConfig } from '../lib/local/config';
import { acquireLauncherLocks } from '../lib/local/resources';

const roots: string[] = [];
async function project() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-test-')));
  roots.push(root);
  await fs.mkdir(path.join(root, 'public/outputs'), {recursive:true});
  return root;
}
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => fs.rm(root,{recursive:true,force:true}))); });
describe('local configuration', () => {
  it('canonicalizes only the web localhost alias and preserves explicit IPv6 and Redis ownership',async()=>{
    const cwd=await project(),env={NODE_ENV:'test' as const,HOST:'localhost',REDIS_URL:'redis://localhost/1'};
    const config=resolveLocalConfig(cwd,env);expect(config.host).toBe('127.0.0.1');expect(config.env.HOST).toBe('127.0.0.1');expect(env.HOST).toBe('localhost');
    expect(config.managedRedis).toBe(false);expect(config.redisUrl).toBe('redis://localhost/1');
    expect(resolveLocalConfig(cwd,{NODE_ENV:'test',HOST:'localhost',REDIS_URL:'redis://localhost/0'}).managedRedis).toBe(true);
    const ipv6=resolveLocalConfig(cwd,{NODE_ENV:'test',HOST:'::1',REDIS_URL:'redis://[::1]/0'});expect(ipv6.host).toBe('::1');expect(ipv6.env.HOST).toBe('::1');expect(ipv6.managedRedis).toBe(false);
  });
  it('resolves absolute shared paths and exactly default managed Redis', async () => {
    const cwd = await project();
    const config = resolveLocalConfig(cwd, {NODE_ENV:'test',REDIS_URL:'redis://localhost:6379/0', DB_PATH:'state/jobs.db'});
    expect(config.dbPath).toBe(path.join(cwd,'state/jobs.db'));
    expect(config.jobsDir).toBe(path.join(cwd,'data/jobs'));
    expect(config.host).toBe('127.0.0.1'); expect(config.port).toBe(3000);
    expect(config.managedRedis).toBe(true);
    for (const url of ['redis://user:secret@localhost/0','redis://localhost/1','redis://localhost:6380','rediss://localhost','redis://remote']) {
      expect(resolveLocalConfig(cwd,{NODE_ENV:'test',REDIS_URL:url}).managedRedis).toBe(false);
    }
  });
  it('doubly gates isolated managed Redis overrides and rejects conflicting external URLs', async () => {
    const cwd = await project();
    const overrides = { LECTURE_TEST_MANAGED_REDIS_PORT:'46379', LECTURE_TEST_COMPOSE_PROJECT:'lc-task10-123' };
    for (const gate of [{}, {NODE_ENV:'test'}, {NODE_ENV:'production',LECTURE_TEST_ADAPTER:'frozen'}]) {
      expect(() => resolveLocalConfig(cwd,{...overrides,...gate} as NodeJS.ProcessEnv)).toThrow();
    }
    const config = resolveLocalConfig(cwd,{...overrides,NODE_ENV:'test',LECTURE_TEST_ADAPTER:'frozen'});
    expect(config.managedRedis).toBe(true);
    expect(config.redisUrl).toBe('redis://127.0.0.1:46379/0');
    expect(config.env.REDIS_TEST_PORT).toBe('46379');
    expect(config.testComposeProject).toBe('lc-task10-123');
    for (const invalid of [{LECTURE_TEST_MANAGED_REDIS_PORT:'6379'}, {LECTURE_TEST_MANAGED_REDIS_PORT:'0'},
      {LECTURE_TEST_MANAGED_REDIS_PORT:'4.2'}, {LECTURE_TEST_COMPOSE_PROJECT:'../private'}, {LECTURE_TEST_COMPOSE_PROJECT:''},
      {REDIS_URL:'redis://127.0.0.1:6399'}]) {
      expect(() => resolveLocalConfig(cwd,{...overrides,NODE_ENV:'test',LECTURE_TEST_ADAPTER:'frozen',...invalid})).toThrow();
    }
    expect(() => resolveLocalConfig(cwd,{NODE_ENV:'test',LECTURE_TEST_ADAPTER:'frozen',LECTURE_TEST_MANAGED_REDIS_PORT:'46379'})).toThrow();
  });
  it('rejects invalid ports, Redis URLs and nested or external outputs', async () => {
    const cwd = await project();
    for (const port of ['', '0','65536','3.2','abc']) expect(() => resolveLocalConfig(cwd,{NODE_ENV:'test',PORT:port})).toThrow();
    for (const url of ['https://localhost','redis://localhost/no','redis://localhost/0?foo=x']) expect(() => resolveLocalConfig(cwd,{NODE_ENV:'test',REDIS_URL:url})).toThrow();
    for (const output of ['public/outputs/nested','elsewhere']) expect(() => resolveLocalConfig(cwd,{NODE_ENV:'test',OUTPUTS_DIR:output})).toThrow(/public\/outputs/);
  });
  it('canonicalizes symlink ancestors before comparing output roots', async () => {
    const cwd = await project();
    await fs.symlink(path.join(cwd,'public'),path.join(cwd,'alias'));
    expect(resolveLocalConfig(cwd,{NODE_ENV:'test',OUTPUTS_DIR:'alias/outputs'}).outputsDir).toBe(path.join(cwd,'public/outputs'));
    await fs.symlink(cwd,path.join(cwd,'public/outputs/escape'));
    expect(() => resolveLocalConfig(cwd,{NODE_ENV:'test',OUTPUTS_DIR:'public/outputs/escape/public/outputs/nested'})).toThrow();
  });
});
describe('launcher locks', () => {
  it('refuses duplicate project and shared database owners and releases partial acquisition', async () => {
    const cwd = await project(), other = await project();
    const config = resolveLocalConfig(cwd,{NODE_ENV:'test',});
    const locks = await acquireLauncherLocks(config);
    await expect(acquireLauncherLocks(config)).rejects.toThrow(/lock/i);
    await expect(acquireLauncherLocks(resolveLocalConfig(other,{NODE_ENV:'test',DB_PATH:config.dbPath}))).rejects.toThrow(/lock/i);
    await locks.release();
    const acquired = await acquireLauncherLocks(resolveLocalConfig(other,{NODE_ENV:'test',DB_PATH:config.dbPath}));
    await acquired.release();
  });
  it('reclaims demonstrably dead PID metadata but refuses incomplete and uncertain owners', async () => {
    const cwd = await project(), config = resolveLocalConfig(cwd,{NODE_ENV:'test',});
    const lock = path.join(cwd,'.lecture-cleaner-local.lock');
    await fs.mkdir(lock);
    await expect(acquireLauncherLocks(config)).rejects.toThrow(/lock/i);
    await fs.writeFile(path.join(lock,'owner-stale.json'),JSON.stringify({pid:2147483647,nonce:'stale'}));
    const acquired = await acquireLauncherLocks(config); await acquired.release();
    await fs.mkdir(lock);
    await fs.writeFile(path.join(lock,'owner-live.json'),JSON.stringify({pid:process.pid,nonce:'live'}));
    const kill = vi.spyOn(process,'kill').mockImplementation(() => {throw Object.assign(new Error(),{code:'EPERM'});});
    await expect(acquireLauncherLocks(config)).rejects.toThrow(/lock/i);
    kill.mockRestore();
  });
  it('simultaneous stale claimants never remove a new live nonce', async () => {
    const cwd = await project(), config = resolveLocalConfig(cwd,{NODE_ENV:'test',});
    const lock = path.join(cwd,'.lecture-cleaner-local.lock'); await fs.mkdir(lock);
    await fs.writeFile(path.join(lock,'owner-stale.json'),JSON.stringify({pid:2147483647,nonce:'stale'}));
    const results = await Promise.allSettled(Array.from({length:12},() => acquireLauncherLocks(config)));
    const owners = results.filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireLauncherLocks>>> => item.status === 'fulfilled');
    expect(owners).toHaveLength(1);
    await expect(acquireLauncherLocks(config)).rejects.toThrow();
    await owners[0].value.release();
  });
});

import { EventEmitter } from 'node:events';
import { createLocalLauncher, type LauncherDependencies, type LocalService, type ServiceCompletion } from '../lib/local/launcher';
function deferred<T=void>() { let resolve!: (value:T)=>void; const promise = new Promise<T>(r=>{resolve=r;}); return {promise,resolve}; }
class FakeService extends EventEmitter implements LocalService {
  sent: Record<string,unknown>[] = []; stopped = false; forced = false;
  completionResult=deferred<ServiceCompletion>();completion=this.completionResult.promise;
  done = deferred(); closed = this.done.promise;
  listenerReady=true; async ready(signal:AbortSignal,budgetMs:number){signal.throwIfAborted();return budgetMs>0&&this.listenerReady&&!this.stopped;}
  send(message: Record<string,unknown>) {this.sent.push(message); if(message.type==='worker-stop'){this.emit('message',{protocol:1,type:'worker-stopped'});this.completionResult.resolve({admitted:true,code:0,signaled:false,spawnError:false});this.stop();}}
  stop() {this.stopped=true; this.done.resolve();}
  async force() {this.forced=true;this.done.resolve();}
}
async function harness(options: {health?:boolean; preexisting?:boolean; neverClose?:boolean;blockPrerequisites?:boolean;spawnFailure?:boolean;startupMs?:number;shutdownMs?:number;webBridgeFactory?:LauncherDependencies['webBridge'];onStartupAbort?:()=>void;release?:()=>Promise<void>;locks?:LauncherDependencies['locks'];redisStop?:(signal:AbortSignal,budgetMs?:number)=>Promise<void>;healthProbe?:LauncherDependencies['health'];redisUrl?:string}={}) {
  const cwd = await project();
  const config = resolveLocalConfig(cwd,{NODE_ENV:'test',GOOGLE_API_KEY:'private-key',...(options.redisUrl?{REDIS_URL:options.redisUrl}:{}),LECTURE_TIMEOUT_STARTUP_MS:String(options.startupMs??100),LECTURE_TIMEOUT_SHUTDOWN_MS:String(options.shutdownMs??150)});
  const spawned:Array<{kind:'web'|'worker';env:NodeJS.ProcessEnv}>=[];
  const services: FakeService[] = [], output:string[] = [], started:string[]=[],stopped:string[]=[];
  const release=vi.fn(options.release??(async()=>{})), prerequisites=vi.fn(async(_config:LocalConfig,signal:AbortSignal)=>{if(options.onStartupAbort)signal.addEventListener('abort',options.onStartupAbort,{once:true});if(options.blockPrerequisites)await new Promise<void>(()=>{});}), init=vi.fn(async()=>{});
  let healthy = options.health ?? true;
  const deps: LauncherDependencies = {
    webBridge:options.webBridgeFactory,
    locks:options.locks??(async()=>({release})), prerequisites, bind:async()=>{}, initialize:init,
    redis:async(value)=>({ownsContainer:value.managedRedis&&!options.preexisting,stop:async(signal,budgetMs)=>{await options.redisStop?.(signal,budgetMs);if(value.managedRedis&&!options.preexisting)stopped.push('owned');}}),
    start(_config,kind) {spawned.push({kind,env:_config.env});if(options.spawnFailure&&kind==='worker')throw new Error('Worker launch failed.');const child=new FakeService(); services.push(child); if(kind==='web')started.push('web');
      if(options.neverClose) {child.stop=()=>{}; child.force=async()=>{child.forced=true;};}
      return child;},
    health:options.healthProbe??(async()=>healthy),
    diagnostic:(service,code)=>output.push(service+':'+code), url:url=>output.push(url),
    recover:async()=>{}, commands:{drain:async()=>{},forceStop:async()=>{}},
  };
  const controller = new AbortController(); const launcher = createLocalLauncher(deps);
  const run = launcher.run(config,controller.signal);
  // Attach before externally inducing failures.
  void run.catch(()=>{});
  for(let tries=0;tries<30 && services.length<2;tries++) await new Promise(resolve=>setTimeout(resolve,1));
  return {config,services,spawned,output,started,stopped,release,prerequisites,init,deps,launcher,controller,run,setHealthy:(value:boolean)=>{healthy=value;}};
}
describe('foreground launcher lifecycle',()=>{
  it('gates URL and worker start on BOTH IPC and healthy HTTP',async()=>{
    const h=await harness({health:false}); const worker=h.services[1];
    worker.emit('message',{protocol:1,type:'worker-ready'});
    await new Promise(resolve=>setTimeout(resolve,10));
    const urlPrintedBeforeBothReady=h.output.some(line=>line.startsWith('http'));
    expect(urlPrintedBeforeBothReady).toBe(false); expect(worker.sent).toEqual([]);
    h.setHealthy(true);
    for(let tries=0;tries<50&&!worker.sent.length;tries++) await new Promise(resolve=>setTimeout(resolve,2));
    expect(worker.sent[0]).toMatchObject({protocol:1,type:'worker-start'});
    expect(h.output.some(line=>line.startsWith('http'))).toBe(true);
    h.controller.abort(); await h.run;
    const stoppedContainerIds=h.stopped,ownedStartedContainerIds=['owned'];
    expect(stoppedContainerIds).toEqual(ownedStartedContainerIds);expect(h.release).toHaveBeenCalledOnce();
  });
  it('does not infer readiness from output and rolls back at one startup deadline',async()=>{
    const h=await harness(); h.services[1].emit('data',Buffer.from('ready; concurrency=1'));
    await expect(h.run).rejects.toThrow(/startup/i);
    expect(h.services.every(s=>s.stopped)).toBe(true); expect(h.output.some(x=>x.startsWith('http'))).toBe(false);
  });
  it('stops during startup without starting intake and preserves preexisting Redis',async()=>{
    const h=await harness({preexisting:true});h.controller.abort();await h.run;
    expect(h.services[1].sent.some(x=>x.type==='worker-start')).toBe(false);expect(h.stopped).toEqual([]);
  });
  it('treats unexpected child exit as failure and cleans the other child',async()=>{
    const h=await harness();h.services[0].emit('exit',0);
    let unexpectedExitCode=0;
    try{await h.run;}catch{unexpectedExitCode=1;}
    expect(unexpectedExitCode).not.toBe(0);expect(h.services[1].stopped).toBe(true);
  });
  it('second signal exits the forced path after owned Redis stop without waiting for unknown application barriers',async()=>{
    const h=await harness({neverClose:true,shutdownMs:2000});h.controller.abort();h.launcher.force();
    const result=await Promise.race([h.run.then(()=> 'normal',()=> 'forced'),new Promise<string>(resolve=>setTimeout(()=>resolve('still-waiting'),300))]);
    try{expect(result).toBe('forced');expect(h.services.every(service=>service.forced)).toBe(true);expect(h.stopped).toEqual(['owned']);}
    finally{await h.run.catch(()=>{});}
  });
  it('joins its owned Redis stop attempt before rejecting a second-signal forced result',async()=>{
    const gate=deferred();let stopping=false,settled=false;
    const h=await harness({neverClose:true,shutdownMs:2000,redisStop:async()=>{stopping=true;await gate.promise;}});
    void h.run.then(()=>{settled=true;},()=>{settled=true;});h.controller.abort();h.launcher.force();
    await new Promise(resolve=>setTimeout(resolve,20));expect(stopping).toBe(true);expect(settled).toBe(false);
    gate.resolve();await expect(h.run).rejects.toThrow(/forced/i);expect(h.stopped).toEqual(['owned']);
  });
  it('bounds second-signal forced cleanup even when verification remains unknown',async()=>{
    const h=await harness({neverClose:true});h.controller.abort();h.launcher.force();
    await expect(h.run).rejects.toThrow(/forced|cleanup/i);
    expect(h.services.every(s=>s.forced)).toBe(true);
    expect(h.output).toContain('local:cleanup-uncertain');
  });
  it('rolls back a partially launched application',async()=>{
    const h=await harness({spawnFailure:true});await expect(h.run).rejects.toThrow(/launch/i);
    expect(h.services).toHaveLength(1);expect(h.services[0].stopped).toBe(true);expect(h.release).toHaveBeenCalledOnce();
  });
  it('arms the shutdown watchdog before waiting for a blocked startup acquisition',async()=>{
    const h=await harness({blockPrerequisites:true});h.controller.abort();
    const result=await Promise.race([h.run.then(()=> 'normal',()=> 'forced'),new Promise<string>(r=>setTimeout(()=>r('unbounded'),400))]);
    expect(result).toBe('forced');expect(h.release).toHaveBeenCalledOnce();
  });
  it('suppresses unknown and split-secret service chunks, forwarding trusted codes only',async()=>{
    const h=await harness();
    for(const text of ['PRIVATE_CAN','ARY:credentials\n','{"code":"timeout","message":"PRIVATE_CANARY"}\n','x'.repeat(100000)])h.services[0].emit('data',Buffer.from(text));
    h.controller.abort();await h.run;
    expect(h.output.join(' ')).not.toMatch(/PRIVATE|credentials|CANARY/);
    expect(h.output).toContain('web:timeout');expect(h.output.some(s=>s.includes('output-suppressed'))).toBe(true);
  });
});

import { createNativeDependencies, createManagedRedis, checkLocalPrerequisites, healthReady, bindLocalPort } from '../lib/local/resources';
import net from 'node:net';
describe('native resource boundaries',()=>{
  it('rejects missing Gemini configuration before running any executable',async()=>{
    const cwd=await project(), config=resolveLocalConfig(cwd,{NODE_ENV:'test',}), command=vi.fn();
    await expect(checkLocalPrerequisites(config,new AbortController().signal,command)).rejects.toThrow(/GOOGLE_API_KEY/);
    expect(command).not.toHaveBeenCalled();
  });
  it('requires all local media prerequisites without a paid call',async()=>{
    const cwd=await project(), config=resolveLocalConfig(cwd,{NODE_ENV:'test',GOOGLE_API_KEY:'present',PYTHON:'/configured/python'});
    const calls:string[][]=[];
    await checkLocalPrerequisites(config,new AbortController().signal,async(command,args)=>{calls.push([command,...args]);return '';});
    expect(calls.map(c=>c[0])).toEqual(['ffmpeg','ffprobe','pdftoppm','pdfinfo','pdftotext','/configured/python']);
    expect(calls[5].join(' ')).toContain('edge_tts');expect(calls[5].join(' ')).toContain('PIL');
    expect(calls.join(' ')).not.toMatch(/libreoffice|http/);
  });
  it('treats degraded or missing service flags as unready',()=>{
    const services={database:true,ffmpeg:true,poppler:true,edgeTts:true,gemini:true};
    expect(healthReady({status:'healthy',services})).toBe(true);
    expect(healthReady({status:'degraded',services})).toBe(false);
    expect(healthReady({status:'healthy',services:{...services,gemini:false}})).toBe(false);
  });
  it('fails an occupied port without incrementing it',async()=>{
    const server=net.createServer();await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=(server.address() as net.AddressInfo).port,cwd=await project();
    try{await expect(bindLocalPort(resolveLocalConfig(cwd,{NODE_ENV:'test',PORT:String(port)}))).rejects.toThrow(/port|address/i);}
    finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
  it('starts and stops only its exact recorded Redis ID, preserving existing or replaced containers',async()=>{
    const parent=await project(),cwd=path.join(parent,'safe-v-path');await fs.mkdir(cwd);
    const config=resolveLocalConfig(cwd,{NODE_ENV:'test',});
    const calls:string[][]=[],executables:string[]=[];let running=false,current='a'.repeat(64);
    const command=async(executable:string,args:readonly string[])=>{
      executables.push(executable);
      calls.push([...args]);
      if(args.includes('ps'))return current+'\n';
      if(args[0]==='inspect')return JSON.stringify([{Id:current,State:{Running:running}}]);
      if(args[0]==='start')running=true;if(args[0]==='stop')running=false;return '';
    };
    const resource=createManagedRedis(config,command,async()=>{});
    await resource.ready;await resource.stop(new AbortController().signal);
    expect(calls.filter(c=>c[0]==='stop')).toEqual([['stop','--time','3','a'.repeat(64)]]);
    expect(new Set(executables)).toEqual(new Set(['docker']));
    expect(calls.flat().filter(arg=>['down','-v','--volumes','pkill','open','Docker.app'].includes(arg.split('=')[0]))).toEqual([]);
    calls.length=0;running=true;
    const preexisting=createManagedRedis(config,command,async()=>{});await preexisting.ready;await preexisting.stop(new AbortController().signal);
    expect(calls.some(c=>c[0]==='start'||c[0]==='stop')).toBe(false);
    calls.length=0;running=false;
    const replaced=createManagedRedis(config,command,async()=>{});await replaced.ready;current='b'.repeat(64);
    await expect(replaced.stop(new AbortController().signal)).rejects.toThrow(/identity/i);
    expect(calls.some(c=>c[0]==='stop')).toBe(false);
  });
  it('uses the same owned-container path with only isolated Compose project and mapping changed',async()=>{
    const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test',LECTURE_TEST_ADAPTER:'frozen',
      LECTURE_TEST_MANAGED_REDIS_PORT:'46379',LECTURE_TEST_COMPOSE_PROJECT:'lc-task10-unit'});
    const calls:string[][]=[];let running=false;const id='c'.repeat(64);
    const resource=createManagedRedis(config,async(_exe,args)=>{
      calls.push([...args]);if(args.includes('ps'))return id;
      if(args[0]==='inspect')return JSON.stringify([{Id:id,State:{Running:running}}]);
      if(args[0]==='start')running=true;if(args[0]==='stop')running=false;return '';
    },async()=>{});
    await resource.ready;expect(resource.ownsContainer).toBe(true);await resource.stop(new AbortController().signal);
    for(const args of calls.filter(args=>args.includes('ps'))){expect(args).toContain('lc-task10-unit');expect(args).toContain(path.join(cwd,'compose.test.yaml'));}
    expect(calls.filter(args=>args[0]==='stop').map(args=>args.at(-1))).toEqual([id]);
    expect(calls.join(' ')).not.toMatch(/down|remove|volume/);
  });
  it('waits for an actual Redis PING through transient startup failures',async()=>{
    const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test',REDIS_URL:'redis://remote/1'});let attempts=0;
    const resource=createManagedRedis(config,async()=>'',async()=>{if(++attempts<3)throw new Error('Not ready.');});
    await resource.ready;expect(attempts).toBe(3);await resource.stop(new AbortController().signal);
  });
  it('does not invoke Compose for external Redis',async()=>{
    const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test',REDIS_URL:'redis://remote/1'}),command=vi.fn(async()=>''),ping=vi.fn(async()=>{});
    const resource=createManagedRedis(config,command,ping);await resource.ready;await resource.stop(new AbortController().signal);
    expect(command).not.toHaveBeenCalled();expect(ping).toHaveBeenCalledOnce();
  });
});

import { execFileSync, fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { guardBirth, recoverGuard } from '../lib/processing/process-group';
import { startLocalService } from '../lib/local/resources';
async function supervisorProject(){
  const cwd=await project();await fs.mkdir(path.join(cwd,'scripts'));
  await fs.symlink(path.resolve('scripts/local.ts'),path.join(cwd,'scripts/local.ts'));
  await fs.mkdir(path.join(cwd,'node_modules/next/dist/bin'),{recursive:true});
  const payload="const fs=require('node:fs');fs.writeFileSync('admitted',String(process.pid));setInterval(()=>{},1000);";
  await fs.writeFile(path.join(cwd,'node_modules/next/dist/bin/next'),payload);
  return cwd;
}
async function until(test:()=>Promise<boolean>,timeout=7000){const deadline=performance.now()+timeout;while(!await test()){if(performance.now()>deadline)throw new Error('Fixture observation timed out.');await new Promise(r=>setTimeout(r,20));}}
describe('actual application supervisor safety',()=>{
  it('runs plain Node bootstrap with no payload before admission and exits on unacknowledged parent loss',async()=>{
    const cwd=await supervisorProject(),guardId=randomUUID();
    const child=fork(path.join(cwd,'scripts/local.ts'),['--local-supervisor','web',guardId],{cwd,detached:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,NODE_OPTIONS:'',LECTURE_GUARD_LAUNCH:guardId}});
    const closed=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    try{
      await new Promise<void>((resolve,reject)=>{child.on('message',raw=>{if((raw as {type:string}).type==='guard-ready')resolve();});child.on('exit',()=>reject(new Error('Bootstrap exited before ready.')));});
      await guardBirth(child.pid!,guardId);
      const rows=execFileSync('/bin/ps',['-axo','pid=,ppid='],{encoding:'utf8'}).trim().split('\n').map(row=>row.trim().split(/\s+/).map(Number));
      expect(rows.some(row=>row[1]===child.pid)).toBe(false); // no tsx/esbuild helper before admission
      await expect(fs.access(path.join(cwd,'admitted'))).rejects.toThrow();
      child.disconnect();await closed;
      await expect(fs.access(path.join(cwd,'admitted'))).rejects.toThrow();
    }finally{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed;}}
  });
  it('authenticates inherited workload ownership after leader death and preserves unrelated processes',async()=>{
    const cwd=await supervisorProject(),guardId=randomUUID();
    const child=fork(path.join(cwd,'scripts/local.ts'),['--local-supervisor','web',guardId],{cwd,detached:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,NODE_OPTIONS:'',LECTURE_GUARD_LAUNCH:guardId,PORT:'3000',HOST:'127.0.0.1'}});
    const closed=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    const unrelated=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    const unrelatedClosed=new Promise<void>(resolve=>unrelated.once('close',()=>resolve()));
    let registered:Parameters<typeof recoverGuard>[0]|undefined;
    try{
      await new Promise<void>((resolve,reject)=>{child.on('message',raw=>{if((raw as {type:string}).type==='guard-ready')resolve();});child.on('exit',()=>reject(new Error('Bootstrap exited.')));});
      const birth=await guardBirth(child.pid!,guardId);registered={guardId,pid:child.pid!,pgid:child.pid!,processStartToken:birth};
      child.send({protocol:1,guardId,type:'guard-start',birth});
      await until(async()=>fs.access(path.join(cwd,'admitted')).then(()=>true,()=>false));
      child.kill('SIGKILL');await closed;
      await recoverGuard(registered,{termGraceMs:0,onCleanupUncertain(){throw new Error('Fixture cleanup uncertain.');}});
      let unrelatedProcessAlive=true;try{process.kill(unrelated.pid!,0);}catch{unrelatedProcessAlive=false;}
      expect(unrelatedProcessAlive).toBe(true);
    }finally{
      if(registered)await recoverGuard(registered,{termGraceMs:0,onCleanupUncertain(){}});
      else child.kill('SIGKILL');
      await closed;unrelated.kill('SIGKILL');await unrelatedClosed;
    }
  });
  it('native handle verifies and reaps forced application groups',async()=>{
    const cwd=await supervisorProject(),config=resolveLocalConfig(cwd,{...process.env,NODE_ENV:'test',OUTPUTS_DIR:'public/outputs',DB_PATH:'state/test.db',JOBS_DATA_DIR:'data/jobs'});
    const service=startLocalService(config,'web');service.on('error',()=>{});
    try{await until(async()=>fs.access(path.join(cwd,'admitted')).then(()=>true,()=>false));await service.force();await service.closed;}
    finally{await service.force();}
  });
});

describe('launcher registered workload takeover',()=>{
  for(const loss of ['worker','worker-and-guard','lost-notification'])it('retains registration and independently verifies '+loss,async()=>{
    const h=await harness({startupMs:5000,shutdownMs:4000});
    const marker=path.join(h.config.cwd,'payload'),guardId=randomUUID();
    const guard=fork(path.resolve('scripts/process-guard.ts'),[guardId],{cwd:process.cwd(),detached:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,NODE_OPTIONS:'',LECTURE_GUARD_LAUNCH:guardId}});
    const reaped=new Promise<void>(resolve=>guard.once('exit',()=>resolve()));
    let registered:Parameters<typeof recoverGuard>[0]|undefined;
    const sizes:number[]=[];
    h.deps.recover=async(registry,onCleanupUncertain)=>{sizes.push(registry.size);await registry.recoverAll({termGraceMs:0,onCleanupUncertain});expect(registry.size).toBe(0);};
    try{
      await new Promise<void>((resolve,reject)=>{guard.on('message',raw=>{if((raw as {type:string}).type==='guard-ready')resolve();});guard.on('exit',()=>reject(new Error('Guard bootstrap failed.')));});
      const birth=await guardBirth(guard.pid!,guardId);registered={guardId,pid:guard.pid!,pgid:guard.pid!,processStartToken:birth};
      h.services[1].emit('message',{protocol:1,type:'guard-register',guardId,identity:registered});
      expect(h.services[1].sent.some(m=>m.type==='guard-registered'&&m.guardId===guardId)).toBe(true);
      guard.send({protocol:1,type:'guard-start',guardId,birth,command:process.execPath,args:['-e',"require('node:fs').writeFileSync(process.argv[1],String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);",marker],cwd:process.cwd(),env:process.env});
      await until(async()=>fs.access(marker).then(()=>true,()=>false));
      if(loss==='worker-and-guard'){guard.kill('SIGKILL');await reaped;}
      else if(loss==='lost-notification'){await recoverGuard(registered,{termGraceMs:0,onCleanupUncertain(){throw new Error('Fixture recovery uncertain.');}});await reaped;}
      else guard.disconnect();
      h.services[1].emit('exit',1);
      await expect(h.run).rejects.toThrow(/unexpected/i);
      expect(sizes[0]).toBe(1);
      expect(h.output).not.toContain('local:cleanup-uncertain');
    }finally{
      h.controller.abort();
      if(registered)await recoverGuard(registered,{termGraceMs:0,onCleanupUncertain(){}});
      else guard.kill('SIGKILL');
      await reaped;
    }
  });
});

describe('actual worker supervisor IPC',()=>{
  it('relays only constructed ready/start/registration/cleanup/stop fields',async()=>{
    const cwd=await supervisorProject();
    await fs.symlink(path.resolve('node_modules/tsx'),path.join(cwd,'node_modules/tsx'));
    await fs.writeFile(path.join(cwd,'scripts/worker.ts'),[
      "process.send({protocol:1,type:'worker-ready',secret:'PRIVATE_CANARY'});",
      "process.on('message',m=>{if(m.type==='worker-start')process.send({protocol:1,type:'guard-register',guardId:'fixture',identity:{guardId:'fixture',pid:process.pid,pgid:process.pid,processStartToken:'1',secret:'PRIVATE_CANARY'}});",
      "if(m.type==='guard-registered'){process.send({protocol:1,type:'workload-cleaned',guardId:'fixture',evidence:{guardId:'fixture',guard:'reaped',workload:'terminated',secret:'PRIVATE_CANARY'}});}",
      "if(m.type==='worker-stop'){process.send({protocol:1,type:'worker-stopped'});process.disconnect();}});",
    ].join('\n'));
    const config=resolveLocalConfig(cwd,{...process.env,OUTPUTS_DIR:'public/outputs',DB_PATH:'test.db',JOBS_DATA_DIR:'jobs'});
    const service=startLocalService(config,'worker'),messages:Record<string,unknown>[]=[];service.on('error',()=>{});
    service.on('message',raw=>{const msg=raw as Record<string,unknown>;messages.push(msg);
      if(msg.type==='worker-ready')service.send({protocol:1,type:'worker-start'});
      if(msg.type==='guard-register')service.send({protocol:1,type:'guard-registered',guardId:'fixture'});
      if(msg.type==='workload-cleaned')service.send({protocol:1,type:'worker-stop',budgetMs:2000});
    });
    try{
      await until(async()=>messages.some(m=>m.type==='worker-stopped'));
      await service.closed;
      expect(messages.map(m=>m.type)).toEqual(['worker-ready','guard-register','workload-cleaned','worker-stopped']);
      expect(JSON.stringify(messages)).not.toContain('PRIVATE_CANARY');
    }finally{await service.force();}
  });
});

describe('health request resource cleanup',()=>{
  it('cancels an unhealthy response body and clears its deadline timer',async()=>{
    const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test'});
    const cancel=vi.fn(async()=>{});
    vi.stubGlobal('fetch',vi.fn(async()=>({ok:false,body:{cancel}})));
    vi.useFakeTimers();
    try{
      expect(await createNativeDependencies().health(config,new AbortController().signal)).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
    }finally{vi.useRealTimers();vi.unstubAllGlobals();}
  });
});

describe('launcher lifetime and nonce retirement',()=>{
  it('has no total service lifetime deadline after readiness',async()=>{
    const h=await harness({startupMs:100,shutdownMs:150});h.services[1].emit('message',{protocol:1,type:'worker-ready'});
    await until(async()=>h.output.some(line=>line.startsWith('http')));
    let ended=false;void h.run.then(()=>{ended=true;},()=>{ended=true;});
    await new Promise(resolve=>setTimeout(resolve,140));expect(ended).toBe(false);
    h.controller.abort();await h.run;
  });
  it('an old release racing new acquisitions never removes the new live nonce',async()=>{
    const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test'});
    const first=await acquireLauncherLocks(config);await first.release();
    const next=await acquireLauncherLocks(config);
    const results=await Promise.allSettled([first.release(),...Array.from({length:6},()=>acquireLauncherLocks(config))]);
    expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    await expect(acquireLauncherLocks(config)).rejects.toThrow(/lock/i);await next.release();
  });
});

describe('forced shutdown diagnostics',()=>{
  it('distinguishes verified forced takeover from unknown cleanup without claiming graceful recovery',async()=>{
    const h=await harness();h.controller.abort();h.launcher.force();h.launcher.force();
    await expect(h.run).rejects.toThrow(/forced/i);
    expect(h.output.filter(line=>line==='local:forced-stop')).toHaveLength(1);
    expect(h.output).not.toContain('local:cleanup-uncertain');
  });
  it('formats the forced diagnostic from static allowlisted fields',()=>{
    const output=vi.spyOn(console,'error').mockImplementation(()=>{});
    createNativeDependencies().diagnostic('local','forced-stop');
    expect(JSON.parse(output.mock.calls[0][0] as string)).toEqual({service:'local',code:'forced-stop',message:'Forced shutdown; stalled recovery may be required.'});
  });
});

import { createWebGuardBridge } from '../lib/local/web-bridge';
import { createWebCommandTransport } from '../lib/local/web-transport';
import { createLauncherCommandHost } from '../lib/processing/command-host';
import { createOperationContext } from '../lib/processing/operation';
import { runCommand } from '../lib/processing/subprocess';
describe('ephemeral web guard ownership bridge',()=>{
  it('authenticates registrations, acknowledges before admission and joins owned socket cleanup',async()=>{
    const bridge=await createWebGuardBridge({onCleanupUncertain(){throw new Error('Unexpected uncertainty.');}});
    const transport=createWebCommandTransport(bridge.descriptor),host=createLauncherCommandHost({transport});
    const ctx=createOperationContext({commandHost:host,emit(){}});
    try{
      const result=await runCommand(process.execPath,['-e',"process.stdout.write('ok')"],ctx);
      expect(result.stdout).toBe('ok');await until(async()=>bridge.size===0);
      await host.drain();bridge.seal();await bridge.recover();await bridge.close();
      await expect(fs.access(bridge.descriptor.socketPath)).rejects.toThrow();
    }finally{await host.forceStop();await ctx.scope.close();bridge.seal();await bridge.recover();await bridge.close();}
  });
  it('fails closed on wrong authentication and never admits its payload',async()=>{
    const cwd=await project(),marker=path.join(cwd,'must-not-start');
    const bridge=await createWebGuardBridge({onCleanupUncertain(){}});
    const transport=createWebCommandTransport({...bridge.descriptor,nonce:randomUUID()}),host=createLauncherCommandHost({transport});
    const ctx=createOperationContext({commandHost:host,emit(){}});
    try{
      await expect(runCommand(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'bad')",marker],ctx)).rejects.toThrow();
      await expect(fs.access(marker)).rejects.toThrow();expect(bridge.size).toBe(0);
    }finally{await host.forceStop();await ctx.scope.close();bridge.seal();await bridge.recover();await bridge.close();}
  });
  it('retains a lost cleaned notification until authenticated channel-loss takeover verifies absence',async()=>{
    const bridge=await createWebGuardBridge({onCleanupUncertain(){throw new Error('Unexpected uncertainty.');}});
    const transport=createWebCommandTransport(bridge.descriptor),send=transport.send.bind(transport);
    transport.send=(message,callback)=>{if(message.type==='workload-cleaned'){callback(null);return;}send(message,callback);};
    const host=createLauncherCommandHost({transport}),ctx=createOperationContext({commandHost:host,emit(){}});
    try{
      await runCommand(process.execPath,['-e','process.exit(0)'],ctx);
      expect(bridge.size).toBe(1);await transport.close();await until(async()=>bridge.size===0);
    }finally{await host.forceStop();await ctx.scope.close();bridge.seal();await bridge.recover();await bridge.close();}
  });
});

import { WEB_BRIDGE_ENV, readWebBridgeDescriptor } from '../lib/local/web-transport';
async function webOwnerFixture(descriptor:ReturnType<typeof readWebBridgeDescriptor>){
  const root=await project(),fixture=path.join(root,'owner.ts');
  const code=[
    "import {channel} from 'node:diagnostics_channel';import fs from 'node:fs';",
    "import {runCommand} from '"+path.resolve('lib/processing/subprocess')+"';",
    "import {createOperationContext} from '"+path.resolve('lib/processing/operation')+"';",
    "let guard;channel('child_process').subscribe(e=>{const c=e.process;c.once('spawn',()=>{if(c.spawnargs.some(a=>a.endsWith('/scripts/process-guard.ts'))){guard=c;fs.writeFileSync(process.argv[2]+'/guard',JSON.stringify({pid:c.pid,guardId:c.spawnargs.at(-1)}));}});});",
    "process.on('message',m=>{if(m.type==='kill-guard')guard.kill('SIGKILL');});",
    "const ctx=createOperationContext({emit(){}});",
    "void runCommand(process.execPath,['-e',\"require('node:fs').writeFileSync(process.argv[1],String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\",process.argv[2]+'/payload'],ctx).catch(e=>fs.writeFileSync(process.argv[2]+'/settled',e.constructor.name+':'+e.message)).finally(()=>ctx.scope.close());",
  ].join('\n');
  await fs.writeFile(fixture,code);
  const owner=fork(fixture,[root],{cwd:process.cwd(),execArgv:['--import','tsx'],stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,[WEB_BRIDGE_ENV]:JSON.stringify(descriptor)}});
  const reaped=new Promise<void>(resolve=>owner.once('exit',()=>resolve()));
  let stderr='';owner.stderr!.on('data',chunk=>{if(stderr.length<4096)stderr+=chunk.toString();});
  try{await until(async()=>{
    if(owner.exitCode!==null||owner.signalCode!==null)throw new Error('Fixture early exit: '+(['SyntaxError','Cannot find module','TypeError'].find(category=>stderr.includes(category))??'unknown'));
    if(await fs.access(path.join(root,'settled')).then(()=>true,()=>false))throw new Error('Fixture rejected: '+await fs.readFile(path.join(root,'settled'),'utf8'));
    return fs.access(path.join(root,'payload')).then(()=>true,()=>false);
  });}catch(error){owner.kill('SIGKILL');await reaped;throw error;}
  const raw=JSON.parse(await fs.readFile(path.join(root,'guard'),'utf8')) as {pid:number;guardId:string};
  const identity={...raw,pgid:raw.pid,processStartToken:await guardBirth(raw.pid,raw.guardId)};
  return {root,owner,reaped,identity};
}
describe('web default-host process interruption',()=>{
  for(const loss of ['owner','guard','bridge'])it('verifies real default-host workload cleanup after '+loss+' loss',async()=>{
    const bridge=await createWebGuardBridge({onCleanupUncertain(){throw new Error('Unexpected web cleanup uncertainty.');}});
    let fixture:Awaited<ReturnType<typeof webOwnerFixture>>|undefined;
    try{
      fixture=await webOwnerFixture(bridge.descriptor);
      expect(bridge.size).toBe(1);
      if(loss==='owner'){fixture.owner.kill('SIGKILL');await fixture.reaped;}
      else if(loss==='guard')fixture.owner.send({type:'kill-guard'});
      else{bridge.seal();await bridge.recover();}
      await until(async()=>bridge.size===0);
      if(loss!=='owner')await until(async()=>fs.access(path.join(fixture!.root,'settled')).then(()=>true,()=>false));
      await recoverGuard(fixture.identity,{termGraceMs:0,onCleanupUncertain(){throw new Error('Unexpected independent uncertainty.');}});
    }finally{
      if(fixture){fixture.owner.kill('SIGKILL');await fixture.reaped;}bridge.seal();await bridge.recover();await bridge.close();
      if(fixture)await recoverGuard(fixture.identity,{termGraceMs:0,onCleanupUncertain(){}});
    }
  });
  it('rejects explicit invalid/unreachable descriptors without admitting a workload',async()=>{
    expect(()=>readWebBridgeDescriptor('invalid')).toThrow(/descriptor/i);
    const cwd=await project(),marker=path.join(cwd,'forbidden');
    const transport=createWebCommandTransport({socketPath:path.join(cwd,'absent.sock'),nonce:randomUUID(),sessionId:randomUUID()});
    const host=createLauncherCommandHost({transport}),ctx=createOperationContext({commandHost:host,emit(){}});
    try{await expect(runCommand(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'bad')",marker],ctx)).rejects.toThrow();await expect(fs.access(marker)).rejects.toThrow();}
    finally{await host.forceStop();await ctx.scope.close();}
    expect(resolveLocalConfig(cwd,{NODE_ENV:'test',[WEB_BRIDGE_ENV]:'inherited'}).env[WEB_BRIDGE_ENV]).toBeUndefined();
  });
});

describe('launcher web bridge resource lifecycle',()=>{
  it('passes its private descriptor only to web and closes the owned bridge on normal stop',async()=>{
    let bridge:Awaited<ReturnType<typeof createWebGuardBridge>>|undefined;
    const h=await harness({webBridgeFactory:async(_config,onCleanupUncertain)=>{bridge=await createWebGuardBridge({onCleanupUncertain});return bridge;}});
    expect(h.spawned[0].env[WEB_BRIDGE_ENV]).toBe(JSON.stringify(bridge!.descriptor));
    expect(h.spawned[1].env[WEB_BRIDGE_ENV]).toBeUndefined();
    h.controller.abort();await h.run;await expect(fs.access(bridge!.descriptor.socketPath)).rejects.toThrow();
  });
  it('rolls back its bridge when application startup is only partial',async()=>{
    let bridge:Awaited<ReturnType<typeof createWebGuardBridge>>|undefined;
    const h=await harness({spawnFailure:true,webBridgeFactory:async(_config,onCleanupUncertain)=>{bridge=await createWebGuardBridge({onCleanupUncertain});return bridge;}});
    await expect(h.run).rejects.toThrow(/launch/i);await expect(fs.access(bridge!.descriptor.socketPath)).rejects.toThrow();
  });
  it('keeps the original watchdog armed when web recovery rejects without evidence',async()=>{
    const recover=vi.fn(async()=>{throw new Error('Observer failed.');}),close=vi.fn(async()=>{});
    const h=await harness({webBridgeFactory:async()=>({descriptor:{socketPath:'/private/tmp/fake.sock',sessionId:'session',nonce:'nonce'},seal(){},recover,close})});
    const at=performance.now();h.controller.abort();
    await expect(h.run).rejects.toThrow(/forced/i);
    expect(performance.now()-at).toBeGreaterThanOrEqual(100);
    expect(h.output).toContain('local:cleanup-uncertain');expect(close).toHaveBeenCalled();
  });
});

import { guardFrame } from '../lib/local/web-transport';
describe('web bridge control framing privacy',()=>{
  it('constructs only trusted identity fields and rejects oversized split frames without echo',async()=>{
    const frame=guardFrame({protocol:1,type:'guard-register',guardId:'safe',identity:{guardId:'safe',pid:42,pgid:42,processStartToken:'1',secret:'PRIVATE_CANARY'},secret:'PRIVATE_CANARY'});
    expect(JSON.stringify(frame)).not.toContain('PRIVATE_CANARY');
    const output=vi.spyOn(console,'error').mockImplementation(()=>{}),bridge=await createWebGuardBridge({onCleanupUncertain(){}});
    const socket=net.createConnection(bridge.descriptor.socketPath),closed=new Promise<void>(resolve=>socket.once('close',()=>resolve()));
    const connected=new Promise<void>((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);});void connected.catch(()=>{});
    socket.on('error',()=>{});socket.once('end',()=>socket.destroy());
    try{
      const directory=await fs.stat(path.dirname(bridge.descriptor.socketPath)),entry=await fs.stat(bridge.descriptor.socketPath);
      expect(directory.mode&0o777).toBe(0o700);expect(entry.mode&0o777).toBe(0o600);
      await connected;
      const authenticated=new Promise<void>(resolve=>socket.once('data',()=>resolve()));
      socket.write(JSON.stringify({protocol:1,type:'web-auth',nonce:bridge.descriptor.nonce,sessionId:bridge.descriptor.sessionId})+'\n');
      await authenticated;
      socket.write('PRIVATE_CAN');socket.write('ARY'+ 'x'.repeat(20000));await closed;
      expect(bridge.size).toBe(0);expect(JSON.stringify(output.mock.calls)).not.toContain('PRIVATE_CANARY');
    }finally{socket.destroy();await closed;bridge.seal();await bridge.recover();await bridge.close();}
  });
});

it('arms the first-stop watchdog before dispatching startup cancellation observers',async()=>{
  const timers=vi.spyOn(globalThis,'setTimeout');let armedAtAbort=false;
  const h=await harness({blockPrerequisites:true,onStartupAbort(){armedAtAbort=timers.mock.calls.some(call=>typeof call[1]==='number'&&call[1]>100&&call[1]<=150);}});
  h.controller.abort();await expect(h.run).rejects.toThrow(/forced/i);expect(armedAtAbort).toBe(true);
});

describe('Task9 review regressions',()=>{
  for(const failure of ['error','forced','lost-ack'])it('never calls '+failure+' worker shutdown orderly',async()=>{
    const h=await harness();const worker=h.services[1];
    worker.send=message=>{worker.sent.push(message);if(message.type==='worker-stop'){
      if(failure!=='lost-ack')worker.emit('message',{protocol:1,type:'worker-stopped'});
      worker.completionResult.resolve({admitted:true,code:failure==='error'?1:0,signaled:failure==='forced',spawnError:false});worker.stop();
    }};
    h.controller.abort();await expect(h.run).rejects.toThrow(/worker|shutdown/i);
  });
  it('requires the acknowledged zero-code nonsignal worker completion',async()=>{
    const h=await harness();h.controller.abort();await h.run;expect(h.services[1].sent.some(m=>m.type==='worker-stop')).toBe(true);
  });
  it('joins an unadmitted worker after stop before its first guard-ready event',async()=>{
    const cwd=await supervisorProject();await fs.symlink(path.resolve('node_modules/tsx'),path.join(cwd,'node_modules/tsx'));
    await fs.writeFile(path.join(cwd,'scripts/worker.ts'),"require('node:fs').writeFileSync('worker-admitted','bad');setInterval(()=>{},1000);");
    const service=startLocalService(resolveLocalConfig(cwd,{...process.env,OUTPUTS_DIR:'public/outputs',DB_PATH:'db',JOBS_DATA_DIR:'jobs'}),'worker');service.on('error',()=>{});
    try{service.send({protocol:1,type:'worker-stop',budgetMs:500});
      expect(await Promise.race([service.closed.then(()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),700))])).toBe(true);
      await expect(fs.access(path.join(cwd,'worker-admitted'))).rejects.toThrow();
    }finally{await service.force();}
  });
  it('gives exact owned Redis stop a live reserved budget when application barriers stall',async()=>{
    const calls:Array<{aborted:boolean;budget:number|undefined}>=[],dockerCalls:string[][]=[];let running=false;const id='c'.repeat(64);
    const managed=createManagedRedis(resolveLocalConfig(await project(),{NODE_ENV:'test'}),async(_command,args,signal)=>{
      dockerCalls.push([...args]);if(signal)expect(signal.aborted).toBe(false);
      if(args.includes('ps'))return id;if(args[0]==='inspect')return JSON.stringify([{Id:id,State:{Running:running}}]);
      if(args[0]==='start')running=true;if(args[0]==='stop')running=false;return '';
    },async()=>{});await managed.ready;
    const h=await harness({neverClose:true,shutdownMs:180,redisStop:async(signal,budget)=>{calls.push({aborted:signal.aborted,budget});await managed.stop(signal,budget);}});
    h.controller.abort();await expect(h.run).rejects.toThrow(/forced/i);
    expect(calls).toHaveLength(1);expect(calls[0].aborted).toBe(false);expect(calls[0].budget).toBeGreaterThan(0);expect(h.stopped).toEqual(['owned']);expect(dockerCalls.filter(args=>args[0]==='stop').map(args=>args.at(-1))).toEqual([id]);expect(dockerCalls.at(-1)).toEqual(['inspect',id]);expect(running).toBe(false);
  });
  it('bounds a pending nonce lock release inside the original shutdown lifetime',async()=>{
    const h=await harness({shutdownMs:70,release:()=>new Promise<void>(()=>{})});h.controller.abort();
    expect(await Promise.race([h.run.then(()=> 'normal',()=> 'forced'),new Promise<string>(r=>setTimeout(()=>r('unbounded'),250))])).toBe('forced');
  });
  it('releases a late lock acquisition after its forced result without admitting services',async()=>{
    const acquisition=deferred<{release():Promise<void>}>(),release=vi.fn(async()=>{});
    const h=await harness({shutdownMs:60,locks:()=>acquisition.promise});h.controller.abort();await expect(h.run).rejects.toThrow(/forced/i);
    acquisition.resolve({release});await until(async()=>release.mock.calls.length===1);expect(h.services).toHaveLength(0);
  });
  it('allows a healthy response slower than two seconds within the shared startup window',async()=>{
    const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test',LECTURE_TIMEOUT_STARTUP_MS:'4000'});let completed=0;
    vi.stubGlobal('fetch',vi.fn((_url:string,options:{signal:AbortSignal})=>new Promise<Response>((resolve,reject)=>{
      const abort=()=>{clearTimeout(timer);reject(new Error('Cancelled.'));};
      const timer=setTimeout(()=>{options.signal.removeEventListener('abort',abort);completed++;resolve(new Response(JSON.stringify({status:'healthy',services:{database:true,ffmpeg:true,poppler:true,edgeTts:true,gemini:true}})));},2100);
      options.signal.addEventListener('abort',abort,{once:true});
    })));
    try{expect(await createNativeDependencies().health(config,new AbortController().signal,3500)).toBe(true);expect(completed).toBe(1);}finally{vi.unstubAllGlobals();}
  });
  it('does not overlap probes and waits between completed unready responses',async()=>{
    const starts:number[]=[],budgets:number[]=[];let active=0,maximum=0;
    const h=await harness({startupMs:1500,healthProbe:async(_config,_signal,budget)=>{starts.push(performance.now());budgets.push(budget!);maximum=Math.max(maximum,++active);await new Promise(r=>setTimeout(r,10));active--;return starts.length>=2;}});
    h.services[1].emit('message',{protocol:1,type:'worker-ready'});await until(async()=>h.output.some(s=>s.startsWith('http')));
    h.controller.abort();await h.run;expect(maximum).toBe(1);expect(starts[1]-starts[0]).toBeGreaterThanOrEqual(150);expect(budgets[1]).toBeLessThan(budgets[0]);
  });
});

import * as commandHosts from '../lib/processing/command-host';
describe('Task9 reviewed CLI and native fatal ownership',()=>{
  for(const scenario of ['invalid-port','invalid-outputs','missing-google-key','launcher-lock','port-unavailable','startup-timeout'])it('reports actionable '+scenario+' at the actual CLI without private values',async()=>{
    const cwd=await project();await fs.symlink(path.resolve('node_modules'),path.join(cwd,'node_modules'));
    const env:NodeJS.ProcessEnv={...process.env,NODE_ENV:'test',DB_PATH:path.join(cwd,'db.sqlite'),JOBS_DATA_DIR:path.join(cwd,'jobs'),OUTPUTS_DIR:'public/outputs',GOOGLE_API_KEY:'LOCAL_PRIVATE_CANARY',PORT:'53989'};
    let locks:Awaited<ReturnType<typeof acquireLauncherLocks>>|undefined,server:net.Server|undefined;
    if(scenario==='invalid-port')env.PORT='not-a-number';
    if(scenario==='invalid-outputs')env.OUTPUTS_DIR='LOCAL_PRIVATE_CANARY';
    if(scenario==='missing-google-key')env.GOOGLE_API_KEY=' ';
    if(scenario==='launcher-lock')locks=await acquireLauncherLocks(resolveLocalConfig(cwd,env));
    if(scenario==='port-unavailable'){
      server=net.createServer();await new Promise<void>((resolve,reject)=>{server!.once('error',reject);server!.listen(0,'127.0.0.1',resolve);});env.PORT=String((server.address() as net.AddressInfo).port);
    }
    if(scenario==='startup-timeout'){
      await fs.symlink(path.resolve('scripts'),path.join(cwd,'scripts'));
      const unused=net.createServer();await new Promise<void>(resolve=>unused.listen(0,'127.0.0.1',resolve));const redisPort=(unused.address() as net.AddressInfo).port;await new Promise<void>(resolve=>unused.close(()=>resolve()));
      env.REDIS_URL='redis://127.0.0.1:'+redisPort+'/0';env.LECTURE_TIMEOUT_STARTUP_MS='1500';env.LECTURE_TIMEOUT_SHUTDOWN_MS='3000';
    }
    const child=spawn(process.execPath,['--import','tsx',path.resolve('scripts/local.ts')],{cwd,env,stdio:['ignore','pipe','pipe']});
    let output='';for(const stream of [child.stdout!,child.stderr!])stream.on('data',chunk=>{if(output.length<65536)output+=chunk.toString();});
    const timer=setTimeout(()=>child.kill('SIGKILL'),6000);
    try{const code=await new Promise<number|null>(resolve=>child.once('close',resolve));expect(code).not.toBe(0);
      expect(output).toContain('"code":"'+scenario+'"');expect(output).not.toContain('LOCAL_PRIVATE_CANARY');
    }finally{clearTimeout(timer);await locks?.release();if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));}
  });
  for(const origin of ['prerequisite','cleanup'])it('native '+origin+' uncertainty starts one fatal shutdown window immediately',async()=>{
    const callbacks:Array<()=>void>=[];
    vi.spyOn(commandHosts,'createCommandHost').mockImplementation(options=>{
      const notify=()=>options?.onCleanupUncertain?.({guardId:'fixture',pid:42,pgid:42,processStartToken:'1'});callbacks.push(notify);
      return {run:async()=>{notify();notify();return new Promise<never>(()=>{});},drain:()=>new Promise<void>(()=>{}),forceStop:async()=>{}};
    });
    const output=vi.spyOn(console,'error').mockImplementation(()=>{}),cwd=await project();
    const config=resolveLocalConfig(cwd,{NODE_ENV:'test',GOOGLE_API_KEY:'present',LECTURE_TIMEOUT_STARTUP_MS:'2000',LECTURE_TIMEOUT_SHUTDOWN_MS:'80'});
    const deps=createNativeDependencies();deps.bind=async()=>{};
    if(origin==='cleanup')deps.prerequisites=async()=>{callbacks[1]();callbacks[1]();await new Promise<void>(()=>{});};
    const controller=new AbortController(),launcher=createLocalLauncher(deps),run=launcher.run(config,controller.signal);void run.catch(()=>{});
    try{expect(await Promise.race([run.then(()=> 'normal',()=> 'forced'),new Promise<string>(resolve=>setTimeout(()=>resolve('unbounded'),400))])).toBe('forced');
      expect(output.mock.calls.filter(call=>String(call[0]).includes('cleanup-uncertain'))).toHaveLength(1);
    }finally{controller.abort();launcher.force();await run.catch(()=>{});}
  });
});

describe('reviewed actual worker completion protocol',()=>{
  for(const outcome of ['clean','error','forced','lost-ack'])it('preserves '+outcome+' through the real supervisor and native handle',async()=>{
    const cwd=await supervisorProject();await fs.symlink(path.resolve('node_modules/tsx'),path.join(cwd,'node_modules/tsx'));
    const stop=outcome==='forced'?"process.kill(process.pid,'SIGKILL')":outcome==='error'?"process.exit(1)":"process.disconnect()";
    const complete=outcome==='lost-ack'?stop:"process.send({protocol:1,type:'worker-stopped'},()=>{"+stop+";})";
    await fs.writeFile(path.join(cwd,'scripts/worker.ts'),"process.on('message',m=>{if(m.type==='worker-stop'){"+complete+";}});process.send({protocol:1,type:'worker-ready'});");
    const service=startLocalService(resolveLocalConfig(cwd,{...process.env,OUTPUTS_DIR:'public/outputs',DB_PATH:'db',JOBS_DATA_DIR:'jobs'}),'worker');service.on('error',()=>{});
    const messages:string[]=[];service.on('message',raw=>messages.push((raw as {type:string}).type));
    try{await until(async()=>messages.includes('worker-ready'));service.send({protocol:1,type:'worker-stop',budgetMs:1000});await service.closed;
      expect(await service.completion).toEqual({admitted:true,code:outcome==='forced'?null:outcome==='error'?1:0,signaled:outcome==='forced',spawnError:false});
      expect(messages.includes('worker-stopped')).toBe(outcome!=='lost-ack');
    }finally{await service.force();}
  });
});

it('does not accept a healthy response after the shared startup clock expired before its timer callback',async()=>{
  let calls=0;const h=await harness({startupMs:100,healthProbe:async()=>{if(++calls===1)return false;const until=performance.now()+120;while(performance.now()<until){/* delayed event loop fixture */}return true;}});
  h.services[1].emit('message',{protocol:1,type:'worker-ready'});
  try{await new Promise(resolve=>setTimeout(resolve,180));expect(h.output.some(line=>line.startsWith('http'))).toBe(false);}
  finally{h.controller.abort();await h.run.catch(()=>{});}
});

import * as processGroups from '../lib/processing/process-group';
it('joins a pending birth inspection when a stop seals worker admission',async()=>{
  const birth=deferred<string>();vi.spyOn(processGroups,'guardBirth').mockImplementation(()=>birth.promise);
  const cwd=await supervisorProject();await fs.symlink(path.resolve('node_modules/tsx'),path.join(cwd,'node_modules/tsx'));
  await fs.writeFile(path.join(cwd,'scripts/worker.ts'),"require('node:fs').writeFileSync('worker-admitted','bad');setInterval(()=>{},1000);");
  const service=startLocalService(resolveLocalConfig(cwd,{...process.env,OUTPUTS_DIR:'public/outputs',DB_PATH:'db',JOBS_DATA_DIR:'jobs'}),'worker');service.on('error',()=>{});
  try{await until(async()=>vi.mocked(processGroups.guardBirth).mock.calls.length>0);service.send({protocol:1,type:'worker-stop',budgetMs:1000});
    let closed=false;void service.closed.then(()=>{closed=true;});await new Promise(resolve=>setTimeout(resolve,70));expect(closed).toBe(false);
    birth.resolve('1');await service.closed;expect((await service.completion).admitted).toBe(false);await expect(fs.access(path.join(cwd,'worker-admitted'))).rejects.toThrow();
  }finally{birth.resolve('1');await service.force();}
});

it('reports a nonce-directory release failure as unresolved instead of normal cleanup',async()=>{
  const cwd=await project(),config=resolveLocalConfig(cwd,{NODE_ENV:'test'}),rmdir=fs.rmdir.bind(fs);
  vi.spyOn(fs,'rmdir').mockImplementation(async directory=>{if(String(directory)===config.dbPath+'.local.lock')throw Object.assign(new Error('Private filesystem detail.'),{code:'EACCES'});return rmdir(directory);});
  const h=await harness({shutdownMs:80,locks:()=>acquireLauncherLocks(config)});h.controller.abort();
  await expect(h.run).rejects.toThrow(/forced/i);expect(h.output).toContain('local:cleanup-uncertain');expect(h.output.join(' ')).not.toContain('Private filesystem detail.');
});

it('allows a known lock release to finish inside the original budget after the Redis reserve point',async()=>{
  const h=await harness({shutdownMs:600,release:()=>new Promise<void>(resolve=>setTimeout(resolve,480))});h.controller.abort();await expect(h.run).resolves.toBeUndefined();
});
it('allows a delayed lock acquisition to be released inside the original budget without admitting work',async()=>{
  const acquisition=deferred<{release():Promise<void>}>(),release=vi.fn(async()=>{}),h=await harness({startupMs:1000,shutdownMs:600,locks:()=>acquisition.promise});
  h.controller.abort();const timer=setTimeout(()=>acquisition.resolve({release}),480);
  try{await expect(h.run).resolves.toBeUndefined();expect(release).toHaveBeenCalledOnce();expect(h.services).toHaveLength(0);}finally{clearTimeout(timer);acquisition.resolve({release});}
});

it('rejects cleanup that passes the shutdown clock before its watchdog callback can run',async()=>{
  const h=await harness({shutdownMs:60,release:async()=>{const deadline=performance.now()+100;while(performance.now()<deadline){/* delayed filesystem callback fixture */}}});
  h.controller.abort();await expect(h.run).rejects.toThrow(/forced/i);
});

import Redis from 'ioredis';
describe('Task9 fix round 2 Redis ownership budget',()=>{
  for(const mode of ['external','preexisting'])it('preserves the full worker drain budget for '+mode+' Redis',async()=>{
    const h=await harness({shutdownMs:400,startupMs:1000,preexisting:mode==='preexisting',redisUrl:mode==='external'?'redis://127.0.0.1:6380/0':undefined});
    expect(h.config.managedRedis).toBe(mode==='preexisting');
    const worker=h.services[1],budgets:number[]=[];let watchdog:ReturnType<typeof setTimeout>|undefined,draining:ReturnType<typeof setTimeout>|undefined;
    worker.send=message=>{
      worker.sent.push(message);if(message.type!=='worker-stop'||budgets.length)return;
      const budget=Number(message.budgetMs);budgets.push(budget);
      const finish=(clean:boolean)=>{clearTimeout(watchdog);clearTimeout(draining);if(clean)worker.emit('message',{protocol:1,type:'worker-stopped'});worker.completionResult.resolve({admitted:true,code:clean?0:1,signaled:false,spawnError:false});worker.stop();};
      watchdog=setTimeout(()=>finish(false),budget);draining=setTimeout(()=>finish(true),345);
    };
    try{h.controller.abort();await expect(h.run).resolves.toBeUndefined();expect(budgets[0]).toBeGreaterThan(345);expect(budgets[0]).toBeLessThanOrEqual(400);expect(h.stopped).toEqual([]);}
    finally{clearTimeout(watchdog);clearTimeout(draining);h.controller.abort();}
  });
  it('forwards live native ownership rather than snapshotting managed configuration',async()=>{
    const id='d'.repeat(64);let running=false;
    vi.spyOn(commandHosts,'createCommandHost').mockImplementation(()=>({
      async run(_command,args){let stdout='';if(args.includes('ps'))stdout=id;else if(args[0]==='inspect')stdout=JSON.stringify([{Id:id,State:{Running:running}}]);else if(args[0]==='start')running=true;else if(args[0]==='stop')running=false;return {stdout,stderr:'',stderrTruncated:false};},
      drain:async()=>{},forceStop:async()=>{},
    }));
    vi.spyOn(Redis.prototype,'connect').mockResolvedValue(undefined);vi.spyOn(Redis.prototype,'ping').mockImplementation(async()=> 'PONG');vi.spyOn(Redis.prototype,'disconnect').mockImplementation(()=>{});
    const config=resolveLocalConfig(await project(),{NODE_ENV:'test'}),deps=createNativeDependencies(),locks=await deps.locks(config),signal=new AbortController().signal;
    try{
      const owned=await deps.redis(config,signal);expect(owned.ownsContainer).toBe(false);await owned.ready;expect(owned.ownsContainer).toBe(true);
      await owned.stop(signal,5000);expect(owned.ownsContainer).toBe(false);
      running=true;const preexisting=await deps.redis(config,signal);await preexisting.ready;expect(preexisting.ownsContainer).toBe(false);await preexisting.stop(signal,5000);expect(running).toBe(true);
    }finally{await locks.release();}
  });
});

describe('final review dependency prerequisites',()=>{
  it('rejects missing pdftotext while keeping LibreOffice optional',async()=>{
    const config=resolveLocalConfig(await project(),{NODE_ENV:'test',GOOGLE_API_KEY:'present'}),seen:string[]=[];
    await expect(checkLocalPrerequisites(config,new AbortController().signal,async command=>{
      seen.push(command);if(command==='pdftotext')throw Object.assign(new Error('missing pdftotext'),{code:'ENOENT'});return '';
    })).rejects.toThrow('missing pdftotext');
    expect(seen).toContain('pdftotext');expect(seen).not.toContain('soffice');
  });
  for(const kind of ['timeout','shutdown'])it('joins an admitted dependency command on '+kind+' with its canonical reason',async()=>{
    let admitted=false,joined=false;const contexts:import('../lib/processing/operation').OperationContext[]=[];
    vi.spyOn(commandHosts,'createCommandHost').mockImplementation(()=>({run:async(_command,_args,ctx)=>{
      contexts.push(ctx);admitted=true;
      let release!:()=>void;ctx.scope.track(new Promise<void>(resolve=>{release=resolve;}));
      await new Promise<void>((resolve,reject)=>{
        const abort=()=>{setTimeout(()=>{joined=true;release();},25);reject(ctx.signal.reason);};
        ctx.signal.addEventListener('abort',abort,{once:true});if(ctx.signal.aborted)abort();
      });return {stdout:'',stderr:'',stderrTruncated:false};
    },drain:async()=>{},forceStop:async()=>{}}));
    const config=resolveLocalConfig(await project(),{NODE_ENV:'test',GOOGLE_API_KEY:'present',LECTURE_TIMEOUT_DEPENDENCY_MS:'20'});
    const deps=createNativeDependencies(),locks=await deps.locks(config),controller=new AbortController();
    const running=deps.prerequisites(config,controller.signal);void running.catch(()=>{});
    try{
      if(kind==='shutdown'){await until(async()=>admitted);controller.abort(new ShutdownError());}
      const outcome=await Promise.race([running.catch(error=>error),new Promise<Error>(resolve=>setTimeout(()=>resolve(new Error('unbounded dependency')),250))]);
      expect(outcome?.constructor.name).toBe(kind==='timeout'?'OperationTimeoutError':'ShutdownError');
      expect(joined).toBe(true);expect(contexts).toHaveLength(1);expect(contexts[0].deadlineMs).not.toBeNull();
    }finally{if(!controller.signal.aborted)controller.abort(new ShutdownError());await running.catch(()=>{});await locks.release();}
  });
});

describe('final review ordinary web TERM grace',()=>{
  for(const mode of ['delayed-exit','resistant','second-signal'])it('preserves the original deadline for '+mode,async()=>{
    const root=await project(),term=path.join(root,'term'),exited=path.join(root,'exited'),admitted=path.join(root,'admitted');
    let handoffs=0,uncertainties=0;
    const bridge=await createWebGuardBridge({onCleanupUncertain(){uncertainties++;},onHandoff(){handoffs++;}});
    const transport=createWebCommandTransport(bridge.descriptor),host=createLauncherCommandHost({transport}),ctx=createOperationContext({commandHost:host,emit(){}});
    const body="const fs=require('node:fs');fs.writeFileSync(process.argv[1],'ready');process.on('SIGTERM',()=>{if(!fs.existsSync(process.argv[2]))fs.writeFileSync(process.argv[2],String(Date.now()));"+(mode==='delayed-exit'?"setTimeout(()=>{fs.writeFileSync(process.argv[3],'done');process.exit(0);},350);":"")+"});setInterval(()=>{},1000);";
    const command=runCommand(process.execPath,['-e',body,admitted,term,exited],ctx).catch(error=>error);
    try{
      await until(async()=>fs.access(admitted).then(()=>true,()=>false));const at=performance.now();
      bridge.seal();
      const recovery=bridge.recover();
      if(mode==='second-signal'){await until(async()=>fs.access(term).then(()=>true,()=>false));await new Promise(resolve=>setTimeout(resolve,100));await bridge.recover(true);}
      await recovery;await command;
      expect(await fs.readFile(term,'utf8')).toMatch(/^\d+$/);
      const elapsed=performance.now()-at;
      if(mode==='delayed-exit'){expect(await fs.readFile(exited,'utf8')).toBe('done');expect(elapsed).toBeGreaterThanOrEqual(350);expect(elapsed).toBeLessThan(4500);}
      if(mode==='resistant'){expect(elapsed).toBeGreaterThanOrEqual(4900);expect(elapsed).toBeLessThan(7500);}
      if(mode==='second-signal')expect(elapsed).toBeLessThan(2500);
      expect(bridge.size).toBe(0);expect(handoffs).toBe(1);expect(uncertainties).toBe(0);
    }finally{await bridge.recover(true);await host.forceStop();await command;await ctx.scope.close();await bridge.close();}
  });
});

describe('final review owned listener admission',()=>{
  it('does not unlock URL or intake from a healthy incumbent before owned web startup',async()=>{
    const h=await harness({startupMs:1500});h.services[0].listenerReady=false;h.services[1].emit('message',{protocol:1,type:'worker-ready'});
    try{await new Promise(resolve=>setTimeout(resolve,300));expect(h.output.some(line=>line.startsWith('http'))).toBe(false);expect(h.services[1].sent.some(msg=>msg.type==='worker-start')).toBe(false);
      h.services[0].emit('exit',null);await expect(h.run).rejects.toThrow(/service/i);
    }finally{h.controller.abort();await h.run.catch(()=>{});}
  });
  it('rechecks ownership after awaited healthy HTTP before admission',async()=>{
    const health=deferred<boolean>(),h=await harness({startupMs:2000,healthProbe:()=>health.promise});
    h.services[1].emit('message',{protocol:1,type:'worker-ready'});h.services[0].listenerReady=false;health.resolve(true);
    try{await new Promise(resolve=>setTimeout(resolve,100));expect(h.output.some(line=>line.startsWith('http'))).toBe(false);expect(h.services[1].sent.some(msg=>msg.type==='worker-start')).toBe(false);}
    finally{h.controller.abort();await h.run;}
  });
  it('requires a native owned-listener proof even when a dependency omits ready',async()=>{
    const h=await harness({startupMs:1000});Object.assign(h.services[0],{ready:undefined});h.services[1].emit('message',{protocol:1,type:'worker-ready'});
    try{await new Promise(resolve=>setTimeout(resolve,100));expect(h.output.some(line=>line.startsWith('http'))).toBe(false);}
    finally{h.controller.abort();await h.run;}
  });
  it('proves a real owned endpoint, rejects identity mismatches, and propagates cancellation',async()=>{
    const cwd=await supervisorProject(),server=net.createServer();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=(server.address() as net.AddressInfo).port;await new Promise<void>(resolve=>server.close(()=>resolve()));
    await fs.writeFile(path.join(cwd,'node_modules/next/dist/bin/next'),"require('node:net').createServer().listen(Number(process.env.PORT),process.env.HOST,()=>require('node:fs').writeFileSync('admitted','ready')); ");
    const originalBirth=processGroups.guardBirth,identities:Array<{pid:number;guardId:string;processStartToken:string}>=[];
    vi.spyOn(processGroups,'guardBirth').mockImplementation(async(pid,guardId)=>{const processStartToken=await originalBirth(pid,guardId);identities.push({pid,guardId,processStartToken});return processStartToken;});
    const config=resolveLocalConfig(cwd,{...process.env,NODE_ENV:'test',OUTPUTS_DIR:'public/outputs',DB_PATH:'state/test.db',JOBS_DATA_DIR:'data/jobs',PORT:String(port)}),service=startLocalService(config,'web');service.on('error',()=>{});
    try{await until(async()=>fs.access(path.join(cwd,'admitted')).then(()=>true,()=>false));
      expect(await service.ready!(new AbortController().signal,2000)).toBe(true);
      const id={...identities[0],pgid:identities[0].pid};
      await expect(processGroups.ownedListener({...id,processStartToken:'0'},'127.0.0.1',port,new AbortController().signal,2000)).rejects.toThrow();
      await expect(processGroups.ownedListener({...id,guardId:'wrong'},'127.0.0.1',port,new AbortController().signal,2000)).rejects.toThrow();
      expect(await processGroups.ownedListener(id,'127.0.0.1',port+1,new AbortController().signal,2000)).toBe(false);
      const stopped=new AbortController();stopped.abort(new ShutdownError());
      await expect(service.ready!(stopped.signal,2000)).rejects.toBe(stopped.signal.reason);
    }finally{await service.force();}
    expect(await service.ready!(new AbortController().signal,2000)).toBe(false);
  });
});

it('marks original startup cancellation as intentional shutdown rather than dependency timeout',async()=>{
  let reason:unknown;
  const h=await harness({blockPrerequisites:true,onStartupAbort(){reason=h.prerequisites.mock.calls[0][1].reason;}});
  h.controller.abort();await h.run.catch(()=>{});expect(reason).toBeInstanceOf(ShutdownError);
});

it('preserves a healthy ordinary incumbent winning the precheck/startup gap without URL or intake',async()=>{
  const cwd=await supervisorProject(),incumbent=net.createServer(socket=>socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n'+JSON.stringify({status:'healthy',services:{database:true,ffmpeg:true,poppler:true,edgeTts:true,gemini:true}})));
  const probe=net.createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as net.AddressInfo).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
  await fs.writeFile(path.join(cwd,'node_modules/next/dist/bin/next'),"setTimeout(()=>require('node:net').createServer().on('error',()=>process.exit(1)).listen(Number(process.env.PORT),process.env.HOST),300);");
  const config=resolveLocalConfig(cwd,{...process.env,NODE_ENV:'test',OUTPUTS_DIR:'public/outputs',DB_PATH:'state/test.db',JOBS_DATA_DIR:'data/jobs',REDIS_URL:'redis://127.0.0.1:16379/0',PORT:String(port),LECTURE_TIMEOUT_STARTUP_MS:'5000',LECTURE_TIMEOUT_SHUTDOWN_MS:'5000'});
  const deps=createNativeDependencies(),originalBind=deps.bind,worker=new FakeService(),urls:string[]=[];
  deps.bind=async value=>{await originalBind(value);await new Promise<void>(resolve=>incumbent.listen(port,'127.0.0.1',resolve));};
  deps.prerequisites=async()=>{};deps.redis=async()=>({ownsContainer:false,stop:async()=>{}});deps.initialize=async()=>{};deps.webBridge=undefined;
  deps.start=(value,kind)=>{if(kind==='web')return startLocalService(value,kind);queueMicrotask(()=>worker.emit('message',{protocol:1,type:'worker-ready'}));return worker;};
  deps.url=url=>urls.push(url);deps.diagnostic=()=>{};
  try{await expect(createLocalLauncher(deps).run(config,new AbortController().signal)).rejects.toThrow(/service/i);expect(urls).toEqual([]);expect(worker.sent.some(msg=>msg.type==='worker-start')).toBe(false);expect(incumbent.listening).toBe(true);}
  finally{await new Promise<void>(resolve=>incumbent.close(()=>resolve()));}
});

it('refuses the dual-family localhost incumbent even when its healthy HTTP wins DNS selection',async()=>{
  const dns=await import('node:dns'),oldOrder=dns.getDefaultResultOrder();dns.setDefaultResultOrder('ipv4first');
  const cwd=await supervisorProject(),controller=new AbortController(),worker=new FakeService(),urls:string[]=[];
  const http=await import('node:http'),incumbent=http.createServer((_request,response)=>{response.setHeader('Content-Type','application/json');response.end(JSON.stringify({status:'healthy',services:{database:true,ffmpeg:true,poppler:true,edgeTts:true,gemini:true}}));});
  const probe=net.createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as net.AddressInfo).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
  await fs.writeFile(path.join(cwd,'node_modules/next/dist/bin/next'),"const http=require('node:http');http.createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end(JSON.stringify({status:'unhealthy',services:{database:false,ffmpeg:false,poppler:false,edgeTts:false,gemini:false}}));}).listen(Number(process.env.PORT),process.env.HOST==='localhost'?'::1':process.env.HOST);");
  const config=resolveLocalConfig(cwd,{...process.env,NODE_ENV:'test',HOST:'localhost',PORT:String(port),OUTPUTS_DIR:'public/outputs',DB_PATH:'state/test.db',JOBS_DATA_DIR:'data/jobs',REDIS_URL:'redis://127.0.0.1:16379/0',LECTURE_TIMEOUT_STARTUP_MS:'5000',LECTURE_TIMEOUT_SHUTDOWN_MS:'5000'});
  const deps=createNativeDependencies(),bind=deps.bind;let web:LocalService|undefined;
  deps.bind=async value=>{await bind(value);await new Promise<void>(resolve=>incumbent.listen(port,'127.0.0.1',resolve));};
  deps.prerequisites=async()=>{};deps.redis=async()=>({ownsContainer:false,stop:async()=>{}});deps.initialize=async()=>{};deps.webBridge=undefined;
  deps.start=(value,kind)=>{if(kind==='web')return web=startLocalService(value,kind);queueMicrotask(()=>worker.emit('message',{protocol:1,type:'worker-ready'}));return worker;};
  deps.url=url=>{urls.push(url);controller.abort();};deps.diagnostic=()=>{};
  try{await createLocalLauncher(deps).run(config,controller.signal).catch(()=>{});expect(urls).toEqual([]);expect(worker.sent.some(m=>m.type==='worker-start')).toBe(false);expect(incumbent.listening).toBe(true);}
  finally{dns.setDefaultResultOrder(oldOrder);controller.abort();await web?.force();incumbent.closeAllConnections();await new Promise<void>(resolve=>incumbent.close(()=>resolve()));}
});

it.each(['localhost','::1'])('uses the single owned numeric endpoint for ordinary %s web readiness and URL',async host=>{
  const cwd=await supervisorProject(),controller=new AbortController(),worker=new FakeService(),urls:string[]=[];
  const probe=net.createServer();await new Promise<void>(resolve=>probe.listen(0,host==='::1'?'::1':'127.0.0.1',resolve));const port=(probe.address() as net.AddressInfo).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
  let incumbentRequests=0;const http=await import('node:http'),incumbent=host==='::1'?http.createServer((_request,response)=>{incumbentRequests++;response.setHeader('Content-Type','application/json');response.end(JSON.stringify({status:'healthy',services:{database:true,ffmpeg:true,poppler:true,edgeTts:true,gemini:true}}));}):undefined;
  if(incumbent)await new Promise<void>(resolve=>incumbent.listen(port,'127.0.0.1',resolve));else await fs.writeFile(path.join(cwd,'owned-healthy'),'');
  await fs.writeFile(path.join(cwd,'node_modules/next/dist/bin/next'),"const fs=require('node:fs'),http=require('node:http');const s=http.createServer((q,r)=>{const ok=fs.existsSync('owned-healthy');r.setHeader('Content-Type','application/json');r.end(JSON.stringify({status:ok?'healthy':'unhealthy',services:{database:ok,ffmpeg:ok,poppler:ok,edgeTts:ok,gemini:ok}}));fs.writeFileSync('owned-health-hit','');});s.listen(Number(process.env.PORT),process.env.HOST,()=>fs.writeFileSync('owned-address',JSON.stringify(s.address())));");
  const config=resolveLocalConfig(cwd,{...process.env,NODE_ENV:'test',HOST:host,PORT:String(port),OUTPUTS_DIR:'public/outputs',DB_PATH:'state/test.db',JOBS_DATA_DIR:'data/jobs',REDIS_URL:'redis://127.0.0.1:16379/0',LECTURE_TIMEOUT_STARTUP_MS:'5000',LECTURE_TIMEOUT_SHUTDOWN_MS:'5000'});
  const deps=createNativeDependencies();let web:LocalService|undefined;
  deps.prerequisites=async()=>{};deps.redis=async()=>({ownsContainer:false,stop:async()=>{}});deps.initialize=async()=>{};deps.webBridge=undefined;
  deps.start=(value,kind)=>{if(kind==='web')return web=startLocalService(value,kind);queueMicrotask(()=>worker.emit('message',{protocol:1,type:'worker-ready'}));return worker;};
  deps.url=url=>{urls.push(url);controller.abort();};deps.diagnostic=()=>{};
  const run=createLocalLauncher(deps).run(config,controller.signal);void run.catch(()=>{});
  try{
    if(incumbent){await until(()=>fs.access(path.join(cwd,'owned-health-hit')).then(()=>true,()=>false));expect(urls).toEqual([]);expect(worker.sent.some(m=>m.type==='worker-start')).toBe(false);expect(incumbentRequests).toBe(0);await fs.writeFile(path.join(cwd,'owned-healthy'),'');}
    await run;expect(urls).toEqual(['http://'+(host==='::1'?'[::1]':'127.0.0.1')+':'+port]);expect(JSON.parse(await fs.readFile(path.join(cwd,'owned-address'),'utf8'))).toMatchObject({address:host==='::1'?'::1':'127.0.0.1',port});expect(worker.sent.some(m=>m.type==='worker-start')).toBe(true);expect(incumbentRequests).toBe(0);
  }
  finally{controller.abort();await web?.force();await run.catch(()=>{});if(incumbent){incumbent.closeAllConnections();await new Promise<void>(resolve=>incumbent.close(()=>resolve()));}}
});

it('keeps owned Redis cleanup under shutdown cancellation rather than restarting a startup dependency deadline',async()=>{
  const id='e'.repeat(64);let running=false;
  vi.spyOn(commandHosts,'createCommandHost').mockImplementation(()=>({
    async run(_command,args,ctx){
      let stdout='';if(args.includes('ps'))stdout=id;else if(args[0]==='inspect')stdout=JSON.stringify([{Id:id,State:{Running:running}}]);else if(args[0]==='start')running=true;
      else if(args[0]==='stop'){
        await new Promise<void>((resolve,reject)=>{const done=()=>{clearTimeout(timer);reject(ctx.signal.reason);};const timer=setTimeout(()=>{ctx.signal.removeEventListener('abort',done);resolve();},40);ctx.signal.addEventListener('abort',done,{once:true});});running=false;
      }
      return {stdout,stderr:'',stderrTruncated:false};
    },drain:async()=>{},forceStop:async()=>{},
  }));
  vi.spyOn(Redis.prototype,'connect').mockResolvedValue(undefined);vi.spyOn(Redis.prototype,'ping').mockImplementation(async()=> 'PONG');vi.spyOn(Redis.prototype,'disconnect').mockImplementation(()=>{});
  const config=resolveLocalConfig(await project(),{NODE_ENV:'test',LECTURE_TIMEOUT_DEPENDENCY_MS:'10',LECTURE_TIMEOUT_SHUTDOWN_MS:'1000'}),deps=createNativeDependencies(),locks=await deps.locks(config),signal=new AbortController().signal;
  try{const redis=await deps.redis(config,signal);await redis.ready;expect(redis.ownsContainer).toBe(true);await redis.stop(signal,1000);expect(running).toBe(false);}finally{await locks.release();}
});

it('cancels and reaps an admitted owned-listener inspector before returning its original shutdown reason',async()=>{
  const cwd=await project(),wrapper=path.join(cwd,'inspector'),marker=path.join(cwd,'inspector-admitted');
  await fs.writeFile(wrapper,'#!'+process.execPath+'\n'+"require('node:fs').writeFileSync("+JSON.stringify(marker)+",String(process.pid));setInterval(()=>{},1000);",{mode:0o755});
  const previous=process.env.PYTHON;process.env.PYTHON=wrapper;const controller=new AbortController();
  const inspecting=processGroups.ownedListener({guardId:'fixture',pid:42,pgid:42,processStartToken:'1'},'127.0.0.1',3000,controller.signal,2000);void inspecting.catch(()=>{});
  try{await until(async()=>fs.access(marker).then(()=>true,()=>false));const pid=Number(await fs.readFile(marker,'utf8'));controller.abort(new ShutdownError());
    await expect(inspecting).rejects.toBe(controller.signal.reason);expect(()=>process.kill(pid,0)).toThrow();
  }finally{controller.abort(new ShutdownError());await inspecting.catch(()=>{});if(previous===undefined)delete process.env.PYTHON;else process.env.PYTHON=previous;}
});
