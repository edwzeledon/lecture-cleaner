'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Skeleton } from '@/app/components/skeleton';
import { findActiveSceneIndex } from '@/lib/player/scenes';
import type { SceneManifest, SceneManifestEntry } from '@/lib/types';
import NowPlayingStrip from './NowPlayingStrip';
import RailTabs from './RailTabs';
import VideoStage from './VideoStage';

/** Nudge past the scene boundary so a seek lands inside the scene, not on its edge. */
const SEEK_EPSILON = 0.05;

/** Stable empty array — keeps handler identities stable before the manifest resolves. */
const NO_SCENES: SceneManifestEntry[] = [];

// Shared by the loading and loaded branches so the card cannot drift between
// them: the skeleton must sit at the final geometry for the rail to populate
// in place. At lg the player breaks out of the page's max-w-3xl column so the
// video still reads large next to the 340px rail; it stays centered on the column.
const PLAYER_SECTION_CLASS =
  'relative overflow-hidden rounded-xl border border-line bg-surface p-6 pl-8 lg:left-1/2 lg:w-[min(72rem,calc(100vw_-_4rem))] lg:-translate-x-1/2';
const PLAYER_GRID_CLASS = 'mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]';

/**
 * `null` = still loading (when `scenesUrl` is set) or never requested (when it is
 * not — the fetch effect bails, so `null` is terminal); `'error'` = unusable manifest.
 */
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
  // The loading branch now mounts a live VideoStage, so timeupdate/loadedmetadata
  // can fire before the manifest lands. Until the first post-manifest timeupdate,
  // trackedSceneIndex stays -1 and activeSceneIndex derives 0 from it below — the
  // rail and strip render populated from the very first paint either way.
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

  // Loading: a manifest was requested and hasn't resolved yet. Renders at the
  // loaded branch's exact outer geometry so the rail populating in place causes
  // no width/position shift, and the video is the real VideoStage — playable at
  // once, and element-type parity with the loaded branch keeps the media element
  // mounted across the transition, so playback started here survives it. The
  // handlers are safe no-ops while `scenes` is still NO_SCENES.
  if (scenesUrl != null && manifest === null) {
    return (
      <section aria-busy="true" className={PLAYER_SECTION_CLASS}>
        <span className="sr-only">Loading…</span>
        {indexTab}
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
        <div className={PLAYER_GRID_CLASS}>
          <div className="min-w-0">
            <VideoStage
              src={outputUrl}
              videoRef={videoRef}
              onTimeUpdate={handleTimeUpdate}
              onLoadedMetadata={handleLoadedMetadata}
            />
            {/* Stand-in for NowPlayingStrip, at its border/padding geometry. */}
            <div className="mt-4 rounded-xl border border-line bg-bg p-4">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="mt-2 h-5 w-2/3" />
              <Skeleton className="mt-2 h-3 w-full" />
            </div>
            {downloads}
          </div>
          {/* Stand-in for RailTabs: tab header + six chapter rows. */}
          <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-surface">
            <Skeleton className="m-2 h-9" />
            <div className="max-h-[50vh] overflow-hidden py-2 lg:max-h-[32rem]">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="flex items-start gap-3 border-l-2 border-transparent px-3 py-2">
                  <Skeleton className="aspect-video w-20 shrink-0 rounded-md" />
                  <div className="min-w-0 flex-1">
                    <Skeleton className="h-3 w-3/4" />
                    <Skeleton className="mt-1.5 h-2.5 w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    );
  }

  // Fallback: no manifest requested (old jobs without scenes.json) or an
  // unusable one — the exact pre-player experience.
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
    <section className={PLAYER_SECTION_CLASS}>
      {indexTab}
      <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
      {/* mt-6 clears the absolute index tab, same idiom as the upload card. */}
      <div className={PLAYER_GRID_CLASS}>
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
