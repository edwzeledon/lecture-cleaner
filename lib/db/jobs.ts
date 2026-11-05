import { getJobActivity } from '@/lib/job-display';
import { v4 as uuidv4 } from 'uuid';
import { safeRun, safeGet, safeAll } from './client';
import { Job, JobStage, LectureContext, ReviewMode } from '@/lib/types';

interface JobRow {
  id: string;
  status: string;
  progress: number;
  current_step: string;
  original_filename: string;
  original_duration: number | null;
  course_name: string | null;
  lecture_topic: string | null;
  audience_level: string;
  mode: string;
  warnings: string | null;
  target_words: number | null;
  target_rationale: string | null;
  transcript_path: string | null;
  slides_path: string | null;
  notes_path: string | null;
  script_path: string | null;
  output_path: string | null;
  qa_digest_path: string | null;
  output_duration: number | null;
  error_message: string | null;
  error_stage: string | null;
  retry_count: number;
  queue_generation: number;
  run_token: string | null;
  lease_until_ms: number | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function parseWarnings(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
}

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    status: row.status as JobStage,
    progress: row.progress,
    currentStep: row.current_step,
    originalFilename: row.original_filename,
    originalDuration: row.original_duration ?? undefined,
    lectureContext: {
      courseName: row.course_name ?? undefined,
      lectureTopic: row.lecture_topic ?? undefined,
      audienceLevel: (row.audience_level as Job['lectureContext']['audienceLevel']) || 'undergraduate',
    },
    mode: (row.mode as ReviewMode) || 'standard',
    warnings: parseWarnings(row.warnings),
    targetWords: row.target_words ?? undefined,
    targetRationale: row.target_rationale ?? undefined,
    transcriptPath: row.transcript_path ?? undefined,
    slidesPath: row.slides_path ?? undefined,
    notesPath: row.notes_path ?? undefined,
    scriptPath: row.script_path ?? undefined,
    outputPath: row.output_path ?? undefined,
    qaDigestPath: row.qa_digest_path ?? undefined,
    outputDuration: row.output_duration ?? undefined,
    errorMessage: row.error_message ?? undefined,
    errorStage: row.error_stage ?? undefined,
    retryCount: row.retry_count,
    queueGeneration: row.queue_generation,
    runToken: row.run_token ?? undefined,
    leaseUntilMs: row.lease_until_ms ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? undefined,
  };
}

export function createJob(
  originalFilename: string,
  lectureContext?: Partial<LectureContext>,
  mode: ReviewMode = 'standard'
): Job {
  const id = uuidv4();
  safeRun(
    `INSERT INTO jobs (id, original_filename, course_name, lecture_topic, audience_level, mode)
     VALUES (@id, @filename, @course, @topic, @audience, @mode)`,
    {
      id,
      filename: originalFilename,
      course: lectureContext?.courseName ?? null,
      topic: lectureContext?.lectureTopic ?? null,
      audience: lectureContext?.audienceLevel ?? 'undergraduate',
      mode,
    }
  );
  const job = getJob(id);
  if (!job) throw new Error('Failed to create job');
  return job;
}

/** Best-effort: a warnings write must never fail a job. */
export function setJobWarnings(id: string, warnings: string[]): void {
  try {
    safeRun('UPDATE jobs SET warnings=@w WHERE id=@id', { id, w: JSON.stringify(warnings) });
  } catch (err) {
    console.warn(`[db] failed to persist warnings for ${id}:`, err);
  }
}

/** Best-effort: a target write must never fail a job. */
export function setJobTarget(id: string, targetWords: number, targetRationale: string): void {
  try {
    safeRun('UPDATE jobs SET target_words=@w, target_rationale=@r WHERE id=@id', {
      id, w: targetWords, r: targetRationale,
    });
  } catch (err) {
    console.warn(`[db] failed to persist target for ${id}:`, err);
  }
}

