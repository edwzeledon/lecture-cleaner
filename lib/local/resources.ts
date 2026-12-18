import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { LocalConfig } from './config';
import net from 'node:net';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { createCommandHost } from '../processing/command-host';
import { armCleanupWatchdog, guardBirth, ownedListener, recoverGuard } from '../processing/process-group';
import { createOperationContext, runOperation } from '../processing/operation';
import type { GuardIdentity } from '../processing/command-types';
import { writeDiagnostic } from '../processing/diagnostics';
import { initializeDatabase } from '../db/schema';
import type { LauncherDependencies, LocalService, ServiceCompletion } from './launcher';
import { createWebGuardBridge } from './web-bridge';
import { LocalLauncherError, writeLocalFailure } from './failures';
import { readWebBridgeDescriptor, WEB_BRIDGE_ENV } from './web-transport';


async function acquireLock(directory: string): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(directory),{recursive:true});
  const nonce = randomUUID(), filename = 'owner-' + nonce + '.json';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.mkdir(directory);
      try { await fs.writeFile(path.join(directory,filename),JSON.stringify({pid:process.pid,nonce}),{flag:'wx',mode:0o600}); }
      catch (error) { await fs.rmdir(directory).catch(() => {}); throw error; }
      return async () => {
        const own = path.join(directory,filename);
        try {
          const owner = JSON.parse(await fs.readFile(own,'utf8'));
          if (owner.nonce !== nonce || owner.pid !== process.pid) return;
          await fs.unlink(own);
          await fs.rmdir(directory).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // A unique immutable owner filename is the compare-and-delete token. Only
    // the claimant that unlinks that exact stale token may remove the empty dir.
    try {
      const names = await fs.readdir(directory);
      if (names.length !== 1 || !/^owner-[a-zA-Z0-9-]+\.json$/.test(names[0])) throw new Error();
      const owner = JSON.parse(await fs.readFile(path.join(directory,names[0]),'utf8'));
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 1 || typeof owner.nonce !== 'string' || names[0] !== 'owner-'+owner.nonce+'.json') throw new Error();
      try { process.kill(owner.pid,0); throw new Error(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      await fs.unlink(path.join(directory,names[0]));
      await fs.rmdir(directory);
    } catch { throw new LocalLauncherError('launcher-lock'); }
  }
  throw new LocalLauncherError('launcher-lock');
}
export async function acquireLauncherLocks(config: LocalConfig): Promise<{release():Promise<void>}> {
  const project = await acquireLock(path.join(config.cwd,'.lecture-cleaner-local.lock'));
  try {
    const database = await acquireLock(config.dbPath+'.local.lock');
    return {async release() { try {await database();} finally {await project();} }};
  } catch (error) {await project(); throw error;}
}



type Command = (command:string,args:readonly string[],signal?:AbortSignal)=>Promise<string>;
export async function checkLocalPrerequisites(config:LocalConfig,signal:AbortSignal,command:Command):Promise<void> {
  if(!config.env.GOOGLE_API_KEY?.trim())throw new LocalLauncherError('missing-google-key');
  for(const executable of ['ffmpeg','ffprobe','pdftoppm','pdfinfo','pdftotext']){
    signal.throwIfAborted();await command(executable,[executable.startsWith('pdf')?'-v':'-version'],signal);
  }
  signal.throwIfAborted();await command(config.env.PYTHON||'python3',['-c','import edge_tts; from PIL import Image'],signal);
}
export function bindLocalPort(config:LocalConfig):Promise<void> {
  return new Promise((resolve,reject)=>{
    const server=net.createServer();
    server.once('error',()=>reject(new LocalLauncherError('port-unavailable')));
    server.listen({host:config.host,port:config.port,exclusive:true},()=>server.close(error=>error?reject(new Error('Local port check failed.')):resolve()));
  });
}
export function healthReady(value:unknown):boolean {
  const data=value as {status?:unknown;services?:Record<string,unknown>};
  return !!data&&data.status==='healthy'&&['database','ffmpeg','poppler','edgeTts','gemini'].every(key=>data.services?.[key]===true);
}
/** ID is recorded before docker start; create never starts the Redis workload. */
export function createManagedRedis(config:LocalConfig,command:Command,ping:()=>Promise<void>,signal:AbortSignal=new AbortController().signal) {
  let owned:string|undefined;
  const compose=['compose','--project-directory',config.cwd,
    ...(config.testComposeProject ? ['-p',config.testComposeProject] : []),
    '-f',path.join(config.cwd,config.testComposeProject ? 'compose.test.yaml' : 'compose.yaml')];
  const ids=async(signal?:AbortSignal)=>{
    const result=(await command('docker',[...compose,'ps','--all','--quiet','redis'],signal)).trim();
    if(result&&!/^[a-f0-9]{12,64}$/.test(result))throw new Error('Redis container identity unavailable.');
    return result;
  };
  const inspect=async(id:string,signal?:AbortSignal)=>{
    const rows:unknown=JSON.parse(await command('docker',['inspect',id],signal));
    const value=(rows as Array<{Id?:unknown;State?:{Running?:unknown}}>)?.[0];
    if(!Array.isArray(rows)||rows.length!==1||value?.Id!==id||typeof value.State?.Running!=='boolean')throw new Error('Redis container identity unavailable.');
    return value.State.Running;
  };
  const ready=(async()=>{
    if(config.managedRedis){
      await command('docker',['compose','version']);await command('docker',['info','--format','{{.ServerVersion}}']);
      let id=await ids();
      if(!id){await command('docker',[...compose,'create','--no-recreate','redis']);id=await ids();}
      if(!id)throw new Error('Redis container identity unavailable.');
      if(!await inspect(id)){owned=id;await command('docker',['start',id]);}
    }
    while(true){
      signal.throwIfAborted();
      try{await ping();break;}catch{signal.throwIfAborted();await new Promise<void>((resolve,reject)=>{
        const cancel=()=>{clearTimeout(timer);signal.removeEventListener('abort',cancel);reject(signal.reason);};
        const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},50);
        signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
      });}
    }
  })();
  void ready.catch(()=>{});
  return {get ownsContainer(){return owned!==undefined;},ready,async stop(signal:AbortSignal,budgetMs=5000){
    const stopAt=performance.now()+Math.max(0,budgetMs);
    await ready.catch(()=>{});
    if(!owned)return;
    if(await ids(signal)!==owned)throw new Error('Redis container identity changed; preserving replacement.');
    await inspect(owned,signal);
    await command('docker',['stop','--time',String(Math.max(0,Math.min(3,Math.floor((stopAt-performance.now())/1000)-1))),owned],signal);
    if(await inspect(owned,signal))throw new Error('Redis container stop could not be verified.');
    owned=undefined;
  }};
}

