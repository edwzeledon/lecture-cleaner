// lib/processing/orchestrator.ts
// Pipeline coordinator for the entire processing flow

import path from 'path';
import fs from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import {
  Job,
  JobStage,
  LectureContext,
  TranscriptSegment,
  ClassifiedSegment,
  ProcessingError,
  ErrorType,
  ProgressCallback,
  SegmentClassification,
} from '../types';
import {
  createJob,
  getJob,
  updateJobProgress,
  updateJobVideoPath,
  updateJobTranscriptPath,
  updateJobDuration,
  failJob,
  completeJob,
  resetJobToStage,
  saveArtifact,
  getArtifactByType,
  isArtifactValid,
  createSegmentsFromTranscript,
  getSegments,
  batchUpdateClassifications,
  getIncludedTimeRanges,
  getExcludedTimeRanges,
  calculateDurations,
} from '../db';
import { parseZoomTranscript } from '../transcript';
import { isGeminiConfigured, HEURISTIC_RULES } from '../gemini';
import { stitchVideoSegments, getVideoDuration, cleanupTempDir } from '../ffmpeg';
import { runWhisperTranscription, runGeminiClassification } from './pythonRunner';

/**
 * Orchestrator configuration
 */
export interface OrchestratorConfig {
  uploadsDir: string;
  outputsDir: string;
  tempDir: string;
}

const DEFAULT_CONFIG: OrchestratorConfig = {
  uploadsDir: path.join(process.cwd(), 'public', 'uploads'),
  outputsDir: path.join(process.cwd(), 'public', 'outputs'),
  tempDir: path.join(process.cwd(), 'tmp'),
};

/**
 * Main processing orchestrator
 */
export class ProcessingOrchestrator {
  private config: OrchestratorConfig;

