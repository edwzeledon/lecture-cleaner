import { describe, it, expect, beforeAll } from 'vitest';
import { initializeDatabase, closeDatabase, getJob } from '@/lib/db';
import { POST, GET } from '@/app/api/jobs/route';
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

  it('creates a job from a transcript and returns 201', async () => {
    const vtt = `WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nProfessor: Hello class.\n`;
    const res = await POST(multipart({ transcript: new File([vtt], 'lecture.vtt'), courseName: 'CS101' }));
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
