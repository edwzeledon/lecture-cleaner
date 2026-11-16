/* eslint-disable @typescript-eslint/no-require-imports -- Plain Node preload must run before Next loads. */
// Private fixture-only observation. Installed Next bytes remain untouched.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');
const root=process.cwd(),base=path.join(root,'http-observation');try{fs.mkdirSync(base,{recursive:true,mode:0o700});}catch{/* Ancillary private observation may be unavailable. */}
let identity={pid:process.pid,ppid:process.ppid,cwd:root};
try{identity={...identity,...JSON.parse(cp.execFileSync(process.env.PYTHON||'python3',['-I','-S','-c',"import runpy,json,os;g=runpy.run_path('scripts/inspect-process-group.py');s=g['info']("+process.pid+");print(json.dumps({'pgid':s[0],'session':s[1],'birth':s[3]}))"],{cwd:root,encoding:'utf8',timeout:2500}))};}catch(error){identity.identityError=error.code||'unavailable';}
function source(){const file=path.join(root,'app/api/jobs/[id]/route.ts');try{const bytes=fs.readFileSync(file),stat=fs.statSync(file);return {exists:true,bytes:bytes.length,mode:stat.mode,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};}catch(error){return {exists:false,error:error.code};}}
function emit(event,extra={}){try{fs.appendFileSync(path.join(base,'events.jsonl'),JSON.stringify({at:Date.now(),event,...identity,...extra})+'\n',{mode:0o600});}catch{/* Never change the dispatch result for a failed diagnostic sink. */}}
function observe(event,req,extra={}){const id=req?.headers?.['x-lc-test-observation'];if(typeof id==='string'&&req.url?.includes('/api/jobs/'))emit(event,{requestId:id,url:req.url,method:req.method,route:source(),...extra});}
const Module=require('node:module'),compile=Module.prototype._compile;
Module.prototype._compile=function(content,filename){
  const normalized=filename.replaceAll('\\','/');let transformed=content;
  if(normalized.endsWith('/next/dist/server/lib/router-utils/resolve-routes.js')){
    if(!content.includes('function getResolveRoutes('))throw Error('Fixture resolver observation unavailable');
    transformed=content.replace('function getResolveRoutes(','function lcOriginalGetResolveRoutes(')+"\nfunction getResolveRoutes(...args){const run=lcOriginalGetResolveRoutes.apply(this,args),checker=args[0],observe=require("+JSON.stringify(__filename)+").observe;return async function(input,...rest){observe('resolve-entry',input.req,{appFiles:[...checker.appFiles],dynamicRoutes:checker.dynamicRoutes.map(x=>x.page)});const result=await run.call(this,input,...rest);observe('resolve-result',input.req,{finished:result.finished,status:result.statusCode,matched:result.matchedOutput&&{type:result.matchedOutput.type,itemPath:result.matchedOutput.itemPath,fsPath:result.matchedOutput.fsPath}});return result;};}\n";
  }else if(normalized.endsWith('/next/dist/server/next-server.js')){
    const target='const match = await this.matchers.match(pathname, options);';
    if(!content.includes(target))throw Error('Fixture matcher observation unavailable');
    transformed=content.replace(target,target+'require('+JSON.stringify(__filename)+").observe('server-match',req,{pathname,match:match&&match.definition,appPathRoutes:this.appPathRoutes});");
  }
  if(transformed!==content)emit('module-observation',{file:filename,originalSha256:crypto.createHash('sha256').update(content).digest('hex'),instrumentedSha256:crypto.createHash('sha256').update(transformed).digest('hex')});
  return compile.call(this,transformed,filename);
};
const http=require('node:http'),original=http.Server.prototype.emit;
http.Server.prototype.emit=function(event,...args){if(event==='request'){const[req,res]=args;observe('http-entry',req,{port:req.socket.localPort});res.once('finish',()=>observe('http-finish',req,{status:res.statusCode,contentType:res.getHeader('content-type')}));}return original.call(this,event,...args);};
module.exports={observe};
