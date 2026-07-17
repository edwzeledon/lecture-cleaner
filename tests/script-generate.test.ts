import { describe, it, expect } from 'vitest';
import { formatTranscript, generateLectureScript, filterDuplicateScenes } from '@/lib/script/generate';
import { JsonGenerator } from '@/lib/gemini';
import { Scene } from '@/lib/types';

const SEGMENTS = [
  { speaker: 'Professor', start: 0, end: 40, text: 'Bubble sort compares adjacent elements.' },
  { speaker: 'Student', start: 40, end: 45, text: 'Is it fast?' },
  { speaker: 'Professor', start: 45, end: 90, text: 'No, it is O of n squared. Now, merge sort...' },
];

const BASE_SCRIPT = {
  scenes: [
    { slideNumber: 1, narration: 'Bubble sort compares neighbors and swaps them.', sourceStart: 0, sourceEnd: 40, slideTitle: 'Bubble Sort', slideBullets: ['compare', 'swap'] },
  ],
  qa: [{ question: 'Is it fast?', answer: 'No, quadratic.', timestamp: 40 }],
};

function fakeGemini(coverageMissing: object[], extraScenes: object[] = []): JsonGenerator & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async generateJson(prompt: string) {
      calls.push(prompt);
      // the additional-scenes prompt is identified by its opening sentence;
      // the coverage-audit prompt by its "missingTopics" response schema key
      if (prompt.startsWith('A condensed lecture script missed')) return { scenes: extraScenes };
      if (prompt.includes('missingTopics')) return { missingTopics: coverageMissing };
      return BASE_SCRIPT;
    },
  };
}

describe('formatTranscript', () => {
  it('renders [start-end] Speaker: text lines', () => {
    const text = formatTranscript(SEGMENTS);
    expect(text).toContain('[0.0-40.0] Professor: Bubble sort');
    expect(text.split('\n')).toHaveLength(3);
  });
});

describe('generateLectureScript', () => {
  const inputs = {
    context: { audienceLevel: 'undergraduate' as const },
    segments: SEGMENTS,
    slideTexts: ['Bubble sort slide'],
    notesText: null,
  };

  it('returns the validated script when coverage finds nothing missing', async () => {
    const gemini = fakeGemini([]);
    const script = await generateLectureScript(gemini, inputs);
    expect(script.scenes).toHaveLength(1);
    expect(script.qa).toHaveLength(1);
    expect(gemini.calls).toHaveLength(2); // script + coverage, no repair call
  });

  it('appends missing-topic scenes sorted into lecture order', async () => {
    const gemini = fakeGemini(
      [{ topic: 'merge sort', sourceStart: 45, sourceEnd: 90 }],
      [{ slideNumber: 1, narration: 'Merge sort splits and merges.', sourceStart: 45, sourceEnd: 90 }]
    );
    const script = await generateLectureScript(gemini, inputs);
    expect(script.scenes).toHaveLength(2);
    expect(script.scenes[1].narration).toContain('Merge sort');
    expect(gemini.calls).toHaveLength(3);
    // sorted by sourceStart
    expect(script.scenes[0].sourceStart!).toBeLessThanOrEqual(script.scenes[1].sourceStart!);
  });

  it('drops a repair scene whose source range overlaps an existing scene', async () => {
    // Existing base scene spans 0-40; repair scene spans 5-35 (fully inside),
    // with entirely different wording so only the range overlap triggers dedup.
    const gemini = fakeGemini(
      [{ topic: 'sorting intro', sourceStart: 5, sourceEnd: 35 }],
      [{ slideNumber: 2, narration: 'Completely unrelated wording about apples oranges.', sourceStart: 5, sourceEnd: 35 }]
    );
    const script = await generateLectureScript(gemini, inputs);
    expect(script.scenes).toHaveLength(1); // repair scene dropped as duplicate range
    expect(gemini.calls).toHaveLength(3);
  });

  it('drops a repair scene whose narration is textually similar to an existing scene', async () => {
    // Non-overlapping range (100-140) but near-identical wording to the base scene.
    const gemini = fakeGemini(
      [{ topic: 'bubble sort restated', sourceStart: 100, sourceEnd: 140 }],
      [{ slideNumber: 3, narration: 'Bubble sort compares neighbors and swaps them repeatedly.', sourceStart: 100, sourceEnd: 140 }]
    );
    const script = await generateLectureScript(gemini, inputs);
    expect(script.scenes).toHaveLength(1); // repair scene dropped as text duplicate
    expect(gemini.calls).toHaveLength(3);
  });

  it('keeps a genuinely new repair scene and sorts it into place', async () => {
    const gemini = fakeGemini(
      [{ topic: 'quicksort', sourceStart: 200, sourceEnd: 260 }],
      [{ slideNumber: 4, narration: 'Quicksort partitions around a pivot then recurses on each half.', sourceStart: 200, sourceEnd: 260 }]
    );
    const script = await generateLectureScript(gemini, inputs);
    expect(script.scenes).toHaveLength(2);
    expect(script.scenes[0].sourceStart).toBe(0);
    expect(script.scenes[1].narration).toContain('Quicksort');
  });
});

describe('filterDuplicateScenes', () => {
  const base: Scene = {
    slideNumber: 1,
    narration: 'Bubble sort compares neighbors and swaps them.',
    sourceStart: 0,
    sourceEnd: 40,
  };

  it('drops an additional scene overlapping an existing range by >50% of the shorter range', () => {
    const additional: Scene = {
      slideNumber: 2,
      narration: 'Totally distinct vocabulary here nothing alike whatsoever.',
      sourceStart: 10,
      sourceEnd: 30, // 20s fully inside 0-40 -> 100% of shorter range
    };
    expect(filterDuplicateScenes([base], [additional])).toHaveLength(0);
  });

  it('drops an additional scene textually similar to an existing scene', () => {
    const additional: Scene = {
      slideNumber: 2,
      narration: 'Bubble sort compares neighbors and swaps them each pass.',
      sourceStart: 500,
      sourceEnd: 560, // no range overlap; similarity alone triggers
    };
    expect(filterDuplicateScenes([base], [additional])).toHaveLength(0);
  });

  it('keeps a genuinely new additional scene', () => {
    const additional: Scene = {
      slideNumber: 2,
      narration: 'Heapsort builds a binary heap then extracts the maximum repeatedly.',
      sourceStart: 500,
      sourceEnd: 560,
    };
    const kept = filterDuplicateScenes([base], [additional]);
    expect(kept).toHaveLength(1);
    expect(kept[0].narration).toContain('Heapsort');
  });

  it('drops an additional scene that duplicates another already-accepted additional scene', () => {
    const a: Scene = {
      slideNumber: 2,
      narration: 'Heapsort builds a binary heap then extracts the maximum repeatedly.',
      sourceStart: 500,
      sourceEnd: 560,
    };
    const aDup: Scene = { ...a, slideNumber: 3, sourceStart: 505, sourceEnd: 555 };
    const kept = filterDuplicateScenes([base], [a, aDup]);
    expect(kept).toHaveLength(1);
  });

  it('returns empty when there are no additional scenes', () => {
    expect(filterDuplicateScenes([base], [])).toHaveLength(0);
  });
});
