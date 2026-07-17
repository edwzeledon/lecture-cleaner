import { describe, it, expect, beforeAll } from 'vitest';
import { initializeDatabase, closeDatabase, getJob, createJob, failJob } from '@/lib/db';
import { POST, GET } from '@/app/api/jobs/route';
import { PATCH } from '@/app/api/jobs/[id]/route';
import { NextRequest } from 'next/server';

function multipart(fields: Record<string, string | File>): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return new NextRequest('http://localhost/api/jobs', { method: 'POST', body: form as never });
}

describe('POST /api/jobs', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('rejects a request without a transcript', async () => {
    const res = await POST(multipart({ courseName: 'CS101' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/transcript/i);
  });

  it('rejects non-PDF/PPTX slides', async () => {
    const res = await POST(
      multipart({
        transcript: new File(['WEBVTT'], 'lecture.vtt'),
        slides: new File(['x'], 'deck.key'),
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/pdf/i);
  });

  it('creates a job from a slide deck and returns 201', async () => {
    const vtt = `WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nProfessor: Hello class.\n`;
    // v4: slides are the required input (Task 4 finalizes the route contract).
    const res = await POST(
      multipart({
        transcript: new File([vtt], 'lecture.vtt'),
        slides: new File(['%PDF-1.4'], 'deck.pdf'),
        courseName: 'CS101',
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe('UPLOADED');
    const job = getJob(body.jobId);
    expect(job).not.toBeNull();
    expect(job!.lectureContext.courseName).toBe('CS101');
    // background processing will fail later without GOOGLE_API_KEY — that's fine here;
    // this test only asserts the upload contract.
  });

  it('lists jobs', async () => {
    const res = await GET(new NextRequest('http://localhost/api/jobs'));
    expect(res.status).toBe(200);
    expect((await res.json()).jobs.length).toBeGreaterThan(0);
  });
});

describe('PATCH /api/jobs/[id] resume gate', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  function patchResume(id: string): Promise<Response> {
    const req = new NextRequest(`http://localhost/api/jobs/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ resume: true }),
      headers: { 'content-type': 'application/json' },
    });
    return PATCH(req, { params: Promise.resolve({ id }) }) as unknown as Promise<Response>;
  }

  it('returns 404 for an unknown job', async () => {
    const res = await patchResume('does-not-exist');
    expect(res.status).toBe(404);
  });

  it('rejects resume with 409 when the job is not in a failed state', async () => {
    const job = createJob('lecture.vtt'); // status: UPLOADED
    const res = await patchResume(job.id);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/failed state/i);
  });

  it('allows resume when the job is FAILED', async () => {
    const job = createJob('lecture.vtt');
    failJob(job.id, 'poppler crashed', 'PARSING_INPUTS');
    const res = await patchResume(job.id);
    // Accepted (not gated). Background processing is fire-and-forget and harmless
    // here — the job has no valid transcript path, so it just re-fails.
    expect(res.status).toBe(200);
  });
});
