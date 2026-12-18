import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import * as db from '@/lib/db';
import type { Run } from '@/lib/db/job-runs';
import type { CommandHost } from '@/lib/processing/command-types';
import { createOperationContext, type OperationContext } from '@/lib/processing/operation';
import { OwnershipLostError, ShutdownError } from '@/lib/processing/errors';
import { artifactFingerprint, hashFile, publishArtifact } from '@/lib/processing/artifact-store';
import { ensureDeckBundle, deckPagePath, type DeckBundle, type DeckManifest } from '@/lib/processing/deck-bundle';

// Real small PNGs, with distinct pixels and correct chunk checksums.
function png(pixel: number, height = 1) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length); body.copy(result, 4); result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, pixel, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
}

let dir: string;
let pdf: string;
let run: Run;
let count: number;
let rawText: string;
let pageIds: Array<number | string>;
let calls: string[];
let sameImages: boolean;
let invalidPng: boolean;
let incompleteRaster: boolean;
let previous: { db?: string; jobs?: string };
const contexts: OperationContext[] = [];
const now = 1_800_000_000_000;
const host: CommandHost = {
  async run(command, args) {
    calls.push(command);
    if (command === 'pdfinfo') return { stdout: `Pages: ${count}\n`, stderr: '', stderrTruncated: false };
    if (command === 'pdftotext') await fs.writeFile(args[args.length - 1], rawText);
    else if (command === 'pdftoppm') {
      const prefix = args[args.length - 1];
      for (const page of pageIds) await fs.writeFile(`${prefix}-${page}.png`, invalidPng ? 'bad' : png(sameImages ? 1 : Number(page), incompleteRaster ? 2 : 1));
    } else throw new Error(`Unexpected command ${command}`);
    return { stdout: '', stderr: '', stderrTruncated: false };
  },
  async drain() {}, async forceStop() {},
};
function context(signal?: AbortSignal) {
  const ctx = createOperationContext({ signal, commandHost: host, emit: () => {} });
  contexts.push(ctx);
  return ctx;
}
const ensure = (options?: Parameters<typeof ensureDeckBundle>[3], ctx = context()) => ensureDeckBundle(run, pdf, ctx, options);
async function manifestPath(bundle: DeckBundle) { return path.join(bundle.directory, 'manifest.json'); }
async function rewrite(bundle: DeckBundle, change: (m: DeckManifest) => void) {
  const file = await manifestPath(bundle);
  const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as DeckManifest;
  change(manifest);
  await fs.writeFile(file, JSON.stringify(manifest));
  // Re-sign to reach structural/member validation rather than the manifest hash gate.
  db.getDatabase().prepare('UPDATE selected_artifacts SET sha256=?, size=? WHERE job_id=? AND logical_key=?')
    .run(await hashFile(file), (await fs.stat(file)).size, run.jobId, 'deck_bundle');
}
async function expectRebuilt(bundle: DeckBundle) {
  const repaired = await ensure();
  expect(repaired.directory).not.toBe(bundle.directory);
  expect(repaired.manifest.pages.map(p => p.page)).toEqual([1, 2, 3]);
  expect(calls.filter(c => c === 'pdftoppm')).toHaveLength(2);
  return repaired;
}
beforeEach(async () => {
  db.closeDatabase();
  previous = { db: process.env.DB_PATH, jobs: process.env.JOBS_DATA_DIR };
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-bundle-'));
  process.env.DB_PATH = path.join(dir, 'test.db'); process.env.JOBS_DATA_DIR = path.join(dir, 'jobs');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  pdf = path.join(dir, 'input.pdf'); await fs.writeFile(pdf, 'synthetic PDF bytes consumed by fake Poppler');
  const job = db.createJob('deck.pdf');
  run = { ...db.markInputsReady(job.id, { slidesPath: pdf }), token: 'owner' };
  expect(db.claimRun(run.jobId, run.generation, run.token, now).status).toBe('claimed');
  count = 3; rawText = 'first\f\fthird\f'; pageIds = [3, 1, 2]; calls = []; sameImages = false; invalidPng = false; incompleteRaster = false;
});
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.scope.close();
  db.closeDatabase(); vi.restoreAllMocks();
  if (previous.db === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = previous.db;
  if (previous.jobs === undefined) delete process.env.JOBS_DATA_DIR; else process.env.JOBS_DATA_DIR = previous.jobs;
  await fs.rm(dir, { recursive: true, force: true });
});

