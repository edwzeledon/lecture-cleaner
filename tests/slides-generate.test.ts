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

  it('the scene number reaches the renderer and changes the output', async () => {
    // Same title/bullets, rendered with and without the scene number. The --index
    // arg draws the top-right tab, so the two PNGs MUST differ — proving the arg
    // is threaded through to (and consumed by) render_slide.py.
    const plain = path.resolve('.test-artifacts', 'gen-slide-noindex.png');
    const indexed = path.resolve('.test-artifacts', 'gen-slide-indexed.png');
    await renderGeneratedSlide('Roadmap', ['One', 'Two', 'Three'], plain);
    await renderGeneratedSlide('Roadmap', ['One', 'Two', 'Three'], indexed, 3);
    const a = fs.readFileSync(plain);
    const b = fs.readFileSync(indexed);
    expect(b.length).toBeGreaterThan(1000);
    expect(a.equals(b)).toBe(false);
  });

  it('renders a long unbroken title without crashing (width-fit guard)', async () => {
    // A 72-char single token would blow past the title column at full 88px scale.
    // The guard shrinks to the floor then ellipsizes; we assert it renders a valid
    // PNG (no throw, no clip-crash). The horizontal-fit invariant itself is
    // covered by the Python-level check in the width guard.
    const out = path.resolve('.test-artifacts', 'gen-slide-longtitle.png');
    const title = 'Supercalifragilisticexpialidociousantidisestablishmentarianismfloccinauc';
    await renderGeneratedSlide(title, ['A normal bullet line'], out, 5);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
  });

  it('renders a slide with many single-line bullets without crashing (vertical overflow guard)', async () => {
    // 16 short bullets at the type-scale floor overflow the 720px canvas vertically.
    // fit_layout's floor branch must drop trailing bullets and swap in an
    // "... +N more" marker rather than let rows render off-canvas or crash.
    const out = path.resolve('.test-artifacts', 'gen-slide-overflow-bullets.png');
    const bullets = Array.from({ length: 16 }, (_, i) => `Point number ${i + 1} in the list`);
    await renderGeneratedSlide('A Lecture With Many Takeaways', bullets, out);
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
