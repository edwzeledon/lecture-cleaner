import { describe, it, expect } from 'vitest';
import { generateReviewScript, countNarrationWords, filterDuplicateScenes, formatTranscript } from '@/lib/script/generate';
import { validateReviewScript, validateReviewScenes } from '@/lib/script/schema';
import { WORD_BUDGET } from '@/lib/gemini/prompts';
import { JsonGenerator } from '@/lib/gemini';
import { Scene } from '@/lib/types';

const PAGES = 5;
const PDF = Buffer.from('%PDF-fake'); // never parsed by fakes

const REVIEW_SCRIPT = {
  scenes: [
    { originalSlide: 2, narration: 'This architecture diagram shows the three layers.', sourceStart: 10, sourceEnd: 60 },
    { slideTitle: 'Key Definitions', slideBullets: ['latency', 'throughput'], narration: 'Latency is delay; throughput is volume per second.', sourceStart: 60, sourceEnd: 120 },
  ],
  qa: [{ question: 'Is latency the same as lag?', answer: 'Colloquially yes.', timestamp: 90 }],
};

interface FakeOpts {
  missing?: object[];
  repairScenes?: object[];
  script?: object;
  compressed?: object;
}

function fake(opts: FakeOpts = {}): JsonGenerator & { calls: { kind: 'doc' | 'text'; prompt: string }[] } {
  const calls: { kind: 'doc' | 'text'; prompt: string }[] = [];
  return {
    calls,
    async generateJson(prompt: string) {
      calls.push({ kind: 'text', prompt });
      if (prompt.startsWith('Rewrite the following review script')) return opts.compressed ?? opts.script ?? REVIEW_SCRIPT;
      throw new Error(`unexpected text call: ${prompt.slice(0, 60)}`);
    },
    async generateJsonWithDocument(prompt: string) {
      calls.push({ kind: 'doc', prompt });
      if (prompt.startsWith('The review script is missing')) return { scenes: opts.repairScenes ?? [] };
      if (prompt.includes('missingTopics')) return { missingTopics: opts.missing ?? [] };
      return opts.script ?? REVIEW_SCRIPT;
    },
  };
}

const INPUTS = {
  context: { audienceLevel: 'undergraduate' as const },
  deckPdf: PDF,
  pageCount: PAGES,
  segments: [
    { speaker: 'Professor', start: 0, end: 120, text: 'Layers, latency, throughput.' },
  ],
  notesText: null,
};

