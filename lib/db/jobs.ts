// lib/db/jobs.ts
// Job CRUD operations with SQLite persistence

import { v4 as uuidv4 } from 'uuid';
import { getDatabase, transaction } from './client';
import {
  Job,
  JobStage,
  LectureContext,
  ProcessingStats,
  ClassifiedSegment,
} from '../types';

/**
 * Database row type for jobs
 */
interface JobRow {
  id: string;
  status: string;
  progress: number;
  current_step: string;
  original_filename: string | null;
  original_duration: number | null;
  course_name: string | null;
  lecture_topic: string | null;
  audience_level: string;
  clean_duration: number | null;
  questions_duration: number | null;
  removed_duration: number | null;
  video_path: string | null;
  transcript_path: string | null;
  clean_lecture_path: string | null;
  questions_path: string | null;
  error_message: string | null;
  error_stage: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

/**
 * Convert database row to Job object
 */
function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    status: row.status as JobStage,
    progress: row.progress,
    currentStep: row.current_step,
    originalFilename: row.original_filename || '',
    originalDuration: row.original_duration || undefined,
    lectureContext: {
      courseName: row.course_name || undefined,
      lectureTopic: row.lecture_topic || undefined,
      audienceLevel: (row.audience_level as any) || 'undergraduate',
    },
    cleanDuration: row.clean_duration || undefined,
    questionsDuration: row.questions_duration || undefined,
    removedDuration: row.removed_duration || undefined,
    videoPath: row.video_path || undefined,
    transcriptPath: row.transcript_path || undefined,
    cleanLecturePath: row.clean_lecture_path || undefined,
    questionsPath: row.questions_path || undefined,
    errorMessage: row.error_message || undefined,
    errorStage: (row.error_stage as JobStage) || undefined,
    retryCount: row.retry_count,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    completedAt: row.completed_at ? new Date(row.completed_at) : undefined,
  };
}

/**
 * Create a new job
 */
export function createJob(
  originalFilename: string,
  lectureContext: Partial<LectureContext> = {}
): Job {
  const db = getDatabase();
  const id = uuidv4();

  const stmt = db.prepare(`
    INSERT INTO jobs (
      id, status, progress, current_step, original_filename,
      course_name, lecture_topic, audience_level
    ) VALUES (
      @id, 'UPLOADED', 0, 'Initializing',
      @originalFilename, @courseName, @lectureTopic, @audienceLevel
    )
  `);

  stmt.run({
    id,
    originalFilename,
    courseName: lectureContext.courseName || null,
    lectureTopic: lectureContext.lectureTopic || null,
    audienceLevel: lectureContext.audienceLevel || 'undergraduate',
  });

  return getJob(id)!;
}

/**
 * Get a job by ID
 */
export function getJob(id: string): Job | null {
  const db = getDatabase();
  const stmt = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const row = stmt.get(id) as JobRow | undefined;

  if (!row) return null;
  return rowToJob(row);
}

/**
 * Get all jobs, optionally filtered by status
 */
export function getAllJobs(status?: JobStage): Job[] {
  const db = getDatabase();

  let sql = 'SELECT * FROM jobs';
  const params: any[] = [];

  if (status) {
    sql += ' WHERE status = ?';
    params.push(status);
  }

  sql += ' ORDER BY created_at DESC';

  const stmt = db.prepare(sql);
  const rows = (params.length ? stmt.all(...params) : stmt.all()) as JobRow[];

  return rows.map(rowToJob);
}

/**
 * Get jobs that need to be resumed (were in progress when server stopped)
 */
export function getResumableJobs(): Job[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM jobs 
    WHERE status IN ('TRANSCRIBING', 'CLASSIFYING_GEMINI', 'VIDEO_PROCESSING')
    ORDER BY created_at ASC
  `);
  const rows = stmt.all() as JobRow[];
  return rows.map(rowToJob);
}

/**
 * Update job status and progress
 */
export function updateJobProgress(
  id: string,
  status: JobStage,
  progress: number,
  currentStep: string
): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    UPDATE jobs 
    SET status = @status, progress = @progress, current_step = @currentStep
    WHERE id = @id
  `);

  stmt.run({ id, status, progress, currentStep });
}

/**
 * Update job with video path
 */
export function updateJobVideoPath(id: string, videoPath: string): void {
  const db = getDatabase();
  const stmt = db.prepare('UPDATE jobs SET video_path = ? WHERE id = ?');
  stmt.run(videoPath, id);
}

/**
 * Update job with transcript path
 */
export function updateJobTranscriptPath(id: string, transcriptPath: string): void {
  const db = getDatabase();
  const stmt = db.prepare('UPDATE jobs SET transcript_path = ? WHERE id = ?');
  stmt.run(transcriptPath, id);
}

