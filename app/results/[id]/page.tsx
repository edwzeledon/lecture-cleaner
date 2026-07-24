'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { JobStage } from '@/lib/types';
import type { PublicJob } from '@/lib/db';
import { estimateMinutes } from '@/lib/gemini/prompts';

const STAGES: { stage: JobStage; label: string }[] = [
  { stage: 'PARSING_INPUTS', label: 'Parsing slides & transcript' },
  { stage: 'SCRIPT_GENERATION', label: 'Writing the review script' },
  { stage: 'AUDIO_SYNTHESIS', label: 'Synthesizing narration' },
  { stage: 'VIDEO_RENDER', label: 'Rendering video' },
];
const ORDER: JobStage[] = ['UPLOADED', ...STAGES.map((s) => s.stage), 'COMPLETED'];

function fmt(seconds?: number): string {
  if (seconds === undefined) return '—';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${s}s`;
}

interface JobPayload { job: PublicJob; outputUrl: string | null; qaDigestUrl: string | null }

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

  if (error) return <main className="p-10 text-red-600">{error}</main>;
  if (!data) return <main className="p-10 text-stone-500">Loading…</main>;
  const { job, outputUrl, qaDigestUrl } = data;
  const stageIndex = ORDER.indexOf(job.status);

  return (
    <main className="min-h-screen bg-[#FDFCF8] text-stone-900">
      <header className="flex items-center justify-between border-b border-stone-200 px-8 py-4">
        <div>
          <h1 className="font-semibold">{job.originalFilename}</h1>
          <p className="text-sm text-stone-500">
            Original {fmt(job.originalDuration)} → Condensed {fmt(job.outputDuration)}
          </p>
        </div>
        <a href="/" className="text-sm text-[#556B2F] hover:underline">← New lecture</a>
      </header>

      <div className="mx-auto max-w-3xl px-8 py-10 space-y-8">
        {loadError && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700">
            {loadError}
          </div>
        )}

        {job.targetWords != null && (
          <div className="rounded-xl border border-stone-200 bg-white p-4 text-sm shadow-sm">
            <p className="font-medium">
              Targeted ~{estimateMinutes(job.targetWords)} min ({job.targetWords.toLocaleString()} words)
            </p>
            {job.targetRationale && <p className="mt-1 text-stone-500">“{job.targetRationale}”</p>}
          </div>
        )}

        {job.warnings && job.warnings.length > 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-700">
            <p className="mb-1 font-medium">Generation notes</p>
            <ul className="list-disc space-y-1 pl-5">
              {job.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {job.status === 'FAILED' && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-5">
            <p className="font-medium text-red-700">Failed during {job.errorStage}</p>
            <p className="mt-1 text-sm text-red-600">{job.errorMessage}</p>
            <button onClick={retry} disabled={retrying}
              className="mt-3 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {retrying ? 'Retrying…' : 'Retry from last checkpoint'}
            </button>
          </div>
        )}

        {job.status !== 'COMPLETED' && job.status !== 'FAILED' && (
          <section className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
            <div className="mb-4 h-2 overflow-hidden rounded-full bg-stone-200">
              <div className="h-full bg-[#556B2F] transition-all" style={{ width: `${job.progress}%` }} />
            </div>
            <ul className="space-y-2 text-sm">
              {STAGES.map((s, i) => {
                const idx = ORDER.indexOf(s.stage);
                const state = idx < stageIndex ? 'done' : idx === stageIndex ? 'active' : 'pending';
                return (
                  <li key={s.stage} className={
                    state === 'done' ? 'text-green-700'
                      : state === 'active' ? 'font-medium text-stone-900'
                      : 'text-stone-400'
                  }>
                    {state === 'done' ? '✓' : state === 'active' ? '●' : '○'} {s.label}
                    {state === 'active' && <span className="ml-2 text-stone-500">{job.currentStep}</span>}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {job.status === 'COMPLETED' && outputUrl && (
          <>
            <section>
              <video src={outputUrl} controls className="aspect-video w-full rounded-xl bg-black" />
              <div className="mt-3 flex gap-3">
                <a href={outputUrl} download
                  className="rounded-xl bg-[#556B2F] px-5 py-2.5 text-sm font-medium text-white">
                  Download video
                </a>
                {qaDigestUrl && (
                  <a href={qaDigestUrl} download
                    className="rounded-xl border border-stone-300 px-5 py-2.5 text-sm font-medium">
                    Download Q&A digest
                  </a>
                )}
              </div>
            </section>
            {digest && (
              <section className="rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
                <h2 className="mb-3 font-semibold">Student Q&A</h2>
                <pre className="whitespace-pre-wrap text-sm text-stone-700">{digest}</pre>
              </section>
            )}
          </>
        )}
      </div>
    </main>
  );
}
