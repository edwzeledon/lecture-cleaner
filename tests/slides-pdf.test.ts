import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { renderPdfToPngs, extractPdfText, splitPdfTextPages, getPdfPageCount } from '@/lib/slides/pdf';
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

it('Poppler page count includes blank pages', async () => {
  // No content streams on either page. Build a real PDF cross-reference table.
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...Array(2).fill('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> >>'),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += 'xref\n0 5\n0000000000 65535 f \n';
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const input = path.resolve('.test-artifacts/blank-pages.pdf');
  fs.writeFileSync(input, pdf);
  expect(await getPdfPageCount(input)).toBe(2);
  expect(await extractPdfText(input)).toEqual(['', '']);
});

it('health Poppler capability requires rendering, page count and text extraction together',async()=>{
  const {checkPopplerInstalled}=await import('../lib/slides/pdf');
  const {createOperationContext}=await import('../lib/processing/operation');const commands:string[]=[];
  const ctx=createOperationContext({emit(){},commandHost:{run:async command=>{commands.push(command);if(command==='pdftotext')throw Object.assign(new Error('missing'),{code:'ENOENT'});return {stdout:'',stderr:'',stderrTruncated:false};},drain:async()=>{},forceStop:async()=>{}}});
  try{expect(await checkPopplerInstalled(ctx)).toBe(false);expect(commands).toEqual(['pdftoppm','pdfinfo','pdftotext']);expect(commands).not.toContain('soffice');}finally{await ctx.scope.close();}
});
