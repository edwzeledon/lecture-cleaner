import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { parseZoomTranscript } from '@/lib/transcript';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8');

describe('parseZoomTranscript', () => {
  it('parses a VTT transcript into ordered segments', () => {
    const segments = parseZoomTranscript(fixture('sample.vtt'));
    expect(segments).toHaveLength(4);
    expect(segments[0].start).toBe(0);
    expect(segments[0].end).toBe(5);
    expect(segments[0].text).toContain('Welcome to today');
    expect(segments[0].speaker).toBe('Professor');
    expect(segments[2].speaker).toBe('Student');
    // sorted by start time
    const starts = segments.map((s) => s.start);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('keeps valid JSON segments when other entries are malformed', () => {
    const segments = parseZoomTranscript(JSON.stringify([null, { text: 7 }, { text: ' valid ', start: 1, end: 2 }]));
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ text: 'valid', start: 1, end: 2 });
  });

  it('parses a Whisper-style JSON transcript', () => {
    const segments = parseZoomTranscript(fixture('sample.json'));
    expect(segments).toHaveLength(2);
    expect(segments[1].text).toContain('recursion');
    expect(segments[1].end).toBe(9);
  });

  it('returns an empty array for garbage input', () => {
    expect(parseZoomTranscript('not a transcript at all')).toEqual([]);
  });

  it('does not leave an orphaned ":" when consecutive same-speaker cues share a head token', () => {
    const vtt = `WEBVTT

00:00:00.000 --> 00:00:05.000
Professor: Welcome to class.

00:00:05.000 --> 00:00:10.000
Professor: Let's start with bubble sort.
`;
    const segments = parseZoomTranscript(vtt);
    for (const s of segments) {
      expect(s.text.startsWith(':')).toBe(false);
    }
  });
});
