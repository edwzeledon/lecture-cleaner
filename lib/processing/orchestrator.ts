import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { inflateSync } from 'zlib';
import {
  createJob, getJob, updateJobPaths,
  failJob, completeRun, saveArtifact,
  getSegments, getSegmentCount, markInputsReady, claimRun, renewRun, markTerminalFailure, releaseRun,
  updateRunProgress, updateRunMetadata, replaceRunTranscript, withRunOwnership, readArtifactSelection, type Run as DatabaseRun,
} from '@/lib/db';
import { InputError, ConfigurationError } from '@/lib/processing/errors';
import { parseZoomTranscript } from '@/lib/transcript';
import { renderPdfToPngs, extractPdfText, convertPptxToPdf } from '@/lib/slides/pdf';
import { renderGeneratedSlide } from '@/lib/slides/generate';
import { generateFinalReviewScript, generateReviewQuiz } from '@/lib/script/generate';
import { artifactFingerprint, getSelectedArtifact, publishArtifact, selectUnavailableQuiz, hashFile, type SelectedArtifact } from '@/lib/processing/artifact-store';
import { validateAudio, validateVideo } from '@/lib/processing/media-validate';
import { validateReviewScript } from '@/lib/script/schema';
import {
  createGeminiClient, HardQuotaExhaustedError, ImageGenerator, JsonGenerator,
  ANALOGY_IMAGE_STYLE, REVIEW_SYSTEM_PROMPT,
} from '@/lib/gemini';
import { EdgeTtsEngine } from '@/lib/tts/edgeTts';
import { TtsEngine } from '@/lib/tts/types';
import {
  renderScene, concatScenes, buildChapterMetadata, addChapters, makeThumbnail, SCENE_RENDER_SETTINGS, THUMBNAIL_WIDTH,
  leadInMsFor,
} from '@/lib/render/video';
import { jobsDataDir, outputsDir } from '@/lib/paths';
import {
  Job, JobStage, LectureContext, LectureScript, QuizManifest, ReviewMode, Scene,
  SceneManifest, SceneManifestEntry,
} from '@/lib/types';

