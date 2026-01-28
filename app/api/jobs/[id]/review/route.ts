// app/api/jobs/[id]/review/route.ts
// Review submission and export trigger

import { NextRequest, NextResponse } from 'next/server';
import {
  getJob,
  getSegments,
  applyReviewDecisions,
  calculateDurations,
  updateJobProgress,
} from '@/lib/db';
import { getOrchestrator } from '@/lib/processing';
import { ReviewSubmission } from '@/lib/types';

/**
 * POST /api/jobs/[id]/review - Submit review decisions
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body: ReviewSubmission = await request.json();

    const job = getJob(id);
    if (!job) {
      return NextResponse.json(
        { error: 'Job not found' },
        { status: 404 }
      );
    }

    if (job.status !== 'REVIEW_READY') {
      return NextResponse.json(
        { error: `Job is not ready for review. Current status: ${job.status}` },
        { status: 400 }
      );
    }

    // Apply review decisions
    if (body.segmentUpdates && body.segmentUpdates.length > 0) {
      applyReviewDecisions(id, body);
    }

    // Calculate updated statistics
    const durations = calculateDurations(id);
    const segments = getSegments(id);

    return NextResponse.json({
      success: true,
      stats: {
        includedDuration: durations.includedDuration,
        excludedDuration: durations.excludedDuration,
        questionsDuration: durations.questionsDuration,
      },
      segmentCount: segments.length,
      includedCount: segments.filter((s) => s.includedInOutput).length,
    });
  } catch (error: any) {
    console.error('Error applying review:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}
