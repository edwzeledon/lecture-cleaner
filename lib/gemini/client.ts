// lib/gemini/client.ts
// Gemini API client with error handling and retry logic

import { GoogleGenerativeAI, GenerativeModel } from '@google/generative-ai';
import {
  CLASSIFICATION_SYSTEM_PROMPT,
  buildClassificationPrompt,
} from './prompts';

// Gemini classification response shape (removed from shared types in the v3
// pivot; this module is rewritten in a later task).
type SegmentClassification = 'lecture' | 'student_question' | 'tangent' | 'filler';
interface GeminiClassificationResponse {
  segments: Array<{
    id: string;
    classification: SegmentClassification;
    confidence: number;
    reason: string;
  }>;
}

/**
 * Gemini client configuration
 */
export interface GeminiClientConfig {
  apiKey: string;
  model: string;
  maxRetries: number;
  retryDelayMs: number;
  timeoutMs: number;
}

const DEFAULT_CONFIG: Partial<GeminiClientConfig> = {
  model: 'gemini-2.5-flash',
  maxRetries: 5,
  retryDelayMs: 15000,  // 15s for rate limit (free tier: 5 req/min)
  timeoutMs: 60000,
};

/**
 * Gemini API client wrapper
 */
export class GeminiClient {
  private client: GoogleGenerativeAI;
  private model: GenerativeModel;
  private config: GeminiClientConfig;

  constructor(config: Partial<GeminiClientConfig> = {}) {
    const apiKey = config.apiKey || process.env.GOOGLE_API_KEY;

    if (!apiKey) {
      throw new Error(
        'Gemini API key not found. Set GOOGLE_API_KEY environment variable.'
      );
    }

    this.config = {
      apiKey,
      model: config.model || DEFAULT_CONFIG.model!,
      maxRetries: config.maxRetries || DEFAULT_CONFIG.maxRetries!,
      retryDelayMs: config.retryDelayMs || DEFAULT_CONFIG.retryDelayMs!,
      timeoutMs: config.timeoutMs || DEFAULT_CONFIG.timeoutMs!,
    };

    this.client = new GoogleGenerativeAI(this.config.apiKey);
    this.model = this.client.getGenerativeModel({
      model: this.config.model,
      systemInstruction: CLASSIFICATION_SYSTEM_PROMPT,
      generationConfig: {
        temperature: 0.1, // Low temperature for deterministic output
        topP: 0.95,
        topK: 40,
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
      },
    });
  }

  /**
   * Classify transcript segments
   */
  async classifySegments(
    lectureContext: {
      course: string;
      lecture_topic: string;
      audience: string;
    },
    segments: Array<{
      id: string;
      start: number;
      end: number;
      speaker: string;
      text: string;
    }>
  ): Promise<GeminiClassificationResponse> {
    const prompt = buildClassificationPrompt(lectureContext, segments);

    let lastError: Error | null = null;

    for (let attempt = 0; attempt < this.config.maxRetries; attempt++) {
      try {
        const result = await this.callWithTimeout(prompt);
        const parsed = this.parseResponse(result, segments);
        return parsed;
      } catch (error: any) {
        lastError = error;
        console.error(
          `Gemini API attempt ${attempt + 1} failed:`,
          error.message
        );

        // Check for rate limiting
        if (error.message?.includes('429') || error.message?.includes('rate')) {
          const delay = this.config.retryDelayMs * Math.pow(2, attempt);
          console.log(`Rate limited. Waiting ${delay}ms before retry...`);
          await this.sleep(delay);
          continue;
        }

        // Check for transient errors
        if (this.isTransientError(error)) {
          await this.sleep(this.config.retryDelayMs);
          continue;
        }

        // Non-recoverable error
        throw error;
      }
    }

    throw lastError || new Error('Gemini API failed after all retries');
  }

  /**
   * Call Gemini with timeout
   */
  private async callWithTimeout(prompt: string): Promise<string> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      this.config.timeoutMs
    );

    try {
      const result = await this.model.generateContent(prompt);
      const response = result.response;
      const text = response.text();
      return text;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Parse and validate Gemini response
   */
  private parseResponse(
    responseText: string,
    originalSegments: Array<{ id: string }>
  ): GeminiClassificationResponse {
    // Clean up response text
    let cleaned = responseText.trim();

    // Remove markdown code blocks if present
    if (cleaned.startsWith('```json')) {
      cleaned = cleaned.slice(7);
    }
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.slice(3);
    }
    if (cleaned.endsWith('```')) {
      cleaned = cleaned.slice(0, -3);
    }
    cleaned = cleaned.trim();

    let parsed: any;
    try {
      parsed = JSON.parse(cleaned);
    } catch (error) {
      console.error('Failed to parse Gemini response:', cleaned);
      throw new Error('Invalid JSON response from Gemini');
    }

    // Validate structure
    if (!parsed.segments || !Array.isArray(parsed.segments)) {
      throw new Error('Invalid response structure: missing segments array');
    }

    // Validate each segment
    const validClassifications = [
      'lecture',
      'student_question',
      'tangent',
      'filler',
    ];
    const originalIds = new Set(originalSegments.map((s) => s.id));

    for (const seg of parsed.segments) {
      if (!seg.id || !originalIds.has(seg.id)) {
        console.warn(`Unknown segment ID in response: ${seg.id}`);
      }

      if (!validClassifications.includes(seg.classification)) {
        console.warn(
          `Invalid classification "${seg.classification}" for segment ${seg.id}, defaulting to "lecture"`
        );
        seg.classification = 'lecture';
      }

      if (
        typeof seg.confidence !== 'number' ||
        seg.confidence < 0 ||
        seg.confidence > 1
      ) {
        seg.confidence = 0.5;
      }

      if (!seg.reason) {
        seg.reason = 'Classification provided by AI';
      }
    }

    // Ensure all original segments are in response
    const responseIds = new Set(parsed.segments.map((s: any) => s.id));
    for (const original of originalSegments) {
      if (!responseIds.has(original.id)) {
        // Add missing segment with default classification
        parsed.segments.push({
          id: original.id,
          classification: 'lecture',
          confidence: 0.5,
          reason: 'Not classified by AI, defaulting to lecture',
        });
      }
    }

    return parsed as GeminiClassificationResponse;
  }

  /**
   * Check if error is transient (can be retried)
   */
  private isTransientError(error: any): boolean {
    const message = error.message?.toLowerCase() || '';
    return (
      message.includes('network') ||
      message.includes('timeout') ||
      message.includes('503') ||
      message.includes('500') ||
      message.includes('connection')
    );
  }

  /**
   * Sleep helper
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Check if Gemini is available
   */
  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.model.generateContent(
        'Reply with only: {"status":"ok"}'
      );
      const text = result.response.text();
      return text.includes('ok');
    } catch {
      return false;
    }
  }
}

/**
 * Check if Gemini API key is configured
 */
export function isGeminiConfigured(): boolean {
  return !!process.env.GOOGLE_API_KEY;
}

/**
 * Create Gemini client with default configuration
 */
export function createGeminiClient(): GeminiClient | null {
  if (!isGeminiConfigured()) {
    return null;
  }
  return new GeminiClient();
}
