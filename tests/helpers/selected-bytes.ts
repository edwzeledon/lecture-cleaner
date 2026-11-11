import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
export interface SelectedFile {logical_key:string;file_path:string;sha256:string;size:number;}
export async function snapshotSelectedBytes(selected:readonly SelectedFile[]) {
  const bytes:Record<string,{sha256:string;size:number}>={};
  const check=async(file:string,expected:{sha256:string;size:number})=>{
    const content=await fs.readFile(file),sha256=createHash('sha256').update(content).digest('hex');
    if(sha256!==expected.sha256||content.length!==expected.size)throw Error('Selected member bytes changed: '+file);
    bytes[file]={sha256,size:content.length};
  };
  for(const row of selected){
    await check(row.file_path,row);
    if(row.logical_key==='deck_bundle'){
      const manifest=JSON.parse(await fs.readFile(row.file_path,'utf8'));
      for(const member of [manifest.text,...manifest.pages])await check(path.join(path.dirname(row.file_path),member.path),member);
    }
  }
  return bytes;
}
