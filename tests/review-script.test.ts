import { ShutdownError, OwnershipLostError, OperationTimeoutError } from '@/lib/processing/errors';
import { createOperationContext } from '@/lib/processing/operation';
import { describe, it, expect } from 'vitest';
import {
  generateReviewScript, generateFinalReviewScript, generateReviewQuiz, countNarrationWords, filterDuplicateScenes, formatTranscript, insertRepairScenes,
  insertAnalogyScenes, trimToTarget,
} from '@/lib/script/generate';
import {
  validateReviewScript, validateReviewScenes, validateOutline, Outline,
} from '@/lib/script/schema';
import { BUDGET_RANGE, buildQuizPrompt, buildAnalogyPrompt, ANALOGY_JSON_SCHEMA, ANALOGY_IMAGE_STYLE } from '@/lib/gemini/prompts';
import { JsonGenerator } from '@/lib/gemini';
import { Scene, AnalogyProposal } from '@/lib/types';

const PAGES = 5;
const PDF = Buffer.from('%PDF-fake');

const OUTLINE = {
  totalWords: 1200,
  rationale: 'Two dense sections with worked examples; latency definitions are exam-critical.',
  sections: [
    { title: 'Layers', deckPages: [1, 3], priority: 1, wordAllocation: 700 },
    { title: 'Performance', deckPages: [4, 5], priority: 2, wordAllocation: 500 },
  ],
};

