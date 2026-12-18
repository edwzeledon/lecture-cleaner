'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isJobActive } from '@/lib/job-display';
import type { PublicJob } from '@/lib/db';
import JobCard from './JobCard';
import { Skeleton } from './skeleton';

export type RailJob = PublicJob & { thumbUrl: string | null };

/**
 * "Your reviews" rail: fetches the job list, polls while anything is still
 * processing, and owns the per-card delete flow. Presentational rendering
 * lives in JobCard; this component is state + effects only. The caller
 * (page.tsx) wraps this in whatever layout element it needs (e.g. <aside>).
 */
export default function JobsRail() {
  const [jobs, setJobs] = useState<RailJob[]>([]);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  // Count, not a boolean: a repeat failure has to change the alert's text (and
  // its React key) or the live region says nothing the second time.
  const [railErrorCount, setRailErrorCount] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Monotonic request sequence, shared by every fetchJobs call — mount
  // fetch, poll ticks, and post-delete refetch. Each call stamps the
  // sequence it was issued under and only applies its response if that
  // stamp is still current when the response arrives. This both discards
  // stale/out-of-order responses (e.g. a slow poll GET resolving after a
  // delete's refetch, which would otherwise resurrect a deleted card) and
  // survives Strict Mode's mount→cleanup→remount cycle: cleanup bumps the
  // sequence, so the aborted first mount's in-flight fetch is discarded
  // while the remount's fetch (the new current sequence) still populates
  // the rail — unlike a boolean ignore flag, which mount→cleanup→remount
  // would poison forever since nothing ever resets it back to false.
  const seqRef = useRef(0);

  const fetchJobs = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const res = await fetch('/api/jobs');
      // /api/jobs answers its own failures with a 500 *and a JSON body*
      // ({ error }), which parses cleanly and would otherwise reach the
      // success path as `body.jobs ?? []` — i.e. the false empty state this
      // error branch exists to prevent. Status first, parse second.
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json();
      if (seq === seqRef.current) {
        setJobs(body.jobs ?? []);
        setRailErrorCount(0);
        setLoaded(true);
      }
    } catch {
      // With zero jobs loaded, hasActive is false so no poll interval exists —
      // a failed first fetch does NOT self-recover on a tick. So instead of
      // falling through to the empty state ("you have no reviews") we raise
      // railErrorCount, which renders an explicit error + Retry branch; the
      // retry calls back into fetchJobs and a success resets the count above.
      if (seq === seqRef.current) {
        setRailErrorCount((n) => n + 1);
        setLoaded(true);
      }
    }
  }, []);

  // (a) Fetch on mount. Cleanup bumps the sequence so this effect's fetch
  // (and any prior one) can no longer win the race — covers both real
  // unmount and Strict Mode's synchronous mount→cleanup→remount.
  useEffect(() => {
    fetchJobs();
    return () => {
      // seqRef is a mutable sequence counter, not a DOM node ref — cleanup
      // is meant to read its live value (whatever fetchJobs calls bumped
      // it to since mount), not a snapshot frozen at effect setup time.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      seqRef.current++;
    };
  }, [fetchJobs]);

  // (b) Conditional polling — only while some job is still in flight.
  // Keyed on the boolean (not the jobs array) so the interval isn't torn
  // down and rebuilt on every single poll tick, only when the condition
  // actually flips.
  const hasActive = jobs.some((job) => isJobActive(job.status));
  useEffect(() => {
    if (!hasActive) return;
    const interval = setInterval(fetchJobs, 5000);
    return () => clearInterval(interval);
  }, [hasActive, fetchJobs]);

  // The confirming card can vanish underneath the confirm — its own delete
  // completing, or a poll returning a list without it. Drop the now-stale
  // confirmingId (left alone, it would re-open the confirm if that job ever
  // came back in a later poll) and, if the disappearing card took focus to
  // the body with it, park focus on the rail heading. The heading is chosen
  // over "the next card's ✕" deliberately: the next ✕ is a destructive
  // control, and landing focus on it after a delete invites a second delete
  // from one stray Enter. The heading is stable, non-destructive, and names
  // the region the user is still in.
  useEffect(() => {
    if (!confirmingId || jobs.some((job) => job.id === confirmingId && !isJobActive(job.status))) return;
    setConfirmingId(null);
    const active = document.activeElement;
    if (!active || active === document.body) headingRef.current?.focus();
  }, [jobs, confirmingId]);

  // Escape closes the open confirm from anywhere on the page. It has to be a
  // document listener rather than a handler on the confirm: the question text
  // is not focusable, so clicking it (or tabbing out) moves focus off the
  // overlay's subtree and a local handler would simply stop receiving keys.
  // Mounted only while a confirm is open, and inert mid-delete.
  useEffect(() => {
    if (!confirmingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deletingId) setConfirmingId(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [confirmingId, deletingId]);

  // Delete is a two-step, in-card flow: the card's ✕ raises confirmingId
  // (only one card can be confirming at a time), and the card's own Delete
  // button commits. No window.confirm — see M10.
  function handleRequestDelete(id: string) {
    setDeleteError(null);
    setConfirmingId(id);
  }

  async function handleConfirmDelete(id: string) {
    const filename = jobs.find((job) => job.id === id)?.originalFilename ?? 'that review';
    setDeletingId(id);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/jobs/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(String(res.status));
      await fetchJobs();
    } catch {
      // Covers both a non-ok response and an outright network failure (which
      // was previously an unhandled rejection). The card is still on screen
      // either way, so say so rather than closing the confirm quietly and
      // looking like the delete worked.
      setDeleteError(`Couldn't delete ${filename}. Try again.`);
    } finally {
      // Not unmount-guarded: harmless no-op setState-after-unmount under
      // React 19 (no warning, no effect), and the seq mechanism above only
      // guards the jobs list, not these local flags.
      setDeletingId(null);
      // Guarded: a slow delete resolving must only close *its own* confirm,
      // never one the user has since opened on a different card.
      setConfirmingId((cur) => (cur === id ? null : cur));
    }
  }

  async function handleRetry() {
    setRetrying(true);
    try {
      await fetchJobs();
    } finally {
      setRetrying(false);
    }
  }

  return (
    <>
      {/* tabIndex={-1} so focus can be parked here when a confirming card is
          deleted or disappears — see the reconcile effect above. */}
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="mb-3 font-display text-sm font-semibold uppercase tracking-wide text-muted"
      >
        Your reviews
      </h2>
      {deleteError && (
        <p role="alert" className="mb-3 text-sm text-warn">
          {deleteError}
        </p>
      )}
      {!loaded ? (
        <>
          <span className="sr-only">Loading…</span>
          <ul aria-busy="true" className="space-y-2">
            {[0, 1, 2].map((i) => (
              <li key={i} className="rounded-xl border border-line bg-surface p-3">
                <div className="flex gap-3">
                  <Skeleton className="h-14 w-24 shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1 space-y-2 py-1">
                    <Skeleton className="h-3 w-3/4" />
                    <Skeleton className="h-3 w-1/2" />
                    <Skeleton className="h-2.5 w-1/3" />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : railErrorCount > 0 && jobs.length === 0 ? (
        <div className="space-y-3">
          {/* Keyed on the attempt count so a repeat failure remounts the live
              region — an alert whose text never changes is announced once and
              then stays silent, leaving a retry that looks like it did nothing. */}
          <p key={railErrorCount} role="alert" className="text-sm text-muted">
            {railErrorCount > 1
              ? "Still couldn't load your reviews."
              : "Couldn't load your reviews."}
          </p>
          <button
            type="button"
            onClick={handleRetry}
            disabled={retrying}
            className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm font-medium text-accent [transition-property:color,background-color,border-color] hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      ) : jobs.length === 0 ? (
        <p className="text-sm text-muted">Upload a deck to start your first review.</p>
      ) : (
        <ul className="space-y-2">
          {jobs.map((job) => (
            <JobCard
              key={job.id}
              job={job}
              deleting={deletingId === job.id}
              confirming={confirmingId === job.id}
              onRequestDelete={handleRequestDelete}
              onConfirmDelete={handleConfirmDelete}
              onCancelDelete={() => setConfirmingId(null)}
            />
          ))}
        </ul>
      )}
    </>
  );
}
