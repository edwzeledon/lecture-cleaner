import type { OperationContext } from '@/lib/processing/operation';

export interface TtsEngine {
  readonly name: string;
  /**
   * Complete, stable identity of the engine, voice, and synthesis settings used
   * for artifact reuse. Engines with configurable voices or settings must supply
   * this key and change it whenever those settings change synthesis output.
   * If omitted, `name` is used; that fallback is valid only when the engine name
   * fully identifies its synthesis output for a given input text.
   */
  readonly cacheKey?: string;
  /** Synthesize `text` to an audio file at `outputPath` (mp3). Throws on failure. */
  synthesize(text: string, outputPath: string, context?: OperationContext): Promise<void>;
}
