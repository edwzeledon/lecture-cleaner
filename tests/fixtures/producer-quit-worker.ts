// Native Linux Redis counterpart of the actual Docker-backed ready-stop case.
import {spawn,fork,execFileSync,type ChildProcess} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {freePort,waitFor} from '../helpers/local-app';
import {redisQuitPeer} from '../helpers/redis-quit-peer';
import {independentCleanup} from '../helpers/independent-cleanup';
async function main(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lc-quit-worker-')),port=await freePort();
  const redis=spawn('redis-server',['--bind','127.0.0.1','--port',String(port),'--dir',root,'--appendonly','no'],{stdio:['ignore','pipe','pipe']});
  let redisLog='',workerLog='';const messages:Array<{type?:string}>=[];
  const redisExit=new Promise(resolve=>redis.once('exit',(code,signal)=>resolve({code,signal})));
  for(const stream of [redis.stdout!,redis.stderr!])stream.on('data',chunk=>{redisLog+=chunk;});
  let peer:Awaited<ReturnType<typeof redisQuitPeer>>|undefined,worker:ChildProcess|undefined,workerExit:Promise<unknown>|undefined,primary:unknown;
  let started=0,ackMs:number|undefined;
  try{
  await waitFor(()=>redisLog.includes('Ready to accept connections'),Boolean);
  peer=await redisQuitPeer('peer-close',{host:'127.0.0.1',port});
  worker=fork('scripts/worker.ts',[],{execArgv:['--import','tsx'],silent:true,env:{...process.env,HOME:root,NODE_ENV:'test',REDIS_URL:'redis://127.0.0.1:'+peer.port+'/3',DB_PATH:path.join(root,'db.sqlite'),JOBS_DATA_DIR:path.join(root,'jobs'),OUTPUTS_DIR:path.join(root,'outputs'),LC_FOUNDATION_FIXTURE:path.basename(root),RECOVERY_TEST_ROOT:root,LECTURE_WORKER_START_PAUSED:'1',LECTURE_TEST_OBSERVE_INTAKE:'1'}});
  workerExit=new Promise(resolve=>worker!.once('exit',(code,signal)=>resolve({code,signal})));
  for(const stream of [worker.stdout!,worker.stderr!])stream.on('data',chunk=>{workerLog+=chunk;});
  worker.on('message',raw=>{const message=raw as {type?:string};messages.push(message);if(message.type==='worker-stopped')ackMs=performance.now()-started;});
    await waitFor(()=>messages.some(m=>m.type==='worker-ready'),Boolean);
    started=performance.now();worker.send({protocol:1,type:'worker-stop',budgetMs:4000});
    await waitFor(()=>worker!.exitCode!==null||worker!.signalCode!==null,Boolean,8000);
    const result=await workerExit;const observation={root,result,ackMs,budgetMs:4000,messages,quitCommands:peer.commands.filter(a=>a[0].toLowerCase()==='quit').length,beforeHarnessCleanup:true};
    await fs.writeFile(path.join(root,'before-harness-cleanup.json'),JSON.stringify(observation,null,2));
    assert.deepEqual(result,{code:0,signal:null});assert.equal(messages.filter(m=>m.type==='worker-stopped').length,1);assert.ok(ackMs!==undefined&&ackMs<4000);assert.ok(observation.quitCommands>0);assert.equal(messages.some(m=>m.type==='guard-register'),false);
    assert.equal(await fs.access(path.join(root,'intake-observations.jsonl')).then(()=>true,()=>false),false);
    console.log(JSON.stringify(observation));
  }catch(error){primary=error;throw error;}finally{
    const failures=await independentCleanup([
      ()=>fs.writeFile(path.join(root,'worker.log'),workerLog),()=>fs.writeFile(path.join(root,'redis.log'),redisLog),
      ()=>fs.writeFile(path.join(root,'last-state.json'),JSON.stringify({workerPid:worker?.pid,redisPid:redis.pid,messages,error:String(primary)})),
      ()=>{if(primary)execFileSync('tar',['-czf',root+'-before-cleanup.tar.gz','-C',root,'.']);},
      async()=>{if(worker&&worker.exitCode===null&&worker.signalCode===null){worker.kill('SIGKILL');await workerExit;}},
      ()=>peer?.close(),async()=>{redis.kill('SIGTERM');await redisExit;},
    ]);
    await fs.writeFile(path.join(root,'cleanup.json'),JSON.stringify({workerExited:worker?.exitCode,redisExited:redis.exitCode,failures:failures.map(String)}));
    if(!primary&&failures.length)throw new AggregateError(failures,'Native QUIT fixture cleanup incomplete');
  }
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
