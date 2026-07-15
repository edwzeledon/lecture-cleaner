import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { TtsEngine } from './types';

export const EDGE_TTS_VOICE = 'en-US-AndrewMultilingualNeural';

export class EdgeTtsEngine implements TtsEngine {
  readonly name = 'edge-tts';
  private python = process.env.PYTHON || 'python3';

  constructor(private voice: string = EDGE_TTS_VOICE) {}

  buildArgs(textFile: string, outputPath: string): string[] {
    return ['-m', 'edge_tts', '--voice', this.voice, '--file', textFile, '--write-media', outputPath];
  }

  async synthesize(text: string, outputPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const textFile = `${outputPath}.txt`;
    fs.writeFileSync(textFile, text, 'utf-8');
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(this.python, this.buildArgs(textFile, outputPath));
        let stderr = '';
        proc.stderr.on('data', (d) => (stderr += d.toString()));
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code !== 0) return reject(new Error(`edge-tts exited ${code}: ${stderr.slice(0, 300)}`));
          resolve();
        });
      });
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
        throw new Error('edge-tts produced no audio');
      }
    } finally {
      fs.rmSync(textFile, { force: true });
    }
  }
}

export async function checkEdgeTtsInstalled(): Promise<boolean> {
  const python = process.env.PYTHON || 'python3';
  return new Promise((resolve) => {
    const proc = spawn(python, ['-c', 'import edge_tts']);
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });
}
