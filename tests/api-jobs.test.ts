import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import { NextRequest } from 'next/server';
import { initializeDatabase, closeDatabase, getJob } from '@/lib/db';
import { POST } from '@/app/api/jobs/route';
import { GET as getJobRoute, PATCH } from '@/app/api/jobs/[id]/route';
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
