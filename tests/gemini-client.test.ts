import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { extractJson, isGeminiConfigured } from '@/lib/gemini';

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
