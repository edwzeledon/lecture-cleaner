import fs from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { validatePng } from '@/lib/processing/png-validate';
import {
  createJob, getJob, updateJobPaths,
  failJob, completeRun, saveArtifact,
  getSegments, markInputsReady,
  updateRunProgress, updateRunMetadata, replaceRunTranscript, withRunOwnership, readArtifactSelection, type Run as DatabaseRun, type OutputPackage,
} from '@/lib/db';
import { InputError, ConfigurationError, isInterruption, OwnershipLostError, OperationTimeoutError, ShutdownError } from '@/lib/processing/errors';
import { parseZoomTranscript } from '@/lib/transcript';
import { createOperationContext, runOperation, throwIfInterrupted, type OperationContext, type OperationLimits, type OperationEvent } from './operation';
import { emitEvent, eventFields } from './operation-events';
import { withLocalWork, type FileCheckpoint } from './local-work';
import { safeDiagnostic, writeDiagnostic } from './diagnostics';
import type { CommandHost } from './command-types';
import { createValidationReporter } from './run-progress';
import { ensureDeckBundle, deckPagePath, type DeckBundle } from './deck-bundle';
import { enqueueDispatch } from '@/lib/queue/dispatch';
import { convertPptxToPdf } from '@/lib/slides/pdf';
import { renderGeneratedSlide } from '@/lib/slides/generate';
import { generateFinalReviewScript, generateReviewQuiz } from '@/lib/script/generate';
import { artifactFingerprint, getSelectedArtifact, publishArtifact, selectUnavailableQuiz, hashFile, type SelectedArtifact } from '@/lib/processing/artifact-store';
import { validateAudio, validateVideo } from '@/lib/processing/media-validate';
import { validateReviewScript } from '@/lib/script/schema';
import {
  createGeminiClient, GeminiClient, HardQuotaExhaustedError, ImageGenerator, JsonGenerator,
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
  SceneManifest, SceneManifestEntry, TranscriptSegment,
} from '@/lib/types';

export type ProcessingRun = DatabaseRun & { signal?: AbortSignal; attempt?: number };
type Run = DatabaseRun & { ctx: OperationContext; stop: AbortController };
interface ParsedInputs {
  deck: DeckBundle;
  transcript: { bytes: Buffer; segments: TranscriptSegment[] } | null;
}

function sceneRun(run: Run, scene: number): Run {
  return { ...run, ctx: { ...run.ctx, identity: { ...run.ctx.identity, scene } } };
}

// SQLite is synchronous. Check the deadline at admission and measure the full
// transaction. Once it commits, its durable result determines the span outcome.
function completeOutput(run: Run, output: OutputPackage): void {
  const { ctx } = run;
  throwIfInterrupted(ctx);
  const start = performance.now();
  const deadline = start + ctx.limits['db-completion'];
  const span = { ...eventFields(ctx.identity, {}, ctx.operationId), operationId: randomUUID(), operation: 'db-completion' as const };
  emitEvent(ctx.emit, { ...span, phase: 'start', monotonicMs: start });
  let outcome: OperationEvent['outcome'] = 'success';
  let cancelledAtMs: number | undefined;
  try {
    throwIfInterrupted(ctx);
    if (performance.now() >= deadline) throw new OperationTimeoutError('db-completion');
    if (!completeRun(run, output)) throw new OwnershipLostError('Run lost ownership');
  } catch (error) {
    if (isInterruption(error)) {
      cancelledAtMs = performance.now();
      if (error instanceof OperationTimeoutError) outcome = 'timeout';
      else if (error instanceof ShutdownError) outcome = 'shutdown';
      else outcome = 'ownership-lost';
    } else outcome = 'error';
    throw error;
  } finally {
    const now = performance.now();
    emitEvent(ctx.emit, { ...span, phase: 'end', monotonicMs: now, durationMs: now - start, outcome,
      ...(cancelledAtMs !== undefined && { cancelledAtMs, cleanupMs: 0 }) });
  }
}

// Do not expose parser messages, provider responses, or file paths to the queue/API.
function publicFailure(error: unknown): Error {
  if (isInterruption(error)) return error;
  const { message } = safeDiagnostic(error);
  if (error instanceof InputError) return new InputError(message);
  if (error instanceof ConfigurationError) return new ConfigurationError(message);
  return new Error(message);
}

