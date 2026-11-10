// Internal supervisor deliberately uses plain Node syntax: no transpiler runs
// before guard-ready, birth authentication and payload admission.
async function supervise() {
  const { spawn } = await import('node:child_process');
  const path = await import('node:path');
  const role = process.argv[3], guardId = process.argv[4];
  if (!['web','worker'].includes(role) || !guardId || process.env.LECTURE_GUARD_LAUNCH !== guardId) process.exit(1);
  let admitted = false, stopping = false, killAt = Infinity;
  let disarm = () => {};
  let control = (message = {}) => { void message; };
  function cancel(graceMs = 5000) {
    if (!admitted) process.exit(0);
    const until = performance.now() + Math.max(0, Math.min(5000, graceMs));
    if (until < killAt) {
      killAt = until;disarm();
      const timer = setTimeout(() => process.kill(-process.pid,'SIGKILL'),Math.max(0,Math.ceil(until-performance.now())));
      disarm = () => clearTimeout(timer);
    }
    if (!stopping) {stopping = true;process.kill(-process.pid,'SIGTERM');}
  }
  function send(message = {}) {
    if (!process.connected || !process.send) {cancel();return;}
    process.send({protocol:1,guardId,...message},undefined,undefined,error => {if(error)cancel();});
  }
  process.on('disconnect',()=>cancel());
  process.on('SIGINT',()=>cancel());process.on('SIGTERM',()=>cancel());
  process.on('message',raw=>{
    if (!raw || typeof raw !== 'object') return;
    const msg=Object.assign({protocol:0,guardId:'',type:'',birth:'',payload:{}},raw);
    if(msg.protocol!==1||msg.guardId!==guardId)return;
    if(msg.type==='application-stop'){cancel();return;}
    if(msg.type==='worker-control'&&admitted&&role==='worker'){
      const payload=Object.assign({protocol:0,type:'',budgetMs:-1,guardId:''},msg.payload);
      if(payload.protocol!==1)return;
      if(payload.type==='worker-start')control({protocol:1,type:'worker-start'});
      if(payload.type==='worker-stop'&&Number.isSafeInteger(payload.budgetMs)&&payload.budgetMs>=0)control({protocol:1,type:'worker-stop',budgetMs:payload.budgetMs});
      if(payload.type==='guard-registered'&&typeof payload.guardId==='string')control({protocol:1,type:'guard-registered',guardId:payload.guardId});
      return;
    }
    if(msg.type!=='guard-start'||admitted||stopping||!/^\d+(\.\d+\.\d+)?$/.test(msg.birth))return;
    admitted=true;
    const env={...process.env,NODE_OPTIONS:'',LECTURE_GUARD_WITNESS:guardId+'/'+msg.birth};
    const args=role==='web'?[path.resolve('node_modules/next/dist/bin/next'),'dev','--hostname',process.env.HOST||'127.0.0.1','--port',process.env.PORT||'3000']:
      ['--import','tsx',path.resolve('scripts/worker.ts')];
    const child=spawn(process.execPath,args,{cwd:process.cwd(),env,detached:false,
      stdio:role==='worker'?['ignore','inherit','inherit','ipc']:['ignore','inherit','inherit']});
    control=(message={})=>{if(child.connected)child.send(message,()=>{});};
    child.once('error',()=>send({type:'application-exit',code:null,signaled:false,spawnError:true}));
    child.once('exit',(code,signal)=>send({type:'application-exit',code,signaled:signal!==null,spawnError:false}));
    if(role==='worker')child.on('message',raw=>{
      if(!raw||typeof raw!=='object')return;
      const event=Object.assign({protocol:0,type:'',guardId:'',identity:{},evidence:{}},raw);
      if(event.protocol!==1)return;
      if(event.type==='worker-ready'||event.type==='worker-stopped')send({type:'worker-message',payload:{protocol:1,type:event.type}});
      if(event.type==='guard-register'){
        const i=Object.assign({guardId:'',pid:0,pgid:0,processStartToken:''},event.identity);
        if(typeof i.guardId==='string'&&event.guardId===i.guardId&&Number.isSafeInteger(i.pid)&&i.pid>1&&i.pgid===i.pid&&typeof i.processStartToken==='string'){
          send({type:'worker-message',payload:{protocol:1,type:'guard-register',guardId:i.guardId,
            identity:{guardId:i.guardId,pid:i.pid,pgid:i.pgid,processStartToken:i.processStartToken}}});
        }
      }
      if(event.type==='workload-cleaned'){
        const e=Object.assign({guardId:'',guard:'',workload:''},event.evidence);
        if(typeof event.guardId==='string'&&e.guardId===event.guardId&&e.guard==='reaped'&&['terminated','never-started'].includes(e.workload)){
          send({type:'worker-message',payload:{protocol:1,type:'workload-cleaned',guardId:e.guardId,
            evidence:{guardId:e.guardId,guard:e.guard,workload:e.workload}}});
        }
      }
    });
  });
  if(!process.connected)process.exit(0);
  send({type:'guard-ready'});
}
async function launchCLI() {
  const {loadEnvConfig}=await import('@next/env');
  loadEnvConfig(process.cwd(),true);
  const {resolveLocalConfig}=await import('../lib/local/config');
  const {createLocalLauncher}=await import('../lib/local/launcher');
  const {writeLocalFailure}=await import('../lib/local/failures');
  const controller=new AbortController(),launcher=createLocalLauncher();
  let stopping=false;
  const onSignal=()=>{if(stopping)launcher.force();else{stopping=true;controller.abort();}};
  process.on('SIGINT',onSignal);process.on('SIGTERM',onSignal);
  try {await launcher.run(resolveLocalConfig(process.cwd(),process.env),controller.signal);}
  catch(error){writeLocalFailure(error);process.exitCode=1;}
  finally {process.off('SIGINT',onSignal);process.off('SIGTERM',onSignal);}
  // A hard bound can leave an intentionally unresolved verification barrier.
  // Exit nonzero rather than allowing its handles to keep this CLI alive.
  if(process.exitCode)process.exit(1);
}
if(process.argv[2]==='--local-supervisor')void supervise();
else void launchCLI().catch(()=>{console.error('{"service":"local","code":"configuration"}');process.exit(1);});
