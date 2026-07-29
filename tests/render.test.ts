import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  renderScene, concatScenes, buildChapterMetadata, addChapters, validateRender, makeThumbnail,
} from '@/lib/render/video';
import { getVideoDuration } from '@/lib/ffmpeg';
import { fixturePng, fixtureSilence } from './helpers/fixtures';

const OUT = path.resolve('.test-artifacts', 'render');

describe('buildChapterMetadata', () => {
  it('emits ffmetadata with millisecond timebase', () => {
    const meta = buildChapterMetadata([
      { title: 'Intro', start: 0, end: 12.5 },
      { title: 'Student Q&A', start: 12.5, end: 30 },
    ]);
    expect(meta.startsWith(';FFMETADATA1')).toBe(true);
    expect(meta).toContain('TIMEBASE=1/1000');
    expect(meta).toContain('START=12500');
    expect(meta).toContain('title=Student Q\\&A'); // ffmetadata escapes special chars
  });
});

describe('render integration (requires ffmpeg)', () => {
  it('renders a scene, concatenates two, adds chapters, validates duration', async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const scene1 = path.join(OUT, 'scene1.mp4');
    const scene2 = path.join(OUT, 'scene2.mp4');
    await renderScene(fixturePng(), fixtureSilence(), scene1, 0);
    await renderScene(fixturePng(), fixtureSilence(), scene2, 0);
    expect(await getVideoDuration(scene1)).toBeGreaterThan(0.5);

    const joined = path.join(OUT, 'joined.mp4');
    await concatScenes([scene1, scene2], joined, OUT);
    const total = await getVideoDuration(joined);
    expect(total).toBeGreaterThan(1.5);
    expect(total).toBeLessThan(3.5);

    const metaPath = path.join(OUT, 'chapters.txt');
    fs.writeFileSync(metaPath, buildChapterMetadata([{ title: 'All', start: 0, end: total }]));
    const final = path.join(OUT, 'final.mp4');
    await addChapters(joined, metaPath, final);
    expect(fs.statSync(final).size).toBeGreaterThan(0);

    await validateRender(final, total); // within default tolerance
    await expect(validateRender(final, total + 60)).rejects.toThrow(/duration/i);
  });

  it('grows the rendered clip by the lead-in pad', async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const bare = path.join(OUT, 'lead-none.mp4');
    const padded = path.join(OUT, 'lead-1500.mp4');
    await renderScene(fixturePng(), fixtureSilence(), bare, 0);
    await renderScene(fixturePng(), fixtureSilence(), padded, 1500);
    const growth = (await getVideoDuration(padded)) - (await getVideoDuration(bare));
    expect(growth).toBeGreaterThan(1.3);
    expect(growth).toBeLessThan(1.7);
  });
});

describe('makeThumbnail', () => {
  it('downscales PNG fixture to smaller output', async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const input = fixturePng();
    const output = path.join(OUT, 'thumbnail.png');

    // Get source size
    const sourceSize = fs.statSync(input).size;
    expect(sourceSize).toBeGreaterThan(0);

    // Create thumbnail
    await makeThumbnail(input, output);

    // Verify output exists, non-zero, and smaller than source
    expect(fs.existsSync(output)).toBe(true);
    const outputSize = fs.statSync(output).size;
    expect(outputSize).toBeGreaterThan(0);
    expect(outputSize).toBeLessThan(sourceSize);
  });
});
