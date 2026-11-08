import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import type { Run } from '@/lib/db/job-runs';
import { jobsDataDir } from '@/lib/paths';
import { extractPdfText, getPdfPageCount, renderPdfToPngs } from '@/lib/slides/pdf';
import { artifactFingerprint, getSelectedArtifact, selectPublishedArtifact } from './artifact-store';
import { InputError, isInterruption, OwnershipLostError } from './errors';
import { runOperation, throwIfInterrupted, type OperationContext } from './operation';
import { validatePng } from './png-validate';

export interface DeckMember { path: string; sha256: string; size: number }
export interface DeckManifest {
  version: 1; sourceSha256: string; extractionRevision: string; pageCount: number;
  text: DeckMember; pages: Array<DeckMember & { page: number }>;
}
export interface DeckBundle { directory: string; manifest: DeckManifest; texts: string[] }

const EXTRACTION_REVISION = 'poppler-png-150dpi-text-v1';
const MAX_DECK_BYTES = 32 * 1024 * 1024;
const MAX_DECK_PAGES = 100;
const MANIFEST = 'manifest.json';

function invalid(): never { throw new InputError('Invalid or incomplete source deck bundle.'); }

// Reject aliases as well as escapes, so every manifest member has exactly one name.
function memberPath(directory: string, member: string): string {
  if (typeof member !== 'string' || !member || member.includes('\\') || path.isAbsolute(member) ||
      path.win32.isAbsolute(member) || path.posix.normalize(member) !== member ||
      member.split('/').some(part => part === '.' || part === '..' || !part)) invalid();
  const absolute = path.resolve(directory, member);
  if (!absolute.startsWith(path.resolve(directory) + path.sep)) invalid();
  return absolute;
}

async function regularMember(directory: string, member: string): Promise<string> {
  const absolute = memberPath(directory, member);
  let current = directory;
  const root = await fs.lstat(current);
  if (!root.isDirectory() || root.isSymbolicLink()) invalid();
  const parts = member.split('/');
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) invalid();
  }
  return absolute;
}

// The operation's pre-acquisition barrier joins this stream and every local FS operation on abort.
async function digest(file: string, ctx: OperationContext): Promise<string> {
  throwIfInterrupted(ctx);
  const hash = createHash('sha256');
  const stream = createReadStream(file, { signal: ctx.signal });
  try {
    for await (const chunk of stream) { throwIfInterrupted(ctx); hash.update(chunk); }
    throwIfInterrupted(ctx);
    return hash.digest('hex');
  } finally {
    stream.destroy();
    await finished(stream).catch(() => {});
  }
}

async function describeMember(directory: string, relative: string, ctx: OperationContext): Promise<DeckMember> {
  throwIfInterrupted(ctx);
  const file = await regularMember(directory, relative);
  const stat = await fs.stat(file);
  if (!Number.isSafeInteger(stat.size) || stat.size <= 0) invalid();
  return { path: relative, size: stat.size, sha256: await digest(file, ctx) };
}

async function validateBundle(
  directory: string, sourceSha256: string, ctx: OperationContext,
): Promise<DeckBundle> {
  throwIfInterrupted(ctx);
  const manifestFile = await regularMember(directory, MANIFEST);
  // A legitimate 100-page manifest is small; bound untrusted JSON allocation.
  if ((await fs.stat(manifestFile)).size > 1024 * 1024) invalid();
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as DeckManifest;
  if (!manifest || manifest.version !== 1 || manifest.sourceSha256 !== sourceSha256 ||
      manifest.extractionRevision !== EXTRACTION_REVISION || !Number.isSafeInteger(manifest.pageCount) ||
      manifest.pageCount < 1 || manifest.pageCount > MAX_DECK_PAGES || !Array.isArray(manifest.pages) ||
      manifest.pages.length !== manifest.pageCount || !manifest.text) invalid();
  const names = new Set([MANIFEST]);
  const ids = new Set<number>();
  for (const page of manifest.pages) {
    if (!page || !Number.isSafeInteger(page.page) || page.page < 1 || page.page > manifest.pageCount || ids.has(page.page)) invalid();
    ids.add(page.page);
  }
  for (const member of [manifest.text, ...manifest.pages]) {
    if (!member || !Number.isSafeInteger(member.size) || member.size <= 0 ||
        typeof member.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(member.sha256)) invalid();
    memberPath(directory, member.path);
    if (names.has(member.path)) invalid();
    names.add(member.path);
    const actual = await describeMember(directory, member.path, ctx);
    if (actual.size !== member.size || actual.sha256 !== member.sha256) invalid();
  }
  const textFile = memberPath(directory, manifest.text.path);
  if (manifest.text.size > MAX_DECK_BYTES) invalid();
  const texts: unknown = JSON.parse(await fs.readFile(textFile, 'utf8'));
  if (!Array.isArray(texts) || texts.length !== manifest.pageCount || texts.some(text => typeof text !== 'string')) invalid();
  for (const page of manifest.pages) {
    throwIfInterrupted(ctx);
    validatePng(memberPath(directory, page.path));
  }
  manifest.pages.sort((a, b) => a.page - b.page);
  throwIfInterrupted(ctx);
  return { directory, manifest, texts };
}

