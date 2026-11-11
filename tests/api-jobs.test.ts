import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { ProcessingOrchestrator } from '@/lib/processing';
import * as db from '@/lib/db';
import { jobsDataDir, outputsDir } from '@/lib/paths';
import type { Dispatch } from '@/lib/db/job-runs';
import type { JobsOptions } from 'bullmq';
import { NextRequest } from 'next/server';
import { initializeDatabase, closeDatabase, getJob } from '@/lib/db';
import { POST } from '@/app/api/jobs/route';
import { GET as getJobRoute, PATCH, DELETE as deleteJobRoute } from '@/app/api/jobs/[id]/route';
import { fixturePdf } from './helpers/fixtures';

// The broker is external; keep enqueueDispatch and all SQLite transitions real.
const broker = vi.hoisted(() => ({ available: true, records: new Map<string, Dispatch>() }));
vi.mock('@/lib/queue/queue', async importOriginal => {
  const original = await importOriginal<typeof import('@/lib/queue/queue')>();
  return { ...original, getLectureQueue: () => ({
    async getJob(id: string) {
      if (!broker.available) throw new Error('Broker unavailable');
      return broker.records.get(id);
    },
    async add(_name: string, dispatch: Dispatch, options: JobsOptions) {
      const ready = db.getJob(dispatch.jobId)!;
      expect(ready.status).toBe('QUEUED');
      expect(ready.queueGeneration).toBe(dispatch.generation);
      expect(fs.readFileSync(ready.slidesPath!)).toEqual(fs.readFileSync(fixturePdf()));
      broker.records.set(options.jobId!, dispatch);
    },
  }) };
});