describe('validateReviewScript', () => {
  it('accepts originalSlide scenes and generated-spec scenes', () => {
    const script = validateReviewScript(REVIEW_SCRIPT, PAGES);
    expect(script.scenes).toHaveLength(2);
    expect(script.scenes[0].originalSlide).toBe(2);
    expect(script.scenes[1].slideTitle).toBe('Key Definitions');
  });

  it('rejects originalSlide outside 1..pageCount', () => {
    const bad = { scenes: [{ originalSlide: 9, narration: 'x', }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/originalSlide/i);
  });

  it('rejects a scene with neither originalSlide nor slideTitle', () => {
    const bad = { scenes: [{ narration: 'floating narration' }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/slideTitle|originalSlide/i);
  });

  it('rejects sourceEnd < sourceStart when both present', () => {
    const bad = { scenes: [{ originalSlide: 1, narration: 'x', sourceStart: 50, sourceEnd: 10 }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/sourceEnd/i);
  });

  it('defaults qa to [] when missing', () => {
    const script = validateReviewScript({ scenes: [{ originalSlide: 1, narration: 'x' }] }, PAGES);
    expect(script.qa).toEqual([]);
  });
});

describe('generateReviewScript', () => {
  it('returns the validated script and no warnings on the happy path', async () => {
    const gen = fake();
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(2);
    expect(warnings).toEqual([]);
    // main call + audit call, both with the document; no compression, no repair
    expect(gen.calls.map((c) => c.kind)).toEqual(['doc', 'doc']);
  });

  it('drops qa when no transcript was provided', async () => {
    const gen = fake();
    const { script } = await generateReviewScript(gen, { ...INPUTS, segments: null });
    expect(script.qa).toEqual([]);
  });

  it('runs one compression retry when over budget, then warns if still over', async () => {
    const longNarration = Array(WORD_BUDGET + 200).fill('word').join(' ');
    const overBudget = { scenes: [{ originalSlide: 1, narration: longNarration }], qa: [] };
    const gen = fake({ script: overBudget, compressed: overBudget });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(gen.calls.filter((c) => c.kind === 'text')).toHaveLength(1); // exactly one compression call
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toMatch(/budget/i);
    expect(countNarrationWords(script.scenes)).toBeGreaterThan(WORD_BUDGET); // never truncated
  });

  it('accepts the compressed script when it fits the budget', async () => {
    const longNarration = Array(WORD_BUDGET + 200).fill('word').join(' ');
    const overBudget = { scenes: [{ originalSlide: 1, narration: longNarration }], qa: [] };
    const fits = { scenes: [{ originalSlide: 1, narration: 'short version' }], qa: [] };
    const gen = fake({ script: overBudget, compressed: fits });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(countNarrationWords(script.scenes)).toBeLessThanOrEqual(WORD_BUDGET);
    expect(warnings).toEqual([]);
  });

  it('repairs missing topics through the dedup filter', async () => {
    const gen = fake({
      missing: [{ topic: 'caching' }],
      repairScenes: [{ slideTitle: 'Caching', slideBullets: ['hit', 'miss'], narration: 'Caching stores hot data close to the consumer.' }],
    });
    const { script } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(3);
    expect(script.scenes.some((s) => s.narration.includes('Caching'))).toBe(true);
  });

  it('drops repair scenes that duplicate existing narration', async () => {
    const gen = fake({
      missing: [{ topic: 'latency again' }],
      repairScenes: [{ slideTitle: 'Latency', narration: 'Latency is delay; throughput is volume per second.' }],
    });
    const { script } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(2); // duplicate dropped
  });

  it('keeps the uncompressed script when the compression response is malformed', async () => {
    const longNarration = Array(WORD_BUDGET + 200).fill('word').join(' ');
    const overBudget = { scenes: [{ originalSlide: 1, narration: longNarration }], qa: [] };
    const preScript = validateReviewScript(overBudget, PAGES);
    const gen = fake({ script: overBudget, compressed: { scenes: [{ narration: 42 }] } });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script).toEqual(preScript);
    expect(warnings).toContain('Compression response was invalid — keeping the uncompressed script.');
  });

  it('skips coverage repair when the audit response is malformed', async () => {
    const preScript = validateReviewScript(REVIEW_SCRIPT, PAGES);
    const gen = fake({ missing: [{ topic: 42 }] });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script).toEqual(preScript);
    expect(warnings).toContain('Coverage audit response was invalid — skipping coverage repair.');
  });

  it('keeps the script unchanged when the repair response is malformed', async () => {
    const preScript = validateReviewScript(REVIEW_SCRIPT, PAGES);
    const gen = fake({
      missing: [{ topic: 'caching' }],
      repairScenes: [{ narration: 42 }],
    });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script).toEqual(preScript);
    expect(warnings).toContain('Coverage repair response was invalid — no repair scenes added.');
  });
});

describe('filterDuplicateScenes with optional source ranges', () => {
  const existing: Scene = { originalSlide: 1, narration: 'Latency is the delay before data arrives.' };

  it('uses text similarity when ranges are absent', () => {
    const dup: Scene = { slideTitle: 'L', narration: 'Latency is the delay before the data arrives.' };
    expect(filterDuplicateScenes([existing], [dup])).toHaveLength(0);
  });

  it('keeps textually distinct scenes when ranges are absent', () => {
    const fresh: Scene = { slideTitle: 'T', narration: 'Throughput measures completed operations per unit time.' };
    expect(filterDuplicateScenes([existing], [fresh])).toHaveLength(1);
  });

  it('never range-matches when either scene lacks a range (kept-side boundary)', () => {
    const ranged: Scene = { originalSlide: 2, narration: 'Completely different words entirely.', sourceStart: 0, sourceEnd: 100 };
    expect(filterDuplicateScenes([existing], [ranged])).toHaveLength(1);
  });

  it('keeps a scene whose range overlap is below 50% of the shorter range', () => {
    const existing: Scene = { originalSlide: 1, narration: 'Alpha beta gamma delta.', sourceStart: 0, sourceEnd: 100 };
    const candidate: Scene = { slideTitle: 'X', narration: 'Totally different words here entirely.', sourceStart: 80, sourceEnd: 130 };
    // overlap = 20s; shorter range = 50s → 40% < threshold → kept
    expect(filterDuplicateScenes([existing], [candidate])).toHaveLength(1);
  });

  it('keeps a scene with similarity below the 0.6 threshold', () => {
    const existing: Scene = { originalSlide: 1, narration: 'Bubble sort compares adjacent elements and swaps them.' };
    const candidate: Scene = { slideTitle: 'X', narration: 'Merge sort splits arrays and combines sorted halves recursively.' };
    expect(filterDuplicateScenes([existing], [candidate])).toHaveLength(1);
  });
});

describe('formatTranscript', () => {
  it('renders [start-end] Speaker: text lines', () => {
    const text = formatTranscript([
      { speaker: 'Professor', start: 0, end: 40, text: 'Bubble sort compares adjacent elements.' },
      { speaker: 'Student', start: 40, end: 45, text: 'Is it fast?' },
    ]);
    expect(text).toContain('[0.0-40.0] Professor: Bubble sort');
    expect(text.split('\n')).toHaveLength(2);
  });
});
