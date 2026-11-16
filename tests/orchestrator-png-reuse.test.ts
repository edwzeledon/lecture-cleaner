import { beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ProcessingOrchestrator, type OrchestratorDeps } from '@/lib/processing/orchestrator';
import { closeDatabase, initializeDatabase, getJob, markInputsReady, claimRun, readArtifactSelection, selectArtifact, getDatabase, type Run } from '@/lib/db';
import { ShutdownError, OwnershipLostError, OperationTimeoutError } from '@/lib/processing/errors';
import * as png from '@/lib/processing/png-validate';
import { fixturePdf, fixtureSilence } from './helpers/fixtures';
import { rgbPng } from './helpers/png-fixture';

const script = { scenes: [
  { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Sorting'], narration: 'Review sorting.' },
  { sectionTitle: 'Sorting', kind: 'analogy', slideTitle: 'Card piles', slideBullets: ['Merge piles'], imagePrompt: 'Two card piles', narration: 'Combine sorted piles.' },
  { sectionTitle: 'Sorting', originalSlide: 1, narration: 'Remember merging.' },
  { sectionTitle: 'Summary', slideTitle: 'Summary', slideBullets: ['Merge'], narration: 'Keep sorted halves.' },
], qa: [] };
const generator = { async generateJson() { throw Error('Unexpected model request'); }, async generateJsonWithDocument(prompt: string) {
  if (prompt.startsWith('Plan a review-video OUTLINE')) return { totalWords: 1000, rationale: 'One section.', sections: [{ title: 'Sorting', deckPages: [1, 1], priority: 1, wordAllocation: 1000 }] };
  if (prompt.includes('missingTopics')) return { missingTopics: [] };
  if (prompt.startsWith('Write ANALOGY')) return [];
  if (prompt.startsWith('Write ACTIVE-RECALL')) return { questions: [{ sectionTitle: 'Sorting', sceneIndex: 1, question: 'Merging?', choices: ['Combine', 'Swap', 'Split', 'Count'], correctIndex: 0, explanation: 'Combine sorted halves.' }] };
  return script;
} };
const padded = rgbPng(2, Buffer.from([0, 255, 1]));
function processor(checkpoint?: OrchestratorDeps['checkpoint']) {
  return new ProcessingOrchestrator({ generator, imageGenerator: { async generateImage() { return padded; } },
    tts: { name: 'png-reuse', async synthesize(_text, out) { fs.copyFileSync(fixtureSilence(), out); } }, checkpoint });
}
function selected(jobId: string, key: string) {
  const value = readArtifactSelection(jobId, key);
  if (value?.outcome !== 'available') throw Error('Missing ' + key);
  return value;
}
async function interrupted() {
  const reason = new ShutdownError();
  const orch = processor(async key => { if (key === 'package_video') throw reason; });
  const jobId = await orch.prepareJob({ slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) }, lectureContext: {} });
  const dispatch = markInputsReady(jobId, getJob(jobId)!);
  const claim = claimRun(jobId, dispatch.generation, 'png-first', Date.now());
  if (claim.status !== 'claimed') throw Error('Claim failed');
  await expect(orch.processRun(claim.run)).rejects.toBe(reason);
  return { jobId, run: claim.run };
}
function oldSelection(run: Run, key: string, bytes: Buffer) {
  const previous = selected(run.jobId, key), filePath = path.join(path.dirname(previous.filePath), `old-${randomUUID()}.png`);
  fs.writeFileSync(filePath, bytes);
  const artifact = { ...previous, filePath, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  expect(selectArtifact(run, artifact)).toBe(true);
  return artifact;
}
beforeAll(() => { closeDatabase(); initializeDatabase(); });
it('repairs CRC-valid old matching PNG selections through interrupted-job completion while retaining valid unchanged selections and immutable orphans', async () => {
  const { jobId, run: first } = await interrupted();
  expect(fs.readFileSync(selected(jobId, 'slide/1').filePath)).toEqual(padded);
  expect(getJob(jobId)?.warnings?.some(w => w.includes('illustration failed'))).not.toBe(true);
  const bad = rgbPng(1), keys = ['generated_slide_0', 'slide/1', 'slide/2', 'thumb/0'];
  const old = keys.map(key => oldSelection(first, key, bad));
  const validPaddedThumb = oldSelection(first, 'thumb/1', padded);
  const stableKeys = ['script', 'quiz', 'audio/0', 'clip/0', 'thumb/2'];
  const stable = stableKeys.map(key => selected(jobId, key));
  getDatabase().prepare('UPDATE jobs SET lease_until_ms=0 WHERE id=?').run(jobId);
  const claim = claimRun(jobId, first.generation, 'png-replacement', Date.now());
  if (claim.status !== 'claimed') throw Error('Replacement claim failed');
  await processor().processRun(claim.run);
  expect(getJob(jobId)?.status).toBe('COMPLETED');
  for (const [index, key] of keys.entries()) {
    const repaired = selected(jobId, key);
    expect(repaired.filePath, key).not.toBe(old[index].filePath);
    expect(() => png.validatePng(repaired.filePath)).not.toThrow();
    expect(fs.readFileSync(old[index].filePath)).toEqual(bad);
    expect(repaired.producerToken).toBe(claim.run.token);
  }
  expect(stableKeys.map(key => selected(jobId, key))).toEqual(stable);
  expect(selected(jobId, 'thumb/1')).toEqual(validPaddedThumb);
  expect(fs.readFileSync(selected(jobId, 'output_thumb/1').filePath)).toEqual(padded);
  const completed = getJob(jobId), outputs = selected(jobId, 'output_thumb/1');
  await processor().processJob(jobId);
  expect(getJob(jobId)).toEqual(completed); expect(selected(jobId, 'output_thumb/1')).toEqual(outputs);
}, 120_000);

describe('PNG reuse interruption precedence', () => {
  let state: Awaited<ReturnType<typeof interrupted>>;
  beforeAll(async () => { state = await interrupted(); }, 120_000);
  for (const key of ['generated_slide_0', 'slide/1', 'slide/2', 'thumb/0']) {
    it.each([new ShutdownError(), new OwnershipLostError(), new OperationTimeoutError('integrity')])(`preserves canonical %j at ${key} without replacing a selection`, async reason => {
      const before = selected(state.jobId, key), original = png.validatePng;
      const validation = vi.spyOn(png, 'validatePng').mockImplementation(file => { if (file === before.filePath) throw reason; return original(file); });
      try {
        await expect(processor().processRun(state.run)).rejects.toBe(reason);
        expect(selected(state.jobId, key)).toEqual(before);
        expect(getJob(state.jobId)?.outputPath).toBeUndefined();
      } finally { validation.mockRestore(); }
    });
  }
});
