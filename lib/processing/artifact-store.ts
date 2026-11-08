import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { readArtifactSelection, selectArtifact, type SelectedArtifact } from '@/lib/db/artifacts';
import type { Run } from '@/lib/db/job-runs';
import { throwIfInterrupted, type OperationContext } from './operation';

export type { SelectedArtifact } from '@/lib/db/artifacts';
export type ArtifactValidator = (filePath: string) => Promise<{ duration?: number } | void>;

/** Callers include upstream hashes and all relevant voice/render/prompt settings, in stable order. */
export function artifactFingerprint(parts: readonly (string | Buffer)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    hash.update(`${bytes.length}:`).update(bytes);
  }
  return hash.digest('hex');
}

export async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export async function getSelectedArtifact(
  jobId: string, key: string, expectedFingerprint: string
): Promise<SelectedArtifact | null> {
  const selected = readArtifactSelection(jobId, key);
  if (!selected || selected.fingerprint !== expectedFingerprint) return null;
  if (selected.outcome === 'unavailable') return selected;
  try {
    const stat = await fs.lstat(selected.filePath);
    if (!stat.isFile() || stat.size !== selected.size || await hashFile(selected.filePath) !== selected.sha256) return null;
    return selected;
  } catch { return null; }
}

/** Producer must finish and close the temporary file before calling. Never write the returned path. */
export async function publishArtifact(
  run: Run, key: string, temporaryPath: string, fingerprint: string, validate: ArtifactValidator,
  options: { afterRename?: (filePath: string) => Promise<void> } = {},
): Promise<SelectedArtifact | 'lost-ownership'> {
  const stat = await fs.lstat(temporaryPath);
  if (!stat.isFile() || stat.size === 0) throw new Error('Artifact must be a nonempty regular file');
  const metadata = await validate(temporaryPath);
  const sha256 = await hashFile(temporaryPath);
  // A private new directory prevents collisions even when one run republishes the same key.
  // It is adjacent to the temporary file so rename never crosses filesystems.
  const attempt = await fs.mkdtemp(path.join(path.dirname(path.resolve(temporaryPath)),
    `.artifact-g${run.generation}-${artifactFingerprint([run.token]).slice(0, 16)}-`));
  const filePath = path.join(attempt, `artifact${path.extname(temporaryPath)}`);
  await fs.rename(temporaryPath, filePath);
  await options.afterRename?.(filePath);
  const selected: SelectedArtifact = { jobId: run.jobId, logicalKey: key, outcome: 'available',
    filePath, sha256, size: stat.size, fingerprint, producerToken: run.token, generation: run.generation,
    ...(metadata?.duration === undefined ? {} : { duration: metadata.duration }) };
  // Losing ownership leaves an unselected immutable orphan, never an authoritative artifact.
  return selectArtifact(run, selected) ? selected : 'lost-ownership';
}

export function selectUnavailableQuiz(run: Run, fingerprint: string, warning: string): boolean {
  return selectArtifact(run, { jobId: run.jobId, logicalKey: 'quiz', outcome: 'unavailable',
    fingerprint, producerToken: run.token, generation: run.generation, warning });
}

/** Select an already atomically published immutable file without moving it away from its members. */
export async function selectPublishedArtifact(
  run: Run, key: string, filePath: string, fingerprint: string,
  ctx: OperationContext,
): Promise<SelectedArtifact | 'lost-ownership'> {
  let release!: () => void;
  ctx.scope.track(new Promise<void>(resolve => { release = resolve; }));
  try {
    throwIfInterrupted(ctx);
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.size === 0) throw new Error('Artifact must be a nonempty regular file');
    throwIfInterrupted(ctx);
    const sha256 = await hashFile(filePath);
    throwIfInterrupted(ctx);
    const selected: SelectedArtifact = { jobId: run.jobId, logicalKey: key, outcome: 'available',
      filePath, sha256, size: stat.size, fingerprint, producerToken: run.token, generation: run.generation };
    return selectArtifact(run, selected) ? selected : 'lost-ownership';
  } finally { release(); }
}
