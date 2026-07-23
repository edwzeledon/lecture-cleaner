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

export interface GeminiConfig {
  apiKey?: string;
  model?: string;
  systemInstruction?: string;
  maxRetries?: number;
  retryDelayMs?: number;
}

const DEFAULTS = {
  model: 'gemini-2.5-flash',
  maxRetries: 5,
  retryDelayMs: 15_000, // tuned for free-tier rate limits
};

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

export class GeminiClient implements JsonGenerator {
  private ai: GoogleGenAI;
  private model: string;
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
    let lastError: Error = new Error('Gemini call never attempted');
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      try {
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
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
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
