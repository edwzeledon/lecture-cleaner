import fs from 'node:fs/promises';
import path from 'node:path';
import { checkExecutable, runAdapterCommand, runLocalAdapter, withPrivateDirectory } from '@/lib/processing/local-adapter';
import type { OperationContext } from '@/lib/processing/operation';
import type { TtsEngine } from './types';

export const EDGE_TTS_VOICE = 'en-US-AndrewMultilingualNeural';

export class EdgeTtsEngine implements TtsEngine {
  readonly name = 'edge-tts';
  private python = process.env.PYTHON || 'python3';

  constructor(private voice: string = EDGE_TTS_VOICE) {}

  get cacheKey(): string { return JSON.stringify(['edge-tts-v1', this.voice]); }

  buildArgs(textFile: string, outputPath: string): string[] {
    return ['-m', 'edge_tts', '--voice', this.voice, '--file', textFile, '--write-media', outputPath];
  }

  synthesize(text: string, outputPath: string, context?: OperationContext): Promise<void> {
    return runLocalAdapter(context, 'tts', ctx => withPrivateDirectory('lecture-tts-', ctx, async directory => {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      const textFile = path.join(directory, 'narration.txt');
      await fs.writeFile(textFile, text, { mode: 0o600 });
      await runAdapterCommand(this.python, this.buildArgs(textFile, outputPath), ctx);
      if (!(await fs.stat(outputPath)).size) throw new Error('edge-tts produced no audio');
    }));
  }
}

export function checkEdgeTtsInstalled(context?: OperationContext): Promise<boolean> {
  return checkExecutable(process.env.PYTHON || 'python3', ['-c', 'import edge_tts'], context);
}
