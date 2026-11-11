import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { digest, type FrozenFile, type PipelineFixture } from './fixtures/recovery-media';

export type Mode = 'fresh' | 'resumed' | 'fixed-clips';
export type Revision = 'baseline' | 'candidate';
interface MatrixFixture { name: string; identity: string }
export interface Request<F extends MatrixFixture = MatrixFixture> {
  fixture: F; mode: Mode; revision: Revision; pair: number; warmup: boolean;
}
export interface Observation {
  outcome: string; inputIdentity: string; totalMs?: number; reusedCount?: number;
  regeneratedCount?: number; error?: string; [key: string]: unknown;
}
export type MatrixSample = Observation & { fixture: string; mode: Mode; revision: Revision; pair: number };

export function isRegression(baselineMedianMs: number, candidateMedianMs: number): boolean {
  return candidateMedianMs - baselineMedianMs > Math.max(baselineMedianMs * 0.10, 1000);
}

export async function verifyFrozenInputs(dir: string, files: FrozenFile[]): Promise<void> {
  for (const file of files) {
    const absolute = path.resolve(dir, file.name);
    if (!absolute.startsWith(path.resolve(dir) + path.sep) || (await fs.stat(absolute)).size !== file.bytes ||
      await digest(absolute) !== file.sha256) throw Error('Frozen input checksum mismatch: ' + file.name);
  }
}

export async function executeMatrix<F extends MatrixFixture>(options: {
  fixtures: F[]; modes: Mode[]; pairs: number;
  prepare(request: Request<F>): Promise<void>;
  run(request: Request<F>): Promise<Observation>;
  record?(sample: MatrixSample, warmup: boolean): Promise<void>;
}): Promise<MatrixSample[]> {
  if (!Number.isInteger(options.pairs) || options.pairs < 3) throw Error('At least three pairs are required.');
  const samples: MatrixSample[] = [];
  for (const fixture of options.fixtures) for (const mode of options.modes) {
    for (let pair = 0; pair <= options.pairs; pair++) {
      const order: Revision[] = pair === 0 || pair % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
      for (const revision of order) {
        const request = { fixture, mode, revision, pair, warmup: pair === 0 };
        await options.prepare(request);
        let result: Observation;
        try { result = await options.run(request); }
        catch (error) { result = { outcome: 'correctness-failure', inputIdentity: fixture.identity, error: String(error) }; }
        if (result.outcome === 'success' && (result.inputIdentity !== fixture.identity ||
          !Number.isFinite(result.totalMs) || result.totalMs! <= 0 || (mode !== 'fresh' && !(result.reusedCount! > 0)))) {
          result = { ...result, outcome: 'correctness-failure', error: 'Input identity, timing or selected reuse invariant failed.' };
        }
        if (result.outcome !== 'success') {
          const { totalMs: _total, renderMs: _render, finalizationMs: _final, ...failure } = result;
          void _total; void _render; void _final;
          result = failure;
        }
        const sample = { ...result, fixture: fixture.name, mode, revision, pair };
        await options.record?.(sample, request.warmup);
        if (!request.warmup) samples.push(sample);
      }
    }
  }
  return samples;
}

export interface Span { id: string; parent?: string; name: string; start: number; end: number }
export function summarizeSpans(spans: Span[]) {
  const result: Record<string, { count: number; inclusiveMs: number; exclusiveMs: number }> = {};
  for (const span of spans) {
    const children = spans.filter(s => s.parent === span.id).map(s => [Math.max(span.start, s.start), Math.min(span.end, s.end)])
      .filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
    let occupied = 0, until = span.start;
    for (const [start, end] of children) { occupied += Math.max(0, end - Math.max(until, start)); until = Math.max(until, end); }
    const aggregate = result[span.name] ??= { count: 0, inclusiveMs: 0, exclusiveMs: 0 };
    aggregate.count++; aggregate.inclusiveMs += span.end - span.start;
    aggregate.exclusiveMs += span.end - span.start - occupied;
  }
  return result;
}

