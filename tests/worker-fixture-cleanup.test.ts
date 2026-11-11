import { expect,it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GuardIdentity } from '../lib/processing/command-types';
import { cleanupWorkerFixture,createWorkerFixture } from './helpers/worker-fixture-cleanup';
const python=process.env.PYTHON||path.resolve('.venv/bin/python3');
it('actual shutdown teardown retains unknown identities and continues independent cleanup without killing the runner',async()=>{
  const unknown:GuardIdentity={guardId:'shutdown-unknown',pid:1,pgid:1,processStartToken:'1'};
  const absent:GuardIdentity={guardId:'shutdown-absent',pid:2147483646,pgid:2147483646,processStartToken:'1'};
  const records=new Map([[unknown.guardId,unknown],[absent.guardId,absent]]),closed:string[]=[];
  // Keep the deliberately unknown identity in its own retained evidence root.
  const retained=await fs.mkdtemp(path.join(os.tmpdir(),'lc-shutdown-unknown-'));
  try{
    await expect(cleanupWorkerFixture({root:retained,python,guards:records,closeQueue:()=>{closed.push('queue');},closeDatabase:()=>{closed.push('database');},restoreEnvironment:()=>{closed.push('environment');}})).rejects.toThrow(AggregateError);
    expect(closed).toEqual(['queue','database','environment']);expect(process.pid).toBeGreaterThan(1);
    expect(JSON.parse(await fs.readFile(path.join(retained,'unresolved-guards.json'),'utf8'))).toEqual([unknown]);
    expect([...records.values()]).toEqual([unknown]);
    // Resolving the deliberately invalid identity permits a later independent
    // exact cleanup. Unknown identity was retained until this explicit action.
    records.delete(unknown.guardId);
    await cleanupWorkerFixture({root:retained,python,guards:records,closeQueue:()=>{closed.push('second-queue');},closeDatabase:()=>{},restoreEnvironment:()=>{}});
    expect(closed).toContain('second-queue');expect(existsSync(retained)).toBe(false);
  }finally{await fs.rm(retained,{recursive:true,force:true});}
});

it('two suite fixture lifecycles retain unknowns only at their original root and bind late IPC to its owner',async()=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'lc-two-fixtures-')),firstRoot=path.join(base,'first'),secondRoot=path.join(base,'second');
  await fs.mkdir(firstRoot);await fs.mkdir(secondRoot);
  const unknown:GuardIdentity={guardId:'first-unknown',pid:1,pgid:1,processStartToken:'1'};
  const own:GuardIdentity={guardId:'second-absent',pid:2147483646,pgid:2147483646,processStartToken:'1'};
  const late:GuardIdentity={guardId:'first-late',pid:2147483645,pgid:2147483645,processStartToken:'1'};
  const acknowledgements:string[]=[],closed:string[]=[];
  const registration=(identity:GuardIdentity)=>({protocol:1,type:'guard-register',guardId:identity.guardId,identity});
  const cleaned=(identity:GuardIdentity)=>({protocol:1,type:'workload-cleaned',guardId:identity.guardId,evidence:{guardId:identity.guardId,guard:'reaped',workload:'terminated'}});
  const cleanup=(owner:ReturnType<typeof createWorkerFixture>)=>cleanupWorkerFixture({root:owner.root,python,guards:owner.guards,closeQueue:()=>{closed.push(owner.root);},closeDatabase:()=>{},restoreEnvironment:()=>{}});
  try{
    const first=createWorkerFixture(firstRoot),firstListener=first.listen(id=>acknowledgements.push('first/'+id));firstListener(registration(unknown));
    await expect(cleanup(first)).rejects.toThrow(AggregateError);
    const retained=await fs.readFile(path.join(firstRoot,'unresolved-guards.json'),'utf8');expect(JSON.parse(retained)).toEqual([unknown]);
    const second=createWorkerFixture(secondRoot),secondListener=second.listen(id=>acknowledgements.push('second/'+id));secondListener(registration(own));
    const selected=second.guards.values().next().value;
    await expect(cleanup(second)).resolves.toBeUndefined();expect(selected).toEqual(own);expect(existsSync(secondRoot)).toBe(false);
    // Messages from the prior worker must neither register into the replacement
    // registry nor let its cleanup notification retire the replacement's guard.
    secondListener(registration(own));firstListener(cleaned(own));expect(second.guards.get(own.guardId)).toEqual(own);
    firstListener(registration(late));secondListener(cleaned(unknown));expect(first.guards.get(unknown.guardId)).toEqual(unknown);expect(first.guards.get(late.guardId)).toEqual(late);
    expect(second.guards.has(late.guardId)).toBe(false);expect(await fs.readFile(path.join(firstRoot,'unresolved-guards.json'),'utf8')).toBe(retained);
    expect(await fs.access(path.join(secondRoot,'unresolved-guards.json')).then(()=>true,()=>false)).toBe(false);
    expect(closed).toEqual([firstRoot,secondRoot]);expect(acknowledgements).toEqual(['first/first-unknown','second/second-absent','second/second-absent','first/first-late']);
  }finally{await fs.rm(base,{recursive:true,force:true});}
});
