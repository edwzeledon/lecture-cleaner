import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { renderPdfToPngs, extractPdfText, splitPdfTextPages } from '@/lib/slides/pdf';
import { fixturePdf } from './helpers/fixtures';

describe('splitPdfTextPages', () => {
  it('splits pdftotext output on form feeds and drops the trailing empty page', () => {
    expect(splitPdfTextPages('page one\f page two \f')).toEqual(['page one', 'page two']);
  });
  it('keeps blank interior pages', () => {
    expect(splitPdfTextPages('a\f\fb\f')).toEqual(['a', '', 'b']);
  });
});

describe('pdf integration (requires poppler + Pillow)', () => {
  it('renders each PDF page to a PNG, sorted', async () => {
    const outDir = path.resolve('.test-artifacts', 'pdf-out');
    const pngs = await renderPdfToPngs(fixturePdf(), outDir);
    expect(pngs).toHaveLength(2);
    for (const p of pngs) expect(fs.statSync(p).size).toBeGreaterThan(0);
    expect(pngs).toEqual([...pngs].sort());
  });

  it('extracts one text entry per page', async () => {
    const texts = await extractPdfText(fixturePdf());
    expect(texts).toHaveLength(2); // raster fixture → empty strings, but page count must match
  });
});
