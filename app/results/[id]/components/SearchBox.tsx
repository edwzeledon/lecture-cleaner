'use client';

interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  /** Number of matching scenes, or null while the query is empty. */
  resultCount: number | null;
}

/** Search field above the rail tabs. Fully controlled — the query lives in RailTabs. */
export default function SearchBox({ value, onChange, resultCount }: SearchBoxProps) {
  return (
    <div>
      <label htmlFor="scene-search" className="sr-only">
        Search this lecture
      </label>
      <div className="relative">
        <input
          id="scene-search"
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Search chapters & transcript"
          className="w-full rounded-lg border border-line bg-bg py-2 pl-3 pr-8 text-sm text-ink placeholder:text-muted"
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            aria-label="Clear search"
            className="absolute right-1 top-1/2 -translate-y-1/2 rounded px-2 py-1 text-sm text-muted [transition-property:color,background-color,border-color] hover:text-accent-2"
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
      </div>
      <p aria-live="polite" className="mt-1 min-h-4 px-1 text-xs text-muted">
        {resultCount === null
          ? ''
          : resultCount === 1
            ? '1 matching scene'
            : `${resultCount} matching scenes`}
      </p>
    </div>
  );
}
