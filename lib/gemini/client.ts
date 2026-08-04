import { GoogleGenAI, createPartFromUri } from '@google/genai';
import type { File as GeminiFile, Part } from '@google/genai';

/**
 * Provider-neutral JSON generation interface (dependency-injected everywhere;
 * tests use fakes). generateJsonWithDocument sends a PDF alongside the prompt
 * so the model can SEE each page (Gemini Files API).
 */
export interface JsonGenerator {
  generateJson(prompt: string): Promise<unknown>;
  generateJsonWithDocument(prompt: string, pdf: Buffer): Promise<unknown>;
}

/** Provider-neutral image generation interface (dependency-injected like JsonGenerator). */
export interface ImageGenerator {
  generateImage(prompt: string): Promise<Buffer>;
}

export interface GeminiConfig {
  apiKey?: string;
  model?: string;
  imageModel?: string;
  systemInstruction?: string;
  maxRetries?: number;
  retryDelayMs?: number;
}

const DEFAULTS = {
  model: 'gemini-2.5-flash',
  imageModel: 'gemini-2.5-flash-image',
  maxRetries: 5,
  retryDelayMs: 15_000, // tuned for free-tier rate limits
};

/**
 * Thrown when a Gemini error reports a hard (zero-allowance) quota exhaustion
 * rather than a transient rate limit — no retry delay resolves this, so
 * callers (e.g. an analogy-image loop) should stop attempting further calls
 * rather than treat it like an ordinary failure.
 */
export class HardQuotaExhaustedError extends Error {
  readonly code = 'GEMINI_HARD_QUOTA_EXHAUSTED';
  constructor(message: string) {
    super(message);
    this.name = 'HardQuotaExhaustedError';
  }
}

/**
 * True when a Gemini error message reports a zero-allowance quota (a free-tier
 * "limit: 0" bucket) rather than an ordinary transient rate limit — e.g. a
 * temporary per-minute cap with headroom that will clear on retry. Exported
 * pure function so it can be unit-tested against captured error text without
 * a live API call.
 */
export function isHardQuotaExhausted(message: string): boolean {
  return /RESOURCE_EXHAUSTED/.test(message) && /\blimit"?\s*:\s*0\b/.test(message);
}

/** Minimal shape extractImageBytes needs — matches @google/genai's GenerateContentResponse. */
interface ImageResponseLike {
  candidates?: {
    content?: {
      parts?: { inlineData?: { data?: string; mimeType?: string }; text?: string }[];
    };
  }[];
}

/**
 * Pull the first image part's bytes out of a Gemini generateContent response.
 * Exported pure function so it can be unit-tested against faked responses.
 */
export function extractImageBytes(response: ImageResponseLike): Buffer {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const imagePart = parts.find((p) => p.inlineData?.mimeType?.startsWith('image/'));
  if (!imagePart?.inlineData?.data) {
    throw new Error('Gemini response contained no image part');
  }
  return Buffer.from(imagePart.inlineData.data, 'base64');
}

// Files API: how long to wait for an uploaded PDF to leave PROCESSING state.
const FILE_ACTIVE_TIMEOUT_MS = 60_000;
const FILE_POLL_INTERVAL_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Strip markdown fences and parse a model JSON reply. Exported for tests. */
export function extractJson(text: string): unknown {
  let cleaned = text.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new Error(`Model returned invalid JSON: ${cleaned.slice(0, 200)}`);
  }
}

export class GeminiClient implements JsonGenerator, ImageGenerator {
  private ai: GoogleGenAI;
  private model: string;
  private imageModel: string;
  private system?: string;
  private maxRetries: number;
  private retryDelayMs: number;

  // Cache the Files API upload for the deck Buffer passed in this job: the
  // orchestrator calls generateJsonWithDocument multiple times (main, audit,
  // repair) with the SAME Buffer, and one upload must serve all of them. A
  // fresh client per job means no cross-job staleness to worry about.
  private lastUploadBuffer: Buffer | null = null;
  private lastUploadFile: GeminiFile | null = null;

  constructor(config: GeminiConfig = {}) {
    const apiKey = config.apiKey || process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error('GOOGLE_API_KEY is not set');
    this.ai = new GoogleGenAI({ apiKey });
    this.model = config.model || process.env.GEMINI_MODEL || DEFAULTS.model;
    this.imageModel = config.imageModel || process.env.GEMINI_IMAGE_MODEL || DEFAULTS.imageModel;
    this.system = config.systemInstruction;
    this.maxRetries = config.maxRetries ?? DEFAULTS.maxRetries;
    this.retryDelayMs = config.retryDelayMs ?? DEFAULTS.retryDelayMs;
  }

