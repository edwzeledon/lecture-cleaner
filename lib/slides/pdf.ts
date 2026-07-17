import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new Error(`${cmd} is not installed. Install poppler (brew install poppler / apt install poppler-utils) and retry.`));
      } else {
        reject(err);
      }
    });
    proc.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(0, 500)}`));
    });
  });
}

export async function checkPopplerInstalled(): Promise<boolean> {
  try {
    await run('pdftoppm', ['-v']);
    return true;
  } catch {
    return false;
  }
}

/** Render every page of a PDF to PNG. Returns sorted absolute paths. */
export async function renderPdfToPngs(pdfPath: string, outDir: string): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true });
  await run('pdftoppm', ['-png', '-r', '150', pdfPath, path.join(outDir, 'slide')]);
  return fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith('slide') && f.endsWith('.png'))
    .sort() // pdftoppm zero-pads page numbers, so lexical sort == page order
    .map((f) => path.join(outDir, f));
}

/** Split raw pdftotext output into per-page strings (pages are separated by \f). */
export function splitPdfTextPages(raw: string): string[] {
  const pages = raw.split('\f').map((p) => p.trim());
  if (pages.length > 0 && pages[pages.length - 1] === '') pages.pop(); // trailing \f
  return pages;
}

export async function extractPdfText(pdfPath: string): Promise<string[]> {
  const { stdout } = await run('pdftotext', ['-layout', pdfPath, '-']);
  return splitPdfTextPages(stdout);
}

/** Convert a PPTX to PDF via LibreOffice. Throws a user-actionable error if unavailable. */
export async function convertPptxToPdf(pptxPath: string, outDir: string): Promise<string> {
  fs.mkdirSync(outDir, { recursive: true });
  try {
    await run('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', outDir, pptxPath]);
  } catch {
    throw new Error(
      'PPTX conversion requires LibreOffice (soffice), which was not found. Export your slides to PDF and re-upload.'
    );
  }
  const pdf = path.join(outDir, path.basename(pptxPath).replace(/\.pptx$/i, '.pdf'));
  if (!fs.existsSync(pdf)) throw new Error('PPTX conversion produced no PDF');
  return pdf;
}
