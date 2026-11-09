import { OwnershipLostError } from '@/lib/processing/errors';
import { selectArtifact, type SelectedArtifact } from './artifacts';
import { randomUUID } from 'crypto';
import { Job, JobStage } from '@/lib/types';
import { getDatabase, safeGet, safeRun } from './client';

export interface Dispatch { jobId: string; generation: number }
export interface Run extends Dispatch { token: string }
export type ClaimResult =
  | { status: 'claimed'; run: Run }
  | { status: 'busy' | 'stale' | 'not-ready' | 'terminal' | 'missing' };
type InputPaths = Partial<Pick<Job, 'transcriptPath' | 'slidesPath' | 'notesPath'>>;
const active = "status IN ('QUEUED','PARSING_INPUTS','SCRIPT_GENERATION','AUDIO_SYNTHESIS','VIDEO_RENDER')";
const owner = `id=@jobId AND queue_generation=@generation AND run_token=@token
  AND lease_until_ms>@now AND ${active}`;
const unclaimed = '(run_token IS NULL OR lease_until_ms<=@now)';

/** Call only after every input file has finished writing. */
export function markInputsReady(jobId: string, paths: InputPaths): Dispatch {
  if (!paths.transcriptPath?.trim() && !paths.slidesPath?.trim()) {
    throw new Error('A transcript or slide deck is required');
  }
  return getDatabase().transaction(() => {
    const result = safeGet<{ generation: number }>(`UPDATE jobs SET
      transcript_path=@transcript, slides_path=@slides, notes_path=@notes,
      queue_generation=queue_generation+1, status='QUEUED', current_step='Queued'
      WHERE id=@jobId AND status='UPLOADED' AND queue_generation=0
      RETURNING queue_generation AS generation`, {
      jobId, transcript: paths.transcriptPath ?? null, slides: paths.slidesPath ?? null,
      notes: paths.notesPath ?? null,
    });
    if (!result) throw new Error('Job is missing or inputs are already ready');
    return { jobId, generation: result.generation };
  }).immediate();
}

export function beginManualRetry(jobId: string): Dispatch | 'already-queued' {
  return getDatabase().transaction(() => {
    const row = safeGet<{ generation: number }>(`UPDATE jobs SET status='QUEUED',
      queue_generation=queue_generation+1, run_token=NULL, lease_until_ms=NULL,
      error_message=NULL, error_stage=NULL, progress=0, current_step='Queued', completed_at=NULL
      WHERE id=@jobId AND status='FAILED'
        AND (transcript_path IS NOT NULL OR slides_path IS NOT NULL)
      RETURNING queue_generation AS generation`, { jobId });
    if (row) return { jobId, generation: row.generation };
    if (safeGet(`SELECT id FROM jobs WHERE id=@jobId AND queue_generation>0 AND ${active}`, { jobId })) {
      return 'already-queued';
    }
    throw new Error('Only failed jobs with ready inputs can be retried');
  }).immediate();
}

export function claimRun(jobId: string, generation: number, token: string, nowMs: number): ClaimResult {
  if (!token) throw new Error('A run token is required');
  return getDatabase().transaction((): ClaimResult => {
    const result = safeRun(`UPDATE jobs SET run_token=@token, lease_until_ms=@lease
      WHERE id=@jobId AND queue_generation=@generation AND queue_generation>0
      AND ${active} AND ${unclaimed}`, { jobId, generation, token, now: nowMs, lease: nowMs + 90_000 });
    if (result.changes) return { status: 'claimed', run: { jobId, generation, token } };
    const row = safeGet<{ status: JobStage; queue_generation: number }>(
      'SELECT status, queue_generation FROM jobs WHERE id=@jobId', { jobId });
    if (!row) return { status: 'missing' };
    if (row.queue_generation !== generation) return { status: 'stale' };
    if (row.status === 'UPLOADED' || row.queue_generation === 0) return { status: 'not-ready' };
    if (row.status === 'FAILED' || row.status === 'COMPLETED') return { status: 'terminal' };
    return { status: 'busy' };
  }).immediate();
}

export function renewRun(jobId: string, generation: number, token: string, nowMs: number): boolean {
  return safeRun(`UPDATE jobs SET lease_until_ms=@lease WHERE ${owner}`,
    { jobId, generation, token, now: nowMs, lease: nowMs + 90_000 }).changes > 0;
}

export function updateRunProgress(run: Run, stage: JobStage, progress: number, step: string): boolean {
  if (!['PARSING_INPUTS', 'SCRIPT_GENERATION', 'AUDIO_SYNTHESIS', 'VIDEO_RENDER'].includes(stage)) {
    throw new Error('Run progress requires a processing stage');
  }
  return safeRun(`UPDATE jobs SET status=@stage, progress=@progress, current_step=@step WHERE ${owner}`,
    { ...run, now: Date.now(), stage, progress, step }).changes > 0;
}

// The worker owns diagnostics for these settlement queries. SQLite errors must
// reach its forced-recovery path without logging raw statements or stacks.
export function readDispatchStage(dispatch: Dispatch): JobStage | undefined {
  return getDatabase().prepare('SELECT status FROM jobs WHERE id=? AND queue_generation=?')
    .pluck().get(dispatch.jobId, dispatch.generation) as JobStage | undefined;
}

export function markRunStopped(run: Run): boolean {
  return getDatabase().prepare(`UPDATE jobs SET status='QUEUED', current_step='Stopped; waiting for restart',
    error_message=NULL, error_stage=NULL, run_token=NULL, lease_until_ms=NULL WHERE ${owner}`)
    .run({ ...run, now: Date.now() }).changes > 0;
}

