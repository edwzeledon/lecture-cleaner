import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const confined=(root:string,target:string)=>target.startsWith(root+path.sep);
const excluded=(file:string)=>/^(\.git(?:\/|$)|\.superpowers(?:\/|$)|\.env|data\/|public\/(uploads|outputs)\/|\.test-artifacts\/|node_modules\/|\.venv\/|\.next\/)/.test(file);
/** Validate the complete snapshot before the first destination write. Manifest
 * entries on Linux describe an exported tracked snapshot, never arbitrary paths. */
export async function copyTrackedSource(source:string,destination:string,manifest?:readonly string[]) {
  const src=await fs.realpath(source),dst=await fs.realpath(destination);
  const files=manifest??execFileSync('git',['ls-files','-z','--cached'],{cwd:src}).toString().split('\0').filter(Boolean);
  const entries:Array<{from:string;to:string}>=[];
  for(const file of new Set(files)){
    if(!file||file.includes('\\')||file.includes('\0')||path.posix.isAbsolute(file)||path.posix.normalize(file)!==file||file.split('/').some(part=>part==='.'||part==='..'||!part))throw Error('Invalid tracked snapshot path');
    if(excluded(file))continue;
    const from=path.resolve(src,file),to=path.resolve(dst,file);
    if(!confined(src,from)||!confined(dst,to)||!confined(src,await fs.realpath(from))||!(await fs.lstat(from)).isFile())throw Error('Unconfined tracked snapshot path');
    // lstat sees dangling symlinks even when realpath cannot resolve them.
    let ancestor=path.dirname(to);
    while(ancestor!==dst){
      try{const stat=await fs.lstat(ancestor);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('Unconfined destination ancestor');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      ancestor=path.dirname(ancestor);
    }
    try{await fs.lstat(to);throw Error('Destination entry already exists');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    entries.push({from,to});
  }
  for(const {from,to} of entries){await fs.mkdir(path.dirname(to),{recursive:true});await fs.copyFile(from,to,constants.COPYFILE_EXCL);}
}
