import fs from 'node:fs/promises';
import path from 'node:path';
import { runAdapterCommand, runLocalAdapter } from '@/lib/processing/local-adapter';
import type { OperationContext } from '@/lib/processing/operation';

/** Render a title and bullets via Pillow. The optional 1-based scene number draws an index tab. */
export function renderGeneratedSlide(
  title: string, bullets: string[], outputPath: string, sceneNumber?: number, context?: OperationContext,
): Promise<void> {
  return runLocalAdapter(context, 'slide-render', async ctx => {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const python = process.env.PYTHON || 'python3';
    const script = path.join(process.cwd(), 'scripts', 'render_slide.py');
    const args = [script, '--title', title, '--bullets', JSON.stringify(bullets), '--output', outputPath];
    if (sceneNumber !== undefined) args.push('--index', String(sceneNumber));
    await runAdapterCommand(python, args, ctx);
    await fs.access(outputPath);
  });
}
