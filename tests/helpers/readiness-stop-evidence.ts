import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';

/** Private fixture evidence only. Called once, before Redis unpause or teardown. */
export async function captureReadinessStopFailure(options:{root:string;dbPath:string;logs:Uint8Array;messages:unknown[];snapshot:Record<string,unknown>;error:unknown;inspectRedis:()=>unknown}):Promise<string>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'lc-worker-readiness-failure-')),started=performance.now(),deadline=started+2000;
  const errors:Array<{observation:string;error:string}>=[];let redis:unknown;
  await fs.writeFile(path.join(folder,'stdout-stderr.bin'),options.logs,{mode:0o600});
  await fs.writeFile(path.join(folder,'messages.json'),JSON.stringify(options.messages),{mode:0o600});
  try{redis=options.inspectRedis();}catch(error){errors.push({observation:'redis',error:String(error)});}
  try{
    if(performance.now()>=deadline)throw Error('Diagnostic deadline exceeded');
    const db=new Database(options.dbPath,{readonly:true,fileMustExist:true,timeout:100});
    try{
      if(Number(db.pragma('page_count',{simple:true}))*Number(db.pragma('page_size',{simple:true}))>32*1024*1024)throw Error('Diagnostic database exceeds 32 MiB');
      await db.backup(path.join(folder,'sqlite.db'),{progress(){if(performance.now()>=deadline)throw Error('Diagnostic deadline exceeded');return 64;}});
    }finally{db.close();}
  }catch(error){errors.push({observation:'sqlite',error:String(error)});}
  await fs.writeFile(path.join(folder,'failure.json'),JSON.stringify({at:new Date().toISOString(),root:options.root,...options.snapshot,error:String(options.error),stack:options.error instanceof Error?options.error.stack:undefined,redis,errors,captureMs:performance.now()-started},null,2),{mode:0o600});
  return folder;
}
