import fs from 'fs';
import path from 'path';
import {
  createJob, getJob, updateJobProgress, updateJobPaths, updateJobDuration,
  failJob, completeJob, saveArtifact, setJobWarnings, setJobTarget,
  createSegmentsFromTranscript, getSegments, getSegmentCount,
} from '@/lib/db';
import { parseZoomTranscript } from '@/lib/transcript';
import { renderPdfToPngs, extractPdfText, convertPptxToPdf } from '@/lib/slides/pdf';
import { renderGeneratedSlide } from '@/lib/slides/generate';
import { generateReviewScript } from '@/lib/script/generate';
import { validateReviewScript } from '@/lib/script/schema';
import {
  createGeminiClient, HardQuotaExhaustedError, ImageGenerator, JsonGenerator,
  ANALOGY_IMAGE_STYLE, REVIEW_SYSTEM_PROMPT,
} from '@/lib/gemini';
import { EdgeTtsEngine } from '@/lib/tts/edgeTts';
import { TtsEngine } from '@/lib/tts/types';
import {
  renderScene, concatScenes, buildChapterMetadata, addChapters, validateRender, makeThumbnail,
  leadInMsFor,
} from '@/lib/render/video';
import { getVideoDuration } from '@/lib/ffmpeg';
import { jobsDataDir, outputsDir } from '@/lib/paths';
import {
  Job, JobStage, LectureContext, LectureScript, QuizManifest, ReviewMode, Scene,
  SceneManifest, SceneManifestEntry,
} from '@/lib/types';

export interface JobInputs {
  slides: { name: string; content: Buffer };
  transcript?: { name: string; content: Buffer } | null;
  notes?: { name: string; content: Buffer } | null;
  lectureContext: Partial<LectureContext>;
  mode?: ReviewMode;
}

export interface OrchestratorDeps {
  generator?: JsonGenerator | null;
  imageGenerator?: ImageGenerator | null;
  tts?: TtsEngine;
}

/** Pushed once per job when the image quota is hard-exhausted (never clears on retry). */
const QUOTA_WARNING =
  'Analogy illustrations unavailable (image quota) — analogy scenes use styled text slides. ' +
  'Enable billing on the Gemini key to get illustrations.';

/** Deck caps (fail fast, clear message); stricter than Gemini's own limits by design. */
const MAX_DECK_BYTES = 32 * 1024 * 1024;
export const MAX_DECK_PAGES = 100;

