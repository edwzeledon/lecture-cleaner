import { createGuardRegistry } from '../processing/command-host';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../processing/command-types';
import type { LocalConfig } from './config';
import { createNativeDependencies } from './resources';
import { WEB_BRIDGE_ENV, type WebBridgeDescriptor } from './web-transport';

export interface LocalService {
  closed: Promise<void>; send(message: Record<string,unknown>): void;
  stop(): void; force(): Promise<void>;
  on(event: 'message' | 'exit' | 'data' | 'error', callback: (value: unknown) => void): unknown;
}
export interface LocalWebBridge {descriptor:WebBridgeDescriptor;seal():void;recover():Promise<void>;close():Promise<void>}
export interface LauncherDependencies {
  webBridge?(config:LocalConfig,onCleanupUncertain:()=>void):Promise<LocalWebBridge>;
  locks(config:LocalConfig):Promise<{release():Promise<void>}>;
  prerequisites(config:LocalConfig,signal:AbortSignal):Promise<void>;
  bind(config:LocalConfig):Promise<void>;
  initialize(config:LocalConfig):Promise<void>;
  redis(config:LocalConfig,signal:AbortSignal):Promise<{ready?:Promise<void>;stop(signal:AbortSignal):Promise<void>}>;
  start(config:LocalConfig,kind:'web'|'worker'):LocalService;
  health(config:LocalConfig,signal:AbortSignal):Promise<boolean>;
  diagnostic(service:'web'|'worker'|'local',code:string):void;
  url(url:string):void;
  recover(registry:ReturnType<typeof createGuardRegistry>,uncertain:()=>void):Promise<void>;
  commands:{drain():Promise<void>;forceStop():Promise<void>};
}
const codes = new Set(['input','configuration','timeout','shutdown','ownership-lost','dependency-missing','dependency-unavailable','telemetry-failure','cleanup-uncertain','processing-error']);
function identity(value:unknown):value is GuardIdentity {
  const i=value as GuardIdentity;
  return !!i && typeof i.guardId==='string' && /^[a-zA-Z0-9-]{1,100}$/.test(i.guardId) && Number.isSafeInteger(i.pid) && i.pid>1 &&
    i.pgid===i.pid && typeof i.processStartToken==='string' && /^\d+(\.\d+\.\d+)?$/.test(i.processStartToken);
}
function pause(ms:number,signal:AbortSignal):Promise<void> {
  return new Promise((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',aborted);resolve();};
    const aborted=()=>{clearTimeout(timer);signal.removeEventListener('abort',aborted);reject(signal.reason);};
    const timer=setTimeout(done,ms);signal.addEventListener('abort',aborted,{once:true});if(signal.aborted)aborted();
  });
}
/** force() is internal CLI control; runLocal retains its two-argument public interface. */
export function createLocalLauncher(injected?:LauncherDependencies) {
  let requestForce=()=>{};
  return {
    force(){requestForce();},
    async run(config:LocalConfig,signal:AbortSignal):Promise<void> {
      const deps=injected??createNativeDependencies();
      const registry=createGuardRegistry(), records=new Map<string,GuardIdentity>();
      const startupStop=new AbortController(), hardStop=new AbortController();
      let stopResolve!:()=>void;
      const stopping=new Promise<void>(resolve=>{stopResolve=resolve;});
      let shutdownAt=Infinity, forced=false, failed:Error|undefined, shutting=false;
      let locks:Awaited<ReturnType<LauncherDependencies['locks']>>|undefined;
      let redis:Awaited<ReturnType<LauncherDependencies['redis']>>|undefined;
      let redisStopping:Promise<void>|undefined;
      let webBridge:LocalWebBridge|undefined;
      const stopRedis=()=>redis?(redisStopping??=redis.stop(hardStop.signal)):Promise.resolve();
      const services:Array<{kind:'web'|'worker';child:LocalService}>=[];
      let workerReady=false, suppressed=0;
      let hardTimer:ReturnType<typeof setTimeout>|undefined;
      let hardReject!:(error:Error)=>void;
      const hardBound=new Promise<never>((_,reject)=>{hardReject=reject;});
      const fail=(message:string)=>{failed??=new Error(message);stop();};
      function stop(){
        if(shutting)return;
        shutting=true;shutdownAt=performance.now()+config.limits.shutdown;
        hardTimer=setTimeout(()=>{hardStop.abort();force();void webBridge?.close().catch(uncertain);uncertain();hardReject(new Error('Forced local cleanup deadline exceeded.'));},Math.max(0,Math.ceil(shutdownAt-performance.now())));
        startupStop.abort(new Error('Local shutdown requested.'));stopResolve();
        webBridge?.seal();
        for(const {kind,child} of services){
          if(kind==='worker')child.send({protocol:1,type:'worker-stop',budgetMs:Math.max(0,Math.floor(shutdownAt-performance.now()))});
          else child.stop();
        }
      }
      const uncertain=()=>{failed??=new Error('Local cleanup could not be verified.');stop();deps.diagnostic('local','cleanup-uncertain');};
      function force(){
        const first=!forced;forced=true;stop();
        if(first)deps.diagnostic('local','forced-stop');
        void webBridge?.recover().catch(uncertain);
        void stopRedis().catch(uncertain);
        void deps.commands.forceStop().catch(uncertain);
        for(const {child} of services)void child.force().catch(uncertain);
        void deps.recover(registry,uncertain).catch(uncertain);
      }
      requestForce=force;
      signal.addEventListener('abort',stop,{once:true});
      const startupTimer=setTimeout(()=>fail('Local startup deadline exceeded.'),config.limits.startup);
      function watch(kind:'web'|'worker',child:LocalService){
        services.push({kind,child});
        let pending='';
        child.on('data',chunk=>{
          // Arbitrary bytes never cross this boundary, including split credentials.
          const text=Buffer.isBuffer(chunk)?chunk.toString('utf8'):'';
          if(pending.length+text.length>4096){pending='';suppressed=Math.min(1000000,suppressed+1);return;}
          pending+=text;
          let at:number;
          while((at=pending.indexOf('\n'))>=0){
            const line=pending.slice(0,at);pending=pending.slice(at+1);
            try{const msg=JSON.parse(line);if(!codes.has(msg.code))throw new Error();deps.diagnostic(kind,msg.code);}
            catch{suppressed=Math.min(1000000,suppressed+1);}
          }
        });
        child.on('exit',()=>{if(!shutting)fail('Local service exited unexpectedly.');});
        child.on('error',()=>fail('Local service failed.'));
        if(kind==='worker')child.on('message',raw=>{
          const msg=raw as {protocol?:number;type?:string;guardId?:string;identity?:unknown;evidence?:WorkloadCleanupEvidence};
          if(!msg||msg.protocol!==1)return;
          if(msg.type==='worker-ready'&&!shutting)workerReady=true;
          if(msg.type==='guard-register'&&identity(msg.identity)&&msg.guardId===msg.identity.guardId){
            if(shutting)return;
            try{registry.register(msg.identity);records.set(msg.guardId,{...msg.identity});child.send({protocol:1,type:'guard-registered',guardId:msg.guardId});}
            catch{fail('Invalid local workload registration.');}
          }
          if(msg.type==='workload-cleaned'&&typeof msg.guardId==='string'&&msg.evidence){
            const original=records.get(msg.guardId);
            if(original&&registry.cleaned(original,msg.evidence))records.delete(msg.guardId);
          }
        });
      }
      const lifetime=(async()=>{
        try{
          if(signal.aborted)stop();
          startupStop.signal.throwIfAborted();
          locks=await deps.locks(config);startupStop.signal.throwIfAborted();
          await deps.bind(config);startupStop.signal.throwIfAborted();
          await deps.prerequisites(config,startupStop.signal);startupStop.signal.throwIfAborted();
          redis=await deps.redis(config,startupStop.signal);await redis.ready;startupStop.signal.throwIfAborted();
          await deps.initialize(config);startupStop.signal.throwIfAborted();
          webBridge=await deps.webBridge?.(config,uncertain);startupStop.signal.throwIfAborted();
          const webConfig=webBridge?{...config,env:{...config.env,[WEB_BRIDGE_ENV]:JSON.stringify(webBridge.descriptor)}}:config;
          watch('web',deps.start(webConfig,'web'));
          startupStop.signal.throwIfAborted();
          watch('worker',deps.start(config,'worker'));
          while(true){
            startupStop.signal.throwIfAborted();
            const healthy=await deps.health(config,startupStop.signal);
            startupStop.signal.throwIfAborted();
            if(healthy&&workerReady)break;
            await pause(10,startupStop.signal);
          }
          clearTimeout(startupTimer);
          services[1].child.send({protocol:1,type:'worker-start'});
          deps.url('http://'+(config.host.includes(':')?'['+config.host+']':config.host)+':'+config.port);
          await stopping;
        }catch(error){if(!shutting){failed=error instanceof Error?error:new Error('Local startup failed.');stop();}}
        finally{
          clearTimeout(startupTimer);stop();webBridge?.seal();
          for(const {kind,child} of services){
            if(kind==='worker')child.send({protocol:1,type:'worker-stop',budgetMs:Math.max(0,Math.floor(shutdownAt-performance.now()))});
            else child.stop();
          }
          const cleanup=(async()=>{
            await Promise.all([deps.commands.drain(),...services.map(s=>s.child.closed)]);
            await Promise.all([deps.recover(registry,uncertain),webBridge?.recover()]);
            await stopRedis();
            await webBridge?.close();
        })();
        void cleanup.catch(uncertain);
        try{await cleanup;}catch{uncertain();await new Promise<void>(()=>{});}
      }
      if(forced)throw new Error('Forced local shutdown; stalled recovery may be required.');
      if(failed)throw failed;
      })();
      void lifetime.catch(()=>{});
      try{await Promise.race([lifetime,hardBound]);}
      finally{
        clearTimeout(startupTimer);clearTimeout(hardTimer);hardStop.abort();signal.removeEventListener('abort',stop);requestForce=()=>{};
        await locks?.release();
        if(suppressed)deps.diagnostic('local','output-suppressed:'+suppressed);
      }
    },
  };
}
export async function runLocal(config:LocalConfig,signal:AbortSignal):Promise<void>{await createLocalLauncher().run(config,signal);}
