import { describe, it, expect, vi } from 'vitest';
import { parseDbDate, formatElapsed, minutesSince, formatStaleness, humanizeError } from '@/lib/job-display';

describe('parseDbDate', () => {
  it('reads a SQLite "YYYY-MM-DD HH:MM:SS" datetime as UTC, not local', () => {
    // The whole point of the helper: `new Date('2026-07-24 06:11:57')` parses as
    // LOCAL time, which is off by the host offset. The DB stores UTC.
    const d = parseDbDate('2026-07-24 06:11:57');
    expect(d).not.toBeNull();
    expect(d!.toISOString()).toBe('2026-07-24T06:11:57.000Z');
  });

  it('passes ISO strings through unchanged', () => {
    expect(parseDbDate('2026-07-24T06:11:57.000Z')!.toISOString()).toBe('2026-07-24T06:11:57.000Z');
  });

  it('returns null for missing or unparseable values', () => {
    expect(parseDbDate(undefined)).toBeNull();
    expect(parseDbDate(null)).toBeNull();
    expect(parseDbDate('')).toBeNull();
    expect(parseDbDate('not a date')).toBeNull();
  });
});

describe('formatElapsed', () => {
  it('formats sub-hour spans as "Xm Ys"', () => {
    expect(formatElapsed(149_000)).toBe('2m 29s');
    expect(formatElapsed(12_000)).toBe('0m 12s');
    expect(formatElapsed(0)).toBe('0m 0s');
  });

  it('formats hour-plus spans as "Xh Ym"', () => {
    expect(formatElapsed(3_600_000)).toBe('1h 0m');
    expect(formatElapsed(3_600_000 + 4 * 60_000)).toBe('1h 4m');
  });

  it('returns null for negative or non-finite spans', () => {
    expect(formatElapsed(-1)).toBeNull();
    expect(formatElapsed(NaN)).toBeNull();
    expect(formatElapsed(Infinity)).toBeNull();
  });
});

describe('minutesSince', () => {
  const now = new Date('2026-07-27T12:00:00Z').getTime();

  it('counts whole minutes between a DB timestamp and now', () => {
    expect(minutesSince('2026-07-27 11:45:00', now)).toBe(15);
    expect(minutesSince('2026-07-27 11:59:30', now)).toBe(0);
  });

  it('handles multi-day staleness', () => {
    // 3d 5h 48m 3s → 3*1440 + 348 = 4668 whole minutes.
    expect(minutesSince('2026-07-24 06:11:57', now)).toBe(4668);
  });

  it('returns null when the timestamp is unusable', () => {
    expect(minutesSince(undefined, now)).toBeNull();
    expect(minutesSince('nope', now)).toBeNull();
  });

  it('clamps future timestamps to 0 rather than reporting negative staleness', () => {
    expect(minutesSince('2026-07-27 12:05:00', now)).toBe(0);
  });
});

describe('formatStaleness', () => {
  it('reads out minutes below the hour', () => {
    expect(formatStaleness(11)).toBe('11 minutes');
    expect(formatStaleness(1)).toBe('1 minute');
  });

  it('rolls up to hours and days so a 3-day stall never reads as "4668 minutes"', () => {
    expect(formatStaleness(60)).toBe('1 hour');
    expect(formatStaleness(150)).toBe('2 hours');
    expect(formatStaleness(1440)).toBe('1 day');
    expect(formatStaleness(4668)).toBe('3 days');
  });
});

describe('humanizeError', () => {
  it('maps upstream overload/rate-limit strings to student-facing copy', () => {
    const expected = 'The writing service was temporarily busy — retrying usually works.';
    expect(humanizeError('Anthropic API returned 529 overloaded_error after 3 retries.')).toBe(expected);
    expect(humanizeError('429 rate_limit_error')).toBe(expected);
    expect(humanizeError('Too Many Requests')).toBe(expected);
  });

  it('only matches status codes on word boundaries', () => {
    const generic = 'Something went wrong during processing.';
    // "code 5290" / "5291 frames" must not read as a 529.
    expect(humanizeError('ffmpeg exited with code 5290')).toBe(generic);
    expect(humanizeError('wrote 4291 samples')).toBe(generic);
    expect(humanizeError('scene 1429 failed to render')).toBe(generic);
  });

  it('maps timeouts to a timeout message', () => {
    const expected = 'The job timed out waiting on an external service — retrying usually works.';
    expect(humanizeError('Request timed out after 120000ms')).toBe(expected);
    expect(humanizeError('ETIMEDOUT')).toBe(expected);
  });

  it('maps dropped connections to a connection message', () => {
    const expected = 'The connection to an external service dropped — retrying usually works.';
    expect(humanizeError('fetch failed: ECONNRESET')).toBe(expected);
    expect(humanizeError('socket hang up')).toBe(expected);
    expect(humanizeError('ECONNREFUSED 127.0.0.1:443')).toBe(expected);
  });

  it('does not treat the bare word "network" as a connection failure', () => {
    // The pipeline is an LLM one: "neural network" is ordinary vocabulary in an
    // unrelated error and must not be mapped to a connection problem.
    const generic = 'Something went wrong during processing.';
    expect(humanizeError('neural network returned an invalid scene graph')).toBe(generic);
  });

  it('falls back to a generic message for unknown or missing errors', () => {
    const generic = 'Something went wrong during processing.';
    expect(humanizeError('ffmpeg exited with code 1')).toBe(generic);
    expect(humanizeError(undefined)).toBe(generic);
    expect(humanizeError('   ')).toBe(generic);
  });
});

