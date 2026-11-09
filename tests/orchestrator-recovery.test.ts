import { createCommandHost } from '@/lib/processing/command-host';
import { createOperationContext, type OperationContext, type OperationEvent } from '@/lib/processing/operation';
import type { TranscriptSegment } from '@/lib/types';
import type { DeckBundle } from '@/lib/processing/deck-bundle';
import { OperationTimeoutError, OwnershipLostError, ShutdownError } from '@/lib/processing/errors';
import * as dispatcher from '@/lib/queue/dispatch';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import * as database from '@/lib/db';
import * as video from '@/lib/render/video';
import { EdgeTtsEngine } from '@/lib/tts/edgeTts';
import type { TtsEngine } from '@/lib/tts/types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { InputError, ConfigurationError } from '@/lib/processing/errors';
import { ProcessingOrchestrator } from '@/lib/processing/orchestrator';
import { claimRun, closeDatabase, getDatabase, getJob, getSegmentCount, initializeDatabase, markInputsReady, readArtifactSelection, releaseRun, type Run } from '@/lib/db';
import type { JsonGenerator } from '@/lib/gemini';
import { fixturePdf, fixtureSilence, fixturePng } from './helpers/fixtures';

const script = { scenes: [
  { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Sorting'], narration: 'We review sorting.' },
  { sectionTitle: 'Sorting', originalSlide: 1, narration: 'Merging combines sorted halves.' },
  { sectionTitle: 'Summary', slideTitle: 'Summary', slideBullets: ['Merge'], narration: 'Remember merging.' },
], qa: [] };
function generator(quizFails = false, onQuiz?: () => void, scriptValue = script) {
  const calls: string[] = [];
  const gen: JsonGenerator = {
    async generateJson() { throw new Error('unexpected text generation'); },
    async generateJsonWithDocument(prompt) {
      if (prompt.startsWith('Plan a review-video OUTLINE')) {
        calls.push('outline');
        return { totalWords: 1000, rationale: 'One section.', sections: [{ title: 'Sorting', deckPages: [1, 1], priority: 1, wordAllocation: 1000 }] };
      }
      if (prompt.includes('missingTopics')) { calls.push('audit'); return { missingTopics: [] }; }
      if (prompt.startsWith('Write ANALOGY')) { calls.push('analogy'); return []; }
      if (prompt.startsWith('Write ACTIVE-RECALL')) {
        calls.push('quiz'); onQuiz?.();
        if (quizFails) throw new Error('quiz unavailable');
        return { questions: [{ sectionTitle: 'Sorting', sceneIndex: 1, question: 'What is merging?', choices: ['Combining sorted halves', 'Swapping', 'Splitting', 'Counting'], correctIndex: 0, explanation: 'Merging combines sorted halves.' }] };
      }
      calls.push('script'); return scriptValue;
    },
  };
  return { gen, calls };
}
type Stages = {
  runParsing(run: Run): Promise<void>;
  runScriptGeneration(run: Run): Promise<void>;
  appendWarnings(run: Run, warnings: string[]): void;
  runAudioSynthesis(run: Run): Promise<void>;
  runVideoRender(run: Run): Promise<void>;
};
function stages(orch: ProcessingOrchestrator): Stages {
  type Claimed = Run & {ctx: OperationContext; stop: AbortController};
  const processor = orch as unknown as {
    runParsing(run: Claimed): Promise<unknown>;
    runScriptGeneration(run: Claimed, inputs: {deck: DeckBundle; transcript: {bytes: Buffer; segments: TranscriptSegment[]} | null}): Promise<void>;
    runAudioSynthesis(run: Claimed, deck: DeckBundle): Promise<void>;
    runVideoRender(run: Claimed, deck: DeckBundle): Promise<void>;
    appendWarnings(run: Claimed, warnings: string[]): void;
  };
  async function stage(run: Run, name: 'runParsing' | 'runScriptGeneration' | 'runAudioSynthesis' | 'runVideoRender') {
    const stop = new AbortController();
    const ctx = createOperationContext({ identity: run, signal: stop.signal, emit() {} });
    const claimed = { ...run, ctx, stop };
    try {
      if (name === 'runParsing') { await processor.runParsing(claimed); return; }
      const manifestPath = selectedFile(run.jobId, 'deck_bundle').filePath;
      const directory = path.dirname(manifestPath);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const deck = { directory, manifest, texts: JSON.parse(fs.readFileSync(path.join(directory, manifest.text.path), 'utf8')) };
      if (name === 'runScriptGeneration') {
        const file = getJob(run.jobId)?.transcriptPath;
        await processor[name](claimed, { deck, transcript: file ? { bytes: fs.readFileSync(file), segments: database.getSegments(run.jobId) } : null });
      } else await processor[name](claimed, deck);
    } finally { await ctx.scope.close(); }
  }
  return {
    runParsing: run => stage(run, 'runParsing'),
    runScriptGeneration: run => stage(run, 'runScriptGeneration'),
    runVideoRender: run => stage(run, 'runVideoRender'),
    runAudioSynthesis: run => stage(run, 'runAudioSynthesis'),
    appendWarnings(run, warnings) {
      const stop = new AbortController();
      const ctx = createOperationContext({ signal: stop.signal });
      try { processor.appendWarnings({ ...run, ctx, stop }, warnings); }
      finally { void ctx.scope.close(); }
    },
  };
}
async function setup(gen: JsonGenerator, transcript = false) {
  const orch = new ProcessingOrchestrator({ generator: gen });
  const jobId = await orch.prepareJob({ slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) },
    ...(transcript ? { transcript: { name: 'lecture.vtt', content: Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nProfessor: Sorting.\n') } } : {}), lectureContext: {} });
  const job = getJob(jobId)!;
  const dispatch = markInputsReady(jobId, { slidesPath: job.slidesPath, transcriptPath: job.transcriptPath });
  const claim = claimRun(jobId, dispatch.generation, 'first', Date.now());
  if (claim.status !== 'claimed') throw new Error('claim failed');
  return { orch, run: claim.run, jobId };
}
function takeover(run: Run): Run {
  getDatabase().prepare('UPDATE jobs SET lease_until_ms=0 WHERE id=?').run(run.jobId);
  const claim = claimRun(run.jobId, run.generation, 'replacement', Date.now());
  if (claim.status !== 'claimed') throw new Error('takeover failed');
  return claim.run;
}

beforeAll(() => { closeDatabase(); initializeDatabase(); });
describe('script and quiz recovery', () => {
  it('reuses the selected final script after ownership is lost before quiz selection', async () => {
    const state: { current?: Run; replacement?: Run } = {};
    const first = generator(false, () => { state.replacement = takeover(state.current!); });
    const { orch, run, jobId } = await setup(first.gen); state.current = run;
    await stages(orch).runParsing(run);
    await expect(stages(orch).runScriptGeneration(run)).rejects.toThrow(/ownership/i);
    expect(readArtifactSelection(jobId, 'script')?.outcome).toBe('available');
    expect(readArtifactSelection(jobId, 'quiz')).toBeNull();
    const retry = generator();
    await stages(new ProcessingOrchestrator({ generator: retry.gen })).runScriptGeneration(state.replacement!);
    expect(retry.calls).toEqual(['quiz']);
    expect(readArtifactSelection(jobId, 'quiz')?.outcome).toBe('available');
    expect(getJob(jobId)!.scriptPath).toBe((readArtifactSelection(jobId, 'script') as { filePath: string }).filePath);
  });

  it('records deliberate quiz unavailability and does not retry it', async () => {
    const failed = generator(true);
    const { orch, run, jobId } = await setup(failed.gen);
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    expect(readArtifactSelection(jobId, 'quiz')?.outcome).toBe('unavailable');
    expect(getJob(jobId)!.warnings?.some(w => w.includes('Quiz generation failed'))).toBe(true);
    const retry = generator();
    await stages(new ProcessingOrchestrator({ generator: retry.gen })).runScriptGeneration(run);
    expect(retry.calls).toEqual([]);
  });

  it('repairs missing and corrupt generated slides without regenerating the script or quiz', async () => {
    const first = generator();
    const { orch, run, jobId } = await setup(first.gen);
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    const slide0 = readArtifactSelection(jobId, 'generated_slide_0');
    const slide2 = readArtifactSelection(jobId, 'generated_slide_2');
    if (slide0?.outcome !== 'available' || slide2?.outcome !== 'available') throw new Error('missing generated slides');
    fs.unlinkSync(slide0.filePath);
    fs.writeFileSync(slide2.filePath, 'corrupt');
    const retry = generator();
    await stages(new ProcessingOrchestrator({ generator: retry.gen })).runScriptGeneration(run);
    expect(retry.calls).toEqual([]);
    expect(readArtifactSelection(jobId, 'generated_slide_0')).not.toEqual(slide0);
    expect(readArtifactSelection(jobId, 'generated_slide_2')).not.toEqual(slide2);
  });

  it('regenerates dependent outputs when the script fingerprint changes', async () => {
    const first = generator();
    const { orch, run, jobId } = await setup(first.gen);
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    const oldScript = readArtifactSelection(jobId, 'script');
    getDatabase().prepare('UPDATE jobs SET course_name=? WHERE id=?').run('Changed course', jobId);
    const retry = generator();
    await stages(new ProcessingOrchestrator({ generator: retry.gen })).runScriptGeneration(run);
    expect(retry.calls).toContain('outline');
    expect(readArtifactSelection(jobId, 'script')).not.toEqual(oldScript);
    // Identical final script bytes leave the existing quiz valid.
    expect(retry.calls).not.toContain('quiz');
  });

  it('regenerates the quiz when a new final script changes its hash', async () => {
    const { orch, run, jobId } = await setup(generator().gen);
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    const oldQuiz = readArtifactSelection(jobId, 'quiz');
    getDatabase().prepare('UPDATE jobs SET course_name=? WHERE id=?').run('Changed course', jobId);
    const changed = { ...script, scenes: script.scenes.map((scene, i) => i === 1
      ? { ...scene, narration: 'The merge operation combines sorted sequences.' } : scene) };
    const retry = generator(false, undefined, changed);
    await stages(new ProcessingOrchestrator({ generator: retry.gen })).runScriptGeneration(run);
    expect(retry.calls).toContain('quiz');
    expect(readArtifactSelection(jobId, 'quiz')).not.toEqual(oldQuiz);
  });

  it('does not execute a busy or stale claim through either entry point', async () => {
    const fake = generator();
    const { orch, run, jobId } = await setup(fake.gen);
    await orch.processJob(jobId);
    expect(fake.calls).toEqual([]);
    const replacement = takeover(run);
    await expect(orch.processRun(run)).rejects.toThrow(/ownership/i);
    expect(fake.calls).toEqual([]);
    releaseRun(replacement);
  });

  it('schedules independent compatibility submissions while the worker owns an active lecture', async () => {
    const { orch, run, jobId } = await setup(generator().gen);
    const enqueue = vi.spyOn(dispatcher, 'enqueueDispatch').mockResolvedValue('added');
    const inline = vi.spyOn(orch, 'processRun').mockResolvedValue();
    const inputs = { slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) }, lectureContext: {} };
    try {
      const first = await orch.startJob(inputs);
      const second = await orch.prepareJob(inputs);
      await orch.resumeJob(second);
      expect(inline).not.toHaveBeenCalled();
      expect(enqueue.mock.calls.map(([d]) => d)).toEqual([{ jobId: first, generation: 1 }, { jobId: second, generation: 1 }]);
      expect(getJob(jobId)?.runToken).toBe(run.token);
      expect([first, second].map(id => getJob(id)?.status)).toEqual(['QUEUED','QUEUED']);
    } finally { enqueue.mockRestore(); inline.mockRestore(); }
  });

  it('parses transcripts idempotently and rejects stale progress and warning writes', async () => {
    const { orch, run, jobId } = await setup(generator().gen, true);
    await stages(orch).runParsing(run);
    const count = getSegmentCount(jobId);
    expect(count).toBeGreaterThan(0);
    await stages(orch).runParsing(run);
    expect(getSegmentCount(jobId)).toBe(count);
    const replacement = takeover(run);
    const before = getJob(jobId)!;
    expect(() => stages(orch).appendWarnings(run, ['stale warning'])).toThrow(/ownership/i);
    await expect(stages(orch).runScriptGeneration(run)).rejects.toThrow(/ownership/i);
    expect(getJob(jobId)!.warnings).toEqual(before.warnings);
    expect(getJob(jobId)!.progress).toBe(before.progress);
    releaseRun(replacement);
  });

});

function selectedFile(jobId: string, key: string) {
  const selected = readArtifactSelection(jobId, key);
  expect(selected?.outcome, key).toBe('available');
  if (selected?.outcome !== 'available') throw new Error(`Missing ${key}`);
  return selected;
}
function fixtureTts(voice = 'voice-a'): TtsEngine {
  return { name: voice, async synthesize(_text, output) { fs.copyFileSync(fixtureSilence(), output); } };
}
async function mediaSetup() {
  const state = await setup(generator().gen);
  const orch = new ProcessingOrchestrator({ generator: generator().gen, tts: fixtureTts() });
  await stages(orch).runParsing(state.run);
  await stages(orch).runScriptGeneration(state.run);
  return { ...state, orch };
}
async function stopBeforeManifest(orch: ProcessingOrchestrator, run: Run) {
  const write = fs.writeFileSync;
  const fault = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
    if (String(file).endsWith('/scenes.json')) throw new Error('crash before manifest');
    return write(file, ...args);
  });
  try { await expect(stages(orch).runVideoRender(run)).rejects.toThrow('crash before manifest'); }
  finally { fault.mockRestore(); }
}

