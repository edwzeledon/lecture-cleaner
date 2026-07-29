'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Skeleton } from '@/app/components/skeleton';
import { estimateMinutes } from '@/lib/duration';
import { isQuizManifest } from '@/lib/player/quiz';
import { findActiveSceneIndex } from '@/lib/player/scenes';
import { scenesToVtt } from '@/lib/player/vtt';
import type { QuizManifest, SceneManifest, SceneManifestEntry } from '@/lib/types';
import NowPlayingStrip from './NowPlayingStrip';
import QuizCheckpointCard from './QuizCheckpointCard';
import QuizReviewDeck from './QuizReviewDeck';
import RailTabs from './RailTabs';
import { useQuizSession } from './useQuizSession';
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
  'relative overflow-hidden rounded-xl border border-line bg-surface p-4 pl-5 sm:p-6 sm:pl-8 lg:left-1/2 lg:w-[min(72rem,calc(100vw_-_4rem))] lg:-translate-x-1/2';
const PLAYER_GRID_CLASS = 'mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]';
// Same border/padding geometry as PLAYER_SECTION_CLASS, minus the lg breakout —
// the fallback branch has no rail to make room for.
const FALLBACK_SECTION_CLASS =
  'relative overflow-hidden rounded-xl border border-line bg-surface p-4 pl-5 sm:p-6 sm:pl-8';
// The rail is a column now, not a single card: the summary block sits above the
// tabs card, and the checkpoint card replaces both while it is up.
const RAIL_COLUMN_CLASS = 'flex min-w-0 flex-col';
// Shared by the loading and loaded branches for the same reason as the classes
// above: the skeleton has to sit at the summary block's exact box, or the rail
// card jumps when the manifest lands.
const RAIL_SUMMARY_CLASS = 'mb-3 border-b border-line pb-3';

/** The breakpoint at which the grid gains its side-by-side rail column (Tailwind `lg`). */
const LG_QUERY = '(min-width: 1024px)';

// Module scope, so the identities are stable and the subscription is set up once.
const subscribeLg = (onChange: () => void) => {
  const mql = window.matchMedia(LG_QUERY);
  mql.addEventListener('change', onChange);
  return () => mql.removeEventListener('change', onChange);
};
const getLgSnapshot = () => window.matchMedia(LG_QUERY).matches;
// There is no viewport during SSR and guessing one would mean a hydration
// mismatch, so the server (and the hydrating client render) says `false` — the
// mobile slot — and React re-renders with the real answer immediately after.
const getLgServerSnapshot = () => false;

/**
 * True once the viewport is at least Tailwind's `lg`. `useSyncExternalStore`
 * rather than useState + effect: matchMedia *is* an external store, and reading
 * it through the store API is what keeps the server and client renders honest
 * about each other (the useState version also trips react-hooks/set-state-in-effect
 * on its initial read). Lives here rather than in useQuizSession because it is a
 * fact about the layout, not about the quiz: the session decides *whether* a
 * checkpoint is up, this decides *where* it goes.
 */
function useIsLgViewport(): boolean {
  return useSyncExternalStore(subscribeLg, getLgSnapshot, getLgServerSnapshot);
}

/**
 * `null` = still loading (when `scenesUrl` is set) or never requested (when it is
 * not — the fetch effect bails, so `null` is terminal); `'error'` = unusable manifest.
 */
type ManifestState = SceneManifest | null | 'error';

/**
 * Structural validation of a fetched scenes.json. Anything unexpected falls back
 * to the plain-video experience rather than rendering a half-broken player.
 */
