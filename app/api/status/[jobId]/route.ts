// app/api/status/[jobId]/route.ts
// Job status polling endpoint

import { NextRequest, NextResponse } from 'next/server';

// Access the same in-memory jobs map from process route
// In production, this would be a shared Redis/database
import { ProcessingJob } from '@/lib/types';
import { jobStore } from '@/lib/jobStore';

export async function GET(request: NextRequest, context: any) {
  const params = await (context?.params ?? {});
  const jobId = params.jobId as string | undefined;

  if (!jobId) {
    return NextResponse.json({ error: 'Missing jobId' }, { status: 400 });
  }

  const job = jobStore.get(jobId);
  
  if (!job) {
    return NextResponse.json(
      { error: 'Job not found' },
      { status: 404 }
    );
  }
  
  return NextResponse.json({ job });
}