export function median(values: number[]) {
  if (!values.length) throw Error('No successful samples.');
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function command(name: string, args: string[], cwd?: string) {
  return execFileSync(name, args, { cwd, encoding: 'utf8', maxBuffer: 32 << 20 }).trim();
}

async function main() {
  if (process.argv[2] === '--sample') {
    const { runSample } = await import('./benchmark-recovery-adapter');
    console.log(JSON.stringify(await runSample(process.argv[3], process.argv[4], process.argv[5], process.argv[6] as Mode)));
    return;
  }
  const { values } = parseArgs({ options: { baseline: { type: 'string' }, candidate: { type: 'string' },
    fixtures: { type: 'string' }, out: { type: 'string' }, pairs: { type: 'string', default: '3' },
    mode: { type: 'string', default: 'all' }, legacy: { type: 'string' } } });
  if (!values.baseline || !values.candidate || !values.fixtures || !values.out ||
    !['fresh', 'resumed', 'all'].includes(values.mode!)) throw Error('Supply --baseline --candidate --fixtures --out --pairs 3 --mode fresh|resumed|all.');
  if (process.env.OFFLINE !== '1') throw Error('OFFLINE=1 is required.');
  const roots = { baseline: path.resolve(values.baseline), candidate: path.resolve(values.candidate) };
  const git = (root: string, ...args: string[]) => command('git', args, root);
  if (git(roots.baseline, 'rev-parse', 'HEAD') !== '3902a0d22ccf49765bd3a70c06c1ebe727500a8c' ||
    git(roots.baseline, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD' || git(roots.baseline, 'status', '--porcelain')) {
    throw Error('Baseline must be a clean detached checkout of 3902a0d.');
  }
  const lock = await digest(path.join(roots.baseline, 'package-lock.json'));
  if (lock !== await digest(path.join(roots.candidate, 'package-lock.json')) ||
    await fs.realpath(path.join(roots.baseline, 'node_modules')) !== await fs.realpath(path.join(roots.candidate, 'node_modules'))) {
    throw Error('Lock or installed dependencies differ; resolve before attributing recovery costs.');
  }
  const dir = path.resolve(values.fixtures), out = path.resolve(values.out);
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, 'samples.jsonl'), '', { flag: 'wx' });
  const descriptor = await fs.readFile(path.join(dir, 'pipeline-manifest.json'), 'utf8');
  const fixtures = JSON.parse(descriptor).fixtures as PipelineFixture[];
  for (const fixture of fixtures) await verifyFrozenInputs(dir, fixture.files);
  await fs.writeFile(path.join(out, 'pipeline-fixtures.json'), descriptor);
  const binaries = ['node', 'ffmpeg', 'ffprobe', 'pdfinfo', 'pdftoppm', 'pdftotext', process.env.PYTHON || 'python3'];
  const tools = [];
  for (const binary of binaries) {
    const resolved = binary.includes('/') ? binary : command('which', [binary]);
    const flag = /pdf(info|toppm|totext)$/.test(binary) ? '-v' : binary.includes('ff') ? '-version' : '--version';
    const version = command('sh', ['-c', '"$1" "$2" 2>&1', 'version', resolved, flag]).split('\n')[0];
    tools.push({ binary, resolved: await fs.realpath(resolved), sha256: await digest(resolved), version });
  }
  const metadata = { tools, lockSha256: lock, installedDependencies: await fs.realpath(path.join(roots.candidate, 'node_modules')),
    node: process.version, platform: [os.platform(), os.release(), os.arch()], cpu: os.cpus()[0]?.model, logicalCPUs: os.cpus().length,
    power: os.platform() === 'darwin' ? command('pmset', ['-g', 'custom']) + '\n' + command('pmset', ['-g', 'batt']) : 'unrecorded',
    cache: 'Warm cache; input checksums warm pages; one unmeasured run per revision/fixture/mode; no host cache flush.',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(OFFLINE|PYTHON|LECTURE_TIMEOUT_|OMP_|OPENBLAS_|VECLIB_|FFMPEG_)/.test(key))),
    startedAt: new Date().toISOString(), baseline: git(roots.baseline, 'rev-parse', 'HEAD'), candidate: git(roots.candidate, 'rev-parse', 'HEAD'),
    candidateDiff: git(roots.candidate, 'diff', '--stat'), fixtureManifestSha256: await digest(path.join(dir, 'pipeline-manifest.json')),
    measuredSourceSha256: Object.fromEntries(await Promise.all(['lib/processing/orchestrator.ts', 'lib/processing/media-validate.ts', 'lib/processing/artifact-store.ts',
      'lib/processing/command-host.ts', 'lib/processing/process-group.ts', 'lib/render/video.ts', 'scripts/benchmark-recovery.ts', 'scripts/benchmark-recovery-adapter.ts', 'scripts/benchmark-recovery-state.ts']
      .map(async file => [file, await digest(path.join(roots.candidate, file))]))),
    protocol: 'sequential AB/BA/AB; setup/provider freeze/checkpoint outside processing; equal replay copy inside fresh; real processRun and SQLite commit',
    filesystem: command('df', ['-h', out]), loadAtStart: os.loadavg(), pairs: Number(values.pairs) };
  await fs.writeFile(path.join(out, 'environment.json'), JSON.stringify(metadata, null, 2) + '\n');
  const samples = await executeMatrix({ fixtures, pairs: Number(values.pairs), modes: values.mode === 'all' ? ['fresh', 'resumed', 'fixed-clips'] : [values.mode as Mode],
    async prepare(request) { await verifyFrozenInputs(dir, request.fixture.files); },
    async run(request) {
      console.error(JSON.stringify({ event: 'sample-start', fixture: request.fixture.name, mode: request.mode, pair: request.pair, revision: request.revision, at: new Date().toISOString() }));
      const root = roots[request.revision];
      const output = execFileSync(process.execPath, ['--import', 'tsx', path.resolve(process.argv[1]), '--sample', root, dir, request.fixture.name, request.mode],
        { cwd: root, encoding: 'utf8', maxBuffer: 32 << 20, env: { ...process.env, TSX_TSCONFIG_PATH: path.join(root, 'tsconfig.json') } });
      return JSON.parse(output.trim().split('\n').at(-1)!) as Observation;
    },
    async record(sample, warmup) {
      await fs.appendFile(path.join(out, warmup ? 'warmups.jsonl' : 'samples.jsonl'), JSON.stringify({ ...sample,
        source: metadata[sample.revision], runtime: process.version, platform: os.platform(), cache: 'warm', at: new Date().toISOString() }) + '\n');
    },
  });
  const summary = [];
  for (const fixture of fixtures) for (const mode of [...new Set(samples.map(s => s.mode))]) {
    const cell = samples.filter(s => s.fixture === fixture.name && s.mode === mode);
    if (cell.some(s => s.outcome !== 'success')) { summary.push({ fixture: fixture.name, mode, outcome: 'correctness-failure', speedComparison: 'invalid' }); continue; }
    for (const metric of ['totalMs', 'renderMs', 'finalizationMs', 'validationMs']) {
      if (cell.some(s => typeof s[metric] !== 'number')) continue;
      const med = (revision: Revision) => median(cell.filter(s => s.revision === revision).map(s => s[metric] as number));
      const baselineMs = med('baseline'), candidateMs = med('candidate');
      summary.push({ fixture: fixture.name, mode, metric, baselineMs, candidateMs, deltaMs: candidateMs - baselineMs,
        thresholdMs: Math.max(1000, baselineMs * 0.1), investigate: isRegression(baselineMs, candidateMs) });
    }
  }
  await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  if (values.legacy) {
    execFileSync(process.execPath, ['--import', 'tsx', path.join(roots.candidate, 'scripts/benchmark-recovery-legacy.ts'),
      '--baseline', roots.baseline, '--candidate', roots.candidate, '--fixtures', path.resolve(values.legacy),
      '--out', path.join(out, 'legacy-validator-gate'), '--pairs', values.pairs!], { cwd: roots.candidate, env: process.env, stdio: 'inherit' });
  }
}

if (process.argv[1]?.endsWith('/benchmark-recovery.ts')) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
