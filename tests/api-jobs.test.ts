import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'fs';
import { NextRequest } from 'next/server';
import { initializeDatabase, closeDatabase, getJob } from '@/lib/db';
import { POST } from '@/app/api/jobs/route';
import { GET as getJobRoute, PATCH, DELETE as deleteJobRoute } from '@/app/api/jobs/[id]/route';
import { fixturePdf } from './helpers/fixtures';

function pdfFile(): File {
  return new File([fs.readFileSync(fixturePdf())], 'deck.pdf', { type: 'application/pdf' });
}

function makeRequest(form: FormData): NextRequest {
  return new NextRequest('http://localhost/api/jobs', { method: 'POST', body: form });
}

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe('POST /api/jobs (v4: slides required, transcript optional)', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('returns 400 when slides are missing', async () => {
    const form = new FormData();
    form.set('transcript', new File(['WEBVTT'], 'lecture.vtt'));
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/slide/i);
  });

  it('returns 400 for a non-PDF/PPTX slides file', async () => {
    const form = new FormData();
    form.set('slides', new File(['nope'], 'deck.txt'));
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(400);
  });

  it('returns 400 for a transcript with an unsupported extension', async () => {
    const form = new FormData();
    form.set('slides', pdfFile());
    form.set('transcript', new File(['x'], 'audio.mp4'));
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/transcript/i);
  });

  it('creates a slides-only job (201) and stores the context', async () => {
    const form = new FormData();
    form.set('slides', pdfFile());
    form.set('courseName', 'CS101');
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe('UPLOADED');
    const job = getJob(body.jobId)!;
    expect(job.lectureContext.courseName).toBe('CS101');
    expect(job.slidesPath).toBeDefined();
    expect(job.transcriptPath).toBeUndefined();
  });

  it('GET /api/jobs/[id] returns the public job shape', async () => {
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const res = await getJobRoute(new NextRequest('http://localhost'), params(created.jobId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.job.id).toBe(created.jobId);
    expect(body.job.slidesPath).toBeUndefined(); // allowlist: no server paths
  });
});

describe('PATCH /api/jobs/[id] resume gate', () => {
  it('404s for an unknown job', async () => {
    const res = await PATCH(
      new NextRequest('http://localhost', { method: 'PATCH', body: JSON.stringify({ resume: true }) }),
      params('does-not-exist')
    );
    expect(res.status).toBe(404);
  });

  it('409s when the job is not FAILED', async () => {
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const res = await PATCH(
      new NextRequest('http://localhost', { method: 'PATCH', body: JSON.stringify({ resume: true }) }),
      params(created.jobId)
    );
    expect(res.status).toBe(409);
  });
});

describe('POST /api/jobs mode validation', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('rejects an invalid mode with 400', async () => {
    const form = new FormData();
    form.append('slides', pdfFile());
    form.append('mode', 'leisurely');
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/mode/i);
  });

  it('accepts mode=quick and stores it on the job', async () => {
    const form = new FormData();
    form.append('slides', pdfFile());
    form.append('mode', 'quick');
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(201);
    const { jobId } = await res.json();
    expect(getJob(jobId)!.mode).toBe('quick');
  });
});

