import { expect,it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GuardIdentity } from '../lib/processing/command-types';
import { cleanupWorkerFixture } from './helpers/worker-fixture-cleanup';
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
