import { describe, it, expect, beforeAll } from 'vitest';
import { initializeDatabase, closeDatabase } from '@/lib/db';
import {
  createJob, getJob, updateJobProgress, updateJobPaths, updateJobDuration,
  failJob, completeJob, deleteJob, getResumableJobs,
} from '@/lib/db';
import { createSegmentsFromTranscript, getSegments, getSegmentCount } from '@/lib/db';

describe('db v3', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('creates and reads a job with v3 fields', () => {
    const job = createJob('lecture.vtt', { courseName: 'CS101', audienceLevel: 'undergraduate' });
    expect(job.status).toBe('UPLOADED');
    expect(job.lectureContext.courseName).toBe('CS101');
    updateJobPaths(job.id, { transcriptPath: '/tmp/t.vtt', scriptPath: '/tmp/s.json' });
    updateJobDuration(job.id, 3600);
    const fetched = getJob(job.id)!;
    expect(fetched.transcriptPath).toBe('/tmp/t.vtt');
    expect(fetched.scriptPath).toBe('/tmp/s.json');
    expect(fetched.originalDuration).toBe(3600);
  });

  it('walks the v3 stage lifecycle', () => {
    const job = createJob('a.vtt');
    updateJobProgress(job.id, 'AUDIO_SYNTHESIS', 60, 'Synthesizing 3/10');
    expect(getResumableJobs().some((j) => j.id === job.id)).toBe(true);
    completeJob(job.id, '/out/condensed_lecture.mp4', '/out/qa_digest.md', 1500);
    const done = getJob(job.id)!;
    expect(done.status).toBe('COMPLETED');
    expect(done.outputDuration).toBe(1500);
    expect(done.qaDigestPath).toBe('/out/qa_digest.md');
  });

  it('stores and retrieves transcript segments, cascade-deletes with job', () => {
    const job = createJob('b.vtt');
    createSegmentsFromTranscript(job.id, [
      { speaker: 'Professor', start: 0, end: 5, text: 'Hello' },
      { speaker: 'Student', start: 5, end: 8, text: 'Question?' },
    ]);
    expect(getSegmentCount(job.id)).toBe(2);
    expect(getSegments(job.id)[1].speaker).toBe('Student');
    deleteJob(job.id);
    expect(getSegmentCount(job.id)).toBe(0);
  });

  it('records failure with stage and increments retry count', () => {
    const job = createJob('c.vtt');
    failJob(job.id, 'boom', 'SCRIPT_GENERATION');
    const failed = getJob(job.id)!;
    expect(failed.status).toBe('FAILED');
    expect(failed.errorStage).toBe('SCRIPT_GENERATION');
    expect(failed.retryCount).toBe(1);
  });
});
