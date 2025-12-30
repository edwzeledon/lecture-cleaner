import { NextRequest, NextResponse } from 'next/server';
import { writeFile, mkdir } from 'fs/promises';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { ProcessingJob, JobStatus } from '@/lib/types';
import { parseZoomTranscript, validateTranscript, mergeAdjacentSegments } from '@/lib/transcript';
import { classifySegments, mergeAdjacentClassified } from '@/lib/classify';
import { stitchVideoSegments, getVideoDuration, cleanupTempDir } from '@/lib/ffmpeg';
import { jobStore } from '@/lib/jobStore';

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const videoFile = formData.get('video') as File;
    const transcriptFile = formData.get('transcript') as File | null;

    if (!videoFile) {
      return NextResponse.json(
        { error: 'Video file required' },
        { status: 400 }
      );
    }
    
    // Create job
    const jobId = uuidv4();
    const job: ProcessingJob = {
      id: jobId,
      status: 'pending',
      progress: 0,
      currentStep: 'Initializing',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    
    jobStore.set(jobId, job);
    
    // Start processing asynchronously
    processJob(jobId, videoFile, transcriptFile).catch(error => {
      const job = jobStore.get(jobId);
      if (job) {
        job.status = 'failed';
        job.error = error.message;
        job.updatedAt = new Date();
        jobStore.set(jobId, job);
      }
    });
    
    return NextResponse.json({
      jobId,
      message: 'Processing started',
    });
  } catch (error: any) {
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}

/**
 * Background processing function
 */
