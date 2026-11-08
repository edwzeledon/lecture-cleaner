import { GoogleGenAI, createPartFromUri } from '@google/genai';
import { isInterruption } from '@/lib/processing/errors';
import { safeDiagnostic } from '@/lib/processing/diagnostics';
import { abortableDelay, createOperationContext, runOperation, throwIfInterrupted, type OperationContext } from '@/lib/processing/operation';
import type { File as GeminiFile, Part } from '@google/genai';

/**
 * Provider-neutral JSON generation interface (dependency-injected everywhere;
 * tests use fakes). generateJsonWithDocument sends a PDF alongside the prompt
 * so the model can SEE each page (Gemini Files API).
 */
export interface JsonGenerator {
  generateJson(prompt: string, context?: OperationContext): Promise<unknown>;
  generateJsonWithDocument(prompt: string, pdf: Buffer, context?: OperationContext): Promise<unknown>;
}

/** Provider-neutral image generation interface (dependency-injected like JsonGenerator). */
export interface ImageGenerator {
  generateImage(prompt: string, context?: OperationContext): Promise<Buffer>;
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

function transportConfig(ctx: OperationContext) {
  throwIfInterrupted(ctx);
  // All transport calls run inside a bounded model or image operation.
  return { abortSignal: ctx.signal, httpOptions: { timeout: Math.max(1, Math.ceil(ctx.deadlineMs! - performance.now())) } };
}

async function providerOperation<T>(
  context: OperationContext | undefined, name: 'model' | 'image', work: (ctx: OperationContext) => Promise<T>,
): Promise<T> {
  const root = context ?? createOperationContext();
  try {
    // runOperation observes late remote rejection. Transport continuations check
    // interruption before retrying, parsing or publishing a cache entry.
    return await runOperation(root, name, work);
  } catch (error) {
    if (isInterruption(error) || error instanceof HardQuotaExhaustedError) throw error;
    // SDK errors, including nested causes, stay private to the retry classifier.
    throw new Error(safeDiagnostic(error).message);
  } finally {
    if (!context) await root.scope.close();
  }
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
    throw new Error('Model returned invalid JSON.');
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

  generateJson(prompt: string, context?: OperationContext): Promise<unknown> {
    return providerOperation(context, 'model', ctx => this.request(prompt, ctx));
  }

  generateJsonWithDocument(prompt: string, pdf: Buffer, context?: OperationContext): Promise<unknown> {
    return providerOperation(context, 'model', async ctx => {
      const file = await this.getOrUploadFile(pdf, ctx);
      throwIfInterrupted(ctx);
      if (!file.uri || !file.mimeType) throw new Error('Gemini file upload did not return a uri/mimeType');
      return this.request([prompt, createPartFromUri(file.uri, file.mimeType)], ctx);
    });
  }

  generateImage(prompt: string, context?: OperationContext): Promise<Buffer> {
    return providerOperation(context, 'image', ctx => this.withRetry(ctx, async () => {
      const response = await this.ai.models.generateContent({
        model: this.imageModel,
        contents: prompt,
        config: {
          ...transportConfig(ctx),
          // Native image generation requires TEXT alongside IMAGE.
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { aspectRatio: '16:9' },
        },
      });
      throwIfInterrupted(ctx);
      return extractImageBytes(response);
    }, { failFastOnHardQuota: true }));
  }

  private async getOrUploadFile(pdf: Buffer, ctx: OperationContext): Promise<GeminiFile> {
    throwIfInterrupted(ctx);
    if (this.lastUploadBuffer === pdf && this.lastUploadFile) return this.lastUploadFile;

    const blob = new Blob([Uint8Array.from(pdf)], { type: 'application/pdf' });
    const config = transportConfig(ctx);
    const uploaded = await this.ai.files.upload({
      file: blob,
      config: {
        ...config, mimeType: blob.type,
        // @google/genai 2.13 replaces its resumable session options wholesale
        // when httpOptions is supplied. Preserve the SDK's Blob start handshake.
        httpOptions: {
          ...config.httpOptions, apiVersion: '',
          headers: {
            'Content-Type': 'application/json', 'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(blob.size),
            'X-Goog-Upload-Header-Content-Type': blob.type,
          },
        },
      },
    });
    throwIfInterrupted(ctx);
    const active = await this.waitUntilActive(uploaded, ctx);
    throwIfInterrupted(ctx);
    this.lastUploadBuffer = pdf;
    this.lastUploadFile = active;
    return active;
  }

  /** Poll files.get until state is ACTIVE; throw immediately on FAILED. */
  private async waitUntilActive(file: GeminiFile, ctx: OperationContext): Promise<GeminiFile> {
    const deadline = performance.now() + FILE_ACTIVE_TIMEOUT_MS;
    let current = file;
    while (current.state !== 'ACTIVE') {
      if (current.state === 'FAILED') {
        throw new Error('Gemini file upload failed.');
      }
      if (performance.now() >= deadline) {
        throw new Error('Timed out waiting for the uploaded PDF to become ACTIVE in the Gemini Files API');
      }
      await abortableDelay(FILE_POLL_INTERVAL_MS, ctx);
      if (!current.name) throw new Error('Gemini file upload did not return a name to poll');
      current = await this.ai.files.get({ name: current.name, config: transportConfig(ctx) });
      throwIfInterrupted(ctx);
    }
    return current;
  }

  private async request(contents: string | (string | Part)[], ctx: OperationContext): Promise<unknown> {
    return this.withRetry(ctx, async () => {
      const response = await this.ai.models.generateContent({
        model: this.model,
        contents,
        config: {
          ...transportConfig(ctx),
          systemInstruction: this.system,
          temperature: 0.1,
          topP: 0.95,
          maxOutputTokens: 65_536,
          responseMimeType: 'application/json',
        },
      });
      throwIfInterrupted(ctx);
      // The SDK's response.text getter logs unrecognized provider field names.
      let text = '';
      for (const part of response.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought !== true && typeof part.text === 'string') text += part.text;
      }
      return extractJson(text);
    });
  }

  /**
   * Shared retry/backoff loop (5 attempts, 15s base, exponential on 429/quota)
   * behind both generateJson* and generateImage. `failFastOnHardQuota` is only
   * set by generateImage — generateJson*'s behavior is unchanged from before
   * this helper existed.
   */
  private async withRetry<T>(ctx: OperationContext, fn: () => Promise<T>, opts?: { failFastOnHardQuota?: boolean }): Promise<T> {
    let lastError: Error = new Error('Gemini call never attempted');
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      throwIfInterrupted(ctx);
      try {
        return await fn();
      } catch (err) {
        throwIfInterrupted(ctx);
        if (isInterruption(err)) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
        if (opts?.failFastOnHardQuota && isHardQuotaExhausted(lastError.message)) {
          throw new HardQuotaExhaustedError('Gemini image quota is exhausted.');
        }
        const msg = lastError.message.toLowerCase();
        const rateLimited = msg.includes('429') || msg.includes('rate') || msg.includes('quota');
        const transient =
          rateLimited ||
          ['network', 'timeout', 'fetch', '503', '500', 'connection', 'json'].some((s) => msg.includes(s));
        if (!transient || attempt + 1 === this.maxRetries) throw lastError;
        const delay = rateLimited ? this.retryDelayMs * 2 ** attempt : this.retryDelayMs;
        console.warn(`[gemini] attempt ${attempt + 1}/${this.maxRetries} failed (${safeDiagnostic(lastError).code}); retrying in ${delay}ms`);
        await abortableDelay(delay, ctx);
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
