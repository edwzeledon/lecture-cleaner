import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { parseZoomTranscript } from '@/lib/transcript';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8');

describe('parseZoomTranscript', () => {
  it('parses a VTT transcript into ordered segments', () => {
    const segments = parseZoomTranscript(fixture('sample.vtt'));
    expect(segments).toHaveLength(1);
    expect(segments[0].start).toBe(0);
    expect(segments[0].end).toBe(24);
    expect(segments[0].text).toContain('Welcome to today');
    expect(segments[0].text).toContain('bubble sort');
    expect(segments[0].speaker).toBe('Professor');
    // sorted by start time
    const starts = segments.map((s) => s.start);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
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
});
