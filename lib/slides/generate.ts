import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

/** Render a fallback slide (title + bullets) to a PNG via scripts/render_slide.py. */
export function renderGeneratedSlide(title: string, bullets: string[], outputPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const python = process.env.PYTHON || 'python3';
  const script = path.join(process.cwd(), 'scripts', 'render_slide.py');
  return new Promise((resolve, reject) => {
    const proc = spawn(python, [
      script,
      '--title', title,
      '--bullets', JSON.stringify(bullets),
      '--output', outputPath,
    ]);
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
