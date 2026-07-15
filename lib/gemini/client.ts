import { GoogleGenerativeAI, GenerativeModel } from '@google/generative-ai';

export interface JsonGenerator {
  generateJson(prompt: string): Promise<unknown>;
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class GeminiClient implements JsonGenerator {
  private model: GenerativeModel;
  private maxRetries: number;
  private retryDelayMs: number;

  constructor(config: GeminiConfig = {}) {
    const apiKey = config.apiKey || process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error('GOOGLE_API_KEY is not set');
    this.maxRetries = config.maxRetries ?? DEFAULTS.maxRetries;
    this.retryDelayMs = config.retryDelayMs ?? DEFAULTS.retryDelayMs;
    const genAI = new GoogleGenerativeAI(apiKey);
    this.model = genAI.getGenerativeModel({
      model: config.model || process.env.GEMINI_MODEL || DEFAULTS.model,
      systemInstruction: config.systemInstruction,
      generationConfig: {
        temperature: 0.1,
        topP: 0.95,
        maxOutputTokens: 65_536,
        responseMimeType: 'application/json',
      },
    });
  }

  async generateJson(prompt: string): Promise<unknown> {
    let lastError: Error = new Error('Gemini call never attempted');
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      try {
        const result = await this.model.generateContent(prompt);
        return this.parseJson(result.response.text());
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

  private parseJson(text: string): unknown {
    let cleaned = text.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    }
    try {
      return JSON.parse(cleaned);
    } catch {
      throw new Error(`Gemini returned invalid JSON: ${cleaned.slice(0, 200)}`);
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.model.generateContent('Respond with JSON: {"ok": true}');
      return result.response.text().includes('ok');
    } catch {
      return false;
    }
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
