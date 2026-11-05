import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import {
  initializeDatabase, closeDatabase, getJob, getSegmentCount, createSegmentsFromTranscript,
  safeAll, readArtifactSelection, claimRun, markInputsReady, type Run,
} from '@/lib/db';
import { ProcessingOrchestrator } from '@/lib/processing';
import { parseZoomTranscript } from '@/lib/transcript';
import { HardQuotaExhaustedError, ImageGenerator, JsonGenerator } from '@/lib/gemini';
import { TtsEngine } from '@/lib/tts/types';
import { QuizManifest, SceneManifest } from '@/lib/types';
import { fixturePdf, fixturePng } from './helpers/fixtures';

function slideTextsPath(jobId: string): string {
  return path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'slides', 'slide_texts.json');
}
function genSlidePath(jobId: string, index: number): string {
  return path.join(
    process.env.JOBS_DATA_DIR!, jobId, 'work', 'slides', `gen-${String(index).padStart(3, '0')}.png`
  );
}
function analogySlidePath(jobId: string, index: number): string {
  const selected = readArtifactSelection(jobId, `slide/${index}`);
  if (selected?.outcome !== 'available') throw new Error(`No selected slide ${index}`);
  return selected.filePath;
}
function outputsPath(jobId: string, ...rest: string[]): string {
  return path.join(path.dirname(getJob(jobId)!.outputPath!), ...rest);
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

interface FakeOpts {
  /** Payload for the analogy call (default: none proposed). */
  analogies?: unknown[];
  /** Outline body sections; a script section missing here warns as "invented". */
  outlineSections?: string[];
}

function fakeGenerator(
  script: object = SCRIPT,
  opts: FakeOpts = {}
): JsonGenerator & { scriptCalls: () => number } {
  let scriptCalls = 0;
  const sectionTitles = opts.outlineSections ?? ['Merge sort'];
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
          sections: sectionTitles.map((title, i) => ({
            title,
            deckPages: [1, 2],
            priority: i + 1,
            wordAllocation: Math.floor(1000 / sectionTitles.length),
          })),
        };
      }
      // Analogy call: must route before the default branch too, same reason.
      if (prompt.startsWith('Write ANALOGY')) return opts.analogies ?? [];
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

// Two body sections ('Merge sort', 'Bubble sort') so two analogies can splice in.
const ANALOGY_SCRIPT = {
  scenes: [
    { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Sorting'], narration: 'This review covers sorting.' },
    { sectionTitle: 'Merge sort', originalSlide: 2, narration: 'This diagram shows the merge step.' },
    { sectionTitle: 'Bubble sort', slideTitle: 'Bubble sort', slideBullets: ['compare', 'swap'], narration: 'Bubble sort compares neighbors.' },
    { sectionTitle: 'Key takeaways', slideTitle: 'If you remember nothing else', slideBullets: ['compare'], narration: 'Remember the invariants.' },
  ],
  qa: [],
};

// Valid proposals (25-120 narration words, 1-2 bullets) for both body sections.
const ANALOGIES = [
  {
    sectionTitle: 'Merge sort',
    title: 'Shuffling two sorted card piles',
    bullets: ['Two already-sorted piles', 'One sorted deck'],
    imagePrompt: 'Two neat piles of playing cards being interleaved into a single pile on a table',
    narration:
      'Think of two piles of cards that are each already in order. You look at the top card of both piles, take whichever is smaller, and drop it on a new pile. Repeat until both piles are empty and the new pile is sorted.',
  },
  {
    sectionTitle: 'Bubble sort',
    title: 'Bubbles rising in a glass',
    bullets: ['The lightest rises first'],
    imagePrompt: 'Bubbles rising slowly through a tall glass of soda toward the surface',
    narration:
      'Picture bubbles in a tall glass of soda. Each bubble trades places with the heavier liquid just above it, over and over, until the lightest bubbles have risen all the way to the top and everything has settled into order.',
  },
];

/** Scene indices the analogies land on after splicing (openers of their sections). */
const ANALOGY_INDICES = [1, 3];

function fakeImages(
  onCall: (call: number) => void = () => {}
): ImageGenerator & { calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    async generateImage() {
      calls++;
      onCall(calls);
      return fs.readFileSync(fixturePng());
    },
  };
}