describe('GET /api/jobs/[id] scenesUrl field', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('returns scenesUrl: null for a completed job without scenes.json', async () => {
    const { completeJob } = await import('@/lib/db');
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Mark job as completed
    completeJob(jobId, `/outputs/${jobId}/condensed_lecture.mp4`, null, 120);

    const res = await getJobRoute(new NextRequest('http://localhost'), params(jobId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scenesUrl).toBeNull();
  });

  it('returns scenesUrl with the correct path when scenes.json exists', async () => {
    const path = await import('path');
    const { completeJob } = await import('@/lib/db');
    const { outputsDir } = await import('@/lib/paths');

    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Mark job as completed
    completeJob(jobId, `/outputs/${jobId}/condensed_lecture.mp4`, null, 120);

    // Create the output directory and write a stub scenes.json
    const jobOutputDir = path.join(outputsDir(), jobId);
    fs.mkdirSync(jobOutputDir, { recursive: true });
    fs.writeFileSync(path.join(jobOutputDir, 'scenes.json'), JSON.stringify([]));

    const res = await getJobRoute(new NextRequest('http://localhost'), params(jobId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scenesUrl).toBe(`/outputs/${jobId}/scenes.json`);
  });
});

describe('GET /api/jobs/[id] quizUrl field', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('returns quizUrl: null for a completed job without quiz.json', async () => {
    const { completeJob } = await import('@/lib/db');
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Mark job as completed
    completeJob(jobId, `/outputs/${jobId}/condensed_lecture.mp4`, null, 120);

    const res = await getJobRoute(new NextRequest('http://localhost'), params(jobId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.quizUrl).toBeNull();
  });

  it('returns quizUrl with the correct path when quiz.json exists', async () => {
    const path = await import('path');
    const { completeJob } = await import('@/lib/db');
    const { outputsDir } = await import('@/lib/paths');

    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Mark job as completed
    completeJob(jobId, `/outputs/${jobId}/condensed_lecture.mp4`, null, 120);

    // Create the output directory and write a stub quiz.json
    const jobOutputDir = path.join(outputsDir(), jobId);
    fs.mkdirSync(jobOutputDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobOutputDir, 'quiz.json'),
      JSON.stringify({ version: 1, jobId, questions: [] })
    );

    const res = await getJobRoute(new NextRequest('http://localhost'), params(jobId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.quizUrl).toBe(`/outputs/${jobId}/quiz.json`);
  });

  it('returns quizUrl: null for a non-completed job even when quiz.json exists', async () => {
    const path = await import('path');
    const { outputsDir } = await import('@/lib/paths');

    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;
    // job stays UPLOADED — not completed

    const jobOutputDir = path.join(outputsDir(), jobId);
    fs.mkdirSync(jobOutputDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobOutputDir, 'quiz.json'),
      JSON.stringify({ version: 1, jobId, questions: [] })
    );

    const res = await getJobRoute(new NextRequest('http://localhost'), params(jobId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.quizUrl).toBeNull();
  });
});

describe('GET /api/jobs list with thumbUrl and limit', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('returns exactly 12 jobs (LIST_LIMIT) from a list of 13, newest-first', async () => {
    const { GET } = await import('@/app/api/jobs/route');

    // Seed 13 jobs
    const jobIds: string[] = [];
    for (let i = 0; i < 13; i++) {
      const form = new FormData();
      form.set('slides', pdfFile());
      const created = await (await POST(makeRequest(form))).json();
      jobIds.push(created.jobId);
    }

    const res = await GET(new NextRequest('http://localhost/api/jobs'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.jobs).toHaveLength(12);
    // Verify newest-first: last created job should be first in list
    expect(body.jobs[0].id).toBe(jobIds[12]);
    expect(body.jobs[11].id).toBe(jobIds[1]);
  });

  it('returns thumbUrl: null for a non-completed job', async () => {
    const { GET } = await import('@/app/api/jobs/route');
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();

    const res = await GET(new NextRequest('http://localhost/api/jobs'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const job = body.jobs.find((j: { id: string }) => j.id === created.jobId);
    expect(job).toBeDefined();
    expect(job.thumbUrl).toBeNull();
  });

  it('returns thumbUrl with correct path when thumb file exists', async () => {
    const path = await import('path');
    const { GET } = await import('@/app/api/jobs/route');
    const { completeJob } = await import('@/lib/db');
    const { outputsDir } = await import('@/lib/paths');

    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Mark job as completed
    completeJob(jobId, `/outputs/${jobId}/condensed_lecture.mp4`, null, 120);

    // Create the output directory with thumbs/scene-000.png
    const thumbsDir = path.join(outputsDir(), jobId, 'thumbs');
    fs.mkdirSync(thumbsDir, { recursive: true });
    fs.writeFileSync(path.join(thumbsDir, 'scene-000.png'), 'stub');

    const res = await GET(new NextRequest('http://localhost/api/jobs'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const job = body.jobs.find((j: { id: string }) => j.id === jobId);
    expect(job).toBeDefined();
    expect(job.thumbUrl).toBe(`/outputs/${jobId}/thumbs/scene-000.png`);
  });

  it('returns thumbUrl: null for completed job without thumb file', async () => {
    const { GET } = await import('@/app/api/jobs/route');
    const { completeJob } = await import('@/lib/db');

    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Mark job as completed but don't create the thumb file
    completeJob(jobId, `/outputs/${jobId}/condensed_lecture.mp4`, null, 120);

    const res = await GET(new NextRequest('http://localhost/api/jobs'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const job = body.jobs.find((j: { id: string }) => j.id === jobId);
    expect(job).toBeDefined();
    expect(job.thumbUrl).toBeNull();
  });
});

describe('DELETE /api/jobs/[id] file deletion ordering', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('returns 404 for a non-existent job', async () => {
    const res = await deleteJobRoute(new NextRequest('http://localhost', { method: 'DELETE' }), params('does-not-exist'));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/not found/i);
  });

  it('returns 500 and preserves job row if file removal fails', async () => {
    const path = await import('path');
    const { jobsDataDir } = await import('@/lib/paths');

    // Create a job
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Verify job exists in DB
    expect(getJob(jobId)).not.toBeNull();

    // Create the job's data directory
    const jobDataDir = path.join(jobsDataDir(), jobId);
    fs.mkdirSync(jobDataDir, { recursive: true });
    fs.writeFileSync(path.join(jobDataDir, 'test.txt'), 'content');

    // Mock fs.rmSync to throw on first call
    const rmSyncSpy = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy');
    });

    // Call DELETE
    const res = await deleteJobRoute(new NextRequest('http://localhost', { method: 'DELETE' }), params(jobId));

    // Verify response
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toMatch(/Couldn't delete/i);

    // Verify job row still exists
    expect(getJob(jobId)).not.toBeNull();

    rmSyncSpy.mockRestore();
  });

  it('deletes job and both directories on success', async () => {
    const path = await import('path');
    const { jobsDataDir, outputsDir } = await import('@/lib/paths');

    // Create a job
    const form = new FormData();
    form.set('slides', pdfFile());
    const created = await (await POST(makeRequest(form))).json();
    const jobId = created.jobId;

    // Verify job exists in DB
    expect(getJob(jobId)).not.toBeNull();

    // Create job's data directory
    const jobDataDir = path.join(jobsDataDir(), jobId);
    fs.mkdirSync(jobDataDir, { recursive: true });
    fs.writeFileSync(path.join(jobDataDir, 'test.txt'), 'content');

    // Create job's outputs directory
    const jobOutputDir = path.join(outputsDir(), jobId);
    fs.mkdirSync(jobOutputDir, { recursive: true });
    fs.writeFileSync(path.join(jobOutputDir, 'output.txt'), 'output');

    // Verify both directories exist
    expect(fs.existsSync(jobDataDir)).toBe(true);
    expect(fs.existsSync(jobOutputDir)).toBe(true);

    // Call DELETE
    const res = await deleteJobRoute(new NextRequest('http://localhost', { method: 'DELETE' }), params(jobId));

    // Verify response
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    // Verify job row is gone
    expect(getJob(jobId)).toBeNull();

    // Verify both directories are gone
    expect(fs.existsSync(jobDataDir)).toBe(false);
    expect(fs.existsSync(jobOutputDir)).toBe(false);
  });
});

describe('versioned completed output URLs', () => {
  it('serves package URLs and list thumbnails from the completed output directory', async () => {
    const path = await import('path');
    const { createJob, completeJob } = await import('@/lib/db');
    const { outputsDir } = await import('@/lib/paths');
    const { GET } = await import('@/app/api/jobs/route');
    const job = createJob('versioned.pdf', {});
    const output = path.join(outputsDir(), job.id, 'g1-package');
    fs.mkdirSync(path.join(output, 'thumbs'), { recursive: true });
    for (const name of ['condensed_lecture.mp4', 'scenes.json', 'quiz.json', 'qa_digest.md', 'thumbs/scene-000.png']) {
      fs.writeFileSync(path.join(output, name), 'fixture');
    }
    completeJob(job.id, path.join(output, 'condensed_lecture.mp4'), path.join(output, 'qa_digest.md'), 3);
    const response = await getJobRoute(new NextRequest(`http://localhost/api/jobs/${job.id}`), params(job.id));
    const body = await response.json();
    expect(body.outputUrl).toBe(`/outputs/${job.id}/g1-package/condensed_lecture.mp4`);
    expect(body.scenesUrl).toBe(`/outputs/${job.id}/g1-package/scenes.json`);
    expect(body.quizUrl).toBe(`/outputs/${job.id}/g1-package/quiz.json`);
    expect(body.qaDigestUrl).toBe(`/outputs/${job.id}/g1-package/qa_digest.md`);
    const listing = await (await GET(new NextRequest('http://localhost/api/jobs'))).json();
    expect(listing.jobs.find((j: { id: string }) => j.id === job.id)?.thumbUrl).toBe(`/outputs/${job.id}/g1-package/thumbs/scene-000.png`);
  });
});
