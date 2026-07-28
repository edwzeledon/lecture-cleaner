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
          // text-base below sm: anything under 16px makes iOS Safari zoom the
          // page on focus. py-2.5 + 16px line puts the field past 44px tall;
          // pr-11 reserves the clear button's full touch box.
          className="w-full rounded-lg border border-line bg-bg py-2.5 pl-3 pr-11 text-base text-ink placeholder:text-muted sm:text-sm"
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            aria-label="Clear search"
            // A 44x44 box around a 16px glyph — hit area extended well past the
            // visual bounds rather than the icon's own size.
            className="absolute right-1 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded text-sm text-muted [transition-property:color,background-color,border-color] hover:text-accent-2"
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