  async generateJson(prompt: string): Promise<unknown> {
    return this.request(prompt);
  }

  async generateJsonWithDocument(prompt: string, pdf: Buffer): Promise<unknown> {
    const file = await this.getOrUploadFile(pdf);
    if (!file.uri || !file.mimeType) {
      throw new Error('Gemini file upload did not return a uri/mimeType');
    }
    const contents: (string | Part)[] = [prompt, createPartFromUri(file.uri, file.mimeType)];
    return this.request(contents);
  }

  async generateImage(prompt: string): Promise<Buffer> {
    return this.withRetry(
      async () => {
        const response = await this.ai.models.generateContent({
          model: this.imageModel,
          contents: prompt,
          config: {
            // gemini-2.5-flash-image (and the wider native image-gen family) reject
            // IMAGE-only responseModalities — TEXT must be requested alongside IMAGE
            // or the call 400s. extractImageBytes already skips text parts to find
            // the image, so no downstream change is needed.
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: '16:9' },
          },
        });
        return extractImageBytes(response);
      },
      // Free-tier quota-zero on an image model never clears on retry — burning
      // the full 5x15s ladder per scene would cost ~5 minutes for nothing.
      { failFastOnHardQuota: true }
    );
  }

  private async getOrUploadFile(pdf: Buffer): Promise<GeminiFile> {
    if (this.lastUploadBuffer === pdf && this.lastUploadFile) {
      return this.lastUploadFile;
    }
    const uploaded = await this.ai.files.upload({
      file: new Blob([Uint8Array.from(pdf)], { type: 'application/pdf' }),
      config: { mimeType: 'application/pdf' },
    });
    const active = await this.waitUntilActive(uploaded);
    this.lastUploadBuffer = pdf;
    this.lastUploadFile = active;
    return active;
  }

  /** Poll files.get until state is ACTIVE; throw immediately on FAILED. */
  private async waitUntilActive(file: GeminiFile): Promise<GeminiFile> {
    const deadline = Date.now() + FILE_ACTIVE_TIMEOUT_MS;
    let current = file;
    while (current.state !== 'ACTIVE') {
      if (current.state === 'FAILED') {
        throw new Error(`Gemini file upload failed: ${current.error?.message ?? 'unknown error'}`);
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for the uploaded PDF to become ACTIVE in the Gemini Files API');
      }
      await sleep(FILE_POLL_INTERVAL_MS);
      if (!current.name) throw new Error('Gemini file upload did not return a name to poll');
      current = await this.ai.files.get({ name: current.name });
    }
    return current;
  }

  private async request(contents: string | (string | Part)[]): Promise<unknown> {
    return this.withRetry(async () => {
      const response = await this.ai.models.generateContent({
        model: this.model,
        contents,
        config: {
          systemInstruction: this.system,
          temperature: 0.1,
          topP: 0.95,
          maxOutputTokens: 65_536,
          responseMimeType: 'application/json',
        },
      });
      return extractJson(response.text ?? '');
    });
  }

  /**
   * Shared retry/backoff loop (5 attempts, 15s base, exponential on 429/quota)
   * behind both generateJson* and generateImage. `failFastOnHardQuota` is only
   * set by generateImage — generateJson*'s behavior is unchanged from before
   * this helper existed.
   */
  private async withRetry<T>(fn: () => Promise<T>, opts?: { failFastOnHardQuota?: boolean }): Promise<T> {
    let lastError: Error = new Error('Gemini call never attempted');
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (opts?.failFastOnHardQuota && isHardQuotaExhausted(lastError.message)) {
          throw new HardQuotaExhaustedError(lastError.message);
        }
        const msg = lastError.message.toLowerCase();
        const rateLimited = msg.includes('429') || msg.includes('rate') || msg.includes('quota');
        const transient =
          rateLimited ||
          ['network', 'timeout', 'fetch', '503', '500', 'connection', 'json'].some((s) => msg.includes(s));
        if (!transient) throw lastError;
        const delay = rateLimited ? this.retryDelayMs * 2 ** attempt : this.retryDelayMs;
        console.warn(`[gemini] attempt ${attempt + 1}/${this.maxRetries} failed (${lastError.message}); retrying in ${delay}ms`);
        await sleep(delay);
      }
    }
    throw lastError;
  }
}

export function isGeminiConfigured(): boolean {
  const key = process.env.GOOGLE_API_KEY;
  return !!key && key !== 'your-api-key-here';
}

export function createGeminiClient(systemInstruction?: string): GeminiClient | null {
  if (!isGeminiConfigured()) return null;
  return new GeminiClient({ systemInstruction });
}
