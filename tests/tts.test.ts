import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { EdgeTtsEngine, EDGE_TTS_VOICE, checkEdgeTtsInstalled } from '@/lib/tts/edgeTts';

describe('EdgeTtsEngine', () => {
  it('uses the Andrew multilingual voice by default', () => {
    const engine = new EdgeTtsEngine();
    const args = engine.buildArgs('/tmp/in.txt', '/tmp/out.mp3');
    expect(EDGE_TTS_VOICE).toBe('en-US-AndrewMultilingualNeural');
    expect(args).toEqual([
      '-m', 'edge_tts',
      '--voice', 'en-US-AndrewMultilingualNeural',
      '--file', '/tmp/in.txt',
      '--write-media', '/tmp/out.mp3',
    ]);
  });

  it('reports edge-tts availability', async () => {
    expect(await checkEdgeTtsInstalled()).toBe(true); // hard prerequisite
  });

  // Network integration test — hits Microsoft's TTS servers.
  it.skipIf(process.env.OFFLINE === '1')('synthesizes real audio', async () => {
    const out = path.resolve('.test-artifacts', 'tts-test.mp3');
    await new EdgeTtsEngine().synthesize('Welcome to the condensed lecture.', out);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
  });

  it('rejects with a useful error when the python interpreter is missing', async () => {
    const saved = process.env.PYTHON;
    process.env.PYTHON = '/nonexistent/python3';
    try {
      // Engine caches the interpreter at construction, so construct after setting env.
      const engine = new EdgeTtsEngine();
      const out = path.resolve('.test-artifacts', 'tts-missing-python.mp3');
      await expect(engine.synthesize('hi', out)).rejects.toThrow();
    } finally {
      if (saved === undefined) delete process.env.PYTHON;
      else process.env.PYTHON = saved;
    }
  });
});
