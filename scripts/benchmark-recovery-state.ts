import { createHash } from 'node:crypto';
import type { PipelineFixture, FrozenFile } from './fixtures/recovery-media';
import type { Mode } from './benchmark-recovery';

export interface Selection {
  key?: string; logicalKey?: string; outcome?: 'available' | 'unavailable'; jobId?: string;
  file?: string; filePath?: string; sha256?: string; size?: number; bytes?: number;
  fingerprint?: string; producerToken?: string; generation?: number; duration?: number; warning?: string;
}
export interface SeedReference { key: string; sha256: string; bytes: number }
interface FrozenScene { originalSlide?: number; kind?: string; slideTitle?: string }
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const keyOf = (selection: Selection) => selection.key ?? selection.logicalKey ?? '';

export function expectedSeedInventory(fixture: PipelineFixture, mode: Mode, candidate: boolean, scenes: FrozenScene[]): SeedReference[] {
  if (mode === 'fresh') return [];
  if (scenes.length !== fixture.sceneCount) throw Error('Frozen scene count mismatch.');
  const references = new Map<string, SeedReference>();
  const add = (key: string, file: FrozenFile) => { if (!file) throw Error('Missing frozen reference: ' + key); references.set(key, { key, sha256: file.sha256, bytes: file.bytes }); };
  add('script', fixture.script);
  const generated = (index: number) => fixture.generatedImages.find(file => file.name.endsWith(`-generated-${index}.png`))!;
  scenes.forEach((scene, index) => {
    add('audio/' + index, fixture.audio);
    if (scene.kind === 'analogy') add('slide/' + index, fixture.image);
    else if (!scene.originalSlide) add('generated_slide_' + index, generated(index));
  });
  const clipCount = mode === 'fixed-clips' ? fixture.sceneCount : fixture.checkpointClip + 1;
  for (let index = 0; index < clipCount; index++) {
    add('slide/' + index, scenes[index].originalSlide || scenes[index].kind === 'analogy' ? fixture.image : generated(index));
    add('clip/' + index, fixture.clips[index]); add('thumb/' + index, fixture.thumbnails[index]);
  }
  if (candidate) {
    // This benchmark recipe has one blank-text PDF page rendered to fixture.image.
    const text = '[""]';
    const manifest = JSON.stringify({ version: 1, sourceSha256: fixture.deck.sha256, extractionRevision: 'poppler-png-150dpi-text-v1', pageCount: 1,
      text: { path: 'texts.json', size: Buffer.byteLength(text), sha256: hash(text) },
      pages: [{ path: 'pages/slide-1.png', size: fixture.image.bytes, sha256: fixture.image.sha256, page: 1 }] });
    add('deck_bundle', { name: 'manifest.json', bytes: Buffer.byteLength(manifest), sha256: hash(manifest) });
  }
  return [...references.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function verifySeedInventory(expected: SeedReference[], actual: Selection[], requireQuizMarker = false): void {
  const expectedKeys = new Set(expected.map(reference => reference.key));
  if (requireQuizMarker) expectedKeys.add('quiz');
  const actualKeys = actual.map(keyOf);
  if (new Set(actualKeys).size !== actualKeys.length || actualKeys.length !== expectedKeys.size || actualKeys.some(key => !expectedKeys.has(key))) {
    throw Error('Seed inventory does not match the exact expected checkpoint.');
  }
  for (const row of actual) {
    if (keyOf(row) === 'quiz' && requireQuizMarker) {
      if (row.outcome !== 'unavailable' || !row.warning) throw Error('Seed inventory requires the frozen unavailable quiz marker.');
      continue;
    }
    const reference = expected.find(item => item.key === keyOf(row));
    if (!reference || (row.outcome ?? 'available') !== 'available' || row.sha256 !== reference.sha256 || (row.size ?? row.bytes) !== reference.bytes) {
      throw Error('Seed reference differs from frozen input: ' + keyOf(row));
    }
  }
}

function identity(row: Selection): string {
  return JSON.stringify([keyOf(row), row.outcome ?? 'available', row.jobId ?? null, row.filePath ?? row.file ?? null,
    row.sha256 ?? null, row.size ?? row.bytes ?? null, row.fingerprint ?? null, row.producerToken ?? null,
    row.generation ?? null, row.duration ?? null, row.warning ?? null]);
}

export function verifySelectionIdentities(admission: Selection[], current: Selection[], exact = false): void {
  const now = new Map(current.map(row => [keyOf(row), identity(row)]));
  if (now.size !== current.length || (exact && current.length !== admission.length)) throw Error('Selected identity inventory changed.');
  for (const row of admission) if (now.get(keyOf(row)) !== identity(row)) throw Error('Admitted selected identity changed: ' + keyOf(row));
}

export function createArtifactAccounting(admission: Selection[]) {
  const admitted = new Map(admission.filter(row => row.outcome === 'available').map(row => [keyOf(row), identity(row)]));
  const recovered = new Set<string>(), published = new Map<string, string>(), sameAttempt = new Set<string>(),
    unavailable = new Set<string>(), changed = new Set<string>(), other = new Set<string>();
  return {
    observe(operation: string, key: string, value: Selection | null | string) {
      if (!value || typeof value !== 'object') return;
      const actual = { ...value, key: keyOf(value) || key };
      if (operation === 'publishArtifact') {
        if (actual.outcome === 'available') published.set(key, identity(actual));
        return;
      }
      if (operation !== 'getSelectedArtifact') return;
      if (actual.outcome === 'unavailable') {
        unavailable.add(key);
        if (admitted.has(key)) changed.add(key);
      } else if (actual.outcome === 'available') {
        const actualIdentity = identity(actual);
        if (admitted.get(key) === actualIdentity) recovered.add(key);
        else {
          if (admitted.has(key)) changed.add(key);
          if (published.get(key) === actualIdentity) sameAttempt.add(key);
          else other.add(key);
        }
      }
    },
    snapshot() {
      const reusedKeys = [...recovered].filter(key => !published.has(key) && !changed.has(key)).sort();
      const regeneratedKeys = [...published.keys()].sort();
      return { reusedCount: reusedKeys.length, reusedClips: reusedKeys.filter(key => key.startsWith('clip/')).length,
        regeneratedCount: regeneratedKeys.length, regeneratedClips: regeneratedKeys.filter(key => key.startsWith('clip/')).length,
        sameAttemptSelectionCount: sameAttempt.size, unavailableSelectionCount: unavailable.size, changedAdmissionSelectionCount: changed.size,
        reusedKeys, regeneratedKeys, sameAttemptSelectionKeys: [...sameAttempt].sort(), unavailableSelectionKeys: [...unavailable].sort(),
        changedAdmissionSelectionKeys: [...changed].sort(), nonAdmissionSelectionKeys: [...other].sort() };
    },
  };
}
