/* eslint-disable @typescript-eslint/no-require-imports -- Node preload observes pinned Next before it loads. */
// Test-only bounded scheduling of real metadata I/O; installed SDK bytes stay unchanged.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),Module=require('node:module');
const root=process.cwd(),journal=path.join(root,'metadata-observation.jsonl'),control=path.join(root,'metadata-control.json'),hold=path.join(root,'metadata-hold');
let routes,scanNumber=0,rows=0;
function token(){try{return JSON.parse(fs.readFileSync(control,'utf8')).token;}catch{return undefined;}}
function emit(event,extra={}){const t=token();if(!t||rows++>=200)return;try{fs.appendFileSync(journal,JSON.stringify({at:Date.now(),event,pid:process.pid,token:t,scanNumber,...extra})+'\n',{mode:0o600});}catch{}}
function scan(stage,current){routes=current;if(stage==='clear')scanNumber++;emit('scan-'+stage,{appFiles:[...current]});if(stage==='clear'&&token())try{fs.writeFileSync(path.join(root,'metadata-cleared.json'),JSON.stringify({token:token(),scanNumber,pid:process.pid}),{mode:0o600});}catch{}}
const compile=Module.prototype._compile;
Module.prototype._compile=function(content,filename){let changed=content;
 if(filename.replaceAll('\\','/').endsWith('/next/dist/server/lib/router-utils/setup-dev-bundler.js')){
  if(content.split('appFiles.clear();').length!==2||content.split('appFiles.add(pageName);').length!==2)throw Error('Private metadata scan observation unsupported');
  changed=content.replace('appFiles.clear();','appFiles.clear();require('+JSON.stringify(__filename)+').scan("clear",appFiles);').replace('appFiles.add(pageName);','appFiles.add(pageName);require('+JSON.stringify(__filename)+').scan("add",appFiles);');
  try{fs.writeFileSync(path.join(root,'metadata-observer-source.json'),JSON.stringify({filename,originalSha256:crypto.createHash('sha256').update(content).digest('hex'),instrumentedSha256:crypto.createHash('sha256').update(changed).digest('hex')}));}catch{}
 }
 return compile.call(this,changed,filename);
};
const read=fs.promises.readFile;
fs.promises.readFile=function(...args){const filename=typeof args[0]==='string'?path.resolve(args[0]):'',active=token();
 if(!active||!fs.existsSync(hold)||![path.join(root,'app/favicon.ico'),path.join(root,'app/icon.svg')].includes(filename))return Reflect.apply(read,this,args);
 const stack=new Error().stack||'';
 if(!stack.includes('get-page-static-info')||!stack.includes('setup-dev-bundler'))return Reflect.apply(read,this,args);
 const receiver=this;return (async()=>{
  const detail={file:filename,appFiles:routes?[...routes]:null,stack};emit('metadata-await',detail);try{fs.writeFileSync(path.join(root,'metadata-held.json'),JSON.stringify({token:active,...detail}),{mode:0o600});}catch{}
  const end=performance.now()+8000;while(fs.existsSync(hold)&&performance.now()<end)await new Promise(resolve=>setTimeout(resolve,20));
  emit('metadata-release',{file:filename,cause:fs.existsSync(hold)?'bounded-deadline':'control-release'});return Reflect.apply(read,receiver,args);
 })();
};
module.exports={scan};

require(path.join(root,'tests/fixtures/local-http-observer.cjs'));
