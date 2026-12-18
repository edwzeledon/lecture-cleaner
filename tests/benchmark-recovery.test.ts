import { describe, expect, it } from 'vitest';
import { executeMatrix, isRegression, summarizeSpans, verifyFrozenInputs } from '../scripts/benchmark-recovery';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSeededFixtureDescriptor, digest } from '../scripts/fixtures/recovery-media';
import { footprint } from '../scripts/benchmark-recovery-adapter';

const fixtures = ['short', 'lecture'].map(name => ({ name, identity: 'same-frozen-bytes-and-settings', settings: { fps: 30 } }));
const baseline = 'baseline';

describe('recovery benchmark protocol', () => {
  it('classifies selected bundle bytes through /var and /private/var aliases without changing total allocation', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'footprint-alias-'));
    try {
      const root = path.join(temp, 'root'), alias = path.join(temp, 'alias');
      await fs.mkdir(path.join(root, 'bundle'), { recursive: true });
      await fs.writeFile(path.join(root, 'bundle', 'manifest.json'), '{}');
      await fs.writeFile(path.join(root, 'bundle', 'page.png'), 'png');
      await fs.mkdir(path.join(root, 'scratch'));
      await fs.writeFile(path.join(root, 'scratch', 'orphan'), 'orphan');
      await fs.writeFile(path.join(root, 'db'), 'd');
      await fs.symlink(root, alias);
      const canonical = await fs.realpath(root);
      const results = [];
      for (const [walk, selected] of [[root, canonical], [alias, canonical], [canonical, alias]]) {
        const result = await footprint(walk, [{ key: 'deck_bundle', file: path.join(selected, 'bundle', 'manifest.json') }]);
        expect(result.selected.logicalBytes).toBe(5);
        expect(result.selected.files).toBe(2);
        expect(result.scratchOrphans.logicalBytes).toBe(6);
        expect(result.inputDatabase.logicalBytes).toBe(1);
        expect(Object.values(result).reduce((n, bucket) => n + bucket.logicalBytes, 0)).toBe(12);
        results.push(result);
      }
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  });
  it('freezes separate balanced seed inputs without mutating or misrepresenting their independent sources', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'seed-fixture-test-'));
    try {
      const pipeline = path.join(dir, 'pipeline'), legacy = path.join(dir, 'legacy'), output = path.join(dir, 'output');
      await fs.mkdir(pipeline); await fs.mkdir(legacy);
      async function file(root: string, name: string, bytes: string) {
        await fs.writeFile(path.join(root, name), bytes);
        return { name, bytes: Buffer.byteLength(bytes), sha256: await digest(path.join(root, name)) };
      }
      const input = await file(pipeline, 'provider.dat', 'frozen input'), fresh = await file(pipeline, 'fresh.mp4', 'fresh clip');
      const balanced = await file(legacy, 'balanced.mp4', 'independent clip');
      await fs.writeFile(path.join(pipeline, 'pipeline-manifest.json'), JSON.stringify({ fixtures: [{ name: 'test', identity: 'old', sceneCount: 1,
        checkpointClip: 0, settings: { narrationSeconds: 10, fps: 30 }, files: [input, fresh], script: input, audio: input,
        image: input, deck: input, clips: [fresh], thumbnails: [], generatedImages: [] }] }));
      await fs.writeFile(path.join(legacy, 'manifest.json'), JSON.stringify({ fixtures: [{ name: 'test', seconds: 10, clips: [balanced] }] }));
      const originalManifestHash = await digest(path.join(legacy, 'manifest.json'));
      await createSeededFixtureDescriptor(pipeline, legacy, output);
      const fixture = JSON.parse(await fs.readFile(path.join(output, 'pipeline-manifest.json'), 'utf8')).fixtures[0];
      expect(await fs.readFile(path.join(output, fixture.clips[0].name), 'utf8')).toBe('independent clip');
      expect(fixture.clips[0].sha256).toBe(balanced.sha256);
      expect(fixture.identity).not.toBe('old');
      expect(fixture.seedProvenance.relationship).toBe('Independent synthetic clips; not generated from the narration or images in this descriptor.');
      expect(fixture.seedProvenance.clipSeconds).toBe(10);
      expect(fixture.seedProvenance.expectedSecondsWithSectionLeadIn).toBe(11.5);
      expect(await digest(path.join(legacy, 'manifest.json'))).toBe(originalManifestHash);
      expect(await digest(path.join(legacy, balanced.name))).toBe(balanced.sha256);
      expect(await fs.readFile(path.join(pipeline, fresh.name), 'utf8')).toBe('fresh clip');
      await expect(createSeededFixtureDescriptor(pipeline, legacy, output)).rejects.toThrow(/empty/i);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it('keeps AB/BA/AB sequential with one excluded warmup and three samples per revision/fixture/mode', async () => {
    let active = 0, now = 0;
    const calls: string[] = [];
    const samples = await executeMatrix({ fixtures, modes: ['fresh', 'resumed', 'fixed-clips'], pairs: 3,
      async prepare() { now += 100_000; },
      async run(request) {
        expect(active++).toBe(0);
        calls.push(`${request.fixture.name}:${request.mode}:${request.warmup ? 'warm' : request.pair}:${request.revision}`);
        const start = now;
        await new Promise(resolve => setImmediate(resolve));
        now += 12;
        active--;
        return { outcome: 'success', totalMs: now - start, inputIdentity: request.fixture.identity,
          reusedCount: request.mode === 'fresh' ? 0 : 2, regeneratedCount: request.mode === 'fresh' ? 3 : 1 };
      },
    });
    expect(samples).toHaveLength(36);
    expect(samples.filter(s => s.revision === baseline && s.mode === 'resumed')).toHaveLength(6);
    expect(samples.filter(s => s.mode === 'resumed').every(s => s.reusedCount! > 0)).toBe(true);
    expect(samples.every(s => s.totalMs === 12)).toBe(true);
    expect(calls.slice(0, 8)).toEqual(['short:fresh:warm:baseline', 'short:fresh:warm:candidate',
      'short:fresh:1:baseline', 'short:fresh:1:candidate', 'short:fresh:2:candidate', 'short:fresh:2:baseline',
      'short:fresh:3:baseline', 'short:fresh:3:candidate']);
  });

  it('retains invalid baseline correctness results without admitting their short elapsed times', async () => {
    const samples = await executeMatrix({ fixtures: [fixtures[0]], modes: ['fresh'], pairs: 3, async prepare() {},
      async run(request) {
        return request.revision === baseline
          ? { outcome: 'correctness-failure', error: 'unequal tail', totalMs: 1, inputIdentity: request.fixture.identity }
          : { outcome: 'success', totalMs: 900, inputIdentity: request.fixture.identity, reusedCount: 0, regeneratedCount: 3 };
      },
    });
    expect(samples.filter(s => s.outcome === 'correctness-failure')).toHaveLength(3);
    expect(samples.filter(s => s.revision === baseline).every(s => s.totalMs === undefined)).toBe(true);
  });

  it('rejects incomparable input identities and zero reuse resumed results as correctness failures', async () => {
    const samples = await executeMatrix({ fixtures: [fixtures[0]], modes: ['resumed'], pairs: 3, async prepare() {},
      async run(request) { return { outcome: 'success', totalMs: 1, inputIdentity: request.revision === baseline ? 'changed settings' : request.fixture.identity, reusedCount: 0 }; },
    });
    expect(samples.every(s => s.outcome === 'correctness-failure' && s.totalMs === undefined)).toBe(true);
  });

  it('checks frozen bytes before timing, including provider and selected media inputs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benchmark-input-test-'));
    try {
      await fs.writeFile(path.join(dir, 'script.json'), '{}');
      const files = [{ name: 'script.json', bytes: 2, sha256: createHash('sha256').update('{}').digest('hex') }];
      await expect(verifyFrozenInputs(dir, files)).resolves.toBeUndefined();
      await fs.writeFile(path.join(dir, 'script.json'), '[]');
      await expect(verifyFrozenInputs(dir, files)).rejects.toThrow(/checksum/i);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('does not add nested probe/decode/integrity times twice', () => {
    const spans = summarizeSpans([
      { id: 'outer', name: 'publication', start: 0, end: 100 },
      { id: 'probe', parent: 'outer', name: 'probe', start: 10, end: 30 },
      { id: 'hash', parent: 'outer', name: 'integrity', start: 40, end: 55 },
    ]);
    expect(spans.publication).toEqual({ count: 1, inclusiveMs: 100, exclusiveMs: 65 });
    expect(Object.values(spans).reduce((n, span) => n + span.exclusiveMs, 0)).toBe(100);
  });

  it.each([[10000, 11000, false], [10000, 11001, true], [20000, 22000, false], [20000, 22001, true], [100, 1100, false], [100, 1101, true]])(
    'uses the strict larger-of-ten-percent-or-one-second gate (%s, %s)', (a, b, expected) => {
      expect(isRegression(a, b)).toBe(expected);
    });
});
