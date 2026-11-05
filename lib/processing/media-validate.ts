import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';

const execute = promisify(execFile);
export interface MediaMetadata { duration: number }
interface Probe {
  streams?: { codec_type?: string; disposition?: { attached_pic?: number } }[];
  format?: { duration?: string };
}

async function validate(filePath: string, video: boolean): Promise<MediaMetadata> {
  const input = path.resolve(filePath);
  // execFile rejects both spawn failures and nonzero exit statuses. No shell interpolation.
  const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration:stream=codec_type:stream_disposition=attached_pic', '-of', 'json', input],
  { maxBuffer: 1024 * 1024 });
  const probe = JSON.parse(stdout) as Probe;
  if (!probe.streams?.some((stream) => stream.codec_type === 'audio')) throw new Error('Media is missing an audio stream');
  if (video && !probe.streams.some((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic)) {
    throw new Error('Media is missing a video stream');
  }
  const duration = Number(probe.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Media duration must be positive');
  const maps = video ? ['-map', '0:V:0', '-map', '0:a:0'] : ['-map', '0:a:0'];
  const decoded = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode',
    '-i', input, ...maps, '-progress', 'pipe:1', '-stats_period', '60', '-nostats', '-f', 'null', '-'],
  { maxBuffer: 4 * 1024 * 1024 });
  const times = [...decoded.stdout.matchAll(/^out_time_us=(\d+)$/gm)];
  const decodedDuration = Number(times.at(-1)?.[1]) / 1_000_000;
  // A truncated MP3 can decode successfully while its Xing header advertises the full duration.
  // Permit encoder padding/timestamp rounding, but require the decoded timeline to reach the end.
  if (!Number.isFinite(decodedDuration) || decodedDuration <= 0
    || decodedDuration < duration - Math.max(0.1, duration * 0.01)) {
    throw new Error('Media decode duration is incomplete');
  }
  return { duration };
}

export async function validateAudio(filePath: string): Promise<MediaMetadata> {
  return validate(filePath, false);
}

export async function validateVideo(filePath: string, expectedDuration?: number): Promise<MediaMetadata> {
  if (expectedDuration !== undefined && (!Number.isFinite(expectedDuration) || expectedDuration <= 0)) {
    throw new Error('Expected video duration must be positive');
  }
  const metadata = await validate(filePath, true);
  // Match the existing renderer's two-second allowance for muxing and frame boundaries.
  if (expectedDuration !== undefined && Math.abs(metadata.duration - expectedDuration) > 2) {
    throw new Error(`Video duration mismatch: expected ${expectedDuration}s, got ${metadata.duration}s`);
  }
  return metadata;
}
