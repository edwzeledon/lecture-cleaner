import { expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import { withFailureSnapshot } from './helpers/failure-snapshot';
import { captureReadinessStopFailure } from './helpers/readiness-stop-evidence';

it('retains exact first-failure logs, IPC and consistent WAL SQLite before teardown even if Redis inspection fails',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lc-readiness-capture-unit-')),dbPath=path.join(root,'db.sqlite');
  const db=new Database(dbPath);db.pragma('journal_mode=WAL');db.exec('CREATE TABLE observation(value TEXT); INSERT INTO observation VALUES (\'before teardown\')');
  const original=new Error('exit assertion'),logs=Buffer.from([0,255,10,123,125]),messages=[{protocol:1,type:'guard-register',identity:{guardId:'fixture'}}];let evidence='';
  try{
    await expect(withFailureSnapshot(async()=>{throw original;},async()=>{evidence=await captureReadinessStopFailure({root,dbPath,logs,messages,snapshot:{child:{exitCode:1,signalCode:null},guards:[]},error:original,inspectRedis(){throw new Error('inspection unavailable');}});},async()=>{throw Error('capture must succeed');})).rejects.toBe(original);
  }finally{db.close();await fs.rm(root,{recursive:true,force:true});}
  expect(await fs.readFile(path.join(evidence,'stdout-stderr.bin'))).toEqual(logs);
  expect(JSON.parse(await fs.readFile(path.join(evidence,'messages.json'),'utf8'))).toEqual(messages);
  const snapshot=JSON.parse(await fs.readFile(path.join(evidence,'failure.json'),'utf8'));expect(snapshot.child.exitCode).toBe(1);expect(snapshot.errors).toEqual([{observation:'redis',error:'Error: inspection unavailable'}]);
  const copy=new Database(path.join(evidence,'sqlite.db'),{readonly:true});try{expect(copy.prepare('SELECT value FROM observation').get()).toEqual({value:'before teardown'});}finally{copy.close();}
  expect((await fs.stat(evidence)).mode&0o777).toBe(0o700);
});
