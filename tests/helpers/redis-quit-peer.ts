import net from 'node:net';

// Decode complete request frames without changing the bytes forwarded to Redis.
function request(buffer:Buffer):{args:string[];bytes:number}|undefined {
  const line=buffer.indexOf('\r\n');if(line<0)return;
  if(buffer[0]!==42)throw Error('Expected Redis array request');
  const count=Number(buffer.subarray(1,line).toString());let pos=line+2;const args:string[]=[];
  for(let i=0;i<count;i++){
    const end=buffer.indexOf('\r\n',pos);if(end<0)return;
    if(buffer[pos]!==36)throw Error('Expected Redis bulk argument');
    const size=Number(buffer.subarray(pos+1,end).toString()),start=end+2;
    if(buffer.length<start+size+2)return;
    args.push(buffer.subarray(start,start+size).toString());pos=start+size+2;
  }
  return {args,bytes:pos};
}

/** Actual pinned clients over TCP; an optional upstream supplies real Redis. */
export async function redisQuitPeer(mode:'ok'|'peer-close'|'error',upstream?:{port:number;host:string}) {
  const sockets=new Set<net.Socket>(),commands:string[][]=[];
  const server=net.createServer(client=>{
    sockets.add(client);client.once('close',()=>sockets.delete(client));client.on('error',()=>{});
    const backend=upstream?net.connect(upstream):undefined;
    if(backend){sockets.add(backend);backend.once('close',()=>sockets.delete(backend));backend.on('data',chunk=>client.write(chunk));backend.on('error',()=>client.destroy());client.once('close',()=>backend.destroy());}
    let pending=Buffer.alloc(0);
    client.on('data',chunk=>{
      pending=Buffer.concat([pending,chunk]);
      while(pending.length){
        const frame=request(pending);if(!frame)return;
        const raw=pending.subarray(0,frame.bytes);pending=pending.subarray(frame.bytes);commands.push(frame.args);
        if(frame.args[0].toLowerCase()==='quit'){
          if(mode==='error')client.write('-ERR controlled nonconnection quit failure\r\n');
          else if(mode==='ok')client.end('+OK\r\n');
          else client.end();
        }else if(backend)backend.write(raw);
        else if(frame.args[0].toLowerCase()==='info'){
          const info='redis_version:7.4.8\r\nmaxmemory_policy:noeviction\r\n';client.write('$'+Buffer.byteLength(info)+'\r\n'+info+'\r\n');
        }else client.write('+OK\r\n');
      }
    });
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {port:(server.address() as net.AddressInfo).port,commands,async close(){for(const socket of sockets)socket.destroy();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}};
}
