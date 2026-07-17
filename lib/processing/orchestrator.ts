import fs from 'fs';
import path from 'path';
import {
  createJob, getJob, updateJobProgress, updateJobPaths, updateJobDuration,
  failJob, completeJob, saveArtifact,
  createSegmentsFromTranscript, getSegments, getSegmentCount,
} from '@/lib/db';
import { parseZoomTranscript } from '@/lib/transcript';
import { renderPdfToPngs, extractPdfText, convertPptxToPdf } from '@/lib/slides/pdf';
import { renderGeneratedSlide } from '@/lib/slides/generate';
import { generateLectureScript } from '@/lib/script/generate';
import { validateLectureScript } from '@/lib/script/schema';
import { createGeminiClient, JsonGenerator, SCRIPT_SYSTEM_PROMPT } from '@/lib/gemini';
import { EdgeTtsEngine } from '@/lib/tts/edgeTts';
import { TtsEngine } from '@/lib/tts/types';
import {
  renderScene, concatScenes, buildChapterMetadata, addChapters, validateRender,
} from '@/lib/render/video';
import { getVideoDuration } from '@/lib/ffmpeg';
import { Job, JobStage, LectureContext, LectureScript } from '@/lib/types';

export interface JobInputs {
  transcript: { name: string; content: Buffer };
  slides?: { name: string; content: Buffer } | null;
  notes?: { name: string; content: Buffer } | null;
  lectureContext: Partial<LectureContext>;
}

export interface OrchestratorDeps {
  gemini?: JsonGenerator | null;
  tts?: TtsEngine;
}

