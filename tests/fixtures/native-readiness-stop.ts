// Linux dependency-image control: native SIGSTOP replaces only Docker pause.
// The worker entrypoint, IPC stop budget, assertions and broker bytes are real.
import { spawn, fork, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { freePort, waitFor } from '../helpers/local-app';
import type { GuardIdentity } from '../../lib/processing/command-types';

async function main() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lc-native-readiness-')),port=await freePort();
  const redis=spawn('redis-server',['--bind','127.0.0.1','--port',String(port),'--dir',root,'--databases','64','--appendonly','no'],{stdio:['ignore','pipe','pipe']});
  let redisLog='',logs='',worker:ChildProcess|undefined,paused=false,primary:unknown;
  const messages:unknown[]=[],guards:GuardIdentity[]=[],cleanupErrors:string[]=[];
  const redisExit=new Promise(resolve=>redis.once('exit',(code,signal)=>resolve({code,signal})));
  for(const stream of [redis.stdout!,redis.stderr!])stream.on('data',chunk=>{redisLog+=chunk;});
  let workerExit:Promise<{code:number|null;signal:NodeJS.Signals|null}>|undefined;
  try{
    await waitFor(()=>redisLog.includes('Ready to accept connections'),Boolean);
    assert.equal(execFileSync('redis-cli',['-p',String(port),'PING'],{encoding:'utf8'}).trim(),'PONG');
    redis.kill('SIGSTOP');paused=true;
    await waitFor(async()=>/State:\s+T/.test(await fs.readFile('/proc/'+redis.pid+'/status','utf8')),Boolean);
    worker=fork('scripts/worker.ts',[],{execArgv:['--import','tsx'],silent:true,env:{
      PATH:process.env.PATH,HOME:root,PYTHON:process.env.PYTHON,NODE_ENV:'test',
      REDIS_URL:'redis://127.0.0.1:'+port+'/3',DB_PATH:path.join(root,'db.sqlite'),
      JOBS_DATA_DIR:path.join(root,'jobs'),OUTPUTS_DIR:path.join(root,'outputs'),RECOVERY_TEST_ROOT:root,
      LC_FOUNDATION_FIXTURE:path.basename(root),LECTURE_TEST_ADAPTER:'frozen',LECTURE_WORKER_START_PAUSED:'1',LECTURE_TEST_OBSERVE_INTAKE:'1',
    }});
    workerExit=new Promise(resolve=>worker!.once('exit',(code,signal)=>resolve({code,signal})));
    for(const stream of [worker.stdout!,worker.stderr!])stream.on('data',chunk=>{logs+=chunk;});
    worker.on('message',raw=>{messages.push(raw);const msg=raw as {type?:string;identity?:GuardIdentity};if(msg.type==='guard-register'&&msg.identity)guards.push(msg.identity);});
    await waitFor(()=>logs.includes('"operation":"startup"'),Boolean);
    const stopping=performance.now();worker.send({protocol:1,type:'worker-stop',budgetMs:4000});
    await waitFor(()=>worker!.exitCode!==null||worker!.signalCode!==null,Boolean,8000);
    const result=await workerExit;
    const observation={root,port,redisPid:redis.pid,workerPid:worker.pid,result,messages,guards,stopMs:performance.now()-stopping,redisPaused:/State:\s+T/.test(await fs.readFile('/proc/'+redis.pid+'/status','utf8')),databaseExists:existsSync(path.join(root,'db.sqlite')),intakeExists:existsSync(path.join(root,'intake-observations.jsonl'))};
    await fs.writeFile(path.join(root,'before-harness-cleanup.json'),JSON.stringify(observation,null,2));
    assert.deepEqual(result,{code:0,signal:null});
    assert.equal(messages.filter(raw=>(raw as {type?:string}).type==='worker-stopped').length,1);
    assert.equal(messages.some(raw=>(raw as {type?:string}).type==='worker-ready'),false);
    assert.equal(guards.length,0);assert.equal(observation.databaseExists,false);assert.equal(observation.intakeExists,false);assert.equal(observation.redisPaused,true);
    assert.doesNotMatch(logs,/Unhandled error event|Emitted 'error' event|Stream isn't writeable/);
    console.log(JSON.stringify({root,result,stopMs:observation.stopMs,acknowledged:true,noIntake:true,guards:0,redisStillPausedBeforeHarnessCleanup:true}));
  }catch(error){primary=error;throw error;}
  finally{
    await fs.writeFile(path.join(root,'worker.log'),logs).catch(error=>cleanupErrors.push(String(error)));
    await fs.writeFile(path.join(root,'redis.log'),redisLog).catch(error=>cleanupErrors.push(String(error)));
    if(primary)await fs.writeFile(path.join(root,'failure.txt'),String(primary)).catch(error=>cleanupErrors.push(String(error)));
    if(worker&&worker.exitCode===null&&worker.signalCode===null){worker.kill('SIGKILL');await workerExit;}
    for(const identity of guards)try{execFileSync(process.execPath,['--import','tsx','tests/fixtures/recover-test-guard.ts',JSON.stringify(identity)],{env:process.env,timeout:9000,stdio:'pipe'});}catch(error){cleanupErrors.push(String(error));}
    if(paused)redis.kill('SIGCONT');
    if(redis.exitCode===null&&redis.signalCode===null)redis.kill('SIGTERM');
    await redisExit;
    await fs.writeFile(path.join(root,'harness-cleanup.json'),JSON.stringify({redisExit:redis.exitCode,redisSignal:redis.signalCode,cleanupErrors},null,2));
    if(!primary&&cleanupErrors.length)throw new AggregateError(cleanupErrors,'Native fixture cleanup failed; retained '+root);
    console.error('Native readiness evidence '+root);
  }
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
