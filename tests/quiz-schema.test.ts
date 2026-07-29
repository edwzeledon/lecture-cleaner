import { describe, it, expect } from 'vitest';
import { validateQuiz } from '@/lib/script/schema';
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

function validQuestion(overrides: Record<string, unknown> = {}) {
  return {
    sectionTitle: 'Body A',
    sceneIndex: 1,
    question: 'What is X?',
    choices: ['alpha', 'beta', 'gamma', 'delta'],
    correctIndex: 0,
    explanation: 'Because X is the correct answer.',
    ...overrides,
  };
}

describe('validateQuiz', () => {
  it('returns valid questions sorted by sceneIndex, stripping unknown fields', () => {
    const script = makeScript();
    const first = validQuestion({ sectionTitle: 'Body B', sceneIndex: 2, extra: 'nope' });
    const second = validQuestion({ sectionTitle: 'Body A', sceneIndex: 1, junk: 42 });
    const result = validateQuiz({ questions: [first, second] }, script);
    expect(result).toHaveLength(2);
    expect(result[0].sceneIndex).toBe(1);
    expect(result[1].sceneIndex).toBe(2);
    for (const q of result) {
      expect(Object.keys(q).sort()).toEqual(
        ['choices', 'correctIndex', 'explanation', 'question', 'sceneIndex', 'sectionTitle'].sort()
      );
    }
    expect(result[0]).not.toHaveProperty('junk');
    expect(result[1]).not.toHaveProperty('extra');
  });

  it('drops questions with the wrong number of choices', () => {
    const script = makeScript();
    const threeChoices = validQuestion({ choices: ['a', 'b', 'c'] });
    const fiveChoices = validQuestion({ choices: ['a', 'b', 'c', 'd', 'e'] });
    expect(validateQuiz({ questions: [threeChoices] }, script)).toHaveLength(0);
    expect(validateQuiz({ questions: [fiveChoices] }, script)).toHaveLength(0);
  });

  it('drops questions with invalid correctIndex', () => {
    const script = makeScript();
    for (const correctIndex of [4, -1, 1.5, '2']) {
      const q = validQuestion({ correctIndex });
      expect(validateQuiz({ questions: [q] }, script)).toHaveLength(0);
    }
  });

  it('drops questions with out-of-range or non-integer sceneIndex', () => {
    const script = makeScript();
    for (const sceneIndex of [4, -1, 1.5, script.scenes.length]) {
      const q = validQuestion({ sceneIndex });
      expect(validateQuiz({ questions: [q] }, script)).toHaveLength(0);
    }
  });

  it('drops questions whose sectionTitle does not match the scene at sceneIndex', () => {
    const script = makeScript();
    const q = validQuestion({ sceneIndex: 1, sectionTitle: 'Body B' });
    expect(validateQuiz({ questions: [q] }, script)).toHaveLength(0);
  });

  it('drops questions grounded in the roadmap or checklist sections', () => {
    const script = makeScript();
    const roadmapQ = validQuestion({ sceneIndex: 0, sectionTitle: 'Overview' });
    const checklistQ = validQuestion({ sceneIndex: 3, sectionTitle: 'Key takeaways' });
    expect(validateQuiz({ questions: [roadmapQ] }, script)).toHaveLength(0);
    expect(validateQuiz({ questions: [checklistQ] }, script)).toHaveLength(0);
  });

  it('caps questions at 2 per sectionTitle, keeping the first 2 in input order', () => {
    const script = makeScript();
    const q1 = validQuestion({ question: 'Q1?' });
    const q2 = validQuestion({ question: 'Q2?' });
    const q3 = validQuestion({ question: 'Q3?' });
    const result = validateQuiz({ questions: [q1, q2, q3] }, script);
    expect(result).toHaveLength(2);
    expect(result.map((q) => q.question)).toEqual(['Q1?', 'Q2?']);
  });

  it('drops questions with empty or whitespace-only strings', () => {
    const script = makeScript();
    expect(validateQuiz({ questions: [validQuestion({ question: '' })] }, script)).toHaveLength(0);
    expect(validateQuiz({ questions: [validQuestion({ question: '   ' })] }, script)).toHaveLength(0);
    expect(validateQuiz({ questions: [validQuestion({ explanation: '' })] }, script)).toHaveLength(0);
    expect(validateQuiz({ questions: [validQuestion({ explanation: '  ' })] }, script)).toHaveLength(0);
    expect(
      validateQuiz({ questions: [validQuestion({ choices: ['alpha', 'beta', 'gamma', '  '] })] }, script)
    ).toHaveLength(0);
    expect(
      validateQuiz({ questions: [validQuestion({ choices: ['alpha', 'beta', 'gamma', ''] })] }, script)
    ).toHaveLength(0);
  });

  it('throws when the top level is unusable', () => {
    const script = makeScript();
    expect(() => validateQuiz(null, script)).toThrow();
    expect(() => validateQuiz('nope', script)).toThrow();
    expect(() => validateQuiz([], script)).toThrow();
    expect(() => validateQuiz({ questions: 'nope' }, script)).toThrow();
    expect(() => validateQuiz({}, script)).toThrow();
  });

  it('drops non-object question entries without throwing', () => {
    const script = makeScript();
    expect(validateQuiz({ questions: [null, 'nope', 42] }, script)).toHaveLength(0);
  });

  it('keeps valid questions alongside dropped ones in a mixed payload', () => {
    const script = makeScript();
    const good = validQuestion({ sceneIndex: 1, sectionTitle: 'Body A' });
    const badChoices = validQuestion({ sceneIndex: 2, sectionTitle: 'Body B', choices: ['a', 'b'] });
    const badScene = validQuestion({ sceneIndex: 99, sectionTitle: 'Body A' });
    const roadmap = validQuestion({ sceneIndex: 0, sectionTitle: 'Overview' });
    const result = validateQuiz({ questions: [good, badChoices, badScene, roadmap] }, script);
    expect(result).toHaveLength(1);
    expect(result[0].sceneIndex).toBe(1);
  });
});
