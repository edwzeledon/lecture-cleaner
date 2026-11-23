import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { MIMEType } from 'node:util';
import Database from 'better-sqlite3';

/** Capture the first unexpected strict response BEFORE parsing/assertion/teardown. */
export async function readStrictJobResponse(options:{response:Response;url:string;requestId:string;root:string;evidence:string;dbPath:string}):Promise<unknown>{
  const {response,url,requestId,root,evidence,dbPath}=options;
  const bytes=Buffer.from(await response.arrayBuffer()),contentType=response.headers.get('content-type');
  let jsonType=false;
  try{jsonType=new MIMEType(contentType??'').essence==='application/json';}catch{/* Invalid MIME is captured and rejected after the original JSON parse. */}
  if(response.status!==200||!jsonType){
    try{
      const folder=path.join(evidence,'first-unexpected-response');
      let first=false;
      try{await fs.mkdir(folder,{mode:0o700});first=true;}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
      if(first){
        const errors:Array<{file:string;error:string}>=[];
        const copy=async(file:string)=>{try{const target=path.join(folder,file);await fs.mkdir(path.dirname(target),{recursive:true});await fs.copyFile(path.join(root,file),target);}catch(error){errors.push({file,error:String(error)});}};
        await fs.writeFile(path.join(folder,'response.body'),bytes,{mode:0o600});
        for(const file of ['app/api/jobs/[id]/route.ts','scripts/local.ts','next.config.ts','http-observation/events.jsonl','.next/dev/server/app-paths-manifest.json','.next/dev/routes-manifest.json','.next/dev/server/app-path-routes-manifest.json'])await copy(file);
        try{await fs.copyFile(path.join(evidence,'ownership.jsonl'),path.join(folder,'ownership.jsonl'));}catch(error){errors.push({file:'ownership.jsonl',error:String(error)});}
        let events:Array<{requestId?:string;event?:string}>=[];
        try{events=(await fs.readFile(path.join(folder,'http-observation/events.jsonl'),'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(row=>row.requestId===requestId);}catch{/* explicitly unavailable below */}
        try{const database=new Database(dbPath,{readonly:true});try{await database.backup(path.join(folder,'sqlite.db'));}finally{database.close();}}catch(error){errors.push({file:'sqlite.db',error:String(error)});}
        await fs.writeFile(path.join(folder,'response.json'),JSON.stringify({requestId,url,method:'GET',status:response.status,contentType,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),headers:Object.fromEntries(response.headers),correlation:events.some(e=>e.event==='http-entry')&&events.some(e=>e.event==='http-finish')?'bound':'unavailable',events,errors},null,2),{mode:0o600});
      }
    }catch(error){await fs.appendFile(path.join(evidence,'response-capture-error.log'),String(error)+'\n',{mode:0o600}).catch(()=>{});}
  }
  // Preserve JSON's original parse failure; diagnostic capture never substitutes
  // another response or retries a request.
  const body=JSON.parse(new TextDecoder().decode(bytes));
  assert.equal(response.status,200,'Existing-job GET status');
  assert.ok(jsonType,'Existing-job GET media type');
  return body;
}
