'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import { buildCheckpoints, detectCheckpoint, type QuizCheckpoint } from '@/lib/player/quiz';
import type { QuizManifest, SceneManifestEntry } from '@/lib/types';

/** One recorded response. `chosen` is an index into the question's choices. */
export interface QuizAnswer {
  chosen: number;
  correct: boolean;
}

/**
 * First answer wins — the surfaces disable their choices after one, and this
 * makes that a rule of the session rather than a rule of the markup. Shared by
 * the playback map and the deck map so the two can never diverge on the rule.
 */
function recordAnswer(
  prev: Map<number, QuizAnswer>,
  questionIndex: number,
  choiceIndex: number,
  correctIndex: number,
): Map<number, QuizAnswer> {
  if (prev.has(questionIndex)) return prev;
  const next = new Map(prev);
  next.set(questionIndex, { chosen: choiceIndex, correct: choiceIndex === correctIndex });
  return next;
}

interface UseQuizSessionArgs {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /** `[]` until the scene manifest lands. */
  scenes: SceneManifestEntry[];
  /** `0` until the scene manifest lands — which drops every checkpoint, so nothing can fire early. */
  duration: number;
  quiz: QuizManifest | null;
  /** StudyPlayer's seek — already nudges past the boundary and resumes playback. */
  seek: (t: number) => void;
}

/** How a question went on its one playback attempt — the review deck's badges. */
export type PlaybackStatus = 'correct' | 'missed' | 'unanswered';

export interface QuizSession {
  /** The checkpoint whose card is on screen, or null. */
  active: QuizCheckpoint | null;
  /**
   * Which of the active checkpoint's questions is showing, as an index into
   * `active.questionIndices`. Lives here rather than in the card so that
   * remounting the card across the two-slot layout (a viewport crossing the
   * lg boundary) does not reset it — the card is just a renderer of whatever
   * question the session says is current.
   */
  checkpointStep: number;
  /** Advance to the next question within the active checkpoint. */
  advanceStep: () => void;
  /** Keyed by index into `quiz.questions`. First answer wins. */
  answers: Map<number, QuizAnswer>;
  /** The video has played to its natural end at least once. */
  ended: boolean;
  /** The end-of-video review deck is on screen. */
  deckOpen: boolean;
  /** Re-answers made inside the deck. Separate map: playback results are the record. */
  deckAnswers: Map<number, QuizAnswer>;
  /** Playback outcome per question index, for the deck's badges. */
  playbackStatus: (questionIndex: number) => PlaybackStatus;
  /** Header summary counts, over the playback answers only. */
  playbackSummary: { answered: number; correct: number };
  onTimeUpdate: (t: number) => void;
  onEnded: () => void;
  answer: (questionIndex: number, choiceIndex: number) => void;
  answerInDeck: (questionIndex: number, choiceIndex: number) => void;
  openDeck: () => void;
  closeDeck: () => void;
  continuePlayback: () => void;
  reviewPart: (questionIndex: number) => void;
}

/**
 * Glue between the video element and the pure checkpoint helpers in
 * `lib/player/quiz`. Owns no decision logic of its own: it samples timeupdate,
 * asks `detectCheckpoint` whether the gap crossed an unfired checkpoint, and
 * pauses when it did. Everything here is per-page-load — nothing is persisted,
 * so a reload gives a clean run.
 */
