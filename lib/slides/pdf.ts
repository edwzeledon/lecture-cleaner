import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { InputError, ConfigurationError } from '@/lib/processing/errors';
import { checkExecutable, runAdapterCommand, runLocalAdapter, withPrivateDirectory } from '@/lib/processing/local-adapter';
import { throwIfInterrupted, type OperationContext } from '@/lib/processing/operation';

// Match the upload and deck rendering limits. Extracted text can be larger
// than the compressed PDF, so check its file size separately before reading.
const MAX_DECK_BYTES = 32 * 1024 * 1024;
const MAX_DECK_PAGES = 100;

export function checkPopplerInstalled(context?: OperationContext): Promise<boolean> {
  return runLocalAdapter(context, 'dependency', async ctx => {
    for (const executable of ['pdftoppm', 'pdfinfo', 'pdftotext']) {
      if (!await checkExecutable(executable, ['-v'], ctx)) return false;
    }
    return true;
  });
}

export function getPdfPageCount(pdfPath: string, context?: OperationContext): Promise<number> {
  return runLocalAdapter(context, 'probe', async ctx => {
    const { stdout } = await runAdapterCommand('pdfinfo', [pdfPath], ctx);
    // pdfinfo also prints user-supplied metadata, which may contain newlines.
    const fields = [...stdout.matchAll(/^Pages:[ \t]*(\d+)[ \t]*\r?$/gm)];
    const pages = fields.length === 1 ? Number(fields[0][1]) : NaN;
    if (!Number.isSafeInteger(pages) || pages < 1) throw new InputError('Invalid PDF page count.');
    return pages;
  });
}

/** Render every page of a PDF to PNG. Returns sorted absolute paths. */
export function renderPdfToPngs(pdfPath: string, outDir: string, context?: OperationContext): Promise<string[]> {
  return runLocalAdapter(context, 'pdf', async ctx => {
    await fs.mkdir(outDir, { recursive: true });
    await runAdapterCommand('pdftoppm', ['-png', '-r', '150', pdfPath, path.join(outDir, 'slide')], ctx);
    return (await fs.readdir(outDir))
      .filter(f => f.startsWith('slide') && f.endsWith('.png'))
      .sort() // pdftoppm zero-pads page numbers, so lexical sort == page order
      .map(f => path.join(outDir, f));
  });
}

/** Split raw pdftotext output into per-page strings (pages are separated by \f). */
export function splitPdfTextPages(raw: string): string[] {
  const pages = raw.split('\f').map(p => p.trim());
  if (pages.length > 0 && pages[pages.length - 1] === '') pages.pop();
  return pages;
}

export function extractPdfText(pdfPath: string, context?: OperationContext): Promise<string[]> {
  return runLocalAdapter(context, 'pdf', ctx => withPrivateDirectory('lecture-pdf-text-', ctx, async directory => {
    if ((await fs.stat(pdfPath)).size > MAX_DECK_BYTES) throw new InputError('Slide deck exceeds the 32MB limit.');
    const output = path.join(directory, 'pages.txt');
    await runAdapterCommand('pdftotext', ['-layout', pdfPath, output], ctx);
    if ((await fs.stat(output)).size > MAX_DECK_BYTES) throw new InputError('Extracted PDF text exceeds the 32MB limit.');
    throwIfInterrupted(ctx);
    const raw = await fs.readFile(output, 'utf8');
    throwIfInterrupted(ctx);
    // Bound split allocation even if a malformed file is all form feeds.
    let pages = 0;
    for (let i = raw.indexOf('\f'); i !== -1; i = raw.indexOf('\f', i + 1)) {
      if (++pages > MAX_DECK_PAGES) throw new InputError('Slide deck exceeds the 100-page limit.');
    }
    const text = splitPdfTextPages(raw);
    if (text.length > MAX_DECK_PAGES) throw new InputError('Slide deck exceeds the 100-page limit.');
    return text;
  }));
}

/** Convert a PPTX using a private LibreOffice profile, independent of GUI/other conversions. */
export function convertPptxToPdf(pptxPath: string, outDir: string, context?: OperationContext): Promise<string> {
  return runLocalAdapter(context, 'pdf', ctx => withPrivateDirectory('lecture-soffice-', ctx, async profile => {
    await fs.mkdir(outDir, { recursive: true });
    try {
      await runAdapterCommand('soffice', [
        '-env:UserInstallation=' + pathToFileURL(profile).href, '--headless', '--convert-to', 'pdf', '--outdir', outDir, pptxPath,
      ], ctx);
    } catch (error) {
      throwIfInterrupted(ctx);
      if (error instanceof ConfigurationError) {
        throw new ConfigurationError('PPTX conversion requires LibreOffice (soffice). Export your slides to PDF and re-upload.');
      }
      throw error;
    }
    const pdf = path.join(outDir, path.basename(pptxPath).replace(/\.pptx$/i, '.pdf'));
    await fs.access(pdf);
    return pdf;
  }));
}
