import { describe, it, expect } from 'vitest';
import { validateLectureScript, validateScenes, validateCoverage } from '@/lib/script/schema';

const goodScene = { slideNumber: 1, narration: 'Bubble sort compares neighbors.', sourceStart: 0, sourceEnd: 40 };

describe('validateLectureScript', () => {
  it('accepts a valid script and returns typed data', () => {
    const script = validateLectureScript({
      scenes: [goodScene],
      qa: [{ question: 'Is it used?', answer: 'Rarely.', timestamp: 12 }],
    });
    expect(script.scenes).toHaveLength(1);
    expect(script.qa[0].timestamp).toBe(12);
  });

  it('defaults a missing qa array to empty', () => {
    expect(validateLectureScript({ scenes: [goodScene] }).qa).toEqual([]);
  });

  it('rejects empty or missing scenes', () => {
    expect(() => validateLectureScript({ scenes: [], qa: [] })).toThrow(/scenes/i);
    expect(() => validateLectureScript({ qa: [] })).toThrow(/scenes/i);
  });

  it('rejects a scene with empty narration or inverted time range', () => {
    expect(() => validateScenes([{ ...goodScene, narration: '' }])).toThrow(/narration/i);
    expect(() => validateScenes([{ ...goodScene, sourceStart: 50, sourceEnd: 10 }])).toThrow(/source/i);
  });

  it('validates coverage responses and tolerates empty lists', () => {
    expect(validateCoverage({ missingTopics: [] })).toEqual([]);
    expect(validateCoverage({ missingTopics: [{ topic: 'heaps', sourceStart: 100, sourceEnd: 200 }] })).toHaveLength(1);
    expect(() => validateCoverage({ missingTopics: [{ topic: 42 }] })).toThrow();
  });
});
