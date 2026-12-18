import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/jobs/[id]/route';
import { ShutdownError } from '@/lib/processing/errors';
import { createCommandHost } from '@/lib/processing/command-host';
import * as db from '@/lib/db';
import type { OperationEvent } from '@/lib/processing/operation';
import { ProcessingOrchestrator } from '@/lib/processing/orchestrator';
import { fixturePdf, fixtureSilence } from './helpers/fixtures';

it('records bounded operations, attempt identity, reuse and precompletion substeps', async () => {
  const events: OperationEvent[] = [];
  const canary = 'private-lecture-key-example';
  const finalizationSteps: string[] = [];
  const progress = db.updateRunProgress;
  const spy = vi.spyOn(db, 'updateRunProgress').mockImplementation((run, stage, percent, step) => {
    if (['Stitching video', 'Adding chapters', 'Validating video', 'Publishing output'].includes(step)) finalizationSteps.push(step);
    expect(db.getJob(run.jobId)?.outputPath).toBeUndefined();
    expect(percent).toBeLessThan(100);
    return progress(run, stage, percent, step);
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let monotonicMs = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++monotonicMs);

  let fail = true;
  const host = createCommandHost();
  const commands = vi.spyOn(host, 'run');
  let jobId = '';
  let published: unknown;
  const orch = new ProcessingOrchestrator({
    commandHost: host,
    checkpoint: async key => {
      if (key !== 'final_package') return;
      const response = await GET(new NextRequest('http://localhost'), { params: Promise.resolve({ id: jobId }) });
      published = await response.json();
    },
    operationEvents: event => { events.push(event); if (event.operation === 'db-completion') throw Error(canary); },
    generator: {
      async generateJson() { throw Error('unexpected text request'); },
      async generateJsonWithDocument(prompt) {
        if (prompt.startsWith('Plan a review-video OUTLINE')) return { totalWords: 1000, rationale: 'Review', sections: [{ title: 'Body', priority: 1, deckPages: [1, 1], wordAllocation: 1000 }] };
        if (prompt.startsWith('Write ANALOGY')) return [{sectionTitle: 'Body', title: 'Example', bullets: ['Example'], narration: Array(30).fill(canary).join(' '), imagePrompt: canary}];
        if (prompt.startsWith('Write ACTIVE-RECALL')) throw Error(canary);
        if (prompt.includes('missingTopics')) return { missingTopics: [] };
        return { scenes: [{ sectionTitle: 'Intro', slideTitle: 'Intro', narration: canary }, { sectionTitle: 'Body', originalSlide: 1, narration: canary }, { sectionTitle: 'End', slideTitle: 'End', narration: canary }], qa: [] };
      },
    }, imageGenerator: { async generateImage() { throw Error(canary); } },
    tts: { name: 'test', async synthesize(_text, out) { if (fail) { fail = false; throw Error(canary); } fs.copyFileSync(fixtureSilence(), out); } },
  });
  try {
    const id = await orch.prepareJob({ slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) }, lectureContext: {} });
    jobId = id;
    const dispatch = db.markInputsReady(id, { slidesPath: db.getJob(id)!.slidesPath });
    const claim = db.claimRun(id, dispatch.generation, 'owner', Date.now());
    if (claim.status !== 'claimed') throw Error('claim failed');
    await orch.processRun({ ...claim.run, attempt: 2 });
    expect(commands.mock.calls.length).toBeGreaterThan(0);
    expect(commands.mock.calls.every(([, , ctx]) => ctx.identity.jobId === id && ctx.identity.attempt === 2)).toBe(true);
    expect(finalizationSteps).toEqual(['Stitching video', 'Adding chapters', 'Validating video', 'Publishing output']);
    expect(published).toMatchObject({ outputUrl: null, qaDigestUrl: null, scenesUrl: null, quizUrl: null });
    expect(db.getJob(id)?.status).toBe('COMPLETED');
    for (const name of ['model','image','tts','pdf','slide-render','scene-render','probe','decode','integrity','stitch','chapters','final-validation','publication','db-completion']) {
      const spans = events.filter(event => event.operation === name && event.phase === 'start');
      expect(spans.length, name).toBeGreaterThan(0);
      for (const start of spans) expect(events).toContainEqual(expect.objectContaining({ operationId: start.operationId, phase: 'end', attempt: 2, generation: 1, jobId: id }));
    }
    expect(events.some(e => e.operation === 'integrity' && e.reuse === 'reused' && e.outcome === 'success')).toBe(true);
    const retries = events.filter(e => e.operation === 'tts' && e.scene === 0 && e.phase === 'end');
    expect(retries).toContainEqual(expect.objectContaining({ attempt: 2, outcome: 'error' }));
    expect(retries).toContainEqual(expect.objectContaining({ attempt: 2, outcome: 'success' }));
    expect(db.getJob(id)?.warnings?.some(w => w.includes('Analogy illustration failed'))).toBe(true);
    expect(JSON.stringify([events, log.mock.calls, warn.mock.calls, db.getJob(id)?.warnings])).not.toContain(canary);
  } finally { spy.mockRestore(); log.mockRestore(); warn.mockRestore(); clock.mockRestore(); await host.drain(); }
}, 120_000);

it('keeps failed provider details out of the worker error', async () => {
  const canary = 'credential-bearing-provider-response';
  const orch = new ProcessingOrchestrator({ generator: {
    async generateJson() { throw Error(canary); },
    async generateJsonWithDocument() { throw new Error(canary, { cause: canary }); },
  }, operationEvents() {} });
  const id = await orch.prepareJob({ slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) }, lectureContext: {} });
  const dispatch = db.markInputsReady(id, { slidesPath: db.getJob(id)!.slidesPath });
  const claim = db.claimRun(id, dispatch.generation, 'owner', Date.now());
  if (claim.status !== 'claimed') throw Error('claim failed');
  await expect(orch.processRun(claim.run)).rejects.toThrow('Processing failed. Check inputs and local dependencies.');
  expect(JSON.stringify(db.toPublicJob(db.getJob(id)!))).not.toContain(canary);
  expect(db.readArtifactSelection(id, 'script')).toBeNull();
});

it('joins registered local cleanup before a claimed run reports interruption', async () => {
  const stopped = new ShutdownError();
  const controller = new AbortController();
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const orch = new ProcessingOrchestrator({ generator: {
    async generateJson() { throw Error('unexpected'); },
    async generateJsonWithDocument(_prompt, _pdf, ctx) {
      ctx!.scope.track(cleanup);
      entered();
      return new Promise<never>(() => {});
    },
  }, operationEvents() {} });
  const id = await orch.prepareJob({ slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) }, lectureContext: {} });
  const dispatch = db.markInputsReady(id, { slidesPath: db.getJob(id)!.slidesPath });
  const claim = db.claimRun(id, dispatch.generation, 'owner', Date.now());
  if (claim.status !== 'claimed') throw Error('claim failed');
  let settled = false;
  const result = orch.processRun({ ...claim.run, signal: controller.signal }).catch(error => { settled = true; return error; });
  try {
    await Promise.race([started, result]);
    controller.abort(stopped);
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally { release(); }
  expect(await result).toBe(stopped);
  expect(db.readArtifactSelection(id, 'script')).toBeNull();
});