export function getJob(id: string): Job | null {
  const row = safeGet<JobRow>('SELECT * FROM jobs WHERE id = @id', { id });
  return row ? rowToJob(row) : null;
}

/**
 * Allowlist of Job fields safe to expose to API clients. Excludes server
 * filesystem paths (transcriptPath, slidesPath, notesPath, scriptPath,
 * outputPath, qaDigestPath).
 */
export function toPublicJob(job: Job) {
  return {
    id: job.id,
    status: job.status,
    activity: getJobActivity(job),
    progress: job.progress,
    currentStep: job.currentStep,
    originalFilename: job.originalFilename,
    originalDuration: job.originalDuration,
    outputDuration: job.outputDuration,
    errorStage: job.errorStage,
    errorMessage: job.errorMessage,
    retryCount: job.retryCount,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
    lectureContext: job.lectureContext,
    mode: job.mode,
    warnings: job.warnings,
    targetWords: job.targetWords,
    targetRationale: job.targetRationale,
  };
}

export type PublicJob = ReturnType<typeof toPublicJob>;

export function getAllJobs(status?: JobStage): Job[] {
  const rows = status
    ? safeAll<JobRow>('SELECT * FROM jobs WHERE status = @status ORDER BY created_at DESC, rowid DESC', { status })
    : safeAll<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC');
  return rows.map(rowToJob);
}

export function getResumableJobs(): Job[] {
  const rows = safeAll<JobRow>(
    `SELECT * FROM jobs
     WHERE status IN ('PARSING_INPUTS','SCRIPT_GENERATION','AUDIO_SYNTHESIS','VIDEO_RENDER')
     ORDER BY created_at ASC`
  );
  return rows.map(rowToJob);
}

export function updateJobProgress(id: string, status: JobStage, progress: number, currentStep: string): void {
  safeRun(
    `UPDATE jobs SET status=@status, progress=@progress, current_step=@step WHERE id=@id`,
    { id, status, progress, step: currentStep }
  );
}

export function updateJobPaths(
  id: string,
  paths: Partial<Pick<Job, 'transcriptPath' | 'slidesPath' | 'notesPath' | 'scriptPath'>>
): void {
  safeRun(
    `UPDATE jobs SET
       transcript_path = COALESCE(@transcript, transcript_path),
       slides_path     = COALESCE(@slides, slides_path),
       notes_path      = COALESCE(@notes, notes_path),
       script_path     = COALESCE(@script, script_path)
     WHERE id=@id`,
    {
      id,
      transcript: paths.transcriptPath ?? null,
      slides: paths.slidesPath ?? null,
      notes: paths.notesPath ?? null,
      script: paths.scriptPath ?? null,
    }
  );
}

export function updateJobDuration(id: string, originalDuration: number): void {
  safeRun('UPDATE jobs SET original_duration=@d WHERE id=@id', { id, d: originalDuration });
}

export function failJob(id: string, errorMessage: string, errorStage: JobStage): void {
  safeRun(
    `UPDATE jobs SET status='FAILED', error_message=@msg, error_stage=@stage,
       run_token=NULL, lease_until_ms=NULL, retry_count = retry_count + 1
     WHERE id=@id`,
    { id, msg: errorMessage, stage: errorStage }
  );
}

export function completeJob(id: string, outputPath: string, qaDigestPath: string | null, outputDuration: number): void {
  safeRun(
    `UPDATE jobs SET status='COMPLETED', progress=100, current_step='Done',
       output_path=@out, qa_digest_path=@qa, output_duration=@dur,
       run_token=NULL, lease_until_ms=NULL,
       error_message=NULL, error_stage=NULL, completed_at=CURRENT_TIMESTAMP
     WHERE id=@id`,
    { id, out: outputPath, qa: qaDigestPath, dur: outputDuration }
  );
}

export function deleteJob(id: string): boolean {
  const result = safeRun('DELETE FROM jobs WHERE id=@id', { id });
  return result.changes > 0;
}
