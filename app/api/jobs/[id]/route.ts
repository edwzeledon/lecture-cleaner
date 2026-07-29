import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getJob, deleteJob, toPublicJob } from '@/lib/db';
import { getOrchestrator } from '@/lib/processing';
import { jobsDataDir, outputsDir } from '@/lib/paths';

function jobResponse(id: string) {
  const job = getJob(id);
  if (!job) return null;
  const done = job.status === 'COMPLETED';
  return {
    job: toPublicJob(job),
    outputUrl: done && job.outputPath ? `/outputs/${job.id}/condensed_lecture.mp4` : null,
    qaDigestUrl: done && job.qaDigestPath ? `/outputs/${job.id}/qa_digest.md` : null,
    scenesUrl: done && fs.existsSync(path.join(outputsDir(), job.id, 'scenes.json'))
      ? `/outputs/${job.id}/scenes.json`
      : null,
    quizUrl: done && fs.existsSync(path.join(outputsDir(), job.id, 'quiz.json'))
      ? `/outputs/${job.id}/quiz.json`
      : null,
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

  // Delete files first (before DB row) so deletion is retryable on failure
  try {
    for (const dir of [path.join(jobsDataDir(), id), path.join(outputsDir(), id)]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    return NextResponse.json(
      { error: "Couldn't delete the job's files. Try again." },
      { status: 500 }
    );
  }

  // Only delete DB row after files are removed
  deleteJob(id);
  return NextResponse.json({ success: true });
}
