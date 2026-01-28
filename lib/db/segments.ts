// lib/db/segments.ts
// Segment CRUD operations with SQLite persistence

import { v4 as uuidv4 } from 'uuid';
import { getDatabase, transaction } from './client';
import {
  ClassifiedSegment,
  TranscriptSegment,
  SegmentClassification,
  ReviewSubmission,
  TimeRange,
} from '../types';

/**
 * Database row type for segments
 */
interface SegmentRow {
  id: string;
  job_id: string;
  start_time: number;
  end_time: number;
  speaker: string | null;
  text: string;
  classification: string | null;
  confidence: number | null;
  reason: string | null;
  flagged_for_review: number;
  user_override: string | null;
  included_in_output: number;
  sequence_number: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Convert database row to ClassifiedSegment
 */
function rowToSegment(row: SegmentRow): ClassifiedSegment {
  return {
    id: row.id,
    speaker: row.speaker || 'Unknown',
    start: row.start_time,
    end: row.end_time,
    text: row.text,
    classification: (row.classification as SegmentClassification) || 'lecture',
    confidence: row.confidence || 0,
    reason: row.reason || '',
    flaggedForReview: row.flagged_for_review === 1,
    userOverride: row.user_override as SegmentClassification | undefined,
    includedInOutput: row.included_in_output === 1,
  };
}

/**
 * Create segments from transcript (before classification)
 */
export function createSegmentsFromTranscript(
  jobId: string,
  segments: TranscriptSegment[]
): void {
  const db = getDatabase();

  const stmt = db.prepare(`
    INSERT INTO segments (id, job_id, start_time, end_time, speaker, text, sequence_number)
    VALUES (@id, @jobId, @startTime, @endTime, @speaker, @text, @sequenceNumber)
  `);

  const insertMany = db.transaction((segs: TranscriptSegment[]) => {
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      stmt.run({
        id: seg.id || uuidv4(),
        jobId,
        startTime: seg.start,
        endTime: seg.end,
        speaker: seg.speaker || null,
        text: seg.text,
        sequenceNumber: i,
      });
    }
  });

  insertMany(segments);
}

/**
 * Get all segments for a job
 */
export function getSegments(jobId: string): ClassifiedSegment[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM segments 
    WHERE job_id = ? 
    ORDER BY sequence_number ASC, start_time ASC
  `);
  const rows = stmt.all(jobId) as SegmentRow[];
  return rows.map(rowToSegment);
}

/**
 * Get segments by classification
 */
export function getSegmentsByClassification(
  jobId: string,
  classification: SegmentClassification
): ClassifiedSegment[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM segments 
    WHERE job_id = ? AND classification = ?
    ORDER BY sequence_number ASC, start_time ASC
  `);
  const rows = stmt.all(jobId, classification) as SegmentRow[];
  return rows.map(rowToSegment);
}

/**
 * Get segments flagged for review
 */
export function getFlaggedSegments(jobId: string): ClassifiedSegment[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM segments 
    WHERE job_id = ? AND flagged_for_review = 1
    ORDER BY sequence_number ASC, start_time ASC
  `);
  const rows = stmt.all(jobId) as SegmentRow[];
  return rows.map(rowToSegment);
}

/**
 * Get segments included in output
 */
export function getIncludedSegments(jobId: string): ClassifiedSegment[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM segments 
    WHERE job_id = ? AND included_in_output = 1
    ORDER BY sequence_number ASC, start_time ASC
  `);
  const rows = stmt.all(jobId) as SegmentRow[];
  return rows.map(rowToSegment);
}

/**
 * Get segments excluded from output (questions, tangents, etc.)
 */
export function getExcludedSegments(jobId: string): ClassifiedSegment[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT * FROM segments 
    WHERE job_id = ? AND included_in_output = 0
    ORDER BY sequence_number ASC, start_time ASC
  `);
  const rows = stmt.all(jobId) as SegmentRow[];
  return rows.map(rowToSegment);
}

/**
 * Update segment classification (from Gemini)
 */
export function updateSegmentClassification(
  segmentId: string,
  classification: SegmentClassification,
  confidence: number,
  reason: string
): void {
  const db = getDatabase();
  
  // Flag for review if confidence is low
  const flaggedForReview = confidence < 0.6 ? 1 : 0;
  
  // Determine if should be included in output
  const includedInOutput = classification === 'lecture' ? 1 : 0;

  const stmt = db.prepare(`
    UPDATE segments 
    SET classification = @classification,
        confidence = @confidence,
        reason = @reason,
        flagged_for_review = @flaggedForReview,
        included_in_output = @includedInOutput
    WHERE id = @segmentId
  `);

  stmt.run({
    segmentId,
    classification,
    confidence,
    reason,
    flaggedForReview,
    includedInOutput,
  });
}

/**
 * Batch update classifications from Gemini response
 */
export function batchUpdateClassifications(
  updates: Array<{
    id: string;
    classification: SegmentClassification;
    confidence: number;
    reason: string;
  }>
): void {
  const db = getDatabase();

  const stmt = db.prepare(`
    UPDATE segments 
    SET classification = @classification,
        confidence = @confidence,
        reason = @reason,
        flagged_for_review = @flaggedForReview,
        included_in_output = @includedInOutput
    WHERE id = @id
  `);

  const updateMany = db.transaction(
    (
      items: Array<{
        id: string;
        classification: SegmentClassification;
        confidence: number;
        reason: string;
      }>
    ) => {
      for (const item of items) {
        const flaggedForReview = item.confidence < 0.6 ? 1 : 0;
        const includedInOutput = item.classification === 'lecture' ? 1 : 0;

        stmt.run({
          id: item.id,
          classification: item.classification,
          confidence: item.confidence,
          reason: item.reason,
          flaggedForReview,
          includedInOutput,
        });
      }
    }
  );

  updateMany(updates);
}

/**
 * Apply user review decisions
 */
export function applyReviewDecisions(
  jobId: string,
  submission: ReviewSubmission
): void {
  const db = getDatabase();

  const stmt = db.prepare(`
    UPDATE segments 
    SET included_in_output = @includedInOutput,
        user_override = @userOverride
    WHERE id = @id AND job_id = @jobId
  `);

  const updateMany = db.transaction(() => {
    for (const update of submission.segmentUpdates) {
      stmt.run({
        id: update.id,
        jobId,
        includedInOutput: update.includedInOutput ? 1 : 0,
        userOverride: update.userOverride || null,
      });
    }
  });

  updateMany();
}

/**
 * Toggle segment inclusion
 */
export function toggleSegmentInclusion(segmentId: string, included: boolean): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    UPDATE segments SET included_in_output = ? WHERE id = ?
  `);
  stmt.run(included ? 1 : 0, segmentId);
}