  constructor(config: Partial<OrchestratorConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Start processing a new job
   */
  async startJob(
    videoFile: File,
    lectureContext: Partial<LectureContext> = {},
    transcriptFile?: File
  ): Promise<Job> {
    // Create job in database
    const job = createJob(videoFile.name, {
      courseName: lectureContext.courseName,
      lectureTopic: lectureContext.lectureTopic,
      audienceLevel: lectureContext.audienceLevel || 'undergraduate',
    });

    // Create directories
    const jobUploadDir = path.join(this.config.uploadsDir, job.id);
    const jobTempDir = path.join(this.config.tempDir, job.id);
    const jobOutputDir = path.join(this.config.outputsDir, job.id);

    await fs.mkdir(jobUploadDir, { recursive: true });
    await fs.mkdir(jobTempDir, { recursive: true });
    await fs.mkdir(jobOutputDir, { recursive: true });

    // Save video file
    const videoPath = path.join(jobUploadDir, 'original.mp4');
    const videoBuffer = Buffer.from(await videoFile.arrayBuffer());
    await fs.writeFile(videoPath, videoBuffer);
    updateJobVideoPath(job.id, videoPath);

    // Save transcript if provided
    if (transcriptFile) {
      const transcriptPath = path.join(jobUploadDir, 'transcript.txt');
      const transcriptBuffer = Buffer.from(await transcriptFile.arrayBuffer());
      await fs.writeFile(transcriptPath, transcriptBuffer);
      updateJobTranscriptPath(job.id, transcriptPath);
    }

    // Start async processing
    this.processJob(job.id).catch((error) => {
      console.error(`Job ${job.id} failed:`, error);
      this.handleError(job.id, error);
    });

    return getJob(job.id)!;
  }

  /**
   * Resume a job from its last successful stage
   */
  async resumeJob(jobId: string): Promise<Job | null> {
    const job = getJob(jobId);
    if (!job) return null;

    // Determine where to resume
    const stage = this.getResumeStage(job);
    if (!stage) {
      return job; // Nothing to resume
    }

    resetJobToStage(jobId, stage);

    // Continue processing
    this.processJob(jobId).catch((error) => {
      console.error(`Job ${jobId} failed on resume:`, error);
      this.handleError(jobId, error);
    });

    return getJob(jobId);
  }

  /**
   * Main processing pipeline
   */
  private async processJob(jobId: string): Promise<void> {
    const job = getJob(jobId);
    if (!job) throw new Error('Job not found');

    const jobTempDir = path.join(this.config.tempDir, jobId);
    const jobOutputDir = path.join(this.config.outputsDir, jobId);

    try {
      // Stage 1: Transcription
      if (this.shouldRunStage(job, 'TRANSCRIBING')) {
        await this.runTranscription(jobId);
      }

      // Stage 2: Classification
      if (this.shouldRunStage(job, 'CLASSIFYING_GEMINI')) {
        await this.runClassification(jobId);
      }

      // After classification, wait for user review
      const currentJob = getJob(jobId);
      if (currentJob?.status === 'REVIEW_READY') {
        // Processing paused for review
        return;
      }

      // Stage 3: Video processing (only after review approval)
      if (this.shouldRunStage(job, 'VIDEO_PROCESSING')) {
        await this.runVideoProcessing(jobId);
      }
    } catch (error) {
      throw error;
    }
  }

  /**
   * Run transcription stage
   */
  private async runTranscription(jobId: string): Promise<void> {
    updateJobProgress(jobId, 'TRANSCRIBING', 5, 'Starting transcription');

    const job = getJob(jobId)!;
    const jobTempDir = path.join(this.config.tempDir, jobId);
    const transcriptJsonPath = path.join(jobTempDir, 'transcript.json');

    let segments: TranscriptSegment[];

    if (job.transcriptPath) {
      // Parse provided transcript
      updateJobProgress(jobId, 'TRANSCRIBING', 10, 'Parsing provided transcript');
      const transcriptContent = await fs.readFile(job.transcriptPath, 'utf-8');
      segments = parseZoomTranscript(transcriptContent);
    } else if (job.videoPath) {
      // Run Whisper transcription via Python
      updateJobProgress(jobId, 'TRANSCRIBING', 10, 'Running Whisper transcription');
      
      await runWhisperTranscription(
        job.videoPath,
        transcriptJsonPath,
        (progress, message) => {
          updateJobProgress(
            jobId,
            'TRANSCRIBING',
            10 + progress * 0.7,
            message || 'Transcribing audio'
          );
        }
      );

      const transcriptContent = await fs.readFile(transcriptJsonPath, 'utf-8');
      segments = parseZoomTranscript(transcriptContent);
    } else {
      throw new Error('No video or transcript file available');
    }

    // Ensure segments have IDs
    segments = segments.map((seg, i) => ({
      ...seg,
      id: seg.id || `seg_${i}`,
    }));

    // Save segments to database
    createSegmentsFromTranscript(jobId, segments);

    // Save transcript artifact
    await fs.writeFile(transcriptJsonPath, JSON.stringify({ segments }, null, 2));
    saveArtifact(jobId, 'transcript', transcriptJsonPath, 'TRANSCRIPT_READY');

    // Get video duration
    if (job.videoPath) {
      const duration = await getVideoDuration(job.videoPath);
      updateJobDuration(jobId, duration);
    }

    updateJobProgress(jobId, 'TRANSCRIPT_READY', 25, 'Transcript ready');
  }

  /**
   * Run classification stage
   */
  private async runClassification(jobId: string): Promise<void> {
    updateJobProgress(jobId, 'CLASSIFYING_GEMINI', 30, 'Starting classification');

    const job = getJob(jobId)!;
    const segments = getSegments(jobId);
    const jobTempDir = path.join(this.config.tempDir, jobId);
    
    // Prepare transcript JSON for Gemini
    const transcriptPath = path.join(jobTempDir, 'transcript.json');
    const classificationsPath = path.join(jobTempDir, 'classified.json');
    
    // Ensure transcript file exists with correct format
    const transcriptData = {
      segments: segments.map((s) => ({
        id: s.id,
        start: s.start,
        end: s.end,
        text: s.text,
        speaker: s.speaker || 'Unknown',
      })),
    };
    await fs.writeFile(transcriptPath, JSON.stringify(transcriptData, null, 2));

    // Check if Gemini API key is configured
    const hasGeminiKey = process.env.GOOGLE_API_KEY && process.env.GOOGLE_API_KEY !== 'your_gemini_api_key_here';
    
    if (hasGeminiKey) {
      // Run Gemini classification via Python
      updateJobProgress(jobId, 'CLASSIFYING_GEMINI', 35, 'Running Gemini classification');
      
      try {
        await runGeminiClassification(
          transcriptPath,
          classificationsPath,
          (progress, message) => {
            updateJobProgress(
              jobId,
              'CLASSIFYING_GEMINI',
              35 + progress * 0.4,
              message || 'Classifying segments'
            );
          }
        );

        // Parse classification results
        const classifiedContent = await fs.readFile(classificationsPath, 'utf-8');
        const classifiedData = JSON.parse(classifiedContent);
        
        // Update segment classifications in database
        const updates = classifiedData.segments.map((seg: any) => ({
          id: seg.id,
          classification: seg.classification,
          confidence: seg.confidence || 0.8,
          reason: seg.reason || '',
        }));
        batchUpdateClassifications(updates);
        
        // Save as artifact
        saveArtifact(jobId, 'classifications', classificationsPath, 'REVIEW_READY');
        
      } catch (error: any) {
        console.error('Gemini classification failed, falling back to heuristic:', error.message);
        await this.runHeuristicClassification(jobId, segments, classificationsPath);
      }
    } else {
      // No API key, use heuristic classification
      updateJobProgress(jobId, 'CLASSIFYING_GEMINI', 40, 'Using rule-based classification');
      await this.runHeuristicClassification(jobId, segments, classificationsPath);
    }

    updateJobProgress(jobId, 'REVIEW_READY', 80, 'Ready for review');
  }

  /**
   * Fallback heuristic classification when Gemini is unavailable
   */
  private async runHeuristicClassification(
    jobId: string,
    segments: any[],
    outputPath: string
  ): Promise<void> {
    // Apply heuristic rules to classify segments
    const classifiedSegments = segments.map((seg, idx) => {
      const text = seg.text.toLowerCase();
      
      // Check for student indicators
      const isStudent = HEURISTIC_RULES.studentIndicators.some(
        ind => text.includes(ind)
      ) || seg.speaker?.toLowerCase().includes('student');
      
      // Check for tangent indicators  
      const isTangent = HEURISTIC_RULES.tangentIndicators.some(
        ind => text.includes(ind)
      );

      let classification: SegmentClassification = 'lecture';
      let reason = 'Default lecture content';
      
      if (isStudent) {
        classification = 'student_question';
        reason = 'Contains student indicators';
      } else if (isTangent) {
        classification = 'tangent';
        reason = 'Contains tangent indicators';
      }

      // Report progress
      if (idx % 10 === 0) {
        updateJobProgress(
          jobId,
          'CLASSIFYING_GEMINI',
          40 + (idx / segments.length) * 35,
          'Rule-based classification'
        );
      }

      return {
        id: seg.id as string,
        speaker: seg.speaker,
        start: seg.start,
        end: seg.end,
        text: seg.text,
        classification,
        confidence: 0.6,
        reason,
      };
    });

    // Update segment classifications in database
    const updates = classifiedSegments.map((seg) => ({
      id: seg.id,
      classification: seg.classification,
      confidence: seg.confidence,
      reason: seg.reason,
    }));
    batchUpdateClassifications(updates);

    // Save classifications artifact
    const result = { segments: classifiedSegments };
    await fs.writeFile(outputPath, JSON.stringify(result, null, 2));
    saveArtifact(jobId, 'classifications', outputPath, 'REVIEW_READY');
  }

  /**
   * Run video processing stage (called after review)
   */
  async runVideoProcessing(jobId: string): Promise<void> {
    updateJobProgress(jobId, 'VIDEO_PROCESSING', 82, 'Processing video');

    const job = getJob(jobId)!;
    if (!job.videoPath) {
      throw new Error('No video path available');
    }

    const jobTempDir = path.join(this.config.tempDir, jobId);
    const jobOutputDir = path.join(this.config.outputsDir, jobId);

    // Get time ranges for included segments (clean lecture)
    const lectureRanges = getIncludedTimeRanges(jobId);
    const cleanLecturePath = path.join(jobOutputDir, 'clean_lecture.mp4');

    if (lectureRanges.length > 0) {
      await stitchVideoSegments(
        job.videoPath,
        lectureRanges,
        cleanLecturePath,
        path.join(jobTempDir, 'lecture'),
        (progress) => {
          updateJobProgress(
            jobId,
            'VIDEO_PROCESSING',
            82 + progress * 0.1,
            'Creating clean lecture'
          );
        }
      );
    } else {
      throw new Error('No lecture segments to include');
    }

    // Get time ranges for student questions
    const questionRanges = getExcludedTimeRanges(jobId, 'student_question');
    let questionsPath: string | null = null;

    if (questionRanges.length > 0) {
      questionsPath = path.join(jobOutputDir, 'student_questions.mp4');
      await stitchVideoSegments(
        job.videoPath,
        questionRanges,
        questionsPath,
        path.join(jobTempDir, 'questions'),
        (progress) => {
          updateJobProgress(
            jobId,
            'VIDEO_PROCESSING',
            92 + progress * 0.05,
            'Creating questions video'
          );
        }
      );
    }

    // Calculate final statistics
    const durations = calculateDurations(jobId);

    // Complete the job
    completeJob(jobId, cleanLecturePath, questionsPath, {
      cleanDuration: durations.includedDuration,
      questionsDuration: durations.questionsDuration,
      removedDuration: durations.excludedDuration,
    });

    // Cleanup temp directory
    await cleanupTempDir(jobTempDir);
  }

  /**
   * Determine if a stage should run
   */
  private shouldRunStage(job: Job, stage: JobStage): boolean {
    const stageOrder: JobStage[] = [
      'UPLOADED',
      'TRANSCRIBING',
      'TRANSCRIPT_READY',
      'CLASSIFYING_GEMINI',
      'REVIEW_READY',
      'VIDEO_PROCESSING',
      'COMPLETED',
    ];

    const currentIndex = stageOrder.indexOf(job.status);
    const targetIndex = stageOrder.indexOf(stage);

    // Run if current stage is before target stage
    return currentIndex < targetIndex;
  }

  /**
   * Determine where to resume from
   */
  private getResumeStage(job: Job): JobStage | null {
    // Check what artifacts exist
    if (isArtifactValid(job.id, 'classifications')) {
      return 'REVIEW_READY';
    }
    if (isArtifactValid(job.id, 'transcript')) {
      return 'TRANSCRIPT_READY';
    }
    if (job.videoPath) {
      return 'UPLOADED';
    }
    return null;
  }

  /**
   * Handle processing errors
   */
  private handleError(jobId: string, error: any): void {
    const job = getJob(jobId);
    if (!job) return;

    const errorType = this.classifyError(error);
    const processingError = this.createProcessingError(errorType, error, job.status);

    failJob(jobId, processingError.userMessage, job.status);
  }

  /**
   * Classify error type
   */
  private classifyError(error: any): ErrorType {
    const message = error.message?.toLowerCase() || '';

    if (message.includes('whisperx') || message.includes('whisper')) {
      if (message.includes('not found') || message.includes('not installed')) {
        return 'WHISPERX_NOT_INSTALLED';
      }
      return 'WHISPERX_TIMEOUT';
    }

    if (message.includes('429') || message.includes('rate limit')) {
      return 'GEMINI_RATE_LIMIT';
    }

    if (message.includes('gemini') || message.includes('api key')) {
      return 'GEMINI_UNAVAILABLE';
    }

    if (message.includes('ffmpeg')) {
      if (message.includes('concat')) {
        return 'FFMPEG_CONCAT_FAIL';
      }
      return 'FFMPEG_SEGMENT_FAIL';
    }

    if (message.includes('enospc') || message.includes('disk')) {
      return 'DISK_FULL';
    }

    return 'UNKNOWN';
  }

  /**
   * Create user-friendly error
   */
  private createProcessingError(
    type: ErrorType,
    error: any,
    stage: JobStage
  ): ProcessingError {
    const messages: Record<ErrorType, { message: string; recoverable: boolean }> = {
      WHISPERX_NOT_INSTALLED: {
        message: 'WhisperX not installed. Please run: pip install whisperx',
        recoverable: false,
      },
      WHISPERX_TIMEOUT: {
        message: 'Transcription is taking too long. Please try with a shorter video.',
        recoverable: true,
      },
      GEMINI_RATE_LIMIT: {
        message: 'AI service temporarily busy. Please try again in a few minutes.',
        recoverable: true,
      },
      GEMINI_UNAVAILABLE: {
        message: 'AI service unavailable. Check your API key or try again later.',
        recoverable: true,
      },
      FFMPEG_SEGMENT_FAIL: {
        message: 'Video processing error. Retrying...',
        recoverable: true,
      },
      FFMPEG_CONCAT_FAIL: {
        message: 'Video stitching error. Please try again.',
        recoverable: true,
      },
      DISK_FULL: {
        message: 'Disk space low. Please free up space and try again.',
        recoverable: false,
      },
      UNKNOWN: {
        message: `An unexpected error occurred: ${error.message}`,
        recoverable: false,
      },
    };

    const info = messages[type];
    return {
      type,
      message: error.message,
      stage,
      recoverable: info.recoverable,
      userMessage: info.message,
    };
  }
}

// Singleton orchestrator
let orchestrator: ProcessingOrchestrator | null = null;

export function getOrchestrator(): ProcessingOrchestrator {
  if (!orchestrator) {
    orchestrator = new ProcessingOrchestrator();
  }
  return orchestrator;
}
