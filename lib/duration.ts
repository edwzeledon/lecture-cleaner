/** Measured edge-tts speaking rate midpoint (observed 102-132 wpm across runs). */
export const SPOKEN_WPM = 115;

/** Human-readable duration estimate used in warnings and UI copy. */
export function estimateMinutes(words: number): number {
  return Math.round(words / SPOKEN_WPM);
}
