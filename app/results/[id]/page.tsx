'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { JobStage } from '@/lib/types';
import type { PublicJob } from '@/lib/db';
import { estimateMinutes } from '@/lib/duration';
import { formatElapsed, formatStaleness, humanizeError, minutesSince, parseDbDate } from '@/lib/job-display';
import { IndexTab } from '@/app/components/index-tab';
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

/** A non-terminal job whose row hasn't been touched in this long is treated as stalled. */
const STALL_MINUTES = 10;

/**
 * Rail cell sizing. The end nodes sit flush with the column's edges (audit P2),
 * so their circle centres land one radius inside the rail rather than at a cell
 * centre — with equal-width cells that makes the two end segments 1.5× the
 * middle ones (measured 201/141/141/201 at 1280). Solving `b + m/2 - r = m`
 * against `2b + 3m = 100%`, where r is the 10px circle radius, gives
 * `m = (100% - 2r)/4` and `b = m/2 + r`: even gaps, endpoints still flush.
 * End cells take that fixed basis; the middles grow into what's left.
 */
const END_NODE_CLASS = 'shrink-0 grow-0 basis-[calc((100%-1.25rem)/8+0.625rem)]';
const MID_NODE_CLASS = 'flex-1';

/**
 * Fixed index-tab numbers (audit P4). These cards render conditionally, so
 * counting by render order made the failure card "02" on a job without warnings
 * and "03" on one with them. The numbers below are assigned in DOM order and
 * never move: the visible sequence always ascends, and a given card carries the
 * same number in every state of every job. Gaps (a completed job with no
 * warnings shows 01 · 04 · 05) are the intended cost of that stability. On the
 * completed screen 01 (Targeted) is not rendered at all — its data moves to
 * the player rail (Command Rail, v10.1); the gap-tolerant policy above already
 * covers a missing number, so nothing else here needs to change.
 */
const CARD_INDEX = {
  targeted: 1,
  notes: 2,
  failed: 3,
  player: 4,
  qa: 5,
} as const;

function fmt(seconds?: number): string {
  if (seconds === undefined) return '—';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${s}s`;
}

/**
 * A div with `role="progressbar"` rather than a native `<progress>`: styling the
 * native element to the token palette needs `appearance:none` plus
 * `::-webkit-progress-value` / `::-moz-progress-bar` rules in globals.css, since
 * neither pseudo-element is reachable from a utility class. The ARIA role is
 * exactly equivalent to assistive tech, and this stays in the token layer.
 */
function ProgressBar({ value, label }: { value: number; label: string }) {
  return (
    <div className="flex items-center gap-3">
      <div
        role="progressbar"
        aria-valuenow={value}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${value}% — ${label}`}
        aria-label="Processing progress"
        className="h-2 flex-1 overflow-hidden rounded-full bg-line"
      >
        <div
          className="h-full rounded-full bg-accent [transition-property:width] duration-500 motion-reduce:transition-none"
          style={{ width: `${value}%` }}
        />
      </div>
      <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted">{value}%</span>
    </div>
  );
}

interface JobPayload {
  job: PublicJob;
  outputUrl: string | null;
  qaDigestUrl: string | null;
  /** Scene manifest for the study player; null for jobs rendered before it existed. */
  scenesUrl: string | null;
  /** Active-recall quiz; null for jobs rendered before it existed. */
  quizUrl: string | null;
}