/**
 * Update job with original duration
 */
export function updateJobDuration(id: string, originalDuration: number): void {
  const db = getDatabase();
  const stmt = db.prepare('UPDATE jobs SET original_duration = ? WHERE id = ?');
  stmt.run(originalDuration, id);
}

/**
 * Update job lecture context
 */
export function updateJobLectureContext(
  id: string,
  context: Partial<LectureContext>
): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    UPDATE jobs 
    SET course_name = COALESCE(@courseName, course_name),
        lecture_topic = COALESCE(@lectureTopic, lecture_topic),
        audience_level = COALESCE(@audienceLevel, audience_level)
    WHERE id = @id
  `);

  stmt.run({
    id,
    courseName: context.courseName || null,
    lectureTopic: context.lectureTopic || null,
    audienceLevel: context.audienceLevel || null,
  });
}

/**
 * Mark job as failed
 */
export function failJob(id: string, errorMessage: string, errorStage: JobStage): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    UPDATE jobs 
    SET status = 'FAILED', 
        error_message = @errorMessage, 
        error_stage = @errorStage,
        retry_count = retry_count + 1
    WHERE id = @id
  `);

  stmt.run({ id, errorMessage, errorStage });
}

/**
 * Mark job as completed with results
 */
export function completeJob(
  id: string,
  cleanLecturePath: string,
  questionsPath: string | null,
  stats: {
    cleanDuration: number;
    questionsDuration: number;
    removedDuration: number;
  }
): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    UPDATE jobs 
    SET status = 'COMPLETED',
        progress = 100,
        current_step = 'Complete',
        clean_lecture_path = @cleanLecturePath,
        questions_path = @questionsPath,
        clean_duration = @cleanDuration,
        questions_duration = @questionsDuration,
        removed_duration = @removedDuration,
        completed_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `);

  stmt.run({
    id,
    cleanLecturePath,
    questionsPath,
    cleanDuration: stats.cleanDuration,
    questionsDuration: stats.questionsDuration,
    removedDuration: stats.removedDuration,
  });
}

/**
 * Reset job to a previous stage for retry
 */
export function resetJobToStage(id: string, stage: JobStage): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    UPDATE jobs 
    SET status = @stage,
        error_message = NULL,
        error_stage = NULL
    WHERE id = @id
  `);

  stmt.run({ id, stage });
}

/**
 * Delete a job and all associated data
 */
export function deleteJob(id: string): boolean {
  const db = getDatabase();
  const stmt = db.prepare('DELETE FROM jobs WHERE id = ?');
  const result = stmt.run(id);
  return result.changes > 0;
}

/**
 * Get job statistics
 */
export function getJobStats(id: string): ProcessingStats | null {
  const job = getJob(id);
  if (!job || !job.originalDuration) return null;

  const db = getDatabase();
  const countStmt = db.prepare(`
    SELECT 
      classification,
      COUNT(*) as count,
      SUM(end_time - start_time) as duration
    FROM segments 
    WHERE job_id = ?
    GROUP BY classification
  `);

  const counts = countStmt.all(id) as Array<{
    classification: string;
    count: number;
    duration: number;
  }>;

  const flaggedStmt = db.prepare(`
    SELECT COUNT(*) as count FROM segments 
    WHERE job_id = ? AND flagged_for_review = 1
  `);
  const flagged = (flaggedStmt.get(id) as { count: number }).count;

  const stats: ProcessingStats = {
    originalDuration: job.originalDuration,
    cleanDuration: job.cleanDuration || 0,
    questionsDuration: job.questionsDuration || 0,
    removedDuration: job.removedDuration || 0,
    lecturePercentage: job.originalDuration
      ? ((job.cleanDuration || 0) / job.originalDuration) * 100
      : 0,
    segmentCounts: {
      lecture: 0,
      studentQuestion: 0,
      tangent: 0,
      filler: 0,
      flaggedForReview: flagged,
    },
  };

  for (const row of counts) {
    switch (row.classification) {
      case 'lecture':
        stats.segmentCounts.lecture = row.count;
        break;
      case 'student_question':
        stats.segmentCounts.studentQuestion = row.count;
        break;
      case 'tangent':
        stats.segmentCounts.tangent = row.count;
        break;
      case 'filler':
        stats.segmentCounts.filler = row.count;
        break;
    }
  }

  return stats;
}

/**
 * Cleanup old completed/failed jobs (older than specified days)
 */
export function cleanupOldJobs(daysOld: number = 7): number {
  const db = getDatabase();
  const stmt = db.prepare(`
    DELETE FROM jobs 
    WHERE status IN ('COMPLETED', 'FAILED')
    AND created_at < datetime('now', '-' || ? || ' days')
  `);

  const result = stmt.run(daysOld);
  return result.changes;
}
