// app/api/jobs/[id]/export/route.ts
// Trigger final video export

import { NextRequest, NextResponse } from 'next/server';
import { getJob, updateJobProgress } from '@/lib/db';
import { getOrchestrator } from '@/lib/processing';

/**
 * POST /api/jobs/[id]/export - Trigger video export after review
 */
export async function POST(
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

    if (job.status !== 'REVIEW_READY') {
      return NextResponse.json(
        {
          error: `Job is not ready for export. Current status: ${job.status}`,
        },
        { status: 400 }
      );
    }

    // Update status to VIDEO_PROCESSING
    updateJobProgress(id, 'VIDEO_PROCESSING', 82, 'Starting video export');

    // Start video processing asynchronously
    const orchestrator = getOrchestrator();
    orchestrator.runVideoProcessing(id).catch((error) => {
      console.error(`Export failed for job ${id}:`, error);
    });

    return NextResponse.json({
      success: true,
      message: 'Video export started',
      status: 'VIDEO_PROCESSING',
    });
  } catch (error: any) {
    console.error('Error starting export:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}
