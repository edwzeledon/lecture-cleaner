'use client';

import { memo } from 'react';
import type { SceneManifestEntry } from '@/lib/types';

interface NowPlayingStripProps {
  scene: SceneManifestEntry;
  total: number;
}

/**
 * "Where am I" strip under the video: section · scene position, the scene title
 * and a line-clamped peek at its narration. Memoized on the scene object, whose
 * identity only changes when the active scene does.
 */
const NowPlayingStrip = memo(function NowPlayingStrip({ scene, total }: NowPlayingStripProps) {
  return (
    <div className="mt-4 rounded-xl border border-line bg-bg p-4">
      <p className="font-display text-xs uppercase tracking-wide text-muted">
        {scene.sectionTitle ? `${scene.sectionTitle} · ` : ''}
        Scene {scene.index + 1} of {total}
      </p>
      <p className="mt-1 font-display text-base font-semibold text-ink">{scene.title}</p>
      <p className="mt-1 line-clamp-2 text-sm text-muted">{scene.narration}</p>
    </div>
  );
});

export default NowPlayingStrip;
