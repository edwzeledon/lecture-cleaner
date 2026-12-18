import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { appendFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readStrictJobResponse } from './local-http-evidence';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { copyTrackedSource } from './tracked-source';
import { independentCleanup } from './independent-cleanup';
import { createLectureQueue } from '../../lib/queue/queue';
import type { PublicJob } from '../../lib/db/jobs';
import type { GuardIdentity } from '../../lib/processing/command-types';

export const delay = (ms:number) => new Promise(resolve=>setTimeout(resolve,ms));
export async function waitFor<T>(read:()=>T|Promise<T>, accept:(value:T)=>boolean, timeout=30_000):Promise<T> {
  const end=performance.now()+timeout;
  let last:T|undefined, error:unknown;
  while(performance.now()<end){
    try{last=await read();if(accept(last))return last;}catch(cause){error=cause;}
    await delay(50);
  }
  throw new Error('Fixture observation timed out: '+JSON.stringify(last),{cause:error});
}
export async function freePort():Promise<number>{
  const server=net.createServer();
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port=(server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  return port;
}
export interface AppOptions {
  managedRedis?:boolean; noRedis?:boolean; start?:boolean;
  /** Already-owned unique loopback Redis for container lifecycle probes. */
  externalRedisUrl?:string;
  env?:Partial<NodeJS.ProcessEnv>; port?:number;
  /** Untouched Next control: no in-memory dispatch instrumentation. */
  untouchedNext?:boolean;
}
export interface LocalProcess {
  child:ChildProcess; readonly logs:string; exit:Promise<{code:number|null;signal:NodeJS.Signals|null}>;
}
export type Row=Record<string,unknown>;
export interface JobBody {job:PublicJob;outputUrl:string|null;qaDigestUrl:string|null;scenesUrl:string|null;quizUrl:string|null;}
export interface LocalTestApp {
  root:string; source:string; evidence:string; baseUrl:string; dbPath:string;
  redisUrl:string; project:string; env:NodeJS.ProcessEnv; container():string|undefined;
  child:ChildProcess|undefined; readonly logs:string;
  queue:ReturnType<typeof createLectureQueue>;
  launch(overrides?:Partial<NodeJS.ProcessEnv>):LocalProcess;
  standalone(overrides?:Partial<NodeJS.ProcessEnv>):LocalProcess;
  ready():Promise<void>; stop(signal?:NodeJS.Signals):Promise<{code:number|null;signal:NodeJS.Signals|null}>;
  forceStop():Promise<void>; dispose():Promise<void>;
  read(sql:string,...params:unknown[]):Row[]; write(sql:string,...params:unknown[]):void;
  checkpoint:{set(key:string):Promise<void>; reached():Promise<Row>; release():Promise<void>};
  submit(transcript?:boolean):Promise<string>; job(id:string):Promise<JobBody>;
  compose(...args:string[]):string; signal(pid:number,signal:NodeJS.Signals):void;
  observe(identity:GuardIdentity):Promise<Array<[number,string,boolean,number,number]>>;
}

/** Every process uses copied CURRENT source, private SQLite/storage and an exact
 * unique Compose project. This helper never reads development env or port6379. */
export async function startLocalApp(options:AppOptions={}):Promise<LocalTestApp>{
  const source=process.cwd(), token=randomUUID().replaceAll('-','');
  let root=await fs.mkdtemp(path.join(os.tmpdir(),'lc-task10-'));
  const evidence=path.join(os.tmpdir(),'lc-task10-evidence-'+token);
  let dispose:(()=>Promise<void>)|undefined;
  try{
  root=await fs.realpath(root);
  await fs.mkdir(evidence,{mode:0o700});
  const journal=(event:unknown)=>appendFileSync(path.join(evidence,'ownership.jsonl'),JSON.stringify(event)+'\n');
  const project='lc-task10-'+token;
  const nativeRedis=process.platform==='linux'&&process.env.LECTURE_TEST_NATIVE_REDIS==='1'&&!options.managedRedis&&!options.noRedis&&!options.externalRedisUrl;
  const redisPort=await freePort(), port=options.port??await freePort();
  const python=process.env.PYTHON||path.join(source,'.venv/bin/python3');
  const env:NodeJS.ProcessEnv={PATH:process.env.PATH,HOME:root,TMPDIR:root,PYTHON:python,OFFLINE:'1',
    NODE_ENV:'test',LECTURE_TEST_ADAPTER:'frozen',RECOVERY_TEST_ROOT:root,LC_FOUNDATION_FIXTURE:token,
    DB_PATH:path.join(root,'data/jobs.sqlite'),JOBS_DATA_DIR:path.join(root,'data/jobs'),
    OUTPUTS_DIR:path.join(root,'public/outputs'),PORT:String(port),HOST:'127.0.0.1',
    GOOGLE_API_KEY:'offline-fixture-no-network',NEXT_TELEMETRY_DISABLED:'1',REDIS_TEST_PORT:String(redisPort),
    ...(options.managedRedis?{LECTURE_TEST_MANAGED_REDIS_PORT:String(redisPort),LECTURE_TEST_COMPOSE_PROJECT:project}:
      {REDIS_URL:options.externalRedisUrl??'redis://127.0.0.1:'+redisPort+'/0'}),...options.env};
  // Discover only the installed executable; private Docker config contains no auth.
  if(options.externalRedisUrl&&(!/^redis:\/\/127\.0\.0\.1:\d+\/\d+$/.test(options.externalRedisUrl)||new URL(options.externalRedisUrl).port==='6379'||options.managedRedis))throw Error('External fixture Redis must be isolated');
  const plugins=options.externalRedisUrl||nativeRedis||options.noRedis?[]:JSON.parse(execFileSync('docker',['info','--format','{{json .ClientInfo.Plugins}}'],{encoding:'utf8'}));
  const composePlugin=plugins.find((entry:{Name:string;Path:string})=>entry.Name==='compose')?.Path;
  if(composePlugin){await fs.mkdir(path.join(root,'.docker/cli-plugins'),{recursive:true});await fs.symlink(composePlugin,path.join(root,'.docker/cli-plugins/docker-compose'));}
  const redisUrl=options.externalRedisUrl??'redis://127.0.0.1:'+redisPort+'/0';
  const manifest=process.env.LECTURE_TEST_SOURCE_FILES?JSON.parse(await fs.readFile(process.env.LECTURE_TEST_SOURCE_FILES,'utf8')) as string[]:undefined;
  await copyTrackedSource(source,root,manifest);
  await fs.symlink(path.join(source,'node_modules'),path.join(root,'node_modules'),'dir');
  if(!options.untouchedNext){
    const supervisor=path.join(root,'scripts/local.ts');
    await fs.writeFile(supervisor,(await fs.readFile(supervisor,'utf8')).replace("const args=role==='web'?[path.resolve(","const args=role==='web'?['--require',path.resolve('tests/fixtures/local-http-observer.cjs'),path.resolve("));
  }
  // Turbopack requires linked dependencies to be inside its filesystem root.
  // Keep the actual app code/config, widening only the fixture's resolver root.
  let common=source;
  while(common!==path.dirname(common)&&!root.startsWith(common+path.sep))common=path.dirname(common);
  const nextConfig=path.join(root,'next.config.ts');
  await fs.writeFile(nextConfig,(await fs.readFile(nextConfig,'utf8')).replace('const nextConfig: NextConfig = {',
    'const nextConfig: NextConfig = {\n  turbopack: {root:'+JSON.stringify(common)+'},'));

  await fs.mkdir(path.join(root,'public/outputs'),{recursive:true});await fs.mkdir(path.dirname(env.DB_PATH!),{recursive:true});
  execFileSync(python,['-c',"from PIL import Image; import sys; a=Image.new('RGB',(320,180),'white'); a.save(sys.argv[1],save_all=True,append_images=[a]); a.save(sys.argv[2])",path.join(root,'fixture.pdf'),path.join(root,'fixture.png')]);
  let owned:string|undefined, active:LocalProcess|undefined, combined='';
  const children:LocalProcess[]=[], guards=new Map<string,GuardIdentity>();
  const networks=new Set<string>();
  const compose=(...args:string[])=>execFileSync('docker',['compose','--project-directory',root,'-p',project,'-f',path.join(root,'compose.test.yaml'),...args],
    {cwd:root,env:{...env,REDIS_TEST_PORT:String(redisPort)},encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:60000}).trim();
  const captureOwned=()=>{
    if(options.externalRedisUrl||nativeRedis||options.noRedis)return;
    // Compose create allocates a network before the stopped container has an
    // attached NetworkID. Discover that exact unique project's network too.
    const networkIds=execFileSync('docker',['network','ls','--filter','label=com.docker.compose.project='+project,'--quiet','--no-trunc'],{encoding:'utf8'}).trim().split(/\s+/).filter(Boolean);
    for(const id of networkIds){
      const row=JSON.parse(execFileSync('docker',['network','inspect',id],{encoding:'utf8'}))[0];
      if(row.Id!==id||row.Labels['com.docker.compose.project']!==project)throw Error('Unowned fixture network');
      if(!networks.has(id)){networks.add(id);journal({event:'network-owned',id,project});}
    }
    const id=compose('ps','--all','--quiet','redis');
    if(!id)return;
    const row=JSON.parse(execFileSync('docker',['inspect',id],{encoding:'utf8'}))[0];
    if(row.Id!==id||row.Config.Labels['com.docker.compose.project']!==project)throw Error('Unowned Redis identity');
    if(owned&&owned!==id)throw Error('Redis fixture identity changed');
    for(const network of Object.values(row.NetworkSettings.Networks) as Array<{NetworkID:string}>)if(network.NetworkID)networks.add(network.NetworkID);
    if(!owned){owned=id;journal({event:'redis-owned',id,project,volumes:row.Mounts,networks:[...networks]});}
  };
  const captureServiceGuards=()=>{
    const rows=execFileSync('/bin/ps',['-ax','-o','pid=,ppid=,command='],{encoding:'utf8'}).split('\n');
    for(const line of rows){const row=line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);if(!row)continue;
      if(!children.some(record=>record.child.pid===Number(row[2])&&record.child.exitCode===null&&record.child.signalCode===null))continue;
      const match=row[3].match(/--local-supervisor (?:web|worker) ([a-zA-Z0-9-]+)/);if(!match)continue;
      const pid=Number(row[1]),guardId=match[1];
      const processStartToken=JSON.parse(execFileSync(python,['-I','-S',path.join(source,'scripts/inspect-process-group.py'),'birth',String(pid),guardId],{encoding:'utf8',timeout:2500}));
      guards.set(guardId,{pid,pgid:pid,guardId,processStartToken});
    }
  };
  const launchProcess=(kind:'launcher'|'standalone',extra:Partial<NodeJS.ProcessEnv>={})=>{
    const child=spawn(process.execPath,['--import','tsx',kind==='launcher'?'scripts/local.ts':'scripts/worker.ts'],
      {cwd:root,env:{...env,...extra},stdio:['ignore','pipe','pipe']});
    let logs='';const file=path.join(evidence,kind+'-'+children.length+'.log');
    for(const stream of [child.stdout!,child.stderr!])stream.on('data',chunk=>{const text=chunk.toString();logs+=text;combined+=text;appendFileSync(file,text);});
    const exit=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{journal({event:'exit',kind,pid:child.pid,code,signal});resolve({code,signal});});});
    const record={child,get logs(){return logs;},exit};children.push(record);journal({event:'start',kind,pid:child.pid});return record;
  };
  let queue:ReturnType<typeof createLectureQueue>|undefined;
  let native:LocalProcess|undefined;
  async function stop(signal:NodeJS.Signals='SIGINT'){
    if(!active)throw Error('Launcher not started');
    if(active.child.exitCode===null&&active.child.signalCode===null)active.child.kill(signal);
    return waitFor(()=>Promise.race([active!.exit,delay(10).then(()=>undefined)]),value=>value!==undefined,35000).then(value=>value!);
  }
  const app:LocalTestApp={root,source,evidence,baseUrl:'http://'+(env.HOST==='::1'?'[::1]':'127.0.0.1')+':'+port,dbPath:env.DB_PATH!,redisUrl,project,env,
    container(){captureOwned();return owned;},get child(){return active?.child;},get logs(){return combined;},get queue(){return queue??=createLectureQueue(redisUrl);},compose,
    launch(extra={}){active=launchProcess('launcher',extra);return active;},standalone(extra={}){return launchProcess('standalone',extra);},
    async ready(){
      try{await Promise.race([waitFor(()=>active?.logs.includes('[local] '+app.baseUrl),Boolean,120000),active!.exit.then(()=>{throw Error('Launcher exited: '+combined);})]);captureOwned();captureServiceGuards();}
      catch(error){throw new Error('Launcher readiness failed; '+evidence+'\n'+combined,{cause:error});}
    },stop,
    async forceStop(){if(active?.child.exitCode===null&&active.child.signalCode===null){active.child.kill('SIGINT');await delay(20);active.child.kill('SIGINT');await waitFor(()=>active!.child.exitCode!==null||active!.child.signalCode!==null,Boolean,35000);}},
    read(sql,...params){const db=new Database(env.DB_PATH!,{readonly:true});try{return db.prepare(sql).all(...params) as Row[];}finally{db.close();}},
    write(sql,...params){const db=new Database(env.DB_PATH!);try{db.prepare(sql).run(...params);}finally{db.close();}},
    checkpoint:{async set(key){await fs.rm(path.join(root,'checkpoint-reached'),{force:true});await fs.writeFile(path.join(root,'checkpoint-target'),key);},
      async reached(){return waitFor<Row>(async()=>JSON.parse(await fs.readFile(path.join(root,'checkpoint-reached'),'utf8')),value=>!!value,150000);},
      async release(){await fs.rm(path.join(root,'checkpoint-target'),{force:true});}},
    async submit(transcript=false){const form=new FormData();form.set('slides',new File([await fs.readFile(path.join(root,'fixture.pdf'))],'fixture.pdf',{type:'application/pdf'}));
      if(transcript)form.set('transcript',new File(['WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nProfessor: This is a lesson.\n'],'fixture.vtt'));
      const response=await fetch(app.baseUrl+'/api/jobs',{method:'POST',body:form});if(response.status!==201)throw Error('Submission failed: '+await response.text());return (await response.json()).jobId;},
    async job(id){const url=app.baseUrl+'/api/jobs/'+id,requestId=randomUUID();const response=await fetch(url,{headers:{'x-lc-test-observation':requestId}});return await readStrictJobResponse({response,url,requestId,root,evidence,dbPath:env.DB_PATH!}) as JobBody;},
    signal(pid,signal){const matched=execFileSync(python,['-I','-S',path.join(source,'tests/fixtures/signal-foundation-fixture.py'),String(pid),signal],{env,encoding:'utf8',timeout:2500}).trim();if(matched!=='matched')throw Error('Fixture PID not authenticated');},
    async observe(identity){guards.set(identity.guardId,identity);return waitFor(()=>{
      return JSON.parse(execFileSync(python,['-I','-S',path.join(source,'tests/fixtures/observe-adapter.py'),String(identity.pgid),identity.processStartToken,identity.guardId],{encoding:'utf8',timeout:2500}));
    },rows=>rows!==null,3000);},
    async dispose(){
      const failures:unknown[]=[];
      const attempt=async(fn:()=>unknown|Promise<unknown>)=>{try{await fn();}catch(error){failures.push(error);journal({event:'cleanup-error',message:String(error)});}};
      // All acceptance assertions happen BEFORE this harness intervention.
      journal({event:'harness-finally-start'});
      await attempt(()=>captureServiceGuards());
      await attempt(async()=>{for(const line of (await fs.readFile(path.join(root,'guards.jsonl'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean)){
        const identity=JSON.parse(line) as GuardIdentity;guards.set(identity.guardId,identity);
      }});
      await attempt(async()=>{if(existsSync(path.join(root,'http-observation')))await fs.cp(path.join(root,'http-observation'),path.join(evidence,'http-observation'),{recursive:true,errorOnExist:true});});
      for(const name of ['concurrency-samples.json','intake-observations.jsonl','stalled-observations.jsonl','model-requests.jsonl','raw-canary-reached.jsonl','operation-events.jsonl','worker-ipc.jsonl','guards.jsonl','checkpoint-reached'])
        await attempt(async()=>{if(existsSync(path.join(root,name)))await fs.copyFile(path.join(root,name),path.join(evidence,name));});
      await attempt(()=>{if(existsSync(env.DB_PATH!)){const db=new Database(env.DB_PATH!,{readonly:true});try{journal({event:'final-sqlite-observation',jobs:db.prepare('SELECT id,status,queue_generation,retry_count,run_token,current_step FROM jobs').all()});}finally{db.close();}}});
      await attempt(async()=>{await fs.rm(path.join(root,'hold-scan'),{force:true});await app.checkpoint.release();});
      for(const record of children)await attempt(async()=>{
        if(record.child.exitCode===null&&record.child.signalCode===null){record.child.kill('SIGTERM');await Promise.race([record.exit,delay(32000)]);
          if(record.child.exitCode===null&&record.child.signalCode===null){record.child.kill('SIGKILL');await record.exit;}}
      });
      // Registered payload identities are never discarded on an unknown result.
      for(const identity of guards.values())await attempt(()=>{execFileSync(process.execPath,['--import','tsx',path.join(source,'tests/fixtures/recover-test-guard.ts'),JSON.stringify(identity)],{cwd:source,env:{...env,PYTHON:python},encoding:'utf8',timeout:9000});journal({event:'harness-guard-cleaned',identity});});
      await attempt(()=>queue?.close());
      if(native)await attempt(async()=>{native!.child.kill('SIGTERM');await native!.exit;journal({event:'harness-native-redis-stopped',pid:native!.child.pid});});
      await attempt(()=>{captureOwned();if(!owned)return;const row=JSON.parse(execFileSync('docker',['inspect',owned],{encoding:'utf8'}))[0];
        if(row.Id!==owned||row.Config.Labels['com.docker.compose.project']!==project)throw Error('Preserving unowned replacement');
        execFileSync('docker',['rm','--force','--volumes',owned],{stdio:'pipe'});journal({event:'harness-container-removed',id:owned});});
      for(const id of networks)await attempt(()=>{const row=JSON.parse(execFileSync('docker',['network','inspect',id],{encoding:'utf8'}))[0];
        if(row.Id!==id||row.Labels['com.docker.compose.project']!==project)throw Error('Preserving unowned network');
        execFileSync('docker',['network','rm',id],{stdio:'pipe'});journal({event:'harness-network-removed',id});});
      if(!failures.length)await attempt(()=>fs.rm(root,{recursive:true,force:true}));
      console.info('Task10 evidence '+evidence);
      if(failures.length)throw new AggregateError(failures,'Fixture cleanup incomplete; identities retained in '+evidence);
    },
  };
  dispose=()=>app.dispose();
  journal({event:'fixture-created',root,project,redisPort,port,dispatchInstrumentation:!options.untouchedNext,sourceHead:process.env.LECTURE_TEST_SOURCE_HEAD??execFileSync('git',['rev-parse','HEAD'],{cwd:source,encoding:'utf8'}).trim()});
    if(nativeRedis){
      const child=spawn('redis-server',['--bind','127.0.0.1','--port',String(redisPort),'--dir',root,'--appendonly','yes','--appendfsync','everysec','--maxmemory-policy','noeviction'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
      let log='';for(const stream of [child.stdout!,child.stderr!])stream.on('data',chunk=>{log+=chunk;appendFileSync(path.join(evidence,'native-redis.log'),chunk);});
      const exit=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
      native={child,get logs(){return log;},exit};journal({event:'native-redis-owned',pid:child.pid,port:redisPort});
      await waitFor(()=>log.includes('Ready to accept connections'),Boolean);
    }else if(!options.managedRedis&&!options.noRedis&&!options.externalRedisUrl){compose('up','-d','--wait');captureOwned();}
    if(options.start!==false)app.launch();return app;
  }catch(error){
    try{
      if(dispose)await dispose();
      else{
        const failures=await independentCleanup([
          async()=>{await fs.mkdir(evidence,{recursive:true,mode:0o700});await fs.writeFile(path.join(evidence,'setup-failure.json'),JSON.stringify({root,error:String(error)}));},
          ()=>fs.rm(root,{recursive:true,force:true}),
        ]);
        if(failures.length)throw new AggregateError(failures,'Setup rollback incomplete');
      }
    }catch(cleanupError){
      const failures=cleanupError instanceof AggregateError?cleanupError.errors:[cleanupError];
      const diagnostic=JSON.stringify({root,setupError:String(error),failures:failures.map(String)})+'\n';
      await fs.appendFile(path.join(evidence,'setup-cleanup-error.log'),diagnostic).catch(()=>fs.writeFile(path.join(root,'setup-cleanup-errors.json'),diagnostic).catch(()=>{}));
    }
    throw error;
  }
}
