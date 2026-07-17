import { v4 as uuidv4 } from 'uuid';
import { safeRun, safeGet, safeAll } from './client';
import { Job, JobStage, LectureContext } from '@/lib/types';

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
  created_at: string;
  updated_at: string;
  completed_at: string | null;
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? undefined,
  };
}

export function createJob(originalFilename: string, lectureContext?: Partial<LectureContext>): Job {
  const id = uuidv4();
  safeRun(
    `INSERT INTO jobs (id, original_filename, course_name, lecture_topic, audience_level)
     VALUES (@id, @filename, @course, @topic, @audience)`,
    {
      id,
      filename: originalFilename,
      course: lectureContext?.courseName ?? null,
      topic: lectureContext?.lectureTopic ?? null,
      audience: lectureContext?.audienceLevel ?? 'undergraduate',
    }
  );
  const job = getJob(id);
  if (!job) throw new Error('Failed to create job');
  return job;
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
  };
}

export type PublicJob = ReturnType<typeof toPublicJob>;

export function getAllJobs(status?: JobStage): Job[] {
  const rows = status
    ? safeAll<JobRow>('SELECT * FROM jobs WHERE status = @status ORDER BY created_at DESC', { status })
    : safeAll<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC');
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
       retry_count = retry_count + 1
     WHERE id=@id`,
    { id, msg: errorMessage, stage: errorStage }
  );
}

export function completeJob(id: string, outputPath: string, qaDigestPath: string | null, outputDuration: number): void {
  safeRun(
    `UPDATE jobs SET status='COMPLETED', progress=100, current_step='Done',
       output_path=@out, qa_digest_path=@qa, output_duration=@dur,
       error_message=NULL, error_stage=NULL, completed_at=CURRENT_TIMESTAMP
     WHERE id=@id`,
    { id, out: outputPath, qa: qaDigestPath, dur: outputDuration }
  );
}

export function resetJobToStage(id: string, stage: JobStage): void {
  safeRun(
    `UPDATE jobs SET status=@stage, error_message=NULL, error_stage=NULL WHERE id=@id`,
    { id, stage }
  );
}

export function deleteJob(id: string): boolean {
  const result = safeRun('DELETE FROM jobs WHERE id=@id', { id });
  return result.changes > 0;
}

export function cleanupOldJobs(daysOld = 7): number {
  const result = safeRun(
    `DELETE FROM jobs WHERE status IN ('COMPLETED','FAILED')
     AND created_at < datetime('now', '-' || @days || ' days')`,
    { days: daysOld }
  );
  return result.changes;
}