describe('complete immutable deck bundles', () => {
  it('publishes manifest and members together with independent count, blank text and stable page IDs', async () => {
    const bundle = await ensure();
    expect(bundle.directory.startsWith(path.join(await fs.realpath(dir), 'jobs', run.jobId) + path.sep)).toBe(true);
    expect(bundle.texts).toEqual(['first', '', 'third']);
    expect(bundle.manifest.pages.map(p => p.page)).toEqual([1, 2, 3]);
    expect(await fs.readFile(deckPagePath(bundle, 1))).toEqual(png(1));
    const selection = db.readArtifactSelection(run.jobId, 'deck_bundle');
    expect(selection).toMatchObject({ outcome: 'available', filePath: await manifestPath(bundle),
      sha256: await hashFile(await manifestPath(bundle)) });
    expect(calls).toContain('pdfinfo');
    await expect(fs.access(path.join(bundle.directory, bundle.manifest.text.path))).resolves.toBeUndefined();
    expect(() => deckPagePath(bundle, 0)).toThrow();
    expect(() => deckPagePath(bundle, 4)).toThrow();
    expect(() => deckPagePath(bundle, 1.5)).toThrow();
  });
  it('reuses a fully valid bundle with zero Poppler calls', async () => {
    const first = await ensure(); calls = [];
    const reused = await ensure(); const popplerCallsOnValidReuse = calls.length;
    expect(reused).toEqual(first);
    expect(popplerCallsOnValidReuse).toBe(0);
  });
  it.each([1, 2, 3])('rebuilds every page after missing page %s without renumbering page one', async page => {
    const bundle = await ensure(); const originalPageOneHash = await hashFile(deckPagePath(bundle, 1));
    await fs.unlink(deckPagePath(bundle, page));
    const repaired = await expectRebuilt(bundle);
    expect(await hashFile(deckPagePath(repaired, 1))).toBe(originalPageOneHash);
    expect(repaired.manifest.pages.map(p => p.page)).toEqual([1, 2, 3]);
  });
  it.each(['image', 'text', 'manifest', 'missing-text', 'missing-manifest'])('rebuilds after %s integrity failure', async kind => {
    const bundle = await ensure();
    const target = kind === 'image' ? deckPagePath(bundle, 2) : kind.includes('manifest') ? await manifestPath(bundle)
      : path.join(bundle.directory, bundle.manifest.text.path);
    if (kind.startsWith('missing')) await fs.unlink(target);
    else { const bytes = await fs.readFile(target); bytes[bytes.length - 1] ^= 1; await fs.writeFile(target, bytes); }
    await expectRebuilt(bundle);
  });
  it.each(['count', 'duplicate-id', 'shared-path', 'alias', 'text-collision', 'manifest-collision', 'traversal',
    'absolute', 'non-string-text', 'text-count', 'revision', 'source', 'size', 'png', 'symlink', 'parent-symlink'])(
    'rejects %s member/manifest corruption even when manifest hash matches', async kind => {
      const bundle = await ensure();
      if (kind === 'non-string-text' || kind === 'text-count') {
        const target = path.join(bundle.directory, bundle.manifest.text.path);
        await fs.writeFile(target, JSON.stringify(kind === 'text-count' ? ['one'] : ['one', 42, 'three']));
        // Fill actual metadata so semantic text validation must catch it.
        const digest = await hashFile(target); const size = (await fs.stat(target)).size;
        await rewrite(bundle, m => { m.text.sha256 = digest; m.text.size = size; });
      } else if (kind === 'png') {
        const target = deckPagePath(bundle, 1); await fs.writeFile(target, 'not a PNG');
        const digest = await hashFile(target);
        await rewrite(bundle, m => { m.pages[0].size = 9; m.pages[0].sha256 = digest; });
      } else if (kind === 'symlink') {
        const target = deckPagePath(bundle, 1); const outside = path.join(dir, 'outside.png');
        await fs.copyFile(target, outside); await fs.unlink(target); await fs.symlink(outside, target);
      } else if (kind === 'parent-symlink') {
        const pages = path.dirname(deckPagePath(bundle, 1)); const outside = path.join(dir, 'outside-pages');
        await fs.rename(pages, outside); await fs.symlink(outside, pages);
      } else await rewrite(bundle, m => {
        if (kind === 'count') m.pageCount = 4;
        if (kind === 'duplicate-id') m.pages[1].page = 1;
        if (kind === 'shared-path') m.pages[1] = { ...m.pages[0], page: 2 };
        if (kind === 'alias') m.pages[1].path = 'pages/../' + m.pages[0].path;
        if (kind === 'text-collision') m.text = { ...m.pages[0] };
        if (kind === 'manifest-collision') m.text.path = 'manifest.json';
        if (kind === 'traversal') m.pages[0].path = '../outside.png';
        if (kind === 'absolute') m.pages[0].path = deckPagePath(bundle, 1);
        if (kind === 'revision') m.extractionRevision = 'old-extractor';
        if (kind === 'source') m.sourceSha256 = '0'.repeat(64);
        if (kind === 'size') m.pages[0].size++;
      });
      await expectRebuilt(bundle);
    });
  it('permits matching hashes at distinct legitimate page paths', async () => {
    sameImages = true;
    const bundle = await ensure(); calls = [];
    expect(bundle.manifest.pages[0].sha256).toBe(bundle.manifest.pages[1].sha256);
    expect((await ensure()).directory).toBe(bundle.directory); expect(calls).toEqual([]);
  });
  it('regenerates for changed PDF bytes', async () => {
    const bundle = await ensure(); await fs.appendFile(pdf, 'changed');
    const repaired = await expectRebuilt(bundle);
    expect(repaired.manifest.sourceSha256).not.toBe(bundle.manifest.sourceSha256);
  });
  it('rebuilds for changed selection extraction fingerprint', async () => {
    const bundle = await ensure();
    db.getDatabase().prepare('UPDATE selected_artifacts SET fingerprint=? WHERE job_id=?')
      .run(artifactFingerprint([bundle.manifest.sourceSha256, 'old-extractor']), run.jobId);
    await expectRebuilt(bundle);
  });
  it.each(['missing-first', 'missing-middle', 'missing-last', 'extra', 'duplicate-number', 'text-count', 'invalid-png', 'over-pages', 'over-bytes'])(
    'never publishes incomplete fresh extraction: %s', async kind => {
      if (kind.startsWith('missing')) pageIds = kind === 'missing-first' ? [2, 3] : kind === 'missing-middle' ? [1, 3] : [1, 2];
      if (kind === 'extra') pageIds = [1, 2, 3, 4];
      if (kind === 'duplicate-number') pageIds = [1, '01', 3];
      if (kind === 'text-count') rawText = 'first\f';
      if (kind === 'invalid-png') invalidPng = true;
      if (kind === 'over-pages') count = 101;
      if (kind === 'over-bytes') await fs.truncate(pdf, 32 * 1024 * 1024 + 1);
      await expect(ensure()).rejects.toThrow(/Invalid|limit/);
      expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toBeNull();
    });
  it.each(['deck_bundle:before-rename', 'deck_bundle'])('recovers crash at %s without selecting or mutating an orphan', async checkpointKey => {
    let seen = '';
    await expect(ensure({ checkpoint: async (key, file) => {
      if (key !== checkpointKey) return;
      seen = file;
      expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toBeNull();
      const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as DeckManifest;
      for (const member of [manifest.text, ...manifest.pages]) {
        await expect(fs.access(path.join(path.dirname(file), member.path))).resolves.toBeUndefined();
      }
      throw new Error('simulated crash');
    } })).rejects.toThrow('simulated crash');
    expect(seen).not.toBe(''); expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toBeNull();
    if (checkpointKey === 'deck_bundle') {
      const orphan = await fs.readFile(seen);
      const bundle = await ensure(); expect(await manifestPath(bundle)).not.toBe(seen);
      expect(await fs.readFile(seen)).toEqual(orphan);
    } else { await expect(fs.access(seen)).rejects.toThrow(); await ensure(); }
  });
  it.each(['token', 'expired', 'takeover'])('fences %s owners after complete directory publication', async kind => {
    let published = '';
    if (kind === 'token') run.token = 'stale';
    await expect(ensure({ checkpoint: async (key, file) => {
      if (key !== 'deck_bundle') return;
      published = file;
      if (kind !== 'token') vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
      if (kind === 'takeover') db.claimRun(run.jobId, run.generation, 'next', now + 90_000);
    } })).rejects.toBeInstanceOf(OwnershipLostError);
    expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toBeNull();
    expect(JSON.parse(await fs.readFile(published, 'utf8')).pageCount).toBe(3);
  });
  it.each(['deck_bundle:before-rename', 'deck_bundle'])('checks cancellation at %s before authoritative selection', async checkpointKey => {
    const controller = new AbortController(); let seen = '';
    await expect(ensure({ checkpoint: async (key, file) => {
      if (key === checkpointKey) { seen = file; controller.abort(new ShutdownError()); }
    } }, context(controller.signal))).rejects.toBeInstanceOf(ShutdownError);
    expect(seen).not.toBe(''); expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toBeNull();
    if (checkpointKey.endsWith('before-rename')) await expect(fs.access(seen)).rejects.toThrow();
    else await expect(fs.access(seen)).resolves.toBeUndefined();
  });
  it('registers cleanup before private directory acquisition and joins it after abort', async () => {
    const controller = new AbortController(); const ctx = context(controller.signal);
    const real = fs.mkdtemp.bind(fs);
    let acquired!: () => void; const pending = new Promise<void>(resolve => { acquired = resolve; });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let staging = '';
    vi.spyOn(fs, 'mkdtemp').mockImplementation(async (...args) => {
      staging = await real(...args); acquired(); await gate; return staging;
    });
    let settled = false;
    const result = ensure(undefined, ctx).finally(() => { settled = true; });
    const rejection = result.catch(error => error);
    await Promise.race([pending, result]); controller.abort(new ShutdownError());
    await new Promise(resolve => setTimeout(resolve, 10)); expect(settled).toBe(false);
    release(); expect(await rejection).toBeInstanceOf(ShutdownError); await expect(fs.access(staging)).rejects.toThrow();
  });
  it('preserves downstream selections when replacement content is byte-identical', async () => {
    const bundle = await ensure(); const originalPageOneHash = await hashFile(deckPagePath(bundle, 1));
    const temp = path.join(dir, 'script.json'); await fs.writeFile(temp, 'downstream');
    const selected = await publishArtifact(run, 'script', temp, 'downstream-fingerprint', async () => {});
    await fs.unlink(deckPagePath(bundle, 2)); const repaired = await expectRebuilt(bundle);
    expect(await hashFile(deckPagePath(repaired, 1))).toBe(originalPageOneHash);
    expect(db.readArtifactSelection(run.jobId, 'script')).toEqual(selected);
  });
});

