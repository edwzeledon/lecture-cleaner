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
});
