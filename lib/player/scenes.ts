// Pure helpers for the Interactive Study Player. No React, no fs — operate only
// on an already-loaded SceneManifest's scenes array.

import type { SceneManifestEntry } from '@/lib/types';

export interface SceneGroup {
  sectionTitle: string;
  scenes: SceneManifestEntry[];
}

export interface SceneSearchResult {
  scene: SceneManifestEntry;
  before: string;
  match: string;
  after: string;
}

/** Total snippet length (before + match + after) that searchScenes aims for. */
const SNIPPET_TOTAL_CHARS = 80;

/**
 * Finds the index of the scene active at time `t` (start <= t < end).
 * `t` is clamped to the manifest's range: negative times clamp to the first
 * scene, times at or past the end of the last scene clamp to the last scene.
 * Returns -1 when `scenes` is empty.
 */
export function findActiveSceneIndex(t: number, scenes: SceneManifestEntry[]): number {
  if (scenes.length === 0) return -1;

  const clamped = Math.max(t, scenes[0].start);

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    if (clamped >= scene.start && clamped < scene.end) return i;
  }

  // Past the end of the last scene (or exactly at its end) — clamp there.
  return scenes.length - 1;
}

/**
 * Groups scenes into contiguous runs sharing the same sectionTitle, preserving
 * chronological order. If a sectionTitle reappears after a different one, it
 * starts a new group rather than merging with an earlier group of the same title.
 */
export function groupBySection(scenes: SceneManifestEntry[]): SceneGroup[] {
  const groups: SceneGroup[] = [];

  for (const scene of scenes) {
    const current = groups[groups.length - 1];
    if (current && current.sectionTitle === scene.sectionTitle) {
      current.scenes.push(scene);
    } else {
      groups.push({ sectionTitle: scene.sectionTitle, scenes: [scene] });
    }
  }

  return groups;
}

/**
 * Formats a scene time as `m:ss` (or `h:mm:ss` once past an hour) for chapter,
 * transcript and search rows. Negative / non-finite inputs render as `0:00`.
 */
export function formatTimestamp(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const s = String(total % 60).padStart(2, '0');
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Returns the first case-insensitive match of `query` within `text`, or -1. */
function findMatchIndex(text: string, queryLower: string): number {
  return text.toLowerCase().indexOf(queryLower);
}

/** Builds a ~80-char total snippet ({before, match, after}) centered on the match at `index`. */
function buildSnippet(
  text: string,
  index: number,
  matchLength: number,
): { before: string; match: string; after: string } {
  const match = text.slice(index, index + matchLength);
  const contextBudget = Math.max(0, SNIPPET_TOTAL_CHARS - matchLength);
  const half = Math.floor(contextBudget / 2);

  const beforeStart = Math.max(0, index - half);
  const afterEnd = Math.min(text.length, index + matchLength + half);

  const before = text.slice(beforeStart, index);
  const after = text.slice(index + matchLength, afterEnd);

  return { before, match, after };
}

/**
 * Case-insensitive search over narration, then title, then sectionTitle.
 * Returns at most one result per scene (first field with a match wins).
 * Empty or whitespace-only query returns [].
 */
export function searchScenes(query: string, scenes: SceneManifestEntry[]): SceneSearchResult[] {
  const q = query.trim();
  if (!q) return [];

  const queryLower = q.toLowerCase();
  const results: SceneSearchResult[] = [];

  for (const scene of scenes) {
    const fields = [scene.narration, scene.title, scene.sectionTitle];

    for (const field of fields) {
      const index = findMatchIndex(field, queryLower);
      if (index !== -1) {
        const { before, match, after } = buildSnippet(field, index, q.length);
        results.push({ scene, before, match, after });
        break;
      }
    }
  }

  return results;
}
