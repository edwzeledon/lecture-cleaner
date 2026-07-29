// Pure helpers for the active-recall quiz engine. No React, no fs — operate only
// on an already-loaded QuizManifest and SceneManifest data (see scenes.ts for the
// house style this module follows).

import type { QuizManifest, QuizQuestion, SceneManifestEntry } from '@/lib/types';
import { groupBySection } from './scenes';

/** Max seconds between consecutive timeupdate samples that still counts as natural playback.
 *  Natural samples arrive ~4x/sec (≤ ~0.5s even at 2x rate); anything larger is a seek/scrub. */
export const NATURAL_DELTA_MAX = 2;

/** Checkpoints this close to the video end (seconds) are dropped — the end-screen review deck covers them. */
export const END_GUARD = 0.5;

/**
 * Structural validation of a fetched quiz.json. Mirrors isSceneManifest's posture
 * in StudyPlayer.tsx: anything unexpected falls back to no quiz features rather
 * than rendering a half-broken checkpoint.
 */
export function isQuizManifest(value: unknown): value is QuizManifest {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  if (m.version !== 1 || typeof m.jobId !== 'string' || !Array.isArray(m.questions)) return false;
  return m.questions.every((raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) return false;
    const q = raw as Record<string, unknown>;
    return (
      typeof q.sectionTitle === 'string' &&
      Number.isInteger(q.sceneIndex) &&
      (q.sceneIndex as number) >= 0 &&
      typeof q.question === 'string' &&
      Array.isArray(q.choices) &&
      q.choices.length === 4 &&
      q.choices.every((c: unknown) => typeof c === 'string') &&
      Number.isInteger(q.correctIndex) &&
      (q.correctIndex as number) >= 0 &&
      (q.correctIndex as number) <= 3 &&
      typeof q.explanation === 'string'
    );
  });
}

export interface QuizCheckpoint {
  sectionTitle: string;
  /** End of the section's last scene — unique per checkpoint; the fired-set key. */
  time: number;
  /** Indices into QuizManifest.questions, in ascending order. */
  questionIndices: number[];
}

/**
 * One checkpoint per contiguous section group (see groupBySection) that has >=1
 * question, at time = the group's last scene's `end`. Groups without questions
 * produce nothing. Checkpoints within END_GUARD of `duration` are dropped —
 * the end-screen review deck covers those questions instead. Sorted by time
 * ascending.
 *
 * When the same sectionTitle labels two non-contiguous groups (legacy manifests
 * aren't validated for contiguity client-side), every question matching that
 * title attaches to the FIRST such group only; later same-title groups are
 * left with nothing and are skipped if they'd otherwise be empty.
 */
export function buildCheckpoints(
  scenes: SceneManifestEntry[],
  questions: QuizQuestion[],
  duration: number
): QuizCheckpoint[] {
  const groups = groupBySection(scenes);

  // First group index for each sectionTitle, in chronological order.
  const firstGroupIndexForTitle = new Map<string, number>();
  groups.forEach((group, i) => {
    if (!firstGroupIndexForTitle.has(group.sectionTitle)) {
      firstGroupIndexForTitle.set(group.sectionTitle, i);
    }
  });

  // Assign each question to its title's first group only.
  const questionIndicesByGroupIndex = new Map<number, number[]>();
  questions.forEach((question, questionIndex) => {
    const groupIndex = firstGroupIndexForTitle.get(question.sectionTitle);
    if (groupIndex === undefined) return;
    const existing = questionIndicesByGroupIndex.get(groupIndex);
    if (existing) {
      existing.push(questionIndex);
    } else {
      questionIndicesByGroupIndex.set(groupIndex, [questionIndex]);
    }
  });

  const checkpoints: QuizCheckpoint[] = [];
  groups.forEach((group, i) => {
    const questionIndices = questionIndicesByGroupIndex.get(i);
    if (!questionIndices || questionIndices.length === 0) return;

    const time = group.scenes[group.scenes.length - 1].end;
    if (time >= duration - END_GUARD) return;

    checkpoints.push({ sectionTitle: group.sectionTitle, time, questionIndices });
  });

  return checkpoints.sort((a, b) => a.time - b.time);
}

/**
 * The earliest unfired checkpoint crossed by NATURAL playback between two
 * consecutive timeupdate samples, else null. The half-open interval
 * (prevTime < cp.time <= currentTime) prevents double-fire across adjacent
 * samples. Seeking past a checkpoint does NOT consume it — the fired set
 * records actual fires only; callers add to it on fire.
 */
export function detectCheckpoint(
  prevTime: number,
  currentTime: number,
  checkpoints: QuizCheckpoint[],
  fired: ReadonlySet<number>
): QuizCheckpoint | null {
  if (currentTime <= prevTime) return null; // backward seek / no progress
  if (currentTime - prevTime > NATURAL_DELTA_MAX) return null; // forward seek/scrub

  let earliest: QuizCheckpoint | null = null;
  for (const checkpoint of checkpoints) {
    if (checkpoint.time <= prevTime || checkpoint.time > currentTime) continue;
    if (fired.has(checkpoint.time)) continue;
    if (earliest === null || checkpoint.time < earliest.time) earliest = checkpoint;
  }
  return earliest;
}

/**
 * Groups question indices by sectionTitle preserving first-appearance section
 * order, for the end-screen review deck. Unlike groupBySection, a title that
 * reappears merges into its first group rather than starting a new one — the
 * review deck wants one section heading per title, not one per scene-contiguous
 * run.
 */
export function groupQuestionsBySection(
  questions: QuizQuestion[]
): { sectionTitle: string; questionIndices: number[] }[] {
  const order: string[] = [];
  const indicesByTitle = new Map<string, number[]>();

  questions.forEach((question, index) => {
    let indices = indicesByTitle.get(question.sectionTitle);
    if (!indices) {
      indices = [];
      indicesByTitle.set(question.sectionTitle, indices);
      order.push(question.sectionTitle);
    }
    indices.push(index);
  });

  return order.map((sectionTitle) => ({
    sectionTitle,
    questionIndices: indicesByTitle.get(sectionTitle)!,
  }));
}
