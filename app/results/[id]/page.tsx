'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { JobStage } from '@/lib/types';
import type { PublicJob } from '@/lib/db';
import { estimateMinutes } from '@/lib/duration';
import { createIndexTab } from '@/app/components/index-tab';
import { Skeleton } from '@/app/components/skeleton';
import StudyPlayer from './components/StudyPlayer';

const STAGES: { stage: JobStage; label: string }[] = [
  { stage: 'PARSING_INPUTS', label: 'Parsing slides & transcript' },
  { stage: 'SCRIPT_GENERATION', label: 'Writing the review script' },
  { stage: 'AUDIO_SYNTHESIS', label: 'Synthesizing narration' },
  { stage: 'VIDEO_RENDER', label: 'Rendering video' },
];
const ORDER: JobStage[] = ['UPLOADED', ...STAGES.map((s) => s.stage), 'COMPLETED'];
// Syllabus timeline nodes: the four processing stages plus the finish line.
const TIMELINE: { stage: JobStage; label: string }[] = [
  ...STAGES,
  { stage: 'COMPLETED', label: 'Ready' },
];

function fmt(seconds?: number): string {
  if (seconds === undefined) return '—';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${s}s`;
}

interface JobPayload {
  job: PublicJob;
  outputUrl: string | null;
  qaDigestUrl: string | null;
  /** Scene manifest for the study player; null for jobs rendered before it existed. */
  scenesUrl: string | null;
}

export default function ResultsPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<JobPayload | null>(null);
  const [digest, setDigest] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const stopped = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/jobs/${id}`);
      if (!res.ok) {
        if (res.status === 404) { setError('Job not found'); stopped.current = true; return; }
        setLoadError(`Failed to load job status (${res.status})`);
        return;
      }
      const body: JobPayload = await res.json();
      setData(body);
      setLoadError(null);
      if (body.qaDigestUrl && !digest) {
        fetch(body.qaDigestUrl).then((r) => r.text()).then(setDigest).catch(() => {});
      }
    } catch {
      setLoadError('Failed to reach the server. Retrying…');
    }
  }, [id, digest]);

  useEffect(() => {
    load();
    const interval = setInterval(() => {
      if (stopped.current) return;
      setData((current) => {
        const status = current?.job.status;
        if (status !== 'COMPLETED' && status !== 'FAILED') load();
        return current;
      });
    }, 2000);
    return () => clearInterval(interval);
  }, [load]);

  async function retry() {
    setRetrying(true);
    try {
      const res = await fetch(`/api/jobs/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resume: true }),
      });
      if (!res.ok) {
        setLoadError(`Retry failed (${res.status})`);
        return;
      }
      setLoadError(null);
      await load();
    } catch {
      setLoadError('Failed to reach the server while retrying.');
    } finally {
      setRetrying(false);
    }
  }

  if (error) return <main id="main" tabIndex={-1} className="min-h-screen bg-bg p-10 text-warn">{error}</main>;
  if (!data) {
    return (
      <main id="main" tabIndex={-1} aria-busy="true" className="min-h-screen bg-bg text-ink">
        <span className="sr-only">Loading…</span>
        <header className="flex items-center justify-between border-b border-line px-8 py-4">
          <div>
            <Skeleton className="h-5 w-64" />
            <Skeleton className="mt-2 h-4 w-40" />
          </div>
          <Skeleton className="h-4 w-28" />
        </header>

        <div className="mx-auto max-w-3xl px-8 py-10 space-y-8">
          {loadError && (
            <div className="rounded-xl border border-line bg-warn-bg p-3 text-sm text-warn">
              {loadError}
            </div>
          )}

          {/* Mirrors the real Progress section below: chrome-less, no card wrapper. */}
          <section aria-label="Progress">
            <div className="overflow-x-auto pb-1">
              <ol className="flex min-w-[520px] items-start">
                {TIMELINE.map((_, i) => (
                  <li key={i} className="flex min-w-0 flex-1 flex-col items-center gap-2">
                    <div className="flex w-full items-center">
                      {i > 0
                        ? <span className="flex-1 border-t border-line" />
                        : <span className="flex-1" />}
                      <Skeleton className="h-5 w-5 shrink-0 rounded-full" />
                      {i < TIMELINE.length - 1
                        ? <span className="flex-1 border-t border-line" />
                        : <span className="flex-1" />}
                    </div>
                    <Skeleton className="h-3 w-16" />
                  </li>
                ))}
              </ol>
            </div>
          </section>
        </div>
      </main>
    );
  }
  const { job, outputUrl, qaDigestUrl, scenesUrl } = data;
  const stageIndex = ORDER.indexOf(job.status);

  // Sequential index-tab numbering, computed from cards actually rendered.
  const indexTab = createIndexTab();

  // Timeline reference index: the current node's ORDER position.
  // COMPLETED pushes past every node (all done); FAILED anchors on the failed stage.
  const failed = job.status === 'FAILED';
  const failedIdx = failed ? ORDER.indexOf((job.errorStage ?? '') as JobStage) : -1;
  const refIndex = failed
    ? failedIdx
    : job.status === 'COMPLETED'
      ? ORDER.length
      : stageIndex;

  return (
    <main id="main" tabIndex={-1} className="min-h-screen bg-bg text-ink">
      <header className="flex items-center justify-between border-b border-line px-8 py-4">
        <div>
          <h1 className="font-display text-lg font-semibold leading-tight">{job.originalFilename}</h1>
          {job.outputDuration !== undefined && (
            <p className="text-sm text-muted">
              {job.originalDuration !== undefined
                ? `Original ${fmt(job.originalDuration)} → ${fmt(job.outputDuration)} review`
                : `${fmt(job.outputDuration)} review`}
            </p>
          )}
        </div>
        <a href="/" className="text-sm text-accent hover:underline">← New lecture</a>
      </header>

      <div className="mx-auto max-w-3xl px-8 py-10 space-y-8">
        {loadError && (
          <div className="rounded-xl border border-line bg-warn-bg p-3 text-sm text-warn">
            {loadError}
          </div>
        )}

        {/* Syllabus timeline — pure render from status/progress/currentStep.
            Degrades on narrow screens via horizontal scroll (min-width inner rail). */}
        <section aria-label="Progress">
          <div className="overflow-x-auto pb-1">
            <ol className="flex min-w-[520px] items-start">
              {TIMELINE.map((node, p) => {
                const idx = ORDER.indexOf(node.stage);
                const state =
                  failed && idx === failedIdx ? 'failed'
                    : idx < refIndex ? 'done'
                    : idx === refIndex ? 'current'
                    : 'pending';
                const circleClass =
                  state === 'done' ? 'border-2 border-accent bg-accent'
                    : state === 'current' ? 'border-2 border-accent bg-gradient-to-r from-accent from-50% to-transparent to-50%'
                    : state === 'failed' ? 'border-2 border-warn bg-warn-bg text-warn'
                    : 'border-2 border-line bg-surface';
                const labelClass =
                  state === 'current' ? 'text-ink font-medium'
                    : state === 'failed' ? 'text-warn font-medium'
                    : 'text-muted';
                const leftSolid = idx <= refIndex;
                const rightSolid = idx < refIndex;
                return (
                  <li key={node.stage} className="flex min-w-0 flex-1 flex-col items-center gap-2">
                    <div className="flex w-full items-center">
                      {p > 0
                        ? <span className={`flex-1 border-t ${leftSolid ? 'border-line' : 'border-dashed border-line'}`} />
                        : <span className="flex-1" />}
                      <span aria-hidden="true" className={`grid h-5 w-5 shrink-0 place-items-center rounded-full ${circleClass}`}>
                        {state === 'failed' && (
                          <svg viewBox="0 0 24 24" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" aria-hidden="true">
                            <path d="M6 6l12 12M18 6L6 18" />
                          </svg>
                        )}
                      </span>
                      {p < TIMELINE.length - 1
                        ? <span className={`flex-1 border-t ${rightSolid ? 'border-line' : 'border-dashed border-line'}`} />
                        : <span className="flex-1" />}
                    </div>
                    <span className={`px-1 text-center text-xs ${labelClass}`}>{node.label}</span>
                    {state === 'current' && job.currentStep && (
                      <span className="px-1 text-center text-[11px] text-muted">{job.currentStep}</span>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        </section>

        {job.targetWords != null && (
          <div className="relative rounded-xl border border-line bg-surface p-5 text-sm">
            {indexTab()}
            <p className="pr-10 font-medium text-ink">
              Targeted ~{estimateMinutes(job.targetWords)} min ({job.targetWords.toLocaleString()} words)
            </p>
            {job.targetRationale && (
              <p className="mt-2 font-display italic text-muted">“{job.targetRationale}”</p>
            )}
          </div>
        )}

        {job.warnings && job.warnings.length > 0 && (
          <div className="relative rounded-xl border border-line bg-warn-bg p-4 text-sm text-warn">
            {indexTab()}
            <p className="mb-1 pr-10 font-medium">Generation notes</p>
            <ul className="list-disc space-y-1 pl-5">
              {job.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {job.status === 'FAILED' && (
          <div className="relative rounded-xl border border-line bg-surface p-5">
            {indexTab()}
            <p className="pr-10 font-display font-semibold text-warn">Failed during {job.errorStage}</p>
            <p className="mt-1 text-sm text-muted">{job.errorMessage}</p>
            <button onClick={retry} disabled={retrying}
              className="mt-4 rounded-xl border border-warn px-4 py-2 text-sm font-medium text-warn [transition-property:color,background-color,border-color] hover:bg-warn hover:text-surface disabled:opacity-50">
              {retrying ? 'Retrying…' : 'Retry from last checkpoint'}
            </button>
          </div>
        )}

        {job.status === 'COMPLETED' && outputUrl && (
          <>
            <StudyPlayer
              outputUrl={outputUrl}
              qaDigestUrl={qaDigestUrl}
              scenesUrl={scenesUrl ?? null}
              indexTab={indexTab()}
            />
            {digest && (
              <section className="relative rounded-xl border border-line bg-surface p-6">
                {indexTab()}
                <h2 className="mb-3 pr-10 font-display font-semibold text-ink">Student Q&A</h2>
                <pre className="whitespace-pre-wrap text-sm text-ink">{digest}</pre>
              </section>
            )}
          </>
        )}
      </div>
    </main>
  );
}
