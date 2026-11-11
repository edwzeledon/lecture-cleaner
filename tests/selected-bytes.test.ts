import { expect,it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { snapshotSelectedBytes } from './helpers/selected-bytes';
it('detects changed selected deck member bytes while the manifest and selected row stay identical',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lc-members-'));
  const describe=(data:string)=>({size:Buffer.byteLength(data),sha256:createHash('sha256').update(data).digest('hex')});
  try{
    await fs.writeFile(path.join(root,'texts.json'),'text');await fs.writeFile(path.join(root,'1.png'),'page');
    const manifest=JSON.stringify({text:{path:'texts.json',...describe('text')},pages:[{path:'1.png',...describe('page')}]});await fs.writeFile(path.join(root,'manifest.json'),manifest);
    const selected=[{logical_key:'deck_bundle',file_path:path.join(root,'manifest.json'),...describe(manifest)}];
    expect(Object.keys(await snapshotSelectedBytes(selected))).toHaveLength(3);
    for(const [member,original] of [['texts.json','text'],['1.png','page']]){
      await fs.writeFile(path.join(root,member),'changed');await expect(snapshotSelectedBytes(selected)).rejects.toThrow('Selected member bytes changed');await fs.writeFile(path.join(root,member),original);
    }
    expect(Object.keys(await snapshotSelectedBytes(selected))).toHaveLength(3);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
