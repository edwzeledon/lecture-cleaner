// lib/types.ts
// Central type definitions for LectureCleaner v2

// ============================================================================
// JOB & PROCESSING STAGES
// ============================================================================

/**
 * Job processing stages - explicit and queryable
 * Supports resumable processing from any checkpoint
 */
export type JobStage =
  | 'UPLOADED'
  | 'TRANSCRIBING'
  | 'TRANSCRIPT_READY'
  | 'CLASSIFYING_GEMINI'
  | 'REVIEW_READY'
  | 'VIDEO_PROCESSING'
  | 'COMPLETED'
  | 'FAILED';

/**
 * Legacy job status (kept for backward compatibility)
 */
export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed';

// ============================================================================
// SEGMENT CLASSIFICATION
// ============================================================================

/**
 * Segment classification types from Gemini
 */
export type SegmentClassification =
  | 'lecture'
  | 'student_question'
  | 'tangent'
  | 'filler';

/**
 * Legacy segment type (kept for backward compatibility)
 */
export type SegmentType = 'lecture' | 'question' | 'tangent';

/**
 * Audience level for Gemini context
 */
export type AudienceLevel =
  | 'high_school'
  | 'undergraduate'
  | 'graduate'
  | 'professional';

// ============================================================================
// TRANSCRIPT SEGMENTS
// ============================================================================

/**
 * Normalized transcript segment with timestamps in seconds
 */
export interface TranscriptSegment {
  id?: string;
  speaker: string;
  start: number;
  end: number;
  text: string;
}

/**
 * Classified segment with Gemini analysis
 */
export interface ClassifiedSegment {
  id: string;
  speaker: string;
  start: number;
  end: number;
  text: string;
  classification: SegmentClassification;
  confidence: number;
  reason: string;
  flaggedForReview: boolean;
  userOverride?: SegmentClassification;
  includedInOutput: boolean;
}

/**
 * Video timestamp range for cutting
 */
export interface TimeRange {
  start: number;
  end: number;
}

/**
 * Legacy classified segment format
 */
export interface LegacyClassifiedSegment extends TimeRange {
  type: SegmentType;
  reason?: string;
}

// ============================================================================
// LECTURE CONTEXT
// ============================================================================

/**
 * Lecture context for Gemini classification
 */
export interface LectureContext {
  courseName?: string;
  lectureTopic?: string;
  audienceLevel: AudienceLevel;
}

// ============================================================================
// JOB DEFINITIONS
// ============================================================================

/**
 * Processing job with full persistence (v2)
 */
export interface Job {
  id: string;
  status: JobStage;
  progress: number;
  currentStep: string;

  // Metadata
  originalFilename: string;
  originalDuration?: number;

  // Lecture context
  lectureContext: LectureContext;

  // Results
  cleanDuration?: number;
  questionsDuration?: number;
  removedDuration?: number;

  // Paths
  videoPath?: string;
  transcriptPath?: string;
  cleanLecturePath?: string;
  questionsPath?: string;

  // Error handling
  errorMessage?: string;
  errorStage?: JobStage;
  retryCount: number;

  // Timestamps
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
}

/**
 * Legacy processing job (kept for backward compatibility)
 */