function jobsDataDir(): string {
  return process.env.JOBS_DATA_DIR || path.join(process.cwd(), 'data', 'jobs');
}
function outputsDir(): string {
  return process.env.OUTPUTS_DIR || path.join(process.cwd(), 'public', 'outputs');
}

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
    const job = createJob(inputs.transcript.name || 'transcript', inputs.lectureContext);
    const d = this.dirs(job.id);
    for (const dir of Object.values(d)) fs.mkdirSync(dir, { recursive: true });

    const ext = path.extname(inputs.transcript.name || '') || '.txt';
    const transcriptPath = path.join(d.inputs, `transcript${ext}`);
    fs.writeFileSync(transcriptPath, inputs.transcript.content);
    const paths: Parameters<typeof updateJobPaths>[1] = { transcriptPath };

    if (inputs.slides) {
      const isPptx = /\.pptx$/i.test(inputs.slides.name || '');
      const rawPath = path.join(d.inputs, isPptx ? 'slides.pptx' : 'slides.pdf');
      fs.writeFileSync(rawPath, inputs.slides.content);
      paths.slidesPath = isPptx ? await convertPptxToPdf(rawPath, d.inputs) : rawPath;
    }
    if (inputs.notes) {
      const notesPath = path.join(d.inputs, 'notes.txt');
      fs.writeFileSync(notesPath, inputs.notes.content);
      paths.notesPath = notesPath;
    }
    updateJobPaths(job.id, paths);
    return job.id;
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

  private loadSlideTexts(jobId: string): string[] | null {
    const p = this.slideTextsPath(jobId);
    return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf-8')) as string[]) : null;
  }

  private loadScript(job: Job): LectureScript {
    if (!job.scriptPath || !fs.existsSync(job.scriptPath)) {
      throw new Error('script.json missing — cannot continue');
    }
    return validateLectureScript(JSON.parse(fs.readFileSync(job.scriptPath, 'utf-8')));
  }

  private sortedSlidePngs(jobId: string): string[] {
    const dir = this.dirs(jobId).slides;
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('slide') && f.endsWith('.png'))
      .sort()
      .map((f) => path.join(dir, f));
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
    // The transcript and slides blocks resume independently: a job that failed
    // after segments were written but before slide processing finished (e.g. a
    // poppler crash) must still render its uploaded deck on resume instead of
    // silently falling back to generated slides.
    let didWork = false;

    // ---- Transcript block: skip if segments already exist (resume) ----
    if (getSegmentCount(jobId) === 0) {
      updateJobProgress(jobId, 'PARSING_INPUTS', 5, 'Parsing transcript');
      const raw = fs.readFileSync(job.transcriptPath!, 'utf-8');
      const segments = parseZoomTranscript(raw);
      if (segments.length === 0) {
        throw new Error('Could not parse transcript: no segments found. Supported formats: VTT, SRT, Whisper JSON.');
      }
      createSegmentsFromTranscript(jobId, segments);
      updateJobDuration(jobId, segments[segments.length - 1].end);
      saveArtifact(jobId, 'transcript', job.transcriptPath!, 'PARSING_INPUTS');
      didWork = true;
    }

    // ---- Slides block: run when a deck is uploaded and its outputs are missing ----
    const slideOutputsMissing =
      !fs.existsSync(this.slideTextsPath(jobId)) || this.sortedSlidePngs(jobId).length === 0;
    if (job.slidesPath && slideOutputsMissing) {
      updateJobProgress(jobId, 'PARSING_INPUTS', 12, 'Rendering slide deck');
      // Clear any stale slide-*.png (partial pdftoppm output from a crashed
      // attempt, or generated-fallback slides) so re-rendered PDF pages are never
      // mixed with leftovers. Cheap: this is a per-job work dir.
      for (const png of this.sortedSlidePngs(jobId)) fs.rmSync(png, { force: true });
      const pngs = await renderPdfToPngs(job.slidesPath, this.dirs(jobId).slides);
      if (pngs.length === 0) throw new Error('Slide PDF rendered zero pages');
      const texts = await extractPdfText(job.slidesPath);
      fs.writeFileSync(this.slideTextsPath(jobId), JSON.stringify(texts));
      saveArtifact(jobId, 'slides', this.slideTextsPath(jobId), 'PARSING_INPUTS');
      didWork = true;
    }

    // Only advance progress if this stage actually did work, so resuming a job
    // whose inputs are all already parsed never flips its status backward.
    if (didWork) updateJobProgress(jobId, 'PARSING_INPUTS', 20, 'Inputs parsed');
  }

  // ---- Stage 2: SCRIPT_GENERATION ---------------------------------------

  private async runScriptGeneration(jobId: string): Promise<void> {
    let job = this.mustGet(jobId);
    const scriptPath = path.join(this.dirs(jobId).work, 'script.json');
    if (job.scriptPath && fs.existsSync(job.scriptPath)) return; // resume

    updateJobProgress(jobId, 'SCRIPT_GENERATION', 25, 'Generating condensed lecture script');
    const gemini = this.deps.gemini ?? createGeminiClient(SCRIPT_SYSTEM_PROMPT);
    if (!gemini) {
      throw new Error('GOOGLE_API_KEY is not configured — script generation requires Gemini.');
    }
    const slideTexts = this.loadSlideTexts(jobId);
    const notesText =
      job.notesPath && fs.existsSync(job.notesPath) ? fs.readFileSync(job.notesPath, 'utf-8') : null;
    const script = await generateLectureScript(gemini, {
      context: job.lectureContext,
      segments: getSegments(jobId),
      slideTexts,
      notesText,
    });

    if (!slideTexts) {
      updateJobProgress(jobId, 'SCRIPT_GENERATION', 38, 'Rendering generated slides');
      script.scenes.forEach((s, i) => (s.slideNumber = i + 1));
      for (let i = 0; i < script.scenes.length; i++) {
        const s = script.scenes[i];
        await renderGeneratedSlide(
          s.slideTitle ?? `Part ${i + 1}`,
          s.slideBullets ?? [],
          path.join(this.dirs(jobId).slides, `slide-${String(i + 1).padStart(3, '0')}.png`)
        );
      }
    }

    fs.writeFileSync(scriptPath, JSON.stringify(script, null, 2));
    updateJobPaths(jobId, { scriptPath });
    saveArtifact(jobId, 'script', scriptPath, 'SCRIPT_GENERATION');
    updateJobProgress(jobId, 'SCRIPT_GENERATION', 45, 'Script ready');
  }

  // ---- Stage 3: AUDIO_SYNTHESIS -----------------------------------------

  private narrationItems(script: LectureScript): { key: string; text: string }[] {
    const items = script.scenes.map((s, i) => ({
      key: `scene_${String(i).padStart(3, '0')}`,
      text: s.narration,
    }));
    if (script.qa.length > 0) {
      const qaText = script.qa
        .map((q, i) => `Question ${i + 1}: ${q.question} The professor answered: ${q.answer}`)
        .join(' ');
      items.push({ key: 'qa', text: `Now, the questions students asked during this lecture. ${qaText}` });
    }
    return items;
  }

  private async runAudioSynthesis(jobId: string): Promise<void> {
    const job = this.mustGet(jobId);
    const script = this.loadScript(job);
    const tts = this.deps.tts ?? new EdgeTtsEngine();
    const items = this.narrationItems(script);
    const audioDir = this.dirs(jobId).audio;

    // Method-level resume: if every narration mp3 already exists and is non-empty,
    // there is nothing to synthesize. Return WITHOUT a progress update so a resumed
    // COMPLETED job is not flipped back to AUDIO_SYNTHESIS (which would trigger a
    // downstream re-mux and duplicate artifact rows).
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
    const sceneFiles: string[] = [];
    const chapters: { title: string; start: number; end: number }[] = [];
    let t = 0;

    for (let i = 0; i < script.scenes.length; i++) {
      const scene = script.scenes[i];
      const png = slidePngs[Math.min((scene.slideNumber ?? 1) - 1, slidePngs.length - 1)];
      const audio = path.join(d.audio, `scene_${String(i).padStart(3, '0')}.mp3`);
      const out = path.join(d.video, `scene_${String(i).padStart(3, '0')}.mp4`);
      if (!fs.existsSync(out)) await renderScene(png, audio, out);
      const dur = await getVideoDuration(out);
      chapters.push({ title: scene.slideTitle ?? `Part ${i + 1}`, start: t, end: t + dur });
      t += dur;
      sceneFiles.push(out);
      updateJobProgress(
        jobId, 'VIDEO_RENDER',
        78 + Math.round((14 * (i + 1)) / (script.scenes.length + 1)),
        `Rendered scene ${i + 1}/${script.scenes.length}`
      );
    }

    if (script.qa.length > 0) {
      const qaPng = path.join(d.slides, 'qa.png');
      if (!fs.existsSync(qaPng)) {
        await renderGeneratedSlide(
          'Student Q&A',
          script.qa.map((q) => q.question).slice(0, 6),
          qaPng
        );
      }
      const qaOut = path.join(d.video, 'qa.mp4');
      if (!fs.existsSync(qaOut)) await renderScene(qaPng, path.join(d.audio, 'qa.mp3'), qaOut);
      const dur = await getVideoDuration(qaOut);
      chapters.push({ title: 'Student Q&A', start: t, end: t + dur });
      t += dur;
      sceneFiles.push(qaOut);
    }

    updateJobProgress(jobId, 'VIDEO_RENDER', 94, 'Stitching final video');
    const joined = path.join(d.video, 'joined.mp4');
    await concatScenes(sceneFiles, joined, d.video);
    const metaPath = path.join(d.video, 'chapters.txt');
    fs.writeFileSync(metaPath, buildChapterMetadata(chapters));
    const finalPath = path.join(d.outputs, 'condensed_lecture.mp4');
    fs.mkdirSync(d.outputs, { recursive: true });
    await addChapters(joined, metaPath, finalPath);
    await validateRender(finalPath, t);

    const qaDigestPath = path.join(d.outputs, 'qa_digest.md');
    fs.writeFileSync(qaDigestPath, this.buildQaDigest(job, script));
    saveArtifact(jobId, 'final_video', finalPath, 'VIDEO_RENDER');
    saveArtifact(jobId, 'qa_digest', qaDigestPath, 'VIDEO_RENDER');
    completeJob(jobId, finalPath, qaDigestPath, t);
  }

  private buildQaDigest(job: Job, script: LectureScript): string {
    const header = `# Student Q&A — ${job.lectureContext.lectureTopic || job.originalFilename}\n`;
    if (script.qa.length === 0) return `${header}\nNo student questions were detected in this lecture.\n`;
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
