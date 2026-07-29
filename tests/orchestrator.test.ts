import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import {
  initializeDatabase, closeDatabase, getJob, getSegmentCount, createSegmentsFromTranscript,
  safeAll,
} from '@/lib/db';
import { ProcessingOrchestrator } from '@/lib/processing';
import { parseZoomTranscript } from '@/lib/transcript';
import { JsonGenerator } from '@/lib/gemini';
import { TtsEngine } from '@/lib/tts/types';
import { QuizManifest, SceneManifest } from '@/lib/types';
import { fixturePdf } from './helpers/fixtures';

function slideTextsPath(jobId: string): string {
  return path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'slides', 'slide_texts.json');
}
function genSlidePath(jobId: string, index: number): string {
  return path.join(
    process.env.JOBS_DATA_DIR!, jobId, 'work', 'slides', `gen-${String(index).padStart(3, '0')}.png`
  );
}
function outputsPath(jobId: string, ...rest: string[]): string {
  return path.join(process.env.OUTPUTS_DIR!, jobId, ...rest);
}
function artifactTypes(jobId: string): string[] {
  return safeAll<{ artifact_type: string }>(
    'SELECT artifact_type FROM artifacts WHERE job_id = @jobId', { jobId }
  ).map((r) => r.artifact_type);
}

