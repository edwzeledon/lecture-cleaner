/* eslint-disable @typescript-eslint/no-require-imports -- Isolated Node hook control. */
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'),Module=require('node:module');
const [hook,boundary,mode]=process.argv.slice(2),root=fs.mkdtempSync(path.join(os.tmpdir(),'lc-observer-unit-'));
fs.mkdirSync(path.join(root,'scripts'));fs.copyFileSync(path.join(path.dirname(hook),'../../scripts/inspect-process-group.py'),path.join(root,'scripts/inspect-process-group.py'));
process.chdir(root);
const mkdir=fs.mkdirSync,append=fs.appendFileSync;
let failures=0;
fs.mkdirSync=function(...args){if(boundary==='setup'&&String(args[0]).endsWith('http-observation')){failures++;throw Error('private diagnostic sink failed');}return mkdir.apply(this,args);};
fs.appendFileSync=function(file,data,...args){if(JSON.parse(String(data)).event===boundary){failures++;throw Error('private diagnostic sink failed');}return append.call(this,file,data,...args);};
async function main(){
  require(hook);
  const reason=Error('original handler exception'),req={url:'/api/jobs/existing',method:'GET',headers:{'x-lc-test-observation':'control'},socket:{localPort:3000}};
  const res=new EventEmitter();res.statusCode=207;res.getHeader=()=> 'text/plain';
  const server=new (require('node:http').Server)();let calls=0;
  server.on('request',function(a,b){assert.equal(this,server);assert.equal(a,req);assert.equal(b,res);calls++;if(mode==='throw')throw reason;});
  if(mode==='throw')assert.throws(()=>server.emit('request',req,res),error=>error===reason);
  else assert.equal(server.emit('request',req,res),true);
  assert.equal(calls,1);res.emit('finish');assert.equal(server.emit('unused'),false);
  const resolverModule=new Module(path.join(root,'next/dist/server/lib/router-utils/resolve-routes.js'));
  resolverModule.paths=module.paths;
  resolverModule._compile("function getResolveRoutes(checker){checker.factoryReceiver=this;return async function(input,extra){input.called++;input.receiver=this;input.extra=extra;if(input.error)throw input.error;return input.result;};}module.exports={getResolveRoutes};",resolverModule.id);
  const checker={appFiles:new Set(['api/jobs/[id]']),dynamicRoutes:[]},factory={},receiver={},result={finished:true,statusCode:207};
  const run=resolverModule.exports.getResolveRoutes.call(factory,checker),input={req,result,called:0,...(mode==='throw'?{error:reason}:{})},extra={argument:2};
  if(mode==='throw')await assert.rejects(run.call(receiver,input,extra),error=>error===reason);
  else assert.equal(await run.call(receiver,input,extra),result);
  assert.equal(checker.factoryReceiver,factory);assert.equal(input.receiver,receiver);assert.equal(input.extra,extra);assert.equal(input.called,1);
  const matcherModule=new Module(path.join(root,'next/dist/server/next-server.js'));matcherModule.paths=module.paths;
  matcherModule._compile("module.exports=async function(req,pathname,options){const match = await this.matchers.match(pathname, options);return match;}",matcherModule.id);
  const match={definition:{page:'/api/jobs/[id]'}},matcher={appPathRoutes:{},matchers:{async match(){if(mode==='throw')throw reason;return match;}}};
  if(mode==='throw')await assert.rejects(matcherModule.exports.call(matcher,req,'/api/jobs/existing',{}),error=>error===reason);
  else assert.equal(await matcherModule.exports.call(matcher,req,'/api/jobs/existing',{}),match);
  if(mode==='return'||!['resolve-result','server-match'].includes(boundary))assert.ok(failures>0,'fault boundary was reached');
  console.log(JSON.stringify({boundary,mode,failures,handlerCalls:calls,originalResultAndException:true,receiversAndArguments:true}));
  fs.mkdirSync=mkdir;fs.appendFileSync=append;fs.rmSync(root,{recursive:true,force:true});
}
main().catch(error=>{console.error('Observer failed control root retained '+root);console.error(error);process.exitCode=1;});
