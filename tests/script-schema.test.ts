import { describe, it, expect } from 'vitest';
import { validateCoverage } from '@/lib/script/schema';

describe('validateCoverage', () => {
  it('validates coverage responses and tolerates empty lists', () => {
    expect(validateCoverage({ missingTopics: [] })).toEqual([]);
    expect(validateCoverage({ missingTopics: [{ topic: 'heaps', sourceStart: 100, sourceEnd: 200 }] })).toHaveLength(1);
    expect(() => validateCoverage({ missingTopics: [{ topic: 42 }] })).toThrow();
  });
});
