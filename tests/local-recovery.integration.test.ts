import { withFailureSnapshot } from './helpers/failure-snapshot';
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { snapshotSelectedBytes } from './helpers/selected-bytes';
import type { GuardIdentity } from '../lib/processing/command-types';
import { startLocalApp, waitFor, delay, type LocalTestApp } from './helpers/local-app';

let app:LocalTestApp|undefined;
afterEach(async()=>{await app?.dispose();app=undefined;});
it('managed Redis readiness precedes intake and Ctrl-C stops only its exact owned container',async()=>{
  app=await startLocalApp({managedRedis:true,start:false});
  const bin=file('bin');await fs.mkdir(bin);
  const ffmpeg=execFileSync('/usr/bin/which',['ffmpeg'],{encoding:'utf8'}).trim();
  await fs.writeFile(path.join(bin,'ffmpeg'),'#!'+process.execPath+'\n'+[
    "const fs=require('node:fs'),cp=require('node:child_process');",
    "const root=process.env.RECOVERY_TEST_ROOT;",
    "const run=()=>{const child=cp.spawn("+JSON.stringify(ffmpeg)+",process.argv.slice(2),{stdio:'inherit'});child.on('exit',code=>process.exit(code??1));};",
    "if(process.env.LECTURE_LOCAL_WEB_BRIDGE&&!fs.existsSync(root+'/release-health')){fs.writeFileSync(root+'/web-health-wait','');const timer=setInterval(()=>{if(fs.existsSync(root+'/release-health')){clearInterval(timer);run();}},20);}else run();",
  ].join('\n'),{mode:0o755});
  app.env.PATH=bin+path.delimiter+app.env.PATH;await fs.writeFile(file('model-control'),'hold');
  const seeded=execFileSync(process.execPath,['--import','tsx','tests/fixtures/launcher-checkpoint.ts','--seed','--no-enqueue'],{cwd:app.root,env:app.env,encoding:'utf8'}).trim();
  app.launch();await waitFor(()=>fs.access(file('web-health-wait')).then(()=>true,()=>false),Boolean,30000);
  await waitFor(async()=>(await jsonLines('worker-ipc.jsonl')).some(row=>row.message.type==='worker-ready'),Boolean);
  expect(record(seeded).run_token).toBeNull();expect((await app.queue.getActive()).length).toBe(0);
  expect(app.logs).not.toContain('[local] '+app.baseUrl);
  await fs.writeFile(file('release-health'),'');await app.ready();await modelReached();
  const id=app.container()!;expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect((await (await fetch(app.baseUrl+'/api/health')).json()).status).toBe('healthy');
  expect(await app.queue.getGlobalConcurrency()).toBe(1);
  await app.queue.close();
  const stopped=await app.stop();expect(stopped).toEqual({code:0,signal:null});
  expect(JSON.parse(execFileSync('docker',['inspect',id],{encoding:'utf8'}))[0].State.Running).toBe(false);
  expect(await fs.access(app.dbPath+'.local.lock').then(()=>true,()=>false)).toBe(false);
});

