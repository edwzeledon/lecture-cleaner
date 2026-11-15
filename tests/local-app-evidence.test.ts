import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startLocalApp } from './helpers/local-app';
import * as sourceCopy from './helpers/tracked-source';
import { createHash } from 'node:crypto';
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
it('retains the first strict unexpected response, copied source and SQLite before teardown without replacing its assertion',async()=>{
  const app=await startLocalApp({noRedis:true,start:false});
  const db=new Database(app.dbPath);db.exec("CREATE TABLE jobs(id TEXT,status TEXT,queue_generation INTEGER,retry_count INTEGER,run_token TEXT,current_step TEXT);INSERT INTO jobs VALUES('existing','FAILED',1,1,NULL,'failed')");db.close();
  const bytes='<html>first unexpected framework response</html>';
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(bytes,{status:404,headers:{'content-type':'text/html'}})));
  try{
    await expect(app.job('existing')).rejects.toBeInstanceOf(SyntaxError);
    vi.stubGlobal('fetch',vi.fn(async()=>new Response('<html>later</html>',{status:404,headers:{'content-type':'text/html'}})));
    await expect(app.job('existing')).rejects.toBeInstanceOf(SyntaxError);
  }finally{await app.dispose();}
  const folder=path.join(app.evidence,'first-unexpected-response'),observation=JSON.parse(await fs.readFile(path.join(folder,'response.json'),'utf8'));
  expect(await fs.readFile(path.join(folder,'response.body'),'utf8')).toBe(bytes);
  expect(observation).toMatchObject({status:404,contentType:'text/html',url:app.baseUrl+'/api/jobs/existing',method:'GET',sha256:createHash('sha256').update(bytes).digest('hex')});
  expect(observation.requestId).toMatch(/^[a-z0-9-]+$/);expect(observation.correlation).toBe('unavailable');
  expect(await fs.readFile(path.join(folder,'app/api/jobs/[id]/route.ts'),'utf8')).toContain('getJob');
  const saved=new Database(path.join(folder,'sqlite.db'),{readonly:true});try{expect(saved.prepare('SELECT status FROM jobs').get()).toEqual({status:'FAILED'});}finally{saved.close();}
  await expect(fs.access(app.root)).rejects.toThrow();
});
it('rolls back from the first root acquisition if copied source setup fails, preserving original error and diagnostics',async()=>{
  const original=fs.mkdtemp.bind(fs);let root='';vi.spyOn(fs,'mkdtemp').mockImplementation(async prefix=>root=await original(prefix));
  const failure=new Error('injected source-copy failure');vi.spyOn(sourceCopy,'copyTrackedSource').mockRejectedValue(failure);
  await expect(startLocalApp({noRedis:true,start:false})).rejects.toBe(failure);
  await expect(fs.access(root)).rejects.toThrow();
});

it('binds an exact failed request to real serving PID/birth/cwd and retains dispatch observation through helper disposal',async()=>{
  const {spawn}=await import('node:child_process');
  const app=await startLocalApp({noRedis:true,start:false});
  const db=new Database(app.dbPath);db.exec("CREATE TABLE jobs(id TEXT,status TEXT,queue_generation INTEGER,retry_count INTEGER,run_token TEXT,current_step TEXT);INSERT INTO jobs VALUES('existing','FAILED',1,1,NULL,'failed')");db.close();
  const child=spawn(process.execPath,['--require',path.join(app.root,'tests/fixtures/local-http-observer.cjs'),'-e',"require('node:http').createServer((req,res)=>{res.writeHead(404,{'content-type':'text/html'});res.end('<html>controlled response</html>');}).listen(Number(process.env.PORT),process.env.HOST,()=>process.stdout.write('ready'));"],{cwd:app.root,env:app.env,stdio:['ignore','pipe','pipe']});
  const exit=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
  try{
    await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('Control server exited')));});
    await expect(app.job('existing')).rejects.toBeInstanceOf(SyntaxError);
  }finally{child.kill('SIGTERM');await exit;await app.dispose();}
  const response=JSON.parse(await fs.readFile(path.join(app.evidence,'first-unexpected-response/response.json'),'utf8'));
  expect(response.correlation).toBe('bound');
  expect(response.events.filter((event:{event:string})=>event.event==='http-entry')).toHaveLength(1);
  expect(response.events.filter((event:{event:string})=>event.event==='http-finish')).toHaveLength(1);
  for(const event of response.events){expect(event).toMatchObject({pid:child.pid,cwd:app.root,requestId:response.requestId,route:{exists:true}});expect(event.birth).toMatch(/^\d/);}
});

it('preserves the strict JSON assertion when copying a diagnostic journal fails',async()=>{
  const app=await startLocalApp({noRedis:true,start:false});const db=new Database(app.dbPath);
  db.exec("CREATE TABLE jobs(id TEXT,status TEXT,queue_generation INTEGER,retry_count INTEGER,run_token TEXT,current_step TEXT)");db.close();
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('<html>first</html>',{status:404,headers:{'content-type':'text/html'}})));
  const copy=fs.copyFile.bind(fs),journal=path.join(app.evidence,'ownership.jsonl');
  const spy=vi.spyOn(fs,'copyFile').mockImplementation(async(source,destination,mode)=>{if(String(source)===journal)throw Error('injected diagnostic copy error');return copy(source,destination,mode);});
  try{await expect(app.job('existing')).rejects.toBeInstanceOf(SyntaxError);expect(await fs.readFile(path.join(app.evidence,'first-unexpected-response/response.body'),'utf8')).toBe('<html>first</html>');}
  finally{spy.mockRestore();await app.dispose();}
});
