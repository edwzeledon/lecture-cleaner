'use client';

import { useMemo, useRef, useState } from 'react';
import { formatTimestamp, searchScenes } from '@/lib/player/scenes';
import type { SceneManifestEntry } from '@/lib/types';
import ChapterList from './ChapterList';
import SearchBox from './SearchBox';
import TranscriptPanel from './TranscriptPanel';

type Tab = 'chapters' | 'transcript';

const TABS: { id: Tab; label: string }[] = [
  { id: 'chapters', label: 'Chapters' },
  { id: 'transcript', label: 'Transcript' },
];

interface RailTabsProps {
  scenes: SceneManifestEntry[];
  activeSceneIndex: number;
  onSeek: (t: number) => void;
}

/**
 * The right-hand rail: search on top, then Chapters / Transcript tabs.
 * Owns the tab and query state. While the query is non-empty the results
 * replace the tab body — which also suspends the panels' auto-follow, since
 * they are unmounted until the query is cleared.
 */
export default function RailTabs({ scenes, activeSceneIndex, onSeek }: RailTabsProps) {
  const [tab, setTab] = useState<Tab>('chapters');
  const [query, setQuery] = useState('');
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});

  const trimmed = query.trim();
  // Tens of scenes — synchronous per keystroke, no debounce needed.
  const results = useMemo(() => searchScenes(query, scenes), [query, scenes]);

  /**
   * Selecting a tab also clears the query. While a query is active the results
   * occupy the panel body, so without this the tabs would restyle and announce
   * a new selection while showing the same content — a control that lights up
   * and does nothing. Asking for a tab is asking to see that tab.
   */
  function selectTab(id: Tab) {
    setTab(id);
    setQuery('');
  }

  function onTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    const current = TABS.findIndex((t) => t.id === tab);
    let next = -1;
    if (e.key === 'ArrowRight') next = (current + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (current - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    if (next === -1) return;
    e.preventDefault();
    const id = TABS[next].id;
    selectTab(id);
    tabRefs.current[id]?.focus();
  }

  return (
    <aside className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-surface">
      <div className="border-b border-line p-3">
        <SearchBox value={query} onChange={setQuery} resultCount={trimmed ? results.length : null} />
      </div>

      <div role="tablist" aria-label="Lecture navigation" className="flex gap-2 border-b border-line px-3">
        {TABS.map((t) => {
          const selected = t.id === tab;
          return (
            <button
              key={t.id}
              ref={(el) => {
                tabRefs.current[t.id] = el;
              }}
              type="button"
              role="tab"
              id={`rail-tab-${t.id}`}
              aria-selected={selected}
              // The panels are unmounted while search results occupy the body.
              aria-controls={trimmed ? undefined : `rail-panel-${t.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => selectTab(t.id)}
              onKeyDown={onTabKeyDown}
              // py-3 below sm keeps the tab box past the 44px touch minimum
              // (20px line + 24px padding + 2px underline); sm: returns to the
              // tighter desktop rhythm.
              className={`-mb-px border-b-2 px-2 py-3 text-sm [transition-property:color,background-color,border-color] sm:py-2 ${
                selected
                  ? 'border-accent font-medium text-ink'
                  : 'border-transparent text-muted hover:text-ink'
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div data-rail-scroller className="max-h-[50vh] overflow-y-auto lg:max-h-[32rem]">
        {trimmed ? (
          <section aria-label="Search results">
            {results.length === 0 ? (
              <p className="px-3 py-4 text-sm text-muted">No scene mentions “{query}”.</p>
            ) : (
              <ul className="py-2">
                {results.map((result) => {
                  const isActive = result.scene.index === activeSceneIndex;
                  return (
                    <li key={result.scene.index}>
                      <button
                        type="button"
                        onClick={() => onSeek(result.scene.start)}
                        aria-current={isActive ? 'true' : undefined}
                        className={`block w-full border-l-2 px-3 py-2 text-left [transition-property:color,background-color,border-color] focus-visible:-outline-offset-2 ${
                          isActive ? 'border-accent bg-accent/10' : 'border-transparent hover:bg-accent/5'
                        }`}
                      >
                        <span className="block text-xs tabular-nums text-muted">
                          {formatTimestamp(result.scene.start)} · {result.scene.title}
                        </span>
                        <span className="mt-1 block text-sm text-muted">
                          …{result.before}
                          <mark className="bg-transparent font-medium text-accent-2">
                            {result.match}
                          </mark>
                          {result.after}…
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ) : tab === 'chapters' ? (
          <div role="tabpanel" id="rail-panel-chapters" aria-labelledby="rail-tab-chapters">
            <ChapterList scenes={scenes} activeSceneIndex={activeSceneIndex} onSeek={onSeek} />
          </div>
        ) : (
          <div role="tabpanel" id="rail-panel-transcript" aria-labelledby="rail-tab-transcript">
            <TranscriptPanel scenes={scenes} activeSceneIndex={activeSceneIndex} onSeek={onSeek} />
          </div>
        )}
      </div>
    </aside>
  );
}