const sha256=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const file=(name:string)=>path.join(app!.root,name);
interface JobRow {id:string;status:string;run_token:string|null;queue_generation:number;retry_count:number;output_path:string;progress:number;current_step:string;}
interface SelectedRow {logical_key:string;file_path:string;sha256:string;size:number;}
const record=(id:string)=>app!.read('SELECT * FROM jobs WHERE id=?',id)[0] as unknown as JobRow;
const selections=(id:string)=>app!.read("SELECT logical_key,file_path,sha256,size FROM selected_artifacts WHERE job_id=? AND outcome='available' ORDER BY logical_key",id) as unknown as SelectedRow[];
async function delivery(id:string,generation=1){const job=await app!.queue.getJob('lecture-'+id+'-g'+generation);if(!job)throw Error('Missing dispatch');return {id:job.id,state:await job.getState(),attemptsMade:job.attemptsMade,stalledCounter:job.stalledCounter};}
async function checkPackage(id:string){
  const done=await app!.job(id);expect(done.job.status).toBe('COMPLETED');
  const selected=selections(id),selectedVideo=selected.find(row=>row.logical_key==='final_video')!;
  const videoResponse=await fetch(app!.baseUrl+done.outputUrl);expect(videoResponse.status).toBe(200);
  expect(videoResponse.headers.get('content-type')).toMatch(/video\/mp4/);
  const bytes=Buffer.from(await videoResponse.arrayBuffer());expect(sha256(bytes)).toBe(selectedVideo.sha256);
  const retrieved=file('retrieved.mp4');await fs.writeFile(retrieved,bytes);
  execFileSync('ffmpeg',['-v','error','-xerror','-i',retrieved,'-map','0:v:0','-map','0:a:0','-f','null','-'],{stdio:'pipe'});
  const manifestResponse=await fetch(app!.baseUrl+done.scenesUrl);expect(manifestResponse.status).toBe(200);expect(manifestResponse.headers.get('content-type')).toMatch(/application\/json/);
  const manifestBytes=Buffer.from(await manifestResponse.arrayBuffer());expect(sha256(manifestBytes)).toBe(selected.find(row=>row.logical_key==='scenes_manifest')!.sha256);
  const manifest=JSON.parse(manifestBytes.toString());expect(manifest.scenes.length).toBeGreaterThan(0);expect(manifest.jobId).toBe(id);
  for(const scene of manifest.scenes){const response=await fetch(app!.baseUrl+scene.thumbUrl);expect(response.status).toBe(200);expect(response.headers.get('content-type')).toMatch(/image\/png/);
    const image=Buffer.from(await response.arrayBuffer());expect(image.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a');expect(sha256(image)).toBe(selected.find(row=>row.logical_key==='output_thumb/'+scene.index)!.sha256);
    const thumbnail=file('retrieved-thumb-'+scene.index+'.png');await fs.writeFile(thumbnail,image);execFileSync(app!.env.PYTHON!,['-c','from PIL import Image; import sys; Image.open(sys.argv[1]).verify()',thumbnail],{stdio:'pipe'});}
  for(const [url,key] of [[done.quizUrl,'output_quiz'],[done.qaDigestUrl,'qa_digest']])if(url){const response=await fetch(app!.baseUrl+url);expect(response.status).toBe(200);const bytes=Buffer.from(await response.arrayBuffer());expect(sha256(bytes)).toBe(selected.find(row=>row.logical_key===key)!.sha256);if(key==='output_quiz'){expect(response.headers.get('content-type')).toMatch(/application\/json/);expect(JSON.parse(bytes.toString()).questions.length).toBeGreaterThan(0);}else{expect(response.headers.get('content-type')).toMatch(/text\/markdown|text\/plain/);expect(bytes.length).toBeGreaterThan(0);}}
  expect(done.quizUrl).toBeTruthy();expect(done.qaDigestUrl).toBeTruthy();
  expect((await fetch(app!.baseUrl+'/outputs/unknown-file.mp4')).status).toBe(404);
}

it('HTTP interrupt/resume retains one dispatch through deck, synthesis, scene, package and completion commit stops',async()=>{
  app=await startLocalApp();await app.checkpoint.set('deck_bundle');await app.ready();
  const id=await app.submit(true);
  const initial=await delivery(id);let previous:ReturnType<typeof selections>=[];let retainedBytes:Awaited<ReturnType<typeof snapshotSelectedBytes>>={};
  for(const [cycle,key] of ['deck_bundle','synthesis','clip/0','final_package'].entries()){
    const reached=await app.checkpoint.reached();expect(reached.key).toBe(key);
    const before=record(id);expect(before.queue_generation).toBe(1);expect(before.retry_count).toBe(0);
    const beforeSelected=selections(id);
    for(const row of previous)expect(beforeSelected).toContainEqual(row);
    const currentBytes=await snapshotSelectedBytes(beforeSelected);for(const [file,bytes] of Object.entries(retainedBytes))expect(currentBytes[file]).toEqual(bytes);
    const partial=await app.job(id);expect(partial.outputUrl).toBeNull();expect([partial.scenesUrl,partial.quizUrl,partial.qaDigestUrl]).toEqual([null,null,null]);
    const activeDelete=await fetch(app.baseUrl+'/api/jobs/'+id,{method:'DELETE'});expect(activeDelete.status).toBe(409);
    expect((await app.stop()).code).toBe(0);
    expect(await delivery(id)).toMatchObject({id:initial.id,state:'waiting',attemptsMade:0});
    expect(record(id)).toMatchObject({queue_generation:1,retry_count:0,status:'QUEUED',run_token:null,current_step:'Stopped; waiting for restart'});
    expect(selections(id)).toEqual(beforeSelected);
    expect(await snapshotSelectedBytes(beforeSelected)).toEqual(currentBytes);
    previous=beforeSelected;retainedBytes=currentBytes;
    if(cycle<3)await app.checkpoint.set(['synthesis','clip/0','final_package'][cycle]);else await app.checkpoint.release();
    const launched=app.launch();
    if(cycle===3)await fs.writeFile(file('stop-at-commit'),String(launched.child.pid));
    // Completion commit itself triggers the final Ctrl-C, so URL readiness may
    // race that last shutdown. The four prior restarts remain automatic.
    if(cycle<3)await app.ready();
  }
  await waitFor(()=>record(id).status,status=>status==='COMPLETED',180000);
  await waitFor(()=>app!.child!.exitCode,code=>code!==null,35000);expect(app.child!.exitCode).toBe(0);
  expect(record(id)).toMatchObject({status:'COMPLETED',queue_generation:1,retry_count:0});
  expect(await delivery(id)).toMatchObject({state:'completed',attemptsMade:1});
  for(const row of previous)expect(selections(id)).toContainEqual(row);
  const completedBytes=await snapshotSelectedBytes(selections(id));for(const [file,bytes] of Object.entries(retainedBytes))expect(completedBytes[file]).toEqual(bytes);
  await fs.rm(file('stop-at-commit'));app.launch();await app.ready();await checkPackage(id);
  // Preserve legacy /outputs URLs with an actual completed row and real bytes.
  const done=await app.job(id);const legacy='/outputs/'+id+'/legacy.mp4';
  await fs.copyFile(record(id).output_path,file('public'+legacy));
  app.write('UPDATE jobs SET output_path=? WHERE id=?',legacy,id);
  expect((await app.job(id)).outputUrl).toBe(legacy);
  expect(sha256(Buffer.from(await (await fetch(app.baseUrl+legacy)).arrayBuffer()))).toBe(sha256(await fs.readFile(file('public'+legacy))));
  expect(done.outputUrl).toBeTruthy();expect((await app.stop()).code).toBe(0);
});

it.each([false,true])('Ctrl-C during actual startup rolls back resources (managed=%s)',async managedRedis=>{
  app=await startLocalApp({managedRedis});
  if(managedRedis)await waitFor(()=>app!.container(),Boolean,15000);
  else await waitFor(()=>fs.access(file('.lecture-cleaner-local.lock')).then(()=>true,()=>false),Boolean);
  expect((await app.stop()).code).toBe(0);expect(app.logs).not.toContain('[local] '+app.baseUrl);
  expect(await fs.access(file('model-requests.jsonl')).then(()=>true,()=>false)).toBe(false);
  const id=app.container();if(id)expect(JSON.parse(execFileSync('docker',['inspect',id],{encoding:'utf8'}))[0].State.Running).toBe(!managedRedis);
  expect(await fs.access(app.dbPath+'.local.lock').then(()=>true,()=>false)).toBe(false);
});
it.each(['dependency','redis'] as const)('unavailable %s rolls back the actual launcher without intake',async mode=>{
  app=await startLocalApp({noRedis:mode==='redis',env:{...(mode==='dependency'?{PYTHON:'/missing-PRIVATE_CANARY-python'}:{}),LECTURE_TIMEOUT_STARTUP_MS:'6000'}});
  await waitFor(()=>app!.child!.exitCode,code=>code!==null,15000);expect(app.child!.exitCode).toBe(1);
  if(mode==='dependency'){expect(await (await app.queue.client as unknown as import('ioredis').Redis).ping()).toBe('PONG');expect(app.logs).not.toContain('startup-timeout');expect(app.logs).toContain('processing-error');}
  else expect(app.logs).toContain('startup-timeout');
  expect(app.logs).not.toContain('PRIVATE_CANARY');expect(app.logs).not.toContain('[local] '+app.baseUrl);
  expect(await fs.access(app.dbPath+'.local.lock').then(()=>true,()=>false)).toBe(false);
});
it('duplicate launcher preserves the ready incumbent and its external Redis',async()=>{
  app=await startLocalApp();await app.ready();const incumbent=app.child!;
  const duplicate=app.launch();expect((await duplicate.exit).code).toBe(1);expect(duplicate.logs).toContain('launcher-lock');
  expect(incumbent.exitCode).toBeNull();expect((await fetch(app.baseUrl+'/api/health')).status).toBe(200);
  incumbent.kill('SIGINT');await waitFor(()=>incumbent.exitCode,code=>code!==null);expect(incumbent.exitCode).toBe(0);
  expect(JSON.parse(execFileSync('docker',['inspect',app.container()!],{encoding:'utf8'}))[0].State.Running).toBe(true);
});
it('occupied port rejects launch and preserves the incumbent socket',async()=>{
  const net=await import('node:net');const socket=net.createServer(client=>client.end('incumbent'));
  await new Promise<void>(resolve=>socket.listen(0,'127.0.0.1',resolve));
  try{app=await startLocalApp({noRedis:true,port:(socket.address() as import('node:net').AddressInfo).port});
    await waitFor(()=>app!.child!.exitCode,code=>code!==null);expect(app.child!.exitCode).toBe(1);expect(app.logs).toContain('port-unavailable');expect(socket.listening).toBe(true);
  }finally{await new Promise<void>(resolve=>socket.close(()=>resolve()));}
});
it.each(['public/outputs/nested','/private/tmp/lc-task10-EXTERNAL-OUTPUTS'])('actual launcher rejects OUTPUTS_DIR %s',async outputs=>{
  app=await startLocalApp({noRedis:true,env:{OUTPUTS_DIR:outputs}});
  await waitFor(()=>app!.child!.exitCode,code=>code!==null);expect(app.child!.exitCode).toBe(1);expect(app.logs).toContain('invalid-outputs');
});
function processRows(){return execFileSync('/bin/ps',['-ax','-o','pid=,ppid=,command='],{encoding:'utf8'}).split('\n').flatMap(line=>{const row=line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);return row?[{pid:Number(row[1]),ppid:Number(row[2]),command:row[3]}]:[];});}
async function service(role:'web'|'worker'){
  const rows=processRows(),supervisor=rows.find(row=>row.ppid===app!.child!.pid&&row.command.includes('--local-supervisor '+role));expect(supervisor).toBeTruthy();
  const guardId=supervisor!.command.split('--local-supervisor '+role+' ')[1].split(' ')[0];
  const processStartToken=JSON.parse(execFileSync(app!.env.FIXTURE_PYTHON||app!.env.PYTHON!,['-I','-S',path.join(app!.source,'scripts/inspect-process-group.py'),'birth',String(supervisor!.pid),guardId],{encoding:'utf8'}));
  const identity={guardId,pid:supervisor!.pid,pgid:supervisor!.pid,processStartToken};
  const payload=rows.find(row=>row.ppid===supervisor!.pid&&row.command.includes(role==='web'?'next/dist/bin/next':'scripts/worker.ts'));expect(payload).toBeTruthy();
  expect((await app!.observe(identity)).some(row=>row[0]===payload!.pid&&row[2]===true)).toBe(true);
  return {identity,payload:payload!.pid};
}
it.each(['worker','web'] as const)('unexpected actual %s application exit under a live supervisor is nonzero and preserves external Redis',async role=>{
  app=await startLocalApp();await app.ready();const failed=await service(role),sibling=await service(role==='web'?'worker':'web');
  // Stop only the supervisor's scheduling so it is provably alive when its
  // authenticated application dies. Resume it to deliver application-exit.
  app.signal(failed.identity.pid,'SIGSTOP');
  try{app.signal(failed.payload,'SIGKILL');await waitFor(()=>app!.observe(failed.identity),rows=>!rows.some(row=>row[0]===failed.payload),5000);expect(processRows().some(row=>row.pid===failed.identity.pid)).toBe(true);expect(app.child!.exitCode).toBeNull();}
  finally{app.signal(failed.identity.pid,'SIGCONT');}
  await waitFor(()=>app!.child!.exitCode,code=>code!==null,35000);expect(app.child!.exitCode).toBe(1);expect(app.logs).toContain('service-exit');
  expect(await app.observe(failed.identity)).toEqual([]);expect(await app.observe(sibling.identity)).toEqual([]);
  expect(await (await app.queue.client as unknown as import('ioredis').Redis).ping()).toBe('PONG');
});

