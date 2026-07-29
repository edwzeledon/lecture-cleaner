'use client';

import { memo, useMemo } from 'react';
import { formatTimestamp, groupBySection } from '@/lib/player/scenes';
import type { SceneManifestEntry } from '@/lib/types';
import { useAutoFollow } from './useAutoFollow';

interface ChapterRowProps {
  scene: SceneManifestEntry;
  isActive: boolean;
  onSeek: (t: number) => void;
}

/**
 * One chapter row: thumbnail + title + start time. Memoized on
 * (scene, isActive, onSeek) — only the two rows whose active state flips
 * re-render at a scene boundary.
 */
const ChapterRow = memo(function ChapterRow({ scene, isActive, onSeek }: ChapterRowProps) {
  return (
    <button
      type="button"
      onClick={() => onSeek(scene.start)}
      aria-current={isActive ? 'true' : undefined}
      className={`flex w-full items-start gap-3 border-l-2 px-3 py-2 text-left [transition-property:color,background-color,border-color] focus-visible:-outline-offset-2 ${
        isActive ? 'border-accent' : 'border-transparent hover:bg-accent/5'
      }`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- pre-scaled 320px PNG served straight from /outputs; the optimizer would add nothing */}
      <img
        src={scene.thumbUrl}
        alt=""
        loading="lazy"
        decoding="async"
        onError={(e) => {
          // Keep the row's geometry if a thumbnail is missing, no broken-image icon.
          e.currentTarget.style.visibility = 'hidden';
        }}
        className="aspect-video w-20 shrink-0 rounded-md border border-line object-cover"
      />
      <span className="min-w-0 flex-1">
        {/* -mx/px buffer is a fixed no-op for layout (padding cancels margin); it
            gives the hl-swipe child's negative-margin bleed room inside this
            span's own clip box so line-clamp-2's overflow:hidden doesn't cut it.
            No `block` here: line-clamp-2 supplies its own display, and a
            competing display utility on the same element silently defeats it. */}
        <span className={`text-sm text-ink ${isActive ? 'font-medium' : ''} line-clamp-2 -mx-[0.3em] px-[0.3em]`}>
          <span className={isActive ? 'hl-swipe' : undefined}>{scene.title}</span>
          {scene.kind === 'analogy' && (
            <span className="font-display text-[11px] uppercase tracking-wide text-accent-2 ml-2">Analogy</span>
          )}
        </span>
        <span className="mt-0.5 block text-xs tabular-nums text-muted">
          {formatTimestamp(scene.start)}
        </span>
      </span>
    </button>
  );
});

interface ChapterListProps {
  scenes: SceneManifestEntry[];
  activeSceneIndex: number;
  onSeek: (t: number) => void;
}

/** Thumbnail chapter list, grouped into contiguous section runs. */
export default function ChapterList({ scenes, activeSceneIndex, onSeek }: ChapterListProps) {
  const groups = useMemo(() => groupBySection(scenes), [scenes]);
  // Auto-follow playback within the rail's own scroller only — never the
  // page. Runs when the active scene changes, and on mount (covers the
  // panel remounting after a search query clears).
  const activeRef = useAutoFollow<HTMLLIElement>(activeSceneIndex);

  return (
    <ul className="py-2">
      {groups.map((group, gi) => (
        <li key={`${gi}-${group.sectionTitle}`}>
          {group.sectionTitle && (
            <h3 className="px-3 pb-1 pt-3 font-display text-xs uppercase tracking-wide text-muted">
              {group.sectionTitle}
            </h3>
          )}
          <ul>
            {group.scenes.map((scene) => {
              const isActive = scene.index === activeSceneIndex;
              return (
                <li key={scene.index} ref={isActive ? activeRef : null}>
                  <ChapterRow scene={scene} isActive={isActive} onSeek={onSeek} />
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}
