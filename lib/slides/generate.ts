import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * Render a fallback slide (title + bullets) to a PNG via scripts/render_slide.py.
 * When `sceneNumber` is provided (1-based), the renderer draws a top-right index tab.
 */
export function renderGeneratedSlide(
  title: string,
  bullets: string[],
  outputPath: string,
  sceneNumber?: number,
): Promise<void> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const python = process.env.PYTHON || 'python3';
  const script = path.join(process.cwd(), 'scripts', 'render_slide.py');
  const args = [
    script,
    '--title', title,
    '--bullets', JSON.stringify(bullets),
    '--output', outputPath,
  ];
  if (sceneNumber !== undefined) {
    args.push('--index', String(sceneNumber));
  }
  return new Promise((resolve, reject) => {
    const proc = spawn(python, args);
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`render_slide.py failed: ${stderr.slice(0, 300)}`));
      if (!fs.existsSync(outputPath)) return reject(new Error('render_slide.py produced no output'));
      resolve();
    });
  });
}
