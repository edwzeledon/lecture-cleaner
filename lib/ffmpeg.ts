import { checkExecutable, runAdapterCommand, runLocalAdapter } from '@/lib/processing/local-adapter';
import type { OperationContext } from '@/lib/processing/operation';

export function checkFFmpegInstalled(context?: OperationContext): Promise<boolean> {
  return checkExecutable('ffmpeg', ['-version'], context);
}

/** Probe container duration without decoding the entire video. */
export function getVideoDuration(inputFile: string, context?: OperationContext): Promise<number> {
  return runLocalAdapter(context, 'probe', async ctx => {
    const { stdout } = await runAdapterCommand('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', inputFile,
    ], ctx);
    const duration = Number(stdout.trim());
    if (!stdout.trim() || !Number.isFinite(duration) || duration < 0) throw new Error('Invalid video duration.');
    return duration;
  });
}
