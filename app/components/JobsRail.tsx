'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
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
  const [railError, setRailError] = useState(false);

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
      const body = await res.json();
      if (seq === seqRef.current) {
        setJobs(body.jobs ?? []);
        setRailError(false);
        setLoaded(true);
      }
    } catch {
      // With zero jobs loaded, hasActive is false so no poll interval exists —
      // a failed first fetch does NOT self-recover on a tick. So instead of
      // falling through to the empty state ("you have no reviews") we raise
      // railError, which renders an explicit error + Retry branch; the retry
      // calls back into fetchJobs and a success clears the flag above.
      if (seq === seqRef.current) {
        setRailError(true);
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
  const hasActive = jobs.some((job) => job.status !== 'COMPLETED' && job.status !== 'FAILED');
  useEffect(() => {
    if (!hasActive) return;
    const interval = setInterval(fetchJobs, 5000);
    return () => clearInterval(interval);
  }, [hasActive, fetchJobs]);

  // Delete is a two-step, in-card flow: the card's ✕ raises confirmingId
  // (only one card can be confirming at a time), and the card's own Delete
  // button commits. No window.confirm — see M10.
  async function handleConfirmDelete(id: string) {
    setDeletingId(id);
    try {
      await fetch(`/api/jobs/${id}`, { method: 'DELETE' });
      await fetchJobs();
    } finally {
      // Not unmount-guarded: harmless no-op setState-after-unmount under
      // React 19 (no warning, no effect), and the seq mechanism above only
      // guards the jobs list, not these local flags.
      setDeletingId(null);
      setConfirmingId(null);
    }
  }

  return (
    <>
      <h2 className="mb-3 font-display text-sm font-semibold uppercase tracking-wide text-muted">
        Your reviews
      </h2>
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
      ) : railError && jobs.length === 0 ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-muted">
            Couldn&apos;t load your reviews.
          </p>
          <button
            type="button"
            onClick={() => fetchJobs()}
            className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 text-sm font-medium text-accent [transition-property:color,background-color,border-color] hover:border-accent"
          >
            Retry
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
              onRequestDelete={setConfirmingId}
              onConfirmDelete={handleConfirmDelete}
              onCancelDelete={() => setConfirmingId(null)}
            />
          ))}
        </ul>
      )}
    </>
  );
}
