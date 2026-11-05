import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getVideoDuration } from '@/lib/ffmpeg';

function runFFmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`));
    });
  });
}

// Changing encoder behavior requires changing these settings or the revision.
export const SCENE_RENDER_SETTINGS = { revision: 1, width: 1280, height: 720, fps: 30,
  videoCodec: 'libx264', preset: 'fast', audioCodec: 'aac', audioBitrate: '160k', sampleRate: 44100, channels: 2 };
export const THUMBNAIL_WIDTH = 320;

export const SECTION_LEAD_IN_MS = 1500;
export const SLIDE_LEAD_IN_MS = 500;

/** Lead-in silence before a scene's narration: a long beat when a new section starts
 *  (including the very first scene), a short breath on every other slide change. */
export function leadInMsFor(prevSectionTitle: string | null, sectionTitle: string | undefined): number {
  return (sectionTitle ?? null) !== prevSectionTitle ? SECTION_LEAD_IN_MS : SLIDE_LEAD_IN_MS;
}

/**
 * Compose one scene: a still slide image shown for the duration of its narration audio,
 * preceded by leadInMs of silence so the slide is on screen before narration begins.
 * All scenes use identical encoding parameters so concatScenes can stream-copy.
 */
export async function renderScene(
  imagePath: string,
  audioPath: string,
  outputPath: string,
  leadInMs: number
): Promise<void> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const args = [
    '-loop', '1', '-i', imagePath,
    '-i', audioPath,
    '-c:v', SCENE_RENDER_SETTINGS.videoCodec, '-tune', 'stillimage', '-preset', SCENE_RENDER_SETTINGS.preset,
    '-c:a', SCENE_RENDER_SETTINGS.audioCodec, '-b:a', SCENE_RENDER_SETTINGS.audioBitrate,
    '-ar', String(SCENE_RENDER_SETTINGS.sampleRate), '-ac', String(SCENE_RENDER_SETTINGS.channels),
    '-pix_fmt', 'yuv420p', '-r', String(SCENE_RENDER_SETTINGS.fps),
    '-vf', `scale=${SCENE_RENDER_SETTINGS.width}:${SCENE_RENDER_SETTINGS.height}:force_original_aspect_ratio=decrease,pad=${SCENE_RENDER_SETTINGS.width}:${SCENE_RENDER_SETTINGS.height}:(ow-iw)/2:(oh-ih)/2:white`,
  ];
  if (leadInMs !== 0) {
    args.push('-af', `adelay=${leadInMs}:all=1`);
  }
  args.push('-shortest', '-y', outputPath);
  await runFFmpeg(args);
}

/** Concatenate identically-encoded scene files losslessly via the concat demuxer. */
export async function concatScenes(sceneFiles: string[], outputPath: string, workDir: string): Promise<void> {
  const listPath = path.join(workDir, 'concat_list.txt');
  fs.writeFileSync(
    listPath,
    sceneFiles
      .map((f) => {
        const p = path.resolve(f).replace(/'/g, "'\\''");
        return `file '${p}'`;
      })
      .join('\n')
  );
  await runFFmpeg(['-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-y', outputPath]);
}

function escapeMetadata(value: string): string {
  return value.replace(/([=;#\\&])/g, '\\$1').replace(/\n/g, ' ');
}

export function buildChapterMetadata(chapters: { title: string; start: number; end: number }[]): string {
  const blocks = chapters.map(
    (c) =>
      `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(c.start * 1000)}\nEND=${Math.round(
        c.end * 1000
      )}\ntitle=${escapeMetadata(c.title)}`
  );
  return `;FFMETADATA1\n${blocks.join('\n')}\n`;
}

export async function addChapters(inputPath: string, metadataPath: string, outputPath: string): Promise<void> {
  await runFFmpeg([
    '-i', inputPath, '-i', metadataPath,
    '-map_metadata', '1', '-codec', 'copy',
    '-y', outputPath,
  ]);
}

/** Sanity-check the final render: duration must match the sum of scene audio durations. */
export async function validateRender(outputPath: string, expectedDuration: number, toleranceSec = 2): Promise<void> {
  if (!fs.existsSync(outputPath)) throw new Error(`Render output missing: ${outputPath}`);
  const actual = await getVideoDuration(outputPath);
  if (Math.abs(actual - expectedDuration) > toleranceSec) {
    throw new Error(
      `Render duration mismatch: expected ~${expectedDuration.toFixed(1)}s, got ${actual.toFixed(1)}s`
    );
  }
}

/** Downscale a slide image to a thumbnail for browser preview. */
export async function makeThumbnail(imagePath: string, outputPath: string, width = THUMBNAIL_WIDTH): Promise<void> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await runFFmpeg([
    '-i', imagePath,
    '-vf', `scale=${width}:-2`,
    '-y', outputPath,
  ]);
}
