'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import { buildCheckpoints, detectCheckpoint, type QuizCheckpoint } from '@/lib/player/quiz';
import type { QuizManifest, SceneManifestEntry } from '@/lib/types';

/** One recorded response. `chosen` is an index into the question's choices. */
export interface QuizAnswer {
  chosen: number;
  correct: boolean;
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

export interface QuizSession {
  /** The checkpoint whose card is on screen, or null. */
  active: QuizCheckpoint | null;
  /** Keyed by index into `quiz.questions`. First answer wins. */
  answers: Map<number, QuizAnswer>;
  onTimeUpdate: (t: number) => void;
  answer: (questionIndex: number, choiceIndex: number) => void;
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
  const [answers, setAnswers] = useState<Map<number, QuizAnswer>>(() => new Map());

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

  const setActiveCheckpoint = useCallback((checkpoint: QuizCheckpoint | null) => {
    activeRef.current = checkpoint;
    setActive(checkpoint);
  }, []);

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
      setAnswers((prev) => {
        // First answer wins — the card disables its choices after one, and this
        // makes that a rule of the session rather than a rule of the markup.
        if (prev.has(questionIndex)) return prev;
        const next = new Map(prev);
        next.set(questionIndex, {
          chosen: choiceIndex,
          correct: choiceIndex === question.correctIndex,
        });
        return next;
      });
    },
    [quiz],
  );

  // Also the Skip path: the checkpoint is already in the fired set, so leaving
  // it unanswered costs the question, not the rest of the video.
  const continuePlayback = useCallback(() => {
    setActiveCheckpoint(null);
    videoRef.current?.play().catch(() => {});
  }, [setActiveCheckpoint, videoRef]);

  const reviewPart = useCallback(
    (questionIndex: number) => {
      setActiveCheckpoint(null);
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

  return { active, answers, onTimeUpdate, answer, continuePlayback, reviewPart };
}