/** Direct child supervisor is the anchored group leader; payload starts only after birth authentication. */
export function startLocalService(config:LocalConfig,kind:'web'|'worker'):LocalService {
  const events=new EventEmitter(),force=new AbortController();
  const serviceEnv={...config.env};
  if(kind==='worker')delete serviceEnv[WEB_BRIDGE_ENV];
  const guardId=kind==='web'&&serviceEnv[WEB_BRIDGE_ENV]!==undefined?readWebBridgeDescriptor(serviceEnv[WEB_BRIDGE_ENV]!).sessionId:randomUUID();
  let termDeadline=Infinity;
  let identity:GuardIdentity|undefined,admitted=false,stopping=false,recovering:Promise<void>|undefined,preparing:Promise<void>|undefined;
  let releaseClose!:()=>void,releaseBarrier!:()=>void,complete!:(result:ServiceCompletion)=>void;
  let completionRecorded=false;
  const completion=new Promise<ServiceCompletion>(resolve=>{complete=result=>{if(!completionRecorded){completionRecorded=true;resolve(result);}};});
  const childClosed=new Promise<void>(resolve=>{releaseClose=resolve;});
  const barrier=new Promise<void>(resolve=>{releaseBarrier=resolve;});
  const child=fork(path.join(config.cwd,'scripts/local.ts'),['--local-supervisor',kind,guardId],{
    cwd:config.cwd,detached:true,execArgv:[],stdio:['ignore','pipe','pipe','ipc'],
    env:{...serviceEnv,HOST:config.host,PORT:String(config.port),NODE_OPTIONS:'',LECTURE_GUARD_LAUNCH:guardId,
      ...(kind==='worker'?{LECTURE_WORKER_START_PAUSED:'1'}:{})},
  });
  const send=(message:Record<string,unknown>)=>{
    if(child.connected)child.send({protocol:1,guardId,...message},error=>{if(error)beginRecovery();});
  };
  function beginRecovery(){
    if(recovering)return recovering;
    stopping=true;termDeadline=Math.min(termDeadline,performance.now()+5000);
    recovering=(async()=>{
      if(admitted&&identity)await recoverGuard(identity,{termGraceMs:force.signal.aborted?0:Math.max(0,Math.ceil(termDeadline-performance.now())),force:force.signal,
        onCleanupUncertain(){events.emit('error',new Error('Application cleanup uncertain.'));}});
      else{complete({admitted:false,code:0,signaled:false,spawnError:false});child.kill('SIGKILL');} // unadmitted direct child only
      await preparing;await childClosed;releaseBarrier();
    })();
    void recovering.catch(()=>events.emit('error',new Error('Application cleanup failed.')));
    return recovering;
  }
  child.stdout!.on('data',chunk=>events.emit('data',chunk));child.stderr!.on('data',chunk=>events.emit('data',chunk));
  child.stdout!.on('error',()=>events.emit('error',new Error('Application output unavailable.')));
  child.stderr!.on('error',()=>events.emit('error',new Error('Application output unavailable.')));
  child.on('error',()=>{complete({admitted,code:null,signaled:false,spawnError:true});events.emit('error',new Error('Application launch failed.'));void beginRecovery();});
  // Node 22 can omit ChildProcess close after an explicit IPC disconnect. Join
  // reap, both pipe closures and IPC independently; none proves group cleanup.
  const reaped=new Promise<void>(resolve=>{child.once('exit',()=>resolve());child.once('error',()=>{if(!child.pid)resolve();});});
  const captures=[child.stdout!,child.stderr!].map(stream=>new Promise<void>(resolve=>stream.once('close',()=>resolve())));
  const disconnected=new Promise<void>(resolve=>child.once('disconnect',()=>resolve()));
  void Promise.all([reaped,...captures,disconnected]).then(releaseClose);
  child.once('close',()=>{void beginRecovery();});
  child.once('exit',()=>{if(admitted)complete({admitted:true,code:null,signaled:true,spawnError:false});events.emit('exit',null);void beginRecovery();});
  child.once('disconnect',()=>{if(admitted)complete({admitted:true,code:null,signaled:true,spawnError:false});events.emit('exit',null);void beginRecovery();});
  child.on('message',raw=>{
    const msg=raw as {protocol?:number;type?:string;guardId?:string;payload?:unknown;code?:unknown;signaled?:unknown;spawnError?:unknown};
    if(!msg||msg.protocol!==1||msg.guardId!==guardId)return;
    if(msg.type==='guard-ready'&&!identity&&!stopping){
      preparing=guardBirth(child.pid!,guardId).then(birth=>{
        if(stopping)return;
        identity={guardId,pid:child.pid!,pgid:child.pid!,processStartToken:birth};
        admitted=true;send({type:'guard-start',birth});
      }).catch(()=>{if(!stopping){events.emit('error',new Error('Application identity unavailable.'));void beginRecovery();}});
    }else if(msg.type==='application-exit'){
      const result:ServiceCompletion={admitted,code:Number.isSafeInteger(msg.code)?msg.code as number:null,signaled:msg.signaled!==false,spawnError:msg.spawnError!==false};
      complete(result);events.emit('exit',result);void beginRecovery();
    }
    else if(msg.type==='worker-message'&&kind==='worker')events.emit('message',msg.payload);
  });
  return {
    closed:barrier,completion,
    async ready(signal,budgetMs){
      signal.throwIfAborted();
      if(kind!=='web'||!admitted||!identity||stopping||completionRecorded)return false;
      const listening=await ownedListener(identity,config.host,config.port,signal,budgetMs);
      signal.throwIfAborted();
      return listening&&!stopping&&!completionRecorded;
    },on:(event,callback)=>events.on(event,callback),
    send(message){
      if(kind==='worker'&&message.type==='worker-stop'&&!admitted){stopping=true;void beginRecovery();return;}
      send({type:'worker-control',payload:message});
    },
    stop(deadline=performance.now()+5000){termDeadline=Math.min(termDeadline,deadline);if(!stopping){stopping=true;send({type:'application-stop'});void beginRecovery();}},
    async force(){force.abort();await beginRecovery();},
  };
}