describe('selected scene media and final packages', () => {
  it('reuses valid audio and repairs corrupt or missing audio without changing other selections', async () => {
    const { orch, run, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(run);
    const original = [0, 1, 2].map(i => selectedFile(jobId, `audio/${i}`));
    await stages(orch).runAudioSynthesis(run);
    expect(selectedFile(jobId, 'audio/0')).toEqual(original[0]);
    fs.writeFileSync(original[1].filePath, fs.readFileSync(original[1].filePath).subarray(0, 200));
    fs.unlinkSync(original[2].filePath);
    await stages(orch).runAudioSynthesis(run);
    expect(selectedFile(jobId, 'audio/0')).toEqual(original[0]);
    expect(selectedFile(jobId, 'audio/1').filePath).not.toBe(original[1].filePath);
    expect(selectedFile(jobId, 'audio/2').filePath).not.toBe(original[2].filePath);
  });

  it('stops external synthesis retries when publication loses ownership', async () => {
    const { run, jobId } = await mediaSetup();
    const writes: string[] = [];
    const orch = new ProcessingOrchestrator({ tts: { name: 'takeover-tts', async synthesize(_text, output) {
      writes.push(output);
      fs.copyFileSync(fixtureSilence(), output);
      if (writes.length === 1) takeover(run);
    } } });
    await expect(stages(orch).runAudioSynthesis(run)).rejects.toThrow(/ownership/i);
    expect(writes).toHaveLength(1);
    expect(readArtifactSelection(jobId, 'audio/0')).toBeNull();
  });

  it('invalidates audio when narration or configured voice changes', async () => {
    const { orch, run, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(run);
    const old = selectedFile(jobId, 'audio/1');
    getDatabase().prepare('UPDATE jobs SET course_name=? WHERE id=?').run('New context', jobId);
    const changed = { ...script, scenes: script.scenes.map((scene, i) => i === 1 ? { ...scene, narration: 'New explanation.' } : scene) };
    await stages(new ProcessingOrchestrator({ generator: generator(false, undefined, changed).gen })).runScriptGeneration(run);
    await stages(orch).runAudioSynthesis(run);
    const changedAudio = selectedFile(jobId, 'audio/1');
    expect(changedAudio.fingerprint).not.toBe(old.fingerprint);
    const synth = vi.spyOn(EdgeTtsEngine.prototype, 'synthesize').mockImplementation(async (_text, output) => { fs.copyFileSync(fixtureSilence(), output); });
    try {
      await stages(new ProcessingOrchestrator({ tts: new EdgeTtsEngine('voice-b') })).runAudioSynthesis(run);
      const voiceB = selectedFile(jobId, 'audio/1');
      await stages(new ProcessingOrchestrator({ tts: new EdgeTtsEngine('voice-c') })).runAudioSynthesis(run);
      expect(selectedFile(jobId, 'audio/1').fingerprint).not.toBe(voiceB.fingerprint);
    } finally { synth.mockRestore(); }
  });

  it('retains byte-identical valid clips across a crash and regenerates corrupt clips and changed render settings', async () => {
    const { orch, run: firstRun, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(firstRun);
    await stopBeforeManifest(orch, firstRun);
    const run = takeover(firstRun);
    const original = [0, 1, 2].map(i => selectedFile(jobId, `clip/${i}`));
    const bytes = fs.readFileSync(original[0].filePath);
    fs.writeFileSync(original[1].filePath, 'invalid mp4');
    fs.unlinkSync(original[2].filePath);
    await stopBeforeManifest(orch, run);
    expect(selectedFile(jobId, 'clip/0')).toEqual(original[0]);
    expect(fs.readFileSync(original[0].filePath)).toEqual(bytes);
    expect(selectedFile(jobId, 'clip/1').filePath).not.toBe(original[1].filePath);
    expect(selectedFile(jobId, 'clip/2').filePath).not.toBe(original[2].filePath);
    const oldWidth = video.SCENE_RENDER_SETTINGS.width;
    try {
      video.SCENE_RENDER_SETTINGS.width = 640;
      await stopBeforeManifest(orch, run);
      expect(selectedFile(jobId, 'clip/0').fingerprint).not.toBe(original[0].fingerprint);
      expect(fs.readFileSync(original[0].filePath)).toEqual(bytes);
    } finally { video.SCENE_RENDER_SETTINGS.width = oldWidth; }
    expect(getJob(jobId)!.outputPath).toBeUndefined();
    expect(readArtifactSelection(jobId, 'final_video')).toBeNull();
  }, 120_000);

  it('repairing deck preserves unchanged script audio and clips', async () => {
    const model = generator();
    const { run, jobId } = await setup(model.gen);
    const tts = fixtureTts();
    const synth = vi.spyOn(tts, 'synthesize');
    const orch = new ProcessingOrchestrator({ generator: model.gen, tts });
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    await stages(orch).runAudioSynthesis(run);
    await stopBeforeManifest(orch, run);
    const selections = () => Object.fromEntries(['script','quiz','audio/1','slide/1','clip/1','thumb/1'].map(key => [key, selectedFile(jobId, key)]));
    const before = selections();
    const deck = selectedFile(jobId, 'deck_bundle');
    const manifest = JSON.parse(fs.readFileSync(deck.filePath, 'utf8'));
    fs.unlinkSync(path.join(path.dirname(deck.filePath), manifest.pages[0].path));
    model.calls.length = 0; synth.mockClear();
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    await stages(orch).runAudioSynthesis(run);
    await stopBeforeManifest(orch, run);
    expect(selectedFile(jobId, 'deck_bundle').filePath).not.toBe(deck.filePath);
    const after = selections();
    expect(after.script.filePath).toBe(before.script.filePath);
    expect(after).toEqual(before);
    expect(after['slide/1'].sha256).toBe(manifest.pages[0].sha256);
    expect(model.calls).toEqual([]);
    expect(synth).not.toHaveBeenCalled();
  });

  it('old loose page gap never shifts originalSlide', async () => {
    const { run, jobId } = await setup(generator().gen);
    const dir = path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'slides');
    fs.copyFileSync(fixturePng(), path.join(dir, 'slide-2.png'));
    fs.writeFileSync(path.join(dir, 'slide_texts.json'), '["stale"]');
    const orch = new ProcessingOrchestrator({ generator: generator().gen, tts: fixtureTts() });
    await stages(orch).runParsing(run);
    await stages(orch).runScriptGeneration(run);
    await stages(orch).runAudioSynthesis(run);
    await stopBeforeManifest(orch, run);
    const manifest = JSON.parse(fs.readFileSync(selectedFile(jobId, 'deck_bundle').filePath, 'utf8'));
    expect(manifest.pageCount).toBe(2);
    expect(selectedFile(jobId, 'slide/1').sha256).toBe(manifest.pages.find((p: {page:number}) => p.page === 1).sha256);
    expect(fs.readFileSync(selectedFile(jobId, 'slide/1').filePath)).not.toEqual(fs.readFileSync(fixturePng()));
  });

  it('changed source invalidates affected dependencies', async () => {
    const { orch, run, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(run);
    await stopBeforeManifest(orch, run);
    const clip = selectedFile(jobId, 'clip/1');
    const thumb = selectedFile(jobId, 'thumb/1');
    const unchanged = selectedFile(jobId, 'clip/0');
    const beforeScript = selectedFile(jobId, 'script');
    execFileSync(process.env.PYTHON || 'python3', ['-c', "from PIL import Image; import sys; Image.new('RGB',(320,180),'blue').save(sys.argv[1])", getJob(jobId)!.slidesPath!]);
    const regen = generator();
    await stages(orch).runParsing(run);
    await stages(new ProcessingOrchestrator({ generator: regen.gen })).runScriptGeneration(run);
    expect(regen.calls).toContain('outline');
    expect(selectedFile(jobId,'script').fingerprint).not.toBe(beforeScript.fingerprint);
    await stopBeforeManifest(orch, run);
    const newImageClip = selectedFile(jobId, 'clip/1');
    expect(newImageClip.fingerprint).not.toBe(clip.fingerprint);
    expect(selectedFile(jobId, 'thumb/1').fingerprint).not.toBe(thumb.fingerprint);
    expect(selectedFile(jobId, 'clip/0')).toEqual(unchanged);
    const changed = { ...script, scenes: script.scenes.map((scene, i) => i === 0 ? { ...scene, sectionTitle: 'Sorting' } : scene) };
    getDatabase().prepare('UPDATE jobs SET course_name=? WHERE id=?').run('New context', jobId);
    await stages(new ProcessingOrchestrator({ generator: generator(false, undefined, changed).gen })).runScriptGeneration(run);
    await stopBeforeManifest(orch, run);
    const shortLead = selectedFile(jobId, 'clip/1');
    expect(shortLead.fingerprint).not.toBe(newImageClip.fingerprint);
    expect(shortLead.duration!).toBeCloseTo(newImageClip.duration! - 1, 1);
    const narration = { ...changed, scenes: changed.scenes.map((scene, i) => i === 1 ? { ...scene, narration: 'A new narration.' } : scene) };
    getDatabase().prepare('UPDATE jobs SET course_name=? WHERE id=?').run('Another context', jobId);
    await stages(new ProcessingOrchestrator({ generator: generator(false, undefined, narration).gen })).runScriptGeneration(run);
    await stages(orch).runAudioSynthesis(run);
    await stopBeforeManifest(orch, run);
    expect(selectedFile(jobId, 'clip/1').fingerprint).not.toBe(shortLead.fingerprint);
  }, 120_000);

  it('rolls back package selections and audits when the terminal state write fails', async () => {
    const { orch, run, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(run);
    getDatabase().exec(`CREATE TEMP TRIGGER reject_completion BEFORE UPDATE OF status ON jobs
      WHEN NEW.status='COMPLETED' BEGIN SELECT RAISE(ABORT, 'completion rejected'); END`);
    try { await expect(stages(orch).runVideoRender(run)).rejects.toThrow('completion rejected'); }
    finally { getDatabase().exec('DROP TRIGGER reject_completion'); }
    expect(getJob(jobId)!.status).toBe('VIDEO_RENDER');
    expect(getJob(jobId)!.outputPath).toBeUndefined();
    expect(readArtifactSelection(jobId, 'final_video')).toBeNull();
    expect(readArtifactSelection(jobId, 'scenes_manifest')).toBeNull();
    expect(getDatabase().prepare("SELECT COUNT(*) AS n FROM artifacts WHERE job_id=? AND artifact_type='final_video'").get(jobId)).toEqual({ n: 0 });
    await stages(orch).runVideoRender(run);
    expect(getJob(jobId)!.status).toBe('COMPLETED');
  }, 120_000);

  it('completed lecture is not reparsed', async () => {
    const { orch, run, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(run);
    const fail = vi.spyOn(database, 'completeRun').mockImplementation(() => { throw new Error('crash before completion'); });
    try { await expect(stages(orch).runVideoRender(run)).rejects.toThrow('crash before completion'); }
    finally { fail.mockRestore(); }
    expect(getJob(jobId)!.status).toBe('VIDEO_RENDER');
    expect(readArtifactSelection(jobId, 'final_video')).toBeNull();
    expect(readArtifactSelection(jobId, 'scenes_manifest')).toBeNull();
    await stages(orch).runVideoRender(run);
    const completed = getJob(jobId)!;
    expect(completed.status).toBe('COMPLETED');
    expect(completed.outputPath).toBe(selectedFile(jobId, 'final_video').filePath);
    const manifest = selectedFile(jobId, 'scenes_manifest');
    expect(path.dirname(manifest.filePath)).toBe(path.dirname(completed.outputPath!));
    expect(path.dirname(completed.outputPath!)).not.toBe(path.join(process.env.OUTPUTS_DIR!, jobId));
    const scenes = JSON.parse(fs.readFileSync(manifest.filePath, 'utf8'));
    for (const scene of scenes.scenes) expect(fs.existsSync(path.join(process.env.OUTPUTS_DIR!, scene.thumbUrl.replace('/outputs/', '')))).toBe(true);
    const bytes = fs.readFileSync(completed.outputPath!);
    await orch.processJob(jobId);
    expect(getJob(jobId)).toEqual(completed);
    expect(fs.readFileSync(completed.outputPath!)).toEqual(bytes);
    expect(claimRun(jobId, run.generation, 'duplicate', Date.now()).status).toBe('terminal');
  }, 120_000);

  it('preserves a typed validation reporter failure through real guarded line decoding', async () => {
    const { run, jobId } = await mediaSetup();
    const shutdown = new AbortController();
    const reason = new OwnershipLostError('owner replaced during decode');
    const guards = new Set<string>();
    const host = createCommandHost({
      async registerGuard(guard) { guards.add(guard.guardId); },
      onWorkloadCleaned(guard) { guards.delete(guard.guardId); },
    });
    const orch = new ProcessingOrchestrator({ generator: generator().gen, tts: fixtureTts(), commandHost: host, operationEvents() {} });
    const write = database.updateRunProgress;
    let activeAtFailure = 0;
    const progress = vi.spyOn(database, 'updateRunProgress').mockImplementation((owner, stage, percent, step) => {
      if (step.startsWith('Validating video —')) {
        activeAtFailure = guards.size;
        queueMicrotask(() => shutdown.abort(new ShutdownError()));
        throw reason;
      }
      return write(owner, stage, percent, step);
    });
    try {
      await expect(orch.processRun({ ...run, signal: shutdown.signal })).rejects.toBe(reason);
      expect(shutdown.signal.aborted).toBe(true);
      expect(activeAtFailure).toBe(1);
      expect(guards.size).toBe(0);
    } finally { progress.mockRestore(); await host.drain(); }
    expect(getJob(jobId)?.outputPath).toBeUndefined();
    expect(readArtifactSelection(jobId, 'final_video')).toBeNull();
  });

  it('cannot select a package after ownership is taken over during final assembly', async () => {
    const { orch, run, jobId } = await mediaSetup();
    await stages(orch).runAudioSynthesis(run);
    const finish = database.completeRun;
    const fault = vi.spyOn(database, 'completeRun').mockImplementation((oldRun, pkg) => {
      takeover(oldRun);
      return finish(oldRun, pkg);
    });
    try { await expect(stages(orch).runVideoRender(run)).rejects.toThrow(/ownership/i); }
    finally { fault.mockRestore(); }
    expect(getJob(jobId)!.outputPath).toBeUndefined();
    expect(readArtifactSelection(jobId, 'final_video')).toBeNull();
    expect(readArtifactSelection(jobId, 'scenes_manifest')).toBeNull();
  }, 120_000);
});


describe('worker-facing orchestrator errors', () => {
  it('types malformed transcripts as deterministic input failures', async () => {
    const { orch, run, jobId } = await setup(generator().gen, true);
    fs.writeFileSync(getJob(jobId)!.transcriptPath!, 'plain prose without timestamps');
    await expect(orch.processRun(run)).rejects.toBeInstanceOf(InputError);
  });
  it('types missing Gemini configuration as deterministic configuration failure', async () => {
    const { run } = await setup(generator().gen);
    const oldKey = process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try { await expect(new ProcessingOrchestrator().processRun(run)).rejects.toBeInstanceOf(ConfigurationError); }
    finally { if (oldKey !== undefined) process.env.GOOGLE_API_KEY = oldKey; }
  });
  it('stops before processing when the worker abort signal is set', async () => {
    const { orch, run, jobId } = await setup(generator().gen);
    const reason = new ShutdownError();
    const controller = new AbortController(); controller.abort(reason);
    await expect(orch.processRun({ ...run, signal: controller.signal })).rejects.toBe(reason);
    expect(getJob(jobId)?.status).toBe('QUEUED');
  });
});

describe('terminal transaction timing', () => {
  it.each(['committed', 'expired before entry', 'rollback', 'member lease expiry'] as const)('%s preserves the SQLite outcome', async mode => {
    const { run, jobId } = await setup(generator().gen);
    const db = getDatabase();
    const events: OperationEvent[] = [];
    const realNow = performance.now.bind(performance);
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + elapsed);
    const realWallTime = Date.now.bind(Date);
    let wallOffset = 0;
    const wall = vi.spyOn(Date, 'now').mockImplementation(() => realWallTime() + wallOffset);
    db.function('advance_completion_clock', () => {
      if (mode === 'member lease expiry') wallOffset = 90_001;
      else elapsed = 50;
      return 0;
    });
    db.exec(`CREATE TEMP TRIGGER cross_completion_boundary AFTER INSERT ON selected_artifacts
      WHEN NEW.logical_key='final_video' BEGIN
      SELECT advance_completion_clock();
      ${mode === 'rollback' ? "SELECT RAISE(ABORT, 'forced rollback');" : ''} END`);
    const orch = new ProcessingOrchestrator({ tts: fixtureTts(), generator: generator().gen,
      operationLimits: { 'db-completion': 20 },
      operationEvents(event) {
        if (event.operation !== 'db-completion') return;
        events.push(event);
        if (event.phase === 'start' && mode === 'expired before entry') elapsed = 50;
      },
    });
    const complete = vi.spyOn(database, 'completeRun');
    try {
      const result = orch.processRun(run);
      if (mode === 'committed') await result;
      if (mode === 'expired before entry') await expect(result).rejects.toBeInstanceOf(OperationTimeoutError);
      if (mode === 'rollback') await expect(result).rejects.toThrow('Processing failed.');
      if (mode === 'member lease expiry') await expect(result).rejects.toBeInstanceOf(OwnershipLostError);
      const outcome = { committed: 'success', 'expired before entry': 'timeout', rollback: 'error', 'member lease expiry': 'ownership-lost' }[mode];
      expect(events.map(e => [e.phase, e.outcome])).toEqual([['start', undefined], ['end', outcome]]);
      expect(complete).toHaveBeenCalledTimes(mode === 'expired before entry' ? 0 : 1);
      const selected = db.prepare("SELECT logical_key FROM selected_artifacts WHERE job_id=? AND (logical_key IN ('final_video','scenes_manifest','qa_digest') OR logical_key LIKE 'output_%') ORDER BY logical_key").all(jobId);
      const audits = db.prepare("SELECT artifact_type AS logical_key FROM artifacts WHERE job_id=? AND (artifact_type IN ('final_video','scenes_manifest','qa_digest') OR artifact_type LIKE 'output_%') ORDER BY artifact_type").all(jobId);
      const keys = mode === 'committed' ? ['final_video','output_quiz','output_thumb/0','output_thumb/1','output_thumb/2','scenes_manifest'] : [];
      expect(selected).toEqual(keys.map(logical_key => ({ logical_key })));
      expect(audits).toEqual(selected);
      expect(getJob(jobId)?.status).toBe(mode === 'committed' ? 'COMPLETED' : 'VIDEO_RENDER');
      if (mode === 'committed') expect(events[1].durationMs).toBeGreaterThanOrEqual(50);
    } finally { db.exec('DROP TRIGGER cross_completion_boundary'); clock.mockRestore(); wall.mockRestore(); complete.mockRestore(); }
  });
});

it.each(['legacy TTS', 'package checkpoint'] as const)('joins the %s file writer before stopping its claimed run', async kind => {
  const { run, jobId } = await setup(generator().gen);
  const controller = new AbortController();
  const stop = new ShutdownError();
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  let checkpointSignal: AbortSignal | undefined;
  async function writer(file: string) {
    enter();
    await gate;
    await fs.promises.writeFile(file, 'local writer finished');
    order.push('file closed');
  }
  const orch = new ProcessingOrchestrator({ generator: generator().gen, operationEvents() {},
    tts: kind === 'legacy TTS' ? { name: 'gated', async synthesize(_text, file) { await writer(file); } } : fixtureTts(),
    checkpoint: async (key, file, child) => {
      if (kind === 'package checkpoint' && key === 'package_video') {
        checkpointSignal = child?.signal;
        await writer(file + '.marker');
      }
    },
  });
  const result = orch.processRun({ ...run, signal: controller.signal }).catch(error => { order.push('run settled'); return error; });
  try {
    await Promise.race([entered, result]);
    controller.abort(stop);
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);
    if (kind === 'package checkpoint') expect(checkpointSignal?.reason).toBe(stop);
  } finally { release(); await result; }
  expect(await result).toBe(stop);
  expect(order).toEqual(['file closed','run settled']);
  expect(readArtifactSelection(jobId, kind === 'legacy TTS' ? 'audio/0' : 'final_video')).toBeNull();
});