beforeAll(() => {
  // A route must never execute processing. Also keeps the RED run offline.
  vi.spyOn(ProcessingOrchestrator.prototype, 'processJob').mockRejectedValue(new Error('Web processing forbidden'));
});
beforeEach(() => { broker.available = true; broker.records.clear(); });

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

  it('keeps raw failing conversion stdout and stderr out of HTTP errors', async () => {
    const bin=fs.mkdtempSync(path.resolve('.test-artifacts/conversion-canary-'));
    const originalPath=process.env.PATH;
    fs.writeFileSync(path.join(bin,'soffice'),'#!/bin/sh\necho PRIVATE_HTTP_STDOUT_CANARY\necho PRIVATE_HTTP_STDERR_CANARY >&2\nexit 1\n',{mode:0o755});
    process.env.PATH=bin+path.delimiter+originalPath;
    try {
      const form=new FormData();form.set('slides',new File(['PRIVATE_HTTP_INPUT_CANARY'],'canary.pptx'));
      const res=await POST(makeRequest(form));expect(res.status).toBe(500);
      expect(await res.text()).not.toMatch(/PRIVATE_HTTP_(?:STDOUT|STDERR|INPUT)_CANARY/);
      const row=db.getAllJobs().find(row=>row.originalFilename==='canary.pptx');
      expect(row?.status).toBe('FAILED');expect(row?.queueGeneration).toBe(0);
      expect(row?.errorMessage).not.toContain('PRIVATE_HTTP_');
    } finally {process.env.PATH=originalPath;fs.rmSync(bin,{recursive:true,force:true});}
  });

  it('creates a slides-only job (201) and stores the context', async () => {
    const form = new FormData();
    form.set('slides', pdfFile());
    form.set('courseName', 'CS101');
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe('QUEUED');
    const job = getJob(body.jobId)!;
    expect(job.lectureContext.courseName).toBe('CS101');
    expect(job.slidesPath).toBeDefined();
    expect(job.transcriptPath).toBeUndefined();
  });

  it('PDF conversion timeout cannot mark inputs ready', async () => {
    const bin = fs.mkdtempSync(path.resolve('.test-artifacts/soffice-'));
    const name = 'conversion-timeout.pptx';
    fs.writeFileSync(path.join(bin, 'soffice'), [
      '#!/bin/sh', 'sleep 0.3',
      'while [ "$1" != "--outdir" ]; do shift; done',
      'touch "$2/slides.pdf"',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
    vi.stubEnv('LECTURE_TIMEOUT_PDF_MS', '20');
    try {
      const form = new FormData();
      form.set('slides', new File(['fake-pptx'], name));
      const response = await POST(makeRequest(form));
      expect(response.status).toBe(500);
      const row = db.getAllJobs().find(job => job.originalFilename === name)!;
      expect(row.queueGeneration).toBe(0);
      expect(row.status).toBe('FAILED');
      expect(row.errorMessage).toMatch(/deadline|time limit/i);
      expect(row.slidesPath).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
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

  it.each(['UPLOADED', 'COMPLETED'] as const)('409s when %s cannot be resumed', async status => {
    const job = db.createJob('gate.pdf');
    if (status === 'COMPLETED') db.completeJob(job.id, '/outputs/legacy.mp4', null, 1);
    const res = await PATCH(
      new NextRequest('http://localhost', { method: 'PATCH', body: JSON.stringify({ resume: true }) }),
      params(job.id)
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

    db.failJob(jobId, 'terminal', 'VIDEO_RENDER');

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

    db.completeJob(jobId, `/outputs/${jobId}/video.mp4`, null, 10);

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


describe('durable API handoff and retry', () => {
  it('returns a durable QUEUED job when the broker is unavailable', async () => {
    broker.available = false;
    const form = new FormData();
    form.set('slides', pdfFile());
    form.set('transcript', new File(['hello transcript'], 'lecture.txt'));
    form.set('notes', new File(['study notes'], 'notes.txt'));
    const res = await POST(makeRequest(form));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ jobId: expect.any(String), status: 'QUEUED' });
    const saved = db.getJob(body.jobId)!;
    expect(saved).toMatchObject({ status: 'QUEUED', queueGeneration: 1, runToken: undefined });
    expect(fs.readFileSync(saved.transcriptPath!, 'utf8')).toBe('hello transcript');
    expect(fs.readFileSync(saved.notesPath!, 'utf8')).toBe('study notes');
    const visible = await (await getJobRoute(new NextRequest('http://localhost'), params(saved.id))).json();
    expect(visible.job.activity).toBe('queued');
    expect(visible.job).not.toHaveProperty('runToken');
    expect(visible.job).not.toHaveProperty('leaseUntilMs');
  });

  it('dispatches once per generation and preserves selected artifacts across repeated manual retries', async () => {
    const job = db.createJob('retry.pdf');
    const input = path.join(jobsDataDir(), job.id, 'slides.pdf');
    fs.mkdirSync(path.dirname(input), { recursive: true });
    fs.copyFileSync(fixturePdf(), input);
    db.markInputsReady(job.id, { slidesPath: input });
    const claim = db.claimRun(job.id, 1, 'first', Date.now());
    if (claim.status !== 'claimed') throw new Error('Missing claim');
    const selected = { jobId: job.id, logicalKey: 'script', outcome: 'available' as const,
      filePath: input, fingerprint: 'fingerprint', sha256: 'hash', size: fs.statSync(input).size,
      producerToken: 'first', generation: 1 };
    expect(db.selectArtifact(claim.run, selected)).toBe(true);
    expect(db.markTerminalFailure(job.id, 1, 'exhausted', 'SCRIPT_GENERATION', 'first')).toBe(true);
    const resume = () => PATCH(new NextRequest('http://localhost', {
      method: 'PATCH', body: JSON.stringify({ resume: true }),
    }), params(job.id));
    const responses = await Promise.all([resume(), resume()]);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect((await res.json()).job).toMatchObject({ id: job.id, status: 'QUEUED', activity: 'queued' });
    }
    expect(db.getJob(job.id)).toMatchObject({ queueGeneration: 2, runToken: undefined, errorMessage: undefined });
    expect([...broker.records.keys()]).toEqual([`lecture-${job.id}-g2`]);
    expect(db.readArtifactSelection(job.id, 'script')).toEqual(selected);
  });

  it('keeps an automatic retry active until terminal failure is persisted', async () => {
    const form = new FormData(); form.set('slides', pdfFile());
    const { jobId } = await (await POST(makeRequest(form))).json();
    expect(db.markQueueRetry(jobId, 1, 'Transient failure')).toBe(true);
    const retrying = await (await getJobRoute(new NextRequest('http://localhost'), params(jobId))).json();
    expect(retrying.job).toMatchObject({ status: 'QUEUED', activity: 'retrying' });
    expect(db.markTerminalFailure(jobId, 1, 'Attempts exhausted', 'VIDEO_RENDER')).toBe(true);
    const failed = await (await getJobRoute(new NextRequest('http://localhost'), params(jobId))).json();
    expect(failed.job).toMatchObject({ status: 'FAILED', activity: 'failed', errorMessage: 'Attempts exhausted' });
  });

  it.each(['UPLOADED', 'QUEUED', 'PARSING_INPUTS', 'SCRIPT_GENERATION', 'AUDIO_SYNTHESIS', 'VIDEO_RENDER'] as const)(
    'rejects deletion of %s before touching files', async status => {
      const job = db.createJob('active.pdf');
      const dir = path.join(jobsDataDir(), job.id);
      fs.mkdirSync(dir, { recursive: true });
      const marker = path.join(dir, 'keep.txt'); fs.writeFileSync(marker, 'keep');
      if (status !== 'UPLOADED') db.markInputsReady(job.id, { slidesPath: marker });
      if (status !== 'UPLOADED' && status !== 'QUEUED') {
        const claim = db.claimRun(job.id, 1, 'active', Date.now());
        if (claim.status !== 'claimed') throw new Error('Missing claim');
        db.updateRunProgress(claim.run, status, 30, 'Working');
      }
      const res = await deleteJobRoute(new NextRequest('http://localhost', { method: 'DELETE' }), params(job.id));
      expect(res.status).toBe(409);
      expect(db.getJob(job.id)?.status).toBe(status);
      expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
    }
  );
});

describe('selected final package compatibility', () => {
  it('preserves legacy public video and digest URLs', async () => {
    const job = db.createJob('legacy.pdf');
    db.completeJob(job.id, `/outputs/${job.id}/condensed_lecture.mp4`, `/outputs/${job.id}/qa_digest.md`, 30);
    const body = await (await getJobRoute(new NextRequest('http://localhost'), params(job.id))).json();
    expect(body.outputUrl).toBe(`/outputs/${job.id}/condensed_lecture.mp4`);
    expect(body.qaDigestUrl).toBe(`/outputs/${job.id}/qa_digest.md`);
    expect(body.job).toMatchObject({ status: 'COMPLETED', activity: 'completed' });
  });

  it('serves the atomically selected package and ignores unselected legacy files', async () => {
    const job = db.createJob('selected.pdf');
    const input = path.join(jobsDataDir(), job.id, 'slides.pdf');
    fs.mkdirSync(path.dirname(input), { recursive: true }); fs.copyFileSync(fixturePdf(), input);
    db.markInputsReady(job.id, { slidesPath: input });
    const claim = db.claimRun(job.id, 1, 'publisher', Date.now());
    if (claim.status !== 'claimed') throw new Error('Missing claim');
    const dir = path.join(outputsDir(), job.id, 'g1-selected');
    fs.mkdirSync(dir, { recursive: true });
    // An orphan quiz in the old root must not become part of the selected package.
    fs.writeFileSync(path.join(outputsDir(), job.id, 'quiz.json'), '{}');
    const artifacts = [['final_video', 'condensed_lecture.mp4'], ['scenes_manifest', 'scenes.json']].map(([logicalKey, name]) => {
      const filePath = path.join(dir, name); fs.writeFileSync(filePath, 'fixture');
      return { jobId: job.id, logicalKey, filePath, outcome: 'available' as const,
        producerToken: 'publisher', generation: 1, fingerprint: 'package', size: 7, sha256: 'hash' };
    });
    expect(db.completeRun(claim.run, { artifacts, duration: 3 })).toBe(true);
    const body = await (await getJobRoute(new NextRequest('http://localhost'), params(job.id))).json();
    expect(body.outputUrl).toBe(`/outputs/${job.id}/g1-selected/condensed_lecture.mp4`);
    expect(body.scenesUrl).toBe(`/outputs/${job.id}/g1-selected/scenes.json`);
    expect(body.quizUrl).toBeNull();
    expect(body.qaDigestUrl).toBeNull();
  });

  it('keeps an unavailable-broker manual retry queued without incrementing again', async () => {
    const job = db.createJob('deferred-retry.pdf');
    const file = path.join(jobsDataDir(), job.id, 'slides.pdf');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.copyFileSync(fixturePdf(), file);
    db.markInputsReady(job.id, { slidesPath: file });
    db.markTerminalFailure(job.id, 1, 'exhausted', 'SCRIPT_GENERATION');
    broker.available = false;
    for (let i = 0; i < 2; i++) {
      const res = await PATCH(new NextRequest('http://localhost', { method: 'PATCH', body: JSON.stringify({ resume: true }) }), params(job.id));
      expect(res.status).toBe(200);
      expect((await res.json()).job).toMatchObject({ id: job.id, status: 'QUEUED', activity: 'queued' });
      expect(db.getJob(job.id)?.queueGeneration).toBe(2);
    }
  });
});

describe('retry request state races', () => {
  it('returns conflict if a terminal result changes while the request body is read', async () => {
    const job = db.createJob('race.pdf');
    db.markInputsReady(job.id, { slidesPath: '/saved/slides.pdf' });
    db.markTerminalFailure(job.id, 1, 'failed', 'SCRIPT_GENERATION');
    const request = new NextRequest('http://localhost', { method: 'PATCH', body: JSON.stringify({ resume: true }) });
    vi.spyOn(request, 'json').mockImplementation(async () => {
      db.completeJob(job.id, `/outputs/${job.id}/legacy.mp4`, null, 1);
      return { resume: true };
    });
    const res = await PATCH(request, params(job.id));
    expect(res.status).toBe(409);
    expect(db.getJob(job.id)).toMatchObject({ status: 'COMPLETED', queueGeneration: 1 });
  });
});