const REVIEW_SCRIPT = {
  scenes: [
    { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Layers', 'Performance'], narration: 'This review covers the system layers, then latency and throughput.' },
    { sectionTitle: 'Layers', originalSlide: 2, narration: 'This architecture diagram shows the three layers.', sourceStart: 10, sourceEnd: 60 },
    { sectionTitle: 'Performance', slideTitle: 'Key Definitions', slideBullets: ['latency', 'throughput'], narration: 'Latency is delay; throughput is volume per second.', sourceStart: 60, sourceEnd: 120 },
    { sectionTitle: 'Key takeaways', slideTitle: 'If you remember nothing else', slideBullets: ['Latency = delay'], narration: 'Remember: latency is delay and throughput is rate.' },
  ],
  qa: [{ question: 'Is latency the same as lag?', answer: 'Colloquially yes.', timestamp: 90 }],
};

// Valid against REVIEW_SCRIPT: scene 1 is 'Layers', scene 2 is 'Performance'.
const QUIZ = {
  questions: [
    {
      sectionTitle: 'Performance',
      sceneIndex: 2,
      question: 'Which metric counts completed work per second?',
      choices: ['Latency', 'Throughput', 'Jitter', 'Hop count'],
      correctIndex: 1,
      explanation: 'Throughput measures volume per second, while latency measures delay.',
    },
    {
      sectionTitle: 'Layers',
      sceneIndex: 1,
      question: 'How many layers does the architecture diagram show?',
      choices: ['One', 'Two', 'Three', 'Four'],
      correctIndex: 2,
      explanation: 'The diagram is organised into exactly three layers.',
    },
  ],
};

interface FakeOpts {
  missing?: object[];
  repairScenes?: object[];
  script?: object;
  outline?: object;
  quiz?: object;
  quizThrows?: boolean;
  analogies?: object[];
  analogiesThrows?: boolean;
}

interface FakeCall {
  kind: 'doc' | 'text';
  prompt: string;
  /** The deck PDF handed to the call, when it was a document call. */
  doc?: Buffer;
}

function fake(opts: FakeOpts = {}): JsonGenerator & { calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  return {
    calls,
    async generateJson(prompt: string) {
      calls.push({ kind: 'text', prompt });
      throw new Error(`unexpected text call: ${prompt.slice(0, 60)}`);
    },
    async generateJsonWithDocument(prompt: string, pdf: Buffer) {
      calls.push({ kind: 'doc', prompt, doc: pdf });
      if (prompt.startsWith('The review script is missing')) return { scenes: opts.repairScenes ?? [] };
      if (prompt.includes('missingTopics')) return { missingTopics: opts.missing ?? [] };
      if (prompt.startsWith('Plan a review-video OUTLINE')) return opts.outline ?? OUTLINE;
      if (prompt.startsWith('Write ANALOGY')) {
        if (opts.analogiesThrows) throw new Error('analogy call failed');
        return opts.analogies ?? [];
      }
      if (prompt.startsWith('Write ACTIVE-RECALL')) {
        if (opts.quizThrows) throw new Error('quiz call failed');
        return opts.quiz ?? QUIZ;
      }
      return opts.script ?? REVIEW_SCRIPT;
    },
  };
}

const QUIZ_FAILED_WARNING = 'Quiz generation failed — the review ships without checkpoint questions.';
const QUIZ_EMPTY_WARNING = 'Quiz generation produced no usable questions — the review ships without checkpoints.';
// fake()'s default analogy route returns [] (0 usable) unless a test overrides `analogies`,
// so every generateReviewScript run that doesn't supply analogies carries this warning too.
const ANALOGY_EMPTY_WARNING =
  'Analogy generation produced no usable analogies — the review ships without analogy scenes.';
const ANALOGY_FAILED_WARNING = 'Analogy generation failed — the review ships without analogy scenes.';

const INPUTS = {
  context: { audienceLevel: 'undergraduate' as const },
  deckPdf: PDF,
  pageCount: PAGES,
  segments: [{ speaker: 'Professor', start: 0, end: 120, text: 'Layers, latency, throughput.' }],
  notesText: null,
  mode: 'standard' as const,
};

describe('independent script and quiz generation', () => {
  it('finishes the script without requesting the quiz', async () => {
    const generator = fake();
    const result = await generateFinalReviewScript(generator, INPUTS);
    expect(result.script.scenes).toHaveLength(4);
    expect(generator.calls.some(call => call.prompt.startsWith('Write ACTIVE-RECALL'))).toBe(false);
  });

  it('validates quiz questions independently and preserves warnings', async () => {
    const script = validateReviewScript(REVIEW_SCRIPT, PAGES);
    const valid = await generateReviewQuiz(fake(), script, PDF);
    expect(valid.quiz).toHaveLength(2);
    expect(valid.warning).toBeUndefined();
    const invalid = await generateReviewQuiz(fake({ quiz: { questions: [{ ...QUIZ.questions[0], sceneIndex: 99 }] } }), script, PDF);
    expect(invalid).toEqual({ quiz: null, warning: QUIZ_EMPTY_WARNING });
    const failed = await generateReviewQuiz(fake({ quizThrows: true }), script, PDF);
    expect(failed).toEqual({ quiz: null, warning: QUIZ_FAILED_WARNING });
  });
});

describe('validateReviewScript', () => {
  it('accepts originalSlide scenes and generated-spec scenes', () => {
    const script = validateReviewScript(REVIEW_SCRIPT, PAGES);
    expect(script.scenes).toHaveLength(4);
    expect(script.scenes[1].originalSlide).toBe(2);
    expect(script.scenes[2].slideTitle).toBe('Key Definitions');
  });

  it('rejects originalSlide outside 1..pageCount', () => {
    const bad = { scenes: [{ sectionTitle: 'A', slideTitle: 'T', narration: 'x' }, { sectionTitle: 'A', originalSlide: 9, narration: 'x' }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/originalSlide/i);
  });

  it('rejects a scene with neither originalSlide nor slideTitle', () => {
    const bad = { scenes: [{ sectionTitle: 'A', narration: 'floating narration' }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/slideTitle|originalSlide/i);
  });

  it('rejects sourceEnd < sourceStart when both present', () => {
    const bad = { scenes: [{ sectionTitle: 'A', slideTitle: 'T', narration: 'x', sourceStart: 50, sourceEnd: 10 }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/sourceEnd/i);
  });

  it('defaults qa to [] when missing', () => {
    const script = validateReviewScript({ scenes: [{ sectionTitle: 'A', slideTitle: 'T', narration: 'x' }] }, PAGES);
    expect(script.qa).toEqual([]);
  });

  it('rejects a scene without sectionTitle', () => {
    const bad = { scenes: [{ sectionTitle: 'A', slideTitle: 'T', narration: 'x' }, { originalSlide: 1, narration: 'y' }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/sectionTitle/i);
  });

  it('rejects non-contiguous sections', () => {
    const bad = {
      scenes: [
        { sectionTitle: 'A', slideTitle: 'T', narration: 'x' },
        { sectionTitle: 'B', slideTitle: 'T', narration: 'y' },
        { sectionTitle: 'A', slideTitle: 'T', narration: 'z' },
      ],
      qa: [],
    };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/contiguous/i);
  });

  it('rejects a script whose first or last scene is an original deck page', () => {
    const bad = { scenes: [{ sectionTitle: 'A', originalSlide: 1, narration: 'x' }], qa: [] };
    expect(() => validateReviewScript(bad, PAGES)).toThrow(/roadmap/i);
  });
});

describe('validateOutline', () => {
  it('accepts a valid outline', () => {
    const outline = validateOutline(OUTLINE, PAGES);
    expect(outline.sections).toHaveLength(2);
    expect(outline.sections[0].deckPages).toEqual([1, 3]);
  });

  it('throws when sections is empty', () => {
    expect(() => validateOutline({ sections: [] }, PAGES)).toThrow(/outline/i);
  });

  it('throws when a page range falls outside 1..pageCount', () => {
    const bad = { sections: [{ title: 'X', deckPages: [1, 99], priority: 1, wordAllocation: 100 }] };
    expect(() => validateOutline(bad, PAGES)).toThrow(/deckPages/i);
  });

  it('returns totalWords and rationale', () => {
    const outline = validateOutline(OUTLINE, PAGES);
    expect(outline.totalWords).toBe(1200);
    expect(outline.rationale).toMatch(/exam-critical/);
  });

  it('throws when totalWords is missing or non-numeric', () => {
    const { totalWords: _drop, ...noTotal } = OUTLINE;
    expect(() => validateOutline(noTotal, PAGES)).toThrow(/totalWords/i);
    expect(() => validateOutline({ ...OUTLINE, totalWords: 'lots' }, PAGES)).toThrow(/totalWords/i);
  });

  it('throws when totalWords is zero or negative', () => {
    expect(() => validateOutline({ ...OUTLINE, totalWords: 0 }, PAGES)).toThrow(/totalWords/i);
  });

  it('throws when rationale is missing or empty', () => {
    expect(() => validateOutline({ ...OUTLINE, rationale: '' }, PAGES)).toThrow(/rationale/i);
  });
});

describe('insertRepairScenes', () => {
  it('inserts repairs at the end of their section ordered by originalSlide (missing last)', () => {
    const scenes: Scene[] = [
      { sectionTitle: 'Overview', slideTitle: 'O', narration: 'a' },
      { sectionTitle: 'Layers', originalSlide: 1, narration: 'b' },
      { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: 'c' },
    ];
    const repairs: Scene[] = [
      { sectionTitle: 'Layers', slideTitle: 'R2', narration: 'no slide' },
      { sectionTitle: 'Layers', originalSlide: 3, narration: 'slide 3' },
    ];
    const result = insertRepairScenes(scenes, repairs);
    const narrations = result.map((s) => s.narration);
    // repairs land right after the last Layers scene, sorted by originalSlide (3 before missing)
    expect(narrations).toEqual(['a', 'b', 'slide 3', 'no slide', 'c']);
  });
});

describe('insertAnalogyScenes', () => {
  const baseScenes = (): Scene[] => [
    { sectionTitle: 'Overview', slideTitle: 'O', narration: 'roadmap' },
    { sectionTitle: 'Layers', originalSlide: 2, narration: 'layers scene' },
    { sectionTitle: 'Performance', slideTitle: 'Key Definitions', narration: 'perf scene' },
    { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: 'checklist' },
  ];

  function proposal(overrides: Partial<AnalogyProposal> = {}): AnalogyProposal {
    return {
      sectionTitle: 'Layers',
      title: 'The shared whiteboard',
      narration: 'analogy narration',
      bullets: ['whiteboard = cache line'],
      imagePrompt: 'A whiteboard shared by roommates.',
      ...overrides,
    };
  }

  it('inserts the analogy as the opening scene of its section', () => {
    const result = insertAnalogyScenes(baseScenes(), [proposal()]);
    expect(result.map((s) => s.narration)).toEqual([
      'roadmap', 'analogy narration', 'layers scene', 'perf scene', 'checklist',
    ]);
    const inserted = result[1];
    expect(inserted.kind).toBe('analogy');
    expect(inserted.slideTitle).toBe('The shared whiteboard');
    expect(inserted.slideBullets).toEqual(['whiteboard = cache line']);
    expect(inserted.sectionTitle).toBe('Layers');
    expect(inserted.imagePrompt).toBe('A whiteboard shared by roommates.');
    expect(inserted.originalSlide).toBeUndefined();
  });

  it('inserts analogies for multiple sections, each as its own opener', () => {
    const result = insertAnalogyScenes(baseScenes(), [
      proposal({ sectionTitle: 'Layers', title: 'Layers analogy' }),
      proposal({ sectionTitle: 'Performance', title: 'Performance analogy' }),
    ]);
    expect(result.map((s) => s.slideTitle ?? s.narration)).toEqual([
      'O', 'Layers analogy', 'layers scene', 'Performance analogy', 'Key Definitions', 'K',
    ]);
  });

  it('skips a proposal whose section is not found, silently', () => {
    const result = insertAnalogyScenes(baseScenes(), [proposal({ sectionTitle: 'Nonexistent' })]);
    expect(result).toHaveLength(baseScenes().length);
    expect(result.every((s) => s.kind !== 'analogy')).toBe(true);
  });

  it('returns the same scene content when there are no proposals', () => {
    const result = insertAnalogyScenes(baseScenes(), []);
    expect(result).toEqual(baseScenes());
  });

  it('result passes validateReviewScenes and validateReviewScript', () => {
    const spliced = insertAnalogyScenes(baseScenes(), [
      proposal({ sectionTitle: 'Layers' }),
      proposal({ sectionTitle: 'Performance', title: 'Perf analogy' }),
    ]);
    expect(() => validateReviewScenes(spliced, PAGES)).not.toThrow();
    expect(() => validateReviewScript({ scenes: spliced, qa: [] }, PAGES)).not.toThrow();
    const validated = validateReviewScript({ scenes: spliced, qa: [] }, PAGES);
    expect(validated.scenes[1].kind).toBe('analogy');
    expect(validated.scenes[1].imagePrompt).toBe('A whiteboard shared by roommates.');
  });
});

describe('generateReviewScript', () => {
  it('returns the validated script and target on the happy path (fake analogy route returns none)', async () => {
    const gen = fake();
    const { script, warnings, targetWords, targetRationale } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(4);
    expect(script.scenes[1].originalSlide).toBe(2);
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING]);
    expect(targetWords).toBe(1200); // outline proposal, in the standard range → unclamped
    expect(targetRationale).toMatch(/exam-critical/);
    // outline, script, audit, analogy, quiz — all doc calls; compression no longer exists
    expect(gen.calls.map((c) => c.kind)).toEqual(['doc', 'doc', 'doc', 'doc', 'doc']);
  });

  it('drops qa when no transcript was provided', async () => {
    const gen = fake();
    const { script } = await generateReviewScript(gen, { ...INPUTS, segments: null });
    expect(script.qa).toEqual([]);
  });

  it('fails the stage when the outline is structurally invalid', async () => {
    const gen = fake({ outline: { sections: [] } });
    await expect(generateReviewScript(gen, INPUTS)).rejects.toThrow(/outline/i);
  });

  it('repairs missing topics through the dedup filter', async () => {
    const gen = fake({
      missing: [{ topic: 'caching' }],
      repairScenes: [{ sectionTitle: 'Layers', slideTitle: 'Caching', slideBullets: ['hit', 'miss'], narration: 'Caching stores hot data close to the consumer.' }],
    });
    const { script } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(5);
    // inserted immediately after the last 'Layers' scene (index 1), NOT at the end
    expect(script.scenes[2].narration).toContain('Caching');
    expect(script.scenes.some((s) => s.narration.includes('Caching'))).toBe(true);
  });

  it('drops repair scenes that duplicate existing narration', async () => {
    const gen = fake({
      missing: [{ topic: 'latency again' }],
      repairScenes: [{ sectionTitle: 'Performance', slideTitle: 'Latency', narration: 'Latency is delay; throughput is volume per second.' }],
    });
    const { script } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(4); // duplicate dropped
  });

  it('drops repair scenes targeting roadmap, checklist, or unknown sections', async () => {
    const gen = fake({
      missing: [{ topic: 'x' }, { topic: 'y' }, { topic: 'z' }],
      repairScenes: [
        { sectionTitle: 'Overview', slideTitle: 'A', narration: 'aimed at the roadmap section.' },
        { sectionTitle: 'Key takeaways', slideTitle: 'B', narration: 'aimed at the checklist section.' },
        { sectionTitle: 'Nonexistent', slideTitle: 'C', narration: 'aimed at nothing.' },
      ],
    });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(4); // nothing inserted
    expect(warnings.filter((w) => w.includes('was dropped (not a body section)'))).toHaveLength(3);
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

  it('clamps a lowball outline proposal to the mode minimum and warns', async () => {
    const gen = fake({ outline: { ...OUTLINE, totalWords: 200 } });
    const { targetWords, warnings } = await generateReviewScript(gen, INPUTS);
    expect(targetWords).toBe(BUDGET_RANGE.standard.min);
    expect(warnings.some((w) => /clamped to 1000/.test(w))).toBe(true);
  });

  it('hands the script prompt a clamped outline with rescaled allocations', async () => {
    const gen = fake({ outline: { ...OUTLINE, totalWords: 200 } }); // standard → clamped up to 1000
    const { warnings } = await generateReviewScript(gen, INPUTS);
    const scriptCall = gen.calls.find((c) => c.prompt.includes('approved outline EXACTLY'))!;
    expect(scriptCall.prompt).toContain('"totalWords":1000');
    expect(scriptCall.prompt).not.toContain('"totalWords":200');
    // allocations rescaled from the 1200 actually allocated (700/500), not the outline's own
    // (overridden, unused) totalWords: 700*1000/1200=583, 500*1000/1200=417
    expect(scriptCall.prompt).toContain('"wordAllocation":583');
    expect(scriptCall.prompt).toContain('"wordAllocation":417');
    // exactly one length warning: the clamp warning, no allocation warning (700+500=1200 <= 1000*1.25)
    expect(warnings.filter((w) => /clamped to 1000|Outline allocates/.test(w))).toHaveLength(1);
  });

  it('clamps an oversized proposal to the mode maximum, per mode', async () => {
    const gen = fake({ outline: { ...OUTLINE, totalWords: 5000 } });
    const { targetWords } = await generateReviewScript(gen, { ...INPUTS, mode: 'quick' });
    expect(targetWords).toBe(BUDGET_RANGE.quick.max); // 1600, not standard's 4000
  });

  it('ships over-target scripts inside the tolerance band unchanged, with a warning', async () => {
    // 1230 + 5 = 1235 words vs target 1200: over, but <= 1320 → no trim
    const nearMiss = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: Array(1230).fill('word').join(' ') },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: Array(5).fill('word').join(' ') },
      ],
      qa: [],
    };
    const gen = fake({ script: nearMiss });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(countNarrationWords(script.scenes)).toBe(1235);
    expect(warnings.some((w) => w.includes('target 1200'))).toBe(true);
    // outline, script, audit, quiz — no compression call, and no analogy call
    // either: this script has only a roadmap and checklist scene, zero body
    // sections to open with an analogy.
    expect(gen.calls.map((c) => c.kind)).toEqual(['doc', 'doc', 'doc', 'doc']);
    expect(warnings.some((w) => w.includes('Analogy'))).toBe(false);
  });

  it('trims low-priority scenes past the tolerance band and warns with sections', async () => {
    const outline = {
      totalWords: 1200,
      rationale: 'test',
      sections: [
        { title: 'Layers', deckPages: [1, 3], priority: 1, wordAllocation: 700 },
        { title: 'Performance', deckPages: [4, 5], priority: 3, wordAllocation: 500 },
      ],
    };
    const w = (n: number) => Array(n).fill('word').join(' ');
    const over = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(20) },
        { sectionTitle: 'Layers', slideTitle: 'L1', narration: w(700) },
        { sectionTitle: 'Layers', slideTitle: 'L2', narration: w(500) },
        { sectionTitle: 'Performance', slideTitle: 'P1', narration: w(300) },
        { sectionTitle: 'Performance', slideTitle: 'P2', narration: w(200) },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(10) },
      ],
      qa: [],
    };
    const gen = fake({ outline, script: over }); // 1730 > 1320
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    // P2 (priority 3, tail) → 1530; P1 last-of-section → kept; L2 (priority 1 tail) → 1030
    expect(script.scenes.map((s) => s.slideTitle)).toEqual(['O', 'L1', 'P1', 'K']);
    expect(warnings.some((word) => /Trimmed 2 scene/.test(word))).toBe(true);
  });

  it('protects audit-repair scenes from the trim', async () => {
    const outline = {
      totalWords: 1200,
      rationale: 'test',
      sections: [
        { title: 'Layers', deckPages: [1, 3], priority: 1, wordAllocation: 900 },
        { title: 'Performance', deckPages: [4, 5], priority: 2, wordAllocation: 300 },
      ],
    };
    const w = (n: number) => Array(n).fill('word').join(' ');
    const over = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(10) },
        { sectionTitle: 'Layers', slideTitle: 'L1', narration: w(1400) },
        { sectionTitle: 'Performance', slideTitle: 'P1', narration: w(300) },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(10) },
      ],
      qa: [],
    };
    const gen = fake({
      outline,
      script: over,
      missing: [{ topic: 'caching' }],
      repairScenes: [{ sectionTitle: 'Layers', slideTitle: 'Caching', slideBullets: ['hit'], narration: 'Caching stores hot data close to the consumer for speed.' }],
    });
    const { script } = await generateReviewScript(gen, INPUTS);
    const titles = script.scenes.map((s) => s.slideTitle);
    expect(titles).toContain('Caching');  // repair survived the trim
    expect(titles).not.toContain('L1');   // the unprotected giant was dropped instead
  });

  it('warns when the script uses a body section the outline never named', async () => {
    // outline says 'Layers'; script renames that body scene's section to 'Layerz' —
    // an untrimmable, silently-invented section the outline can't budget or trim.
    const driftedScript = {
      ...REVIEW_SCRIPT,
      scenes: REVIEW_SCRIPT.scenes.map((s) =>
        s.sectionTitle === 'Layers' ? { ...s, sectionTitle: 'Layerz' } : s
      ),
    };
    const gen = fake({ script: driftedScript });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes).toHaveLength(4); // generation still succeeds
    expect(
      warnings.some((w) => /invented sections not in the outline/.test(w) && !w.includes('Layerz'))
    ).toBe(true);
  });

  it('warns when a scene exceeds the long-scene advisory threshold', async () => {
    const w = (n: number) => Array(n).fill('word').join(' ');
    const longNarration = w(120); // 120 words > 110 advisory threshold
    const scriptWithLongScene = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(10) },
        { sectionTitle: 'Layers', slideTitle: 'L', narration: longNarration },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(10) },
      ],
      qa: [],
    };
    const gen = fake({ script: scriptWithLongScene });
    const { warnings } = await generateReviewScript(gen, INPUTS);
    expect(warnings.some((w) => /words of narration/.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes('1 scene(s) exceed 110'))).toBe(true);
  });

  it('does not warn when all scenes are at or below the long-scene advisory threshold', async () => {
    const w = (n: number) => Array(n).fill('word').join(' ');
    const allShort = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(50) },
        { sectionTitle: 'Layers', slideTitle: 'L', narration: w(110) }, // exactly at threshold
        { sectionTitle: 'Performance', slideTitle: 'P', narration: w(80) },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(40) },
      ],
      qa: [],
    };
    const gen = fake({ script: allShort });
    const { warnings } = await generateReviewScript(gen, INPUTS);
    expect(warnings.some((w) => /words of narration/.test(w))).toBe(false);
  });

  it('counts spliced analogy narration toward the total-words-vs-target warning', async () => {
    const w = (n: number) => Array(n).fill('word').join(' ');
    const outline = {
      totalWords: 1000,
      rationale: 'test',
      sections: [
        { title: 'Layers', deckPages: [1, 3], priority: 1, wordAllocation: 600 },
        { title: 'Performance', deckPages: [4, 5], priority: 2, wordAllocation: 400 },
      ],
    };
    // Base narration totals 950 words — at or under the 1000-word target, so no
    // over-target warning without help.
    const baseScript = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(200) },
        { sectionTitle: 'Layers', slideTitle: 'L', narration: w(400) },
        { sectionTitle: 'Performance', slideTitle: 'P', narration: w(300) },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(50) },
      ],
      qa: [],
    };

    const withoutAnalogy = await generateReviewScript(fake({ outline, script: baseScript }), INPUTS);
    expect(withoutAnalogy.warnings.some((msg) => /^Narration is \d+ words/.test(msg))).toBe(false);

    const gen = fake({
      outline,
      script: baseScript,
      analogies: [
        { sectionTitle: 'Layers', title: 'Layers analogy', narration: w(60), bullets: ['a = b'], imagePrompt: 'x' },
      ],
    });
    const { warnings } = await generateReviewScript(gen, INPUTS);
    // 950 base + 60 analogy words = 1010 > target 1000 — only true if the
    // spliced analogy narration is included in the count.
    expect(warnings.some((msg) => msg.includes('Narration is 1010 words (target 1000)'))).toBe(true);
  });

  it('subjects a spliced analogy scene to the per-scene long-scene advisory', async () => {
    const w = (n: number) => Array(n).fill('word').join(' ');
    // Every scene here is well under the 110-word advisory threshold on its own.
    const shortScript = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(20) },
        { sectionTitle: 'Layers', slideTitle: 'L', narration: w(50) },
        { sectionTitle: 'Performance', slideTitle: 'P', narration: w(50) },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(10) },
      ],
      qa: [],
    };

    const withoutAnalogy = await generateReviewScript(fake({ script: shortScript }), INPUTS);
    expect(withoutAnalogy.warnings.some((msg) => /words of narration/.test(msg))).toBe(false);

    const gen = fake({
      script: shortScript,
      // 115 words: within validateAnalogies' 25-120 bound, but over the 110-word
      // per-scene advisory — only flagged if the spliced scene is re-measured.
      analogies: [
        { sectionTitle: 'Layers', title: 'Layers analogy', narration: w(115), bullets: ['a = b'], imagePrompt: 'x' },
      ],
    });
    const { warnings } = await generateReviewScript(gen, INPUTS);
    expect(warnings.some((msg) => msg.includes('1 scene(s) exceed 110 words of narration (longest 115)'))).toBe(true);
  });

  it('returns the validated quiz, sorted by sceneIndex, on the happy path', async () => {
    const gen = fake();
    const { quiz, warnings } = await generateReviewScript(gen, INPUTS);
    expect(quiz).toEqual([QUIZ.questions[1], QUIZ.questions[0]]); // Layers (scene 1) before Performance (scene 2)
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING]);
  });

  it('makes the quiz call last, with the deck attached', async () => {
    const gen = fake();
    await generateReviewScript(gen, INPUTS);
    const quizIndex = gen.calls.findIndex((c) => c.prompt.startsWith('Write ACTIVE-RECALL'));
    expect(quizIndex).toBe(gen.calls.length - 1); // after outline, script, and audit
    expect(gen.calls[quizIndex].kind).toBe('doc');
    expect(gen.calls[quizIndex].doc).toBe(PDF);
  });

  it('sees final scene indices — the quiz prompt is built after the trim', async () => {
    const outline = {
      totalWords: 1200,
      rationale: 'test',
      sections: [
        { title: 'Layers', deckPages: [1, 3], priority: 1, wordAllocation: 700 },
        { title: 'Performance', deckPages: [4, 5], priority: 3, wordAllocation: 500 },
      ],
    };
    const w = (n: number) => Array(n).fill('word').join(' ');
    const over = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: w(20) },
        { sectionTitle: 'Layers', slideTitle: 'L1', narration: w(700) },
        { sectionTitle: 'Layers', slideTitle: 'L2', narration: w(500) },
        { sectionTitle: 'Performance', slideTitle: 'P1', narration: w(300) },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: w(10) },
      ],
      qa: [],
    };
    const gen = fake({ outline, script: over }); // L2 is trimmed away
    const { script } = await generateReviewScript(gen, INPUTS);
    const quizPrompt = gen.calls.find((c) => c.prompt.startsWith('Write ACTIVE-RECALL'))!.prompt;
    expect(script.scenes).toHaveLength(4);
    expect(quizPrompt).not.toContain('Scene 4'); // only the 4 surviving scenes are listed
    expect(quizPrompt).toContain(`Scene 2 [section: Performance]`); // post-trim index, not the pre-trim 3
  });

  it('degrades to a warning when the quiz response is invalid at the top level', async () => {
    const clean = await generateReviewScript(fake(), INPUTS);
    const gen = fake({ quiz: { questions: 'not an array' } });
    const { script, quiz, warnings } = await generateReviewScript(gen, INPUTS);
    expect(quiz).toBeNull();
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING, QUIZ_FAILED_WARNING]);
    expect(script).toEqual(clean.script); // the script is untouched by quiz failure
  });

  it('degrades to a warning when the quiz call throws', async () => {
    const clean = await generateReviewScript(fake(), INPUTS);
    const gen = fake({ quizThrows: true });
    const { script, quiz, warnings } = await generateReviewScript(gen, INPUTS);
    expect(quiz).toBeNull();
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING, QUIZ_FAILED_WARNING]);
    expect(script).toEqual(clean.script);
  });

  it('warns and returns no quiz when every question is dropped by validation', async () => {
    const gen = fake({
      quiz: {
        questions: [
          // roadmap section — never quizzable
          { sectionTitle: 'Overview', sceneIndex: 0, question: 'q', choices: ['a', 'b', 'c', 'd'], correctIndex: 0, explanation: 'e' },
          // sceneIndex out of range
          { sectionTitle: 'Layers', sceneIndex: 99, question: 'q', choices: ['a', 'b', 'c', 'd'], correctIndex: 0, explanation: 'e' },
          // wrong number of choices
          { sectionTitle: 'Layers', sceneIndex: 1, question: 'q', choices: ['a', 'b'], correctIndex: 0, explanation: 'e' },
        ],
      },
    });
    const { script, quiz, warnings } = await generateReviewScript(gen, INPUTS);
    expect(quiz).toBeNull();
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING, QUIZ_EMPTY_WARNING]);
    expect(script.scenes).toHaveLength(4);
  });

  it('still generates a quiz for a deck-only job with no transcript', async () => {
    const gen = fake();
    const { quiz, warnings } = await generateReviewScript(gen, { ...INPUTS, segments: null });
    expect(gen.calls.some((c) => c.prompt.startsWith('Write ACTIVE-RECALL'))).toBe(true);
    expect(quiz).toHaveLength(2);
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING]);
  });

  const w = (n: number) => Array(n).fill('word').join(' ');

  it('splices analogy scenes in as section openers, and the quiz call sees the FINAL scene array', async () => {
    const gen = fake({
      analogies: [
        { sectionTitle: 'Layers', title: 'Layers analogy', narration: w(50), bullets: ['a = b'], imagePrompt: 'x' },
        { sectionTitle: 'Performance', title: 'Performance analogy', narration: w(50), bullets: ['c = d'], imagePrompt: 'y' },
      ],
    });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    // REVIEW_SCRIPT has 4 scenes (Overview, Layers, Performance, Key takeaways); 2 analogies added.
    expect(script.scenes).toHaveLength(6);
    expect(script.scenes[1].kind).toBe('analogy');
    expect(script.scenes[1].sectionTitle).toBe('Layers');
    expect(script.scenes[1].slideTitle).toBe('Layers analogy');
    expect(script.scenes[1].originalSlide).toBeUndefined();
    expect(script.scenes[3].kind).toBe('analogy');
    expect(script.scenes[3].sectionTitle).toBe('Performance');
    expect(warnings.filter((wn) => wn.includes('Analogy'))).toEqual([]);

    // The quiz call must receive the FINAL, post-splice scene array.
    const quizPrompt = gen.calls.find((c) => c.prompt.startsWith('Write ACTIVE-RECALL'))!.prompt;
    script.scenes.forEach((s, i) => {
      expect(quizPrompt).toContain(`Scene ${i} [section: ${s.sectionTitle}]: ${s.narration}`);
    });
  });

  it('gives the quiz correct, post-splice sceneIndex values to validate against', async () => {
    const gen = fake({
      analogies: [
        { sectionTitle: 'Layers', title: 'Layers analogy', narration: w(50), bullets: ['a = b'], imagePrompt: 'x' },
      ],
      quiz: {
        questions: [
          {
            sectionTitle: 'Layers',
            sceneIndex: 2, // post-splice index of the original 'Layers' scene (was 1, now 2)
            question: 'How many layers?',
            choices: ['One', 'Two', 'Three', 'Four'],
            correctIndex: 2,
            explanation: 'Three layers.',
          },
        ],
      },
    });
    const { script, quiz } = await generateReviewScript(gen, INPUTS);
    expect(script.scenes[2].sectionTitle).toBe('Layers');
    expect(quiz).toHaveLength(1);
    expect(quiz![0].sceneIndex).toBe(2);
  });

  it('degrades to a warning when the analogy call throws, leaving the script identical to a no-analogy run', async () => {
    const clean = await generateReviewScript(fake(), INPUTS);
    const gen = fake({ analogiesThrows: true });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script).toEqual(clean.script);
    expect(warnings).toEqual([ANALOGY_FAILED_WARNING]);
  });

  it('degrades to a warning when the analogy response is unusable, adding no scenes', async () => {
    const clean = await generateReviewScript(fake(), INPUTS);
    const gen = fake({ analogies: [{ sectionTitle: 'Nonexistent', title: 'x', narration: w(50), bullets: ['a'], imagePrompt: 'y' }] });
    const { script, warnings } = await generateReviewScript(gen, INPUTS);
    expect(script).toEqual(clean.script);
    expect(warnings).toEqual([ANALOGY_EMPTY_WARNING]);
  });

  it('skips the analogy call entirely when the script has no body sections (roadmap+checklist only)', async () => {
    const roadmapChecklistOnly = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['x'], narration: 'roadmap narration' },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', slideBullets: ['y'], narration: 'checklist narration' },
      ],
      qa: [],
    };
    const gen = fake({ script: roadmapChecklistOnly });
    const { warnings } = await generateReviewScript(gen, INPUTS);
    expect(gen.calls.some((c) => c.prompt.startsWith('Write ANALOGY'))).toBe(false);
    expect(warnings.some((wn) => wn.includes('Analogy'))).toBe(false);
  });
});

