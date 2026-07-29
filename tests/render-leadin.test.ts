import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// renderScene shells out to `ffmpeg` via child_process.spawn (lib/render/video.ts's
// internal runFFmpeg). We mock spawn here to assert on the exact arg array without
// running real ffmpeg. This file is separate from tests/render.test.ts, which exercises
// renderScene against real ffmpeg and must not have child_process mocked out from under it.
const spawnCalls: string[][] = [];

vi.mock('child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[]) => {
    spawnCalls.push(args);
    const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    proc.stderr = new EventEmitter();
    setImmediate(() => proc.emit('close', 0));
    return proc;
  }),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, mkdirSync: vi.fn() };
});

import { renderScene, leadInMsFor, SECTION_LEAD_IN_MS, SLIDE_LEAD_IN_MS } from '@/lib/render/video';

describe('leadInMsFor', () => {
  it('gives the very first scene (null prev) a section-length beat', () => {
    expect(leadInMsFor(null, 'Overview')).toBe(SECTION_LEAD_IN_MS);
  });

  it('gives a short breath when the section title stays the same', () => {
    expect(leadInMsFor('Overview', 'Overview')).toBe(SLIDE_LEAD_IN_MS);
  });

  it('gives a long beat when the section title changes', () => {
    expect(leadInMsFor('Overview', 'Merge sort')).toBe(SECTION_LEAD_IN_MS);
  });

  it('treats undefined sectionTitle consistently with null (coerced via ?? null)', () => {
    // Scene has no sectionTitle and prev is also "none": no change -> short breath.
    expect(leadInMsFor(null, undefined)).toBe(SLIDE_LEAD_IN_MS);
    // Leaving an actual section for "no section" is still a transition -> long beat.
    expect(leadInMsFor('Overview', undefined)).toBe(SECTION_LEAD_IN_MS);
    // Two consecutive section-less scenes: caller updates prevSectionTitle = scene.sectionTitle ?? null
    // between calls (undefined -> null), so the second call sees the same (null, undefined)
    // pair as the first assertion above -> stays a short breath, not a repeated section beat.
    const prevAfterUndefinedScene: string | null = null;
    expect(leadInMsFor(prevAfterUndefinedScene, undefined)).toBe(SLIDE_LEAD_IN_MS);
  });
});

describe('renderScene adelay wiring', () => {
  beforeEach(() => {
    spawnCalls.length = 0;
  });

  it('inserts adelay adjacent to the other output opts, immediately before -shortest', async () => {
    await renderScene('/img.png', '/audio.mp3', '/out.mp4', 1500);
    expect(spawnCalls).toHaveLength(1);
    const args = spawnCalls[0];

    expect(args).toEqual([
      '-loop', '1', '-i', '/img.png',
      '-i', '/audio.mp3',
      '-c:v', 'libx264', '-tune', 'stillimage', '-preset', 'fast',
      '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2',
      '-pix_fmt', 'yuv420p', '-r', '30',
      '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:white',
      '-af', 'adelay=1500:all=1',
      '-shortest',
      '-y', '/out.mp4',
    ]);
  });

  it('uses the SLIDE_LEAD_IN_MS value verbatim in the adelay filter', async () => {
    await renderScene('/img.png', '/audio.mp3', '/out.mp4', SLIDE_LEAD_IN_MS);
    const args = spawnCalls[0];
    const afIndex = args.indexOf('-af');
    expect(afIndex).toBeGreaterThan(-1);
    expect(args[afIndex + 1]).toBe('adelay=500:all=1');
  });

  it('omits -af entirely when leadInMs is 0', async () => {
    await renderScene('/img.png', '/audio.mp3', '/out.mp4', 0);
    const args = spawnCalls[0];
    expect(args).not.toContain('-af');
    // still ends with -shortest then the -y/output pair
    expect(args.slice(-3)).toEqual(['-shortest', '-y', '/out.mp4']);
  });
});
