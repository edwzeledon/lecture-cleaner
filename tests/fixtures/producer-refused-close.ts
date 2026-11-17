import net from 'node:net';
import tls from 'node:tls';
import assert from 'node:assert/strict';
import Redis from 'ioredis';
import { createLectureQueue } from '../../lib/queue/queue';

async function main() {
  const server=net.createServer();
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  const scheme=process.argv[2]??'redis';
  assert.ok(scheme==='redis'||scheme==='rediss');
  const connect=net.createConnection,tlsConnect=tls.connect;
  let netAttempts=0,tlsAttempts=0,timeout:ReturnType<typeof setTimeout>|undefined;
  Reflect.set(net,'createConnection',function(...args:unknown[]){netAttempts++;return Reflect.apply(connect,net,args);});
  Reflect.set(tls,'connect',function(...args:unknown[]){tlsAttempts++;return Reflect.apply(tlsConnect,tls,args);});
  try {
    const queue=createLectureQueue(`${scheme}://127.0.0.1:${port}/3`);
    const connection=queue.opts.connection;
    assert.ok(connection instanceof Redis);
    let originalError:unknown,readinessError:unknown;
    connection.once('error',error=>{originalError=error;});
    const waiting=queue.waitUntilReady().catch(error=>{readinessError=error;});
    await new Promise<void>(resolve=>connection.once('reconnecting',()=>resolve()));
    assert.equal(connection.status,'reconnecting');
    assert.equal((originalError as NodeJS.ErrnoException).code,'ECONNREFUSED');
    await Promise.race([queue.close(),new Promise<never>((_,reject)=>{
      timeout=setTimeout(()=>reject(Error('Producer close did not join the already closed socket')),1000);
    })]);
    await waiting;
    assert.equal(connection.status,'end');
    assert.equal(readinessError,originalError);
    // Outlive the original 1000-ms reconnect delay to detect a surviving retry.
    await new Promise(resolve=>setTimeout(resolve,1100));
    assert.equal(netAttempts,scheme==='redis'?1:0);
    assert.equal(tlsAttempts,scheme==='rediss'?1:0);
    console.log(JSON.stringify({netAttempts,tlsAttempts,closeJoined:true,originalErrorPreserved:true}));
  } finally {
    clearTimeout(timeout);
    Reflect.set(net,'createConnection',connect);
    Reflect.set(tls,'connect',tlsConnect);
  }
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