function formatTimestamp(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export class ProcessingOrchestrator {
  constructor(private deps: OrchestratorDeps = {}) {}

  private dirs(jobId: string) {
    const root = path.join(jobsDataDir(), jobId);
    return {
      inputs: path.join(root, 'inputs'),
      work: path.join(root, 'work'),
      slides: path.join(root, 'work', 'slides'),
      audio: path.join(root, 'work', 'audio'),
      video: path.join(root, 'work', 'video'),
      outputs: path.join(outputsDir(), jobId),
    };
  }

  /** Persist input files and create the job row. Does NOT start processing. */
  async prepareJob(inputs: JobInputs): Promise<string> {
    if (inputs.slides.content.length > MAX_DECK_BYTES) {
      throw new Error('Slide deck exceeds the 32MB limit. Export a smaller PDF and re-upload.');
    }
    const job = createJob(inputs.slides.name || 'slides.pdf', inputs.lectureContext, inputs.mode ?? 'standard');
    const d = this.dirs(job.id);
    for (const dir of Object.values(d)) fs.mkdirSync(dir, { recursive: true });

    try {
      const isPptx = /\.pptx$/i.test(inputs.slides.name || '');
      const rawPath = path.join(d.inputs, isPptx ? 'slides.pptx' : 'slides.pdf');
      fs.writeFileSync(rawPath, inputs.slides.content);
      const paths: Parameters<typeof updateJobPaths>[1] = {
        slidesPath: isPptx ? await convertPptxToPdf(rawPath, d.inputs) : rawPath,
      };

      if (inputs.transcript) {
        const ext = path.extname(inputs.transcript.name || '') || '.txt';
        const transcriptPath = path.join(d.inputs, `transcript${ext}`);
        fs.writeFileSync(transcriptPath, inputs.transcript.content);
        paths.transcriptPath = transcriptPath;
      }
      if (inputs.notes) {
        const notesPath = path.join(d.inputs, 'notes.txt');
        fs.writeFileSync(notesPath, inputs.notes.content);
        paths.notesPath = notesPath;
      }
      updateJobPaths(job.id, paths);
      return job.id;
    } catch (err) {
      // Never leave an orphaned UPLOADED row (e.g. PPTX conversion without soffice).
      failJob(job.id, err instanceof Error ? err.message : String(err), 'UPLOADED');
      throw err;
    }
  }

  /** prepareJob + fire-and-forget processing (API entry point). */
  async startJob(inputs: JobInputs): Promise<string> {
    const jobId = await this.prepareJob(inputs);
    void this.processJob(jobId);
    return jobId;
  }

  async resumeJob(jobId: string): Promise<void> {
    if (!getJob(jobId)) throw new Error(`Job ${jobId} not found`);
    void this.processJob(jobId);
  }

  /** Run all remaining stages. Each stage skips itself if its outputs already exist. */
  async processJob(jobId: string): Promise<void> {
    try {
      await this.runParsing(jobId);
      await this.runScriptGeneration(jobId);
      await this.runAnalogyImages(jobId);
      await this.runAudioSynthesis(jobId);
      await this.runVideoRender(jobId);
    } catch (err) {
      const stage = (getJob(jobId)?.status ?? 'UPLOADED') as JobStage;
      failJob(jobId, err instanceof Error ? err.message : String(err), stage);
      console.error(`[orchestrator] job ${jobId} failed at ${stage}:`, err);
    }
  }

  private mustGet(jobId: string): Job {
    const job = getJob(jobId);
    if (!job) throw new Error(`Job ${jobId} not found`);
    return job;
  }

  private slideTextsPath(jobId: string): string {
    return path.join(this.dirs(jobId).slides, 'slide_texts.json');
  }

  private loadScript(job: Job): LectureScript {
    if (!job.scriptPath || !fs.existsSync(job.scriptPath)) {
      throw new Error('script.json missing — cannot continue');
    }
    const pageCount = this.sortedSlidePngs(job.id).length;
    return validateReviewScript(JSON.parse(fs.readFileSync(job.scriptPath, 'utf-8')), pageCount);
  }

  /** Rendered deck pages only (pdftoppm zero-pads, so lexical sort == page order).
   *  Generated review slides use the gen- prefix and are deliberately excluded. */
  private sortedSlidePngs(jobId: string): string[] {
    const dir = this.dirs(jobId).slides;
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('slide') && f.endsWith('.png'))
      .sort()
      .map((f) => path.join(dir, f));
  }

  private genSlidePath(jobId: string, sceneIndex: number): string {
    return path.join(this.dirs(jobId).slides, `gen-${String(sceneIndex).padStart(3, '0')}.png`);
  }

  private analogySlidePath(jobId: string, sceneIndex: number): string {
    return path.join(this.dirs(jobId).slides, `analogy-${String(sceneIndex).padStart(3, '0')}.png`);
  }

  /** Analogy illustration (or its text fallback) for analogy scenes; deck page for
   *  originalSlide scenes; generated review slide otherwise. */
  private scenePng(jobId: string, scene: Scene, sceneIndex: number, slidePngs: string[]): string {
    if (scene.kind === 'analogy') {
      return this.analogySlidePath(jobId, sceneIndex);
    }
    if (scene.originalSlide) {
      return slidePngs[Math.min(scene.originalSlide - 1, slidePngs.length - 1)];
    }
    return this.genSlidePath(jobId, sceneIndex);
  }

  private async withRetries<T>(attempts: number, fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        console.warn(`[orchestrator] attempt ${i + 1}/${attempts} failed:`, err);
      }
    }
    throw lastErr;
  }

  // ---- Stage 1: PARSING_INPUTS ------------------------------------------

  private async runParsing(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    let didWork = false;

    // ---- Transcript block (optional input): skip if absent or already parsed ----
    if (job.transcriptPath && getSegmentCount(jobId) === 0) {
      updateJobProgress(jobId, 'PARSING_INPUTS', 5, 'Parsing transcript');
      const raw = fs.readFileSync(job.transcriptPath, 'utf-8');
      const segments = parseZoomTranscript(raw);
      if (segments.length === 0) {
        throw new Error(
          'Could not parse transcript: no timestamped segments found. Supported formats: VTT, SRT, Whisper JSON, or timestamped TXT — plain prose without timestamps is not supported.'
        );
      }
      createSegmentsFromTranscript(jobId, segments);
      updateJobDuration(jobId, segments[segments.length - 1].end);
      saveArtifact(jobId, 'transcript', job.transcriptPath, 'PARSING_INPUTS');
      didWork = true;
    }

    // ---- Slides block (required input): run when outputs are missing ----
    if (!job.slidesPath) throw new Error('Job has no slide deck — slides are required.');
    const slideOutputsMissing =
      !fs.existsSync(this.slideTextsPath(jobId)) || this.sortedSlidePngs(jobId).length === 0;
    if (slideOutputsMissing) {
      updateJobProgress(jobId, 'PARSING_INPUTS', 12, 'Rendering slide deck');
      // Clear stale deck pages from a crashed attempt so re-renders never mix.
      for (const png of this.sortedSlidePngs(jobId)) fs.rmSync(png, { force: true });
      const pngs = await renderPdfToPngs(job.slidesPath, this.dirs(jobId).slides);
      if (pngs.length === 0) throw new Error('Slide PDF rendered zero pages');
      if (pngs.length > MAX_DECK_PAGES) {
        throw new Error(`Slide deck has ${pngs.length} pages; the limit is ${MAX_DECK_PAGES}. Split the deck and re-upload.`);
      }
      const texts = await extractPdfText(job.slidesPath);
      fs.writeFileSync(this.slideTextsPath(jobId), JSON.stringify(texts));
      saveArtifact(jobId, 'slides', this.slideTextsPath(jobId), 'PARSING_INPUTS');
      didWork = true;
    }

    if (didWork) updateJobProgress(jobId, 'PARSING_INPUTS', 20, 'Inputs parsed');
  }

  // ---- Stage 2: SCRIPT_GENERATION ---------------------------------------

  private async runScriptGeneration(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    const scriptPath = path.join(this.dirs(jobId).work, 'script.json');
    if (job.scriptPath && fs.existsSync(job.scriptPath)) return; // resume

    updateJobProgress(jobId, 'SCRIPT_GENERATION', 25, 'Writing the review script');
    const generator = this.deps.generator ?? createGeminiClient(REVIEW_SYSTEM_PROMPT);
    if (!generator) {
      throw new Error('GOOGLE_API_KEY is not configured — script generation requires the Gemini API.');
    }
    const deckPdf = fs.readFileSync(job.slidesPath!);
    const pageCount = this.sortedSlidePngs(jobId).length;
    const segments = getSegments(jobId);
    const notesText =
      job.notesPath && fs.existsSync(job.notesPath) ? fs.readFileSync(job.notesPath, 'utf-8') : null;

    const { script, warnings, targetWords, targetRationale, quiz } = await generateReviewScript(generator, {
      context: job.lectureContext,
      deckPdf,
      pageCount,
      segments: segments.length > 0 ? segments : null,
      notesText,
      mode: job.mode,
    });
    setJobTarget(jobId, targetWords, targetRationale);
    for (const w of warnings) console.warn(`[orchestrator] job ${jobId}: ${w}`);
    if (warnings.length > 0) setJobWarnings(jobId, warnings);

    updateJobProgress(jobId, 'SCRIPT_GENERATION', 38, 'Rendering review slides');
    for (let i = 0; i < script.scenes.length; i++) {
      const s = script.scenes[i];
      if (s.originalSlide) continue; // deck page displayed verbatim
      if (s.kind === 'analogy') continue; // runAnalogyImages owns analogy-NNN.png
      await renderGeneratedSlide(
        s.slideTitle ?? `Part ${i + 1}`,
        s.slideBullets ?? [],
        this.genSlidePath(jobId, i),
        i + 1
      );
    }

    fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2));
    updateJobPaths(jobId, { scriptPath });
    saveArtifact(jobId, 'script', scriptPath, 'SCRIPT_GENERATION');

    if (quiz && quiz.length > 0) {
      const quizManifest: QuizManifest = { version: 1, jobId, questions: quiz };
      const quizPath = path.join(this.dirs(jobId).work, 'quiz.json');
      fs.writeFileSync(quizPath, JSON.stringify(quizManifest, null, 2));
      saveArtifact(jobId, 'quiz', quizPath, 'SCRIPT_GENERATION');
    }

    updateJobProgress(
      jobId, 'SCRIPT_GENERATION', 45,
      warnings.length > 0 ? `Script ready — ${warnings[0]}` : 'Script ready'
    );
  }

  // ---- Stage 2b: analogy illustrations (still SCRIPT_GENERATION) ---------

  /** Append to the job's existing warnings — script-stage warnings must survive. */
  private appendWarnings(jobId: string, warnings: string[]): void {
    if (warnings.length === 0) return;
    for (const w of warnings) console.warn(`[orchestrator] job ${jobId}: ${w}`);
    setJobWarnings(jobId, [...(this.mustGet(jobId).warnings ?? []), ...warnings]);
  }

  private static fileReady(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
  }

  /**
   * Illustrate each analogy scene. Pure enhancement: every failure path degrades
   * to the styled text slide, so analogy-NNN.png always exists when this returns
   * and no failure here can fail the job. Stays in SCRIPT_GENERATION — there is
   * no separate JobStage for it.
   */
  private async runAnalogyImages(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    const script = this.loadScript(job);
    const targets = script.scenes
      .map((scene, index) => ({ scene, index }))
      .filter(({ scene }) => scene.kind === 'analogy');
    if (targets.length === 0) return;

    // Quiet resume (mirrors the audio stage): no progress writes, so a resumed
    // COMPLETED job never flips back to SCRIPT_GENERATION.
    if (targets.every(({ index }) => ProcessingOrchestrator.fileReady(this.analogySlidePath(jobId, index)))) {
      return;
    }

    updateJobProgress(jobId, 'SCRIPT_GENERATION', 45, 'Illustrating analogies…');
    const generator = this.deps.imageGenerator ?? createGeminiClient();
    const warnings: string[] = [];
    // Latches on hard quota / missing key: no further generateImage calls this job.
    let imagesDisabled = false;
    if (!generator) {
      imagesDisabled = true;
      warnings.push(
        'Analogy illustrations unavailable (no Gemini API key) — analogy scenes use styled text slides.'
      );
    }

    for (const { scene, index } of targets) {
      const out = this.analogySlidePath(jobId, index);
      if (ProcessingOrchestrator.fileReady(out)) continue; // resume
      if (generator && !imagesDisabled && scene.imagePrompt) {
        try {
          const png = await generator.generateImage(`${scene.imagePrompt}\n\n${ANALOGY_IMAGE_STYLE}`);
          if (png.length === 0) throw new Error('image generation returned zero bytes');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, png);
          continue;
        } catch (err) {
          if (err instanceof HardQuotaExhaustedError) {
            imagesDisabled = true;
            warnings.push(QUOTA_WARNING);
          } else {
            console.warn(`[orchestrator] analogy image failed for scene ${index}:`, err);
            warnings.push(
              `Analogy illustration failed for “${scene.sectionTitle || scene.slideTitle || `scene ${index + 1}`}” — ` +
              'that scene uses a styled text slide.'
            );
          }
        }
      }
      await renderGeneratedSlide(scene.slideTitle ?? `Part ${index + 1}`, scene.slideBullets ?? [], out, index + 1);
    }

    this.appendWarnings(jobId, warnings);
    saveArtifact(jobId, 'analogy_images', this.analogySlidePath(jobId, targets[0].index), 'SCRIPT_GENERATION');
  }

  // ---- Stage 3: AUDIO_SYNTHESIS -----------------------------------------

  private narrationItems(script: LectureScript): { key: string; text: string }[] {
    // v4: scenes only. Student Q&A ships as the text digest, never as video audio.
    return script.scenes.map((s, i) => ({
      key: `scene_${String(i).padStart(3, '0')}`,
      text: s.narration,
    }));
  }

  private async runAudioSynthesis(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    const script = this.loadScript(job);
    const tts = this.deps.tts ?? new EdgeTtsEngine();
    const items = this.narrationItems(script);
    const audioDir = this.dirs(jobId).audio;

    // Method-level resume: nothing to do → return WITHOUT progress writes so a
    // resumed COMPLETED job never flips back to AUDIO_SYNTHESIS.
    const allAudioReady = items.every((it) => {
      const out = path.join(audioDir, `${it.key}.mp3`);
      return fs.existsSync(out) && fs.statSync(out).size > 0;
    });
    if (allAudioReady) return;

    for (let i = 0; i < items.length; i++) {
      const out = path.join(audioDir, `${items[i].key}.mp3`);
      if (fs.existsSync(out) && fs.statSync(out).size > 0) continue; // resume
      updateJobProgress(
        jobId, 'AUDIO_SYNTHESIS',
        45 + Math.round((30 * i) / items.length),
        `Synthesizing narration ${i + 1}/${items.length}`
      );
      await this.withRetries(3, () => tts.synthesize(items[i].text, out));
    }
    saveArtifact(jobId, 'scene_audio', path.join(audioDir, `${items[0].key}.mp3`), 'AUDIO_SYNTHESIS');
    updateJobProgress(jobId, 'AUDIO_SYNTHESIS', 75, 'Narration synthesized');
  }

  // ---- Stage 4: VIDEO_RENDER --------------------------------------------

  private async runVideoRender(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    if (job.status === 'COMPLETED' && job.outputPath && fs.existsSync(job.outputPath)) return;
    const script = this.loadScript(job);
    const d = this.dirs(jobId);
    const slidePngs = this.sortedSlidePngs(jobId);
    if (slidePngs.length === 0) throw new Error('No slide images found for rendering');

    updateJobProgress(jobId, 'VIDEO_RENDER', 78, 'Rendering scenes');
    const thumbsDir = path.join(d.outputs, 'thumbs');
    fs.mkdirSync(thumbsDir, { recursive: true }); // also creates d.outputs
    const sceneFiles: string[] = [];
    const chapters: { title: string; start: number; end: number }[] = [];
    const manifestScenes: SceneManifestEntry[] = [];
    let t = 0;
    let prevSectionTitle: string | null = null;

    const sectionIndex = new Map<string, number>();
    for (const s of script.scenes) {
      if (s.sectionTitle && !sectionIndex.has(s.sectionTitle)) {
        sectionIndex.set(s.sectionTitle, sectionIndex.size + 1);
      }
    }

    for (let i = 0; i < script.scenes.length; i++) {
      const scene = script.scenes[i];
      const png = this.scenePng(jobId, scene, i, slidePngs);
      const audio = path.join(d.audio, `scene_${String(i).padStart(3, '0')}.mp3`);
      const out = path.join(d.video, `scene_${String(i).padStart(3, '0')}.mp4`);
      const leadInMs = leadInMsFor(prevSectionTitle, scene.sectionTitle);
      if (!fs.existsSync(out)) await renderScene(png, audio, out, leadInMs);
      prevSectionTitle = scene.sectionTitle ?? null;
      const dur = await getVideoDuration(out);
      const label = scene.slideTitle ?? (scene.originalSlide ? `Slide ${scene.originalSlide}` : `Part ${i + 1}`);
      chapters.push({
        title: scene.sectionTitle ? `${sectionIndex.get(scene.sectionTitle)}. ${scene.sectionTitle} — ${label}` : label,
        start: t,
        end: t + dur,
      });
      const thumbName = `scene-${String(i).padStart(3, '0')}.png`;
      const thumbPath = path.join(thumbsDir, thumbName);
      if (!fs.existsSync(thumbPath)) await makeThumbnail(png, thumbPath);
      manifestScenes.push({
        index: i,
        start: t,
        end: t + dur,
        sectionTitle: scene.sectionTitle ?? '',
        title: label,
        narration: scene.narration,
        thumbUrl: `/outputs/${jobId}/thumbs/${thumbName}`,
        // Omitted (not undefined) for non-analogy scenes so scenes.json stays clean.
        ...(scene.kind === 'analogy' ? { kind: 'analogy' as const } : {}),
      });
      t += dur;
      sceneFiles.push(out);
      updateJobProgress(
        jobId, 'VIDEO_RENDER',
        78 + Math.round((16 * (i + 1)) / script.scenes.length),
        `Rendered scene ${i + 1}/${script.scenes.length}`
      );
    }

    updateJobProgress(jobId, 'VIDEO_RENDER', 94, 'Stitching final video');
    const joined = path.join(d.video, 'joined.mp4');
    await concatScenes(sceneFiles, joined, d.video);
    const metaPath = path.join(d.video, 'chapters.txt');
    fs.writeFileSync(metaPath, buildChapterMetadata(chapters));
    const finalPath = path.join(d.outputs, 'condensed_lecture.mp4');
    await addChapters(joined, metaPath, finalPath);
    await validateRender(finalPath, t);

    saveArtifact(jobId, 'final_video', finalPath, 'VIDEO_RENDER');

    // Scene manifest powers the study player (timeline, narration, thumbnails).
    const manifest: SceneManifest = { version: 1, jobId, duration: t, scenes: manifestScenes };
    const scenesJsonPath = path.join(d.outputs, 'scenes.json');
    fs.writeFileSync(scenesJsonPath, JSON.stringify(manifest, null, 2));
    saveArtifact(jobId, 'scenes_manifest', scenesJsonPath, 'VIDEO_RENDER');

    // Quiz manifest is optional (degrades to a warning in SCRIPT_GENERATION) —
    // copy it to the outputs dir only when SCRIPT_GENERATION actually wrote one.
    const quizWorkPath = path.join(d.work, 'quiz.json');
    if (fs.existsSync(quizWorkPath)) {
      fs.copyFileSync(quizWorkPath, path.join(d.outputs, 'quiz.json'));
    }

    let qaDigestPath: string | null = null;
    if (script.qa.length > 0) {
      qaDigestPath = path.join(d.outputs, 'qa_digest.md');
      fs.writeFileSync(qaDigestPath, this.buildQaDigest(job, script));
      saveArtifact(jobId, 'qa_digest', qaDigestPath, 'VIDEO_RENDER');
    }
    completeJob(jobId, finalPath, qaDigestPath, t);
  }

  private buildQaDigest(job: Job, script: LectureScript): string {
    const header = `# Student Q&A — ${job.lectureContext.lectureTopic || job.originalFilename}\n`;
    const items = script.qa
      .map(
        (q, i) =>
          `## Q${i + 1} (at ${formatTimestamp(q.timestamp)} in the original)\n\n**Q:** ${q.question}\n\n**A:** ${q.answer}\n`
      )
      .join('\n');
    return `${header}\n${items}`;
  }
}

const globalForOrchestrator = globalThis as unknown as { __orchestrator?: ProcessingOrchestrator };

export function getOrchestrator(): ProcessingOrchestrator {
  if (!globalForOrchestrator.__orchestrator) {
    globalForOrchestrator.__orchestrator = new ProcessingOrchestrator();
  }
  return globalForOrchestrator.__orchestrator;
}