async function seed(){
  return execFileSync(process.execPath,['--import','tsx','tests/fixtures/launcher-checkpoint.ts','--seed'],{cwd:app!.root,env:{...app!.env,REDIS_URL:app!.redisUrl},encoding:'utf8'}).trim();
}
async function setAction(id:string,action:string){await fs.writeFile(file('model-control-'+id),action);}
async function modelReached(){return waitFor<{pid:number}>(async()=>JSON.parse(await fs.readFile(file('model-reached'),'utf8')),value=>!!value);}
async function terminal(id:string){return waitFor(()=>record(id),row=>['FAILED','COMPLETED'].includes(row.status),180000);}
type TestGuard=GuardIdentity&{jobId:string;attempt:number;workerPid:number};
async function guardRecords():Promise<TestGuard[]>{return (await fs.readFile(file('guards.jsonl'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}
async function guardReady(id:string,attempt=1){return (await waitFor<TestGuard|undefined>(async()=>(await guardRecords()).find(row=>row.jobId===id&&row.attempt===attempt),value=>!!value))!;}

it.each(['launcher','standalone'] as const)('hung provider through %s uses exactly three queue attempts, manual retry and safe HTTP errors',async mode=>{
  app=await startLocalApp({start:false,env:{LECTURE_TIMEOUT_MODEL_MS:'300'}});
  await fs.writeFile(file('model-control'),'hold');
  let independent:ReturnType<LocalTestApp['standalone']>|undefined;
  if(mode==='launcher'){app.launch();await app.ready();}else{independent=app.standalone();await waitFor(()=>independent!.logs.includes('[worker] ready'),Boolean);}
  const id=await seed();await setAction(id,'hold');
  // Durable dispatch and real queue delivery; no direct processor call.
  for(const count of [1,2]){await waitFor(async()=>(await delivery(id)).attemptsMade,n=>n===count,30000);expect(record(id).status).toBe('QUEUED');}
  expect((await terminal(id)).status).toBe('FAILED');expect(await delivery(id)).toMatchObject({attemptsMade:3,state:'failed'});
  expect(record(id)).toMatchObject({queue_generation:1,retry_count:1});
  await delay(300);expect((await delivery(id)).attemptsMade).toBe(3);
  const requests=(await fs.readFile(file('model-requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.jobId===id);
  expect(requests.map(row=>row.attempt)).toEqual([1,2,3]);
  // Next job succeeds under concurrency one after the hung request is cancelled.
  await fs.rm(file('model-control'));
  const next=await seed();expect((await terminal(next)).status).toBe('COMPLETED');expect(await app.queue.getGlobalConcurrency()).toBe(1);
  if(independent){independent.child.kill('SIGINT');expect((await independent.exit).code).toBe(0);app.launch();await app.ready();}
  const failed=await app.job(id);expect(failed.job.status).toBe('FAILED');expect(failed.outputUrl).toBeNull();
  const bin=file('canary-bin');await fs.mkdir(bin);
  await fs.writeFile(path.join(bin,'soffice'),'#!'+process.execPath+'\n'+
    "require('node:fs').writeFileSync(process.env.RECOVERY_TEST_ROOT+'/canary-conversion-reached','');console.log('PRIVATE_HTTP_STDOUT_CANARY');console.error('PRIVATE_HTTP_STDERR_CANARY');process.exit(1);",{mode:0o755});
  // Web was already spawned, so its PATH is fixed. Restart its actual launcher
  // with this private failing executable; no provider or worker replacement.
  expect((await app.stop()).code).toBe(0);app.env.PATH=bin+path.delimiter+app.env.PATH;app.env.LECTURE_TIMEOUT_MODEL_MS='300000';app.launch();await app.ready();
  const malformed=new FormData();malformed.set('slides',new File(['PRIVATE_HTTP_INPUT_CANARY'],'fixture.pptx'));
  const upload=await fetch(app.baseUrl+'/api/jobs',{method:'POST',body:malformed});expect(upload.status).toBe(500);
  expect(await fs.access(file('canary-conversion-reached')).then(()=>true,()=>false)).toBe(true);
  expect(await upload.text()+app.logs).not.toMatch(/PRIVATE_HTTP_(?:INPUT|STDOUT|STDERR)_CANARY/);

  await setAction(id,'error-canary');
  const retry=await fetch(app.baseUrl+'/api/jobs/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({resume:true})});expect(retry.status).toBe(200);
  expect(record(id).queue_generation).toBe(2);
  await terminal(id);expect((await app.job(id)).job.status).toBe('FAILED');
  expect((await jsonLines('raw-canary-reached.jsonl')).filter(row=>row.jobId===id&&row.generation===2).map(row=>row.attempt)).toEqual([1,2,3]);
  expect(JSON.stringify(await app.job(id))+app.logs).not.toMatch(/PRIVATE_PROVIDER_CANARY|PRIVATE_CREDENTIAL_CANARY|PRIVATE_LECTURE_CANARY|PRIVATE_STDOUT_CANARY|PRIVATE_STDERR_CANARY|private\.invalid/);
  expect(await delivery(id,2)).toMatchObject({attemptsMade:3,state:'failed'});
  await setAction(id,'');const resumed=await fetch(app.baseUrl+'/api/jobs/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:'{"resume":true}'});expect(resumed.status).toBe(200);
  expect(record(id).queue_generation).toBe(3);expect((await terminal(id)).status).toBe('COMPLETED');
  expect((await app.stop()).code).toBe(0);
});

it('actual launcher and independent worker serialize different lectures and invocation-local stop preserves the independent worker',async()=>{
  app=await startLocalApp({env:{LECTURE_TEST_OBSERVE_INTAKE:'1'}});await app.ready();await fs.writeFile(file('model-control'),'gate');
  const first=await app.submit();const reached=await modelReached();
  const standalone=app.standalone();await waitFor(()=>standalone.logs.includes('[worker] ready'),Boolean);
  const second=await app.submit(true),submittedAt=Date.now();
  const samples:Array<{at:number;active:number;claims:Array<string|null>}>=[];
  let sampling=true;
  const sample=(async()=>{while(sampling){samples.push({at:Date.now(),active:(await app!.queue.getActive()).length,claims:[record(first).run_token,record(second).run_token]});await delay(20);}})();
  try{
    // Actual completed moveToActive calls AFTER submission prove the other live
    // process tried intake while the first process still holds the model gate.
    const opportunity=await waitFor(async()=>{const rows=await jsonLines('intake-observations.jsonl');return {attempts:rows.filter(e=>e.pid===standalone.child.pid&&e.method==='moveToActive'&&e.phase==='end'&&e.at>=submittedAt),premature:rows.filter(e=>e.method==='processJob'&&e.phase==='start'&&e.jobId===second)};},rows=>rows.attempts.length>=2||rows.premature.length>0,20000);
    expect(opportunity.premature).toEqual([]);expect(opportunity.attempts.length).toBeGreaterThanOrEqual(2);
    expect(standalone.child.exitCode).toBeNull();expect(app.child!.exitCode).toBeNull();expect(record(first).run_token).toBeTruthy();expect(record(second).run_token).toBeNull();
    const contested=await jsonLines('intake-observations.jsonl');expect(contested.some(e=>e.method==='processJob'&&e.phase==='start'&&e.jobId===second)).toBe(false);
    expect((await app.stop()).code).toBe(0);expect(standalone.child.exitCode).toBeNull();expect(standalone.child.signalCode).toBeNull();
    await waitFor(()=>fs.readFile(file('model-reached'),'utf8').then(JSON.parse),row=>row.pid!==reached.pid,15000);
    expect((await delivery(first)).attemptsMade).toBe(0);expect(record(first)).toMatchObject({queue_generation:1,retry_count:0});
    await fs.rm(file('model-control'));
    expect((await terminal(first)).status).toBe('COMPLETED');expect((await terminal(second)).status).toBe('COMPLETED');
    expect(standalone.child.exitCode).toBeNull();standalone.child.kill('SIGINT');expect((await standalone.exit).code).toBe(0);
  }finally{sampling=false;await sample;await fs.writeFile(file('concurrency-samples.json'),JSON.stringify(samples));}
  expect(Math.max(...samples.map(row=>row.active))).toBe(1);expect(samples.every(row=>row.claims.filter(Boolean).length<=1)).toBe(true);
  const active=new Set<string>();let peak=0;
  const events=(await jsonLines('intake-observations.jsonl')).filter(e=>e.method==='processJob');
  for(const e of events){const key=e.pid+'/'+e.id;if(e.phase==='start')active.add(key);else active.delete(key);peak=Math.max(peak,active.size);}
  expect(peak).toBe(1);expect(active.size).toBe(0);
  expect(new Set(events.filter(e=>e.phase==='start').map(e=>e.pid))).toEqual(new Set([reached.pid,standalone.child.pid]));
  expect(new Set(events.filter(e=>e.phase==='start').map(e=>e.jobId))).toEqual(new Set([first,second]));
});

async function installObservationGate(){
  const python=app!.env.PYTHON!;
  await fs.writeFile(file('inspect-python'),`#!/bin/sh
if [ "$4" = scan ] && [ -f "$RECOVERY_TEST_ROOT/hold-scan" ] && [ "$7" = "$(cat "$RECOVERY_TEST_ROOT/hold-scan")" ] && { [ ! -f "$RECOVERY_TEST_ROOT/launcher-only-scan" ] || [ "\${LECTURE_WORKER_START_PAUSED:-}" != 1 ]; }; then
  result=$("$FIXTURE_PYTHON" "$@") || exit $?
  if [ "$result" = '\"absent\"' ]; then
    touch "$RECOVERY_TEST_ROOT/scanning"
    while [ -f "$RECOVERY_TEST_ROOT/hold-scan" ]; do sleep 0.02; done
  fi
  echo "$result"
  exit 0
fi
exec "$FIXTURE_PYTHON" "$@"
`,{mode:0o755});
  app!.env.PYTHON=file('inspect-python');app!.env.FIXTURE_PYTHON=python;
}
async function jsonLines(name:string){return (await fs.readFile(file(name),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}
async function noPayload(identity:Awaited<ReturnType<typeof guardReady>>){expect(await app!.observe(identity)).toEqual([]);}

it.each(['launcher','standalone'] as const)('TERM-resistant payload through %s is gone between three timeout attempts and the following job completes',async mode=>{
  app=await startLocalApp({start:false,env:{LECTURE_TIMEOUT_MODEL_MS:'1000'}});
  await fs.writeFile(file('model-control'),'guard');
  let standalone:ReturnType<LocalTestApp['standalone']>|undefined;
  if(mode==='launcher'){app.launch();await app.ready();}else{standalone=app.standalone();await waitFor(()=>standalone!.logs.includes('[worker] ready'),Boolean);}
  const id=await seed();let previous:Awaited<ReturnType<typeof guardReady>>|undefined;
  for(const attempt of [1,2,3]){
    const guard=await guardReady(id,attempt);expect((await app.observe(guard)).length).toBeGreaterThan(0);
    if(previous)await noPayload(previous);
    await waitFor(async()=>(await delivery(id)).attemptsMade,count=>count===attempt,30000);await noPayload(guard);
    if(attempt<3)expect(record(id).status).toBe('QUEUED');previous=guard;
  }
  expect(record(id).status).toBe('FAILED');expect((await delivery(id)).attemptsMade).toBe(3);
  await fs.rm(file('model-control'));const next=await seed();expect((await terminal(next)).status).toBe('COMPLETED');
  expect(await app.queue.getGlobalConcurrency()).toBe(1);
  if(mode==='launcher')expect((await app.stop()).code).toBe(0);else{standalone!.child.kill('SIGINT');expect((await standalone!.exit).code).toBe(0);}
});

it.each(['launcher','standalone'] as const)('guard-only SIGKILL through %s cannot settle the dispatch before final cleanup observation',async mode=>{
  app=await startLocalApp({start:false});await installObservationGate();await fs.writeFile(file('model-control'),'guard');
  const worker=mode==='standalone'?app.standalone():app.launch();if(mode==='launcher')await app.ready();else await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
  const id=await seed(),next=await seed();const guard=await guardReady(id),before=record(id);
  expect((await app.observe(guard)).length).toBeGreaterThan(0);await fs.writeFile(file('hold-scan'),guard.guardId);
  app.signal(guard.pid,'SIGKILL');await waitFor(()=>fs.access(file('scanning')).then(()=>true,()=>false),Boolean,12000);
  await noPayload(guard);expect(await delivery(id)).toMatchObject({state:'active',attemptsMade:0});
  expect(record(id)).toMatchObject({run_token:before.run_token,status:before.status});expect(record(next).run_token).toBeNull();
  expect((await jsonLines('operation-events.jsonl')).filter(e=>e.jobId===id&&e.operation==='model'&&e.phase==='end')).toEqual([]);
  expect((await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='workload-cleaned'&&e.message.guardId===guard.guardId)).toBe(false);
  await fs.rm(file('hold-scan'));await fs.rm(file('model-control'));
  await waitFor(async()=>(await delivery(id)).attemptsMade,count=>count===1,10000);
  if(mode==='launcher')await waitFor(async()=>(await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='workload-cleaned'&&e.message.guardId===guard.guardId),Boolean);
  // The retry and next lecture can enter only after the observed payload has stopped.
  expect((await terminal(next)).status).toBe('COMPLETED');expect((await terminal(id)).status).toBe('COMPLETED');
  if(mode==='launcher')expect((await app.stop()).code).toBe(0);else{worker.child.kill('SIGINT');expect((await worker.exit).code).toBe(0);}
});

it.each(['launcher','standalone'] as const)('self-group escalation through %s needs no final guard acknowledgement and preserves waiting',async mode=>{
  app=await startLocalApp({start:false});await installObservationGate();await fs.writeFile(file('model-control'),'guard');
  const worker=mode==='standalone'?app.standalone():app.launch();if(mode==='launcher')await app.ready();else await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
  const id=await seed(),next=await seed(),guard=await guardReady(id),before=record(id);
  expect((await app.observe(guard)).length).toBeGreaterThan(0);await fs.writeFile(file('hold-scan'),guard.guardId);
  worker.child.kill('SIGINT');await waitFor(()=>fs.access(file('scanning')).then(()=>true,()=>false),Boolean,12000);
  await noPayload(guard);expect(await delivery(id)).toMatchObject({state:'active',attemptsMade:0});expect(record(id).run_token).toBe(before.run_token);expect(record(next).run_token).toBeNull();
  expect(worker.child.exitCode).toBeNull();
  expect((await jsonLines('operation-events.jsonl')).filter(e=>e.jobId===id&&e.operation==='model'&&e.phase==='end')).toEqual([]);
  expect((await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='workload-cleaned'&&e.message.guardId===guard.guardId)).toBe(false);
  await fs.rm(file('hold-scan'));expect((await worker.exit).code).toBe(0);
  expect((await jsonLines('operation-events.jsonl')).some(e=>e.jobId===id&&e.operation==='model'&&e.phase==='end')).toBe(true);
  if(mode==='launcher')expect((await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='workload-cleaned'&&e.message.guardId===guard.guardId)).toBe(true);
  expect(await delivery(id)).toMatchObject({state:'waiting',attemptsMade:0});expect(record(id).status).toBe('QUEUED');
  expect(record(next).run_token).toBeNull();
});

it.each(['launcher','standalone'] as const)('worker death during guard cleanup through %s leaves autonomous cleanup observable before harness teardown',async mode=>{
  app=await startLocalApp({start:false});if(mode==='launcher')await installObservationGate();await fs.writeFile(file('model-control'),'guard');
  const worker=mode==='standalone'?app.standalone():app.launch();if(mode==='launcher')await app.ready();else await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
  const id=await seed(),next=await seed(),guard=await guardReady(id);
  expect((await app.observe(guard)).length).toBeGreaterThan(0);
  if(mode==='launcher'){await fs.writeFile(file('launcher-only-scan'),'');await fs.writeFile(file('hold-scan'),guard.guardId);}
  app.signal(guard.workerPid,'SIGTERM');await waitFor(()=>fs.access(file('leader-term')).then(()=>true,()=>false),Boolean);
  app.signal(guard.workerPid,'SIGKILL');
  // Neither fixture signaling nor the observer kills the payload. The surviving
  // guard and, in launcher mode, registered takeover own this disappearance.
  await waitFor(()=>app!.observe(guard),rows=>rows.length===0,15000);
  expect((await delivery(id)).attemptsMade).toBe(0);expect(record(next).run_token).toBeNull();
  expect((await jsonLines('operation-events.jsonl')).some(e=>e.jobId===id&&e.operation==='model'&&e.phase==='end')).toBe(false);
  if(mode==='launcher'){
    await waitFor(()=>fs.access(file('scanning')).then(()=>true,()=>false),Boolean,20000);
    expect(worker.child.exitCode).toBeNull();expect(record(next).run_token).toBeNull();
    expect((await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='workload-cleaned'&&e.message.guardId===guard.guardId)).toBe(false);
    await fs.rm(file('hold-scan'));await waitFor(()=>worker.child.exitCode,code=>code!==null,35000);expect(worker.child.exitCode).toBe(1);
  }
  else expect((await worker.exit).signal).toBe('SIGKILL');
});

it('combined standalone worker and guard loss is recorded as forced/unverified rather than an overlap-free recovery claim',async()=>{
  app=await startLocalApp({start:false});await fs.writeFile(file('model-control'),'guard');
  const worker=app.standalone();await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
  const id=await seed(),next=await seed(),guard=await guardReady(id);expect((await app.observe(guard)).length).toBeGreaterThan(0);
  // Freeze the guard so worker disconnect cannot win this compound-loss race.
  app.signal(guard.pid,'SIGSTOP');app.signal(worker.child.pid!,'SIGKILL');app.signal(guard.pid,'SIGKILL');
  expect((await worker.exit).signal).toBe('SIGKILL');
  expect((await app.observe(guard)).length).toBeGreaterThan(0);
  expect(await delivery(id)).toMatchObject({state:'active',attemptsMade:0});expect(record(next).run_token).toBeNull();
  expect((await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='workload-cleaned')).toBe(false);
  // Finally performs authenticated cleanup of the deliberately surviving test
  // payload. No replacement worker is launched while that workload is live.
});

it('replacement owner fences old progress, selections and terminal status through the actual worker',async()=>{
  app=await startLocalApp();await app.checkpoint.set('synthesis');await app.ready();const id=await app.submit();await app.checkpoint.reached();
  const old=record(id),selected=selections(id);expect(old.run_token).toBeTruthy();
  app.write('UPDATE jobs SET run_token=?,lease_until_ms=?,progress=?,current_step=? WHERE id=?','replacement-task10',Date.now()+90000,43,'Replacement owner',id);
  const replacement=record(id);
  await waitFor(async()=>(await jsonLines('operation-events.jsonl')).find(e=>e.jobId===id&&e.operation==='tts'&&e.phase==='end'&&e.outcome==='ownership-lost'),Boolean,30000);
  await app.checkpoint.release();
  const after=record(id);expect(after).toMatchObject({status:replacement.status,progress:43,current_step:'Replacement owner',run_token:'replacement-task10'});
  expect(selections(id)).toEqual(selected);expect(after.queue_generation).toBe(old.queue_generation);
  expect((await app.stop()).code).toBe(0);
  expect(record(id)).toMatchObject({status:replacement.status,progress:43,current_step:'Replacement owner',run_token:'replacement-task10'});
});

it('Redis-disconnected launcher shutdown is bounded, nonterminal, and resumes via retained delivery',async()=>{
  app=await startLocalApp({env:{LECTURE_TIMEOUT_SHUTDOWN_MS:'1800'}});await app.ready();await fs.writeFile(file('model-control'),'hold');
  const id=await app.submit();await modelReached();const owned=app.container()!;execFileSync('docker',['pause',owned],{stdio:'pipe'});
  try{const start=performance.now();expect((await app.stop()).code).toBe(1);expect(performance.now()-start).toBeLessThan(4500);
    expect(record(id)).toMatchObject({status:'QUEUED',retry_count:0,queue_generation:1});expect(app.logs).not.toContain('PRIVATE');
  }finally{execFileSync('docker',['unpause',owned],{stdio:'pipe'});}
  expect((await delivery(id)).attemptsMade).toBe(0);expect(['active','waiting']).toContain((await delivery(id)).state);
  await fs.rm(file('model-control'));app.launch({LECTURE_TIMEOUT_SHUTDOWN_MS:'30000'});await app.ready();expect((await terminal(id)).status).toBe('COMPLETED');expect(record(id).retry_count).toBe(0);expect((await app.stop()).code).toBe(0);
});

it('second launcher signal forces blocked verification without false terminal write or graceful acknowledgement',async()=>{
  app=await startLocalApp({start:false});await installObservationGate();await fs.writeFile(file('model-control'),'guard');app.launch();await app.ready();
  const id=await seed(),next=await seed(),guard=await guardReady(id),before=record(id);const oldServices=[await service('web'),await service('worker')];await app.observe(guard);await fs.writeFile(file('hold-scan'),guard.guardId);
  app.child!.kill('SIGINT');await waitFor(()=>fs.access(file('scanning')).then(()=>true,()=>false),Boolean,12000);await noPayload(guard);
  const second=performance.now();app.child!.kill('SIGINT');await waitFor(()=>app!.child!.exitCode,code=>code!==null,5000);
  expect(app.child!.exitCode).toBe(1);expect(performance.now()-second).toBeLessThan(4500);
  expect(await delivery(id)).toMatchObject({state:'active',attemptsMade:0});expect(record(id)).toMatchObject({run_token:before.run_token,retry_count:0,queue_generation:1});expect(record(next).run_token).toBeNull();
  expect((await jsonLines('worker-ipc.jsonl')).some(e=>e.message.type==='worker-stopped')).toBe(false);
  // Product recovery of THIS abandoned dispatch, with no lock deletion, lease
  // aging or harness cleanup. Natural BullMQ expiry must make it deliver again.
  await fs.rm(file('hold-scan'));await fs.rm(file('model-control'));await app.checkpoint.set('synthesis');
  for(const old of oldServices)await waitFor(()=>app!.observe(old.identity),rows=>rows.length===0,10000);
  app.launch();await app.ready();
  await waitFor(()=>delivery(id),state=>state.stalledCounter===1,120000);
  await app.checkpoint.reached();
  expect(await delivery(id)).toMatchObject({attemptsMade:0,stalledCounter:1});
  expect(record(id)).toMatchObject({queue_generation:1,retry_count:0});
  await app.checkpoint.release();
  expect((await terminal(id)).status).toBe('COMPLETED');expect((await terminal(next)).status).toBe('COMPLETED');
  for(const job of [id,next]){expect(record(job)).toMatchObject({queue_generation:1,retry_count:0});expect(await delivery(job)).toMatchObject({state:'completed',attemptsMade:1});}
  expect(await fs.readFile(path.join(app.evidence,'ownership.jsonl'),'utf8')).not.toContain('harness-finally-start');
  expect((await app.stop()).code).toBe(0);
});

it('actual standalone stalled recovery preserves attempts until the third stall terminal policy and requires explicit retry',async()=>{
  app=await startLocalApp({start:false});await fs.writeFile(file('model-control'),'hold');
  const id=await seed();let worker=app.standalone();
  const observe=async(label:string)=>{
    const client=await app!.queue.client as unknown as import('ioredis').Redis;
    const reads=await Promise.allSettled([delivery(id),Promise.resolve().then(()=>record(id)),client.hgetall(app!.queue.toKey('lecture-'+id+'-g1')),client.xrange(app!.queue.toKey('events'),'-','+')]);
    const snapshot={label,at:Date.now(),...Object.fromEntries(['delivery','sqlite','hash','events'].map((name,index)=>{const result=reads[index];return [name,result.status==='fulfilled'?result.value:{observationError:String(result.reason)}];}))};
    await fs.appendFile(file('stalled-observations.jsonl'),JSON.stringify(snapshot)+'\n');
  };
  for(const stall of [1,2,3]){
    await waitFor(()=>fs.readFile(file('model-reached'),'utf8').then(JSON.parse),row=>row.pid===worker.child.pid,90000);
    const before=record(id);expect(before.status).not.toBe('FAILED');expect((await delivery(id)).attemptsMade).toBe(0);
    await observe('before-kill-'+stall);
    app.signal(worker.child.pid!,'SIGKILL');await worker.exit;await fs.rm(file('model-reached'));
    const client=await app.queue.client;await client.del(app.queue.toKey('lecture-'+id+'-g1:lock'));
    // Advance only fixture lease/lock expiration. BullMQ's real stalled checker,
    // maxStalledCount=2 and actual replacement worker decide delivery/failure.
    app.write('UPDATE jobs SET lease_until_ms=? WHERE id=?',Date.now()-1,id);
    await delay(10);worker=app.standalone();await waitFor(()=>worker.logs.includes('[worker] ready'),Boolean);
    const observed=await withFailureSnapshot(()=>waitFor(()=>delivery(id),state=>state.stalledCounter===stall||state.state==='failed',90000),
      ()=>observe('after-replacement-timeout-'+stall),
      snapshotError=>fs.appendFile(file('stalled-observations.jsonl'),JSON.stringify({label:'snapshot-error',error:String(snapshotError)})+'\n'));
    await observe('after-replacement-'+stall);expect(observed.stalledCounter).toBe(stall);
    if(stall<3)expect(record(id).status).not.toBe('FAILED');
  }
  expect((await terminal(id)).status).toBe('FAILED');expect(await delivery(id)).toMatchObject({state:'failed',stalledCounter:3});
  expect(record(id)).toMatchObject({queue_generation:1,retry_count:1});
  const failed=record(id);await delay(300);expect(record(id)).toEqual(failed);
  await fs.rm(file('model-control'));app.launch();await app.ready();const retry=await fetch(app.baseUrl+'/api/jobs/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:'{"resume":true}'});expect(retry.status).toBe(200);
  expect(record(id).queue_generation).toBe(2);expect((await terminal(id)).status).toBe('COMPLETED');expect((await app.stop()).code).toBe(0);worker.child.kill('SIGINT');expect((await worker.exit).code).toBe(0);
});

it('managed mode preserves a preexisting running isolated Compose Redis and its volume',async()=>{
  app=await startLocalApp({managedRedis:true,start:false});app.compose('up','-d','--wait');const id=app.container()!;
  const before=JSON.parse(execFileSync('docker',['inspect',id],{encoding:'utf8'}))[0];app.launch();await app.ready();expect((await app.stop()).code).toBe(0);
  const after=JSON.parse(execFileSync('docker',['inspect',id],{encoding:'utf8'}))[0];expect(after.State.Running).toBe(true);expect(after.Mounts).toEqual(before.Mounts);
});

it('unknown harness cleanup stays in a bounded child and still attempts independent owned-resource teardown',async()=>{
  app=await startLocalApp({start:false});const fixture=app,id=app.container()!;
  const uncertain={guardId:'fixture-unknown',pid:2147483647,pgid:2147483647,processStartToken:'1'};
  // Register an observer record with intentionally unverifiable identity. No
  // success or retirement may be inferred from its absence in a PID lookup.
  await fixture.observe(uncertain);
  await fixture.observe({guardId:'fixture-absent',pid:2147483646,pgid:2147483646,processStartToken:'1'});
  // Invalid identity is rejected before any OS signal, and remains unknown.
  uncertain.pid=1;uncertain.pgid=1;
  let failure:unknown;try{await fixture.dispose();}catch(error){failure=error;}
  app=undefined;expect(failure).toBeInstanceOf(AggregateError);
  const journal=await fs.readFile(path.join(fixture.evidence,'ownership.jsonl'),'utf8');expect(journal).toContain('cleanup-error');expect(journal).toContain('harness-container-removed');expect(journal).toContain('fixture-absent');
  expect(()=>execFileSync('docker',['inspect',id],{stdio:'pipe'})).toThrow();
  expect(process.pid).toBeGreaterThan(1);await fs.rm(fixture.root,{recursive:true,force:true});
});

it('cleans a created-but-unstarted Compose network and preserves an unrelated network',async()=>{
  app=await startLocalApp({managedRedis:true,start:false});const fixture=app;
  fixture.compose('create','--no-recreate','redis');const container=fixture.container()!;
  const own=execFileSync('docker',['network','ls','--filter','label=com.docker.compose.project='+fixture.project,'--quiet','--no-trunc'],{encoding:'utf8'}).trim();
  expect(own).toMatch(/^[a-f0-9]{64}$/);
  const otherProject=fixture.project+'-incumbent';
  const other=execFileSync('docker',['network','create','--label','com.docker.compose.project='+otherProject,otherProject],{encoding:'utf8'}).trim();
  await fs.writeFile(path.join(fixture.evidence,'network-regression.json'),JSON.stringify({project:fixture.project,container,own,otherProject,other}));
  const failures:unknown[]=[];
  try{
    await fixture.dispose();app=undefined;
    expect(()=>execFileSync('docker',['inspect',container],{stdio:'pipe'})).toThrow();
    expect(()=>execFileSync('docker',['network','inspect',own],{stdio:'pipe'})).toThrow();
    expect(JSON.parse(execFileSync('docker',['network','inspect',other],{encoding:'utf8'}))[0].Id).toBe(other);
  }catch(error){failures.push(error);}
  // Independent exact-resource cleanup also runs after the expected RED assertion.
  for(const [id,project] of [[own,fixture.project],[other,otherProject]])try{
    const result=await import('node:child_process').then(({spawnSync})=>spawnSync('docker',['network','inspect',id],{encoding:'utf8'}));
    if(result.status===0){const row=JSON.parse(result.stdout)[0];if(row.Id!==id||row.Labels['com.docker.compose.project']!==project||Object.keys(row.Containers).length)throw Error('Preserving unowned/attached network');execFileSync('docker',['network','rm',id],{stdio:'pipe'});}
  }catch(error){failures.push(error);}
  if(failures.length)throw new AggregateError(failures,'Compose network fixture regression failed');
});

it.each(['missing-pdftotext','dependency-timeout','startup-shutdown'] as const)('actual launcher %s never admits intake and joins prerequisite work',async mode=>{
  app=await startLocalApp({noRedis:true,start:false,env:{LECTURE_TIMEOUT_STARTUP_MS:'15000',LECTURE_TIMEOUT_SHUTDOWN_MS:'10000',LECTURE_TIMEOUT_DEPENDENCY_MS:'10000'}});
  const bin=file('prerequisite-bin');await fs.mkdir(bin);
  for(const tool of ['ffmpeg','ffprobe','pdftoppm','pdfinfo']){
    if(tool==='ffmpeg'&&mode!=='missing-pdftotext'){
      await fs.writeFile(path.join(bin,tool),'#!'+process.execPath+'\n'+"const fs=require('node:fs');const witness=process.env.LECTURE_GUARD_WITNESS.split('/');fs.writeFileSync(process.env.RECOVERY_TEST_ROOT+'/dependency-admitted',JSON.stringify({guardId:witness[0],processStartToken:witness[1],pid:process.ppid,pgid:process.ppid}));process.on('SIGTERM',()=>{fs.writeFileSync(process.env.RECOVERY_TEST_ROOT+'/dependency-term','received');setTimeout(()=>{fs.writeFileSync(process.env.RECOVERY_TEST_ROOT+'/dependency-exit','exited');process.exit(0);},150);});setInterval(()=>{},1000);",{mode:0o755});
    }else await fs.symlink(execFileSync('/usr/bin/which',[tool],{encoding:'utf8'}).trim(),path.join(bin,tool));
  }
  app.env.PATH=bin;app.launch();
  let identity:GuardIdentity|undefined;
  if(mode!=='missing-pdftotext'){
    identity=await waitFor<GuardIdentity>(()=>fs.readFile(file('dependency-admitted'),'utf8').then(JSON.parse),Boolean,15000);
    if(mode==='startup-shutdown')expect((await app.stop()).code).toBe(0);
  }
  await waitFor(()=>app!.child!.exitCode,code=>code!==null,15000);
  if(mode==='missing-pdftotext'){expect(app.child!.exitCode).toBe(1);expect(app.logs).toContain('dependency-missing');}
  else{
    expect(await fs.readFile(file('dependency-term'),'utf8')).toBe('received');expect(await fs.readFile(file('dependency-exit'),'utf8')).toBe('exited');
    expect(await app.observe(identity!)).toEqual([]);
    if(mode==='dependency-timeout'){expect(app.child!.exitCode).toBe(1);expect(app.logs).toContain('"code":"timeout"');}
    else expect(app.logs).not.toContain('"code":"timeout"');
  }
  expect(app.logs).not.toContain('[local] '+app.baseUrl);expect(await fs.access(file('model-requests.jsonl')).then(()=>true,()=>false)).toBe(false);
  expect(await fs.access(app.dbPath+'.local.lock').then(()=>true,()=>false)).toBe(false);
});

it.each(['localhost','::1'])('actual launcher serves HTTP only from its canonical %s web endpoint',async host=>{
  app=await startLocalApp({env:{HOST:host}});await app.ready();
  expect(app.baseUrl.startsWith(host==='::1'?'http://[::1]:':'http://127.0.0.1:')).toBe(true);
  const web=await service('web'),worker=await service('worker');
  const response=await fetch(app.baseUrl+'/api/health');expect(response.status).toBe(200);expect((await response.json()).status).toBe('healthy');
  expect((await app.stop()).code).toBe(0);
  expect(await app.observe(web.identity)).toEqual([]);expect(await app.observe(worker.identity)).toEqual([]);
});

it('untouched Next routing control retains its unmatched framework HTML 404',async()=>{
  app=await startLocalApp({untouchedNext:true});await app.ready();
  const url=app.baseUrl+'/api/jobs/untouched-control/extra',response=await fetch(url),body=Buffer.from(await response.arrayBuffer());
  await fs.writeFile(path.join(app.evidence,'untouched-next-control.body'),body,{mode:0o600});
  await fs.writeFile(path.join(app.evidence,'untouched-next-control.json'),JSON.stringify({url,status:response.status,contentType:response.headers.get('content-type'),bytes:body.length,sha256:sha256(body),instrumented:false}));
  expect(response.status).toBe(404);expect(response.headers.get('content-type')).toContain('text/html');
  expect(await fs.access(file('http-observation')).then(()=>true,()=>false)).toBe(false);
  expect((await app.stop()).code).toBe(0);
});

it.each(['delayed-exit','resistant','second-signal'] as const)('actual web request preserves normal TERM grace and verifies %s cleanup before launcher result',async mode=>{
  app=await startLocalApp({start:false});const bin=file('web-grace-bin');await fs.mkdir(bin);
  const ffmpeg=execFileSync('/usr/bin/which',['ffmpeg'],{encoding:'utf8'}).trim();
  await fs.writeFile(path.join(bin,'ffmpeg'),'#!'+process.execPath+'\n'+[
    "const fs=require('node:fs'),cp=require('node:child_process'),root=process.env.RECOVERY_TEST_ROOT;",
    "if(process.env.LECTURE_LOCAL_WEB_BRIDGE&&fs.existsSync(root+'/web-grace-mode')){",
    " const mode=fs.readFileSync(root+'/web-grace-mode','utf8'),witness=process.env.LECTURE_GUARD_WITNESS.split('/');",
    " fs.writeFileSync(root+'/web-grace-admitted',JSON.stringify({guardId:witness[0],processStartToken:witness[1],pid:process.ppid,pgid:process.ppid}));let term=false;",
    " process.on('SIGTERM',()=>{if(term)return;term=true;fs.writeFileSync(root+'/web-grace-term','received');if(mode==='delayed-exit')setTimeout(()=>{fs.writeFileSync(root+'/web-grace-exit','exited');process.exit(0);},350);});setInterval(()=>{},1000);",
    "}else{const child=cp.spawn("+JSON.stringify(ffmpeg)+",process.argv.slice(2),{stdio:'inherit'});child.on('exit',code=>process.exit(code??1));}",
  ].join('\n'),{mode:0o755});
  app.env.PATH=bin+path.delimiter+app.env.PATH;app.launch();await app.ready();await fs.writeFile(file('web-grace-mode'),mode);
  const request=fetch(app.baseUrl+'/api/health').catch(error=>error);
  const identity=await waitFor<GuardIdentity>(()=>fs.readFile(file('web-grace-admitted'),'utf8').then(JSON.parse),Boolean,15000);
  const started=performance.now(),stopped=app.stop();
  if(mode==='second-signal'){await waitFor(()=>fs.readFile(file('web-grace-term'),'utf8'),Boolean,5000);await delay(100);app.child!.kill('SIGINT');}
  const result=await stopped,elapsed=performance.now()-started;await request;
  expect(await fs.readFile(file('web-grace-term'),'utf8')).toBe('received');
  // A second-signal result is explicitly forced/unverified. Observe eventual
  // product cleanup before any harness intervention; ordinary results must
  // already have joined absence.
  if(mode==='second-signal')await waitFor(()=>app!.observe(identity),rows=>rows.length===0,10000);
  else expect(await app.observe(identity)).toEqual([]);
  await fs.writeFile(path.join(app.evidence,'web-grace-result.json'),JSON.stringify({mode,result,launcherElapsedMs:elapsed,absenceObservedAfterMs:performance.now()-started,beforeHarnessCleanup:true}));
  if(mode==='delayed-exit'){expect(result.code).toBe(0);expect(await fs.readFile(file('web-grace-exit'),'utf8')).toBe('exited');expect(elapsed).toBeGreaterThanOrEqual(350);}
  if(mode==='resistant'){expect(result.code).toBe(0);expect(elapsed).toBeGreaterThanOrEqual(4900);}
  if(mode==='second-signal'){expect(result.code).toBe(1);expect(elapsed).toBeLessThan(4500);}
  expect(await fs.readFile(path.join(app.evidence,'ownership.jsonl'),'utf8')).not.toContain('harness-finally-start');
});


it('static icon metadata keeps the first existing-job GET dispatchable during a rescan',async()=>{
  app=await startLocalApp({start:false});
  const supervisor=file('scripts/local.ts'),source=await fs.readFile(supervisor,'utf8');
  const preload="path.resolve('tests/fixtures/local-http-observer.cjs')";
  expect(source.split(preload)).toHaveLength(2);
  await fs.writeFile(supervisor,source.replace(preload,"path.resolve('tests/fixtures/metadata-rescan-observer.cjs')"));
  await fs.writeFile(file('model-control'),'hold');app.launch();await app.ready();
  const html=await(await fetch(app.baseUrl+'/')).text();
  await fs.writeFile(path.join(app.evidence,'metadata-home.html'),html);
  const expected=[
    {href:'/favicon.ico?favicon.489baa54.ico',sizes:'64x64',type:'image/x-icon',asset:'favicon.ico'},
    {href:'/icon.svg?icon.52a8dd7b.svg',sizes:'any',type:'image/svg+xml',asset:'icon.svg'},
  ];
  const icons=[];
  for(const icon of expected){
    expect(html).toContain('href="'+icon.href+'" sizes="'+icon.sizes+'" type="'+icon.type+'"');
    const response=await fetch(app.baseUrl+icon.href),body=Buffer.from(await response.arrayBuffer());
    const asset=await fs.readFile(file('public/'+icon.asset)).catch(()=>fs.readFile(file('app/'+icon.asset)));
    expect(response.status).toBe(200);expect(body.equals(asset)).toBe(true);
    icons.push({...icon,status:response.status,sha256:sha256(body),bytes:body.length,headers:Object.fromEntries(response.headers)});
  }
  const id=await app.submit(),route=await fs.readFile(file('app/api/jobs/[id]/route.ts')),page=await fs.readFile(file('app/page.tsx'));
  expect(record(id).id).toBe(id);
  const token='first-job-get-rescan';await fs.writeFile(file('metadata-control.json'),JSON.stringify({token}));await fs.writeFile(file('metadata-hold'),'');
  const hasMetadata=await fs.access(file('app/favicon.ico')).then(()=>true,()=>false);
  const readEvents=async()=> (await fs.readFile(file('metadata-observation.jsonl'),'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  try{
    const now=new Date();await fs.utimes(file('app/page.tsx'),now,now);
    await waitFor(()=>fs.readFile(file('metadata-cleared.json'),'utf8').then(JSON.parse),row=>row.token===token,15000);
    if(hasMetadata)await waitFor(()=>fs.readFile(file('metadata-held.json'),'utf8').then(JSON.parse),row=>row.token===token&&row.appFiles.length===0,15000);
    // No prior GET for this job, retry, response substitution or route prewarm.
    expect((await app.job(id)).job.id).toBe(id);
    expect((await readEvents()).some(row=>row.event==='metadata-await')).toBe(false);
    expect((await fs.readFile(file('app/api/jobs/[id]/route.ts'))).equals(route)).toBe(true);
    expect((await fs.readFile(file('app/page.tsx'))).equals(page)).toBe(true);
  }finally{
    await fs.rm(file('metadata-hold'),{force:true});
    await fs.writeFile(path.join(app.evidence,'metadata-rescan.json'),JSON.stringify({id,firstStrictJobRequests:1,icons,events:await readEvents()},null,2));
  }
  const web=await service('web'),worker=await service('worker');expect((await app.stop()).code).toBe(0);
  expect(await app.observe(web.identity)).toEqual([]);expect(await app.observe(worker.identity)).toEqual([]);
});
