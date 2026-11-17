import net from 'node:net';
import assert from 'node:assert/strict';
import { createLectureQueue } from '../../lib/queue/queue';

async function main() {
  // Real TCP connection to a non-answering broker; delay its connect notification
  // by two microtasks to interleave an intentional close with ioredis startup.
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  let closing: Promise<void> | undefined, closed = false, intercepted = 0;
  let connected!: () => void;
  const observed = new Promise<void>(resolve => { connected = resolve; });
  const emit = net.Socket.prototype.emit;
  const queue = createLectureQueue(`redis://127.0.0.1:${port}/3`);
  net.Socket.prototype.emit = function(event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'connect' && this.remotePort === port) {
      intercepted++;
      closing = queue.close().then(() => { closed = true; });
      connected();
      queueMicrotask(() => queueMicrotask(() => { Reflect.apply(emit, this, [event, ...args]); }));
      return true;
    }
    return Reflect.apply(emit, this, [event, ...args]);
  };
  let until: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([observed, new Promise<never>((_, reject) => {
      until = setTimeout(() => reject(Error('Owned socket never connected')), 3000);
    })]);
    await closing;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(intercepted, 1);
    assert.equal(closed, true);
    console.log(JSON.stringify({ intercepted, closeJoined: closed }));
  } finally {
    clearTimeout(until);
    net.Socket.prototype.emit = emit;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
