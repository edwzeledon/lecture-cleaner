import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { inflateSync } from 'zlib';
import {
  createJob, getJob, updateJobPaths,
  failJob, completeJob, saveArtifact,
  getSegments, getSegmentCount, markInputsReady, claimRun, renewRun, markTerminalFailure, releaseRun,
  updateRunProgress, updateRunMetadata, replaceRunTranscript, withRunOwnership, readArtifactSelection, type Run,
} from '@/lib/db';
import { parseZoomTranscript } from '@/lib/transcript';
import { renderPdfToPngs, extractPdfText, convertPptxToPdf } from '@/lib/slides/pdf';
import { renderGeneratedSlide } from '@/lib/slides/generate';
import { generateFinalReviewScript, generateReviewQuiz } from '@/lib/script/generate';
import { artifactFingerprint, getSelectedArtifact, publishArtifact, selectUnavailableQuiz } from '@/lib/processing/artifact-store';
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

function validatePng(file: string): void {
  const data = fs.readFileSync(file);
  if (!data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid PNG');
  let pos = 8; let end = false; let header = false; const chunks: Buffer[] = [];
  while (pos + 12 <= data.length) {
    const length = data.readUInt32BE(pos); const type = data.toString('ascii', pos + 4, pos + 8);
    if (pos + length + 12 > data.length) throw new Error('Truncated PNG');
    let crc = 0xffffffff;
    for (const byte of data.subarray(pos + 4, pos + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    if (((crc ^ 0xffffffff) >>> 0) !== data.readUInt32BE(pos + 8 + length)) throw new Error('Invalid PNG checksum');
    if (type === 'IHDR') {
      if (pos !== 8 || length !== 13 || !data.readUInt32BE(pos + 8) || !data.readUInt32BE(pos + 12)) throw new Error('Invalid PNG header');
      header = true;
    }
    if (type === 'IDAT') chunks.push(data.subarray(pos + 8, pos + 8 + length));
    pos += length + 12;
    if (type === 'IEND') { end = true; break; }
  }
  if (!header || !end || pos !== data.length || !chunks.length || !inflateSync(Buffer.concat(chunks)).length) throw new Error('Invalid PNG');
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

  /** Compatibility entry point for existing callers. */
  async processJob(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    if (job.status === 'UPLOADED') {
      if (!job.slidesPath && !job.transcriptPath) return;
      try { markInputsReady(jobId, { slidesPath: job.slidesPath, transcriptPath: job.transcriptPath, notesPath: job.notesPath }); }
      catch { return; }
    }
    const current = this.mustGet(jobId);
    const claim = claimRun(jobId, current.queueGeneration, randomUUID(), Date.now());
    if (claim.status !== 'claimed') return;
    // This compatibility entry point owns its claim; worker-driven processRun
    // receives its heartbeat from the worker instead.
    const heartbeat = setInterval(() => {
      try {
        if (!renewRun(jobId, claim.run.generation, claim.run.token, Date.now())) clearInterval(heartbeat);
      } catch (err) {
        console.error(`[orchestrator] failed to renew job ${jobId} lease:`, err);
      }
    }, 15_000);
    heartbeat.unref();
    try { await this.processRun(claim.run); }
    catch (err) {
      const stage = (getJob(jobId)?.status ?? 'UPLOADED') as JobStage;
      markTerminalFailure(jobId, claim.run.generation, err instanceof Error ? err.message : String(err), stage, claim.run.token);
      console.error(`[orchestrator] job ${jobId} failed at ${stage}:`, err);
    } finally { clearInterval(heartbeat); releaseRun(claim.run); }
  }

  /** Claimed-entry API; errors propagate so the queue can retry. */
  async processRun(run: Run): Promise<void> {
    this.owned(run, () => {});
    await this.runParsing(run);
    await this.runScriptGeneration(run);
    await this.runAnalogyImages(run);
    await this.runAudioSynthesis(run);
    await this.runVideoRender(run);
  }

  private progress(run: Run, stage: JobStage, progress: number, step: string): void {
    if (!updateRunProgress(run, stage, progress, step)) throw new Error('Run lost ownership');
  }

  private owned(run: Run, fn: () => void): void {
    if (!withRunOwnership(run, fn)) throw new Error('Run lost ownership');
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
    const selected = readArtifactSelection(jobId, `generated_slide_${sceneIndex}`);
    return selected?.outcome === 'available' ? selected.filePath : this.genSlidePath(jobId, sceneIndex);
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

  private async runParsing(run: Run): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    let didWork = false;

    // ---- Transcript block (optional input): skip if absent or already parsed ----
    if (job.transcriptPath && getSegmentCount(jobId) === 0) {
      this.progress(run, 'PARSING_INPUTS', 5, 'Parsing transcript');
      const raw = fs.readFileSync(job.transcriptPath, 'utf-8');
      const segments = parseZoomTranscript(raw);
      if (segments.length === 0) {
        throw new Error(
          'Could not parse transcript: no timestamped segments found. Supported formats: VTT, SRT, Whisper JSON, or timestamped TXT — plain prose without timestamps is not supported.'
        );
      }
      if (!replaceRunTranscript(run, segments)) throw new Error('Run lost ownership');
      this.owned(run, () => saveArtifact(jobId, 'transcript', job.transcriptPath!, 'PARSING_INPUTS'));
      didWork = true;
    }

    // ---- Slides block (required input): run when outputs are missing ----
    if (!job.slidesPath) throw new Error('Job has no slide deck — slides are required.');
    const slideOutputsMissing =
      !fs.existsSync(this.slideTextsPath(jobId)) || this.sortedSlidePngs(jobId).length === 0;
    if (slideOutputsMissing) {
      this.progress(run, 'PARSING_INPUTS', 12, 'Rendering slide deck');
      const tempDir = fs.mkdtempSync(path.join(this.dirs(jobId).work, '.parse-'));
      try {
        const pngs = await renderPdfToPngs(job.slidesPath, tempDir);
        if (pngs.length === 0) throw new Error('Slide PDF rendered zero pages');
        if (pngs.length > MAX_DECK_PAGES) {
          throw new Error(`Slide deck has ${pngs.length} pages; the limit is ${MAX_DECK_PAGES}. Split the deck and re-upload.`);
        }
        const texts = await extractPdfText(job.slidesPath);
        this.owned(run, () => {
          for (const png of this.sortedSlidePngs(jobId)) fs.rmSync(png, { force: true });
          for (const png of pngs) fs.renameSync(png, path.join(this.dirs(jobId).slides, path.basename(png)));
          fs.writeFileSync(this.slideTextsPath(jobId), JSON.stringify(texts));
          saveArtifact(jobId, 'slides', this.slideTextsPath(jobId), 'PARSING_INPUTS');
        });
        didWork = true;
      } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
    }

    if (didWork) this.progress(run, 'PARSING_INPUTS', 20, 'Inputs parsed');
  }

  // ---- Stage 2: SCRIPT_GENERATION ---------------------------------------

  private async runScriptGeneration(run: Run): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    const deckPdf = fs.readFileSync(job.slidesPath!);
    const pageCount = this.sortedSlidePngs(jobId).length;
    const segments = getSegments(jobId);
    const notesText = job.notesPath && fs.existsSync(job.notesPath) ? fs.readFileSync(job.notesPath, 'utf-8') : null;
    const scriptFingerprint = artifactFingerprint(['review-script-v1', deckPdf, JSON.stringify(job.lectureContext), job.mode,
      JSON.stringify(segments.map(({ start, end, speaker, text }) => ({ start, end, speaker, text }))), notesText ?? '']);
    let selected = await getSelectedArtifact(jobId, 'script', scriptFingerprint);
    let script: LectureScript;
    let warnings: string[] = [];
    const generator = this.deps.generator ?? createGeminiClient(REVIEW_SYSTEM_PROMPT);
    if (!selected || selected.outcome !== 'available') {
      this.progress(run, 'SCRIPT_GENERATION', 25, 'Writing the review script');
      if (!generator) throw new Error('GOOGLE_API_KEY is not configured — script generation requires the Gemini API.');
      const result = await generateFinalReviewScript(generator, { context: job.lectureContext, deckPdf, pageCount,
        segments: segments.length ? segments : null, notesText, mode: job.mode });
      script = validateReviewScript(result.script, pageCount);
      warnings = result.warnings;
      if (!updateRunMetadata(run, { targetWords: result.targetWords, targetRationale: result.targetRationale, warnings })) throw new Error('Run lost ownership');
    } else {
      try { script = validateReviewScript(JSON.parse(fs.readFileSync(selected.filePath, 'utf-8')), pageCount); }
      catch { throw new Error('Selected script is invalid'); }
    }

    // The selected image for each generated scene is tied to the final scene order and bytes.
    const scriptBytes = Buffer.from(JSON.stringify(script, null, 2));
    const scriptHash = artifactFingerprint([scriptBytes]);
    this.progress(run, 'SCRIPT_GENERATION', 38, 'Rendering review slides');
    for (let i = 0; i < script.scenes.length; i++) {
      const scene = script.scenes[i];
      if (scene.originalSlide || scene.kind === 'analogy') continue;
      const key = `generated_slide_${i}`;
      const fingerprint = artifactFingerprint(['generated-slide-v1', scriptHash, String(i)]);
      if (await getSelectedArtifact(jobId, key, fingerprint)) continue;
      const temp = path.join(this.dirs(jobId).slides, `.generated-${randomUUID()}.png`);
      await renderGeneratedSlide(scene.slideTitle ?? `Part ${i + 1}`, scene.slideBullets ?? [], temp, i + 1);
      const result = await publishArtifact(run, key, temp, fingerprint, async file => validatePng(file));
      if (result === 'lost-ownership') throw new Error('Run lost ownership');
    }
    if (!selected || selected.outcome !== 'available') {
      const temp = path.join(this.dirs(jobId).work, `.script-${randomUUID()}.json`);
      fs.writeFileSync(temp, scriptBytes);
      const published = await publishArtifact(run, 'script', temp, scriptFingerprint, async file => {
        validateReviewScript(JSON.parse(fs.readFileSync(file, 'utf-8')), pageCount);
      });
      if (published === 'lost-ownership') throw new Error('Run lost ownership');
      selected = published;
    }
    if (!selected || selected.outcome !== 'available') throw new Error('Script unavailable');
    if (!updateRunMetadata(run, { scriptPath: selected.filePath })) throw new Error('Run lost ownership');

    const quizFingerprint = artifactFingerprint(['quiz-prompt-v1', selected.sha256, artifactFingerprint([deckPdf])]);
    const quiz = await getSelectedArtifact(jobId, 'quiz', quizFingerprint);
    if (!quiz) {
      if (!generator) throw new Error('GOOGLE_API_KEY is not configured — quiz generation requires the Gemini API.');
      const result = await generateReviewQuiz(generator, script, deckPdf);
      if (!result.quiz) {
        if (!selectUnavailableQuiz(run, quizFingerprint, result.warning!)) throw new Error('Run lost ownership');
      } else {
        const temp = path.join(this.dirs(jobId).work, `.quiz-${randomUUID()}.json`);
        const manifest: QuizManifest = { version: 1, jobId, questions: result.quiz };
        fs.writeFileSync(temp, JSON.stringify(manifest, null, 2));
        const published = await publishArtifact(run, 'quiz', temp, quizFingerprint, async file => { JSON.parse(fs.readFileSync(file, 'utf-8')); });
        if (published === 'lost-ownership') throw new Error('Run lost ownership');
      }
    }
    this.progress(run, 'SCRIPT_GENERATION', 45, warnings.length ? `Script ready — ${warnings[0]}` : 'Script ready');
  }

  // ---- Stage 2b: analogy illustrations (still SCRIPT_GENERATION) ---------

  /** Append to the job's existing warnings — script-stage warnings must survive. */
  private appendWarnings(run: Run, warnings: string[]): void {
    const jobId = run.jobId;
    if (warnings.length === 0) return;
    for (const w of warnings) console.warn(`[orchestrator] job ${jobId}: ${w}`);
    if (!updateRunMetadata(run, { warnings })) throw new Error('Run lost ownership');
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
  private async runAnalogyImages(run: Run): Promise<void> {
    const jobId = run.jobId;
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

    this.progress(run, 'SCRIPT_GENERATION', 45, 'Illustrating analogies…');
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

    this.appendWarnings(run, warnings);
    this.owned(run, () => saveArtifact(jobId, 'analogy_images', this.analogySlidePath(jobId, targets[0].index)!, 'SCRIPT_GENERATION'));
  }

  // ---- Stage 3: AUDIO_SYNTHESIS -----------------------------------------

  private narrationItems(script: LectureScript): { key: string; text: string }[] {
    // v4: scenes only. Student Q&A ships as the text digest, never as video audio.
    return script.scenes.map((s, i) => ({
      key: `scene_${String(i).padStart(3, '0')}`,
      text: s.narration,
    }));
  }

  private async runAudioSynthesis(run: Run): Promise<void> {
    const jobId = run.jobId;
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
      this.progress(
        run, 'AUDIO_SYNTHESIS',
        45 + Math.round((30 * i) / items.length),
        `Synthesizing narration ${i + 1}/${items.length}`
      );
      await this.withRetries(3, () => tts.synthesize(items[i].text, out));
    }
    this.owned(run, () => saveArtifact(jobId, 'scene_audio', path.join(audioDir, `${items[0].key}.mp3`)!, 'AUDIO_SYNTHESIS'));
    this.progress(run, 'AUDIO_SYNTHESIS', 75, 'Narration synthesized');
  }

  // ---- Stage 4: VIDEO_RENDER --------------------------------------------

  private async runVideoRender(run: Run): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    if (job.status === 'COMPLETED' && job.outputPath && fs.existsSync(job.outputPath)) return;
    const script = this.loadScript(job);
    const d = this.dirs(jobId);
    const slidePngs = this.sortedSlidePngs(jobId);
    if (slidePngs.length === 0) throw new Error('No slide images found for rendering');

    this.progress(run, 'VIDEO_RENDER', 78, 'Rendering scenes');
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
      this.progress(
        run, 'VIDEO_RENDER',
        78 + Math.round((16 * (i + 1)) / script.scenes.length),
        `Rendered scene ${i + 1}/${script.scenes.length}`
      );
    }

    this.progress(run, 'VIDEO_RENDER', 94, 'Stitching final video');
    const joined = path.join(d.video, 'joined.mp4');
    await concatScenes(sceneFiles, joined, d.video);
    const metaPath = path.join(d.video, 'chapters.txt');
    fs.writeFileSync(metaPath, buildChapterMetadata(chapters));
    const finalPath = path.join(d.outputs, 'condensed_lecture.mp4');
    await addChapters(joined, metaPath, finalPath);
    await validateRender(finalPath, t);

    this.owned(run, () => saveArtifact(jobId, 'final_video', finalPath!, 'VIDEO_RENDER'));

    // Scene manifest powers the study player (timeline, narration, thumbnails).
    const manifest: SceneManifest = { version: 1, jobId, duration: t, scenes: manifestScenes };
    const scenesJsonPath = path.join(d.outputs, 'scenes.json');
    fs.writeFileSync(scenesJsonPath, JSON.stringify(manifest, null, 2));
    this.owned(run, () => saveArtifact(jobId, 'scenes_manifest', scenesJsonPath!, 'VIDEO_RENDER'));

    // Quiz manifest is optional (degrades to a warning in SCRIPT_GENERATION) —
    // copy it to the outputs dir only when SCRIPT_GENERATION actually wrote one.
    const quizSelection = readArtifactSelection(jobId, 'quiz');
    if (quizSelection?.outcome === 'available') {
      fs.copyFileSync(quizSelection.filePath, path.join(d.outputs, 'quiz.json'));
    }

    let qaDigestPath: string | null = null;
    if (script.qa.length > 0) {
      qaDigestPath = path.join(d.outputs, 'qa_digest.md');
      fs.writeFileSync(qaDigestPath, this.buildQaDigest(job, script));
      this.owned(run, () => saveArtifact(jobId, 'qa_digest', qaDigestPath!, 'VIDEO_RENDER'));
    }
    this.owned(run, () => completeJob(jobId, finalPath, qaDigestPath, t));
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
