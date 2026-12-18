import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { digest, type Fixture } from './fixtures/recovery-media';

function command(name: string, args: string[], cwd?: string) {
  return execFileSync(name, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 20 }).trim();
}

async function sample(root: string, dir: string, fixture: Fixture) {
  // Absolute imports and the child's cwd/tsconfig select the target checkout.
  const { validateVideo } = await import(path.join(root, 'lib/processing/media-validate.ts'));
  const { concatScenes, addChapters } = await import(path.join(root, 'lib/render/video.ts'));
  const { hashFile } = await import(path.join(root, 'lib/processing/artifact-store.ts'));
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'synthetic-finalize-'));
  const stages: Record<string, number> = {};
  async function timed<T>(name: string, fn: () => Promise<T>) {
    const start = performance.now();
    const result = await fn();
    stages[name] = performance.now() - start;
    return result;
  }
  try {
    await timed('validationMs', () => validateVideo(path.join(dir, fixture.final.name), fixture.seconds));
    const start = performance.now();
    const joined = path.join(work, 'joined.mp4'), final = path.join(work, 'final.mp4');
    await timed('concatMs', () => concatScenes(fixture.clips.map(c => path.join(dir, c.name)), joined, work));
    await timed('chaptersMs', () => addChapters(joined, path.join(dir, fixture.chapters.name), final));
    await timed('finalValidationMs', () => validateVideo(final, fixture.seconds));
    const sha256 = await timed('hashMs', () => hashFile(final));
    if (sha256 !== fixture.final.sha256) throw Error('Final bytes do not match frozen reference.');
    stages.finalizationMs = performance.now() - start;
    return { stages, sha256, finalBytes: (await fs.stat(final)).size, reusedClips: fixture.clips.length,
      scratchMediaBytes: (await fs.stat(joined)).size + (await fs.stat(final)).size };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function main() {
  if (process.argv[2] === '--sample') {
    const [, , , dir, name] = process.argv;
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    const fixture = manifest.fixtures.find((x: Fixture) => x.name === name);
    console.log(JSON.stringify(await sample(process.cwd(), dir, fixture)));
    return;
  }
  const { values } = parseArgs({ options: { baseline: { type: 'string' }, candidate: { type: 'string' },
    fixtures: { type: 'string' }, out: { type: 'string' }, pairs: { type: 'string', default: '3' } } });
  const pairs = Number(values.pairs);
  if (!values.baseline || !values.candidate || !values.fixtures || !values.out || !Number.isSafeInteger(pairs) || pairs < 3) {
    throw Error('Supply --baseline --candidate --fixtures --out and at least 3 pairs.');
  }
  const roots = { baseline: path.resolve(values.baseline), candidate: path.resolve(values.candidate) };
  const git = (root: string, ...args: string[]) => command('git', args, root);
  if (git(roots.baseline, 'rev-parse', 'HEAD') !== '3902a0d22ccf49765bd3a70c06c1ebe727500a8c' ||
      git(roots.baseline, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD' || git(roots.baseline, 'status', '--porcelain')) {
    throw Error('Baseline must be a clean detached checkout of 3902a0d.');
  }
  const dir = path.resolve(values.fixtures), out = path.resolve(values.out);
  await fs.mkdir(out, { recursive: true });
  const raw = path.join(out, 'samples.jsonl');
  await fs.writeFile(raw, '', { flag: 'wx' });
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  const fixtures = manifest.fixtures as Fixture[];
  for (const f of fixtures) for (const file of [...f.clips, f.final, f.chapters]) {
    if (await digest(path.join(dir, file.name)) !== file.sha256) throw Error('Frozen input checksum mismatch.');
  }
  await fs.copyFile(path.join(dir, 'manifest.json'), path.join(out, 'fixtures.json'));
  const metadata = { node: process.version, ffmpeg: command('ffmpeg', ['-version']).split('\n')[0],
    ffprobe: command('ffprobe', ['-version']).split('\n')[0], python: command(process.env.PYTHON || 'python3', ['--version']),
    platform: [os.platform(), os.release(), os.arch()], cpu: os.cpus()[0]?.model, logicalCPUs: os.cpus().length,
    power: os.platform() === 'darwin' ? command('pmset', ['-g', 'batt']).split('\n')[0] : 'unrecorded',
    cache: 'Checksums warm input pages; OS cache retained across sequential runs; fresh process and scratch outputs per sample.',
    startedAt: new Date().toISOString(), baseline: git(roots.baseline, 'rev-parse', 'HEAD'), candidate: git(roots.candidate, 'rev-parse', 'HEAD'),
    candidateValidatorSha256: await digest(path.join(roots.candidate, 'lib/processing/media-validate.ts')),
    candidateEditReaderSha256: await digest(path.join(roots.candidate, 'lib/processing/media-edits.ts')),
    candidatePolicySha256: await digest(path.join(roots.candidate, 'lib/processing/media-completeness.ts')), pairs };
  await fs.writeFile(path.join(out, 'environment.json'), JSON.stringify(metadata, null, 2) + '\n');
  const summary = [];
  for (const f of fixtures) {
    const samples: {role: string; stages: Record<string, number>}[] = [];
    // Standalone validator/fixed remux gate, separate from the processRun matrix.
    for (const role of ['baseline', 'candidate'] as const) {
      const observation = command(process.execPath, ['--import', 'tsx', path.resolve(process.argv[1]), '--sample', dir, f.name], roots[role]);
      await fs.appendFile(path.join(out, 'warmups.jsonl'), JSON.stringify({ fixture: f.name, role,
        observation: JSON.parse(observation.split('\n').at(-1)!) }) + '\n');
    }
    for (let pair = 0; pair < pairs; pair++) {
      const roles = pair % 2 ? ['candidate', 'baseline'] as const : ['baseline', 'candidate'] as const;
      for (const role of roles) {
        const cwd = roots[role], record = { fixture: f.name, pair: pair + 1, role, at: new Date().toISOString() };
        try {
          const result = command(process.execPath, ['--import', 'tsx', path.resolve(process.argv[1]), '--sample', dir, f.name], cwd);
          const observation = JSON.parse(result.split('\n').at(-1)!);
          await fs.appendFile(raw, JSON.stringify({ ...record, outcome: 'success', benchmark: 'standalone-validator-fixed-remux-microbenchmark', ...observation }) + '\n');
          samples.push({ role, stages: observation.stages });
        } catch {
          await fs.appendFile(raw, JSON.stringify({ ...record, outcome: 'failed' }) + '\n');
          throw Error('Benchmark sample failed; no valid gate comparison.');
        }
      }
    }
    for (const metric of Object.keys(samples[0].stages)) {
      const med = (role: string) => median(samples.filter(s => s.role === role).map(s => s.stages[metric]));
      const baselineMs = med('baseline'), candidateMs = med('candidate');
      const deltaMs = candidateMs - baselineMs, thresholdMs = Math.max(1000, baselineMs * 0.1);
      summary.push({ fixture: f.name, metric, baselineMs, candidateMs, deltaMs, thresholdMs, investigate: deltaMs > thresholdMs });
    }
  }
  await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
