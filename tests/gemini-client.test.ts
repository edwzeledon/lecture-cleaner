import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { extractJson, isGeminiConfigured, extractImageBytes, isHardQuotaExhausted, HardQuotaExhaustedError } from '@/lib/gemini';

describe('extractJson', () => {
  it('parses plain JSON', () => {
    expect(extractJson('{"ok": true}')).toEqual({ ok: true });
  });

  it('strips markdown code fences', () => {
    expect(extractJson('```json\n{"scenes": []}\n```')).toEqual({ scenes: [] });
  });

  it('throws a clear error on non-JSON text', () => {
    expect(() => extractJson('Sorry, I cannot help with that.')).toThrow(/invalid JSON/i);
  });
});

describe('isGeminiConfigured', () => {
  const saved = process.env.GOOGLE_API_KEY;
  beforeEach(() => { delete process.env.GOOGLE_API_KEY; });
  afterEach(() => {
    if (saved === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = saved;
  });

  it('is false when the key is missing or a placeholder', () => {
    expect(isGeminiConfigured()).toBe(false);
    process.env.GOOGLE_API_KEY = 'your-api-key-here';
    expect(isGeminiConfigured()).toBe(false);
  });

  it('is true when a key is set', () => {
    process.env.GOOGLE_API_KEY = 'test-key';
    expect(isGeminiConfigured()).toBe(true);
  });
});

describe('extractImageBytes', () => {
  it('base64-decodes the first image part', () => {
    const png = Buffer.from('fake-png-bytes');
    const response = {
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } },
      ],
    };
    expect(extractImageBytes(response)).toEqual(png);
  });

  it('skips non-image parts and non-image mime types to find the image part', () => {
    const png = Buffer.from('second-part-bytes');
    const response = {
      candidates: [
        {
          content: {
            parts: [
              { text: 'here is the image' },
              { inlineData: { mimeType: 'audio/mp3', data: 'irrelevant' } },
              { inlineData: { mimeType: 'image/jpeg', data: png.toString('base64') } },
            ],
          },
        },
      ],
    };
    expect(extractImageBytes(response)).toEqual(png);
  });

  it('throws a descriptive error when no candidates are present', () => {
    expect(() => extractImageBytes({})).toThrow(/no image part/i);
  });

  it('throws a descriptive error when no part has image inlineData', () => {
    const response = { candidates: [{ content: { parts: [{ text: 'no image here' }] } }] };
    expect(() => extractImageBytes(response)).toThrow(/no image part/i);
  });
});

describe('isHardQuotaExhausted', () => {
  // Real error captured from a live gemini-2.5-flash-image call on a free-tier
  // key during the v11 Task 1 preflight spike (2026-07-29). All three violated
  // quota buckets report "limit: 0" — a hard, non-transient denial.
  const REAL_QUOTA_ZERO_ERROR = JSON.stringify({
    error: {
      code: 429,
      message:
        'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit. \n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-flash-preview-image\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-flash-preview-image\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-2.5-flash-preview-image\nPlease retry in 8.757195704s.',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            {
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
              quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
              quotaDimensions: { location: 'global', model: 'gemini-2.5-flash-preview-image' },
            },
          ],
        },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '8s' },
      ],
    },
  });

  it('is true for the real captured free-tier limit:0 quota error', () => {
    expect(isHardQuotaExhausted(REAL_QUOTA_ZERO_ERROR)).toBe(true);
  });

  it('is false for an ordinary transient 429 with a nonzero limit', () => {
    const transient = JSON.stringify({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded for metric: requests, limit: 60, model: gemini-2.5-flash. Please retry shortly.',
      },
    });
    expect(isHardQuotaExhausted(transient)).toBe(false);
  });

  it('is false for unrelated errors', () => {
    expect(isHardQuotaExhausted('network timeout while fetching')).toBe(false);
    expect(isHardQuotaExhausted('500 internal server error')).toBe(false);
  });
});

describe('HardQuotaExhaustedError', () => {
  it('carries a stable code and preserves the message', () => {
    const err = new HardQuotaExhaustedError('quota exhausted detail');
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('GEMINI_HARD_QUOTA_EXHAUSTED');
    expect(err.message).toBe('quota exhausted detail');
    expect(err.name).toBe('HardQuotaExhaustedError');
  });
});

it('parses first-candidate text without logging private SDK response fields', async () => {
  const { GeminiClient } = await import('@/lib/gemini/client');
  const canary = 'PRIVATE-FIELD-CANARY';
  const output = (['warn', 'info', 'log', 'error', 'debug'] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => {}));
  vi.stubGlobal('fetch', async () => Response.json({ candidates: [
    { content: { parts: [
      { text: '{"items":[', [canary]: 'private' },
      { text: 'reasoning is not JSON', thought: true },
      { text: '1,2]}' },
    ] } },
    { content: { parts: [{ text: 'another candidate' }] } },
  ] }));
  try {
    const client = new GeminiClient({ apiKey: 'offline-test', maxRetries: 1 });
    await expect(client.generateJson('test')).resolves.toEqual({ items: [1, 2] });
    expect(JSON.stringify(output.map(log => log.mock.calls))).not.toContain(canary);
  } finally {
    for (const log of output) log.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('retains the resumable upload protocol when adding request timeouts to the installed SDK', async () => {
  const { GeminiClient } = await import('@/lib/gemini/client');
  const { createOperationContext } = await import('@/lib/processing/operation');
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: URL | string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const pathname = new URL(url).pathname;
    calls.push(pathname);
    if (pathname === '/upload/v1beta/files') {
      expect(headers.get('X-Goog-Upload-Protocol')).toBe('resumable');
      expect(headers.get('X-Goog-Upload-Command')).toBe('start');
      expect(headers.get('X-Goog-Upload-Header-Content-Length')).toBe('3');
      expect(headers.get('X-Goog-Upload-Header-Content-Type')).toBe('application/pdf');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return new Response('{}', { headers: { 'x-goog-upload-url': 'https://example.invalid/session' } });
    }
    if (pathname === '/session' || pathname === '/session/') {
      expect(headers.get('X-Goog-Upload-Command')).toBe('upload, finalize');
      return Response.json({ file: { state: 'ACTIVE', uri: 'https://example.invalid/deck', mimeType: 'application/pdf' } },
        { headers: { 'x-goog-upload-status': 'final' } });
    }
    expect(pathname).toMatch(/:generateContent$/);
    return Response.json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
  });
  try {
    const client = new GeminiClient({ apiKey: 'offline-test', maxRetries: 1 });
    await expect(client.generateJsonWithDocument('test', Buffer.from('pdf'), createOperationContext({ emit() {} })))
      .resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  } finally { vi.unstubAllGlobals(); }
});