/** Bytes only a real generateImage return would produce (fallback renders differ). */
function isGeneratedImage(filePath: string): boolean {
  return fs.readFileSync(filePath).equals(fs.readFileSync(fixturePng()));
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
    expect(readArtifactSelection(jobId, 'generated_slide_0')?.outcome).toBe('available');
    expect(readArtifactSelection(jobId, 'generated_slide_1')).toBeNull();
    expect(readArtifactSelection(jobId, 'generated_slide_2')?.outcome).toBe('available');
    // no qa audio was synthesized
    expect(fs.existsSync(path.join(process.env.JOBS_DATA_DIR!, jobId, 'work', 'audio', 'qa.mp3'))).toBe(false);
    // v5: chapters are section-aware and read as a table of contents
    const chaptersTxt = execSync(`ffprobe -v error -show_chapters -of json "${job.outputPath}"`).toString();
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
    await expect(orch.processJob(jobId)).rejects.toThrow(/could not parse transcript/i);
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
    const version = path.basename(path.dirname(job.outputPath!));
    expect(manifest.scenes.map((s) => s.thumbUrl)).toEqual([
      `/outputs/${jobId}/${version}/thumbs/scene-000.png`,
      `/outputs/${jobId}/${version}/thumbs/scene-001.png`,
      `/outputs/${jobId}/${version}/thumbs/scene-002.png`,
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

describe('v11 analogy illustrations (fake image generator)', () => {
  const analogyGenerator = (outlineSections = ['Merge sort', 'Bubble sort']) =>
    fakeGenerator(ANALOGY_SCRIPT, { analogies: ANALOGIES, outlineSections });

  /** sortedSlidePngs is private; deck-page indexing correctness is worth asserting directly. */
  const deckPngs = (orch: ProcessingOrchestrator, jobId: string): string[] =>
    (orch as unknown as { sortedSlidePngs(id: string): string[] }).sortedSlidePngs(jobId);

  it('illustrates analogy scenes and marks them in the manifest', async () => {
    const images = fakeImages();
    const orch = new ProcessingOrchestrator({
      generator: analogyGenerator(), imageGenerator: images, tts: fakeTts,
    });
    const jobId = await orch.prepareJob({ slides: deck(), lectureContext: { audienceLevel: 'undergraduate' } });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.errorMessage).toBeUndefined();
    expect(job.status).toBe('COMPLETED');
    expect(images.calls()).toBe(2);

    for (const i of ANALOGY_INDICES) {
      expect(fs.existsSync(analogySlidePath(jobId, i))).toBe(true);
      expect(isGeneratedImage(analogySlidePath(jobId, i))).toBe(true);
      // Analogy scenes never also get a gen- slide.
      expect(fs.existsSync(genSlidePath(jobId, i))).toBe(false);
    }
    expect(artifactTypes(jobId)).toContain('slide/1');

    const manifest = JSON.parse(
      fs.readFileSync(outputsPath(jobId, 'scenes.json'), 'utf-8')
    ) as SceneManifest;
    expect(manifest.scenes).toHaveLength(6);
    expect(manifest.scenes.filter((s) => s.kind === 'analogy').map((s) => s.index)).toEqual(ANALOGY_INDICES);
    expect(manifest.scenes[1].title).toBe('Shuffling two sorted card piles');
    // Non-analogy entries omit the field entirely rather than writing null/undefined.
    for (const s of manifest.scenes) {
      if (!ANALOGY_INDICES.includes(s.index)) expect('kind' in s).toBe(false);
    }

    // Deck-page listing must never pick up analogy-*.png (would corrupt page indexing).
    const pages = deckPngs(orch, jobId);
    expect(pages).toHaveLength(2);
    expect(pages.some((p) => path.basename(p).startsWith('analogy'))).toBe(false);
  }, 180_000);

  it('falls back to text slides for every analogy after a hard image quota error', async () => {
    const images = fakeImages(() => {
      throw new HardQuotaExhaustedError('429 RESOURCE_EXHAUSTED ... "limit": 0 ...');
    });
    const orch = new ProcessingOrchestrator({
      // Outline omits 'Bubble sort' → a script-stage warning that must survive.
      generator: analogyGenerator(['Merge sort']), imageGenerator: images, tts: fakeTts,
    });
    const jobId = await orch.prepareJob({ slides: deck(), lectureContext: {} });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.status).toBe('COMPLETED');
    expect(job.errorMessage).toBeUndefined();
    // Hard quota never clears: one attempt for the whole job.
    expect(images.calls()).toBe(1);
    for (const i of ANALOGY_INDICES) {
      expect(fs.existsSync(analogySlidePath(jobId, i))).toBe(true);
      expect(fs.statSync(analogySlidePath(jobId, i)).size).toBeGreaterThan(0);
      expect(isGeneratedImage(analogySlidePath(jobId, i))).toBe(false);
    }
    const quota = job.warnings!.filter((w) => w.includes('Analogy illustrations unavailable (image quota)'));
    expect(quota).toHaveLength(1);
    expect(quota[0]).toContain('Enable billing on the Gemini key to get illustrations.');
    expect(job.warnings!.some((w) => w.includes('invented sections'))).toBe(true);
  }, 180_000);

  it('falls back for one failed scene and keeps illustrating the rest', async () => {
    const images = fakeImages((call) => {
      if (call === 1) throw new Error('image model returned no image part');
    });
    const orch = new ProcessingOrchestrator({
      generator: analogyGenerator(), imageGenerator: images, tts: fakeTts,
    });
    const jobId = await orch.prepareJob({ slides: deck(), lectureContext: {} });
    await orch.processJob(jobId);

    const job = getJob(jobId)!;
    expect(job.status).toBe('COMPLETED');
    expect(images.calls()).toBe(2);
    expect(isGeneratedImage(analogySlidePath(jobId, 1))).toBe(false); // fallback
    expect(isGeneratedImage(analogySlidePath(jobId, 3))).toBe(true);  // real image
    expect(job.warnings!.some((w) => w.includes('Analogy illustration failed') && w.includes('Merge sort'))).toBe(true);
    expect(job.warnings!.some((w) => w.includes('image quota'))).toBe(false);
  }, 180_000);

  it('reuses selected analogy images on a resumed run', async () => {
    const images = fakeImages();
    const orch = new ProcessingOrchestrator({ generator: analogyGenerator(), imageGenerator: images, tts: fakeTts });
    const jobId = await orch.prepareJob({ slides: deck(), lectureContext: {} });
    const dispatch = markInputsReady(jobId, { slidesPath: getJob(jobId)!.slidesPath });
    const claim = claimRun(jobId, dispatch.generation, 'analogy-test', Date.now());
    if (claim.status !== 'claimed') throw new Error('Claim failed');
    const stage = orch as unknown as {
      runParsing(run: Run): Promise<void>;
      runScriptGeneration(run: Run): Promise<void>;
      runAnalogyImages(run: Run): Promise<void>;
    };
    await stage.runParsing(claim.run);
    await stage.runScriptGeneration(claim.run);
    await stage.runAnalogyImages(claim.run);
    const selected = ANALOGY_INDICES.map(i => readArtifactSelection(jobId, `slide/${i}`));
    await stage.runAnalogyImages(claim.run);
    expect(ANALOGY_INDICES.map(i => readArtifactSelection(jobId, `slide/${i}`))).toEqual(selected);
    expect(images.calls()).toBe(2);
    expect(getJob(jobId)!.warnings?.some((w) => w.includes('Analogy illustration'))).not.toBe(true);
  }, 180_000);
});
