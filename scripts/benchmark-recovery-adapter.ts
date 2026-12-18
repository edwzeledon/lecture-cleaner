// Revision-specific read-only instrumentation lives outside the baseline checkout.
// Dynamic loading is intentional: both revisions execute their own actual APIs.
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFileSync } from 'node:child_process';
import { digest, type PipelineFixture } from './fixtures/recovery-media';
import { summarizeSpans, type Mode, type Observation, type Span } from './benchmark-recovery';
import { createArtifactAccounting, expectedSeedInventory, verifySeedInventory, verifySelectionIdentities } from './benchmark-recovery-state';

export async function runSample(root: string, fixtureDir: string, name: string, mode: Mode): Promise<Observation> {
  if (process.env.OFFLINE !== '1') throw Error('OFFLINE=1 is required.');
  if (!process.env.RECOVERY_BENCH_PHASE) {
    const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'recovery-pipeline-'));
    const invoke = (phase: string) => {
      const output = execFileSync(process.execPath, ['--import', 'tsx', path.join(__dirname, 'benchmark-recovery.ts'), '--sample', root, fixtureDir, name, mode],
        { cwd: root, encoding: 'utf8', maxBuffer: 32 << 20, env: { ...process.env, RECOVERY_BENCH_PHASE: phase, RECOVERY_BENCH_ROOT: work } });
      return JSON.parse(output.trim().split('\n').at(-1)!);
    };
    try {
      const start = performance.now(), setup = invoke('setup');
      if (setup.outcome !== 'setup-ready') return setup;
      const setupWallMs = performance.now() - start;
      return { ...invoke('process'), setupWallMs };
    } finally { await fsp.rm(work, { recursive: true, force: true }); }
  }
  const phase = process.env.RECOVERY_BENCH_PHASE;
  const work = process.env.RECOVERY_BENCH_ROOT!;
  process.env.DB_PATH = path.join(work, 'db.sqlite');
  process.env.JOBS_DATA_DIR = path.join(work, 'jobs');
  process.env.OUTPUTS_DIR = path.join(work, 'outputs');
  process.env.GOOGLE_API_KEY = 'offline-benchmark-unused';
  const fixture = JSON.parse(await fsp.readFile(path.join(fixtureDir, 'pipeline-manifest.json'), 'utf8')).fixtures
    .find((f: PipelineFixture) => f.name === name) as PipelineFixture;
  const requireTarget = createRequire(path.join(root, 'package.json'));
  let seed = mode !== 'fresh' && phase === 'setup', recording = false, sequence = 0;
  const spans: Span[] = [], commands: any[] = [], events: any[] = [], selections: any[] = [];
  const parents = new AsyncLocalStorage<string>();
  let accounting = createArtifactAccounting([]), processingStarted = false;
  let renderStart = 0, finalizationStart = 0, committedAt = 0;
  const names: Record<string, string> = {
    renderScene: 'scene-render', concatScenes: 'stitch', addChapters: 'chapters', makeThumbnail: 'thumbnail',
    renderGeneratedSlide: 'generated-slide', renderPdfToPngs: 'pdf-render', extractPdfText: 'pdf-text', getPdfPageCount: 'pdf-info',
    validateAudio: 'validate-audio', validateVideo: 'validate-video', hashFile: 'integrity-hash',
    getSelectedArtifact: 'integrity-select', publishArtifact: 'publication', completeRun: 'db-completion', ensureDeckBundle: 'deck-bundle',
  };
  function measured(label: string, fn: () => any) {
    if (!recording) return fn();
    const span = { id: String(++sequence), parent: parents.getStore(), name: label, start: performance.now(), end: 0 };
    spans.push(span);
    const finish = () => { span.end = performance.now(); };
    return parents.run(span.id, () => {
      try {
        const result = fn();
        if (result && typeof result.then === 'function') return result.then((value: any) => { finish(); return value; }, (error: any) => { finish(); throw error; });
        finish(); return result;
      } catch (error) { finish(); throw error; }
    });
  }
  const loader = Module as unknown as { _load: (...args: any[]) => any; _resolveFilename: (...args: any[]) => string };
  const load = loader._load;
  const proxies = new Map<any, any>();
  loader._load = function (id, parent, ...rest) {
    const exports = load.call(this, id, parent, ...rest);
    const resolved = loader._resolveFilename(id, parent);
    const builtin = resolved === 'child_process' || resolved === 'node:child_process';
    const filesystem = resolved === 'fs' || resolved === 'node:fs';
    if (!builtin && !filesystem && (!resolved.startsWith(root + path.sep) || !/\/(processing\/(artifact-store|media-validate|deck-bundle)|render\/video|slides\/(pdf|generate)|db\/job-runs)\.ts$/.test(resolved))) return exports;
    if (proxies.has(exports)) return proxies.get(exports);
    const wrappers = new Map<PropertyKey, any>();
    const proxy = new Proxy({}, {
      ownKeys() { return Reflect.ownKeys(exports); },
      getOwnPropertyDescriptor(_target, key) {
        const descriptor = Object.getOwnPropertyDescriptor(exports, key);
        return descriptor && { ...descriptor, configurable: true };
      },
      get(_target, key) {
      const original = exports[key];
      if (typeof original !== 'function' || (!names[String(key)] && !(builtin && ['spawn', 'execFile'].includes(String(key))) && !(filesystem && key === 'createReadStream'))) return original;
      if (wrappers.has(key)) return wrappers.get(key);
      const wrapped = (...args: any[]) => {
        if (filesystem && key === 'createReadStream') {
          const stream = original.apply(exports, args);
          if (recording) {
            const span = { id: String(++sequence), parent: parents.getStore(), name: 'checksum-stream-read', start: performance.now(), end: 0 };
            spans.push(span);
            const finish = () => { if (!span.end) span.end = performance.now(); };
            stream.once('end', finish); stream.once('close', finish);
          }
          return stream;
        }
        if (seed && (key === 'renderScene' || key === 'makeThumbnail')) {
          const output = args[key === 'renderScene' ? 2 : 1];
          const index = Number(/(?:scene|thumb)-(\d+)\./.exec(output)?.[1]);
          const frozen = key === 'renderScene' ? fixture.clips[index] : fixture.thumbnails[index];
          fs.copyFileSync(path.join(fixtureDir, frozen.name), output);
          return Promise.resolve();
        }
        if (recording && key === 'concatScenes') finalizationStart = performance.now();
        const observe = (value: any) => {
          if (recording && (key === 'getSelectedArtifact' || key === 'publishArtifact')) accounting.observe(String(key), args[1], value);
          if (recording && key === 'ensureDeckBundle' && value?.directory) {
            const selected = db.readArtifactSelection(args[0].jobId, 'deck_bundle');
            if (selected?.outcome === 'available' && selected.filePath === path.join(value.directory, 'manifest.json')) {
              accounting.observe('getSelectedArtifact', 'deck_bundle', selected);
            }
          }
          if (recording && key === 'completeRun' && value === true) committedAt = performance.now();
          return value;
        };
        if (builtin) {
          const start = performance.now(), proc = original.apply(exports, args);
          if (recording) {
            const span = { id: String(++sequence), parent: parents.getStore(), name: 'command:' + path.basename(args[0]), start, end: 0 };
            spans.push(span);
            proc.once('close', () => {
              span.end = performance.now();
              commands.push({ executable: path.basename(args[0]), durationMs: span.end - start,
                args: (args[1] ?? []).map((arg: string) => typeof arg === 'string' ? arg.replaceAll(work, '<sample>').replaceAll(fixtureDir, '<frozen>').replaceAll(root, '<revision>') : arg) });
            });
          }
          return proc;
        }
        return measured(names[String(key)], () => {
          const result = original.apply(exports, args);
          return result && typeof result.then === 'function' ? result.then(observe) : observe(result);
        });
      };
      if (builtin && key === 'execFile') Object.defineProperty(wrapped, promisify.custom, { value: (...args: any[]) => new Promise((resolve, reject) => {
        wrapped(...args, (error: Error | null, stdout: string, stderr: string) => error ? reject(error) : resolve({ stdout, stderr }));
      }) });
      wrappers.set(key, wrapped); return wrapped;
    } });
    proxies.set(exports, proxy); return proxy;
  };
  let db: any, heartbeat: NodeJS.Timeout | undefined;
  try {
    const setupStart = performance.now();
    const { ProcessingOrchestrator } = requireTarget(path.join(root, 'lib/processing/orchestrator.ts'));
    const { SCENE_RENDER_SETTINGS } = requireTarget(path.join(root, 'lib/render/video.ts'));
    for (const [key, value] of Object.entries(SCENE_RENDER_SETTINGS)) {
      if (fixture.settings[key] !== value) throw Error('Frozen renderer settings differ from target revision: ' + key);
    }
    db = requireTarget(path.join(root, 'lib/db/index.ts'));
    const script = JSON.parse(await fsp.readFile(path.join(fixtureDir, fixture.script.name), 'utf8'));
    const providerFiles = path.join(work, 'provider-replays'); await fsp.mkdir(providerFiles, { recursive: true });
    let copies = 0;
    async function replay(file: string) {
      return measured('provider-copy-replay', async () => {
        const output = path.join(providerFiles, String(++copies));
        await fsp.copyFile(path.join(fixtureDir, file), output);
        const bytes = await fsp.readFile(output); await fsp.unlink(output); return bytes;
      });
    }
    const generator = {
      async generateJson() { throw Error('Unexpected non-document provider call.'); },
      async generateJsonWithDocument(prompt: string) {
        const frozenScript = JSON.parse((await replay(fixture.script.name)).toString('utf8'));
        if (prompt.startsWith('Plan a review-video OUTLINE')) return { totalWords: 1000, rationale: 'Frozen synthetic review', sections: [{ title: 'Review', deckPages: [1, 1], priority: 1, wordAllocation: 1000 }] };
        if (prompt.includes('missingTopics')) return { missingTopics: [] };
        if (prompt.startsWith('Write ANALOGY')) return [];
        if (prompt.startsWith('Write ACTIVE-RECALL')) return { questions: [] };
        return frozenScript;
      },
    };
    const checkpointIndex = mode === 'fixed-clips' ? fixture.sceneCount - 1 : fixture.checkpointClip;
    let seedReached = false;
    let stop = new AbortController();
    const deps: any = { generator,
      imageGenerator: { async generateImage() { return replay(fixture.image.name); } },
      tts: { name: 'frozen-lossless-v1', async synthesize(_text: string, output: string) {
        return measured('provider-copy-replay', () => fsp.copyFile(path.join(fixtureDir, fixture.audio.name), output));
      } },
      async checkpoint(key: string) {
        if (seed && key === `package_thumb/${checkpointIndex}`) {
          seedReached = true; stop.abort(new Error('benchmark-checkpoint')); throw stop.signal.reason;
        }
      },
      operationEvents(event: any) {
        if (recording) {
          events.push(event);
          // Preserve the production default JSON/stdout sink inside the interval.
          measured('operation-logging', () => console.info(JSON.stringify(event)));
        }
      },
    };
    const candidate = fs.existsSync(path.join(root, 'lib/processing/command-host.ts'));
    const guardStarts: number[] = [], cleanup: number[] = [];
    let commandStart = 0;
    if (candidate) {
      const { createCommandHost } = requireTarget(path.join(root, 'lib/processing/command-host.ts'));
      const host = createCommandHost({ async registerGuard() { if (recording) guardStarts.push(performance.now() - commandStart); } });
      deps.commandHost = { ...host, run(...args: any[]) {
        commandStart = performance.now();
        const start = performance.now();
        return measured('guarded-command', () => host.run(...args)).finally(() => {
          if (recording) commands.push({ executable: path.basename(args[0]), durationMs: performance.now() - start,
            args: args[1].map((arg: string) => arg.replaceAll(work, '<sample>').replaceAll(fixtureDir, '<frozen>').replaceAll(root, '<revision>')) });
        });
      } };
    }
    const orchestrator: any = new ProcessingOrchestrator(deps);
    for (const method of ['runParsing', 'runScriptGeneration', 'runAnalogyImages', 'runAudioSynthesis', 'runVideoRender', 'withRetries']) {
      const original = orchestrator[method];
      orchestrator[method] = function (...args: any[]) {
        if (recording && method === 'runVideoRender') renderStart = performance.now();
        return measured(method, () => original.apply(this, args));
      };
    }
    const saved = phase === 'process' ? JSON.parse(await fsp.readFile(path.join(work, 'setup.json'), 'utf8')) : null;
    const jobId = saved ? saved.jobId : await orchestrator.prepareJob({ slides: { name: 'synthetic.pdf', content: await fsp.readFile(path.join(fixtureDir, fixture.deck.name)) }, lectureContext: {} });
    const dispatch = saved ? { jobId, generation: saved.generation } : db.markInputsReady(jobId, db.getJob(jobId));
    function claim() {
      const result = db.claimRun(jobId, dispatch.generation, randomUUID(), Date.now());
      if (result.status !== 'claimed') throw Error('Benchmark could not claim ready dispatch.');
      return result.run;
    }
    let run = phase === 'setup' ? claim() : null;
    heartbeat = setInterval(() => { if (run) db.renewRun(jobId, run.generation, run.token, Date.now()); }, 15_000); heartbeat.unref();
    const retryFootprints: unknown[] = [];
    if (seed) {
      const interrupts = Number(process.env.RECOVERY_BENCH_INTERRUPTS ?? 1);
      if (![1, 3].includes(interrupts)) throw Error('Only one checkpoint seed or three interruption attribution cycles are supported.');
      for (let attempt = 0; attempt < interrupts; attempt++) {
        stop = new AbortController(); seedReached = false;
        const started = performance.now();
        try { await orchestrator.processRun({ ...run, signal: stop.signal, attempt }); }
        catch (error) { if (!seedReached) throw error; }
        if (!seedReached) throw Error('Midpoint checkpoint was not reached.');
        // 3902 predates the queued-stop API; release its live claim through its
        // own API, retaining the existing active stage and selected artifacts.
        if (!(db.markRunStopped ? db.markRunStopped(run) : db.releaseRun(run))) throw Error('Seed ownership stop failed.');
        const rows = db.getDatabase().prepare('SELECT logical_key AS key, file_path AS file FROM selected_artifacts WHERE outcome=\'available\'').all();
        retryFootprints.push({ interruption: attempt + 1, setupElapsedMs: performance.now() - started, footprint: await footprint(work, rows) });
        if (attempt < interrupts - 1) run = claim();
      }
    } else if (phase === 'setup' && !db.releaseRun(run)) {
      throw Error('Fresh setup claim release failed.');
    }
    const allSelectedRows = () => db.getDatabase().prepare(`SELECT job_id AS jobId, logical_key AS key, outcome,
      file_path AS file, sha256, size, fingerprint, producer_token AS producerToken, generation, duration, warning
      FROM selected_artifacts WHERE job_id=? ORDER BY logical_key`).all(jobId) as any[];
    const selectedRows = () => allSelectedRows().filter(row => row.outcome === 'available');
    const admission = allSelectedRows();
    verifySeedInventory(expectedSeedInventory(fixture, mode, candidate, script.scenes), admission, mode !== 'fresh');
    if (phase === 'process') {
      if (!Array.isArray(saved.admissionSelections)) throw Error('Verified setup selected-identity snapshot is missing.');
      verifySelectionIdentities(saved.admissionSelections, admission, true);
    }
    const seeded = admission.filter(row => row.outcome === 'available');
    function expectedSource(key: string): string | null {
      if (key === 'script') return fixture.script.sha256;
      if (/^audio\//.test(key)) return fixture.audio.sha256;
      const slide = /^(?:slide\/|generated_slide_)(\d+)$/.exec(key);
      if (!slide) return null;
      const index = Number(slide[1]);
      return index === 0 ? fixture.generatedImages[0].sha256 : index === fixture.sceneCount - 1 ? fixture.generatedImages[1].sha256 : fixture.image.sha256;
    }
    for (const artifact of seeded) {
      if (await digest(artifact.file) !== artifact.sha256) throw Error('Seeded selection checksum mismatch.');
      const clip = /^clip\/(\d+)$/.exec(artifact.key);
      const expected = clip ? fixture.clips[Number(clip[1])].sha256 : expectedSource(artifact.key);
      if (expected && artifact.sha256 !== expected) throw Error('Common seeded artifact differs from frozen reference: ' + artifact.key);
      selections.push({ key: artifact.key, sha256: artifact.sha256, bytes: artifact.size });
    }
    if (mode !== 'fresh' && seeded.filter(a => a.key.startsWith('clip/')).length !== checkpointIndex + 1) throw Error('Wrong selected clip midpoint.');
    const before = await footprint(work, seeded);
    const setupMs = saved?.setupMs ?? performance.now() - setupStart;
    if (phase === 'setup') {
      await fsp.writeFile(path.join(work, 'setup.json'), JSON.stringify({ jobId, generation: dispatch.generation, setupMs, retryFootprints, admissionSelections: admission }));
      return { outcome: 'setup-ready', inputIdentity: fixture.identity };
    }
    const claimStart = performance.now(); run = claim();
    const claimMs = performance.now() - claimStart, restartToClaimMs = performance.now();
    seed = false;
    accounting = createArtifactAccounting(admission);
    recording = true;
    processingStarted = true;
    const start = performance.now();
    await orchestrator.processRun({ ...run, attempt: mode === 'fresh' ? 0 : 1 });
    const end = performance.now(); recording = false;
    const job = db.getJob(jobId);
    if (job.status !== 'COMPLETED' || !committedAt || !renderStart || !finalizationStart) throw Error('Pipeline did not commit a complete timed output.');
    const afterRows = selectedRows();
    verifySelectionIdentities(admission, allSelectedRows());
    for (const artifact of afterRows) {
      if (await digest(artifact.file) !== artifact.sha256) throw Error('Completed artifact checksum mismatch.');
      const expected = expectedSource(artifact.key);
      if (expected && artifact.sha256 !== expected) throw Error('Completed selected input differs from frozen reference: ' + artifact.key);
    }
    for (const artifact of seeded) if (await digest(artifact.file) !== artifact.sha256) throw Error('Seeded immutable artifact changed.');
    const counters = accounting.snapshot();
    const reusedClips = counters.reusedClips;
    if (mode !== 'fresh' && reusedClips !== checkpointIndex + 1) throw Error('Expected selected clips were not reused.');
    for (const event of events) if (event.phase === 'end' && event.cleanupMs !== undefined) cleanup.push(event.cleanupMs);
    return { outcome: 'success', inputIdentity: fixture.identity, totalMs: committedAt - start, admissionToReturnMs: end - start,
      renderMs: committedAt - renderStart, finalizationMs: committedAt - finalizationStart,
      validationMs: spans.filter(s => s.name === 'validate-video' && s.start >= finalizationStart).reduce((n, s) => n + s.end - s.start, 0),
      setupMs, claimMs, restartToClaimMs, retryFootprints: saved.retryFootprints,
      restartLimit: 'Fresh processing process startup through direct SQLite claim of already-delivered dispatch; Redis/BullMQ reconciliation is not included.',
      ...counters, accountingSchema: 'admission-selected-identity-v1', admissionSnapshot: admission, processingStarted,
      regeneratedMetric: 'Unique available logical keys successfully published through publishArtifact during processing; excludes deck-bundle selectPublishedArtifact, completeRun package selections, unavailable markers and unsuccessful generation attempts.',
      selectedBefore: selections, footprintBefore: before, footprintAfter: await footprint(work, afterRows),
      timings: summarizeSpans(spans), spans: spans.map(s => ({ ...s, start: s.start - start, end: s.end - start })),
      guardedStartup: { count: guardStarts.length, totalMs: guardStarts.reduce((a, b) => a + b, 0), samplesMs: guardStarts },
      cleanupMs: cleanup.reduce((a, b) => a + b, 0), operationSummary: summarizeSpans(events.filter(e => e.phase === 'end').map(e => ({ id: e.operationId, parent: e.parentOperationId, name: e.operation,
        start: e.monotonicMs - e.durationMs, end: e.monotonicMs }))), commands,
      output: { sha256: await digest(job.outputPath), duration: job.outputDuration, sceneCount: script.scenes.length },
      notes: 'Adapter spans and operationSummary are separate inclusive hierarchies; never add them. Only adapter exclusiveMs can be summed. Setup uses frozen clip/thumbnail copies plus real validation/publication. Fresh rendering is real.' };
  } catch (error) {
    const mediaEvidence: unknown[] = [];
    async function inspect(directory: string): Promise<void> {
      for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await inspect(file);
        else if (entry.name.endsWith('.mp4')) {
          mediaEvidence.push({ name: path.relative(work, file), sha256: await digest(file),
            probe: JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,duration', '-of', 'json', file], { encoding: 'utf8' })) });
        }
      }
    }
    await inspect(work);
    return { outcome: 'correctness-failure', inputIdentity: fixture.identity, error: error instanceof Error ? error.message : String(error),
      failedDuring: processingStarted ? 'processing' : phase === 'process' ? 'admission' : seed ? 'checkpoint-setup' : 'setup', mediaEvidence,
      ...accounting.snapshot(), accountingSchema: 'admission-selected-identity-v1', processingStarted,
      selectedBefore: selections,
      ...(db && { footprintAfter: await footprint(work, db.getDatabase().prepare('SELECT logical_key AS key, file_path AS file FROM selected_artifacts WHERE outcome=\'available\'').all()) }),
      selectionEvidence: db?.getDatabase().prepare('SELECT logical_key, sha256, size FROM selected_artifacts ORDER BY logical_key').all(),
      commands, timings: summarizeSpans(spans.filter(s => s.end > 0)) };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    db?.closeDatabase(); loader._load = load;
    // The outer adapter owns this isolated directory across setup/process children.
  }
}

export async function footprint(root: string, selected: { key: string; file: string }[]) {
  const canonicalRoot = await fsp.realpath(root);
  const canonicalSelections = await Promise.all(selected.map(async s => ({ ...s, file: await fsp.realpath(s.file) })));
  const selectedPaths = new Set(canonicalSelections.map(s => s.file));
  // A deck manifest selects its directory members as one immutable bundle.
  const deckDirectories = canonicalSelections.filter(s => s.key === 'deck_bundle').map(s => path.dirname(s.file));
  const result = { selected: { logicalBytes: 0, allocatedBytes: 0, files: 0 }, scratchOrphans: { logicalBytes: 0, allocatedBytes: 0, files: 0 },
    inputDatabase: { logicalBytes: 0, allocatedBytes: 0, files: 0 } };
  async function walk(directory: string) {
    for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) {
        const stat = await fsp.stat(file);
        const bucket = selectedPaths.has(file) || deckDirectories.some(d => file.startsWith(d + path.sep)) ? result.selected :
          file.includes('/inputs/') || path.dirname(file) === canonicalRoot ? result.inputDatabase : result.scratchOrphans;
        bucket.logicalBytes += stat.size; bucket.allocatedBytes += stat.blocks * 512; bucket.files++;
      }
    }
  }
  await walk(canonicalRoot); return result;
}
