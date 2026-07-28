'use client';

import { useEffect, useRef } from 'react';
import type { RailJob } from './JobsRail';

interface JobCardProps {
  job: RailJob;
  deleting: boolean;
  confirming: boolean;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
}

function fmtDuration(seconds?: number): string | null {
  if (seconds === undefined) return null;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtDate(iso: string): string {
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** One row in the "Your reviews" rail. Presentational — all state lives in JobsRail. */
export default function JobCard({
  job,
  deleting,
  confirming,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: JobCardProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);

  // Entering confirm moves focus to Cancel (the safe choice); leaving it
  // returns focus to the ✕ that opened it. Guarded by wasConfirming so a
  // card that merely re-renders while idle never steals focus.
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current) deleteRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const done = job.status === 'COMPLETED';
  const failed = job.status === 'FAILED';
  const dotClass = done ? 'bg-accent' : failed ? 'bg-warn' : 'bg-muted';
  const labelClass = done ? 'text-accent' : failed ? 'text-warn' : 'text-muted';
  const label = done ? 'Done' : failed ? 'Failed' : `${job.progress}%`;

  const { courseName, lectureTopic } = job.lectureContext ?? {};
  const contextLine = [courseName, lectureTopic].filter(Boolean).join(' · ');
  const metaLine = [fmtDuration(job.outputDuration), fmtDate(job.createdAt)].filter(Boolean).join(' · ');

  return (
    <li className="relative rounded-xl border border-line bg-surface p-3 transition-colors hover:border-accent">
      <div className="flex gap-3">
        {job.thumbUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- static per-job thumbnail, not worth next/image config
          <img
            src={job.thumbUrl}
            alt=""
            loading="lazy"
            decoding="async"
            onError={(e) => {
              e.currentTarget.style.visibility = 'hidden';
            }}
            className="h-14 w-24 shrink-0 rounded-lg border border-line bg-bg object-cover"
          />
        ) : (
          <div className="flex h-14 w-24 shrink-0 items-center justify-center rounded-lg border border-line bg-bg">
            <svg
              aria-hidden="true"
              className="h-5 w-5 text-muted"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M3 8.5h18M8.5 3v18" />
            </svg>
          </div>
        )}

        <div className="min-w-0 flex-1">
          {contextLine && <p className="truncate text-xs text-muted">{contextLine}</p>}
          <a
            href={`/results/${job.id}`}
            title={job.originalFilename}
            // While the confirm overlay covers the card the stretched link is
            // unclickable; drop it from the tab order too so focus can never
            // land on a control hidden behind the overlay.
            tabIndex={confirming ? -1 : undefined}
            className="block truncate font-medium text-ink after:absolute after:inset-0"
          >
            {job.originalFilename}
          </a>
          {metaLine && <p className="mt-0.5 text-xs text-muted">{metaLine}</p>}
          <p className={`mt-1 flex min-w-0 items-center gap-2 text-xs ${labelClass}`}>
            <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
            <span className="shrink-0">{label}</span>
            {!done && !failed && job.currentStep && (
              <span className="truncate text-muted">{job.currentStep}</span>
            )}
          </p>
        </div>
      </div>

      {!confirming && (
        <button
          ref={deleteRef}
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onRequestDelete(job.id);
          }}
          aria-label={`Delete ${job.originalFilename}`}
          disabled={deleting}
          className="absolute right-0 top-0 z-10 grid h-11 w-11 place-items-center rounded-lg text-muted [transition-property:color,background-color,border-color] hover:text-warn disabled:cursor-not-allowed disabled:opacity-50"
        >
          <svg
            aria-hidden="true"
            className="h-4 w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      )}

      {confirming && (
        // Not role="alertdialog": this is an inline, non-modal confirm with no
        // focus trap and no inert background, so dialog semantics would promise
        // behaviour we don't implement. A plain container + managed focus +
        // aria-describedby gives screen readers the full question when focus
        // lands on Cancel, and Escape/Cancel restore focus to the ✕.
        <div
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              onCancelDelete();
            }
          }}
          className="absolute inset-0 z-20 flex items-center gap-2 rounded-xl bg-surface p-3"
        >
          <p id={`confirm-${job.id}`} className="min-w-0 flex-1 truncate text-sm text-ink">
            Delete <span className="font-medium">{job.originalFilename}</span>?
          </p>
          <button
            type="button"
            onClick={() => onConfirmDelete(job.id)}
            disabled={deleting}
            aria-describedby={`confirm-${job.id}`}
            className="inline-flex min-h-11 shrink-0 items-center rounded-lg border border-warn px-3 text-sm font-medium text-warn [transition-property:color,background-color,border-color] hover:bg-warn hover:text-surface disabled:cursor-not-allowed disabled:opacity-50"
          >
            {deleting ? 'Deleting…' : 'Delete'}
          </button>
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancelDelete}
            disabled={deleting}
            aria-describedby={`confirm-${job.id}`}
            className="inline-flex min-h-11 shrink-0 items-center rounded-lg border border-line px-3 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      )}
    </li>
  );
}
