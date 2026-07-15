import { describe, it, expect } from 'vitest';
import { formatTranscript, generateLectureScript } from '@/lib/script/generate';
import { JsonGenerator } from '@/lib/gemini';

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
      if (prompt.includes('missingTopics')) {
        // both the coverage audit and the additional-scenes prompt mention the schema —
        // disambiguate: the additional-scenes prompt starts with "A condensed lecture script missed"
        if (prompt.startsWith('A condensed lecture script missed')) return { scenes: extraScenes };
        return { missingTopics: coverageMissing };
      }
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
    expect(script.scenes[0].sourceStart).toBeLessThanOrEqual(script.scenes[1].sourceStart);
  });
});
