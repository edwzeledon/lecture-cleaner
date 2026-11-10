import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { LauncherCommandTransport } from '../processing/command-host';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../processing/command-types';
import { ConfigurationError, GuardFailureError } from '../processing/errors';

export const WEB_BRIDGE_ENV='LECTURE_LOCAL_WEB_BRIDGE';
export interface WebBridgeDescriptor {socketPath:string;nonce:string;sessionId:string}
export function readWebBridgeDescriptor(raw:string):WebBridgeDescriptor {
  try{
    const value=JSON.parse(raw) as WebBridgeDescriptor;
    if(typeof value.socketPath!=='string'||!path.isAbsolute(value.socketPath)||value.socketPath.length>103||
      !validId(value.nonce)||!validId(value.sessionId))throw new Error();
    return {socketPath:value.socketPath,nonce:value.nonce,sessionId:value.sessionId};
  }catch{throw new ConfigurationError('Invalid local web control descriptor.');}
}
export function validId(value:unknown):value is string{return typeof value==='string'&&/^[a-zA-Z0-9-]{1,100}$/.test(value);}
export function validIdentity(value:unknown):value is GuardIdentity {
  const i=value as GuardIdentity;
  return !!i&&validId(i.guardId)&&Number.isSafeInteger(i.pid)&&i.pid>1&&i.pgid===i.pid&&
    typeof i.processStartToken==='string'&&/^\d+(\.\d+\.\d+)?$/.test(i.processStartToken);
}
export function validEvidence(value:unknown):value is WorkloadCleanupEvidence {
  const e=value as WorkloadCleanupEvidence;
  return !!e&&validId(e.guardId)&&e.guard==='reaped'&&['terminated','never-started'].includes(e.workload);
}
/** Construct the only worker-to-owner control frames permitted on this channel. */
export function guardFrame(raw:unknown):Record<string,unknown>|undefined {
  const msg=raw as {protocol?:number;type?:string;guardId?:unknown;identity?:unknown;evidence?:unknown};
  if(!msg||msg.protocol!==1||!validId(msg.guardId))return;
  if(msg.type==='guard-register'&&validIdentity(msg.identity)&&msg.guardId===msg.identity.guardId){
    const i=msg.identity;
    return {protocol:1,type:'guard-register',guardId:i.guardId,identity:{guardId:i.guardId,pid:i.pid,pgid:i.pgid,processStartToken:i.processStartToken}};
  }
  if(msg.type==='workload-cleaned'&&validEvidence(msg.evidence)&&msg.guardId===msg.evidence.guardId){
    const e=msg.evidence;
    return {protocol:1,type:'workload-cleaned',guardId:e.guardId,evidence:{guardId:e.guardId,guard:e.guard,workload:e.workload}};
  }
}
export function readControlFrames(socket:net.Socket,receive:(message:unknown)=>void):void {
  let pending='';socket.setEncoding('utf8');
  socket.on('data',(chunk:string)=>{
    if(pending.length+chunk.length>16384){socket.destroy();return;}
    pending+=chunk;
    let end:number;
    while((end=pending.indexOf('\n'))>=0){
      const line=pending.slice(0,end);pending=pending.slice(end+1);
      if(Buffer.byteLength(line)>4096){socket.destroy();return;}
      try{receive(JSON.parse(line));}catch{socket.destroy();return;}
    }
  });
}
export function createWebCommandTransport(descriptor:WebBridgeDescriptor):LauncherCommandTransport & {close():Promise<void>} {
  descriptor=readWebBridgeDescriptor(JSON.stringify(descriptor));
  const events=new EventEmitter();
  const socket=net.createConnection(descriptor.socketPath);
  let live=true,authenticated=false,disconnected=false;
  const waiting:Array<{line:string;callback:(error:Error|null)=>void}>=[];
  let closedResolve!:()=>void;
  const closed=new Promise<void>(resolve=>{closedResolve=resolve;});
  function lost(){
    live=false;
    for(const item of waiting.splice(0))item.callback(new GuardFailureError('Web control disconnected.'));
    if(!disconnected){disconnected=true;events.emit('disconnect');}
  }
  socket.on('error',()=>{lost();socket.destroy();});
  socket.once('close',()=>{lost();closedResolve();});
  socket.once('end',()=>socket.destroy());
  socket.once('connect',()=>socket.write(JSON.stringify({protocol:1,type:'web-auth',nonce:descriptor.nonce,sessionId:descriptor.sessionId})+'\n'));
  readControlFrames(socket,raw=>{
    const msg=raw as {protocol?:number;type?:string;guardId?:unknown};
    if(!msg||msg.protocol!==1)throw new Error();
    if(msg.type==='web-authenticated'&&!authenticated){
      authenticated=true;
      for(const item of waiting.splice(0))socket.write(item.line,error=>item.callback(error??null));
    }else if(msg.type==='guard-registered'&&authenticated&&validId(msg.guardId)){
      events.emit('message',{protocol:1,type:'guard-registered',guardId:msg.guardId});
    }else throw new Error();
  });
  return {
    get connected(){return live;},
    send(raw,callback){
      const message=guardFrame(raw);
      if(!live||!message){callback(new GuardFailureError('Web control unavailable.'));return;}
      const line=JSON.stringify(message)+'\n';
      if(authenticated)socket.write(line,error=>callback(error??null));
      else if(waiting.length<256)waiting.push({line,callback});
      else{callback(new GuardFailureError('Web control admission bound exceeded.'));socket.destroy();}
    },
    on:(event,callback)=>{events.on(event,callback);},off:(event,callback)=>{events.off(event,callback);},
    async close(){socket.destroy();await closed;},
  };
}
