import fs from 'fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ProcessingOrchestrator } from '@/lib/processing/orchestrator';
import { claimRun, closeDatabase, getDatabase, getJob, getSegmentCount, initializeDatabase, markInputsReady, readArtifactSelection, releaseRun, updateRunProgress, type Run } from '@/lib/db';
import type { JsonGenerator } from '@/lib/gemini';
import { fixturePdf } from './helpers/fixtures';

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
};
function stages(orch: ProcessingOrchestrator) { return orch as unknown as Stages; }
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

  it('renews the compatibility claim through a long run and records failure', async () => {
    const { orch, run, jobId } = await setup(generator().gen);
    releaseRun(run);
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.spyOn(orch, 'processRun').mockImplementation(async claimed => {
        await new Promise(resolve => setTimeout(resolve, 105_000));
        expect(updateRunProgress(claimed, 'SCRIPT_GENERATION', 30, 'Still running')).toBe(true);
        throw new Error('simulated failure');
      });
      const processing = orch.processJob(jobId);
      await vi.advanceTimersByTimeAsync(105_000);
      await processing;
      expect(getJob(jobId)?.status).toBe('FAILED');
      expect(getJob(jobId)?.errorMessage).toBe('simulated failure');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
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
