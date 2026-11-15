import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createGuardRegistry } from '../processing/command-host';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../processing/command-types';
import { guardFrame, readControlFrames, type WebBridgeDescriptor } from './web-transport';

export async function createWebGuardBridge(options:{onCleanupUncertain():void;onHandoff?():void}) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'lc-web-'));
  const descriptor:WebBridgeDescriptor={socketPath:path.join(directory,'b.sock'),nonce:randomUUID(),sessionId:randomUUID()};
  const channels=new Set<{registry:ReturnType<typeof createGuardRegistry>;records:Map<string,GuardIdentity>;termDeadline:number}>();
  const sockets=new Set<net.Socket>();
  let termDeadline=Infinity;
  const force=new AbortController();
  const recoveryOptions=(channel:{termDeadline:number})=>({termGraceMs:Math.max(0,Math.ceil(Math.min(termDeadline,channel.termDeadline)-performance.now())),force:force.signal,onCleanupUncertain:unknown});
  let sealed=false,serverClosed!:()=>void,closeStarted=false,uncertain=false;
  const closed=new Promise<void>(resolve=>{serverClosed=resolve;});
  function unknown(){if(!uncertain){uncertain=true;options.onCleanupUncertain();}}
  const server=net.createServer(socket=>{
    if(sealed||sockets.size>=64){socket.destroy();return;}
    sockets.add(socket);
    let authenticated=false;
    const channel={registry:createGuardRegistry(),records:new Map<string,GuardIdentity>(),termDeadline:Infinity};
    const timeout=setTimeout(()=>socket.destroy(),30000);
    socket.on('error',()=>socket.destroy());socket.once('end',()=>socket.destroy());
    socket.once('close',()=>{
      clearTimeout(timeout);sockets.delete(socket);
      if(authenticated){
        if(channel.registry.size)try{options.onHandoff?.();}catch{/* diagnostic callbacks cannot stop recovery */}
        // An unexpected owner loss begins its own grace. A sealed bridge keeps
        // the first stop's absolute deadline even across subsequent disconnect.
        channel.termDeadline=Math.min(channel.termDeadline,performance.now()+5000);
        void channel.registry.recoverAll(recoveryOptions(channel)).then(()=>channels.delete(channel)).catch(unknown);
      }
    });
    readControlFrames(socket,raw=>{
      const msg=raw as {protocol?:number;type?:string;nonce?:unknown;sessionId?:unknown};
      if(!authenticated){
        if(sealed||msg?.protocol!==1||msg.type!=='web-auth'||msg.sessionId!==descriptor.sessionId||typeof msg.nonce!=='string'||
          Buffer.byteLength(msg.nonce)!==Buffer.byteLength(descriptor.nonce)||!timingSafeEqual(Buffer.from(msg.nonce),Buffer.from(descriptor.nonce)))throw new Error();
        authenticated=true;clearTimeout(timeout);channels.add(channel);
        socket.write(JSON.stringify({protocol:1,type:'web-authenticated'})+'\n');return;
      }
      const frame=guardFrame(raw);
      if(!frame||sealed)throw new Error();
      const guardId=frame.guardId as string;
      if(frame.type==='guard-register'){
        const identity=frame.identity as GuardIdentity;
        channel.registry.register(identity);channel.records.set(guardId,{...identity});
        socket.write(JSON.stringify({protocol:1,type:'guard-registered',guardId})+'\n');
      }else{
        const identity=channel.records.get(guardId);
        if(identity&&channel.registry.cleaned(identity,frame.evidence as WorkloadCleanupEvidence))channel.records.delete(guardId);
      }
    });
  });
  server.on('error',()=>{if(closeStarted)serverClosed();else unknown();});
  try{
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(descriptor.socketPath,resolve);});
    await fs.chmod(descriptor.socketPath,0o600);
  }catch(error){server.close();for(const socket of sockets)socket.destroy();await fs.rm(directory,{recursive:true,force:true});throw error;}
  function seal(deadline=performance.now()+5000){
    termDeadline=Math.min(termDeadline,deadline);
    if(sealed)return;sealed=true;closeStarted=true;
    server.close(()=>serverClosed());for(const socket of sockets)socket.destroy();
  }
  return {
    descriptor,
    get size(){let count=0;for(const channel of channels)count+=channel.registry.size;return count;},
    seal,
    async recover(immediate=false){
      if(immediate)force.abort();
      termDeadline=Math.min(termDeadline,performance.now()+5000);
      await Promise.all(Array.from(channels,channel=>channel.registry.recoverAll(recoveryOptions(channel))));
    },
    async close(){seal();await closed;await fs.rm(directory,{recursive:true,force:true});},
  };
}