describe('buildQuizPrompt', () => {
  const script = validateReviewScript(REVIEW_SCRIPT, PAGES);

  it('allows only body sections — never the roadmap or checklist', () => {
    const prompt = buildQuizPrompt(script);
    const rule = prompt.split('\n').find((line) => line.startsWith('1.'))!;
    const allowed = rule.match(/and no others: (.*?)\. Never write/)![1];
    expect(allowed).toBe('"Layers", "Performance"'); // roadmap 'Overview' and checklist 'Key takeaways' excluded
    expect(prompt).toContain('Never write questions for "Overview" or "Key takeaways"');
  });

  it('lists every scene with its 0-based index and section', () => {
    const prompt = buildQuizPrompt(script);
    script.scenes.forEach((s, i) => {
      expect(prompt).toContain(`Scene ${i} [section: ${s.sectionTitle}]: ${s.narration}`);
    });
  });
});

describe('buildAnalogyPrompt', () => {
  const script = validateReviewScript(REVIEW_SCRIPT, PAGES);

  it('starts with the exact "Write ANALOGY" prefix', () => {
    expect(buildAnalogyPrompt(script).startsWith('Write ANALOGY')).toBe(true);
  });

  it('includes the ANALOGY_JSON_SCHEMA', () => {
    expect(buildAnalogyPrompt(script)).toContain(ANALOGY_JSON_SCHEMA);
  });

  it('names only the body sections and excludes the roadmap/checklist titles', () => {
    const prompt = buildAnalogyPrompt(script);
    const rule = prompt.split('\n').find((line) => line.startsWith('1.'))!;
    const allowed = rule.match(/and no others: (.*?)\. Never write/)![1];
    expect(allowed).toBe('"Layers", "Performance"'); // roadmap 'Overview' and checklist 'Key takeaways' excluded
    expect(prompt).toContain('Never write one for "Overview" or "Key takeaways"');
  });

  it('includes the no-text-in-image instruction', () => {
    expect(buildAnalogyPrompt(script)).toMatch(/do not request any text, words, letters, labels/i);
  });

  it('instructs combining 3+ metaphor mappings into at most 2 bullet lines via semicolons', () => {
    const prompt = buildAnalogyPrompt(script);
    expect(prompt).toMatch(/combine multiple mappings onto a single bullet line/i);
    expect(prompt).toMatch(/never emit a third bullet line/i);
  });
});

