import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { renderGeneratedSlide } from '@/lib/slides/generate';

describe('renderGeneratedSlide (requires Pillow)', () => {
  it('renders a title+bullets slide PNG', async () => {
    const out = path.resolve('.test-artifacts', 'gen-slide.png');
    await renderGeneratedSlide('Bubble Sort', ['Compare adjacent items', 'Swap when out of order'], out);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
  });

  it('handles empty bullets', async () => {
    const out = path.resolve('.test-artifacts', 'gen-slide-2.png');
    await renderGeneratedSlide('Student Q&A', [], out);
    expect(fs.existsSync(out)).toBe(true);
  });

  it('renders an index tab when a scene number is passed', async () => {
    const out = path.resolve('.test-artifacts', 'gen-slide-indexed.png');
    // A scene number drives the --index arg to render_slide.py (top-right tab).
    await renderGeneratedSlide('Roadmap', ['One', 'Two', 'Three'], out, 3);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
  });

  it('rejects with a useful error when the python interpreter is missing', async () => {
    const saved = process.env.PYTHON;
    process.env.PYTHON = '/nonexistent/python3';
    try {
      await expect(
        renderGeneratedSlide('T', ['b'], path.resolve('.test-artifacts', 'never.png'))
      ).rejects.toThrow();
    } finally {
      if (saved === undefined) delete process.env.PYTHON;
      else process.env.PYTHON = saved;
    }
  });
});
