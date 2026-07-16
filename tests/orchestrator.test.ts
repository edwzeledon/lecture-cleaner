import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import {
  initializeDatabase, closeDatabase, getJob, getSegmentCount, createSegmentsFromTranscript,
} from '@/lib/db';
import { ProcessingOrchestrator } from '@/lib/processing';
import { parseZoomTranscript } from '@/lib/transcript';
import { JsonGenerator } from '@/lib/gemini';
import { TtsEngine } from '@/lib/tts/types';
import { fixturePdf } from './helpers/fixtures';

function slideTextsPath(jobId: string): string {
  return path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'slides', 'slide_texts.json');
}

const SCRIPT = {
  scenes: [
    { slideNumber: 1, narration: 'Bubble sort compares neighbors.', sourceStart: 0, sourceEnd: 40, slideTitle: 'Bubble Sort', slideBullets: ['compare', 'swap'] },
    { slideNumber: 2, narration: 'Merge sort divides and conquers.', sourceStart: 45, sourceEnd: 90, slideTitle: 'Merge Sort', slideBullets: ['split', 'merge'] },
  ],
  qa: [{ question: 'Is bubble sort fast?', answer: 'No, quadratic time.', timestamp: 40 }],
};

const fakeGemini: JsonGenerator = {
  async generateJson(prompt: string) {
    if (prompt.startsWith('A condensed lecture script missed')) return { scenes: [] };
    if (prompt.includes('missingTopics')) return { missingTopics: [] };
    return SCRIPT;
  },
};

const fakeTts: TtsEngine = {
  name: 'fake-tts',
  async synthesize(_text: string, outputPath: string) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    execSync(`ffmpeg -f lavfi -i anullsrc=r=24000:cl=mono -t 1 -q:a 9 -y "${outputPath}" 2>/dev/null`);
  },
};

const VTT = `WEBVTT

00:00:00.000 --> 00:00:40.000
Professor: Bubble sort compares adjacent elements and swaps them.

00:00:40.000 --> 00:00:45.000
Student: Is bubble sort fast?

00:00:45.000 --> 00:01:30.000
Professor: No. Now merge sort divides the array and merges sorted halves.
`;

describe('v3 orchestrator end-to-end (fake Gemini/TTS, real ffmpeg + Pillow)', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('runs UPLOADED → COMPLETED without slides and produces outputs', async () => {
    const orch = new ProcessingOrchestrator({ gemini: fakeGemini, tts: fakeTts });
    const jobId = await orch.prepareJob({
      transcript: { name: 'lecture.vtt', content: Buffer.from(VTT) },
      lectureContext: { courseName: 'CS101', audienceLevel: 'undergraduate' },
    });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.errorMessage).toBeUndefined();
    expect(job.status).toBe('COMPLETED');
    expect(getSegmentCount(jobId)).toBe(3);
    expect(job.originalDuration).toBe(90);
    expect(job.outputDuration).toBeGreaterThan(2); // 2 scenes + qa scene ≈ 3s of silence
    expect(fs.existsSync(job.outputPath!)).toBe(true);
    expect(fs.existsSync(job.qaDigestPath!)).toBe(true);
    const digest = fs.readFileSync(job.qaDigestPath!, 'utf-8');
    expect(digest).toContain('Is bubble sort fast?');
    expect(digest).toContain('0:40');
  }, 180_000);

  it('fails fast with a clear error on an unparseable transcript', async () => {
    const orch = new ProcessingOrchestrator({ gemini: fakeGemini, tts: fakeTts });
    const jobId = await orch.prepareJob({
      transcript: { name: 'garbage.txt', content: Buffer.from('this is not a transcript') },
      lectureContext: {},
    });
    await orch.processJob(jobId);
    const job = getJob(jobId)!;
    expect(job.status).toBe('FAILED');
    expect(job.errorMessage).toMatch(/could not parse transcript/i);
    expect(job.errorStage).toBe('PARSING_INPUTS');
  });

  it('renders an uploaded deck on resume even when segments already exist', async () => {
    // Simulates a job that parsed its transcript, then crashed before slide
    // processing finished (e.g. a poppler error). runParsing must still render
    // the uploaded deck instead of silently falling back to generated slides.
    const orch = new ProcessingOrchestrator({ gemini: fakeGemini, tts: fakeTts });
    const jobId = await orch.prepareJob({
      transcript: { name: 'lecture.vtt', content: Buffer.from(VTT) },
      slides: { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) },
      lectureContext: {},
    });
    // Seed segments directly so the transcript block is skipped on the run below,
    // while the slides work outputs are still missing.
    createSegmentsFromTranscript(jobId, parseZoomTranscript(VTT));
    expect(getSegmentCount(jobId)).toBeGreaterThan(0);
    expect(fs.existsSync(slideTextsPath(jobId))).toBe(false);

    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.errorMessage).toBeUndefined();
    expect(job.status).toBe('COMPLETED');
    // slide_texts.json is only written by the PDF slides block, so its presence
    // proves the block ran despite segments already existing.
    expect(fs.existsSync(slideTextsPath(jobId))).toBe(true);
  }, 180_000);

  it('resumes an interrupted job without redoing finished stages', async () => {
    let scriptCalls = 0;
    const countingGemini: JsonGenerator = {
      async generateJson(prompt: string) {
        if (prompt.includes('missingTopics') || prompt.startsWith('A condensed lecture script missed')) {
          return { missingTopics: [], scenes: [] };
        }
        scriptCalls++;
        return SCRIPT;
      },
    };
    const orch = new ProcessingOrchestrator({ gemini: countingGemini, tts: fakeTts });
    const jobId = await orch.prepareJob({
      transcript: { name: 'lecture.vtt', content: Buffer.from(VTT) },
      lectureContext: {},
    });
    await orch.processJob(jobId);
    expect(getJob(jobId)!.status).toBe('COMPLETED');
    expect(scriptCalls).toBe(1);
    // rerun: every stage should detect existing outputs and skip
    await orch.processJob(jobId);
    expect(scriptCalls).toBe(1);
    expect(getJob(jobId)!.status).toBe('COMPLETED');
  }, 180_000);
});
