import { v4 as uuidv4 } from 'uuid';
import { transaction, safeAll, safeGet, safeRun, getDatabase } from './client';
import { TranscriptSegment } from '@/lib/types';

interface SegmentRow {
  id: string;
  job_id: string;
  start_time: number;
  end_time: number;
  speaker: string | null;
  text: string;
  sequence_number: number;
}

export function createSegmentsFromTranscript(jobId: string, segments: TranscriptSegment[]): void {
  transaction(() => {
    const db = getDatabase();
    const stmt = db.prepare(
      `INSERT INTO segments (id, job_id, start_time, end_time, speaker, text, sequence_number)
       VALUES (@id, @jobId, @start, @end, @speaker, @text, @seq)`
    );
    segments.forEach((seg, i) => {
      stmt.run({
        id: seg.id || uuidv4(),
        jobId,
        start: seg.start,
        end: seg.end,
        speaker: seg.speaker ?? null,
        text: seg.text,
        seq: i,
      });
    });
    return undefined;
  });
}

export function getSegments(jobId: string): TranscriptSegment[] {
  const rows = safeAll<SegmentRow>(
    'SELECT * FROM segments WHERE job_id=@jobId ORDER BY sequence_number ASC',
    { jobId }
  );
  return rows.map((r) => ({
    id: r.id,
    speaker: r.speaker ?? 'Unknown',
    start: r.start_time,
    end: r.end_time,
    text: r.text,
  }));
}

export function getSegmentCount(jobId: string): number {
  const row = safeGet<{ n: number }>('SELECT COUNT(*) as n FROM segments WHERE job_id=@jobId', { jobId });
  return row?.n ?? 0;
}

export function deleteJobSegments(jobId: string): number {
  return safeRun('DELETE FROM segments WHERE job_id=@jobId', { jobId }).changes;
}