type Run = DatabaseRun & { signal?: AbortSignal };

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
  /** Optional fault-injection observer for tests, after validation and before selection. */
  checkpoint?: (key: string, path: string) => Promise<void>;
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
      throw new InputError('Slide deck exceeds the 32MB limit. Export a smaller PDF and re-upload.');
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
    void this.processJob(jobId).catch(() => {});
    return jobId;
  }

  async resumeJob(jobId: string): Promise<void> {
    if (!getJob(jobId)) throw new Error(`Job ${jobId} not found`);
    void this.processJob(jobId).catch(() => {});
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
      throw err;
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
    run.signal?.throwIfAborted();
    if (!updateRunProgress(run, stage, progress, step)) throw new Error('Run lost ownership');
  }

  private owned(run: Run, fn: () => void): void {
    run.signal?.throwIfAborted();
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

  private async publish(run: Run, key: string, temp: string, fingerprint: string,
    validate: Parameters<typeof publishArtifact>[4]): Promise<Extract<SelectedArtifact, { outcome: 'available' }>> {
    this.owned(run, () => {});
    const result = await publishArtifact(run, key, temp, fingerprint, async file => {
      const metadata = await validate(file);
      run.signal?.throwIfAborted();
      await this.deps.checkpoint?.(key, file);
      run.signal?.throwIfAborted();
      return metadata;
    }, { afterRename: this.deps.checkpoint && (file => this.deps.checkpoint!(`renamed:${key}`, file)) });
    if (result === 'lost-ownership') throw new Error('Run lost ownership');
    if (result.outcome !== 'available') throw new Error(`Artifact ${key} unavailable`);
    return result;
  }

  /** Resolve the scene image from validated selections, never from an existing working file. */
  private async sceneImage(run: Run, scene: Scene, index: number, slidePngs: string[]) {
    if (scene.kind === 'analogy') {
      const selected = await getSelectedArtifact(run.jobId, `slide/${index}`, this.analogyFingerprint(scene));
      if (selected?.outcome !== 'available') throw new Error('Selected analogy slide unavailable');
      return selected;
    }
    const source = scene.originalSlide
      ? slidePngs[scene.originalSlide - 1]
      : readArtifactSelection(run.jobId, `generated_slide_${index}`);
    const sourcePath = typeof source === 'string' ? source : source?.outcome === 'available' ? source.filePath : null;
    if (!sourcePath) throw new Error('Selected scene image unavailable');
    const fingerprint = artifactFingerprint(['scene-slide-v1', JSON.stringify(scene), await hashFile(sourcePath)]);
    const selected = await getSelectedArtifact(run.jobId, `slide/${index}`, fingerprint);
    if (selected?.outcome === 'available') return selected;
    const temp = path.join(this.dirs(run.jobId).slides, `.slide-${randomUUID()}.png`);
    fs.copyFileSync(sourcePath, temp);
    return this.publish(run, `slide/${index}`, temp, fingerprint, async file => validatePng(file));
  }

  private analogyFingerprint(scene: Scene): string {
    return artifactFingerprint(['analogy-slide-v1', JSON.stringify(scene), ANALOGY_IMAGE_STYLE]);
  }

  private async withRetries<T>(run: Run, attempts: number, fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        this.owned(run, () => {});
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
        throw new InputError(
          'Could not parse transcript: no timestamped segments found. Supported formats: VTT, SRT, Whisper JSON, or timestamped TXT — plain prose without timestamps is not supported.'
        );
      }
      if (!replaceRunTranscript(run, segments)) throw new Error('Run lost ownership');
      this.owned(run, () => saveArtifact(jobId, 'transcript', job.transcriptPath!, 'PARSING_INPUTS'));
      didWork = true;
    }

    // ---- Slides block (required input): run when outputs are missing ----
    if (!job.slidesPath) throw new InputError('Job has no slide deck — slides are required.');
    const slideOutputsMissing =
      !fs.existsSync(this.slideTextsPath(jobId)) || this.sortedSlidePngs(jobId).length === 0;
    if (slideOutputsMissing) {
      this.progress(run, 'PARSING_INPUTS', 12, 'Rendering slide deck');
      const tempDir = fs.mkdtempSync(path.join(this.dirs(jobId).work, '.parse-'));
      try {
        const pngs = await renderPdfToPngs(job.slidesPath, tempDir);
        if (pngs.length === 0) throw new InputError('Slide PDF rendered zero pages');
        if (pngs.length > MAX_DECK_PAGES) {
          throw new InputError(`Slide deck has ${pngs.length} pages; the limit is ${MAX_DECK_PAGES}. Split the deck and re-upload.`);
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
      if (!generator) throw new ConfigurationError('GOOGLE_API_KEY is not configured — script generation requires the Gemini API.');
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
      this.owned(run, () => {});
      const scene = script.scenes[i];
      if (scene.originalSlide || scene.kind === 'analogy') continue;
      const key = `generated_slide_${i}`;
      const fingerprint = artifactFingerprint(['generated-slide-v1', scriptHash, String(i)]);
      if (await getSelectedArtifact(jobId, key, fingerprint)) continue;
      const temp = path.join(this.dirs(jobId).slides, `.generated-${randomUUID()}.png`);
      await renderGeneratedSlide(scene.slideTitle ?? `Part ${i + 1}`, scene.slideBullets ?? [], temp, i + 1);
      await this.publish(run, key, temp, fingerprint, async file => validatePng(file));
    }
    if (!selected || selected.outcome !== 'available') {
      const temp = path.join(this.dirs(jobId).work, `.script-${randomUUID()}.json`);
      fs.writeFileSync(temp, scriptBytes);
      const published = await this.publish(run, 'script', temp, scriptFingerprint, async file => {
        validateReviewScript(JSON.parse(fs.readFileSync(file, 'utf-8')), pageCount);
      });
      selected = published;
    }
    if (!selected || selected.outcome !== 'available') throw new Error('Script unavailable');
    if (!updateRunMetadata(run, { scriptPath: selected.filePath })) throw new Error('Run lost ownership');

    const quizFingerprint = artifactFingerprint(['quiz-prompt-v1', selected.sha256, artifactFingerprint([deckPdf])]);
    const quiz = await getSelectedArtifact(jobId, 'quiz', quizFingerprint);
    if (!quiz) {
      if (!generator) throw new ConfigurationError('GOOGLE_API_KEY is not configured — quiz generation requires the Gemini API.');
      const result = await generateReviewQuiz(generator, script, deckPdf);
      this.owned(run, () => {});
      if (!result.quiz) {
        if (!selectUnavailableQuiz(run, quizFingerprint, result.warning!)) throw new Error('Run lost ownership');
      } else {
        const temp = path.join(this.dirs(jobId).work, `.quiz-${randomUUID()}.json`);
        const manifest: QuizManifest = { version: 1, jobId, questions: result.quiz };
        fs.writeFileSync(temp, JSON.stringify(manifest, null, 2));
        await this.publish(run, 'quiz', temp, quizFingerprint, async file => { JSON.parse(fs.readFileSync(file, 'utf-8')); });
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

  /** Analogy generation is optional; validate illustrations and publish a text fallback on failure. */
  private async runAnalogyImages(run: Run): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    const script = this.loadScript(job);
    const targets = script.scenes
      .map((scene, index) => ({ scene, index }))
      .filter(({ scene }) => scene.kind === 'analogy');
    if (targets.length === 0) return;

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
      this.owned(run, () => {});
      const fingerprint = this.analogyFingerprint(scene);
      if (await getSelectedArtifact(jobId, `slide/${index}`, fingerprint)) continue;
      const out = path.join(this.dirs(jobId).slides, `.analogy-${randomUUID()}.png`);
      let illustrated = false;
      if (generator && !imagesDisabled && scene.imagePrompt) {
        try {
          const png = await generator.generateImage(`${scene.imagePrompt}\n\n${ANALOGY_IMAGE_STYLE}`);
          if (png.length === 0) throw new Error('image generation returned zero bytes');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, png);
          validatePng(out);
          illustrated = true;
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
      if (!illustrated) await renderGeneratedSlide(scene.slideTitle ?? `Part ${index + 1}`, scene.slideBullets ?? [], out, index + 1);
      await this.publish(run, `slide/${index}`, out, fingerprint, async file => validatePng(file));
    }

    this.appendWarnings(run, warnings);
  }

  // ---- Stage 3: AUDIO_SYNTHESIS -----------------------------------------

  private audioFingerprint(scene: Scene, tts: TtsEngine): string {
    return artifactFingerprint(['scene-audio-v1', scene.narration, tts.cacheKey ?? tts.name]);
  }

  private async runAudioSynthesis(run: Run): Promise<void> {
    const script = this.loadScript(this.mustGet(run.jobId));
    const tts = this.deps.tts ?? new EdgeTtsEngine();
    for (let i = 0; i < script.scenes.length; i++) {
      this.owned(run, () => {});
      const scene = script.scenes[i];
      const fingerprint = this.audioFingerprint(scene, tts);
      if (await getSelectedArtifact(run.jobId, `audio/${i}`, fingerprint)) continue;
      this.progress(run, 'AUDIO_SYNTHESIS', 45 + Math.round(30 * i / script.scenes.length),
        `Synthesizing narration ${i + 1}/${script.scenes.length}`);
      await this.withRetries(run, 3, async () => {
        const temp = path.join(this.dirs(run.jobId).audio, `.audio-${randomUUID()}.mp3`);
        await tts.synthesize(scene.narration, temp);
        await this.publish(run, `audio/${i}`, temp, fingerprint, validateAudio);
      });
    }
    this.progress(run, 'AUDIO_SYNTHESIS', 75, 'Narration synthesized');
  }

  // ---- Stage 4: VIDEO_RENDER --------------------------------------------

  private async runVideoRender(run: Run): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    const script = this.loadScript(job);
    const d = this.dirs(jobId);
    const slidePngs = this.sortedSlidePngs(jobId);
    if (slidePngs.length === 0) throw new Error('No slide images found for rendering');
    this.progress(run, 'VIDEO_RENDER', 78, 'Rendering scenes');
    // Both scratch and output directories are private to this invocation, including same-token retries.
    const scratch = fs.mkdtempSync(path.join(d.video, '.render-'));
    const packageId = `g${run.generation}-${randomUUID()}`;
    const temporaryPackage = path.join(d.outputs, `.package-${packageId}`);
    const packageDir = path.join(d.outputs, packageId);
    fs.mkdirSync(path.join(temporaryPackage, 'thumbs'), { recursive: true });
    const sceneFiles: string[] = [];
    const chapters: { title: string; start: number; end: number }[] = [];
    const manifestScenes: SceneManifestEntry[] = [];
    const tts = this.deps.tts ?? new EdgeTtsEngine();
    let t = 0;
    let prevSectionTitle: string | null = null;
    const sectionIndex = new Map<string, number>();
    for (const scene of script.scenes) {
      if (scene.sectionTitle && !sectionIndex.has(scene.sectionTitle)) sectionIndex.set(scene.sectionTitle, sectionIndex.size + 1);
    }
    for (let i = 0; i < script.scenes.length; i++) {
      this.owned(run, () => {});
      const scene = script.scenes[i];
      const slide = await this.sceneImage(run, scene, i, slidePngs);
      const audio = await getSelectedArtifact(jobId, `audio/${i}`, this.audioFingerprint(scene, tts));
      if (audio?.outcome !== 'available' || !audio.duration) throw new Error('Selected audio unavailable');
      const leadInMs = leadInMsFor(prevSectionTitle, scene.sectionTitle);
      const clipFingerprint = artifactFingerprint(['scene-clip-v1', JSON.stringify(scene), slide.sha256,
        audio.sha256, audio.fingerprint, JSON.stringify(SCENE_RENDER_SETTINGS), String(leadInMs)]);
      let clip = await getSelectedArtifact(jobId, `clip/${i}`, clipFingerprint);
      if (clip?.outcome !== 'available' || !clip.duration) {
        const temp = path.join(scratch, `scene-${i}.mp4`);
        await renderScene(slide.filePath, audio.filePath, temp, leadInMs);
        clip = await this.publish(run, `clip/${i}`, temp, clipFingerprint,
          file => validateVideo(file, audio.duration! + leadInMs / 1000));
      }
      if (clip.outcome !== 'available' || !clip.duration) throw new Error('Selected clip unavailable');
      prevSectionTitle = scene.sectionTitle ?? null;
      const duration = clip.duration;
      const label = scene.slideTitle ?? (scene.originalSlide ? `Slide ${scene.originalSlide}` : `Part ${i + 1}`);
      chapters.push({ title: scene.sectionTitle ? `${sectionIndex.get(scene.sectionTitle)}. ${scene.sectionTitle} — ${label}` : label,
        start: t, end: t + duration });
      const thumbFingerprint = artifactFingerprint(['scene-thumbnail-v1', slide.sha256, String(THUMBNAIL_WIDTH)]);
      let thumb = await getSelectedArtifact(jobId, `thumb/${i}`, thumbFingerprint);
      if (thumb?.outcome !== 'available') {
        const temp = path.join(scratch, `thumb-${i}.png`);
        await makeThumbnail(slide.filePath, temp);
        thumb = await this.publish(run, `thumb/${i}`, temp, thumbFingerprint, async file => validatePng(file));
      }
      if (thumb.outcome !== 'available') throw new Error('Selected thumbnail unavailable');
      const thumbName = `scene-${String(i).padStart(3, '0')}.png`;
      fs.copyFileSync(thumb.filePath, path.join(temporaryPackage, 'thumbs', thumbName));
      await this.deps.checkpoint?.(`package_thumb/${i}`, path.join(temporaryPackage, 'thumbs', thumbName));
      manifestScenes.push({ index: i, start: t, end: t + duration, sectionTitle: scene.sectionTitle ?? '',
        title: label, narration: scene.narration, thumbUrl: `/outputs/${jobId}/${packageId}/thumbs/${thumbName}`,
        ...(scene.kind === 'analogy' ? { kind: 'analogy' as const } : {}) });
      t += duration;
      sceneFiles.push(clip.filePath);
      this.progress(run, 'VIDEO_RENDER', 78 + Math.round(16 * (i + 1) / script.scenes.length),
        `Rendered scene ${i + 1}/${script.scenes.length}`);
    }
    this.progress(run, 'VIDEO_RENDER', 94, 'Stitching final video');
    const joined = path.join(scratch, 'joined.mp4');
    await concatScenes(sceneFiles, joined, scratch);
    const metadata = path.join(scratch, 'chapters.txt');
    fs.writeFileSync(metadata, buildChapterMetadata(chapters));
    const finalVideo = path.join(temporaryPackage, 'condensed_lecture.mp4');
    await addChapters(joined, metadata, finalVideo);
    await validateVideo(finalVideo, t);
    await this.deps.checkpoint?.('package_video', finalVideo);
    const manifest: SceneManifest = { version: 1, jobId, duration: t, scenes: manifestScenes };
    fs.writeFileSync(path.join(temporaryPackage, 'scenes.json'), JSON.stringify(manifest, null, 2));
    await this.deps.checkpoint?.('package_manifest', path.join(temporaryPackage, 'scenes.json'));
    const members = [ { key: 'final_video', name: 'condensed_lecture.mp4' }, { key: 'scenes_manifest', name: 'scenes.json' },
      ...manifestScenes.map(scene => ({ key: `output_thumb/${scene.index}`, name: `thumbs/scene-${String(scene.index).padStart(3, '0')}.png` })) ];
    const quizSelection = readArtifactSelection(jobId, 'quiz');
    if (!quizSelection) throw new Error('Quiz selection missing');
    const quiz = await getSelectedArtifact(jobId, 'quiz', quizSelection.fingerprint);
    if (!quiz) throw new Error('Selected quiz unavailable');
    if (quiz.outcome === 'available') {
      fs.copyFileSync(quiz.filePath, path.join(temporaryPackage, 'quiz.json'));
      await this.deps.checkpoint?.('package_quiz', path.join(temporaryPackage, 'quiz.json'));
      members.push({ key: 'output_quiz', name: 'quiz.json' });
    }
    if (script.qa.length) {
      fs.writeFileSync(path.join(temporaryPackage, 'qa_digest.md'), this.buildQaDigest(job, script));
      await this.deps.checkpoint?.('package_qa_digest', path.join(temporaryPackage, 'qa_digest.md'));
      members.push({ key: 'qa_digest', name: 'qa_digest.md' });
    }
    // Rename the closed, validated package before selection. A crash leaves an unselected orphan.
    fs.renameSync(temporaryPackage, packageDir);
    const artifacts: Extract<SelectedArtifact, { outcome: 'available' }>[] = [];
    for (const member of members) {
      const filePath = path.join(packageDir, member.name);
      const sha256 = await hashFile(filePath);
      artifacts.push({ jobId, logicalKey: member.key, outcome: 'available', filePath, sha256,
        size: fs.statSync(filePath).size, fingerprint: artifactFingerprint(['output-package-v1', packageId, sha256]),
        producerToken: run.token, generation: run.generation, ...(member.key === 'final_video' ? { duration: t } : {}) });
    }
    await this.deps.checkpoint?.('final_package', packageDir);
    this.owned(run, () => {});
    if (!completeRun(run, { artifacts, duration: t })) throw new Error('Run lost ownership');
    // Selected clips/thumbnails live in immutable subdirectories of scratch; retain them for retries.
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
