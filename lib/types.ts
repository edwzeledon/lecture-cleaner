// lib/types.ts
// Central type definitions for the entire application

/**
 * Normalized transcript segment
 * All timestamps in seconds (float)
 */
export interface TranscriptSegment {
  speaker: string; // "Professor", "Student", or specific name
  start: number; // Start time in seconds
  end: number; // End time in seconds
  text: string; // Spoken text content
}

/**
 * Video timestamp range for cutting
 */
export interface TimeRange {
  start: number; // Start time in seconds
  end: number; // End time in seconds
}

/**
 * Classification result for a segment
 */
export type SegmentType = 'lecture' | 'question' | 'tangent';

export interface ClassifiedSegment extends TimeRange {
  type: SegmentType;
  reason?: string; // Why it was classified this way (for debugging)
}

/**
 * Processing job state
 */
export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface ProcessingJob {
  id: string;
  status: JobStatus;
  progress: number; // 0-100
  currentStep: string;
  error?: string;
  result?: ProcessingResult;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Final processing result
 */
export interface ProcessingResult {
  cleanLectureUrl: string; // URL to download clean lecture
  questionsUrl: string; // URL to download student questions
  segments: {
    lecture: ClassifiedSegment[];
    questions: ClassifiedSegment[];
    tangents: ClassifiedSegment[];
  };
  // Fine-grained segments intended for UI display (preserve original text bubbles)
  displaySegments?: {
    lecture: TranscriptSegment[];
    questions: TranscriptSegment[];
    tangents: TranscriptSegment[];
  };
  originalTranscript: TranscriptSegment[];
  stats: {
    originalDuration: number; // seconds
    cleanDuration: number; // seconds
    questionsDuration: number; // seconds
    removedDuration: number; // seconds
  };
}

/**
 * Raw Zoom transcript format
 * Supports the common Zoom VTT/SRT export format
 */
export interface ZoomTranscriptEntry {
  timestamp?: string; // e.g., "00:02:30.500"
  start?: number; // Alternative: direct seconds
  end?: number;
  speaker?: string;
  text: string;
}

/**
 * API request/response types
 */
export interface ProcessRequest {
  videoPath: string; // Local file path
  transcriptPath: string; // Local file path
}

export interface ProcessResponse {
  jobId: string;
  message: string;
}

export interface StatusResponse {
  job: ProcessingJob;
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