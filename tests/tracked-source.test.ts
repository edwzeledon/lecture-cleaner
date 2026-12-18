import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { copyTrackedSource } from './helpers/tracked-source';
let root:string;
afterEach(async()=>{if(root)await fs.rm(root,{recursive:true,force:true});});
async function fixture(){root=await fs.mkdtemp(path.join(os.tmpdir(),'lc-source-copy-'));const source=path.join(root,'source'),dest=path.join(root,'dest');await fs.mkdir(source);await fs.mkdir(dest);return {source,dest};}
it('copies current tracked bytes while excluding unrelated untracked files',async()=>{
  const {source,dest}=await fixture();execFileSync('git',['init','--quiet'],{cwd:source});await fs.writeFile(path.join(source,'tracked'),'index');execFileSync('git',['add','tracked'],{cwd:source});
  await fs.writeFile(path.join(source,'tracked'),'working tree');await fs.writeFile(path.join(source,'private-untracked'),'secret');
  await copyTrackedSource(source,dest);expect(await fs.readFile(path.join(dest,'tracked'),'utf8')).toBe('working tree');expect(await fs.readdir(dest)).toEqual(['tracked']);
});
it.each(['../outside','x/../../outside','/absolute','x//file','./file','x/../file','x\\file'])('rejects manifest %s before any copy or outside write',async entry=>{
  const {source,dest}=await fixture();await fs.writeFile(path.join(source,'good'),'ok');await fs.writeFile(path.join(root,'outside'),'retain');
  await expect(copyTrackedSource(source,dest,['good',entry])).rejects.toThrow();expect(await fs.readdir(dest)).toEqual([]);expect(await fs.readFile(path.join(root,'outside'),'utf8')).toBe('retain');
});
it.each(['source','destination'])('rejects a %s symlink before copying or writing outside',async side=>{
  const {source,dest}=await fixture();await fs.mkdir(path.join(source,'nested'));await fs.writeFile(path.join(source,'nested/file'),'new');await fs.writeFile(path.join(root,'outside'),'retain');
  if(side==='source'){
    await fs.symlink(path.join(root,'outside'),path.join(source,'link'));await expect(copyTrackedSource(source,dest,['link'])).rejects.toThrow();expect(await fs.readdir(dest)).toEqual([]);
  }else{
    await fs.symlink(root,path.join(dest,'nested'));await expect(copyTrackedSource(source,dest,['nested/file'])).rejects.toThrow();expect(await fs.access(path.join(root,'file')).then(()=>true,()=>false)).toBe(false);
  }
  expect(await fs.readFile(path.join(root,'outside'),'utf8')).toBe('retain');
});
it('rejects a dangling destination ancestor before an earlier copy can activate its escape',async()=>{
  const {source,dest}=await fixture();const outside=path.join(root,'outside');await fs.mkdir(outside);await fs.writeFile(path.join(outside,'sentinel'),'retain');
  await fs.mkdir(path.join(source,'new'));await fs.mkdir(path.join(source,'alias'));await fs.writeFile(path.join(source,'new/one'),'one');await fs.writeFile(path.join(source,'alias/sentinel'),'replacement');
  // Keep the literal absent new/ component: normalizing this symlink target
  // would conceal the activation sequence reproduced by the review.
  await fs.symlink(dest+'/new/../../outside',path.join(dest,'alias'));
  await expect(copyTrackedSource(source,dest,['new/one','alias/sentinel'])).rejects.toThrow();
  expect(await fs.readFile(path.join(outside,'sentinel'),'utf8')).toBe('retain');expect(await fs.access(path.join(dest,'new')).then(()=>true,()=>false)).toBe(false);
});
it('rejects an existing destination hardlink without writing its outside inode',async()=>{
  const {source,dest}=await fixture();const outside=path.join(root,'outside');await fs.writeFile(outside,'retain');await fs.link(outside,path.join(dest,'file'));await fs.writeFile(path.join(source,'file'),'replacement');
  await expect(copyTrackedSource(source,dest,['file'])).rejects.toThrow();expect(await fs.readFile(outside,'utf8')).toBe('retain');expect(await fs.readFile(path.join(dest,'file'),'utf8')).toBe('retain');
  expect((await fs.stat(outside)).ino).toBe((await fs.stat(path.join(dest,'file'))).ino);
});
