import { ShutdownError } from '../processing/errors';
import { createGuardRegistry } from '../processing/command-host';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../processing/command-types';
import type { LocalConfig } from './config';
import { createNativeDependencies } from './resources';
import { LocalLauncherError, type LocalFailureCode } from './failures';
import { WEB_BRIDGE_ENV, type WebBridgeDescriptor } from './web-transport';

export interface ServiceCompletion {admitted:boolean;code:number|null;signaled:boolean;spawnError:boolean}
export interface LocalService {
  closed:Promise<void>;completion:Promise<ServiceCompletion>;
  ready?(signal:AbortSignal,budgetMs:number):Promise<boolean>;
  send(message:Record<string,unknown>):void;stop(termDeadline?:number):void;force():Promise<void>;
  on(event:'message'|'exit'|'data'|'error',callback:(value:unknown)=>void):unknown;
}
export interface LocalWebBridge {descriptor:WebBridgeDescriptor;seal(termDeadline?:number):void;recover(immediate?:boolean):Promise<void>;close():Promise<void>}
export interface LauncherDependencies {
  setCleanupUncertainHandler?(callback:()=>void):void;
  webBridge?(config:LocalConfig,onCleanupUncertain:()=>void):Promise<LocalWebBridge>;
  locks(config:LocalConfig):Promise<{release():Promise<void>}>;
  prerequisites(config:LocalConfig,signal:AbortSignal):Promise<void>;
  bind(config:LocalConfig):Promise<void>;initialize(config:LocalConfig):Promise<void>;
  redis(config:LocalConfig,signal:AbortSignal):Promise<{readonly ownsContainer:boolean;ready?:Promise<void>;stop(signal:AbortSignal,budgetMs?:number):Promise<void>}>;
  start(config:LocalConfig,kind:'web'|'worker'):LocalService;
  health(config:LocalConfig,signal:AbortSignal,budgetMs?:number):Promise<boolean>;
  diagnostic(service:'web'|'worker'|'local',code:string):void;url(url:string):void;
  recover(registry:ReturnType<typeof createGuardRegistry>,uncertain:()=>void):Promise<void>;
  commands:{drain():Promise<void>;forceStop():Promise<void>};
}
const codes=new Set(['input','configuration','timeout','shutdown','ownership-lost','dependency-missing','dependency-unavailable','telemetry-failure','cleanup-uncertain','processing-error']);
function identity(value:unknown):value is GuardIdentity {
  const i=value as GuardIdentity;
  return !!i&&typeof i.guardId==='string'&&/^[a-zA-Z0-9-]{1,100}$/.test(i.guardId)&&Number.isSafeInteger(i.pid)&&i.pid>1&&i.pgid===i.pid&&typeof i.processStartToken==='string'&&/^\d+(\.\d+\.\d+)?$/.test(i.processStartToken);
}
function pause(ms:number,signal:AbortSignal):Promise<void> {
  return new Promise((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',aborted);resolve();};
    const aborted=()=>{clearTimeout(timer);signal.removeEventListener('abort',aborted);reject(signal.reason);};
    const timer=setTimeout(done,ms);signal.addEventListener('abort',aborted,{once:true});if(signal.aborted)aborted();
  });
}
export function createLocalLauncher(injected?:LauncherDependencies) {
  let requestForce=()=>{};
  return {force(){requestForce();},async run(config:LocalConfig,signal:AbortSignal):Promise<void>{
    const deps=injected??createNativeDependencies(),registry=createGuardRegistry(),records=new Map<string,GuardIdentity>();
    const startupStop=new AbortController(),hardStop=new AbortController();
    const startupAt=performance.now()+config.limits.startup;
    const ownedRedisReserveMs=Math.min(5000,Math.max(1,Math.floor(config.limits.shutdown/4)));
    let reserveMs=0;
    const services:Array<{kind:'web'|'worker';child:LocalService}>=[];
    let shutting=false,finished=false,forced=false,failed:Error|undefined,shutdownAt=Infinity,termDeadline=Infinity;
    let cleanupVerified=false,forcedResultRequested=false;
    let workerReady=false,workerAcknowledged=false,suppressed=0,uncertaintyReported=false;
    let locks:Awaited<ReturnType<LauncherDependencies['locks']>>|undefined,lockRelease:Promise<void>|undefined;
    let redis:Awaited<ReturnType<LauncherDependencies['redis']>>|undefined,redisStopping:Promise<void>|undefined;
    let webBridge:LocalWebBridge|undefined;
    let forceResultTimer:ReturnType<typeof setTimeout>|undefined;
    let hardTimer:ReturnType<typeof setTimeout>|undefined,reserveTimer:ReturnType<typeof setTimeout>|undefined,startupTimer:ReturnType<typeof setTimeout>|undefined;
    let hardReject!:(error:Error)=>void,stopResolve!:()=>void;
    const hardBound=new Promise<never>((_,reject)=>{hardReject=reject;});
    const stopping=new Promise<void>(resolve=>{stopResolve=resolve;});
    const remaining=()=>Math.max(0,Math.floor(shutdownAt-performance.now()));
    const releaseLocks=()=>locks?(lockRelease??=Promise.resolve().then(()=>locks!.release())):Promise.resolve();
    const stopRedis=()=>redis?(redisStopping??=redis.stop(hardStop.signal,remaining())):Promise.resolve();
    function fail(code:LocalFailureCode){failed??=new LocalLauncherError(code);stop();}
    function uncertain(){
      failed??=new LocalLauncherError('cleanup-uncertain');stop();
      if(!uncertaintyReported){uncertaintyReported=true;deps.diagnostic('local','cleanup-uncertain');}
    }
    function forceApplications(){
      const first=!forced;forced=true;
      if(first)deps.diagnostic('local','forced-stop');
      void deps.commands.forceStop().catch(uncertain);
      for(const {child} of services)void child.force().catch(uncertain);
      void deps.recover(registry,uncertain).catch(uncertain);void webBridge?.recover(true).catch(uncertain);
    }
    function stop(){
      if(shutting)return;shutting=true;const now=performance.now();shutdownAt=now+config.limits.shutdown;termDeadline=Math.min(shutdownAt,now+5000);
      hardTimer=setTimeout(()=>{
        forceApplications();hardStop.abort();void webBridge?.close().catch(uncertain);uncertain();
        hardReject(new LocalLauncherError('forced-stop'));
      },Math.max(0,Math.ceil(shutdownAt-performance.now())));
      // Only an actually owned container needs a Redis cleanup reservation.
      // Managed configuration alone also includes preserved preexisting Redis.
      reserveMs=redis?.ownsContainer?ownedRedisReserveMs:0;
      if(reserveMs>0)reserveTimer=setTimeout(()=>{void stopRedis().catch(uncertain);},Math.max(0,Math.ceil(shutdownAt-reserveMs-performance.now())));
      clearTimeout(startupTimer);startupStop.abort(new ShutdownError('Local shutdown requested.'));stopResolve();webBridge?.seal(termDeadline);
      for(const {kind,child} of services){
        if(kind==='worker')child.send({protocol:1,type:'worker-stop',budgetMs:Math.max(0,remaining()-reserveMs)});else child.stop(termDeadline);
      }
    }
    function force(){
      stop();forceApplications();
      if(forcedResultRequested)return;forcedResultRequested=true;
      // Unknown barriers intentionally never settle. Join our Redis stop attempt,
      // then allow already-settled verification to finish before the forced result.
      // A blocked Redis stop still has the original absolute watchdog.
      const finishForced=(redisFailed:boolean)=>{
        if(finished)return;
        forceResultTimer=setTimeout(()=>{
          try{if(redisFailed||!cleanupVerified)uncertain();}
          finally{hardReject(new LocalLauncherError('forced-stop'));}
        },0);
      };
      void stopRedis().then(()=>finishForced(false),()=>finishForced(true));
    }
    deps.setCleanupUncertainHandler?.(uncertain);requestForce=force;
    signal.addEventListener('abort',stop,{once:true});
    if(!shutting)startupTimer=setTimeout(()=>{if(!shutting)fail('startup-timeout');},config.limits.startup);
    function checkStartup(){startupStop.signal.throwIfAborted();if(performance.now()>=startupAt)throw new LocalLauncherError('startup-timeout');}
    function watch(kind:'web'|'worker',child:LocalService){
      services.push({kind,child});let pending='';
      child.on('data',chunk=>{
        const text=Buffer.isBuffer(chunk)?chunk.toString('utf8'):'';
        if(pending.length+text.length>4096){pending='';suppressed=Math.min(1000000,suppressed+1);return;}
        pending+=text;let at:number;
        while((at=pending.indexOf('\n'))>=0){
          const line=pending.slice(0,at);pending=pending.slice(at+1);
          try{const msg=JSON.parse(line);if(!codes.has(msg.code))throw new Error();deps.diagnostic(kind,msg.code);}catch{suppressed=Math.min(1000000,suppressed+1);}
        }
      });
      child.on('exit',()=>{if(!shutting)fail('service-exit');});child.on('error',()=>fail('service-exit'));
      if(kind==='worker')child.on('message',raw=>{
        const msg=raw as {protocol?:number;type?:string;guardId?:string;identity?:unknown;evidence?:WorkloadCleanupEvidence};
        if(!msg||msg.protocol!==1)return;
        if(msg.type==='worker-ready'&&!shutting)workerReady=true;
        if(msg.type==='worker-stopped')workerAcknowledged=true;
        if(msg.type==='guard-register'&&identity(msg.identity)&&msg.guardId===msg.identity.guardId){
          if(shutting)return;
          try{registry.register(msg.identity);records.set(msg.guardId,{...msg.identity});child.send({protocol:1,type:'guard-registered',guardId:msg.guardId});}catch{fail('service-exit');}
        }
        if(msg.type==='workload-cleaned'&&typeof msg.guardId==='string'&&msg.evidence){
          const original=records.get(msg.guardId);if(original&&registry.cleaned(original,msg.evidence))records.delete(msg.guardId);
        }
      });
    }
    const lifetime=(async()=>{
      try{
        if(signal.aborted)stop();checkStartup();
        const acquiring=deps.locks(config);
        // A late acquisition remains owned after a forced result. It can never
        // admit services, and its nonce-specific release is still observed.
        void acquiring.then(owned=>{locks=owned;if(finished)void releaseLocks().catch(uncertain);}).catch(()=>{});
        locks=await acquiring;checkStartup();
        await deps.bind(config);checkStartup();
        await deps.prerequisites(config,startupStop.signal);checkStartup();
        redis=await deps.redis(config,startupStop.signal);await redis.ready;checkStartup();
        await deps.initialize(config);checkStartup();
        webBridge=await deps.webBridge?.(config,uncertain);checkStartup();
        const webConfig=webBridge?{...config,env:{...config.env,[WEB_BRIDGE_ENV]:JSON.stringify(webBridge.descriptor)}}:config;
        const web=deps.start(webConfig,'web');watch('web',web);checkStartup();watch('worker',deps.start(config,'worker'));
        while(true){
          checkStartup();
          const budget=()=>Math.max(1,Math.ceil(startupAt-performance.now()));
          let owned=false;
          try{owned=await web.ready?.(startupStop.signal,budget())??false;}catch{checkStartup();}
          checkStartup();
          if(owned){
            const healthy=await deps.health(config,startupStop.signal,budget());
            checkStartup();
            let stillOwned=false;
            try{stillOwned=await web.ready?.(startupStop.signal,budget())??false;}catch{checkStartup();}
            checkStartup();if(healthy&&workerReady&&stillOwned)break;
          }
          await pause(Math.min(250,Math.max(10,Math.floor(config.limits.startup/5))),startupStop.signal);
        }
        checkStartup();clearTimeout(startupTimer);services[1].child.send({protocol:1,type:'worker-start'});
        deps.url('http://'+(config.host.includes(':')?'['+config.host+']':config.host)+':'+config.port);await stopping;
      }catch(error){if(!shutting){failed=error instanceof Error?error:new LocalLauncherError('service-exit');stop();}}
      finally{
        clearTimeout(startupTimer);stop();webBridge?.seal(termDeadline);
        for(const {kind,child} of services){if(kind==='worker')child.send({protocol:1,type:'worker-stop',budgetMs:Math.max(0,remaining()-reserveMs)});else child.stop(termDeadline);}
        try{
          await Promise.all([deps.commands.drain(),...services.map(service=>service.child.closed)]);
          const worker=services.find(service=>service.kind==='worker');
          if(worker){const result=await worker.child.completion;if(result.admitted&&(!workerAcknowledged||result.code!==0||result.signaled||result.spawnError))failed??=new LocalLauncherError('worker-shutdown');}
          await Promise.all([deps.recover(registry,uncertain),webBridge?.recover()]);
          await stopRedis();await webBridge?.close();await releaseLocks();cleanupVerified=true;
        }catch{uncertain();await new Promise<void>(()=>{});}
      }
      if(performance.now()>=shutdownAt)forceApplications();
      if(forced)throw new LocalLauncherError('forced-stop');if(failed)throw failed;
    })();
    void lifetime.catch(()=>{});
    try{await Promise.race([lifetime,hardBound]);}
    finally{
      finished=true;void releaseLocks().catch(uncertain);clearTimeout(startupTimer);clearTimeout(hardTimer);clearTimeout(reserveTimer);clearTimeout(forceResultTimer);hardStop.abort();
      signal.removeEventListener('abort',stop);requestForce=()=>{};
      if(suppressed)deps.diagnostic('local','output-suppressed:'+suppressed);
    }
  }};
}
export async function runLocal(config:LocalConfig,signal:AbortSignal):Promise<void>{await createLocalLauncher().run(config,signal);}
