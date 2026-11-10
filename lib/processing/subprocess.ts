import { StringDecoder } from 'node:string_decoder';
import { createCommandHost, createLauncherCommandHost } from './command-host';
import { createWebCommandTransport, readWebBridgeDescriptor, WEB_BRIDGE_ENV } from '../local/web-transport';
import type { CommandHost, CommandOptions, CommandResult } from './command-types';
import { OutputLimitError } from './errors';
import type { OperationContext } from './operation';

let defaultHost: CommandHost | undefined;
export function runCommand(command: string, args: readonly string[], ctx: OperationContext, options?: CommandOptions) {
  return (ctx.commandHost ?? (defaultHost ??= process.env[WEB_BRIDGE_ENV] !== undefined
    ? createLauncherCommandHost({transport:createWebCommandTransport(readWebBridgeDescriptor(process.env[WEB_BRIDGE_ENV]!))})
    : createCommandHost())).run(command, args, ctx, options);
}

function limit(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0x7fffffff) throw new RangeError('Invalid output limit.');
  return value;
}

export function createCapture(options: CommandOptions) {
  const lines = options.stdout?.mode === 'lines' ? options.stdout : undefined;
  const max = limit(lines ? lines.maxLineBytes ?? 65536 :
    (options.stdout?.mode === 'complete' ? options.stdout.limitBytes : undefined) ?? 1048576);
  const tail = Buffer.allocUnsafe(limit(options.stderrTailBytes ?? 1048576));
  const chunks: Buffer[] = [];
  const decoder = new StringDecoder('utf8');
  let bytes = 0, tailBytes = 0, tailPos = 0, line = '', failed = false;
  function emitLine() {
    try { lines!.onLine(line.endsWith('\r') ? line.slice(0,-1) : line); }
    catch { throw new Error('Command output handler failed.'); }
    line = ''; bytes = 0;
  }
  return {
    stop() { failed = true; },
    stdout(data: Buffer) {
      if (failed) return;
      if (!lines) {
        bytes += data.length;
        if (bytes > max) throw new OutputLimitError('Command output limit exceeded.');
        chunks.push(data); return;
      }
      let pos = 0;
      while (pos < data.length) {
        const next = data.indexOf(10,pos);
        const end = next < 0 ? data.length : next;
        bytes += end - pos;
        if (bytes > max) throw new OutputLimitError('Command line limit exceeded.');
        line += decoder.write(data.subarray(pos,end));
        if (next < 0) break;
        line += decoder.end(); emitLine();
        pos = next + 1;
      }
    },
    stderr(data: Buffer) {
      tailBytes += data.length;
      if (!tail.length) return;
      if (data.length >= tail.length) {
        data.copy(tail,0,data.length - tail.length); tailPos = 0; return;
      }
      const first = data.copy(tail,tailPos);
      if (first < data.length) data.copy(tail,0,first);
      tailPos = (tailPos + data.length) % tail.length;
    },
    end() {
      if (lines && !failed && bytes) { line += decoder.end(); emitLine(); }
    },
    result(): CommandResult {
      const stderr = tailBytes <= tail.length ? tail.subarray(0,tailBytes) :
        Buffer.concat([tail.subarray(tailPos),tail.subarray(0,tailPos)]);
      return { stdout: lines ? '' : Buffer.concat(chunks).toString(), stderr: stderr.toString(), stderrTruncated: tailBytes > tail.length };
    },
  };
}
