// app/api/jobs/[id]/segments/route.ts
// Segment operations for a job

import { NextRequest, NextResponse } from 'next/server';
import {
  getJob,
  getSegments,
  getFlaggedSegments,
  toggleSegmentInclusion,
  setUserOverride,
} from '@/lib/db';
import { SegmentClassification } from '@/lib/types';

/**
 * GET /api/jobs/[id]/segments - Get all segments for a job
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const flaggedOnly = searchParams.get('flaggedOnly') === 'true';

    const job = getJob(id);
    if (!job) {
      return NextResponse.json(
        { error: 'Job not found' },
        { status: 404 }
      );
    }

    const segments = flaggedOnly ? getFlaggedSegments(id) : getSegments(id);

    return NextResponse.json({ segments });
  } catch (error: any) {
    console.error('Error getting segments:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/jobs/[id]/segments - Update segment(s)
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

    // Single segment update
    if (body.segmentId) {
      if (typeof body.includedInOutput === 'boolean') {
        toggleSegmentInclusion(body.segmentId, body.includedInOutput);
      }

      if (body.userOverride) {
        const validClassifications: SegmentClassification[] = [
          'lecture',
          'student_question',
          'tangent',
          'filler',
        ];
        if (validClassifications.includes(body.userOverride)) {
          setUserOverride(body.segmentId, body.userOverride);
        }
      }
    }

    // Batch update
    if (Array.isArray(body.updates)) {
      for (const update of body.updates) {
        if (typeof update.includedInOutput === 'boolean') {
          toggleSegmentInclusion(update.segmentId, update.includedInOutput);
        }
        if (update.userOverride) {
          setUserOverride(update.segmentId, update.userOverride);
        }
      }
    }

    const segments = getSegments(id);
    return NextResponse.json({ segments });
  } catch (error: any) {
    console.error('Error updating segments:', error);
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    );
  }
}
