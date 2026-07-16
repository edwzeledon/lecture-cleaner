import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getJob, deleteJob, toPublicJob } from '@/lib/db';
import { getOrchestrator } from '@/lib/processing';

function jobResponse(id: string) {
  const job = getJob(id);
  if (!job) return null;
  const done = job.status === 'COMPLETED';
  return {
    job: toPublicJob(job),
    outputUrl: done && job.outputPath ? `/outputs/${job.id}/condensed_lecture.mp4` : null,
    qaDigestUrl: done && job.qaDigestPath ? `/outputs/${job.id}/qa_digest.md` : null,
  };
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = jobResponse(id);
  if (!body) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  return NextResponse.json(body);
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const job = getJob(id);
  if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  try {
    const body = await req.json().catch(() => ({}));
    if (body.resume) {
      if (job.status !== 'FAILED') {
        return NextResponse.json(
          { error: 'Job is not in a failed state and cannot be resumed' },
          { status: 409 }
        );
      }
      await getOrchestrator().resumeJob(id);
    }
    return NextResponse.json(jobResponse(id));
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Resume failed' },
      { status: 500 }
    );
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!getJob(id)) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  deleteJob(id);
  const jobsDir = process.env.JOBS_DATA_DIR || path.join(process.cwd(), 'data', 'jobs');
  const outputsDir = process.env.OUTPUTS_DIR || path.join(process.cwd(), 'public', 'outputs');
  for (const dir of [path.join(jobsDir, id), path.join(outputsDir, id)]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return NextResponse.json({ success: true });
}
