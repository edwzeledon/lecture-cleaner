import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as db from '@/lib/db';

const now = 1_800_000_000_000;
let dir: string;
let previousPath: string | undefined;
beforeEach(() => {
  db.closeDatabase();
  previousPath = process.env.DB_PATH;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-runs-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => {
  db.closeDatabase();
  process.env.DB_PATH = previousPath;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
function queued() {
  const job = db.createJob('lecture.vtt');
  return db.markInputsReady(job.id, { transcriptPath: '/input/lecture.vtt' });
}
function run(token = 'owner') {
  const dispatch = queued();
  expect(db.claimRun(dispatch.jobId, dispatch.generation, token, now)).toEqual({
    status: 'claimed', run: { ...dispatch, token },
  });
  return { ...dispatch, token };
}

describe('durable dispatch and ownership', () => {
  it('stops only the live owner and preserves its generation, progress, selections and retry count', () => {
    const owner = run();
    db.updateRunProgress(owner, 'VIDEO_RENDER', 72, 'Rendering');
    db.safeRun("UPDATE jobs SET retry_count=2,error_message='previous',error_stage='VIDEO_RENDER' WHERE id=@id", { id: owner.jobId });
    const artifact = { ...owner, producerToken: owner.token, logicalKey: 'quiz', outcome: 'available' as const,
      filePath: '/selected/quiz.json', fingerprint: 'quiz-v1', size: 2, sha256: 'ab' };
    expect(db.selectArtifact(owner, artifact)).toBe(true);
    expect(db.markRunStopped({ ...owner, token: 'stale' })).toBe(false);
    expect(db.markRunStopped({ ...owner, generation: 0 })).toBe(false);
    expect(db.markRunStopped(owner)).toBe(true);
    expect(db.getJob(owner.jobId)).toMatchObject({status: 'QUEUED', currentStep: 'Stopped; waiting for restart',
      progress: 72, queueGeneration: 1, retryCount: 2, runToken: undefined, leaseUntilMs: undefined,
      errorMessage: undefined, errorStage: undefined});
    expect(db.readArtifactSelection(owner.jobId, 'quiz')).toMatchObject({ filePath: artifact.filePath });
    const expired = run();
    vi.mocked(Date.now).mockReturnValue(now + 90_000);
    expect(db.markRunStopped(expired)).toBe(false);
  });

  it('publishes paths and generation 1 atomically, and rejects incomplete uploads', () => {
    const job = db.createJob('lecture.vtt');
    expect(db.claimRun(job.id, 0, 'worker', now)).toEqual({ status: 'not-ready' });
    expect(() => db.markInputsReady(job.id, {})).toThrow();
    expect(db.getJob(job.id)).toMatchObject({ status: 'UPLOADED', queueGeneration: 0 });
    expect(db.markInputsReady(job.id, { transcriptPath: '/input/t.vtt', notesPath: '/input/n.txt' }))
      .toEqual({ jobId: job.id, generation: 1 });
    expect(db.getJob(job.id)).toMatchObject({ status: 'QUEUED', queueGeneration: 1,
      transcriptPath: '/input/t.vtt', notesPath: '/input/n.txt' });
    expect(() => db.markInputsReady(job.id, { slidesPath: '/other.pdf' })).toThrow();
    expect(db.getJob(job.id)!.slidesPath).toBeUndefined();
  });

  it('holds a claim for 90 seconds, renews only its owner, and permits expiry takeover', () => {
    const owner = run();
    expect(db.getJob(owner.jobId)!.leaseUntilMs).toBe(now + 90_000);
    expect(db.claimRun(owner.jobId, 1, 'competitor', now + 89_999)).toEqual({ status: 'busy' });
    expect(db.renewRun(owner.jobId, 1, 'competitor', now + 10_000)).toBe(false);
    expect(db.renewRun(owner.jobId, 2, owner.token, now + 10_000)).toBe(false);
    expect(db.renewRun(owner.jobId, 1, owner.token, now + 10_000)).toBe(true);
    expect(db.getJob(owner.jobId)!.leaseUntilMs).toBe(now + 100_000);
    expect(db.claimRun(owner.jobId, 1, 'competitor', now + 99_999)).toEqual({ status: 'busy' });
    expect(db.claimRun(owner.jobId, 1, 'competitor', now + 100_000)).toEqual({
      status: 'claimed', run: { ...owner, token: 'competitor' },
    });
    expect(db.renewRun(owner.jobId, 1, owner.token, now + 100_001)).toBe(false);
  });

  it('rejects stale progress, failure, renewal and release after expiry or takeover', () => {
    const owner = run();
    expect(db.updateRunProgress(owner, 'SCRIPT_GENERATION', 25, 'Writing')).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
    expect(db.renewRun(owner.jobId, 1, owner.token, now + 90_000)).toBe(false);
    expect(db.updateRunProgress(owner, 'AUDIO_SYNTHESIS', 50, 'Old')).toBe(false);
    expect(db.markTerminalFailure(owner.jobId, 1, 'old failure', 'SCRIPT_GENERATION', owner.token)).toBe(false);
    db.claimRun(owner.jobId, 1, 'new', now + 90_000);
    expect(db.updateRunProgress(owner, 'AUDIO_SYNTHESIS', 50, 'Old')).toBe(false);
    expect(db.markTerminalFailure(owner.jobId, 1, 'old failure', 'SCRIPT_GENERATION', owner.token)).toBe(false);
    expect(db.releaseRun(owner)).toBe(false);
    expect(db.getJob(owner.jobId)).toMatchObject({ status: 'SCRIPT_GENERATION', progress: 25, runToken: 'new' });
  });

  it('releases claims, queues retries and fences queue terminal failures behind live claims', () => {
    const owner = run();
    expect(db.markQueueRetry(owner.jobId, 1, 'retry')).toBe(false);
    expect(db.markTerminalFailure(owner.jobId, 1, 'failed', 'PARSING_INPUTS')).toBe(false);
    expect(db.releaseRun(owner)).toBe(true);
    expect(db.markQueueRetry(owner.jobId, 2, 'stale')).toBe(false);
    expect(db.markQueueRetry(owner.jobId, 1, 'retry')).toBe(true);
    expect(db.getJob(owner.jobId)).toMatchObject({ status: 'QUEUED', errorMessage: 'retry' });
    expect(db.markTerminalFailure(owner.jobId, 1, 'failed', 'PARSING_INPUTS')).toBe(true);
    expect(db.getJob(owner.jobId)).toMatchObject({ status: 'FAILED', errorMessage: 'failed' });
    expect(db.getJob(owner.jobId)!.runToken).toBeUndefined();
    expect(db.getJob(owner.jobId)!.leaseUntilMs).toBeUndefined();
    expect(db.claimRun(owner.jobId, 1, 'late', now)).toEqual({ status: 'terminal' });
  });

  it('increments a failed generation exactly once for concurrent manual retry requests', async () => {
    const owner = run();
    expect(db.markTerminalFailure(owner.jobId, 1, 'failed', 'PARSING_INPUTS', owner.token)).toBe(true);
    const results = await Promise.all([1, 2].map(() => Promise.resolve().then(() => db.beginManualRetry(owner.jobId))));
    expect(results).toEqual([{ jobId: owner.jobId, generation: 2 }, 'already-queued']);
    expect(db.getJob(owner.jobId)).toMatchObject({ status: 'QUEUED', queueGeneration: 2 });
    expect(db.claimRun(owner.jobId, 1, 'stale', now)).toEqual({ status: 'stale' });
    expect(db.claimRun('missing', 1, 'worker', now)).toEqual({ status: 'missing' });
    expect(() => db.beginManualRetry(db.createJob('pending.vtt').id)).toThrow();
  });


  it('keeps terminal state and a retried generation immutable to an obsolete worker', () => {
    const old = run();
    vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
    expect(db.markTerminalFailure(old.jobId, 1, 'exhausted', 'SCRIPT_GENERATION')).toBe(true);
    expect(db.updateRunProgress(old, 'VIDEO_RENDER', 90, 'late')).toBe(false);
    expect(db.markQueueRetry(old.jobId, 1, 'late')).toBe(false);
    expect(db.getJob(old.jobId)!.status).toBe('FAILED');
    expect(db.beginManualRetry(old.jobId)).toEqual({ jobId: old.jobId, generation: 2 });
    expect(db.claimRun(old.jobId, 2, 'new', now + 90_000).status).toBe('claimed');
    expect(db.updateRunProgress(old, 'VIDEO_RENDER', 90, 'late')).toBe(false);
    expect(db.markTerminalFailure(old.jobId, 1, 'late', 'VIDEO_RENDER', old.token)).toBe(false);
    expect(db.markTerminalFailure(old.jobId, 1, 'late', 'VIDEO_RENDER')).toBe(false);
    expect(db.markQueueRetry(old.jobId, 1, 'late')).toBe(false);
    expect(db.releaseRun(old)).toBe(false);
    expect(db.getJob(old.jobId)).toMatchObject({ status: 'QUEUED', queueGeneration: 2, runToken: 'new', progress: 0 });
  });

  it('clears ownership on existing terminal transitions and keeps ownership private', () => {
    const completed = run();
    const publicJob = db.toPublicJob(db.getJob(completed.jobId)!);
    expect(publicJob).not.toHaveProperty('runToken');
    expect(publicJob).not.toHaveProperty('leaseUntilMs');
    db.completeJob(completed.jobId, '/out/video.mp4', null, 10);
    expect(db.getJob(completed.jobId)).toMatchObject({ status: 'COMPLETED', runToken: undefined, leaseUntilMs: undefined });
    expect(db.updateRunProgress(completed, 'VIDEO_RENDER', 90, 'late')).toBe(false);
    expect(db.markRunStopped(completed)).toBe(false);
    const failed = run();
    db.failJob(failed.jobId, 'error', 'PARSING_INPUTS');
    expect(db.markRunStopped(failed)).toBe(false);
    expect(db.getJob(failed.jobId)).toMatchObject({ status: 'FAILED', runToken: undefined, leaseUntilMs: undefined });
  });

  it('migrates interrupted v5 processing to recoverable failures without changing uploads or completed jobs', () => {
    const connection = db.getDatabase();
    const statuses = ['UPLOADED', 'COMPLETED', 'QUEUED', 'PARSING_INPUTS', 'SCRIPT_GENERATION', 'AUDIO_SYNTHESIS', 'VIDEO_RENDER'];
    for (const status of statuses) {
      const job = db.createJob(`${status}.vtt`);
      connection.prepare(`UPDATE jobs SET id=?, status=?, current_step='Working', transcript_path='/input/t.vtt', output_path='/output/video.mp4' WHERE id=?`)
        .run(status, status, job.id);
    }
    connection.exec(`DROP TABLE selected_artifacts; ALTER TABLE jobs DROP COLUMN queue_generation;
      ALTER TABLE jobs DROP COLUMN run_token; ALTER TABLE jobs DROP COLUMN lease_until_ms; PRAGMA user_version = 5;`);
    db.closeDatabase();
    expect(db.getDatabase().pragma('user_version', { simple: true })).toBe(7);
    for (const status of statuses.slice(2)) {
      expect(db.getJob(status)).toMatchObject({ status: 'FAILED', errorStage: status, currentStep: 'Failed',
        queueGeneration: 0, transcriptPath: '/input/t.vtt', outputPath: '/output/video.mp4' });
      expect(db.getJob(status)?.errorMessage).toMatch(/upgrade.*interrupt/i);
      expect(db.beginManualRetry(status)).toEqual({ jobId: status, generation: 1 });
      expect(db.claimRun(status, 1, 'worker', now).status).toBe('claimed');
    }
    expect(db.getJob('UPLOADED')).toMatchObject({ status: 'UPLOADED', queueGeneration: 0 });
    expect(db.getJob('COMPLETED')).toMatchObject({ status: 'COMPLETED', outputPath: '/output/video.mp4' });
  });
});
