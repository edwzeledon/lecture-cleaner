'use client';

import { memo, useMemo } from 'react';
import { formatTimestamp, groupBySection } from '@/lib/player/scenes';
import type { SceneManifestEntry } from '@/lib/types';
import { useAutoFollow } from './useAutoFollow';

interface TranscriptParagraphProps {
  scene: SceneManifestEntry;
  isActive: boolean;
  onSeek: (t: number) => void;
}

/** One narration paragraph, clickable to jump there. Memoized like ChapterRow. */
const TranscriptParagraph = memo(function TranscriptParagraph({
  scene,
  isActive,
  onSeek,
}: TranscriptParagraphProps) {
  return (
    <button
      type="button"
      onClick={() => onSeek(scene.start)}
      aria-current={isActive ? 'true' : undefined}
      className={`block w-full border-l-2 px-3 py-2 text-left [transition-property:color,background-color,border-color] focus-visible:-outline-offset-2 ${
        isActive ? 'border-accent' : 'border-transparent hover:bg-accent/5'
      }`}
    >
      <span className="block text-xs tabular-nums text-muted">
        {formatTimestamp(scene.start)} · <span className={isActive ? 'hl-swipe text-ink' : undefined}>{scene.title}</span>
      </span>
      <span className={`mt-1 block text-sm leading-relaxed ${isActive ? 'text-ink' : 'text-muted'}`}>
        {scene.narration}
      </span>
    </button>
  );
});

interface TranscriptPanelProps {
  scenes: SceneManifestEntry[];
  activeSceneIndex: number;
  onSeek: (t: number) => void;
}

/** Full narration, one paragraph per scene, highlighted and auto-followed as it plays. */
export default function TranscriptPanel({
  scenes,
  activeSceneIndex,
  onSeek,
}: TranscriptPanelProps) {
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
                  <TranscriptParagraph scene={scene} isActive={isActive} onSeek={onSeek} />
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}