/**
 * Set user override classification
 */
export function setUserOverride(
  segmentId: string,
  override: SegmentClassification
): void {
  const db = getDatabase();
  
  // Also update inclusion based on override
  const includedInOutput = override === 'lecture' ? 1 : 0;
  
  const stmt = db.prepare(`
    UPDATE segments 
    SET user_override = @override, included_in_output = @includedInOutput
    WHERE id = @segmentId
  `);
  
  stmt.run({ segmentId, override, includedInOutput });
}

/**
 * Get time ranges for FFmpeg (included segments only)
 */
export function getIncludedTimeRanges(jobId: string): TimeRange[] {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT start_time, end_time FROM segments 
    WHERE job_id = ? AND included_in_output = 1
    ORDER BY start_time ASC
  `);
  const rows = stmt.all(jobId) as Array<{ start_time: number; end_time: number }>;

  // Merge adjacent segments
  const merged: TimeRange[] = [];
  for (const row of rows) {
    if (merged.length === 0) {
      merged.push({ start: row.start_time, end: row.end_time });
    } else {
      const last = merged[merged.length - 1];
      // Merge if gap is less than 0.5 seconds
      if (row.start_time - last.end < 0.5) {
        last.end = Math.max(last.end, row.end_time);
      } else {
        merged.push({ start: row.start_time, end: row.end_time });
      }
    }
  }

  return merged;
}

/**
 * Get time ranges for excluded content (questions video)
 */
export function getExcludedTimeRanges(
  jobId: string,
  classification?: SegmentClassification
): TimeRange[] {
  const db = getDatabase();
  
  let sql = `
    SELECT start_time, end_time FROM segments 
    WHERE job_id = ? AND included_in_output = 0
  `;
  const params: any[] = [jobId];

  if (classification) {
    sql += ' AND (classification = ? OR user_override = ?)';
    params.push(classification, classification);
  }

  sql += ' ORDER BY start_time ASC';

  const stmt = db.prepare(sql);
  const rows = stmt.all(...params) as Array<{ start_time: number; end_time: number }>;

  // Merge adjacent segments
  const merged: TimeRange[] = [];
  for (const row of rows) {
    if (merged.length === 0) {
      merged.push({ start: row.start_time, end: row.end_time });
    } else {
      const last = merged[merged.length - 1];
      if (row.start_time - last.end < 0.5) {
        last.end = Math.max(last.end, row.end_time);
      } else {
        merged.push({ start: row.start_time, end: row.end_time });
      }
    }
  }

  return merged;
}

/**
 * Calculate duration statistics
 */
export function calculateDurations(jobId: string): {
  totalDuration: number;
  includedDuration: number;
  excludedDuration: number;
  questionsDuration: number;
} {
  const db = getDatabase();

  const totalStmt = db.prepare(`
    SELECT SUM(end_time - start_time) as duration FROM segments WHERE job_id = ?
  `);
  const totalRow = totalStmt.get(jobId) as { duration: number | null };

  const includedStmt = db.prepare(`
    SELECT SUM(end_time - start_time) as duration 
    FROM segments WHERE job_id = ? AND included_in_output = 1
  `);
  const includedRow = includedStmt.get(jobId) as { duration: number | null };

  const questionsStmt = db.prepare(`
    SELECT SUM(end_time - start_time) as duration 
    FROM segments 
    WHERE job_id = ? 
    AND (classification = 'student_question' OR user_override = 'student_question')
  `);
  const questionsRow = questionsStmt.get(jobId) as { duration: number | null };

  return {
    totalDuration: totalRow.duration || 0,
    includedDuration: includedRow.duration || 0,
    excludedDuration: (totalRow.duration || 0) - (includedRow.duration || 0),
    questionsDuration: questionsRow.duration || 0,
  };
}

/**
 * Delete all segments for a job
 */
export function deleteJobSegments(jobId: string): number {
  const db = getDatabase();
  const stmt = db.prepare('DELETE FROM segments WHERE job_id = ?');
  const result = stmt.run(jobId);
  return result.changes;
}

/**
 * Get segment count by job
 */
export function getSegmentCount(jobId: string): number {
  const db = getDatabase();
  const stmt = db.prepare('SELECT COUNT(*) as count FROM segments WHERE job_id = ?');
  const row = stmt.get(jobId) as { count: number };
  return row.count;
}
