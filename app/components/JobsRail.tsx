'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PublicJob } from '@/lib/db';
import JobCard from './JobCard';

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

  // Set once the owning effect's cleanup runs (unmount). Shared by every
  // fetchJobs call — mount fetch, poll ticks, and post-delete refetch — so
  // none of them can setState after this component is gone.
  const ignoreRef = useRef(false);

  const fetchJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/jobs');
      const body = await res.json();
      if (!ignoreRef.current) setJobs(body.jobs ?? []);
    } catch {
      // Network hiccup — the next poll tick (or a manual refetch) recovers.
    }
  }, []);

  // (a) Fetch on mount. Cleanup flips the shared ignore flag on unmount.
  useEffect(() => {
    fetchJobs();
    return () => {
      ignoreRef.current = true;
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

  async function handleDelete(id: string, filename: string) {
    if (!window.confirm(`Delete "${filename}"? This can't be undone.`)) return;
    setDeletingId(id);
    try {
      await fetch(`/api/jobs/${id}`, { method: 'DELETE' });
      await fetchJobs();
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <>
      <h2 className="mb-3 font-display text-sm font-semibold uppercase tracking-wide text-muted">
        Your reviews
      </h2>
      {jobs.length === 0 ? (
        <p className="text-sm text-muted">Upload a deck to start your first review.</p>
      ) : (
        <ul className="space-y-2">
          {jobs.map((job) => (
            <JobCard
              key={job.id}
              job={job}
              deleting={deletingId === job.id}
              onDelete={handleDelete}
            />
          ))}
        </ul>
      )}
    </>
  );
}