export function isSceneManifest(value: unknown): value is SceneManifest {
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
  /** Active-recall quiz; null for jobs rendered before it existed. */
  quizUrl?: string | null;
  /** Target word count for the completed-state summary; rendered by the rail summary block. */
  targetWords?: number | null;
  /** Rationale for the target word count; the summary block's "Why this length" disclosure. */
  targetRationale?: string | null;
  /** Formatted "Ready · rendered in Xm Ys" line; rendered by the rail summary block. */
  readySummary?: string | null;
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
  quizUrl = null,
  targetWords = null,
  targetRationale = null,
  readySummary = null,
  indexTab,
}: StudyPlayerProps) {
  const [manifest, setManifest] = useState<ManifestState>(null);
  /** Fetched quiz manifest, or null for "no quiz" — including every failure mode (see the fetch below). */
  const [fetchedQuiz, setFetchedQuiz] = useState<QuizManifest | null>(null);
  /** Blob URL for the WebVTT captions; set once the manifest they serialize lands. */
  const [tracksUrl, setTracksUrl] = useState<string | null>(null);
  const [trackedSceneIndex, setTrackedSceneIndex] = useState(-1);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // A seek requested before metadata arrived, re-applied on loadedmetadata.
  const pendingSeekRef = useRef<number | null>(null);
  // Which slot a checkpoint card fires into — see the two slots below.
  const isLgViewport = useIsLgViewport();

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
    // Owned by this effect run so the cleanup revokes exactly what it created.
    let objectUrl: string | null = null;
    fetch(scenesUrl)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: unknown) => {
        if (cancelled) return;
        if (!isSceneManifest(data)) {
          setManifest('error');
          return;
        }
        setManifest(data);
        // Captions are a pure serialization of the manifest the rail already
        // renders — no extra fetch, no pipeline change. Built here, in the
        // callback that receives the manifest, rather than in an effect keyed
        // on it: creation and revocation then share one owner, and render
        // stays free of the side effect that createObjectURL is.
        objectUrl = URL.createObjectURL(
          new Blob([scenesToVtt(data.scenes)], { type: 'text/vtt' }),
        );
        setTracksUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setManifest('error');
      });
    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        // Cleared with the revoke, not after it: on a scenesUrl change without
        // a remount this runs before the new fetch resolves, so state can never
        // name a URL that has already been revoked.
        setTracksUrl(null);
      }
    };
  }, [scenesUrl]);

  // The quiz is an enhancement, never a requirement: a missing file, a bad
  // status, unparseable JSON or a manifest that fails the guard all land on the
  // same silent `null`. There is no error UI, because there is nothing a
  // student could do about it and the player itself is unaffected.
  useEffect(() => {
    if (!quizUrl) return;
    let cancelled = false;
    fetch(quizUrl)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: unknown) => {
        if (cancelled) return;
        setFetchedQuiz(isQuizManifest(data) ? data : null);
      })
      .catch(() => {
        if (!cancelled) setFetchedQuiz(null);
      });
    return () => {
      cancelled = true;
    };
  }, [quizUrl]);

  // Derived rather than cleared in the effect: with no quizUrl there is nothing
  // to fetch and nothing to reset, and "no URL means no quiz" is a fact about
  // this render, not a state transition to schedule.
  const quiz = quizUrl ? fetchedQuiz : null;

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

  // Taken from the manifest rather than the media element: the scenes tile the
  // whole render, so the last scene's end IS the duration — and it arrives with
  // the same render as `scenes`, so buildCheckpoints never sees a length of 0
  // paired with real scenes (which would keep a final-section checkpoint that
  // the END_GUARD is there to drop).
  const duration = scenes.length > 0 ? scenes[scenes.length - 1].end : 0;

  const quizSession = useQuizSession({ videoRef, scenes, duration, quiz, seek });
  const quizOnTimeUpdate = quizSession.onTimeUpdate;
  // Stable identity, so the deck's section-grouping memo actually holds across
  // the re-render every scene boundary causes.
  const quizQuestions = useMemo(() => quiz?.questions ?? [], [quiz]);

  const reopenDeckRef = useRef<HTMLButtonElement>(null);
  // Armed only by the deck's Close button. Closing via "Review this part" resumes
  // playback instead, and yanking focus down to a button then would be a
  // non-sequitur — the student asked to re-watch, not to press something.
  const restoreReopenFocusRef = useRef(false);
  const closeDeck = quizSession.closeDeck;
  const handleCloseDeck = useCallback(() => {
    restoreReopenFocusRef.current = true;
    closeDeck();
  }, [closeDeck]);

  // Closing unmounts the deck (and the ✕ that was focused), dropping focus to
  // <body>, from which Tab would restart at the top of the document. Same guard
  // as JobCard's delete-confirm restore: only claim focus if nothing else took it.
  useEffect(() => {
    if (quizSession.deckOpen || !restoreReopenFocusRef.current) return;
    restoreReopenFocusRef.current = false;
    const el = document.activeElement;
    if (!el || el === document.body) reopenDeckRef.current?.focus();
  }, [quizSession.deckOpen]);

  // currentTime is never state: each timeupdate only pushes the derived scene
  // index, and React bails out of re-rendering when it is unchanged.
  const handleTimeUpdate = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    setTrackedSceneIndex(findActiveSceneIndex(v.currentTime, scenes));
    quizOnTimeUpdate(v.currentTime);
  }, [scenes, quizOnTimeUpdate]);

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

  const downloads = (
    <div className="mt-4 flex flex-wrap gap-3">
      <a
        href={outputUrl}
        download
        className="whitespace-nowrap rounded-xl bg-accent px-5 py-3 text-sm font-medium text-bg [transition-property:color,background-color,border-color] hover:bg-ink"
      >
        Download video
      </a>
      {qaDigestUrl && (
        <a
          href={qaDigestUrl}
          download
          className="whitespace-nowrap rounded-xl border border-line px-5 py-3 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent"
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
        {/* The keys below are load-bearing, not decoration. This branch has one
            extra child (the sr-only status) ahead of the three it shares with
            the loaded branch, so index-based reconciliation would line the grid
            <div> up against the accent spine, tear the subtree down, and remount
            the <video> — losing playback started during loading. Matching keys
            pin each shared child to its counterpart regardless of position. */}
        <Fragment key="index-tab">{indexTab}</Fragment>
        <span key="spine" aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
        <div key="grid" className={PLAYER_GRID_CLASS}>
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
          <div className={RAIL_COLUMN_CLASS}>
            {/* Stand-in for the summary block, at its exact box: two text-sm
                lines (h-5 each, the line box they occupy) and the disclosure's
                44px hit row. Unconditional, unlike the block itself, which needs
                summary data to render — a job with none gets 100px of skeleton
                that resolves to nothing. Same accepted posture as the rest of
                this branch: mirroring the common case beats a second fetch to
                find out which case this is. */}
            <div className={RAIL_SUMMARY_CLASS}>
              <Skeleton className="h-5 w-48" />
              <Skeleton className="mt-1 h-5 w-44" />
              <div className="flex min-h-11 items-center">
                <Skeleton className="h-4 w-28" />
              </div>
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
        </div>
      </section>
    );
  }

  // Fallback: no manifest requested (old jobs without scenes.json) or an
  // unusable one — the exact pre-player experience.
  if (!manifest || manifest === 'error') {
    return (
      <section className={FALLBACK_SECTION_CLASS}>
        {indexTab}
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
        <VideoStage
          src={outputUrl}
          videoRef={videoRef}
          onTimeUpdate={handleTimeUpdate}
          onLoadedMetadata={handleLoadedMetadata}
        />
        {/* Without this the rail's absence reads as a broken page next to a
            newer job that has one. */}
        <p className="mt-3 text-sm text-muted">
          Chapters and transcript aren&rsquo;t available for this review.
        </p>
        {downloads}
      </section>
    );
  }

  const activeScene = activeSceneIndex >= 0 ? scenes[activeSceneIndex] : null;

  // The completed-state summary, relocated out of the page's "Targeted" card
  // and into the rail (Command Rail, v10.1). No index tab and no border box on
  // purpose: it is a caption for the rail under it, not another card in the
  // page's numbered stack.
  const summaryBlock =
    targetWords != null || readySummary || targetRationale ? (
      <div className={RAIL_SUMMARY_CLASS}>
        <h3 className="sr-only">Review summary</h3>
        {targetWords != null && (
          <p className="text-sm text-ink">
            ~{estimateMinutes(targetWords)} min target · {targetWords.toLocaleString()} words
          </p>
        )}
        {readySummary && <p className="mt-1 text-sm text-muted">{readySummary}</p>}
        {targetRationale && (
          <details className="group">
            {/* min-h-11 is the touch target, not decoration: the row is a 20px
                label and the padding around it is the rest of the 44px. */}
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-sm text-muted [transition-property:color] hover:text-ink [&::-webkit-details-marker]:hidden">
              Why this length
              <svg
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </summary>
            <p className="pb-1 font-display text-sm italic text-muted">“{targetRationale}”</p>
          </details>
        )}
      </div>
    ) : null;

  // One card, two possible slots. Built once so the two can never drift on
  // props, and rendered in exactly one of them at a time.
  const checkpointCard = quizSession.active ? (
    <QuizCheckpointCard
      checkpoint={quizSession.active}
      questions={quizQuestions}
      answers={quizSession.answers}
      onAnswer={quizSession.answer}
      onContinue={quizSession.continuePlayback}
      onReviewPart={quizSession.reviewPart}
      step={quizSession.checkpointStep}
      onAdvance={quizSession.advanceStep}
    />
  ) : null;
  // At lg the card takes the rail: the video is beside the rail there, so it
  // stays put and fully visible while the question is answered — nothing
  // scrolls, nothing shrinks. Below lg the rail is stacked under the video
  // anyway, so putting the card there would only push it further down the page;
  // it keeps its original slot directly under the video instead.
  const checkpointInRail = quizSession.active != null && isLgViewport;

  return (
    // At lg the player breaks out of the page's max-w-3xl column so the video
    // still reads large next to the 340px rail; it stays centered on the column.
    <section className={PLAYER_SECTION_CLASS}>
      {/* Keys must match the loading branch's — see the note there. */}
      <Fragment key="index-tab">{indexTab}</Fragment>
      <span key="spine" aria-hidden="true" className="absolute inset-y-0 left-0 w-2 bg-accent" />
      {/* mt-6 clears the absolute index tab, same idiom as the upload card. */}
      <div key="grid" className={PLAYER_GRID_CLASS}>
        <div className="min-w-0">
          <VideoStage
            src={outputUrl}
            videoRef={videoRef}
            onTimeUpdate={handleTimeUpdate}
            onLoadedMetadata={handleLoadedMetadata}
            onEnded={quizSession.onEnded}
            tracksUrl={tracksUrl}
          />
          {/* Immediately after VideoStage and unkeyed, like its siblings: the
              <video> has to stay child 0 of this div in every branch and state,
              and keying only some of these children would break the index match
              with the loading branch and remount the media element.

              The next three expressions are one slot: the checkpoint card, the
              end-of-video review deck, and the deck's reopen affordance are
              mutually exclusive by construction, and each stays its own direct
              child (rendering `false`/`null` when it is not the one showing) so
              the sibling indices below never shift. That is why the first one
              stays here even at lg, where the card fires in the rail instead:
              the expression holds its position and renders nothing. */}
          {!checkpointInRail && checkpointCard}
          {!quizSession.active && quizSession.deckOpen && (
            <QuizReviewDeck
              questions={quizQuestions}
              deckAnswers={quizSession.deckAnswers}
              playbackStatus={quizSession.playbackStatus}
              playbackSummary={quizSession.playbackSummary}
              onAnswer={quizSession.answerInDeck}
              onClose={handleCloseDeck}
              onReviewPart={quizSession.reviewPart}
            />
          )}
          {!quizSession.active &&
            !quizSession.deckOpen &&
            quizSession.ended &&
            quizQuestions.length > 0 && (
              <button
                ref={reopenDeckRef}
                type="button"
                onClick={quizSession.openDeck}
                className="mt-4 inline-flex min-h-11 items-center rounded-xl border border-line px-5 text-sm font-medium text-ink [transition-property:color,background-color,border-color] hover:border-accent"
              >
                Reopen quiz review
              </button>
            )}
          {activeScene && <NowPlayingStrip scene={activeScene} total={scenes.length} />}
          {downloads}
        </div>
        <div className={RAIL_COLUMN_CLASS}>
          {/* The checkpoint owns the whole rail while it is up — summary and
              tabs come back on continue/skip/review. It is a modal-ish
              interruption without being a modal, so taking the column it fires
              into is the honest version of that; the swap is instant, and the
              video (the thing being interrupted) never moves.

              The rail body is hidden, not unmounted, while the card is up:
              unmounting would destroy RailTabs' selected tab and any typed
              search query along with it. `hidden` removes the subtree from
              layout and the accessibility tree (and from focus) while
              preserving its React state, so continuing (or skipping/reviewing)
              back out of the checkpoint returns the student to exactly the tab
              and query they left. The summary block sits inside the same
              wrapper so the whole rail body hides as one unit. */}
          {checkpointInRail && checkpointCard}
          <div hidden={checkpointInRail} className="min-w-0">
            {summaryBlock}
            <RailTabs scenes={scenes} activeSceneIndex={activeSceneIndex} onSeek={seek} />
          </div>
        </div>
      </div>
    </section>
  );
}