describe('durable job activity', () => {
  it('keeps queued automatic retries active and stops polling only at a terminal result', async () => {
    const { isJobActive, jobStatusLabel, jobActivityMessage } = await import('@/lib/job-display');
    for (const status of ['UPLOADED', 'QUEUED', 'PARSING_INPUTS', 'SCRIPT_GENERATION', 'AUDIO_SYNTHESIS', 'VIDEO_RENDER'] as const) {
      expect(isJobActive(status)).toBe(true);
    }
    expect(jobStatusLabel({ status: 'QUEUED', activity: 'queued', progress: 0 })).toBe('Queued');
    expect(jobStatusLabel({ status: 'QUEUED', activity: 'retrying', progress: 72 })).toBe('Retrying automatically');
    expect(jobActivityMessage('retrying')).toMatch(/automatically/i);
    expect(isJobActive('FAILED')).toBe(false);
    expect(isJobActive('COMPLETED')).toBe(false);
    expect(jobStatusLabel({ status: 'FAILED', activity: 'failed', progress: 72 })).toBe('Failed');
    // A manual retry must reactivate polling after the previous terminal state.
    expect(isJobActive('QUEUED')).toBe(true);
  });

  it('uses current ownership rather than old progress timestamps to identify recovery', async () => {
    const { getJobActivity, jobActivityMessage } = await import('@/lib/job-display');
    const now = 100_000;
    const processing = { status: 'AUDIO_SYNTHESIS' as const, currentStep: 'Synthesizing',
      runToken: 'live', leaseUntilMs: now + 1 };
    expect(getJobActivity(processing, now)).toBe('processing');
    expect(jobActivityMessage('processing')).toBeNull();
    expect(getJobActivity({ ...processing, leaseUntilMs: now }, now)).toBe('recovering');
    expect(getJobActivity({ ...processing, runToken: undefined, leaseUntilMs: undefined }, now)).toBe('recovering');
    expect(jobActivityMessage('recovering')).toMatch(/recovery/i);
    expect(getJobActivity({ status: 'QUEUED', currentStep: 'Queued' }, now)).toBe('queued');
    expect(getJobActivity({ status: 'QUEUED', currentStep: 'Queued for retry' }, now)).toBe('retrying');
    expect(getJobActivity({ status: 'QUEUED', currentStep: 'Queued', runToken: 'live', leaseUntilMs: now + 1 }, now)).toBe('processing');
  });
});

describe('job card controls and status', () => {
  it.each([
    ['QUEUED', 'queued', 'Queued', false],
    ['QUEUED', 'retrying', 'Retrying automatically', false],
    ['AUDIO_SYNTHESIS', 'processing', '45%', false],
    ['FAILED', 'failed', 'Failed', true],
    ['COMPLETED', 'completed', 'Done', true],
  ] as const)('renders %s/%s with terminal-only delete controls', async (status, activity, label, deletable) => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { default: JobCard } = await import('@/app/components/JobCard');
    const job = { id: 'card', status, activity, progress: 45, currentStep: '',
      originalFilename: 'lecture.pdf', lectureContext: { audienceLevel: 'undergraduate' as const },
      mode: 'standard' as const, retryCount: 0, createdAt: '2026-11-05 00:00:00',
      updatedAt: '2026-11-05 00:00:00', thumbUrl: null, originalDuration: undefined, outputDuration: undefined,
      errorStage: undefined, errorMessage: undefined, completedAt: undefined, warnings: undefined,
      targetWords: undefined, targetRationale: undefined };
    const markup = renderToStaticMarkup(createElement(JobCard, { job, deleting: false, confirming: false,
      onRequestDelete() {}, onConfirmDelete() {}, onCancelDelete() {} }));
    expect(markup).toContain(label);
    expect(markup.includes('aria-label="Delete lecture.pdf"')).toBe(deletable);
  });
});

describe('active card after manual retry', () => {
  it('keeps its review link focusable when an old delete confirmation is still set', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { default: JobCard } = await import('@/app/components/JobCard');
    const job = { id: 'retry-card', status: 'QUEUED' as const, activity: 'queued' as const,
      progress: 0, currentStep: 'Queued', originalFilename: 'lecture.pdf',
      lectureContext: { audienceLevel: 'undergraduate' as const }, mode: 'standard' as const,
      retryCount: 1, createdAt: '2026-11-05 00:00:00', updatedAt: '2026-11-05 00:00:00', thumbUrl: null, originalDuration: undefined, outputDuration: undefined,
      errorStage: undefined, errorMessage: undefined, completedAt: undefined, warnings: undefined,
      targetWords: undefined, targetRationale: undefined };
    const markup = renderToStaticMarkup(createElement(JobCard, { job, deleting: false, confirming: true,
      onRequestDelete() {}, onConfirmDelete() {}, onCancelDelete() {} }));
    expect(markup).not.toContain('tabindex="-1"');
    expect(markup).not.toContain('Delete lecture.pdf');
  });
});