export function createNativeDependencies():LauncherDependencies {
  let escalation:(()=>void)|undefined,uncertain=false;
  let config:LocalConfig;
  const onCleanupUncertain=()=>{if(uncertain)return;uncertain=true;if(escalation)escalation();else armCleanupWatchdog(config?.limits.shutdown);};
  const host=createCommandHost({onCleanupUncertain}),cleanupHost=createCommandHost({onCleanupUncertain});
  const execute=async(executable:string,args:readonly string[],signal:AbortSignal|undefined,selected=host)=>{
    const ctx=createOperationContext({signal,limits:config.limits,commandHost:selected});
    try{return await runOperation(ctx,selected===cleanupHost?'shutdown':'dependency',async child=>(await selected.run(executable,args,child,{cwd:config.cwd,env:config.env,stdout:{mode:'complete',limitBytes:65536},stderrTailBytes:0})).stdout);}
    finally{await ctx.scope.close();}
  };
  const command:Command=(executable,args,signal)=>execute(executable,args,signal);
  async function ping(signal:AbortSignal){
    signal.throwIfAborted();
    const client=new Redis(config.redisUrl,{lazyConnect:true,enableOfflineQueue:false,maxRetriesPerRequest:1,connectTimeout:1000,retryStrategy:()=>null});
    client.on('error',()=>{});
    const cancel=()=>client.disconnect();signal.addEventListener('abort',cancel,{once:true});
    try{signal.throwIfAborted();await client.connect();if(await client.ping()!=='PONG')throw new Error('Redis PING failed.');}
    finally{signal.removeEventListener('abort',cancel);client.disconnect();}
  }
  return {
    setCleanupUncertainHandler(callback){escalation=callback;},
    locks:async(value)=>{config=value;return acquireLauncherLocks(value);},
    bind:bindLocalPort,
    webBridge:(_value,onCleanupUncertain)=>createWebGuardBridge({onCleanupUncertain,onHandoff(){writeDiagnostic('web',{code:'cleanup-handoff',message:''});}}),
    prerequisites:(value,signal)=>checkLocalPrerequisites(value,signal,command),
    async initialize(value){const previous=process.env.DB_PATH;process.env.DB_PATH=value.dbPath;
      try{const db=initializeDatabase();db.close();}finally{if(previous===undefined)delete process.env.DB_PATH;else process.env.DB_PATH=previous;}},
    async redis(value,signal){
      const resource=createManagedRedis(value,(exe,args,other)=>execute(exe,args,other??signal,other?cleanupHost:host),()=>ping(signal),signal);
      return {get ownsContainer(){return resource.ownsContainer;},ready:resource.ready,async stop(stopSignal:AbortSignal,budgetMs?:number){try{await resource.stop(stopSignal,budgetMs);}finally{await cleanupHost.drain();}}};
    },
    start:startLocalService,
    async health(value,signal,budgetMs=value.limits.startup){
      signal.throwIfAborted();if(budgetMs<=0)throw new LocalLauncherError('startup-timeout');
      const deadline=performance.now()+budgetMs;
      const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),Math.max(1,budgetMs));
      const combined=AbortSignal.any([signal,timeout.signal]);
      try{const response=await fetch('http://'+(value.host.includes(':')?'['+value.host+']':value.host)+':'+value.port+'/api/health',{signal:combined});
        if(!response.ok){await response.body?.cancel();return false;}
        const reader=response.body?.getReader();if(!reader)return false;
        let body='';try{while(true){const {done,value:chunk}=await reader.read();if(done)break;body+=Buffer.from(chunk).toString('utf8');if(body.length>16384)return false;}}
        finally{await reader.cancel();reader.releaseLock();}
        if(performance.now()>=deadline)throw new LocalLauncherError('startup-timeout');
        return healthReady(JSON.parse(body));
      }catch(error){signal.throwIfAborted();if(timeout.signal.aborted||error instanceof LocalLauncherError)throw new LocalLauncherError('startup-timeout');return false;}
      finally{clearTimeout(timer);}
    },
    diagnostic(service,code){
      if(['startup-timeout','service-exit','worker-shutdown'].includes(code)){writeLocalFailure(new LocalLauncherError(code as 'startup-timeout'|'service-exit'|'worker-shutdown'));return;}
      if(code==='forced-stop'){
        try{console.error(JSON.stringify({service:'local',code:'forced-stop',message:'Forced shutdown; stalled recovery may be required.'}));}catch{/* output cannot alter cleanup */}
        return;
      }
      if(/^output-suppressed:\d{1,7}$/.test(code)){console.error('[local] output-suppressed count='+code.split(':')[1]);return;}
      writeDiagnostic(service,{code,message:''});
    },
    url:url=>console.info('[local] '+url),
    recover:(registry,onCleanupUncertain)=>registry.recoverAll({termGraceMs:0,onCleanupUncertain}),
    commands:{drain:()=>host.drain(),forceStop:()=>host.forceStop()},
  };
}
