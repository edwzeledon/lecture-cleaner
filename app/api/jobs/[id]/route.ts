// app/api/jobs/[id]/route.ts
// Single job operations

import { NextRequest, NextResponse } from 'next/server';
import {
  getJob,
  deleteJob,
  getSegments,
  getJobStats,
  updateJobLectureContext,
} from '@/lib/db';
import { getOrchestrator } from '@/lib/processing';

/**
 * GET /api/jobs/[id] - Get job details
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const job = getJob(id);

    if (!job) {
      return NextResponse.json(
        { error: 'Job not found' },
        { status: 404 }
      );
    }

    const segments = getSegments(id);
    const stats = getJobStats(id);

    // Build URLs for completed jobs
    let cleanLectureUrl = null;
    let questionsUrl = null;

    if (job.status === 'COMPLETED') {
      if (job.cleanLecturePath) {
        cleanLectureUrl = `/outputs/${id}/clean_lecture.mp4`;
      }
      if (job.questionsPath) {
        questionsUrl = `/outputs/${id}/student_questions.mp4`;
      }
    }

    return NextResponse.json({
      job: {
        id: job.id,
        status: job.status,
        progress: job.progress,
        currentStep: job.currentStep,
        originalFilename: job.originalFilename,
        originalDuration: job.originalDuration,
        lectureContext: job.lectureContext,
        cleanDuration: job.cleanDuration,
        questionsDuration: job.questionsDuration,
        removedDuration: job.removedDuration,
        cleanLectureUrl,
        questionsUrl,
        errorMessage: job.errorMessage,
        errorStage: job.errorStage,
        retryCount: job.retryCount,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
        completedAt: job.completedAt?.toISOString(),
      },
      segments,
      stats,
    });
  } catch (error: any) {
    console.error('Error getting job:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/jobs/[id] - Update job (lecture context, resume)
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();

    const job = getJob(id);
    if (!job) {
      return NextResponse.json(
        { error: 'Job not found' },
        { status: 404 }
      );
    }

    // Update lecture context
    if (body.lectureContext) {
      updateJobLectureContext(id, body.lectureContext);
    }

    // Resume job if requested
    if (body.resume) {
      const orchestrator = getOrchestrator();
      await orchestrator.resumeJob(id);
    }

    const updatedJob = getJob(id);
    return NextResponse.json({ job: updatedJob });
  } catch (error: any) {
    console.error('Error updating job:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/jobs/[id] - Delete a job
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const deleted = deleteJob(id);
    if (!deleted) {
      return NextResponse.json(
        { error: 'Job not found' },
        { status: 404 }
      );
    }

    // TODO: Clean up associated files
    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Error deleting job:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}