describe('accepted retry with a failed status refresh', () => {
  it.each(['http', 'network'] as const)('resumes polling after a successful PATCH and an immediate %s failure', async failure => {
    const { applyRetryAndRefresh, pollActiveJob } = await import('@/lib/job-polling');
    type Payload = { job: { status: import('@/lib/types').JobStage }; outputUrl: string | null };
    const queued: Payload = { job: { status: 'QUEUED' }, outputUrl: null };
    const completed: Payload = { job: { status: 'COMPLETED' }, outputUrl: '/outputs/job/video.mp4' };
    let data: Payload = { job: { status: 'FAILED' }, outputUrl: null };
    let statusRef = data.job.status;
    let loadError: string | null = null;
    const fetchStatus = vi.fn<() => Promise<Response>>();
    if (failure === 'http') fetchStatus.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    else fetchStatus.mockRejectedValueOnce(new Error('offline'));
    fetchStatus.mockResolvedValueOnce(new Response(JSON.stringify(completed)));
    const accept = (body: Payload) => { data = body; statusRef = body.job.status; };
    const load = async () => {
      try {
        const response = await fetchStatus();
        if (!response.ok) throw new Error('unavailable');
        accept(await response.json());
        loadError = null;
      } catch { loadError = 'Temporary refresh failure'; }
    };
    let stopPolling = () => {};
    vi.useFakeTimers();
    try {
      stopPolling = pollActiveJob(() => statusRef, load);
      await vi.advanceTimersByTimeAsync(4000);
      expect(fetchStatus).not.toHaveBeenCalled();
      await applyRetryAndRefresh<Payload>(new Response(JSON.stringify(queued)), accept, async () => {
        // These must already reflect PATCH acceptance before the fallible GET.
        expect(statusRef).toBe('QUEUED');
        expect(data).toEqual(queued);
        // Mirrors the page effect restarting when accepted data changes status.
        stopPolling();
        stopPolling = pollActiveJob(() => statusRef, load);
        await load();
      });
      expect(data).toEqual(queued);
      expect(loadError).toBe('Temporary refresh failure');
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      expect(data).toEqual(completed);
      expect(statusRef).toBe('COMPLETED');
      expect(loadError).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { stopPolling(); vi.useRealTimers(); }
  });
});

it('throttles validation display across streams and fences late, replaced and expired writers', async () => {
  const db = await import('@/lib/db');
  const { createValidationReporter } = await import('@/lib/processing/run-progress');
  const { createOperationContext } = await import('@/lib/processing/operation');
  const { OwnershipLostError } = await import('@/lib/processing/errors');
  const job = db.createJob('validation.pdf');
  const dispatch = db.markInputsReady(job.id, { slidesPath: '/validation.pdf' });
  const claim = db.claimRun(job.id, dispatch.generation, 'first', Date.now());
  if (claim.status !== 'claimed') throw Error('claim failed');
  const context = createOperationContext({ emit() {} });
  const clock = vi.spyOn(performance, 'now');
  const validationUpdateTimes: number[] = [];
  const report = createValidationReporter(claim.run, context);
  try {
    let old = '';
    for (const t of [0, 990, 999, 1000, 1550, 2050]) {
      clock.mockReturnValue(t);
      report({ stream: t < 1000 ? 'audio' : 'video', decodedSeconds: t/1000, expectedSeconds: 60 });
      const step = db.getJob(job.id)!.currentStep;
      if (step !== old) { validationUpdateTimes.push(t); old = step; }
    }
    expect(validationUpdateTimes).toEqual([0,1000,2050]);
    expect(validationUpdateTimes.every((t,i,a) => i === 0 || t - a[i - 1] >= 1000)).toBe(true);
    expect(old).toMatch(/video.*2.*60/i);
    db.getDatabase().prepare('UPDATE jobs SET lease_until_ms=0 WHERE id=?').run(job.id);
    clock.mockReturnValue(4000);
    const update = () => report({ stream: 'audio', decodedSeconds: 55, expectedSeconds: 60 });
    expect(update).toThrow(OwnershipLostError);
    expect(db.claimRun(job.id, dispatch.generation, 'next', Date.now()).status).toBe('claimed');
    expect(update).toThrow(OwnershipLostError);
    const staleOwnerProgressWrites = Number(db.getJob(job.id)!.currentStep !== old);
    expect(staleOwnerProgressWrites).toBe(0);
    await context.scope.close();
    expect(update).not.toThrow();
    expect(db.getJob(job.id)!.currentStep).toBe(old);
  } finally { clock.mockRestore(); await context.scope.close(); }
});
