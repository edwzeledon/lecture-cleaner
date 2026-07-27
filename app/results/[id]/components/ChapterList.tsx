'use client';

import { memo, useEffect, useMemo, useRef } from 'react';
import { formatTimestamp, groupBySection } from '@/lib/player/scenes';
import type { SceneManifestEntry } from '@/lib/types';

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
      className={`flex w-full items-start gap-3 border-l-2 px-3 py-2 text-left transition-colors focus-visible:-outline-offset-2 ${
        isActive ? 'border-accent bg-accent/10' : 'border-transparent hover:bg-accent/5'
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
        <span className={`block text-sm text-ink ${isActive ? 'font-medium' : ''} line-clamp-2`}>
          {scene.title}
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
  const activeRef = useRef<HTMLLIElement | null>(null);

  // Auto-follow playback. Runs only when the active scene actually changes;
  // 'nearest' keeps the page itself still when the row is already visible.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [activeSceneIndex]);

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
