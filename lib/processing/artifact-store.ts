import { createHash } from 'crypto';
import fs, { createReadStream } from 'fs';
import { finished } from 'node:stream/promises';
import path from 'path';
import { readArtifactSelection, selectArtifact, type SelectedArtifact } from '@/lib/db/artifacts';
import type { Run } from '@/lib/db/job-runs';
import { withLocalWork } from './local-work';
import { isInterruption } from './errors';
import { createOperationContext, runOperation, throwIfInterrupted, type OperationContext, type OperationDetails } from './operation';

export type { SelectedArtifact } from '@/lib/db/artifacts';
export type ArtifactValidator = (filePath: string, options?: { context: OperationContext }) => Promise<{ duration?: number } | void>;

/** Callers include upstream hashes and all relevant voice/render/prompt settings, in stable order. */
export function artifactFingerprint(parts: readonly (string | Buffer)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    hash.update(`${bytes.length}:`).update(bytes);
  }
  return hash.digest('hex');
}

async function artifactOperation<T>(
  context: OperationContext | undefined, operation: 'integrity' | 'publication',
  work: (child: OperationContext) => Promise<T>, details?: OperationDetails,
): Promise<T> {
  const root = context ?? createOperationContext();
  try { return await runOperation(root, operation, work, details); }
  finally { if (!context) await root.scope.close(); }
}

async function digest(filePath: string, ctx: OperationContext): Promise<string> {
  let release!: () => void;
  ctx.scope.track(new Promise<void>(resolve => { release = resolve; }));
  try {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { signal: ctx.signal });
    try {
      for await (const chunk of stream) { throwIfInterrupted(ctx); hash.update(chunk); }
      throwIfInterrupted(ctx);
      return hash.digest('hex');
    } finally {
      stream.destroy();
      await finished(stream).catch(() => {});
    }
  } finally { release(); }
}

export function hashFile(filePath: string, context?: OperationContext): Promise<string> {
  return artifactOperation(context, 'integrity', ctx => digest(filePath, ctx));
}

export async function getSelectedArtifact(
  jobId: string, key: string, expectedFingerprint: string, context?: OperationContext,
): Promise<SelectedArtifact | null> {
  if (context) throwIfInterrupted(context);
  const selected = readArtifactSelection(jobId, key);
  if (!selected || selected.fingerprint !== expectedFingerprint) return null;
  try {
    return await artifactOperation(context, 'integrity', async ctx => {
      if (selected.outcome === 'unavailable') return selected;
      const stat = fs.lstatSync(selected.filePath);
      if (!stat.isFile() || stat.size !== selected.size || await digest(selected.filePath, ctx) !== selected.sha256) {
        throw Error('Selected artifact integrity check failed.');
      }
      return selected;
    }, { reuse: 'reused', bytes: selected.outcome === 'available' ? selected.size : undefined });
  } catch (error) {
    if (context) throwIfInterrupted(context);
    if (isInterruption(error)) throw error;
    return null;
  }
}

/** Producer must finish and close the temporary file before calling. Never write the returned path. */
export function publishArtifact(
  run: Run, key: string, temporaryPath: string, fingerprint: string, validate: ArtifactValidator,
  options: { afterRename?: (filePath: string, context?: OperationContext) => Promise<void>; context?: OperationContext } = {},
): Promise<SelectedArtifact | 'lost-ownership'> {
  return artifactOperation(options.context, 'publication', async ctx => {
    const stat = fs.lstatSync(temporaryPath);
    if (!stat.isFile() || stat.size === 0) throw new Error('Artifact must be a nonempty regular file');
    const metadata = await withLocalWork(ctx, () => validate(temporaryPath, { context: ctx }));
    throwIfInterrupted(ctx);
    const sha256 = await hashFile(temporaryPath, ctx);
    throwIfInterrupted(ctx);
    const attempt = fs.mkdtempSync(path.join(path.dirname(path.resolve(temporaryPath)),
      `.artifact-g${run.generation}-${artifactFingerprint([run.token]).slice(0, 16)}-`));
    const filePath = path.join(attempt, `artifact${path.extname(temporaryPath)}`);
    fs.renameSync(temporaryPath, filePath);
    const { afterRename } = options;
    if (afterRename) await withLocalWork(ctx, () => afterRename(filePath, ctx));
    throwIfInterrupted(ctx);
    const selected: SelectedArtifact = { jobId: run.jobId, logicalKey: key, outcome: 'available',
      filePath, sha256, size: stat.size, fingerprint, producerToken: run.token, generation: run.generation,
      ...(metadata?.duration === undefined ? {} : { duration: metadata.duration }) };
    return selectArtifact(run, selected) ? selected : 'lost-ownership';
  }, { reuse: 'regenerated' });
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
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size === 0) throw new Error('Artifact must be a nonempty regular file');
    throwIfInterrupted(ctx);
    const sha256 = await hashFile(filePath, ctx);
    throwIfInterrupted(ctx);
    const selected: SelectedArtifact = { jobId: run.jobId, logicalKey: key, outcome: 'available',
      filePath, sha256, size: stat.size, fingerprint, producerToken: run.token, generation: run.generation };
    return selectArtifact(run, selected) ? selected : 'lost-ownership';
  } finally { release(); }
}
