import Anthropic from '@anthropic-ai/sdk';

/**
 * Provider-neutral JSON generation interface (dependency-injected everywhere;
 * tests use fakes). generateJsonWithDocument sends a PDF alongside the prompt
 * so the model can SEE each page (Claude native PDF support).
 */
export interface JsonGenerator {
  generateJson(prompt: string): Promise<unknown>;
  generateJsonWithDocument(prompt: string, pdf: Buffer): Promise<unknown>;
}

export interface AnthropicConfig {
  apiKey?: string;
  model?: string;
  systemInstruction?: string;
  maxRetries?: number;
}

const DEFAULTS = {
  model: 'claude-sonnet-5',
  maxRetries: 4, // SDK-level: retries 408/429/5xx + connection errors with backoff
  maxTokens: 16_000,
};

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

export class AnthropicClient implements JsonGenerator {
  private client: Anthropic;
  private model: string;
  private system?: string;

  constructor(config: AnthropicConfig = {}) {
    const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
    this.client = new Anthropic({ apiKey, maxRetries: config.maxRetries ?? DEFAULTS.maxRetries });
    this.model = config.model || process.env.ANTHROPIC_MODEL || DEFAULTS.model;
    this.system = config.systemInstruction;
  }

  async generateJson(prompt: string): Promise<unknown> {
    return this.request(prompt);
  }

  async generateJsonWithDocument(prompt: string, pdf: Buffer): Promise<unknown> {
    // Document block FIRST, then the text prompt (recommended ordering).
    // No beta header needed for base64 PDF input.
    const content: Anthropic.ContentBlockParam[] = [
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') },
      },
      { type: 'text', text: prompt },
    ];
    return this.request(content);
  }

  /**
   * The SDK already retries transport-level failures; this loop adds exactly
   * one retry for a syntactically unparseable reply (a fresh generation is the
   * only fix for that). IMPORTANT: no temperature/top_p/top_k/thinking params —
   * claude-sonnet-5 rejects non-default sampling params with a 400, and
   * adaptive thinking is on by default.
   */
  private async request(content: string | Anthropic.ContentBlockParam[]): Promise<unknown> {
    let lastErr: Error = new Error('Anthropic call never attempted');
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: DEFAULTS.maxTokens,
        system: this.system,
        messages: [{ role: 'user', content }],
      });
      if (response.stop_reason === 'refusal') {
        throw new Error('The model declined this request (safety refusal).');
      }
      if (response.stop_reason === 'max_tokens') {
        throw new Error('Model response was truncated (max_tokens) — the deck may be too large.');
      }
      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      try {
        return extractJson(text);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        console.warn(`[anthropic] attempt ${attempt + 1}/2 returned unparseable JSON; retrying`);
      }
    }
    throw lastErr;
  }
}

export function isAnthropicConfigured(): boolean {
  const key = process.env.ANTHROPIC_API_KEY;
  return !!key && key !== 'your-api-key-here';
}

export function createAnthropicClient(systemInstruction?: string): AnthropicClient | null {
  if (!isAnthropicConfigured()) return null;
  return new AnthropicClient({ systemInstruction });
}