describe('ANALOGY_IMAGE_STYLE', () => {
  it('guards the no-text constraint', () => {
    expect(ANALOGY_IMAGE_STYLE).toContain('No text');
  });
});

describe('filterDuplicateScenes with optional source ranges', () => {
  const existing: Scene = { sectionTitle: 'A', originalSlide: 1, narration: 'Latency is the delay before data arrives.' };

  it('uses text similarity when ranges are absent', () => {
    const dup: Scene = { sectionTitle: 'A', slideTitle: 'L', narration: 'Latency is the delay before the data arrives.' };
    expect(filterDuplicateScenes([existing], [dup])).toHaveLength(0);
  });

  it('keeps textually distinct scenes when ranges are absent', () => {
    const fresh: Scene = { sectionTitle: 'A', slideTitle: 'T', narration: 'Throughput measures completed operations per unit time.' };
    expect(filterDuplicateScenes([existing], [fresh])).toHaveLength(1);
  });

  it('never range-matches when either scene lacks a range (kept-side boundary)', () => {
    const ranged: Scene = { sectionTitle: 'A', originalSlide: 2, narration: 'Completely different words entirely.', sourceStart: 0, sourceEnd: 100 };
    expect(filterDuplicateScenes([existing], [ranged])).toHaveLength(1);
  });

  it('keeps a scene whose range overlap is below 50% of the shorter range', () => {
    const existing: Scene = { sectionTitle: 'A', originalSlide: 1, narration: 'Alpha beta gamma delta.', sourceStart: 0, sourceEnd: 100 };
    const candidate: Scene = { sectionTitle: 'A', slideTitle: 'X', narration: 'Totally different words here entirely.', sourceStart: 80, sourceEnd: 130 };
    // overlap = 20s; shorter range = 50s → 40% < threshold → kept
    expect(filterDuplicateScenes([existing], [candidate])).toHaveLength(1);
  });

  it('keeps a scene with similarity below the 0.6 threshold', () => {
    const existing: Scene = { sectionTitle: 'A', originalSlide: 1, narration: 'Bubble sort compares adjacent elements and swaps them.' };
    const candidate: Scene = { sectionTitle: 'A', slideTitle: 'X', narration: 'Merge sort splits arrays and combines sorted halves recursively.' };
    expect(filterDuplicateScenes([existing], [candidate])).toHaveLength(1);
  });

  it('drops a repair scene sharing originalSlide with an existing scene, even with completely different narration', () => {
    const existing: Scene = { sectionTitle: 'A', originalSlide: 11, narration: 'The deck page discusses caching layers and eviction policy.' };
    const repair: Scene = { sectionTitle: 'A', originalSlide: 11, narration: 'Totally unrelated words about giraffes and volcanoes.' };
    expect(filterDuplicateScenes([existing], [repair])).toHaveLength(0);
  });

  it('keeps a repair scene with a different originalSlide and different narration', () => {
    const existing: Scene = { sectionTitle: 'A', originalSlide: 11, narration: 'The deck page discusses caching layers and eviction policy.' };
    const repair: Scene = { sectionTitle: 'A', originalSlide: 12, narration: 'Totally unrelated words about giraffes and volcanoes.' };
    expect(filterDuplicateScenes([existing], [repair])).toHaveLength(1);
  });

  it('leaves two generated scenes without originalSlide unaffected by the same-slide arm (kept when textually distinct)', () => {
    const existing: Scene = { sectionTitle: 'A', slideTitle: 'L', narration: 'Latency is the delay before data arrives.' };
    const fresh: Scene = { sectionTitle: 'A', slideTitle: 'T', narration: 'Throughput measures completed operations per unit time.' };
    expect(filterDuplicateScenes([existing], [fresh])).toHaveLength(1);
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

describe('trimToTarget', () => {
  const words = (n: number) => Array(n).fill('w').join(' ');
  const TRIM_OUTLINE: Outline = {
    totalWords: 100,
    rationale: 'test',
    sections: [
      { title: 'A', deckPages: [1, 2], priority: 1, wordAllocation: 60 },
      { title: 'B', deckPages: [3, 4], priority: 3, wordAllocation: 40 },
    ],
  };
  // roadmap + 2×A + 2×B + checklist = 140 narration words
  const scenes = (): Scene[] => [
    { sectionTitle: 'Overview', slideTitle: 'O', narration: words(10) },
    { sectionTitle: 'A', slideTitle: 'A1', narration: words(30) },
    { sectionTitle: 'A', slideTitle: 'A2', narration: words(30) },
    { sectionTitle: 'B', slideTitle: 'B1', narration: words(30) },
    { sectionTitle: 'B', slideTitle: 'B2', narration: words(30) },
    { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: words(10) },
  ];

  it('returns scenes unchanged within the 10% tolerance band', () => {
    const input = scenes();
    const { scenes: out, dropped } = trimToTarget(input, TRIM_OUTLINE, 130); // 140 <= 143
    expect(out).toEqual(input);
    expect(dropped).toEqual([]);
  });

  it('drops lowest-priority tail scenes first and stops once under target', () => {
    const { scenes: out, dropped } = trimToTarget(scenes(), TRIM_OUTLINE, 100); // 140 > 110
    // B2 (priority 3, tail) → 110; B1 is last-of-section → protected; A2 (tail of priority 1) → 80
    expect(dropped.map((s) => s.slideTitle)).toEqual(['B2', 'A2']);
    expect(out.map((s) => s.slideTitle)).toEqual(['O', 'A1', 'B1', 'K']);
  });

  it('never drops the last surviving scene of a section', () => {
    const { scenes: out } = trimToTarget(scenes(), TRIM_OUTLINE, 10); // impossible target
    // one scene per body section survives, plus roadmap and checklist
    expect(out.map((s) => s.slideTitle)).toEqual(['O', 'A1', 'B1', 'K']);
  });

  it('never drops roadmap or checklist, even when their sections appear in the outline', () => {
    const outline: Outline = {
      ...TRIM_OUTLINE,
      sections: [
        ...TRIM_OUTLINE.sections,
        { title: 'Overview', deckPages: [1, 1], priority: 3, wordAllocation: 0 },
        { title: 'Key takeaways', deckPages: [5, 5], priority: 3, wordAllocation: 0 },
      ],
    };
    const { scenes: out } = trimToTarget(scenes(), outline, 10);
    expect(out[0].slideTitle).toBe('O');
    expect(out[out.length - 1].slideTitle).toBe('K');
  });

  it('never drops protected scenes (audit repairs)', () => {
    const input = scenes();
    const b2 = input[4];
    const { scenes: out, dropped } = trimToTarget(input, TRIM_OUTLINE, 100, new Set([b2]));
    expect(out).toContain(b2);
    expect(dropped).not.toContain(b2);
  });

  it('returns a partial trim when nothing eligible remains', () => {
    const input = scenes();
    const all = new Set(input);
    const { scenes: out, dropped } = trimToTarget(input, TRIM_OUTLINE, 10, all);
    expect(out).toEqual(input); // everything protected → nothing dropped, caller warns
    expect(dropped).toEqual([]);
  });
});

describe.each([new ShutdownError(), new OwnershipLostError(), new OperationTimeoutError('model')])('script interruption %j', reason => {
  it.each(['repair', 'trim', 'analogy', 'quiz'])('preserves the exact reason at %s and stops requests', async stage => {
    const controller = new AbortController();
    const ctx = createOperationContext({ signal: controller.signal, emit() {} });
    const gen = fake({ missing: [{ topic: 'Caching', slide: 2, why: 'critical' }] });
    const original = gen.generateJsonWithDocument.bind(gen);
    let interrupted = false;
    let laterRequests = 0;
    gen.generateJsonWithDocument = async (prompt, pdf) => {
      if (interrupted) laterRequests++;
      if ((stage === 'analogy' && prompt.startsWith('Write ANALOGY')) ||
          (stage === 'quiz' && prompt.startsWith('Write ACTIVE-RECALL')) ||
          (['repair','trim'].includes(stage) && prompt.startsWith('The review script is missing'))) {
        interrupted = true;
        if (stage === 'trim') {
          // The request resolved. Cancellation arrives while parsing its final
          // field, immediately before the synchronous trim.
          return { get scenes() { controller.abort(reason); return []; } };
        }
        throw reason;
      }
      return original(prompt, pdf);
    };
    try {
      await expect(generateReviewScript(gen, INPUTS, ctx)).rejects.toBe(reason);
      expect(interrupted).toBe(true);
      expect(laterRequests).toBe(0);
    } finally { await ctx.scope.close(); }
  });
});