export interface ProcessingJob {
  id: string;
  status: JobStatus;
  progress: number;
  currentStep: string;
  error?: string;
  result?: ProcessingResult;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================================================
// ARTIFACTS & PERSISTENCE
// ============================================================================

/**
 * Artifact tracking for resumable processing
 */
export interface Artifact {
  id: number;
  jobId: string;
  type: 'transcript' | 'classifications' | 'segment_video' | 'final_video';
  filePath: string;
  stage: JobStage;
  checksum?: string;
  createdAt: Date;
}

// ============================================================================
// GEMINI API TYPES
// ============================================================================

/**
 * Gemini API request format
 */
export interface GeminiClassificationRequest {
  lecture_context: {
    course: string;
    lecture_topic: string;
    audience: string;
  };
  segments: Array<{
    id: string;
    start: number;
    end: number;
    speaker: string;
    text: string;
  }>;
}

/**
 * Gemini API response format (strict JSON)
 */
export interface GeminiClassificationResponse {
  segments: Array<{
    id: string;
    classification: SegmentClassification;
    confidence: number;
    reason: string;
  }>;
}

/**
 * Chunked transcript for Gemini processing
 */
export interface TranscriptChunk {
  chunkIndex: number;
  totalChunks: number;
  segments: TranscriptSegment[];
  startTime: number;
  endTime: number;
}

// ============================================================================
// PROCESSING STATISTICS
// ============================================================================

/**
 * Processing statistics for UI display
 */
export interface ProcessingStats {
  originalDuration: number;
  cleanDuration: number;
  questionsDuration: number;
  removedDuration: number;
  lecturePercentage: number;
  segmentCounts: {
    lecture: number;
    studentQuestion: number;
    tangent: number;
    filler: number;
    flaggedForReview: number;
  };
}

/**
 * Legacy processing result
 */
export interface ProcessingResult {
  cleanLectureUrl: string;
  questionsUrl: string;
  segments: {
    lecture: LegacyClassifiedSegment[];
    questions: LegacyClassifiedSegment[];
    tangents: LegacyClassifiedSegment[];
  };
  displaySegments?: {
    lecture: TranscriptSegment[];
    questions: TranscriptSegment[];
    tangents: TranscriptSegment[];
  };
  originalTranscript: TranscriptSegment[];
  stats: {
    originalDuration: number;
    cleanDuration: number;
    questionsDuration: number;
    removedDuration: number;
  };
}

// ============================================================================
// REVIEW & USER INPUT
// ============================================================================

/**
 * Review submission payload
 */
export interface ReviewSubmission {
  segmentUpdates: Array<{
    id: string;
    includedInOutput: boolean;
    userOverride?: SegmentClassification;
  }>;
}

// ============================================================================
// API TYPES
// ============================================================================

/**
 * API request types
 */
export interface ProcessRequest {
  videoPath: string;
  transcriptPath: string;
}

export interface ProcessResponse {
  jobId: string;
  message: string;
}

/**
 * API response types
 */
export interface StatusResponse {
  job: ProcessingJob;
}

export interface JobResponse {
  job: Job;
  segments?: ClassifiedSegment[];
  stats?: ProcessingStats;
}

export interface JobListResponse {
  jobs: Job[];
}

export interface HealthResponse {
  status: 'healthy' | 'degraded' | 'unhealthy';
  services: {
    database: boolean;
    ffmpeg: boolean;
    whisperx: boolean;
    gemini: boolean;
  };
  version: string;
}

// ============================================================================
// ERROR HANDLING
// ============================================================================

/**
 * Error types for recovery handling
 */
export type ErrorType =
  | 'WHISPERX_NOT_INSTALLED'
  | 'WHISPERX_TIMEOUT'
  | 'GEMINI_RATE_LIMIT'
  | 'GEMINI_UNAVAILABLE'
  | 'FFMPEG_SEGMENT_FAIL'
  | 'FFMPEG_CONCAT_FAIL'
  | 'DISK_FULL'
  | 'UNKNOWN';

export interface ProcessingError {
  type: ErrorType;
  message: string;
  stage: JobStage;
  recoverable: boolean;
  retryAfterMs?: number;
  userMessage: string;
}

// ============================================================================
// LEGACY TYPES (backward compatibility)
// ============================================================================

/**
 * Raw Zoom transcript format
 */
export interface ZoomTranscriptEntry {
  timestamp?: string;
  start?: number;
  end?: number;
  speaker?: string;
  text: string;
}

/**
 * FFmpeg processing options
 */
export interface FFmpegOptions {
  inputFile: string;
  segments: TimeRange[];
  outputFile: string;
  tempDir: string;
}

/**
 * Progress update callback
 */
export type ProgressCallback = (progress: number, step: string) => void;