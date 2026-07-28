// WebVTT serialization for the Interactive Study Player's caption track. Pure —
// no React, no fs, no DOM: it turns an already-loaded SceneManifest's scenes
// into the caption file the <video> already has all the data for.

import type { SceneManifestEntry } from '@/lib/types';

/** Minimum cue duration, in seconds, when a scene's end is not past its start. */
const MIN_CUE_SECONDS = 0.5;

/** Formats a time in seconds as WebVTT's `HH:MM:SS.mmm`. Negative times clamp to 0. */
function formatCueTime(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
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
 * Makes narration safe as WebVTT cue payload. Two structural hazards, no more:
 * a literal `-->` would read as a timing line, and any newline could open a
 * blank line that terminates the cue early. `&`/`<` need no escaping — the VTT
 * text parser treats unrecognized markup as literal text, and mangling them
 * would corrupt narration that legitimately contains them.
 */
function toCueText(narration: string): string {
  return narration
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
    const start = Math.max(0, scene.start);
    const end = scene.end > start ? scene.end : start + MIN_CUE_SECONDS;
    out += `${formatCueTime(start)} --> ${formatCueTime(end)}\n${text}\n\n`;
  }

  return out;
}
