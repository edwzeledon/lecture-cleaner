import { describe, it, expect } from 'vitest';
import { scenesToVtt } from '@/lib/player/vtt';
import type { SceneManifestEntry } from '@/lib/types';

function makeScene(overrides: Partial<SceneManifestEntry> = {}): SceneManifestEntry {
  return {
    index: 0,
    start: 0,
    end: 10,
    sectionTitle: '',
    title: 'Untitled',
    narration: 'Narration.',
    thumbUrl: '/outputs/job-1/thumbs/scene-000.png',
    ...overrides,
  };
}

describe('scenesToVtt', () => {
  it('emits only the WEBVTT header for an empty scenes array', () => {
    expect(scenesToVtt([])).toBe('WEBVTT\n\n');
  });

  it('starts with the WEBVTT signature followed by a blank line', () => {
    const vtt = scenesToVtt([makeScene()]);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
  });

  it('formats cue timings as HH:MM:SS.mmm', () => {
    const vtt = scenesToVtt([makeScene({ start: 65.5, end: 3725.25, narration: 'Hi.' })]);
    expect(vtt).toBe('WEBVTT\n\n00:01:05.500 --> 01:02:05.250\nHi.\n\n');
  });

  it('pads and rounds sub-millisecond times without overflowing the seconds field', () => {
    const vtt = scenesToVtt([makeScene({ start: 0, end: 1.0004, narration: 'A.' })]);
    expect(vtt).toContain('00:00:00.000 --> 00:00:01.000');
  });

  it('clamps negative starts to zero', () => {
    const vtt = scenesToVtt([makeScene({ start: -3, end: 5, narration: 'A.' })]);
    expect(vtt).toContain('00:00:00.000 --> 00:00:05.000');
  });

  it('keeps multiple scenes in array order, one cue each', () => {
    const vtt = scenesToVtt([
      makeScene({ index: 0, start: 0, end: 10, narration: 'First.' }),
      makeScene({ index: 1, start: 10, end: 20, narration: 'Second.' }),
      makeScene({ index: 2, start: 20, end: 30, narration: 'Third.' }),
    ]);
    expect(vtt).toBe(
      'WEBVTT\n\n' +
        '00:00:00.000 --> 00:00:10.000\nFirst.\n\n' +
        '00:00:10.000 --> 00:00:20.000\nSecond.\n\n' +
        '00:00:20.000 --> 00:00:30.000\nThird.\n\n',
    );
  });

  it('skips scenes whose narration is empty or whitespace-only', () => {
    const vtt = scenesToVtt([
      makeScene({ index: 0, start: 0, end: 10, narration: '' }),
      makeScene({ index: 1, start: 10, end: 20, narration: '   \n  ' }),
      makeScene({ index: 2, start: 20, end: 30, narration: 'Kept.' }),
    ]);
    expect(vtt).toBe('WEBVTT\n\n00:00:20.000 --> 00:00:30.000\nKept.\n\n');
  });

  it('forces end at least 0.5s past start when end <= start', () => {
    const vtt = scenesToVtt([makeScene({ start: 12, end: 12, narration: 'A.' })]);
    expect(vtt).toContain('00:00:12.000 --> 00:00:12.500');

    const inverted = scenesToVtt([makeScene({ start: 12, end: 4, narration: 'A.' })]);
    expect(inverted).toContain('00:00:12.000 --> 00:00:12.500');
  });

  it('neutralizes a literal --> inside narration so it cannot forge a timing line', () => {
    const vtt = scenesToVtt([makeScene({ start: 0, end: 5, narration: 'A --> B implies B.' })]);
    expect(vtt).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nA → B implies B.\n\n');
    expect(vtt.split('-->').length - 1).toBe(1);
  });

  it('collapses newlines inside narration so no blank line can terminate a cue', () => {
    const vtt = scenesToVtt([
      makeScene({ start: 0, end: 5, narration: 'One.\n\r\nTwo.\nThree.' }),
    ]);
    expect(vtt).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nOne. Two. Three.\n\n');
  });

  it('trims surrounding whitespace from the cue text', () => {
    const vtt = scenesToVtt([makeScene({ start: 0, end: 5, narration: '  Padded.  ' })]);
    expect(vtt).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nPadded.\n\n');
  });
});
