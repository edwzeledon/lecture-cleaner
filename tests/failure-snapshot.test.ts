import { expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withFailureSnapshot } from './helpers/failure-snapshot';
it('writes the final stalled evidence before rethrowing the original timeout',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'stall-snapshot-')),timeout=new Error('original stalled wait timeout'),events:string[]=[];
  try{await expect(withFailureSnapshot(async()=>{throw timeout;},async()=>{events.push('snapshot');await fs.writeFile(path.join(root,'evidence.json'),JSON.stringify({hash:{stalledCounter:'3'},events:[['failed']],sqlite:{status:'FAILED'}}));},async()=>{events.push('capture error');})).rejects.toBe(timeout);
    expect(events).toEqual(['snapshot']);expect(JSON.parse(await fs.readFile(path.join(root,'evidence.json'),'utf8'))).toMatchObject({hash:{stalledCounter:'3'},sqlite:{status:'FAILED'}});
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
it('keeps the wait error when the final snapshot itself fails',async()=>{
  const timeout=new Error('wait'),observation=new Error('snapshot');let captured:unknown;
  await expect(withFailureSnapshot(async()=>{throw timeout;},async()=>{throw observation;},async error=>{captured=error;})).rejects.toBe(timeout);expect(captured).toBe(observation);
});