export interface JobInputs {
  slides: { name: string; content: Buffer };
  transcript?: { name: string; content: Buffer } | null;
  notes?: { name: string; content: Buffer } | null;
  lectureContext: Partial<LectureContext>;
  mode?: ReviewMode;
}

export interface OrchestratorDeps {
  operationLimits?: Partial<OperationLimits>;
  operationEvents?: (event: OperationEvent) => void;
  commandHost?: CommandHost;
  generator?: JsonGenerator | null;
  imageGenerator?: ImageGenerator | null;
  tts?: TtsEngine;
  /** Optional fault-injection observer for tests, after validation and before selection. */
  checkpoint?: FileCheckpoint;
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
      throw new InputError('Slide deck exceeds the 32MB limit. Export a smaller PDF and re-upload.');
    }
    const job = createJob(inputs.slides.name || 'slides.pdf', inputs.lectureContext, inputs.mode ?? 'standard');
    const d = this.dirs(job.id);
    try {
      for (const dir of Object.values(d)) fs.mkdirSync(dir, { recursive: true });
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
      // Preparation precedes dispatch and has no run lease. Even a conversion
      // deadline must leave the generation-zero upload in a retrievable terminal state.
      failJob(job.id, safeDiagnostic(err).message, 'UPLOADED');
      throw publicFailure(err);
    }
  }

  /** Persist and schedule a durable dispatch. Resolves when scheduling finishes. */
  async startJob(inputs: JobInputs): Promise<string> {
    const jobId = await this.prepareJob(inputs);
    await this.processJob(jobId);
    return jobId;
  }

  /** Schedule the existing generation. A queue worker owns execution. */
  async resumeJob(jobId: string): Promise<void> {
    await this.processJob(jobId);
  }

  /** Compatibility callers await scheduling. SQLite retains deferred dispatches for reconciliation. */
  async processJob(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    if (job.status === 'COMPLETED' || job.status === 'FAILED') return;
    if (job.status === 'UPLOADED' && !job.slidesPath && !job.transcriptPath) return;
    let generation = job.queueGeneration;
    if (job.status === 'UPLOADED') {
      try { generation = markInputsReady(jobId, job).generation; }
      catch (error) {
        if (isInterruption(error)) throw error;
        const current = this.mustGet(jobId);
        if (current.queueGeneration === 0) throw error;
        generation = current.queueGeneration;
      }
    }
    await enqueueDispatch({ jobId, generation });
  }

  /** Internal claimed-worker entry point. The run root has no lecture-wide deadline. */
  async processRun(claim: ProcessingRun): Promise<void> {
    const { jobId, generation, token, signal, attempt } = claim;
    const stop = new AbortController();
    const ctx = createOperationContext({ signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      identity: { jobId, generation, attempt },
      limits: this.deps.operationLimits, emit: this.deps.operationEvents, commandHost: this.deps.commandHost });
    const run = { jobId, generation, token, ctx, stop };
    try {
      this.owned(run, () => {});
      const inputs = await this.runParsing(run);
      const { deck } = inputs;
      await this.runScriptGeneration(run, inputs);
      await this.runAnalogyImages(run, deck);
      await this.runAudioSynthesis(run, deck);
      await this.runVideoRender(run, deck);
    } catch (error) {
      if (isInterruption(error)) throw error;
      throwIfInterrupted(ctx);
      throw publicFailure(error);
    } finally { await ctx.scope.close(); }
  }

  private progress(run: Run, stage: JobStage, progress: number, step: string): void {
    throwIfInterrupted(run.ctx);
    if (!updateRunProgress(run, stage, progress, step)) throw new OwnershipLostError('Run lost ownership');
  }

  private owned(run: Run, fn: () => void): void {
    throwIfInterrupted(run.ctx);
    if (!withRunOwnership(run, fn)) throw new OwnershipLostError('Run lost ownership');
  }

  private mustGet(jobId: string): Job {
    const job = getJob(jobId);
    if (!job) throw new Error(`Job ${jobId} not found`);
    return job;
  }

  private loadScript(job: Job, deck: DeckBundle): LectureScript {
    if (!job.scriptPath) throw new Error('Selected script missing');
    return validateReviewScript(JSON.parse(fs.readFileSync(job.scriptPath, 'utf8')), deck.manifest.pageCount);
  }

  private async checkpoint(key: string, file: string, ctx: OperationContext): Promise<void> {
    const observer = this.deps.checkpoint;
    if (observer) await withLocalWork(ctx, () => observer(key, file, ctx));
  }

  private async publish(run: Run, key: string, temp: string, fingerprint: string,
    validate: (file: string, ctx: OperationContext) => ReturnType<Parameters<typeof publishArtifact>[4]>): Promise<Extract<SelectedArtifact, { outcome: 'available' }>> {
    this.owned(run, () => {});
    const metadata = await runOperation(run.ctx, 'integrity', async ctx => {
      const metadata = await withLocalWork(ctx, () => validate(temp, ctx));
      throwIfInterrupted(ctx);
      await this.checkpoint(key, temp, ctx);
      throwIfInterrupted(ctx);
      return metadata;
    });
    const result = await publishArtifact(run, key, temp, fingerprint, async () => metadata,
      { context: run.ctx, afterRename: this.deps.checkpoint && ((file, ctx) => this.deps.checkpoint!(`renamed:${key}`, file, ctx)) });
    if (result === 'lost-ownership') throw new OwnershipLostError('Run lost ownership');
    if (result.outcome !== 'available') throw new Error(`Artifact ${key} unavailable`);
    return result;
  }

  /** Older matching selections predate complete raster validation. */
  private async selectedPng(run: Run, key: string, fingerprint: string) {
    const selected = await getSelectedArtifact(run.jobId, key, fingerprint, run.ctx);
    if (selected?.outcome !== 'available') return null;
    try {
      await runOperation(run.ctx, 'integrity', async () => validatePng(selected.filePath), { bytes: selected.size, reuse: 'reused' });
      return selected;
    } catch (error) {
      throwIfInterrupted(run.ctx);
      if (isInterruption(error)) throw error;
      return null;
    }
  }

  /** Resolve the scene image from validated selections, never from an existing working file. */
  private async sceneImage(run: Run, scene: Scene, index: number, deck: DeckBundle) {
    if (scene.kind === 'analogy') {
      const selected = await this.selectedPng(run, `slide/${index}`, this.analogyFingerprint(scene));
      if (selected?.outcome !== 'available') throw new Error('Selected analogy slide unavailable');
      return selected;
    }
    const selection = scene.originalSlide ? null : readArtifactSelection(run.jobId, `generated_slide_${index}`);
    const generated = selection ? await this.selectedPng(run, `generated_slide_${index}`, selection.fingerprint) : null;
    const sourcePath = scene.originalSlide ? deckPagePath(deck, scene.originalSlide)
      : generated?.outcome === 'available' ? generated.filePath : null;
    const expected = scene.originalSlide ? deck.manifest.pages.find(page => page.page === scene.originalSlide)?.sha256
      : generated?.outcome === 'available' ? generated.sha256 : null;
    if (!sourcePath || !expected || await hashFile(sourcePath, run.ctx) !== expected) {
      throw new Error('Selected scene image unavailable');
    }
    const fingerprint = artifactFingerprint(['scene-slide-v1', JSON.stringify(scene), expected]);
    const selected = await this.selectedPng(run, `slide/${index}`, fingerprint);
    if (selected?.outcome === 'available') return selected;
    const temp = path.join(this.dirs(run.jobId).slides, `.slide-${randomUUID()}.png`);
    await runOperation(run.ctx, 'publication', async () => { fs.copyFileSync(sourcePath, temp); });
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
        throwIfInterrupted(run.ctx);
        if (isInterruption(err)) throw err;
        this.owned(run, () => {});
        lastErr = err;
        writeDiagnostic('pipeline', safeDiagnostic(err));
      }
    }
    throw lastErr;
  }

  // ---- Stage 1: PARSING_INPUTS ------------------------------------------

  private async runParsing(run: Run): Promise<ParsedInputs> {
    const job = this.mustGet(run.jobId);
    let transcript: ParsedInputs['transcript'] = null;
    if (job.transcriptPath) {
      this.progress(run, 'PARSING_INPUTS', 5, 'Parsing transcript');
      const bytes = fs.readFileSync(job.transcriptPath);
      const segments = parseZoomTranscript(bytes.toString('utf8'));
      transcript = { bytes, segments };
      if (!segments.length) throw new InputError('Could not parse transcript.');
      const contents = (rows: typeof segments) => JSON.stringify(rows.map(({ start, end, speaker, text }) => [start, end, speaker, text]));
      if (contents(segments) !== contents(getSegments(run.jobId))) {
        this.owned(run, () => {
          if (!replaceRunTranscript(run, segments)) throw new OwnershipLostError('Run lost ownership');
          saveArtifact(run.jobId, 'transcript', job.transcriptPath!, 'PARSING_INPUTS');
        });
      }
    }
    if (!job.slidesPath) throw new InputError('Job has no slide deck.');
    this.progress(run, 'PARSING_INPUTS', 12, 'Checking slide deck');
    const deck = await ensureDeckBundle(run, job.slidesPath, run.ctx, { checkpoint: this.deps.checkpoint });
    this.progress(run, 'PARSING_INPUTS', 20, 'Inputs parsed');
    return { deck, transcript };
  }

  // ---- Stage 2: SCRIPT_GENERATION ---------------------------------------

  private async runScriptGeneration(run: Run, { deck, transcript }: ParsedInputs): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    const deckPdf = fs.readFileSync(job.slidesPath!);
    const pageCount = deck.manifest.pageCount;
    const segments = transcript?.segments ?? [];
    if (createHash('sha256').update(deckPdf).digest('hex') !== deck.manifest.sourceSha256) {
      throw new Error('Slide deck changed during processing.');
    }
    const notesBytes = job.notesPath ? fs.readFileSync(job.notesPath) : null;
    const notesText = notesBytes?.toString('utf8') ?? null;
    const scriptFingerprint = artifactFingerprint(['review-script-v1', deckPdf, JSON.stringify(job.lectureContext), job.mode,
      transcript?.bytes ?? '[]', notesBytes ?? '']);
    let selected = await getSelectedArtifact(jobId, 'script', scriptFingerprint, run.ctx);
    let script: LectureScript;
    let warnings: string[] = [];
    const generator = this.deps.generator ?? createGeminiClient(REVIEW_SYSTEM_PROMPT);
    if (!selected || selected.outcome !== 'available') {
      this.progress(run, 'SCRIPT_GENERATION', 25, 'Writing the review script');
      if (!generator) throw new ConfigurationError('GOOGLE_API_KEY is not configured — script generation requires the Gemini API.');
      const result = await generateFinalReviewScript(generator, { context: job.lectureContext, deckPdf, pageCount,
        segments: segments.length ? segments : null, notesText, mode: job.mode }, run.ctx);
      throwIfInterrupted(run.ctx);
      script = validateReviewScript(result.script, pageCount);
      warnings = result.warnings;
      if (!updateRunMetadata(run, { targetWords: result.targetWords, targetRationale: result.targetRationale, warnings })) throw new OwnershipLostError('Run lost ownership');
    } else {
      try { script = validateReviewScript(JSON.parse(fs.readFileSync(selected.filePath, 'utf-8')), pageCount); }
      catch (error) {
        throwIfInterrupted(run.ctx);
        if (isInterruption(error)) throw error;
        throw new Error('Selected script is invalid');
      }
    }

    // The selected image for each generated scene is tied to the final scene order and bytes.
    const scriptBytes = Buffer.from(JSON.stringify(script, null, 2));
    const scriptHash = artifactFingerprint([scriptBytes]);
    this.progress(run, 'SCRIPT_GENERATION', 38, 'Rendering review slides');
    for (let i = 0; i < script.scenes.length; i++) {
      const current = sceneRun(run, i);
      this.owned(current, () => {});
      const scene = script.scenes[i];
      if (scene.originalSlide || scene.kind === 'analogy') continue;
      const key = `generated_slide_${i}`;
      const fingerprint = artifactFingerprint(['generated-slide-v1', scriptHash, String(i)]);
      if (await this.selectedPng(current, key, fingerprint)) continue;
      const temp = path.join(this.dirs(jobId).slides, `.generated-${randomUUID()}.png`);
      await renderGeneratedSlide(scene.slideTitle ?? `Part ${i + 1}`, scene.slideBullets ?? [], temp, i + 1, current.ctx);
      await this.publish(current, key, temp, fingerprint, async file => validatePng(file));
    }
    throwIfInterrupted(run.ctx);
    if (!selected || selected.outcome !== 'available') {
      const temp = path.join(this.dirs(jobId).work, `.script-${randomUUID()}.json`);
      fs.writeFileSync(temp, scriptBytes);
      const published = await this.publish(run, 'script', temp, scriptFingerprint, async file => {
        validateReviewScript(JSON.parse(fs.readFileSync(file, 'utf-8')), pageCount);
      });
      selected = published;
    }
    if (!selected || selected.outcome !== 'available') throw new Error('Script unavailable');
    throwIfInterrupted(run.ctx);
    if (!updateRunMetadata(run, { scriptPath: selected.filePath })) throw new OwnershipLostError('Run lost ownership');

    const quizFingerprint = artifactFingerprint(['quiz-prompt-v1', selected.sha256, artifactFingerprint([deckPdf])]);
    const quiz = await getSelectedArtifact(jobId, 'quiz', quizFingerprint, run.ctx);
    if (!quiz) {
      if (!generator) throw new ConfigurationError('GOOGLE_API_KEY is not configured — quiz generation requires the Gemini API.');
      const result = await generateReviewQuiz(generator, script, deckPdf, run.ctx);
      this.owned(run, () => {});
      if (!result.quiz) {
        if (!selectUnavailableQuiz(run, quizFingerprint, result.warning!)) throw new OwnershipLostError('Run lost ownership');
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
    throwIfInterrupted(run.ctx);
    if (warnings.length === 0) return;
    if (!updateRunMetadata(run, { warnings })) throw new OwnershipLostError('Run lost ownership');
  }

  /** Analogy generation is optional; validate illustrations and publish a text fallback on failure. */
  private async runAnalogyImages(run: Run, deck: DeckBundle): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    const script = this.loadScript(job, deck);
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
      const current = sceneRun(run, index);
      this.owned(current, () => {});
      const fingerprint = this.analogyFingerprint(scene);
      if (await this.selectedPng(current, `slide/${index}`, fingerprint)) continue;
      const out = path.join(this.dirs(jobId).slides, `.analogy-${randomUUID()}.png`);
      let illustrated = false;
      if (generator && !imagesDisabled && scene.imagePrompt) {
        try {
          const prompt = `${scene.imagePrompt}\n\n${ANALOGY_IMAGE_STYLE}`;
          const png = generator instanceof GeminiClient
            ? await generator.generateImage(prompt, current.ctx)
            : await runOperation(current.ctx, 'image', child => generator.generateImage(prompt, child));
          throwIfInterrupted(current.ctx);
          if (png.length === 0) throw new Error('image generation returned zero bytes');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, png);
          validatePng(out);
          illustrated = true;
        } catch (err) {
          throwIfInterrupted(current.ctx);
          if (isInterruption(err)) throw err;
          this.owned(current, () => {});
          writeDiagnostic('pipeline', safeDiagnostic(err));
          if (err instanceof HardQuotaExhaustedError) {
            imagesDisabled = true;
            warnings.push(QUOTA_WARNING);
          } else {
            warnings.push(
              `Analogy illustration failed for scene ${index + 1} — ` +
              'that scene uses a styled text slide.'
            );
          }
        }
      }
      if (!illustrated) await renderGeneratedSlide(scene.slideTitle ?? `Part ${index + 1}`, scene.slideBullets ?? [], out, index + 1, current.ctx);
      await this.publish(current, `slide/${index}`, out, fingerprint, async file => validatePng(file));
    }

    this.appendWarnings(run, warnings);
  }

  // ---- Stage 3: AUDIO_SYNTHESIS -----------------------------------------

  private audioFingerprint(scene: Scene, tts: TtsEngine): string {
    return artifactFingerprint(['scene-audio-v1', scene.narration, tts.cacheKey ?? tts.name]);
  }

  private async runAudioSynthesis(run: Run, deck: DeckBundle): Promise<void> {
    const script = this.loadScript(this.mustGet(run.jobId), deck);
    const tts = this.deps.tts ?? new EdgeTtsEngine();
    for (let i = 0; i < script.scenes.length; i++) {
      const current = sceneRun(run, i);
      this.owned(current, () => {});
      const scene = script.scenes[i];
      const fingerprint = this.audioFingerprint(scene, tts);
      if (await getSelectedArtifact(current.jobId, `audio/${i}`, fingerprint, current.ctx)) continue;
      this.progress(current, 'AUDIO_SYNTHESIS', 45 + Math.round(30 * i / script.scenes.length),
        `Synthesizing narration ${i + 1}/${script.scenes.length}`);
      await runOperation(current.ctx, 'tts', async child => {
        const attempt = { ...current, ctx: child };
        await this.withRetries(attempt, 3, async () => {
          const temp = path.join(this.dirs(current.jobId).audio, `.audio-${randomUUID()}.mp3`);
          const synthesize = (request: OperationContext) =>
            withLocalWork(request, () => tts.synthesize(scene.narration, temp, request));
          if (tts instanceof EdgeTtsEngine) await synthesize(child);
          else await runOperation(child, 'tts', synthesize);
          throwIfInterrupted(child);
          await this.publish(attempt, `audio/${i}`, temp, fingerprint, (file, ctx) => validateAudio(file, { context: ctx }));
        });
      });
    }
    this.progress(run, 'AUDIO_SYNTHESIS', 75, 'Narration synthesized');
  }

  // ---- Stage 4: VIDEO_RENDER --------------------------------------------

  private async runVideoRender(run: Run, deck: DeckBundle): Promise<void> {
    const jobId = run.jobId;
    const job = this.mustGet(jobId);
    const script = this.loadScript(job, deck);
    const d = this.dirs(jobId);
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
      const current = sceneRun(run, i);
      this.owned(current, () => {});
      const scene = script.scenes[i];
      const slide = await this.sceneImage(current, scene, i, deck);
      const audio = await getSelectedArtifact(jobId, `audio/${i}`, this.audioFingerprint(scene, tts), current.ctx);
      if (audio?.outcome !== 'available' || !audio.duration) throw new Error('Selected audio unavailable');
      const leadInMs = leadInMsFor(prevSectionTitle, scene.sectionTitle);
      const clipFingerprint = artifactFingerprint(['scene-clip-v1', JSON.stringify(scene), slide.sha256,
        audio.sha256, audio.fingerprint, JSON.stringify(SCENE_RENDER_SETTINGS), String(leadInMs)]);
      let clip = await getSelectedArtifact(jobId, `clip/${i}`, clipFingerprint, current.ctx);
      if (clip?.outcome !== 'available' || !clip.duration) {
        const temp = path.join(scratch, `scene-${i}.mp4`);
        await renderScene(slide.filePath, audio.filePath, temp, leadInMs, current.ctx);
        clip = await this.publish(current, `clip/${i}`, temp, clipFingerprint,
          (file, ctx) => validateVideo(file, audio.duration! + leadInMs / 1000, { context: ctx }));
      }
      if (clip.outcome !== 'available' || !clip.duration) throw new Error('Selected clip unavailable');
      prevSectionTitle = scene.sectionTitle ?? null;
      const duration = clip.duration;
      const label = scene.slideTitle ?? (scene.originalSlide ? `Slide ${scene.originalSlide}` : `Part ${i + 1}`);
      chapters.push({ title: scene.sectionTitle ? `${sectionIndex.get(scene.sectionTitle)}. ${scene.sectionTitle} — ${label}` : label,
        start: t, end: t + duration });
      const thumbFingerprint = artifactFingerprint(['scene-thumbnail-v1', slide.sha256, String(THUMBNAIL_WIDTH)]);
      let thumb = await this.selectedPng(current, `thumb/${i}`, thumbFingerprint);
      if (thumb?.outcome !== 'available') {
        const temp = path.join(scratch, `thumb-${i}.png`);
        await makeThumbnail(slide.filePath, temp, THUMBNAIL_WIDTH, current.ctx);
        thumb = await this.publish(current, `thumb/${i}`, temp, thumbFingerprint, async file => validatePng(file));
      }
      if (thumb.outcome !== 'available') throw new Error('Selected thumbnail unavailable');
      const thumbName = `scene-${String(i).padStart(3, '0')}.png`;
      const thumbPath = path.join(temporaryPackage, 'thumbs', thumbName);
      await runOperation(current.ctx, 'publication', async child => {
        fs.copyFileSync(thumb.filePath, thumbPath);
        await this.checkpoint(`package_thumb/${i}`, thumbPath, child);
      }, { bytes: thumb.size });
      manifestScenes.push({ index: i, start: t, end: t + duration, sectionTitle: scene.sectionTitle ?? '',
        title: label, narration: scene.narration, thumbUrl: `/outputs/${jobId}/${packageId}/thumbs/${thumbName}`,
        ...(scene.kind === 'analogy' ? { kind: 'analogy' as const } : {}) });
      t += duration;
      sceneFiles.push(clip.filePath);
      this.progress(current, 'VIDEO_RENDER', 78 + Math.round(16 * (i + 1) / script.scenes.length),
        `Rendered scene ${i + 1}/${script.scenes.length}`);
    }
    this.progress(run, 'VIDEO_RENDER', 94, 'Stitching video');
    const joined = path.join(scratch, 'joined.mp4');
    await concatScenes(sceneFiles, joined, scratch, run.ctx);
    this.progress(run, 'VIDEO_RENDER', 94, 'Adding chapters');
    const metadata = path.join(scratch, 'chapters.txt');
    fs.writeFileSync(metadata, buildChapterMetadata(chapters));
    const finalVideo = path.join(temporaryPackage, 'condensed_lecture.mp4');
    await addChapters(joined, metadata, finalVideo, run.ctx);
    this.progress(run, 'VIDEO_RENDER', 94, 'Validating video');
    await runOperation(run.ctx, 'final-validation', child => {
      const report = createValidationReporter(run, child);
      return validateVideo(finalVideo, t, { context: child, onProgress(progress) {
        try { report(progress); }
        catch (error) {
          // The guarded line reader sanitizes callback errors. Latch a typed
          // reason before that boundary, so it survives cleanup and later shutdown.
          if (isInterruption(error)) run.stop.abort(error);
          throw error;
        }
      } });
    }, { mediaSeconds: t });
    this.progress(run, 'VIDEO_RENDER', 94, 'Publishing output');
    const artifacts = await runOperation(run.ctx, 'publication', async ctx => {
      await this.checkpoint('package_video', finalVideo, ctx);
      throwIfInterrupted(ctx);
      const manifest: SceneManifest = { version: 1, jobId, duration: t, scenes: manifestScenes };
      fs.writeFileSync(path.join(temporaryPackage, 'scenes.json'), JSON.stringify(manifest, null, 2));
      await this.checkpoint('package_manifest', path.join(temporaryPackage, 'scenes.json'), ctx);
      throwIfInterrupted(ctx);
      const members = [ { key: 'final_video', name: 'condensed_lecture.mp4' }, { key: 'scenes_manifest', name: 'scenes.json' },
        ...manifestScenes.map(scene => ({ key: `output_thumb/${scene.index}`, name: `thumbs/scene-${String(scene.index).padStart(3, '0')}.png` })) ];
      const quizSelection = readArtifactSelection(jobId, 'quiz');
      if (!quizSelection) throw new Error('Quiz selection missing');
      const quiz = await getSelectedArtifact(jobId, 'quiz', quizSelection.fingerprint, ctx);
      throwIfInterrupted(ctx);
      if (!quiz) throw new Error('Selected quiz unavailable');
      if (quiz.outcome === 'available') {
        await runOperation(ctx, 'publication', async () => {
          fs.copyFileSync(quiz.filePath, path.join(temporaryPackage, 'quiz.json'));
        }, { bytes: quiz.size });
        throwIfInterrupted(ctx);
        await this.checkpoint('package_quiz', path.join(temporaryPackage, 'quiz.json'), ctx);
        throwIfInterrupted(ctx);
        members.push({ key: 'output_quiz', name: 'quiz.json' });
      }
      if (script.qa.length) {
        fs.writeFileSync(path.join(temporaryPackage, 'qa_digest.md'), this.buildQaDigest(job, script));
        await this.checkpoint('package_qa_digest', path.join(temporaryPackage, 'qa_digest.md'), ctx);
        throwIfInterrupted(ctx);
        members.push({ key: 'qa_digest', name: 'qa_digest.md' });
      }
      // Rename the closed, validated package before selection. A crash leaves an unselected orphan.
      await runOperation(ctx, 'publication', async () => { fs.renameSync(temporaryPackage, packageDir); });
      throwIfInterrupted(ctx);
      const artifacts: Extract<SelectedArtifact, { outcome: 'available' }>[] = [];
      for (const member of members) {
        const filePath = path.join(packageDir, member.name);
        const sha256 = await hashFile(filePath, ctx);
        artifacts.push({ jobId, logicalKey: member.key, outcome: 'available', filePath, sha256,
          size: fs.statSync(filePath).size, fingerprint: artifactFingerprint(['output-package-v1', packageId, sha256]),
          producerToken: run.token, generation: run.generation, ...(member.key === 'final_video' ? { duration: t } : {}) });
      }
      await this.checkpoint('final_package', packageDir, ctx);
      throwIfInterrupted(ctx);
      return artifacts;
    });
    completeOutput(run, { artifacts, duration: t });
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
