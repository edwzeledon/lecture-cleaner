import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createCommandHost } from '@/lib/processing/command-host';
import { createOperationContext } from '@/lib/processing/operation';
import path from 'node:path';

export function encode(dir: string, name: string, ...args: string[]) {
  const file = path.join(dir, name);
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args, file]);
  return file;
}

export function av(dir: string, name: string, video: number, audio: number, ...options: string[]) {
  return encode(dir, name, '-f', 'lavfi', '-i', `color=c=blue:s=64x64:r=30:d=${video}`,
    '-f', 'lavfi', '-i', `sine=sample_rate=44100:duration=${audio}`, '-c:v', 'libx264',
    '-c:a', 'aac', '-movflags', '+faststart', ...options);
}

export function edgeFormat(dir: string, name: string, seconds: number, info: boolean) {
  return encode(dir, name, '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', String(seconds),
    '-c:a', 'libmp3lame', '-b:a', '48k', '-write_xing', info ? '1' : '0');
}

// Generated Edge-format CBR audio packets occupy exactly 144 bytes / 576 samples.
// Cutting whole packets from the end retains the original Info duration and delay fields.
export function cutPackets(input: string, seconds: number) {
  const file = input.replace('.mp3', `-cut-${seconds}.mp3`);
  fs.copyFileSync(input, file);
  fs.truncateSync(file, fs.statSync(file).size - Math.round(seconds / 0.024) * 144);
  return file;
}

// Drop one interior decoded record while preserving both streams' endpoint clocks.
export function omitInteriorRecord(stream: number) {
  const host = createCommandHost();
  let packets = 0;
  const context = createOperationContext({ emit() {}, commandHost: { ...host, run(command, args, ctx, options) {
    const output = options?.stdout;
    if (command !== 'ffmpeg' || output?.mode !== 'lines') return host.run(command, args, ctx, options);
    return host.run(command, args, ctx, { ...options, stdout: { ...output, onLine(line) {
      if (line.startsWith(stream + ',') && ++packets === 10) return;
      output.onLine(line);
    } } });
  } } });
  return { context, packetCount: () => packets };
}
