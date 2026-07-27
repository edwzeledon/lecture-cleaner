import { describe, it, expect } from 'vitest';
import { findActiveSceneIndex, formatTimestamp, groupBySection, searchScenes } from '@/lib/player/scenes';
import type { SceneManifestEntry } from '@/lib/types';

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

const scenes: SceneManifestEntry[] = [
  makeScene({ index: 0, start: 0, end: 10, sectionTitle: 'Intro', title: 'Welcome', narration: 'Hello everyone and welcome to the lecture.' }),
  makeScene({ index: 1, start: 10, end: 20, sectionTitle: 'Intro', title: 'Roadmap', narration: 'Today we will cover heaps and stacks.' }),
  makeScene({ index: 2, start: 20, end: 30, sectionTitle: 'Body', title: 'Heaps', narration: 'A heap is a tree-based structure.' }),
];

describe('findActiveSceneIndex', () => {
  it('returns -1 for an empty scenes array', () => {
    expect(findActiveSceneIndex(0, [])).toBe(-1);
  });

  it('treats t === start as belonging to that scene (inclusive lower bound)', () => {
    expect(findActiveSceneIndex(10, scenes)).toBe(1);
    expect(findActiveSceneIndex(20, scenes)).toBe(2);
  });

  it('treats t === end as belonging to the NEXT scene (exclusive upper bound)', () => {
    expect(findActiveSceneIndex(9.999, scenes)).toBe(0);
  });

  it('clamps negative t to the first scene', () => {
    expect(findActiveSceneIndex(-5, scenes)).toBe(0);
  });

  it('clamps t past the end of the last scene to the last scene', () => {
    expect(findActiveSceneIndex(9999, scenes)).toBe(2);
  });

  it('finds the correct scene for a mid-scene time', () => {
    expect(findActiveSceneIndex(25, scenes)).toBe(2);
  });
});

describe('groupBySection', () => {
  it('returns an empty array for an empty input', () => {
    expect(groupBySection([])).toEqual([]);
  });

  it('groups contiguous runs of the same sectionTitle', () => {
    const groups = groupBySection(scenes);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({ sectionTitle: 'Intro', scenes: [scenes[0], scenes[1]] });
    expect(groups[1]).toEqual({ sectionTitle: 'Body', scenes: [scenes[2]] });
  });

  it('starts a NEW group when a sectionTitle reappears non-contiguously', () => {
    const reappearing = [
      makeScene({ index: 0, sectionTitle: 'Intro' }),
      makeScene({ index: 1, sectionTitle: 'Body' }),
      makeScene({ index: 2, sectionTitle: 'Intro' }),
    ];
    const groups = groupBySection(reappearing);
    expect(groups).toHaveLength(3);
    expect(groups.map((g) => g.sectionTitle)).toEqual(['Intro', 'Body', 'Intro']);
  });

  it('groups scenes with an absent (empty string) sectionTitle contiguously', () => {
    const noSection = [
      makeScene({ index: 0, sectionTitle: '' }),
      makeScene({ index: 1, sectionTitle: '' }),
    ];
    const groups = groupBySection(noSection);
    expect(groups).toEqual([{ sectionTitle: '', scenes: noSection }]);
  });
});

describe('searchScenes', () => {
  it('returns [] for an empty query', () => {
    expect(searchScenes('', scenes)).toEqual([]);
  });

  it('returns [] for a whitespace-only query', () => {
    expect(searchScenes('   ', scenes)).toEqual([]);
  });

  it('trims leading/trailing whitespace and returns same results as trimmed query', () => {
    const trimmedResults = searchScenes('heap', scenes);
    const paddedResults = searchScenes('  heap  ', scenes);
    expect(paddedResults).toHaveLength(trimmedResults.length);
    for (let i = 0; i < trimmedResults.length; i++) {
      expect(paddedResults[i].scene.index).toBe(trimmedResults[i].scene.index);
      expect(paddedResults[i].match).toBe(trimmedResults[i].match);
      expect(paddedResults[i].before).toBe(trimmedResults[i].before);
      expect(paddedResults[i].after).toBe(trimmedResults[i].after);
    }
  });

  it('is case-insensitive and matches narration', () => {
    const results = searchScenes('HEAP', scenes);
    expect(results).toHaveLength(2); // scene 1 narration mentions "heaps", scene 2 title+narration mention "Heaps"
    expect(results[0].scene.index).toBe(1);
    expect(results[0].match).toBe('heap'); // preserves original-source case
    expect(results[1].scene.index).toBe(2);
  });

  it('matches title when narration does not contain the query', () => {
    const results = searchScenes('roadmap', scenes);
    expect(results).toHaveLength(1);
    expect(results[0].scene.index).toBe(1);
    expect(results[0].match).toBe('Roadmap');
  });

  it('matches sectionTitle when neither narration nor title contain the query', () => {
    const results = searchScenes('body', scenes);
    expect(results).toHaveLength(1);
    expect(results[0].scene.index).toBe(2);
    expect(results[0].match).toBe('Body');
  });

  it('returns at most one result per scene (first match wins, narration before title before sectionTitle)', () => {
    const s = makeScene({ index: 0, sectionTitle: 'Stacks', title: 'Stacks overview', narration: 'We discuss stacks today.' });
    const results = searchScenes('stacks', [s]);
    expect(results).toHaveLength(1);
    expect(results[0].match).toBe('stacks'); // narration's occurrence wins over title/sectionTitle
  });

  it('builds a snippet of before/match/after with ~80 total chars, centered on the match', () => {
    const long = makeScene({
      index: 0,
      narration:
        'A'.repeat(100) + 'NEEDLE' + 'B'.repeat(100),
    });
    const results = searchScenes('needle', [long]);
    expect(results).toHaveLength(1);
    const { before, match, after } = results[0];
    expect(match).toBe('NEEDLE');
    expect(before.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    expect(before.endsWith('A')).toBe(true);
    expect(after.startsWith('B')).toBe(true);
    // total snippet length should be roughly 80 chars, not the whole 206-char string
    expect(before.length + match.length + after.length).toBeLessThan(100);
  });

  it('does not overflow at string edges (match at the very start)', () => {
    const s = makeScene({ index: 0, narration: 'needle right at the start of this narration text.' });
    const results = searchScenes('needle', [s]);
    expect(results[0].before).toBe('');
    expect(results[0].match).toBe('needle');
    expect(results[0].after.length).toBeGreaterThan(0);
  });

  it('does not overflow at string edges (match at the very end)', () => {
    const s = makeScene({ index: 0, narration: 'this narration text ends with the word needle' });
    const results = searchScenes('needle', [s]);
    expect(results[0].after).toBe('');
    expect(results[0].match).toBe('needle');
    expect(results[0].before.length).toBeGreaterThan(0);
  });
});

describe('formatTimestamp', () => {
  it('formats sub-hour times as m:ss', () => {
    expect(formatTimestamp(0)).toBe('0:00');
    expect(formatTimestamp(9.7)).toBe('0:09');
    expect(formatTimestamp(75)).toBe('1:15');
    expect(formatTimestamp(600)).toBe('10:00');
  });

  it('formats times past an hour as h:mm:ss', () => {
    expect(formatTimestamp(3600)).toBe('1:00:00');
    expect(formatTimestamp(3725)).toBe('1:02:05');
  });

  it('clamps negative and non-finite input to 0:00', () => {
    expect(formatTimestamp(-5)).toBe('0:00');
    expect(formatTimestamp(Number.NaN)).toBe('0:00');
  });
});
