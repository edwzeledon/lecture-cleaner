import { describe, it, expect } from 'vitest';
import { isSceneManifest } from '@/app/results/[id]/components/StudyPlayer';

describe('isSceneManifest validation with kind field', () => {
  it('validates and preserves a scene with kind: "analogy"', () => {
    const manifest = {
      version: 1,
      scenes: [
        {
          index: 0,
          start: 0,
          end: 10,
          sectionTitle: 'Intro',
          title: 'Welcome',
          narration: 'Hello everyone.',
          thumbUrl: '/outputs/job-1/thumbs/scene-000.png',
          kind: 'analogy' as const,
        },
      ],
    };

    expect(isSceneManifest(manifest)).toBe(true);
    /* Verify the field reaches typed props after validation passes. */
    if (isSceneManifest(manifest)) {
      expect(manifest.scenes[0].kind).toBe('analogy');
    }
  });

  it('validates a manifest with mixed scenes (analogy and non-analogy)', () => {
    const manifest = {
      version: 1,
      scenes: [
        {
          index: 0,
          start: 0,
          end: 10,
          sectionTitle: 'Intro',
          title: 'Welcome',
          narration: 'Hello everyone.',
          thumbUrl: '/outputs/job-1/thumbs/scene-000.png',
          kind: 'analogy' as const,
        },
        {
          index: 1,
          start: 10,
          end: 20,
          sectionTitle: 'Body',
          title: 'Main topic',
          narration: 'Let us dive in.',
          thumbUrl: '/outputs/job-1/thumbs/scene-001.png',
        },
      ],
    };

    expect(isSceneManifest(manifest)).toBe(true);
    if (isSceneManifest(manifest)) {
      expect(manifest.scenes[0].kind).toBe('analogy');
      expect(manifest.scenes[1].kind).toBeUndefined();
    }
  });

  it('validates a manifest with no kind fields (standard scenes)', () => {
    const manifest = {
      version: 1,
      scenes: [
        {
          index: 0,
          start: 0,
          end: 10,
          sectionTitle: 'Intro',
          title: 'Welcome',
          narration: 'Hello everyone.',
          thumbUrl: '/outputs/job-1/thumbs/scene-000.png',
        },
      ],
    };

    expect(isSceneManifest(manifest)).toBe(true);
  });
});
