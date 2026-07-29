import { describe, it, expect } from 'vitest';
import {
  isQuizManifest,
  buildCheckpoints,
  detectCheckpoint,
  groupQuestionsBySection,
  NATURAL_DELTA_MAX,
  END_GUARD,
} from '@/lib/player/quiz';
import type { QuizQuestion, SceneManifestEntry } from '@/lib/types';

function makeScene(overrides: Partial<SceneManifestEntry> = {}): SceneManifestEntry {
  return {
    index: 0,
    start: 0,
    end: 10,
    sectionTitle: '',
    title: 'Untitled',
    narration: '',
    thumbUrl: '/outputs/job-1/thumbs/scene-000.png',
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<QuizQuestion> = {}): QuizQuestion {
  return {
    sectionTitle: 'Intro',
    sceneIndex: 0,
    question: 'What is a heap?',
    choices: ['A', 'B', 'C', 'D'],
    correctIndex: 0,
    explanation: 'Because.',
    ...overrides,
  };
}

const validManifest = {
  version: 1,
  jobId: 'job-1',
  questions: [makeQuestion()],
};

describe('isQuizManifest', () => {
  it('accepts a valid manifest', () => {
    expect(isQuizManifest(validManifest)).toBe(true);
  });

  it('accepts a valid manifest with zero questions', () => {
    expect(isQuizManifest({ version: 1, jobId: 'job-1', questions: [] })).toBe(true);
  });

  it('rejects wrong version', () => {
    expect(isQuizManifest({ ...validManifest, version: 2 })).toBe(false);
  });

  it('rejects non-string jobId', () => {
    expect(isQuizManifest({ ...validManifest, jobId: 42 })).toBe(false);
  });

  it('rejects questions not an array', () => {
    expect(isQuizManifest({ ...validManifest, questions: 'nope' })).toBe(false);
  });

  it('rejects a question with 3 choices', () => {
    const bad = { ...validManifest, questions: [makeQuestion({ choices: ['A', 'B', 'C'] })] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects a question with 5 choices', () => {
    const bad = { ...validManifest, questions: [makeQuestion({ choices: ['A', 'B', 'C', 'D', 'E'] })] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects a non-integer correctIndex', () => {
    const bad = { ...validManifest, questions: [makeQuestion({ correctIndex: 1.5 })] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects a correctIndex outside 0-3', () => {
    const bad = { ...validManifest, questions: [makeQuestion({ correctIndex: 4 })] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects a non-integer sceneIndex', () => {
    const bad = { ...validManifest, questions: [makeQuestion({ sceneIndex: 1.5 })] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects a negative sceneIndex', () => {
    const bad = { ...validManifest, questions: [makeQuestion({ sceneIndex: -1 })] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects a question missing a required field', () => {
    const bad = { ...validManifest, questions: [{ ...makeQuestion(), explanation: undefined }] };
    expect(isQuizManifest(bad)).toBe(false);
  });

  it('rejects null', () => {
    expect(isQuizManifest(null)).toBe(false);
  });

  it('rejects undefined', () => {
    expect(isQuizManifest(undefined)).toBe(false);
  });

  it('rejects a primitive', () => {
    expect(isQuizManifest('quiz')).toBe(false);
    expect(isQuizManifest(42)).toBe(false);
  });
});

describe('buildCheckpoints', () => {
  const scenes: SceneManifestEntry[] = [
    makeScene({ index: 0, start: 0, end: 10, sectionTitle: 'Intro' }),
    makeScene({ index: 1, start: 10, end: 20, sectionTitle: 'Intro' }),
    makeScene({ index: 2, start: 20, end: 30, sectionTitle: 'Body' }),
    makeScene({ index: 3, start: 30, end: 40, sectionTitle: 'Outro' }),
  ];

  it('creates one checkpoint per question-bearing section at the group last-scene end', () => {
    const questions = [
      makeQuestion({ sectionTitle: 'Intro' }),
      makeQuestion({ sectionTitle: 'Body' }),
    ];
    const checkpoints = buildCheckpoints(scenes, questions, 100);
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]).toEqual({ sectionTitle: 'Intro', time: 20, questionIndices: [0] });
    expect(checkpoints[1]).toEqual({ sectionTitle: 'Body', time: 30, questionIndices: [1] });
  });

  it('skips sections without questions', () => {
    const questions = [makeQuestion({ sectionTitle: 'Body' })];
    const checkpoints = buildCheckpoints(scenes, questions, 100);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].sectionTitle).toBe('Body');
  });

  it('groups multiple questions for the same section into one checkpoint, ascending indices', () => {
    const questions = [
      makeQuestion({ sectionTitle: 'Body', question: 'Q1' }),
      makeQuestion({ sectionTitle: 'Intro', question: 'Q2' }),
      makeQuestion({ sectionTitle: 'Body', question: 'Q3' }),
    ];
    const checkpoints = buildCheckpoints(scenes, questions, 100);
    const body = checkpoints.find((c) => c.sectionTitle === 'Body');
    expect(body?.questionIndices).toEqual([0, 2]);
  });

  it('drops a checkpoint within END_GUARD of duration', () => {
    const questions = [makeQuestion({ sectionTitle: 'Outro' })];
    // Outro group's last scene ends at 40; duration 40.3 => 40 >= 40.3 - 0.5 (39.8) => dropped.
    const checkpoints = buildCheckpoints(scenes, questions, 40 + END_GUARD - 0.2);
    expect(checkpoints).toEqual([]);
  });

  it('keeps a checkpoint just outside END_GUARD of duration', () => {
    const questions = [makeQuestion({ sectionTitle: 'Outro' })];
    const checkpoints = buildCheckpoints(scenes, questions, 40 + END_GUARD + 0.2);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].time).toBe(40);
  });

  it('returns [] for empty questions', () => {
    expect(buildCheckpoints(scenes, [], 100)).toEqual([]);
  });

  it('returns [] for empty scenes', () => {
    expect(buildCheckpoints([], [makeQuestion()], 100)).toEqual([]);
  });

  it('sorts checkpoints by time ascending regardless of question order', () => {
    const questions = [
      makeQuestion({ sectionTitle: 'Body' }),
      makeQuestion({ sectionTitle: 'Intro' }),
    ];
    const checkpoints = buildCheckpoints(scenes, questions, 100);
    expect(checkpoints.map((c) => c.time)).toEqual([20, 30]);
  });

  it('attaches questions only to the FIRST group sharing a non-contiguous sectionTitle', () => {
    const nonContiguous: SceneManifestEntry[] = [
      makeScene({ index: 0, start: 0, end: 10, sectionTitle: 'Intro' }),
      makeScene({ index: 1, start: 10, end: 20, sectionTitle: 'Body' }),
      makeScene({ index: 2, start: 20, end: 30, sectionTitle: 'Intro' }),
    ];
    const questions = [makeQuestion({ sectionTitle: 'Intro' })];
    const checkpoints = buildCheckpoints(nonContiguous, questions, 100);
    expect(checkpoints).toHaveLength(1);
    // First "Intro" group's last scene ends at 10, not the second group's 30.
    expect(checkpoints[0].time).toBe(10);
    expect(checkpoints[0].questionIndices).toEqual([0]);
  });
});

describe('detectCheckpoint', () => {
  const checkpoints = [
    { sectionTitle: 'Intro', time: 20, questionIndices: [0] },
    { sectionTitle: 'Body', time: 30, questionIndices: [1] },
  ];
  const noneFired = new Set<number>();

  it('fires on a natural crossing of a checkpoint', () => {
    const result = detectCheckpoint(19.7, 20.1, checkpoints, noneFired);
    expect(result).toEqual(checkpoints[0]);
  });

  it('fires when currentTime === cp.time (inclusive upper bound)', () => {
    const result = detectCheckpoint(19.7, 20, checkpoints, noneFired);
    expect(result).toEqual(checkpoints[0]);
  });

  it('does not fire when prevTime === cp.time (exclusive lower bound)', () => {
    const result = detectCheckpoint(20, 20.3, checkpoints, noneFired);
    expect(result).toBeNull();
  });

  it('returns null on a forward jump greater than NATURAL_DELTA_MAX (scrub)', () => {
    const result = detectCheckpoint(5, 5 + NATURAL_DELTA_MAX + 0.1, checkpoints, noneFired);
    expect(result).toBeNull();
  });

  it('fires on a forward jump exactly at NATURAL_DELTA_MAX', () => {
    const result = detectCheckpoint(18, 18 + NATURAL_DELTA_MAX, checkpoints, noneFired);
    expect(result).toEqual(checkpoints[0]);
  });

  it('returns null on a backward jump (seek back)', () => {
    const result = detectCheckpoint(25, 10, checkpoints, noneFired);
    expect(result).toBeNull();
  });

  it('returns null on zero progress', () => {
    const result = detectCheckpoint(15, 15, checkpoints, noneFired);
    expect(result).toBeNull();
  });

  it('suppresses a checkpoint already in the fired set', () => {
    const fired = new Set<number>([20]);
    const result = detectCheckpoint(19.7, 20.1, checkpoints, fired);
    expect(result).toBeNull();
  });

  it('fires on natural rewatch after a seek-past that did not fire it', () => {
    // Seek-past never added 20 to the fired set (per spec: seeking past does not consume it).
    const result = detectCheckpoint(19, 20.5, checkpoints, noneFired);
    expect(result).toEqual(checkpoints[0]);
  });

  it('returns the earliest checkpoint when two are inside one delta', () => {
    const close = [
      { sectionTitle: 'Intro', time: 20, questionIndices: [0] },
      { sectionTitle: 'Body', time: 21, questionIndices: [1] },
    ];
    const result = detectCheckpoint(19.5, 21.4, close, noneFired);
    expect(result).toEqual(close[0]);
  });

  it('returns the earliest unfired checkpoint when the earliest one is already fired', () => {
    const close = [
      { sectionTitle: 'Intro', time: 20, questionIndices: [0] },
      { sectionTitle: 'Body', time: 21, questionIndices: [1] },
    ];
    const fired = new Set<number>([20]);
    const result = detectCheckpoint(19.5, 21.4, close, fired);
    expect(result).toEqual(close[1]);
  });

  it('returns null for an empty checkpoint list', () => {
    expect(detectCheckpoint(0, 1, [], noneFired)).toBeNull();
  });
});

describe('groupQuestionsBySection', () => {
  it('returns [] for empty questions', () => {
    expect(groupQuestionsBySection([])).toEqual([]);
  });

  it('groups multiple questions per section', () => {
    const questions = [
      makeQuestion({ sectionTitle: 'Intro' }),
      makeQuestion({ sectionTitle: 'Intro' }),
      makeQuestion({ sectionTitle: 'Body' }),
    ];
    const groups = groupQuestionsBySection(questions);
    expect(groups).toEqual([
      { sectionTitle: 'Intro', questionIndices: [0, 1] },
      { sectionTitle: 'Body', questionIndices: [2] },
    ]);
  });

  it('preserves first-appearance section order even when a title reappears non-contiguously', () => {
    const questions = [
      makeQuestion({ sectionTitle: 'Intro' }),
      makeQuestion({ sectionTitle: 'Body' }),
      makeQuestion({ sectionTitle: 'Intro' }),
    ];
    const groups = groupQuestionsBySection(questions);
    expect(groups).toEqual([
      { sectionTitle: 'Intro', questionIndices: [0, 2] },
      { sectionTitle: 'Body', questionIndices: [1] },
    ]);
  });
});