async function processJob(
  jobId: string,
  videoFile: File,
  transcriptFile: File | null
) {
  const job = jobStore.get(jobId)!;
  
  // Create working directories
  const uploadDir = path.join(process.cwd(), 'public', 'uploads', jobId);
  const tempDir = path.join(process.cwd(), 'tmp', jobId);
  const outputDir = path.join(process.cwd(), 'public', 'outputs', jobId);
  
  await mkdir(uploadDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });
  
  try {
    // Step 1: Save uploaded files
    updateJob(jobId, 'processing', 5, 'Saving uploaded files');
    
    const videoPath = path.join(uploadDir, 'original.mp4');
    const transcriptPath = path.join(uploadDir, 'transcript.txt');

    const videoBuffer = Buffer.from(await videoFile.arrayBuffer());
    await writeFile(videoPath, videoBuffer);

    // If transcript file provided by user, save it. Otherwise we'll run WhisperX later.
    if (transcriptFile) {
      const transcriptBuffer = Buffer.from(await transcriptFile.arrayBuffer());
      await writeFile(transcriptPath, transcriptBuffer);
    }
    
    // Step 2: Parse transcript (if provided) or run WhisperX to generate one
    updateJob(jobId, 'processing', 15, 'Parsing transcript');

    let segments: any[] = [];

    if (!transcriptFile) {
      // Run WhisperX to generate transcript into tempDir
      const generatedPath = path.join(tempDir, 'transcript.json');
      updateJob(jobId, 'processing', 20, 'Running WhisperX transcription');
      await runPythonScript('scripts/whisperx_infer.py', ['--input', videoPath, '--output', generatedPath]);
      const generated = await (await import('fs/promises')).readFile(generatedPath, 'utf-8');
      segments = parseZoomTranscript(generated);
    } else {
      const transcriptBuffer = await (await import('fs/promises')).readFile(transcriptPath);
      const transcriptContent = transcriptBuffer.toString('utf-8');
      segments = parseZoomTranscript(transcriptContent);
    }
    console.log(`Parsed ${segments.length} transcript segments`);
    if (segments.length > 0) {
      console.log('First segments sample:', segments.slice(0,3).map(s => ({ start: s.start, end: s.end, speaker: s.speaker, text: s.text.slice(0,80) })));
    } else {
      console.log('No segments parsed from transcript');
    }
    
    // Validate transcript
    const validation = validateTranscript(segments);
    if (!validation.valid) {
      throw new Error(`Invalid transcript: ${validation.errors.join(', ')}`);
    }
    
    // Log warnings but continue
    if (validation.warnings.length > 0) {
      console.log('Transcript warnings:', validation.warnings);
    }
    
    // Step 3: If transcript was user-provided, run the normal classification + stitching
    let lecture: any[] = [];
    let questions: any[] = [];
    let tangents: any[] = [];

    if (transcriptFile) {
      updateJob(jobId, 'processing', 25, 'Preparing transcript');
      const mergedSegments = mergeAdjacentSegments(segments, 2.0);
      console.log(`Merged to ${mergedSegments.length} segments`);
      if (mergedSegments.length > 0) console.log('Merged sample:', mergedSegments.slice(0,3));

      // Step 4: Classify segments (on original parsed cues)
      updateJob(jobId, 'processing', 35, 'Classifying content');
      // declare `classified` in outer scope so it's available later when
      // building display-friendly fine-grained segments for the UI
      var classified = classifySegments(segments);
      console.log('Raw classified counts:', {
        lecture: classified.lecture.length,
        questions: classified.questions.length,
        tangents: classified.tangents.length,
      });

      // Create merged ranges used only for stitching video segments.
      lecture = mergeAdjacentClassified(classified.lecture, 1.0);
      questions = mergeAdjacentClassified(classified.questions, 1.0);
      tangents = mergeAdjacentClassified(classified.tangents, 1.0);

      console.log('Classification results (stitched ranges):', {
        lecture: lecture.length,
        questions: questions.length,
        tangents: tangents.length,
      });
    } else {
      // For video-only MVP, run LLM extractor on the cleaned transcript
      updateJob(jobId, 'processing', 45, 'Running LLM extraction');
      const cleanedPath = path.join(tempDir, 'cleaned_transcript.json');
      await (await import('fs/promises')).writeFile(cleanedPath, JSON.stringify(segments, null, 2));
      const structuredPath = path.join(tempDir, 'structured.json');
      await runPythonScript('scripts/llm_extract.py', ['--transcript', cleanedPath, '--output', structuredPath]);
      const structuredRaw = await (await import('fs/promises')).readFile(structuredPath, 'utf-8');
      const structured = JSON.parse(structuredRaw);

      const postProcess = (list: any[]) => {
        if (!Array.isArray(list)) return [];
        const out: any[] = [];
        for (const seg of list) {
          if (!seg || !seg.text) continue;
          if (out.length === 0) { out.push(seg); continue; }
          const last = out[out.length -1];
          if (seg.start - last.end <= 0.5) {
            last.end = Math.max(last.end, seg.end);
            last.text = (last.text + ' ' + seg.text).trim();
          } else {
            out.push(seg);
          }
        }
        return out;
      };

      lecture = postProcess(structured.lecture_content || []);
      questions = postProcess(structured.questions || []);
      tangents = [];
    }
    
    // Step 5: Get video duration
    updateJob(jobId, 'processing', 40, 'Analyzing video');
    
    const originalDuration = await getVideoDuration(videoPath);
    
    // Step 6: Process clean lecture video
    updateJob(jobId, 'processing', 45, 'Creating clean lecture video');
    
    const cleanLecturePath = path.join(outputDir, 'clean_lecture.mp4');
    
    if (lecture.length > 0) {
      await stitchVideoSegments(
        videoPath,
        lecture,
        cleanLecturePath,
        path.join(tempDir, 'lecture'),
        (progress) => {
          updateJob(jobId, 'processing', 45 + progress * 0.25, 'Creating clean lecture video');
        }
      );
    } else {
      throw new Error('No lecture segments found');
    }
    
    // Step 7: Process questions video
    updateJob(jobId, 'processing', 70, 'Creating questions video');
    
    const questionsPath = path.join(outputDir, 'student_questions.mp4');
    
    if (questions.length > 0) {
      await stitchVideoSegments(
        videoPath,
        questions,
        questionsPath,
        path.join(tempDir, 'questions'),
        (progress) => {
          updateJob(jobId, 'processing', 70 + progress * 0.25, 'Creating questions video');
        }
      );
    } else {
      // Create empty placeholder or skip
      console.log('No question segments found');
    }
    
    // Step 8: Calculate statistics
    updateJob(jobId, 'processing', 95, 'Finalizing');
    
    const cleanDuration = lecture.reduce((sum, s) => sum + (s.end - s.start), 0);
    const questionsDuration = questions.reduce((sum, s) => sum + (s.end - s.start), 0);
    const removedDuration = originalDuration - cleanDuration - questionsDuration;
    
    // Step 9: Complete job
    job.status = 'completed';
    job.progress = 100;
    job.currentStep = 'Complete';

    // Build display-friendly fine-grained segments for the frontend UI.
    // If we ran `classifySegments` (transcript provided) we can directly
    // filter the original parsed `segments` by exact start/end matches.
    // For the video-only (LLM) flow, we instead map merged ranges back to
    // the original parsed bubbles via overlap checks.
    let displayLecture: any[] = [];
    let displayQuestions: any[] = [];
    let displayTangents: any[] = [];

    if (transcriptFile) {
      displayLecture = segments.filter(s =>
        classified.lecture.some((c: any) => c.start === s.start && c.end === s.end)
      );
      displayQuestions = segments.filter(s =>
        classified.questions.some((c: any) => c.start === s.start && c.end === s.end)
      );
      displayTangents = segments.filter(s =>
        classified.tangents.some((c: any) => c.start === s.start && c.end === s.end)
      );
    } else {
      // map merged ranges (lecture/questions/tangents) back to original
      // parsed segments by overlap
      const mapRangesToBubbles = (ranges: any[]) => {
        const out: any[] = [];
        for (const r of ranges) {
          const texts = segments.filter((o: any) => (o.start >= r.start - 0.01 && o.start <= r.end + 0.01));
          if (texts.length > 0) {
            out.push(...texts);
          }
        }
        return out;
      };

      displayLecture = mapRangesToBubbles(lecture);
      displayQuestions = mapRangesToBubbles(questions);
      displayTangents = mapRangesToBubbles(tangents);
    }

    job.result = {
      cleanLectureUrl: `/outputs/${jobId}/clean_lecture.mp4`,
      questionsUrl: questions.length > 0 ? `/outputs/${jobId}/student_questions.mp4` : '',
      // stitched ranges (for FFmpeg stitching)
      segments: {
        lecture,
        questions,
        tangents,
      },
      // displaySegments preserves original small transcript bubbles
      displaySegments: {
        lecture: displayLecture,
        questions: displayQuestions,
        tangents: displayTangents,
      },
      originalTranscript: segments,
      stats: {
        originalDuration,
        cleanDuration,
        questionsDuration,
        removedDuration,
      },
    };
    job.updatedAt = new Date();
    jobStore.set(jobId, job);
    
    // Cleanup temp directory
    await cleanupTempDir(tempDir);
    
    console.log(`Job ${jobId} completed successfully`);
  } catch (error: any) {
    console.error(`Job ${jobId} failed:`, error);
    job.status = 'failed';
    job.error = error.message;
    job.updatedAt = new Date();
    jobStore.set(jobId, job);
    
    // Cleanup on failure
    await cleanupTempDir(tempDir).catch(() => {});
  }
}

function runPythonScript(script: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const py = process.env.PYTHON || 'python3';
    const p = spawn(py, [script, ...args], { stdio: 'inherit' });
    p.on('close', (code: number) => {
      if (code === 0) resolve();
      else reject(new Error(`${script} exited ${code}`));
    });
    p.on('error', (err: any) => reject(err));
  });
}

/**
 * Helper to update job status
 */
function updateJob(
  jobId: string,
  status: JobStatus,
  progress: number,
  step: string
) {
  const job = jobStore.get(jobId);
  if (job) {
    job.status = status;
    job.progress = progress;
    job.currentStep = step;
    job.updatedAt = new Date();
    jobStore.set(jobId, job);
  }
}

/**
 * GET endpoint to retrieve all jobs (for debugging)
 */
export async function GET() {
  const allJobs = jobStore.getAll();
  return NextResponse.json({ jobs: allJobs });
}