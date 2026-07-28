// WebVTT serialization for the Interactive Study Player's caption track. Pure —
// no React, no fs, no DOM: it turns an already-loaded SceneManifest's scenes
// into the caption file the <video> already has all the data for.

import type { SceneManifestEntry } from '@/lib/types';

/** Minimum cue duration, in ms, when a scene's end is not past its start. */
const MIN_CUE_MS = 500;

/** Formats a whole-millisecond time as WebVTT's `HH:MM:SS.mmm`. */
function formatCueTime(totalMs: number): string {
  const ms = totalMs % 1000;
  const totalSeconds = (totalMs - ms) / 1000;
  const s = totalSeconds % 60;
  const totalMinutes = (totalSeconds - s) / 60;
  const m = totalMinutes % 60;
  const h = (totalMinutes - m) / 60;
  const pad = (n: number, width: number) => String(n).padStart(width, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(ms, 3)}`;
}

/**
 * Makes narration safe as WebVTT cue payload. Four hazards:
 *
 * - `<` opens a cue-text tag. It is NOT rendered literally: Chromium's
 *   tokenizer consumes from a bare `<` to the end of the cue and discards it,
 *   so "If x < y then swap" reaches the viewer as "If x ". Escaped to `&lt;`.
 * - `&` opens an entity reference, so it must be escaped FIRST — otherwise the
 *   `&` introduced by the `<` escape is escaped again into `&amp;lt;`.
 * - `-->` would read as a timing line and truncate the file there.
 * - Any newline can open the blank line that terminates a cue early.
 */
function toCueText(narration: string): string {
  return narration
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/-->/g, '→')
    .replace(/\s*[\r\n]+\s*/g, ' ')
    .trim();
}

/**
 * Serializes scene narration into a WebVTT caption track: one cue per scene,
 * in array order, spanning that scene's `start`–`end`. Scenes with no narration
 * are skipped (a cue with empty payload is invalid), and a cue whose end does
 * not sit past its start is stretched to `MIN_CUE_SECONDS` so it is displayable.
 * An empty manifest still yields a valid (cue-less) file.
 */
export function scenesToVtt(scenes: SceneManifestEntry[]): string {
  let out = 'WEBVTT\n\n';

  for (const scene of scenes) {
    const text = toCueText(scene.narration);
    if (text === '') continue;
    // Round to whole ms BEFORE comparing: the emitted timestamps are
    // millisecond-resolution, so two floats that differ (1.9996 vs 2.0) can
    // still land on the same ms and would otherwise emit a zero-length cue.
    const startMs = Math.max(0, Math.round(scene.start * 1000));
    const rawEndMs = Math.round(scene.end * 1000);
    const endMs = rawEndMs > startMs ? rawEndMs : startMs + MIN_CUE_MS;
    out += `${formatCueTime(startMs)} --> ${formatCueTime(endMs)}\n${text}\n\n`;
  }

  return out;
}
