import { describe, it, expect } from 'vitest';
import { validateAnalogies } from '@/lib/script/schema';
import type { LectureScript } from '@/lib/types';

function makeScript(): LectureScript {
  return {
    scenes: [
      { narration: 'roadmap narration', sectionTitle: 'Overview' },
      { narration: 'body a narration', sectionTitle: 'Body A' },
      { narration: 'body b narration', sectionTitle: 'Body B' },
      { narration: 'checklist narration', sectionTitle: 'Key takeaways' },
    ],
    qa: [],
  };
}

const words = (n: number) => Array(n).fill('word').join(' ');

function validAnalogy(overrides: Record<string, unknown> = {}) {
  return {
    sectionTitle: 'Body A',
    title: 'The shared whiteboard',
    narration: words(50),
    bullets: ['whiteboard = cache line'],
    imagePrompt: 'A single whiteboard shared by roommates in a dorm room.',
    ...overrides,
  };
}

describe('validateAnalogies', () => {
  it('throws when the top level is unusable', () => {
    const script = makeScript();
    expect(() => validateAnalogies(null, script)).toThrow();
    expect(() => validateAnalogies('nope', script)).toThrow();
    expect(() => validateAnalogies({}, script)).toThrow();
    expect(() => validateAnalogies({ analogies: [] }, script)).toThrow();
  });

  it('accepts an empty array', () => {
    const script = makeScript();
    expect(validateAnalogies([], script)).toEqual([]);
  });

  it('passes a valid item through unchanged', () => {
    const script = makeScript();
    const item = validAnalogy();
    const result = validateAnalogies([item], script);
    expect(result).toEqual([item]);
  });

  it('drops non-object entries without throwing', () => {
    const script = makeScript();
    expect(validateAnalogies([null, 'nope', 42], script)).toHaveLength(0);
  });

  it('drops items whose sectionTitle is not a body section', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ sectionTitle: 'Nonexistent' })], script)).toHaveLength(0);
  });

  it('drops items targeting the roadmap or checklist section', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ sectionTitle: 'Overview' })], script)).toHaveLength(0);
    expect(validateAnalogies([validAnalogy({ sectionTitle: 'Key takeaways' })], script)).toHaveLength(0);
  });

  it('drops items with a missing or empty title', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ title: '' })], script)).toHaveLength(0);
    expect(validateAnalogies([validAnalogy({ title: '   ' })], script)).toHaveLength(0);
    expect(validateAnalogies([validAnalogy({ title: undefined })], script)).toHaveLength(0);
  });

  it('drops items whose narration is under 25 words', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ narration: words(24) })], script)).toHaveLength(0);
  });

  it('drops items whose narration is over 120 words', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ narration: words(121) })], script)).toHaveLength(0);
  });

  it('accepts narration at the 25 and 120 word boundaries', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ narration: words(25) })], script)).toHaveLength(1);
    expect(validateAnalogies([validAnalogy({ narration: words(120) })], script)).toHaveLength(1);
  });

  it('drops items with zero bullets', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ bullets: [] })], script)).toHaveLength(0);
  });

  it('salvages an item with more than 2 bullets by truncating to the first 2, instead of dropping it', () => {
    // Real Gemini responses often emit one bullet per metaphor element (3+)
    // despite the prompt asking for at most 2 — salvage, don't hard-drop.
    const script = makeScript();
    const result = validateAnalogies(
      [validAnalogy({ bullets: ['Employee = Process', 'Virtual Office = Virtual Address Space', 'Physical Building = Main Memory'] })],
      script
    );
    expect(result).toHaveLength(1);
    expect(result[0].bullets).toEqual(['Employee = Process', 'Virtual Office = Virtual Address Space']);
  });

  it('accepts 1 or 2 bullets unchanged', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ bullets: ['one'] })], script)).toHaveLength(1);
    expect(validateAnalogies([validAnalogy({ bullets: ['one', 'two'] })], script)).toHaveLength(1);
  });

  it('drops an item with zero valid bullets after filtering (all empty/whitespace)', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ bullets: [''] })], script)).toHaveLength(0);
    expect(validateAnalogies([validAnalogy({ bullets: ['   ', '  '] })], script)).toHaveLength(0);
  });

  it('filters out invalid bullets and keeps the valid ones from a mixed array', () => {
    const script = makeScript();
    const result = validateAnalogies([validAnalogy({ bullets: ['fine', '   '] })], script);
    expect(result).toHaveLength(1);
    expect(result[0].bullets).toEqual(['fine']);
  });

  it('drops an item whose only valid bullets are overlong (0 survive filtering)', () => {
    const script = makeScript();
    const tooLong = 'x'.repeat(81);
    expect(validateAnalogies([validAnalogy({ bullets: [tooLong] })], script)).toHaveLength(0);
    expect(validateAnalogies([validAnalogy({ bullets: [tooLong, tooLong] })], script)).toHaveLength(0);
  });

  it('keeps a bullet that fits within 80 characters after trimming surrounding whitespace', () => {
    const script = makeScript();
    const paddedButFits = `  ${'y'.repeat(80)}  `;
    expect(validateAnalogies([validAnalogy({ bullets: [paddedButFits] })], script)).toHaveLength(1);
  });

  it('filters overlong bullets out of a mixed array, then truncates the survivors to 2', () => {
    const script = makeScript();
    const tooLong = 'z'.repeat(81);
    const result = validateAnalogies(
      [validAnalogy({ bullets: [tooLong, 'good one', 'good two', 'good three'] })],
      script
    );
    expect(result).toHaveLength(1);
    expect(result[0].bullets).toEqual(['good one', 'good two']);
  });

  it('drops items with a missing or empty imagePrompt', () => {
    const script = makeScript();
    expect(validateAnalogies([validAnalogy({ imagePrompt: '' })], script)).toHaveLength(0);
    expect(validateAnalogies([validAnalogy({ imagePrompt: undefined })], script)).toHaveLength(0);
  });

  it('caps at 1 analogy per section, keeping the first valid item in input order', () => {
    const script = makeScript();
    const first = validAnalogy({ title: 'First' });
    const second = validAnalogy({ title: 'Second' });
    const result = validateAnalogies([first, second], script);
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('First');
  });

  it('returns items in script section order, not response order', () => {
    const script = makeScript();
    const forB = validAnalogy({ sectionTitle: 'Body B', title: 'For B' });
    const forA = validAnalogy({ sectionTitle: 'Body A', title: 'For A' });
    // Response order is B then A; script order is A (index 1) then B (index 2).
    const result = validateAnalogies([forB, forA], script);
    expect(result.map((r) => r.sectionTitle)).toEqual(['Body A', 'Body B']);
  });

  it('keeps valid items alongside dropped ones in a mixed payload', () => {
    const script = makeScript();
    const good = validAnalogy({ sectionTitle: 'Body A' });
    const badSection = validAnalogy({ sectionTitle: 'Nonexistent' });
    const badWords = validAnalogy({ sectionTitle: 'Body B', narration: words(5) });
    const result = validateAnalogies([good, badSection, badWords], script);
    expect(result).toHaveLength(1);
    expect(result[0].sectionTitle).toBe('Body A');
  });
});
