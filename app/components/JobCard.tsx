import type { RailJob } from './JobsRail';

interface JobCardProps {
  job: RailJob;
  deleting: boolean;
  onDelete: (id: string, filename: string) => void;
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
export default function JobCard({ job, deleting, onDelete }: JobCardProps) {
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
          <a href={`/results/${job.id}`} className="block truncate font-medium text-ink after:absolute after:inset-0">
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

      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDelete(job.id, job.originalFilename);
        }}
        aria-label={`Delete ${job.originalFilename}`}
        disabled={deleting}
        className="absolute right-3 top-3 z-10 rounded text-muted transition-colors hover:text-warn disabled:cursor-not-allowed disabled:opacity-50"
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
    </li>
  );
}