export function deckPagePath(bundle: DeckBundle, page: number): string {
  if (!Number.isSafeInteger(page) || page < 1 || page > bundle.manifest.pageCount) invalid();
  const member = bundle.manifest.pages.find(member => member.page === page);
  if (!member) invalid();
  return memberPath(bundle.directory, member.path);
}

export function ensureDeckBundle(
  run: Run, pdfPath: string, context: OperationContext,
  options: { checkpoint?: (key: string, path: string) => Promise<void> } = {},
): Promise<DeckBundle> {
  return runOperation(context, 'pdf', async ctx => {
    // Register before even mkdir/mkdtemp/hash acquisition. runOperation races abort,
    // but may not settle until this callback has joined local work and cleanup.
    let release!: () => void;
    ctx.scope.track(new Promise<void>(resolve => { release = resolve; }));
    let staging: string | undefined;
    try {
      throwIfInterrupted(ctx);
      if ((await fs.stat(pdfPath)).size > MAX_DECK_BYTES) throw new InputError('Slide deck exceeds the 32MB limit.');
      const sourceSha256 = await digest(pdfPath, ctx);
      const fingerprint = artifactFingerprint([sourceSha256, EXTRACTION_REVISION]);
      const parent = path.resolve(jobsDataDir(), run.jobId, 'work');
      const selected = await getSelectedArtifact(run.jobId, 'deck_bundle', fingerprint);
      throwIfInterrupted(ctx);
      if (selected?.outcome === 'available') {
        const directory = path.dirname(selected.filePath);
        try {
          if (path.dirname(directory) !== parent || path.basename(selected.filePath) !== MANIFEST) invalid();
          return await validateBundle(directory, sourceSha256, ctx);
        } catch (error) {
          throwIfInterrupted(ctx);
          if (isInterruption(error)) throw error;
          // An invalid member invalidates the whole bundle, never a partial repair.
        }
      }
      const pageCount = await getPdfPageCount(pdfPath, ctx);
      if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > MAX_DECK_PAGES) {
        throw new InputError('Slide deck exceeds the 100-page limit or has an invalid page count.');
      }
      await fs.mkdir(parent, { recursive: true });
      throwIfInterrupted(ctx);
      staging = await fs.mkdtemp(path.join(parent, '.deck-bundle-'));
      throwIfInterrupted(ctx);
      const texts = await extractPdfText(pdfPath, ctx);
      if (texts.length !== pageCount || texts.some(text => typeof text !== 'string')) invalid();
      const pageDirectory = path.join(staging, 'pages');
      const rendered = await renderPdfToPngs(pdfPath, pageDirectory, ctx);
      if (rendered.length !== pageCount) invalid();
      const numbered = new Map<number, string>();
      for (const file of rendered) {
        const match = /^slide-(\d+)\.png$/.exec(path.basename(file));
        const page = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(page) || page < 1 || page > pageCount || numbered.has(page) ||
            path.dirname(path.resolve(file)) !== pageDirectory) invalid();
        numbered.set(page, path.relative(staging, file));
      }
      const text = JSON.stringify(texts);
      if (Buffer.byteLength(text) > MAX_DECK_BYTES) throw new InputError('Extracted PDF text exceeds the 32MB limit.');
      throwIfInterrupted(ctx);
      await fs.writeFile(path.join(staging, 'texts.json'), text);
      const manifest: DeckManifest = { version: 1, sourceSha256, extractionRevision: EXTRACTION_REVISION,
        pageCount, text: await describeMember(staging, 'texts.json', ctx), pages: [] };
      for (let page = 1; page <= pageCount; page++) {
        const relative = numbered.get(page);
        if (!relative) invalid();
        manifest.pages.push({ ...await describeMember(staging, relative, ctx), page });
      }
      await fs.writeFile(path.join(staging, MANIFEST), JSON.stringify(manifest));
      await validateBundle(staging, sourceSha256, ctx);
      await options.checkpoint?.('deck_bundle:before-rename', path.join(staging, MANIFEST));
      throwIfInterrupted(ctx);
      const directory = path.join(parent, `deck-bundle-${randomUUID()}`);
      await fs.rename(staging, directory);
      staging = undefined; // Published orphans are immutable and are never cleaned here.
      throwIfInterrupted(ctx);
      const manifestFile = path.join(directory, MANIFEST);
      await options.checkpoint?.('deck_bundle', manifestFile);
      throwIfInterrupted(ctx);
      const selection = await selectPublishedArtifact(run, 'deck_bundle', manifestFile, fingerprint, ctx);
      if (selection === 'lost-ownership') throw new OwnershipLostError();
      return { directory, manifest, texts };
    } finally {
      try { if (staging) await fs.rm(staging, { recursive: true, force: true }); }
      finally { release(); }
    }
  });
}