export function useQuizSession({
  videoRef,
  scenes,
  duration,
  quiz,
  seek,
}: UseQuizSessionArgs): QuizSession {
  const [active, setActive] = useState<QuizCheckpoint | null>(null);
  const [checkpointStep, setCheckpointStep] = useState(0);
  const [answers, setAnswers] = useState<Map<number, QuizAnswer>>(() => new Map());
  const [ended, setEnded] = useState(false);
  const [deckOpen, setDeckOpen] = useState(false);
  const [deckAnswers, setDeckAnswers] = useState<Map<number, QuizAnswer>>(() => new Map());

  // The previous timeupdate sample. detectCheckpoint reads the gap between two
  // consecutive samples to tell natural playback from a seek, so this is the
  // one piece of state that must never lag a render behind — hence a ref.
  const lastTimeRef = useRef(0);
  // Checkpoint times that have actually fired. Seeking past a checkpoint does
  // not add to this set (see detectCheckpoint), so a skipped section still
  // stops the next time it is played through.
  const firedRef = useRef<Set<number>>(new Set());
  // Mirrors `active` for the timeupdate handler, which must see the current
  // value without being re-created (and re-rendering the memoized VideoStage)
  // every time a card opens or closes.
  const activeRef = useRef<QuizCheckpoint | null>(null);

  const checkpoints = useMemo(
    () => (quiz && scenes.length > 0 ? buildCheckpoints(scenes, quiz.questions, duration) : []),
    [quiz, scenes, duration],
  );

  // Every call here is a transition: a new checkpoint firing, or the active one
  // clearing (Continue, Skip, Escape, reviewPart, or the video ending). A fresh
  // fire never follows another fire without a clear in between, so resetting on
  // every call — rather than only on the fire branch — is equivalent and cheaper
  // to keep in one place.
  const setActiveCheckpoint = useCallback((checkpoint: QuizCheckpoint | null) => {
    activeRef.current = checkpoint;
    setActive(checkpoint);
    setCheckpointStep(0);
  }, []);

  const advanceStep = useCallback(() => setCheckpointStep((s) => s + 1), []);

  const onTimeUpdate = useCallback(
    (t: number) => {
      // A card is already up: keep the sample fresh (the user can still scrub
      // with the native controls) but run no detection — one checkpoint at a time.
      if (activeRef.current) {
        lastTimeRef.current = t;
        return;
      }
      const hit = detectCheckpoint(lastTimeRef.current, t, checkpoints, firedRef.current);
      lastTimeRef.current = t;
      if (!hit) return;
      // Consumed on fire, before the pause: the pause itself can emit one more
      // timeupdate, and the fired set is what keeps that from re-opening the card.
      firedRef.current.add(hit.time);
      setActiveCheckpoint(hit);
      videoRef.current?.pause();
    },
    [checkpoints, setActiveCheckpoint, videoRef],
  );

  const answer = useCallback(
    (questionIndex: number, choiceIndex: number) => {
      const question = quiz?.questions[questionIndex];
      if (!question) return;
      setAnswers((prev) => recordAnswer(prev, questionIndex, choiceIndex, question.correctIndex));
    },
    [quiz],
  );

  // The deck's own map. Kept apart from `answers` so a re-answer at the end of
  // the video can never rewrite what happened during playback — the badges are
  // a record of the run, not a running score.
  const answerInDeck = useCallback(
    (questionIndex: number, choiceIndex: number) => {
      const question = quiz?.questions[questionIndex];
      if (!question) return;
      setDeckAnswers((prev) =>
        recordAnswer(prev, questionIndex, choiceIndex, question.correctIndex),
      );
    },
    [quiz],
  );

  const playbackStatus = useCallback(
    (questionIndex: number): PlaybackStatus => {
      const recorded = answers.get(questionIndex);
      if (!recorded) return 'unanswered';
      return recorded.correct ? 'correct' : 'missed';
    },
    [answers],
  );

  const playbackSummary = useMemo(() => {
    let correct = 0;
    answers.forEach((recorded) => {
      if (recorded.correct) correct += 1;
    });
    return { answered: answers.size, correct };
  }, [answers]);

  const openDeck = useCallback(() => setDeckOpen(true), []);
  const closeDeck = useCallback(() => setDeckOpen(false), []);

  // Driven by the media element's own `ended` event, so this is playback
  // genuinely reaching the end rather than anything the page inferred from a
  // timeupdate. Defensive clear: a checkpoint card can still be up here (the
  // native controls stay live behind it, so the video can be scrubbed to the end
  // and resumed while it shows), and the slot holds one surface at a time.
  const onEnded = useCallback(() => {
    setEnded(true);
    if (!quiz || quiz.questions.length === 0) return;
    setActiveCheckpoint(null);
    setDeckOpen(true);
  }, [quiz, setActiveCheckpoint]);

  // Also the Skip path: the checkpoint is already in the fired set, so leaving
  // it unanswered costs the question, not the rest of the video.
  const continuePlayback = useCallback(() => {
    setActiveCheckpoint(null);
    videoRef.current?.play().catch(() => {});
  }, [setActiveCheckpoint, videoRef]);

  // Shared by the card and the deck. Closing the deck unconditionally is what
  // makes it work from there: the seek resumes playback, and a deck covering the
  // section the student just asked to re-watch would be the wrong answer.
  const reviewPart = useCallback(
    (questionIndex: number) => {
      setActiveCheckpoint(null);
      setDeckOpen(false);
      const question = quiz?.questions[questionIndex];
      const scene = question ? scenes[question.sceneIndex] : undefined;
      // A quiz.json can name a sceneIndex this manifest doesn't have; the card
      // only offers this action after a wrong answer, so failing silently here
      // would strand the video paused. Resume from where we are instead.
      if (!scene) {
        videoRef.current?.play().catch(() => {});
        return;
      }
      seek(scene.start);
    },
    [quiz, scenes, seek, setActiveCheckpoint, videoRef],
  );

  return {
    active,
    checkpointStep,
    advanceStep,
    answers,
    ended,
    deckOpen,
    deckAnswers,
    playbackStatus,
    playbackSummary,
    onTimeUpdate,
    onEnded,
    answer,
    answerInDeck,
    openDeck,
    closeDeck,
    continuePlayback,
    reviewPart,
  };
}
