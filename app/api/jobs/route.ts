// app/api/jobs/route.ts
// Job listing and creation endpoints

import { NextRequest, NextResponse } from 'next/server';
import { getOrchestrator } from '@/lib/processing';
import { getAllJobs } from '@/lib/db';
import { JobStage } from '@/lib/types';

/**
 * GET /api/jobs - List all jobs
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') as JobStage | null;

    const jobs = getAllJobs(status || undefined);

    return NextResponse.json({
      jobs: jobs.map((job) => ({
        id: job.id,
        status: job.status,
        progress: job.progress,
        currentStep: job.currentStep,
        originalFilename: job.originalFilename,
        originalDuration: job.originalDuration,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        completedAt: job.completedAt,
        errorMessage: job.errorMessage,
      })),
    });
  } catch (error: any) {
    console.error('Error listing jobs:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}

/**
 * POST /api/jobs - Create a new job
 */
export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const videoFile = formData.get('video') as File;
    const transcriptFile = formData.get('transcript') as File | null;
    const courseName = formData.get('courseName') as string | null;
    const lectureTopic = formData.get('lectureTopic') as string | null;
    const audienceLevel = formData.get('audienceLevel') as string | null;

    if (!videoFile) {
      return NextResponse.json(
        { error: 'Video file required' },
        { status: 400 }
      );
    }

    // Validate file type
    if (!videoFile.type.startsWith('video/')) {
      return NextResponse.json(
        { error: 'Invalid file type. Please upload a video file.' },
        { status: 400 }
      );
    }

    const transcriptSource = transcriptFile || videoFile;
    const orchestrator = getOrchestrator();
    const jobId = await orchestrator.startJob({
      transcript: {
        name: transcriptSource.name,
        content: Buffer.from(await transcriptSource.arrayBuffer()),
      },
      lectureContext: {
        courseName: courseName || undefined,
        lectureTopic: lectureTopic || undefined,
        audienceLevel: (audienceLevel as any) || 'undergraduate',
      },
    });

    return NextResponse.json({
      jobId,
      message: 'Processing started',
    });
  } catch (error: any) {
    console.error('Error creating job:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}
