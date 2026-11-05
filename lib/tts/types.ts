export interface TtsEngine {
  readonly name: string;
  /** Stable identity of engine, voice and synthesis settings used for artifact reuse. */
  readonly cacheKey?: string;
  /** Synthesize `text` to an audio file at `outputPath` (mp3). Throws on failure. */
  synthesize(text: string, outputPath: string): Promise<void>;
}