// Each regression exercises the published bundle/selection, not only path helpers.
describe('review regressions: physical files and numbered v1 paths', () => {
  it.each(['case-alias', 'swapped-ids', 'hard-link', 'text-alias'])(
    'regenerates after %s corruption with a matching manifest hash', async kind => {
      const bundle = await ensure();
      const originalPageOneHash = await hashFile(deckPagePath(bundle, 1));
      if (kind === 'case-alias') {
        const alias = path.join(bundle.directory, 'PAGES', 'SLIDE-1.PNG');
        await fs.mkdir(path.dirname(alias), { recursive: true });
        try { await fs.access(alias); } catch { await fs.link(deckPagePath(bundle, 1), alias); }
        expect((await fs.stat(alias)).ino).toBe((await fs.stat(deckPagePath(bundle, 1))).ino);
        await rewrite(bundle, m => { m.pages[1] = { ...m.pages[0], page: 2, path: 'PAGES/SLIDE-1.PNG' }; });
      } else if (kind === 'swapped-ids') {
        await rewrite(bundle, m => { m.pages[0].page = 2; m.pages[1].page = 1; });
      } else if (kind === 'hard-link') {
        const second = deckPagePath(bundle, 2);
        await fs.unlink(second); await fs.link(deckPagePath(bundle, 1), second);
        await rewrite(bundle, m => { m.pages[1] = { ...m.pages[0], page: 2, path: m.pages[1].path }; });
      } else {
        const text = path.join(bundle.directory, 'texts.json');
        const alias = path.join(bundle.directory, 'TEXTS.JSON');
        try { await fs.access(alias); } catch { await fs.link(text, alias); }
        await rewrite(bundle, m => { m.text.path = 'TEXTS.JSON'; });
      }
      const repaired = await expectRebuilt(bundle);
      expect(await hashFile(deckPagePath(repaired, 1))).toBe(originalPageOneHash);
      expect(await fs.readFile(deckPagePath(repaired, 2))).toEqual(png(2));
    });

  it('accepts zero-padded Poppler page names in a real ten-page blank PDF and on reuse', async () => {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [' + Array.from({ length: 10 }, (_, i) => `${i + 3} 0 R`).join(' ') + '] /Count 10 >>',
      ...Array(10).fill('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 30 40] /Resources << >> >>'),
    ];
    let contents = '%PDF-1.4\n';
    const offsets = objects.map((body, i) => {
      const offset = contents.length; contents += `${i + 1} 0 obj\n${body}\nendobj\n`; return offset;
    });
    const xref = contents.length;
    contents += 'xref\n0 13\n0000000000 65535 f \n';
    for (const offset of offsets) contents += `${String(offset).padStart(10, '0')} 00000 n \n`;
    contents += `trailer\n<< /Size 13 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    await fs.writeFile(pdf, contents);
    const ctx = createOperationContext({ emit: () => {} }); contexts.push(ctx);
    const bundle = await ensure(undefined, ctx);
    expect(bundle.manifest.pages[0]).toMatchObject({ page: 1, path: 'pages/slide-01.png' });
    expect(bundle.manifest.pages[9]).toMatchObject({ page: 10, path: 'pages/slide-10.png' });
    expect(bundle.texts).toEqual(Array(10).fill(''));
    expect((await ensure(undefined, ctx)).directory).toBe(bundle.directory);
  });
});

async function treeSnapshot(directory: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  async function visit(current: string) {
    for (const name of (await fs.readdir(current)).sort()) {
      const file = path.join(current, name); const stat = await fs.lstat(file);
      const relative = path.relative(directory, file);
      if (stat.isDirectory()) { snapshot[relative] = 'directory'; await visit(file); }
      else snapshot[relative] = await hashFile(file);
    }
  }
  await visit(directory); return snapshot;
}

describe('review regressions: physical jobs-root containment', () => {
  it.each([
    ['fresh', 'job'], ['fresh', 'work'], ['reuse', 'job'], ['reuse', 'work'],
  ])('rejects %s %s symlinks before selected-file reads or writes through them', async (mode, component) => {
    if (mode === 'reuse') await ensure();
    const root = process.env.JOBS_DATA_DIR!;
    const job = path.join(root, run.jobId);
    const linked = component === 'job' ? job : path.join(job, 'work');
    const outside = path.join(dir, 'external');
    await fs.mkdir(path.dirname(linked), { recursive: true });
    if (mode === 'reuse') await fs.rename(linked, outside);
    else { await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'untouched'), 'external bytes'); }
    await fs.symlink(outside, linked);
    const before = await treeSnapshot(outside);
    const selection = db.readArtifactSelection(run.jobId, 'deck_bundle');
    const inspected = vi.spyOn(fs, 'lstat');
    await expect(ensure()).rejects.toThrow(/directory|bundle/);
    expect(inspected.mock.calls.some(([file]) => path.basename(String(file)) === 'manifest.json')).toBe(false);
    inspected.mockRestore();
    expect(await treeSnapshot(outside)).toEqual(before);
    expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toEqual(selection);
  });

  it('supports a configured root reached through a trusted path alias', async () => {
    const root = process.env.JOBS_DATA_DIR!; await fs.mkdir(root, { recursive: true });
    const alias = path.join(dir, 'configured-root-alias'); await fs.symlink(root, alias);
    process.env.JOBS_DATA_DIR = alias;
    const bundle = await ensure();
    expect((await fs.realpath(bundle.directory)).startsWith(await fs.realpath(root) + path.sep)).toBe(true);
    expect((await ensure()).directory).toBe(bundle.directory);
  });
});

describe('review regressions: raw text budget versus JSON allocation', () => {
  const rawLimit = 32 * 1024 * 1024;
  const escapedLength = 17 * 1024 * 1024;

  it('publishes valid escape-heavy raw text even when its JSON exceeds 32 MiB', async () => {
    rawText = '"'.repeat(escapedLength) + '\f\f\f';
    expect(Buffer.byteLength(rawText)).toBeLessThan(rawLimit);
    const bundle = await ensure();
    expect(bundle.manifest.text.size).toBeGreaterThan(rawLimit);
    expect(bundle.texts.map(text => text.length)).toEqual([escapedLength, 0, 0]);
    calls = [];
    expect((await ensure()).directory).toBe(bundle.directory); expect(calls).toEqual([]);
  });

  it('reuses bounded decoded text whose serialized JSON exceeds 32 MiB', async () => {
    const bundle = await ensure();
    const file = path.join(bundle.directory, 'texts.json');
    await fs.writeFile(file, JSON.stringify(['"'.repeat(escapedLength), '', '']));
    const sha256 = await hashFile(file); const size = (await fs.stat(file)).size;
    await rewrite(bundle, m => { m.text = { path: 'texts.json', sha256, size }; });
    calls = [];
    const reused = await ensure();
    expect(reused.directory).toBe(bundle.directory);
    expect(reused.texts.map(text => text.length)).toEqual([escapedLength, 0, 0]);
    expect(calls).toEqual([]);
  });

  it('rejects extraction whose raw UTF-8 text exceeds the existing 32 MiB budget', async () => {
    rawText = 'a'.repeat(rawLimit + 1) + '\f\f\f';
    await expect(ensure()).rejects.toThrow(/32MB limit/);
    expect(db.readArtifactSelection(run.jobId, 'deck_bundle')).toBeNull();
  });

  it.each([rawLimit + 1, rawLimit, rawLimit - 2])('regenerates reused text of %s bytes exceeding the minimum raw UTF-8 budget', async length => {
    const bundle = await ensure(); const file = path.join(bundle.directory, 'texts.json');
    await fs.writeFile(file, JSON.stringify(['a'.repeat(length), '', '']));
    const sha256 = await hashFile(file); const size = (await fs.stat(file)).size;
    await rewrite(bundle, m => { m.text = { path: 'texts.json', sha256, size }; });
    const repaired = await expectRebuilt(bundle);
    expect(repaired.texts).toEqual(['first', '', 'third']);
  });
});

describe('review regressions: one immutable selection snapshot', () => {
  it.each(['corrupt', 'valid'])('authenticates the %s candidate even when another ensure replaces its selection', async kind => {
    const first = await ensure();
    if (kind === 'corrupt') {
      const textFile = path.join(first.directory, 'texts.json');
      await fs.writeFile(textFile, JSON.stringify(['corrupt candidate', '', 'third']));
      const manifestFile = await manifestPath(first);
      const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as DeckManifest;
      manifest.text.sha256 = await hashFile(textFile); manifest.text.size = (await fs.stat(textFile)).size;
      // Members and manifest agree, but the DB still records the original manifest checksum.
      await fs.writeFile(manifestFile, JSON.stringify(manifest));
      const recorded = db.readArtifactSelection(run.jobId, 'deck_bundle');
      if (recorded?.outcome !== 'available') throw new Error('Missing original selection');
      expect((await fs.stat(manifestFile)).size).toBe(recorded.size);
      expect(await hashFile(manifestFile)).not.toBe(recorded.sha256);
    }
    const realpath = fs.realpath.bind(fs);
    let replacing = false; let replacementDirectory = '';
    let replacementManifest = ''; let replacementSelection: ReturnType<typeof db.readArtifactSelection> = null;
    vi.spyOn(fs, 'realpath').mockImplementation(async file => {
      const resolved = await realpath(file);
      if (String(file) === first.directory && !replacing) {
        replacing = true;
        if (kind === 'valid') {
          // Publish a distinct B without changing the valid immutable bytes of A.
          db.getDatabase().prepare('DELETE FROM selected_artifacts WHERE job_id=? AND logical_key=?')
            .run(run.jobId, 'deck_bundle');
        }
        const replacement = await ensure();
        replacementDirectory = replacement.directory;
        replacementManifest = await manifestPath(replacement);
        replacementSelection = db.readArtifactSelection(run.jobId, 'deck_bundle');
      }
      return resolved;
    });
    const returned = await ensure();
    expect(replacementDirectory).not.toBe('');
    expect(replacementDirectory).not.toBe(first.directory);
    expect(replacementSelection).toMatchObject({outcome:'available',filePath:replacementManifest});
    expect(returned.texts).toEqual(['first', '', 'third']);
    if (kind === 'corrupt') expect(returned.directory).not.toBe(first.directory);
  });
});


it('never selects a CRC-valid incomplete page raster from fresh rendering',async()=>{
  incompleteRaster=true;await expect(ensure()).rejects.toThrow();
  expect(db.readArtifactSelection(run.jobId,'deck_bundle')).toBeNull();
});
it('regenerates a selected bundle with matching hashes but an incomplete raster',async()=>{
  const bundle=await ensure(),page=bundle.manifest.pages[0],file=path.join(bundle.directory,page.path);
  await fs.writeFile(file,png(1,2));const sha256=await hashFile(file),size=(await fs.stat(file)).size;
  await rewrite(bundle,manifest=>{manifest.pages[0].sha256=sha256;manifest.pages[0].size=size;});
  await expectRebuilt(bundle);
});
