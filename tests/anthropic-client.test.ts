import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { extractJson, isAnthropicConfigured } from '@/lib/anthropic';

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

describe('isAnthropicConfigured', () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => { delete process.env.ANTHROPIC_API_KEY; });
  afterEach(() => {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  });

  it('is false when the key is missing or a placeholder', () => {
    expect(isAnthropicConfigured()).toBe(false);
    process.env.ANTHROPIC_API_KEY = 'your-api-key-here';
    expect(isAnthropicConfigured()).toBe(false);
  });

  it('is true when a key is set', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    expect(isAnthropicConfigured()).toBe(true);
  });
});
