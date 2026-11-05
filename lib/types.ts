// Core domain types for LectureCleaner v3 (lecture regeneration pipeline).

export type JobStage =
  | 'UPLOADED'
  | 'QUEUED'
  | 'PARSING_INPUTS'
  | 'SCRIPT_GENERATION'
  | 'AUDIO_SYNTHESIS'
  | 'VIDEO_RENDER'
  | 'COMPLETED'
  | 'FAILED';

/** Public activity derived from SQLite status and current run ownership. */
export type JobActivity = 'uploading' | 'queued' | 'retrying' | 'processing' | 'recovering' | 'completed' | 'failed';

export type AudienceLevel = 'high_school' | 'undergraduate' | 'graduate' | 'professional';

export type ReviewMode = 'quick' | 'standard';

export interface LectureContext {
  courseName?: string;
  lectureTopic?: string;
  audienceLevel: AudienceLevel;
}

export interface TranscriptSegment {
  id?: string;
  speaker: string;
  start: number; // seconds
  end: number;   // seconds
  text: string;
}

export interface Scene {
  /** 1-based deck page to display verbatim, when that page is a high-value visual. */
  originalSlide?: number;
  narration: string;        // condensed teaching prose to be spoken
  sourceStart?: number;     // seconds into the original lecture (transcript jobs only)
  sourceEnd?: number;
  slideTitle?: string;      // generated review slide (when originalSlide is absent)
  slideBullets?: string[];
  /** Topic section this scene belongs to (v5: validator-required; optional in TS for legacy scripts). */
  sectionTitle?: string;
  /** v11: marks a section-opening everyday-life metaphor scene, generated (not extracted from the deck). */
  kind?: 'analogy';
  /** v11: image-generation prompt for the analogy illustration; a constraint on rendering, never narration. */
  imagePrompt?: string;
}

export interface QaItem {
  question: string;
  answer: string;
  timestamp: number; // seconds into the original lecture
}

export interface LectureScript {
  scenes: Scene[];
  qa: QaItem[];
}

export interface Job {
  id: string;
  status: JobStage;
  progress: number;      // 0-100
  currentStep: string;
  originalFilename: string;
  originalDuration?: number; // seconds, derived from last transcript segment
  lectureContext: LectureContext;
  mode: ReviewMode;
  warnings?: string[];
  /** Agent-chosen narration word target (clamped), set at script generation. */
  targetWords?: number;
  targetRationale?: string;
  transcriptPath?: string;
  slidesPath?: string;
  notesPath?: string;
  scriptPath?: string;
  outputPath?: string;
  qaDigestPath?: string;
  outputDuration?: number; // seconds
  errorMessage?: string;
  errorStage?: string;
  retryCount: number;
  queueGeneration: number;
  runToken?: string;
  leaseUntilMs?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface Artifact {
  id: number;
  jobId: string;
  type:
    | 'transcript'
    | 'slides'
    | 'notes'
    | 'script'
    | 'scene_audio'
    | 'scene_video'
    | 'analogy_images'
    | 'final_video'
    | 'qa_digest'
    | 'scenes_manifest'
    | 'quiz';
  filePath: string;
  stage: JobStage;
  checksum?: string;
  createdAt: string;
}

// Interactive Study Player: scene-synced manifest written alongside the final video.
export interface SceneManifestEntry {
  index: number;        // 0-based
  start: number;        // seconds, inclusive
  end: number;          // seconds, exclusive (last scene: == duration)
  sectionTitle: string; // '' when absent
  title: string;        // slideTitle ?? `Slide ${originalSlide}` ?? `Part ${i+1}` (same as chapter label logic)
  narration: string;
  thumbUrl: string;     // `/outputs/<jobId>/thumbs/scene-000.png`
  /** v11: present only on analogy scenes (omitted, never undefined, otherwise). */
  kind?: 'analogy';
}

export interface SceneManifest {
  version: 1;
  jobId: string;
  duration: number;
  scenes: SceneManifestEntry[];
}

// Active-recall quiz: LLM-generated questions grounded in specific scenes.
export interface QuizQuestion {
  /** Verbatim body-section title from the script. */
  sectionTitle: string;
  /** 0-based script/manifest scene whose content answers the question. */
  sceneIndex: number;
  question: string;
  /** Exactly 4 (validator-enforced). */
  choices: string[];
  /** 0-3. */
  correctIndex: number;
  /** One sentence shown after answering. */
  explanation: string;
}

export interface QuizManifest {
  version: 1;
  jobId: string;
  questions: QuizQuestion[];
}

// Analogy scenes: LLM-proposed everyday-life metaphors, one per body section.
export interface AnalogyProposal {
  /** Verbatim body-section title from the script. */
  sectionTitle: string;
  title: string;
  narration: string;
  bullets: string[];
  imagePrompt: string;
}