// fixturePdf() is a 2-page deck, so originalSlide: 2 is valid.
const SCRIPT = {
  scenes: [
    { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Sorting'], narration: 'This review covers sorting.', sourceStart: 0, sourceEnd: 10 },
    { sectionTitle: 'Merge sort', originalSlide: 2, narration: 'This diagram shows the merge step.', sourceStart: 45, sourceEnd: 90 },
    { sectionTitle: 'Key takeaways', slideTitle: 'If you remember nothing else', slideBullets: ['compare', 'swap'], narration: 'Bubble sort compares neighbors.', sourceStart: 0, sourceEnd: 40 },
  ],
  qa: [{ question: 'Is bubble sort fast?', answer: 'No, quadratic time.', timestamp: 40 }],
};
const SCRIPT_NO_QA = { ...SCRIPT, qa: [] };

function fakeGenerator(script: object = SCRIPT): JsonGenerator & { scriptCalls: () => number } {
  let scriptCalls = 0;
  return {
    scriptCalls: () => scriptCalls,
    async generateJson(prompt: string) {
      throw new Error(`unexpected text call: ${prompt.slice(0, 60)}`);
    },
    async generateJsonWithDocument(prompt: string) {
      if (prompt.startsWith('The review script is missing')) return { scenes: [] };
      if (prompt.includes('missingTopics')) return { missingTopics: [] };
      if (prompt.startsWith('Plan a review-video OUTLINE')) {
        return {
          totalWords: 1000,
          rationale: 'One core algorithm section.',
          sections: [{ title: 'Merge sort', deckPages: [1, 2], priority: 1, wordAllocation: 1000 }],
        };
      }
      // Analogy call: must route before the default branch too, same reason.
      if (prompt.startsWith('Write ANALOGY')) return [];
      // Quiz call: must route before the default branch, or it counts as a
      // script call and the script gets validated as a quiz payload.
      if (prompt.startsWith('Write ACTIVE-RECALL')) {
        return {
          questions: [{
            sectionTitle: 'Merge sort',
            sceneIndex: 1,
            question: 'What does the merge step do?',
            choices: ['Combines sorted halves', 'Picks a pivot', 'Swaps neighbors', 'Builds a heap'],
            correctIndex: 0,
            explanation: 'Merging combines two already-sorted halves into one sorted run.',
          }],
        };
      }
      scriptCalls++;
      return script;
    },
  };
}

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

function deck() {
  return { name: 'deck.pdf', content: fs.readFileSync(fixturePdf()) };
}

describe('v4 orchestrator end-to-end (fake Gemini/TTS, real ffmpeg + Pillow)', () => {
  beforeAll(() => {
    closeDatabase();
    initializeDatabase();
  });

  it('runs a slides-only job to COMPLETED with no Q&A outputs', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(SCRIPT_NO_QA), tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      lectureContext: { courseName: 'CS101', audienceLevel: 'undergraduate' },
    });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.errorMessage).toBeUndefined();
    expect(job.status).toBe('COMPLETED');
    expect(getSegmentCount(jobId)).toBe(0);           // no transcript → no segments
    expect(job.qaDigestPath).toBeUndefined();         // digest only for transcript jobs
    expect(fs.existsSync(job.outputPath!)).toBe(true);
    // scenes 0 and 2 get generated slides; scene 1 shows deck page 2 verbatim
    expect(fs.existsSync(genSlidePath(jobId, 0))).toBe(true);
    expect(fs.existsSync(genSlidePath(jobId, 1))).toBe(false);
    expect(fs.existsSync(genSlidePath(jobId, 2))).toBe(true);
    // no qa audio was synthesized
    expect(fs.existsSync(path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'audio', 'qa.mp3'))).toBe(false);
    // v5: chapters are section-aware and read as a table of contents
    const chaptersTxt = fs.readFileSync(
      path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'video', 'chapters.txt'), 'utf-8'
    );
    expect(chaptersTxt).toContain('1. Overview — Overview');
    expect(chaptersTxt).toContain('2. Merge sort — Slide 2');
    expect(chaptersTxt).toContain('3. Key takeaways — If you remember nothing else');
    // agent-chosen target persisted from the outline
    expect(job.targetWords).toBe(1000);
    expect(job.targetRationale).toBe('One core algorithm section.');
  }, 180_000);

  it('persists generation warnings on the job row', async () => {
    const longNarration = Array(3000).fill('word').join(' ');
    const overBudget = {
      scenes: [
        { sectionTitle: 'Overview', slideTitle: 'O', narration: longNarration },
        { sectionTitle: 'Key takeaways', slideTitle: 'K', narration: 'done.' },
      ],
      qa: [],
    };
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(overBudget), tts: fakeTts });
    const jobId = await orch.prepareJob({ slides: deck(), lectureContext: { audienceLevel: 'undergraduate' } });
    await orch.processJob(jobId);
    const job = getJob(jobId)!;
    expect(job.status).toBe('COMPLETED');
    expect(job.warnings).toBeDefined();
    expect(job.warnings!.some((w) => w.includes('target 1000'))).toBe(true);
    // overBudget's script is roadmap+checklist-only — the fake's quiz question
    // targets a 'Merge sort' section that doesn't exist, so it's filtered out.
    expect(job.warnings!.some((w) => w.includes('no usable questions'))).toBe(true);
    expect(fs.existsSync(outputsPath(jobId, 'quiz.json'))).toBe(false);
  }, 180_000);

  it('runs a slides+transcript job to COMPLETED with a Q&A digest', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(), tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      transcript: { name: 'lecture.vtt', content: Buffer.from(VTT) },
      lectureContext: { lectureTopic: 'Sorting' },
    });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.errorMessage).toBeUndefined();
    expect(job.status).toBe('COMPLETED');
    expect(getSegmentCount(jobId)).toBe(3);
    expect(job.originalDuration).toBe(90);
    expect(fs.existsSync(job.qaDigestPath!)).toBe(true);
    const digest = fs.readFileSync(job.qaDigestPath!, 'utf-8');
    expect(digest).toContain('Is bubble sort fast?');
    expect(digest).toContain('0:40');
  }, 180_000);

  it('fails fast on an unparseable transcript (deck still valid)', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(), tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      transcript: { name: 'garbage.txt', content: Buffer.from('this is not a transcript') },
      lectureContext: {},
    });
    await orch.processJob(jobId);
    const job = getJob(jobId)!;
    expect(job.status).toBe('FAILED');
    expect(job.errorMessage).toMatch(/could not parse transcript/i);
    expect(job.errorStage).toBe('PARSING_INPUTS');
  });

  it('rejects an oversized deck before creating a job row', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(), tts: fakeTts });
    const huge = Buffer.alloc(33 * 1024 * 1024); // > 32MB
    await expect(
      orch.prepareJob({ slides: { name: 'huge.pdf', content: huge }, lectureContext: {} })
    ).rejects.toThrow(/32MB/);
  });

  it('still renders the deck on resume when segments already exist', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(), tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      transcript: { name: 'lecture.vtt', content: Buffer.from(VTT) },
      lectureContext: {},
    });
    createSegmentsFromTranscript(jobId, parseZoomTranscript(VTT));
    expect(getSegmentCount(jobId)).toBeGreaterThan(0);
    expect(fs.existsSync(slideTextsPath(jobId))).toBe(false);

    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.errorMessage).toBeUndefined();
    expect(job.status).toBe('COMPLETED');
    expect(fs.existsSync(slideTextsPath(jobId))).toBe(true);
  }, 180_000);

  it('writes a scene manifest and thumbnails for the study player', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(), tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      lectureContext: { lectureTopic: 'Sorting' },
    });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.status).toBe('COMPLETED');

    const manifestPath = outputsPath(jobId, 'scenes.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as SceneManifest;
    expect(manifest.version).toBe(1);
    expect(manifest.jobId).toBe(jobId);
    expect(manifest.scenes).toHaveLength(SCRIPT.scenes.length);

    // Timeline is gapless: starts at 0, each end meets the next start, last end == duration.
    expect(manifest.scenes[0].start).toBe(0);
    for (let i = 0; i < manifest.scenes.length - 1; i++) {
      expect(manifest.scenes[i].end).toBe(manifest.scenes[i + 1].start);
      expect(manifest.scenes[i].end).toBeGreaterThan(manifest.scenes[i].start);
    }
    const last = manifest.scenes[manifest.scenes.length - 1];
    expect(last.end).toBe(manifest.duration);
    expect(manifest.duration).toBeCloseTo(job.outputDuration!, 3);

    // Entries mirror the script scenes (title falls back to `Slide N` for deck pages).
    expect(manifest.scenes.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(manifest.scenes.map((s) => s.sectionTitle)).toEqual(
      SCRIPT.scenes.map((s) => s.sectionTitle)
    );
    expect(manifest.scenes.map((s) => s.title)).toEqual([
      'Overview', 'Slide 2', 'If you remember nothing else',
    ]);
    expect(manifest.scenes.map((s) => s.narration)).toEqual(
      SCRIPT.scenes.map((s) => s.narration)
    );
    expect(manifest.scenes.map((s) => s.thumbUrl)).toEqual([
      `/outputs/${jobId}/thumbs/scene-000.png`,
      `/outputs/${jobId}/thumbs/scene-001.png`,
      `/outputs/${jobId}/thumbs/scene-002.png`,
    ]);

    for (let i = 0; i < manifest.scenes.length; i++) {
      const thumb = outputsPath(jobId, 'thumbs', `scene-${String(i).padStart(3, '0')}.png`);
      expect(fs.existsSync(thumb)).toBe(true);
      expect(fs.statSync(thumb).size).toBeGreaterThan(0);
    }

    expect(artifactTypes(jobId)).toContain('scenes_manifest');

    // Resume on a COMPLETED job leaves the manifest byte-identical.
    const before = fs.readFileSync(manifestPath, 'utf-8');
    await orch.processJob(jobId);
    expect(getJob(jobId)!.status).toBe('COMPLETED');
    expect(getJob(jobId)!.errorMessage).toBeUndefined();
    expect(fs.readFileSync(manifestPath, 'utf-8')).toBe(before);
  }, 180_000);

  it('resumes an interrupted job without redoing finished stages', async () => {
    const gen = fakeGenerator();
    const orch = new ProcessingOrchestrator({ generator: gen, tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      transcript: { name: 'lecture.vtt', content: Buffer.from(VTT) },
      lectureContext: {},
    });
    await orch.processJob(jobId);
    expect(getJob(jobId)!.status).toBe('COMPLETED');
    expect(gen.scriptCalls()).toBe(1);

    const quizPath = outputsPath(jobId, 'quiz.json');
    expect(fs.existsSync(quizPath)).toBe(true);
    const quizBefore = fs.readFileSync(quizPath, 'utf-8');

    await orch.processJob(jobId);
    expect(gen.scriptCalls()).toBe(1);
    expect(getJob(jobId)!.status).toBe('COMPLETED');
    expect(fs.existsSync(quizPath)).toBe(true);
    expect(fs.readFileSync(quizPath, 'utf-8')).toBe(quizBefore);
  }, 180_000);

  it('writes a quiz manifest for the study player', async () => {
    const orch = new ProcessingOrchestrator({ generator: fakeGenerator(), tts: fakeTts });
    const jobId = await orch.prepareJob({
      slides: deck(),
      lectureContext: { lectureTopic: 'Sorting' },
    });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.status).toBe('COMPLETED');

    const quizPath = outputsPath(jobId, 'quiz.json');
    expect(fs.existsSync(quizPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(quizPath, 'utf-8')) as QuizManifest;
    expect(manifest.version).toBe(1);
    expect(manifest.jobId).toBe(jobId);
    expect(manifest.questions).toHaveLength(1);
    expect(manifest.questions[0].question).toBe('What does the merge step do?');
    expect(artifactTypes(jobId)).toContain('quiz');
  }, 180_000);
});
