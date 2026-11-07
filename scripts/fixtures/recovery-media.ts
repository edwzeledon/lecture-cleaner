import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface FrozenFile { name: string; bytes: number; sha256: string }
export interface Fixture { name: string; seconds: number; clips: FrozenFile[]; final: FrozenFile; chapters: FrozenFile }

export async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function freeze(dir: string, name: string): Promise<FrozenFile> {
  const file = path.join(dir, name);
  return { name, bytes: (await fs.stat(file)).size, sha256: await digest(file) };
}

// Use an empty output directory. Keep every media argument relative to it so the
// generation record can be replayed without a particular user's filesystem.
export async function generate(dir: string) {
  await fs.mkdir(dir, { recursive: true });
  if ((await fs.readdir(dir)).length) throw Error('Fixture output must be empty.');
  const commands: string[][] = [];
  const fixtures: Fixture[] = [];
  function ffmpeg(args: string[]) {
    const argv = ['-nostdin', '-v', 'error', '-y', ...args];
    commands.push(argv);
    execFileSync('ffmpeg', argv, { cwd: dir });
  }
  for (const [name, count, perClip] of [['short', 3, 10], ['lecture', 30, 30]] as const) {
    const clips: FrozenFile[] = [];
    for (let i = 0; i < count; i++) {
      const clip = `${name}-${i}.mp4`;
      ffmpeg(['-f', 'lavfi', '-i', `color=c=0x${(0x365268 + i * 1811).toString(16)}:s=1280x720:r=30:d=${perClip}`,
        '-f', 'lavfi', '-i', `sine=frequency=${320 + i * 7}:sample_rate=44100:duration=${perClip}`,
        '-vf', `drawbox=x=80:y=160:w=${240 + i * 20}:h=140:color=white:t=fill`, '-pix_fmt', 'yuv420p',
        '-c:v', 'libx264', '-preset', 'fast', '-tune', 'stillimage', '-threads:v', '4',
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2', clip]);
      clips.push(await freeze(dir, clip));
    }
    const list = name + '-list.txt', chapters = name + '-chapters.txt', final = name + '-final.mp4';
    await fs.writeFile(path.join(dir, list), clips.map(c => `file '${c.name}'`).join('\n') + '\n');
    await fs.writeFile(path.join(dir, chapters), ';FFMETADATA1\n' + clips.map((_, i) =>
      `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${i * perClip * 1000}\nEND=${(i + 1) * perClip * 1000}\ntitle=Scene ${i + 1}\n`).join(''));
    ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', name + '-joined.mp4']);
    ffmpeg(['-i', name + '-joined.mp4', '-i', chapters, '-map_metadata', '1', '-codec', 'copy', final]);
    fixtures.push({ name, seconds: count * perClip, clips, final: await freeze(dir, final), chapters: await freeze(dir, chapters) });
  }
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    node: process.version, ffmpeg: execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split('\n')[0],
    fixtures, commands,
  }, null, 2) + '\n');
}

if (process.argv[1]?.endsWith('/recovery-media.ts')) {
  if (!process.argv[2]) throw Error('Supply a new or empty fixture directory.');
  generate(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });
}
