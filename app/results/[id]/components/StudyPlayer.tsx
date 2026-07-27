'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { findActiveSceneIndex } from '@/lib/player/scenes';
import type { SceneManifest, SceneManifestEntry } from '@/lib/types';
import NowPlayingStrip from './NowPlayingStrip';
import RailTabs from './RailTabs';
import VideoStage from './VideoStage';

/** Nudge past the scene boundary so a seek lands inside the scene, not on its edge. */
const SEEK_EPSILON = 0.05;

/** Stable empty array — keeps handler identities stable before the manifest resolves. */
const NO_SCENES: SceneManifestEntry[] = [];

/** `null` = still loading (or never requested); `'error'` = unusable manifest. */
type ManifestState = SceneManifest | null | 'error';

/**
 * Structural validation of a fetched scenes.json. Anything unexpected falls back
 * to the plain-video experience rather than rendering a half-broken player.
 */
function isSceneManifest(value: unknown): value is SceneManifest {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  if (m.version !== 1 || !Array.isArray(m.scenes) || m.scenes.length === 0) return false;
  return m.scenes.every((raw: unknown, i: number) => {
    if (typeof raw !== 'object' || raw === null) return false;
    const s = raw as Record<string, unknown>;
    return (
      s.index === i &&
      typeof s.start === 'number' &&
      typeof s.end === 'number' &&
      s.end > s.start &&
      typeof s.sectionTitle === 'string' &&
      typeof s.title === 'string' &&
      typeof s.narration === 'string' &&
      typeof s.thumbUrl === 'string'
    );
  });
}

interface StudyPlayerProps {
  outputUrl: string;
  qaDigestUrl: string | null;
  scenesUrl: string | null;
  /** Index tab element, rendered by the page so card numbering stays sequential. */
  indexTab: React.ReactNode;
}

/**
 * Interactive study player: video + now-playing strip + chapter/transcript rail.
 * Owns the manifest fetch and the active scene index; degrades to exactly the
 * pre-player experience (plain <video> + downloads) whenever there is no usable
 * manifest.
 */
export default function StudyPlayer({
  outputUrl,
  qaDigestUrl,
  scenesUrl,
  indexTab,
}: StudyPlayerProps) {
  const [manifest, setManifest] = useState<ManifestState>(null);
  const [trackedSceneIndex, setTrackedSceneIndex] = useState(-1);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // A seek requested before metadata arrived, re-applied on loadedmetadata.
  const pendingSeekRef = useRef<number | null>(null);

  const scenes = manifest && manifest !== 'error' ? manifest.scenes : NO_SCENES;
  // Before the first timeupdate/loadedmetadata the video sits at 0, so scene 0 is
  // genuinely active — the rail and strip render populated from the very first paint.
  const activeSceneIndex =
    trackedSceneIndex >= 0 ? trackedSceneIndex : scenes.length > 0 ? 0 : -1;

  useEffect(() => {
    if (!scenesUrl) return;
    let cancelled = false;
    fetch(scenesUrl)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: unknown) => {
        if (cancelled) return;
        setManifest(isSceneManifest(data) ? data : 'error');
      })
      .catch(() => {
        if (!cancelled) setManifest('error');
      });
    return () => {
      cancelled = true;
    };
  }, [scenesUrl]);

  // currentTime is never state: each timeupdate only pushes the derived scene
  // index, and React bails out of re-rendering when it is unchanged.
  const handleTimeUpdate = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    setTrackedSceneIndex(findActiveSceneIndex(v.currentTime, scenes));
  }, [scenes]);

  const handleLoadedMetadata = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const pending = pendingSeekRef.current;
    if (pending !== null) {
      pendingSeekRef.current = null;
      v.currentTime = pending + SEEK_EPSILON;
      v.play().catch(() => {});
    }
    setTrackedSceneIndex(findActiveSceneIndex(v.currentTime, scenes));
  }, [scenes]);

  const seek = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (v.readyState === 0) {
      // HAVE_NOTHING: setting currentTime now would be dropped — replay it later.
      pendingSeekRef.current = t;
      return;
    }
    v.currentTime = t + SEEK_EPSILON;
    v.play().catch(() => {});
  }, []);

  const downloads = (
    <div className="mt-4 flex gap-3">
      <a
        href={outputUrl}
        download
        className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-bg transition-colors hover:bg-ink"
      >
        Download video
      </a>
      {qaDigestUrl && (
        <a
          href={qaDigestUrl}
          download
          className="rounded-xl border border-line px-5 py-2.5 text-sm font-medium text-ink transition-colors hover:border-accent"
        >
          Download Q&amp;A digest
        </a>
      )}
    </div>
  );

  // Fallback: no manifest requested, still loading, or unusable — the exact
  // pre-player experience.
  if (!manifest || manifest === 'error') {
    return (
      <section className="relative overflow-hidden rounded-xl border border-line bg-surface p-6 pl-8">
        {indexTab}
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
        <video src={outputUrl} controls className="aspect-video w-full rounded-lg bg-black" />
        {downloads}
      </section>
    );
  }

  const activeScene = activeSceneIndex >= 0 ? scenes[activeSceneIndex] : null;

  return (
    // At lg the player breaks out of the page's max-w-3xl column so the video
    // still reads large next to the 340px rail; it stays centered on the column.
    <section className="relative overflow-hidden rounded-xl border border-line bg-surface p-6 pl-8 lg:left-1/2 lg:w-[min(72rem,calc(100vw_-_4rem))] lg:-translate-x-1/2">
      {indexTab}
      <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
      {/* mt-6 clears the absolute index tab, same idiom as the upload card. */}
      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">
          <VideoStage
            src={outputUrl}
            videoRef={videoRef}
            onTimeUpdate={handleTimeUpdate}
            onLoadedMetadata={handleLoadedMetadata}
          />
          {activeScene && <NowPlayingStrip scene={activeScene} total={scenes.length} />}
          {downloads}
        </div>
        <RailTabs scenes={scenes} activeSceneIndex={activeSceneIndex} onSeek={seek} />
      </div>
    </section>
  );
}
