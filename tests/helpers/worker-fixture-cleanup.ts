import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, type ChildProcess } from 'node:child_process';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../../lib/processing/command-types';
/** This is the actual worker-shutdown afterEach implementation. Unknown guard
 * recovery cannot kill the runner, discard identity, or skip independent closes. */
export async function cleanupWorkerFixture(options:{root:string;python:string;guards:Map<string,GuardIdentity>;child?:ChildProcess;closeQueue:()=>unknown;closeDatabase:()=>unknown;restoreEnvironment:()=>void}) {
  const {root,python,guards,child}=options,failures:unknown[]=[],unresolved:GuardIdentity[]=[];
  const attempt=async(fn:()=>unknown|Promise<unknown>)=>{try{await fn();}catch(error){failures.push(error);}};
  await attempt(()=>fs.rm(path.join(root,'hold-scan'),{force:true}));
  await attempt(async()=>{if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await exited;}});
  for(const identity of guards.values()){
    try{execFileSync(process.execPath,['--import','tsx','tests/fixtures/recover-test-guard.ts',JSON.stringify(identity)],{cwd:process.cwd(),env:{...process.env,PYTHON:python},encoding:'utf8',timeout:9000});guards.delete(identity.guardId);}
    catch(error){unresolved.push(identity);failures.push(error);}
  }
  if(unresolved.length)await attempt(()=>fs.writeFile(path.join(root,'unresolved-guards.json'),JSON.stringify(unresolved)));
  await attempt(options.closeQueue);await attempt(options.closeDatabase);await attempt(options.restoreEnvironment);
  if(!failures.length)await attempt(()=>fs.rm(root,{recursive:true,force:true}));
  if(failures.length)throw new AggregateError(failures,'Worker fixture teardown incomplete; retained '+root);
}

/** Each root owns its retained records and every listener closes over that map. */
export function createWorkerObservation(){
  const output={text:'',chunks:[] as Buffer[]},messages:string[]=[],rawMessages:unknown[]=[];
  return {output,messages,rawMessages,capture(chunk:Buffer){output.text+=chunk;output.chunks.push(Buffer.from(chunk));},observe(raw:unknown){rawMessages.push(raw);}};
}
export function createWorkerFixture(root:string){
  const guards=new Map<string,GuardIdentity>();
  return {root,guards,...createWorkerObservation(),listen(acknowledge:(guardId:string)=>void,observe:(type:string)=>void=()=>{}){
    return (raw:unknown)=>{
      const msg=raw as {protocol:number;type:string;guardId:string;identity:GuardIdentity;evidence?:WorkloadCleanupEvidence};
      if(msg.protocol!==1)return;observe(msg.type);
      if(msg.type==='guard-register'){guards.set(msg.guardId,msg.identity);acknowledge(msg.guardId);}
      if(msg.type==='workload-cleaned'&&msg.evidence?.guardId===msg.guardId&&msg.evidence.guard==='reaped'&&['terminated','never-started'].includes(msg.evidence.workload))guards.delete(msg.guardId);
    };
  }};
}
