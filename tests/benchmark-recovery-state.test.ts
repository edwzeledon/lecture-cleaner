import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as db from '../lib/db';
import { getSelectedArtifact, publishArtifact, selectUnavailableQuiz } from '../lib/processing/artifact-store';
import { createArtifactAccounting, expectedSeedInventory, verifySeedInventory, verifySelectionIdentities } from '../scripts/benchmark-recovery-state';
import type { PipelineFixture } from '../scripts/fixtures/recovery-media';

let directory: string | undefined;
const previousDatabase = process.env.DB_PATH;
afterEach(async () => {
  db.closeDatabase();
  if (previousDatabase === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = previousDatabase;
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

it('classifies real publication and selection results against admission identities, excluding unavailable markers', async () => {
  db.closeDatabase();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-accounting-'));
  process.env.DB_PATH = path.join(directory, 'db.sqlite');
  const job = db.createJob('fixture.pdf');
  const dispatch = db.markInputsReady(job.id, { slidesPath: '/fixture.pdf' });
  const run = { ...dispatch, token: 'owner' };
  expect(db.claimRun(job.id, dispatch.generation, run.token, Date.now()).status).toBe('claimed');
  let sequence = 0;
  async function publish(key: string) {
    const file = path.join(directory!, 'pending-' + sequence++ + '.json');
    await fs.writeFile(file, '{}');
    const result = await publishArtifact(run, key, file, 'fingerprint', async () => {});
    if (result === 'lost-ownership' || result.outcome !== 'available') throw Error('Publication failed');
    return result;
  }
  const admitted = await publish('audio/0');
  const changed = await publish('thumb/0');
  expect(selectUnavailableQuiz(run, 'quiz-fingerprint', 'Frozen empty quiz')).toBe(true);
  const accounting = createArtifactAccounting([admitted, changed, db.readArtifactSelection(job.id, 'quiz')!]);
  const wrongKey = createArtifactAccounting([admitted]);
  wrongKey.observe('getSelectedArtifact', 'audio/0', { ...admitted, logicalKey: 'another-key' });
  expect(wrongKey.snapshot().reusedCount).toBe(0);
  accounting.observe('getSelectedArtifact', 'audio/0', await getSelectedArtifact(job.id, 'audio/0', 'fingerprint'));
  expect(accounting.snapshot().reusedCount).toBe(1);
  const fresh = await publish('clip/0');
  accounting.observe('publishArtifact', 'clip/0', fresh);
  accounting.observe('getSelectedArtifact', 'clip/0', await getSelectedArtifact(job.id, 'clip/0', 'fingerprint'));
  accounting.observe('getSelectedArtifact', 'quiz', await getSelectedArtifact(job.id, 'quiz', 'quiz-fingerprint'));
  accounting.observe('getSelectedArtifact', 'thumb/0', await getSelectedArtifact(job.id, 'thumb/0', 'fingerprint'));
  expect(accounting.snapshot().reusedCount).toBe(2);
  // Same bytes/fingerprint, but a different immutable selected path is not the admitted identity.
  await publish('thumb/0');
  accounting.observe('getSelectedArtifact', 'thumb/0', await getSelectedArtifact(job.id, 'thumb/0', 'fingerprint'));
  expect(accounting.snapshot()).toMatchObject({ reusedCount: 1, reusedClips: 0, regeneratedCount: 1,
    sameAttemptSelectionCount: 1, unavailableSelectionCount: 1, changedAdmissionSelectionCount: 1 });
  const freshAccounting = createArtifactAccounting([]);
  freshAccounting.observe('publishArtifact', 'clip/0', fresh);
  freshAccounting.observe('getSelectedArtifact', 'clip/0', fresh);
  expect(freshAccounting.snapshot()).toMatchObject({ reusedCount: 0, regeneratedCount: 1, sameAttemptSelectionCount: 1 });
});

const file = (name: string, sha256: string) => ({ name, sha256, bytes: 10 });
const fixture: PipelineFixture = { name: 'short', identity: 'frozen', sceneCount: 3, checkpointClip: 0, settings: {},
  script: file('script.json', 'script'), audio: file('audio.flac', 'audio'), image: file('image.png', 'image'), deck: file('deck.pdf', 'deck'),
  clips: [0, 1, 2].map(i => file('clip-' + i, 'clip-' + i)), thumbnails: [0, 1, 2].map(i => file('thumb-' + i, 'thumb-' + i)),
  generatedImages: [file('short-generated-0.png', 'generated-0'), file('short-generated-2.png', 'generated-2')], files: [] };
const scenes = [{ slideTitle: 'Overview' }, { kind: 'analogy' }, { slideTitle: 'Checklist' }];

it('requires the exact common inventory and frozen audio/image/clip/thumbnail references before admission', () => {
  const expected = expectedSeedInventory(fixture, 'resumed', false, scenes);
  const rows = expected.map(reference => ({ ...reference, outcome: 'available' as const }));
  expect(rows.map(row => row.key).sort()).toEqual(['audio/0', 'audio/1', 'audio/2', 'clip/0', 'generated_slide_0', 'generated_slide_2', 'script', 'slide/0', 'slide/1', 'thumb/0']);
  expect(() => verifySeedInventory(expected, rows)).not.toThrow();
  expect(expectedSeedInventory(fixture, 'fresh', true, scenes)).toEqual([]);
  expect(expectedSeedInventory(fixture, 'fixed-clips', false, scenes)).toHaveLength(15);
  expect(expectedSeedInventory(fixture, 'resumed', true, scenes)).toHaveLength(11);
});

it.each(['missing-audio', 'changed-thumbnail', 'unexpected-fresh'])('rejects %s at admission', fault => {
  const expected = expectedSeedInventory(fixture, 'resumed', false, scenes);
  const rows = expected.map(reference => ({ ...reference, outcome: 'available' as const }));
  if (fault === 'missing-audio') expect(() => verifySeedInventory(expected, rows.filter(row => row.key !== 'audio/1'))).toThrow(/inventory/i);
  if (fault === 'changed-thumbnail') expect(() => verifySeedInventory(expected, rows.map(row => row.key === 'thumb/0' ? { ...row, sha256: 'changed' } : row))).toThrow(/thumb\/0/);
  if (fault === 'unexpected-fresh') expect(() => verifySeedInventory([], rows)).toThrow(/inventory/i);
});

it('checks persisted selected identities independently of files surviving or identical replacement bytes', () => {
  const admission = [{ logicalKey: 'audio/0', outcome: 'available' as const, filePath: '/still-existing/original', sha256: 'same', size: 10,
    fingerprint: 'input', producerToken: 'old', generation: 1 }];
  expect(() => verifySelectionIdentities(admission, admission)).not.toThrow();
  expect(() => verifySelectionIdentities(admission, [])).toThrow(/identity/i);
  expect(() => verifySelectionIdentities(admission, [{ ...admission[0], filePath: '/different/immutable/path' }])).toThrow(/identity/i);
  expect(() => verifySelectionIdentities(admission, [{ ...admission[0], producerToken: 'replacement' }])).toThrow(/identity/i);
});
