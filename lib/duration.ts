/**
 * Measured edge-tts speaking rate across 15 rendered jobs (mean 128.3 wpm — see `npm run wpm:report`).
 * The report measures rendered duration, so future recalibrations absorb lead-in silence automatically.
 */
export const SPOKEN_WPM = 128;

/** Human-readable duration estimate used in warnings and UI copy. */
export function estimateMinutes(words: number): number {
  return Math.round(words / SPOKEN_WPM);
}