export default function ResultsPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<JobPayload | null>(null);
  const [digest, setDigest] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  // Advanced by the same interval that polls, so staleness re-evaluates without
  // reading the clock during render. Only ever consulted once `data` is loaded,
  // so it cannot desync between the server and client renders.
  const [now, setNow] = useState(() => Date.now());
  const stopped = useRef(false);
  // Latest known status, for the poll to read without going through state. A
  // terminal job must not tick `now`: that would re-render the whole page —
  // StudyPlayer included — every 2s forever, for a clock nothing is reading.
  const statusRef = useRef<JobStage | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/jobs/${id}`);
      if (!res.ok) {
        if (res.status === 404) { setError('Job not found'); stopped.current = true; return; }
        setLoadError(`Failed to load job status (${res.status})`);
        return;
      }
      const body: JobPayload = await res.json();
      statusRef.current = body.job.status;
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
    // `load` is re-created when the digest lands, which re-runs this effect. On a
    // terminal job there is nothing left to fetch, and re-issuing the request
    // only risks stranding a loadError banner that nothing will ever clear —
    // the poll below is gone by then, so no later success would reset it.
    const done = statusRef.current === 'COMPLETED' || statusRef.current === 'FAILED';
    if (done) return;

    load();
    const interval = setInterval(() => {
      const status = statusRef.current;
      if (stopped.current || status === 'COMPLETED' || status === 'FAILED') {
        clearInterval(interval);
        return;
      }
      setNow(Date.now());
      load();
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

  // Not found: keep the product chrome. This is the state a user lands in after
  // deleting a job and hitting a stale bookmark, so it needs a heading, an
  // explanation and a way out — not a bare line of red text (audit I6).
  if (error) {
    return (
      <main id="main" tabIndex={-1} className="min-h-screen bg-bg text-ink">
        <header className="flex items-center justify-between border-b border-line px-4 py-4 sm:px-8">
          <p className="font-display text-lg font-semibold leading-tight">LectureCleaner</p>
          <Link href="/" className="inline-flex items-center p-3 -m-3 text-sm text-accent hover:underline">← New lecture</Link>
        </header>
        <div className="mx-auto max-w-3xl px-4 py-10 sm:px-8">
          <h1 className="font-display text-2xl font-semibold">Review not found</h1>
          <p className="mt-3 text-muted">
            This review no longer exists — it may have been deleted, or the link may be out of date.
          </p>
          <Link
            href="/"
            className="mt-6 inline-block rounded-xl bg-accent px-5 py-3 text-sm font-medium text-bg [transition-property:color,background-color,border-color] hover:bg-ink"
          >
            Back to upload
          </Link>
        </div>
      </main>
    );
  }

  if (!data) {
    return (
      <main id="main" tabIndex={-1} aria-busy="true" className="min-h-screen bg-bg text-ink">
        <span className="sr-only">Loading…</span>
        <header className="flex items-center justify-between border-b border-line px-4 py-4 sm:px-8">
          <div>
            <Skeleton className="h-5 w-64" />
            <Skeleton className="mt-2 h-4 w-40" />
          </div>
          <Skeleton className="h-4 w-28" />
        </header>

        <div className="mx-auto max-w-3xl px-4 py-10 space-y-8 sm:px-8">
          {loadError && (
            <div role="status" className="rounded-xl border border-line bg-warn-bg p-3 text-sm text-warn">
              {loadError}
            </div>
          )}

          {/* Mirrors the real Progress section below in its NON-TERMINAL shape:
              chrome-less, compact stepper under md, edge-aligned rail at md+,
              progress bar under both. A job that turns out to be COMPLETED
              collapses this to one line (P3) — an accepted one-frame change,
              since the processing layout is the one worth holding geometry for. */}
          <section aria-label="Progress" className="space-y-3">
            <Skeleton className="h-5 w-56 md:hidden" />
            <ol className="hidden md:flex md:items-start">
              {TIMELINE.map((_, i) => {
                const first = i === 0;
                const last = i === TIMELINE.length - 1;
                return (
                  <li
                    key={i}
                    className={`flex min-w-0 flex-col gap-2 ${first || last ? END_NODE_CLASS : MID_NODE_CLASS} ${first ? 'items-start' : last ? 'items-end' : 'items-center'}`}
                  >
                    <div className="flex w-full items-center">
                      {!first && <span className="flex-1 border-t border-line" />}
                      <Skeleton className="h-5 w-5 shrink-0 rounded-full" />
                      {!last && <span className="flex-1 border-t border-line" />}
                    </div>
                    {/* Label block at the real labels' line box — 16px per line,
                        and node 0's "Parsing slides & transcript" wraps to two
                        lines in its (narrower, end-node) cell. The column is
                        capped at max-w-3xl, so that wrap is identical at every
                        md+ width and the rail lands at 60/44/44/44/44px. */}
                    <div className="flex flex-col items-start">
                      <Skeleton className="h-4 w-16" />
                      {first && <Skeleton className="h-4 w-10" />}
                    </div>
                  </li>
                );
              })}
            </ol>
            <div className="flex items-center gap-3">
              <Skeleton className="h-2 flex-1 rounded-full" />
              <Skeleton className="h-4 w-10 shrink-0" />
            </div>
            {/* The two text-xs lines a HEALTHY processing job renders under the
                bar: the currentStep detail and the "you can close this tab"
                reassurance. Both are gated off only on the stalled and failed
                paths, so mirroring them is mirroring the normal case. The
                reassurance sentence is one line from md up and wraps to two at
                375 and 320, hence the responsive height. */}
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-8 w-full md:h-4 md:w-72" />
          </section>
        </div>
      </main>
    );
  }
  const { job, outputUrl, qaDigestUrl, scenesUrl, quizUrl } = data;
  const stageIndex = ORDER.indexOf(job.status);

  // Timeline reference index: the current node's ORDER position.
  // COMPLETED pushes past every node (all done); FAILED anchors on the failed stage.
  const failed = job.status === 'FAILED';
  const completed = job.status === 'COMPLETED';
  const failedIdx = failed ? ORDER.indexOf((job.errorStage ?? '') as JobStage) : -1;
  const refIndex = failed
    ? failedIdx
    : completed
      ? ORDER.length
      : stageIndex;

  // The node the job is sitting on, as a TIMELINE position — drives the compact
  // mobile stepper and the duplicate-label suppression. -1 while status is
  // UPLOADED (no node has started) or when errorStage names nothing we render.
  const activeNodeIdx = TIMELINE.findIndex((n) => ORDER.indexOf(n.stage) === refIndex);
  const activeNode = activeNodeIdx >= 0 ? TIMELINE[activeNodeIdx] : null;
  const stepNumber = activeNodeIdx >= 0 ? activeNodeIdx + 1 : 1;
  const compactLine = failed
    ? activeNode
      ? `Failed at step ${stepNumber} of ${TIMELINE.length} · ${activeNode.label}`
      : 'Processing failed'
    : activeNode
      ? `Step ${stepNumber} of ${TIMELINE.length} · ${activeNode.label}`
      // UPLOADED: no node has started, so naming a step number would be a lie.
      : `Waiting to start · ${TIMELINE.length} steps`;

  const progress = Math.max(0, Math.min(100, Math.round(job.progress ?? 0)));
  // Suppressed when it merely repeats the node label — the audit found the same
  // string printed twice, verbatim, on the processing screen (I2).
  const detailLine = job.currentStep && job.currentStep !== activeNode?.label ? job.currentStep : null;

  const staleMinutes = failed || completed ? null : minutesSince(job.updatedAt, now);
  // Non-null carries the staleness, so the notice below needs no assertion.
  const stalledFor = staleMinutes !== null && staleMinutes >= STALL_MINUTES ? staleMinutes : null;

  // "rendered in": prefer completed_at, which is pinned at the moment the job
  // finished; updated_at is a live column and would drift if the row is ever
  // touched again.
  const startedAt = parseDbDate(job.createdAt);
  const finishedAt = parseDbDate(job.completedAt ?? job.updatedAt);
  const renderedIn = startedAt && finishedAt ? formatElapsed(finishedAt.getTime() - startedAt.getTime()) : null;
  // Same expression the completed-state "Ready" line rendered inline before —
  // moved, not rewritten, since it now travels to StudyPlayer as a prop
  // (Command Rail, v10.1 Task 1); the rail block itself is Task 2.
  const readySummary = renderedIn ? `Ready · rendered in ${renderedIn}` : 'Ready';

  const failedStageLabel = STAGES.find((s) => s.stage === job.errorStage)?.label.toLowerCase() ?? 'processing';

  return (
    <main id="main" tabIndex={-1} className="min-h-screen bg-bg text-ink">
      <header className="flex items-center justify-between border-b border-line px-4 py-4 sm:px-8">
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
        <Link href="/" className="inline-flex items-center p-3 -m-3 text-sm text-accent hover:underline">← New lecture</Link>
      </header>

      <div className="mx-auto max-w-3xl px-4 py-10 space-y-8 sm:px-8">
        {loadError && (
          <div role="status" className="rounded-xl border border-line bg-warn-bg p-3 text-sm text-warn">
            {loadError}
          </div>
        )}

        {/* A finished job doesn't need five solid-blue nodes above the video —
            the timeline has no information left to give (audit P3). Its
            replacement, the "Ready · rendered in Xm Ys" line, no longer
            renders here at all: that data now travels to StudyPlayer as the
            readySummary prop and is rendered by the rail summary block
            (Command Rail, v10.1 Task 2). */}
        {!completed && (
          /* Syllabus timeline — pure render from status/progress/currentStep.
             Under md the horizontal rail hid two of five stages behind an
             unindicated scroll (I3), so that breakpoint gets a compact stepper
             instead; both share the progress bar below. At md+ the column is
             always ≥704px, so the rail never needs to scroll and the old
             min-w/overflow pair is gone. */
          <section aria-label="Progress" className="space-y-3">
            {/* One line, not a one-item <ol>: the compact view deliberately shows
                only the current position, and a list of one would misrepresent a
                five-step sequence. Position is stated in words and carried
                machine-readably by the progress bar's aria-valuetext. The two
                variants toggle with `hidden` (display:none), so exactly one is in
                the accessibility tree at any width. */}
            <p className={`text-sm md:hidden ${failed ? 'text-warn' : 'text-ink'}`}>{compactLine}</p>

            <ol className="hidden md:flex md:items-start">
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
                // Done/current/pending/failed were carried by fill and hue alone;
                // AT got five identical stage names (audit M6).
                const stateWord =
                  state === 'done' ? 'complete'
                    : state === 'current' ? 'in progress'
                    : state === 'failed' ? 'failed'
                    : 'not started';
                const leftSolid = idx <= refIndex;
                const rightSolid = idx < refIndex;
                const first = p === 0;
                const last = p === TIMELINE.length - 1;
                return (
                  <li
                    key={node.stage}
                    aria-current={state === 'current' ? 'step' : undefined}
                    // First and last nodes align to the column's own edges so the
                    // rail shares the cards' left edge instead of starting ~22px
                    // inside it (audit P2).
                    className={`flex min-w-0 flex-col gap-2 ${first || last ? END_NODE_CLASS : MID_NODE_CLASS} ${first ? 'items-start' : last ? 'items-end' : 'items-center'}`}
                  >
                    <div className="flex w-full items-center">
                      {!first && (
                        <span className={`flex-1 border-t ${leftSolid ? 'border-line' : 'border-dashed border-line'}`} />
                      )}
                      <span className="relative grid shrink-0 place-items-center">
                        {state === 'current' && (
                          <span
                            aria-hidden="true"
                            className="absolute -inset-1.5 animate-pulse rounded-full bg-accent/20 motion-reduce:animate-none"
                          />
                        )}
                        <span aria-hidden="true" className={`relative grid h-5 w-5 place-items-center rounded-full ${circleClass}`}>
                          {state === 'failed' && (
                            <svg viewBox="0 0 24 24" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" aria-hidden="true">
                              <path d="M6 6l12 12M18 6L6 18" />
                            </svg>
                          )}
                        </span>
                      </span>
                      {!last && (
                        <span className={`flex-1 border-t ${rightSolid ? 'border-line' : 'border-dashed border-line'}`} />
                      )}
                    </div>
                    <span className={`text-xs ${first ? 'pr-1 text-left' : last ? 'pl-1 text-right' : 'px-1 text-center'} ${labelClass}`}>
                      {node.label}
                      <span className="sr-only"> — {stateWord}</span>
                    </span>
                  </li>
                );
              })}
            </ol>

            {!failed && <ProgressBar value={progress} label={activeNode?.label ?? 'Queued'} />}

            {detailLine && <p className="text-xs text-muted">{detailLine}</p>}

            {!failed && stalledFor === null && (
              <p className="text-xs text-muted">You can close this tab — processing continues on the server.</p>
            )}
          </section>
        )}

        {stalledFor !== null && (
          // The PATCH resume endpoint gates on status === 'FAILED' (409
          // otherwise), so a stalled-but-not-FAILED job cannot use the retry
          // affordance below. Reload is the honest action available here.
          <div role="status" className="rounded-xl border border-line bg-surface p-4 text-sm">
            <p className="font-medium text-ink">
              This job looks stalled — it hasn&rsquo;t updated in {formatStaleness(stalledFor)}.
            </p>
            <p className="mt-1 text-muted">
              Processing may have stopped on the server. Reload to re-check its status, or start a new review.
            </p>
            <button
              onClick={() => window.location.reload()}
              className="mt-3 rounded-xl border border-line px-4 py-3 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent hover:text-accent"
            >
              Reload
            </button>
          </div>
        )}

        {/* On a completed job this card's data moves to the player rail instead
            (Command Rail, v10.1) — see the CARD_INDEX comment above. */}
        {job.targetWords != null && !completed && (
          <div className="relative rounded-xl border border-line bg-surface p-5 text-sm">
            <IndexTab n={CARD_INDEX.targeted} />
            <h2 className="pr-10 font-medium text-ink">
              Targeted ~{estimateMinutes(job.targetWords)} min ({job.targetWords.toLocaleString()} words)
            </h2>
            {job.targetRationale && (
              <p className="mt-2 font-display italic text-muted">“{job.targetRationale}”</p>
            )}
          </div>
        )}

        {job.warnings && job.warnings.length > 0 && (
          // Advisory, not a failure: these notes used the full danger token set,
          // so on a screen that also held a real failure the two were
          // indistinguishable (audit M7). warn is now reserved for FAILED.
          <div className="relative rounded-xl border border-line bg-surface p-4 text-sm">
            <IndexTab n={CARD_INDEX.notes} />
            <div className="flex items-start gap-2 pr-10">
              <svg viewBox="0 0 24 24" aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 11v5" />
                <path d="M12 7.75h.01" />
              </svg>
              <h2 className="font-medium text-ink">Generation notes</h2>
            </div>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
              {job.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {failed && (
          <div role="alert" className="relative rounded-xl border border-warn bg-surface p-5">
            <IndexTab n={CARD_INDEX.failed} />
            <h2 className="pr-10 font-display font-semibold text-warn">Failed while {failedStageLabel}</h2>
            {/* The raw string names a vendor, an HTTP code and a retry count —
                none of which tell a student what to do (audit I7). It stays
                available, one disclosure away. */}
            <p className="mt-2 text-sm text-ink">{humanizeError(job.errorMessage)}</p>
            {job.errorMessage && (
              <details className="mt-3">
                <summary className="cursor-pointer text-xs text-muted [transition-property:color] hover:text-ink">
                  Technical details
                </summary>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg border border-line bg-bg p-3 font-mono text-xs text-muted">
                  {job.errorMessage}
                </pre>
              </details>
            )}
            <button onClick={retry} disabled={retrying}
              className="mt-4 rounded-xl border border-warn px-4 py-3 text-sm font-medium text-warn [transition-property:color,background-color,border-color] hover:bg-warn hover:text-surface disabled:opacity-50">
              {retrying ? 'Retrying…' : 'Retry from last checkpoint'}
            </button>
          </div>
        )}

        {completed && outputUrl && (
          <>
            <h2 className="sr-only">Study player</h2>
            <StudyPlayer
              outputUrl={outputUrl}
              qaDigestUrl={qaDigestUrl}
              scenesUrl={scenesUrl ?? null}
              quizUrl={quizUrl ?? null}
              targetWords={job.targetWords ?? null}
              targetRationale={job.targetRationale ?? null}
              readySummary={readySummary}
              indexTab={<IndexTab n={CARD_INDEX.player} />}
            />
            {digest && (
              <section className="relative rounded-xl border border-line bg-surface p-6">
                <IndexTab n={CARD_INDEX.qa} />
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