export function releaseRun(run: Run): boolean {
  return safeRun(`UPDATE jobs SET run_token=NULL, lease_until_ms=NULL WHERE ${owner}`,
    { ...run, now: Date.now() }).changes > 0;
}

/** Owner transitions clear the claim atomically; tokenless broker sync requires no live owner. */
export function markQueueRetry(jobId: string, generation: number, message: string, token?: string): boolean {
  const condition = token !== undefined ? owner
    : `id=@jobId AND queue_generation=@generation AND ${active} AND ${unclaimed}`;
  return safeRun(`UPDATE jobs SET status='QUEUED', current_step='Queued for retry',
    error_message=@message, run_token=NULL, lease_until_ms=NULL WHERE ${condition}`,
  { jobId, generation, message, token: token ?? null, now: Date.now() }).changes > 0;
}

/** Owner transitions clear the claim atomically; tokenless broker sync requires no live owner. */
export function markTerminalFailure(
  jobId: string, generation: number, message: string, stage: JobStage, token?: string
): boolean {
  const condition = token !== undefined ? owner
    : `id=@jobId AND queue_generation=@generation AND ${active} AND ${unclaimed}`;
  return safeRun(`UPDATE jobs SET status='FAILED', error_message=@message, error_stage=@stage,
    current_step='Failed', retry_count=retry_count+1, run_token=NULL, lease_until_ms=NULL
    WHERE ${condition}`, { jobId, generation, message, stage, token: token ?? null, now: Date.now() }).changes > 0;
}

/** Execute a synchronous write transaction only while the run owns a live lease. */
export function withRunOwnership(run: Run, write: () => void): boolean {
  const db = getDatabase();
  return db.transaction(() => {
    if (!db.prepare(`SELECT 1 FROM jobs WHERE ${owner}`).get({ ...run, now: Date.now() })) return false;
    write();
    return true;
  }).immediate();
}

export function updateRunMetadata(run: Run, values: {
  scriptPath?: string; originalDuration?: number; targetWords?: number; targetRationale?: string; warnings?: string[];
}): boolean {
  return withRunOwnership(run, () => {
    const db = getDatabase();
    if (values.scriptPath !== undefined) db.prepare('UPDATE jobs SET script_path=? WHERE id=?').run(values.scriptPath, run.jobId);
    if (values.originalDuration !== undefined) db.prepare('UPDATE jobs SET original_duration=? WHERE id=?').run(values.originalDuration, run.jobId);
    if (values.targetWords !== undefined) db.prepare('UPDATE jobs SET target_words=?, target_rationale=? WHERE id=?').run(values.targetWords, values.targetRationale ?? null, run.jobId);
    if (values.warnings?.length) {
      const row = db.prepare('SELECT warnings FROM jobs WHERE id=?').get(run.jobId) as { warnings: string | null };
      let existing: string[] = [];
      try { const parsed = JSON.parse(row.warnings ?? '[]'); if (Array.isArray(parsed)) existing = parsed.filter((w): w is string => typeof w === 'string'); } catch { /* malformed old warnings */ }
      db.prepare('UPDATE jobs SET warnings=? WHERE id=?').run(JSON.stringify([...new Set([...existing, ...values.warnings])]), run.jobId);
    }
  });
}

export function replaceRunTranscript(run: Run, segments: import('@/lib/types').TranscriptSegment[]): boolean {
  return withRunOwnership(run, () => {
    const db = getDatabase();
    db.prepare('DELETE FROM segments WHERE job_id=?').run(run.jobId);
    const insert = db.prepare('INSERT INTO segments (id, job_id, start_time, end_time, speaker, text, sequence_number) VALUES (?, ?, ?, ?, ?, ?, ?)');
    segments.forEach((s, i) => insert.run(s.id || randomUUID(), run.jobId, s.start, s.end, s.speaker ?? null, s.text, i));
    db.prepare('UPDATE jobs SET original_duration=? WHERE id=?').run(segments[segments.length - 1].end, run.jobId);
  });
}

export interface OutputPackage {
  artifacts: Extract<SelectedArtifact, { outcome: 'available' }>[];
  duration: number;
}

/** Select every package member and terminal state in one live-owner transaction. */
export function completeRun(run: Run, output: OutputPackage): boolean {
  return withRunOwnership(run, () => {
    const video = output.artifacts.find(a => a.logicalKey === 'final_video');
    const scenes = output.artifacts.find(a => a.logicalKey === 'scenes_manifest');
    if (!video || !scenes || !Number.isFinite(output.duration) || output.duration <= 0) {
      throw new Error('Incomplete output package');
    }
    for (const artifact of output.artifacts) {
      if (!selectArtifact(run, artifact)) throw new OwnershipLostError('Run lost ownership');
    }
    safeRun(`UPDATE jobs SET status='COMPLETED', progress=100, current_step='Done',
      output_path=@out, qa_digest_path=@qa, output_duration=@duration,
      run_token=NULL, lease_until_ms=NULL, error_message=NULL, error_stage=NULL,
      completed_at=CURRENT_TIMESTAMP WHERE id=@jobId`, {
      jobId: run.jobId, out: video.filePath,
      qa: output.artifacts.find(a => a.logicalKey === 'qa_digest')?.filePath ?? null, duration: output.duration,
    });
  });
}
