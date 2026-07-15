export interface TtsEngine {
  readonly name: string;
  /** Synthesize `text` to an audio file at `outputPath` (mp3). Throws on failure. */
  synthesize(text: string, outputPath: string): Promise<void>;
}
