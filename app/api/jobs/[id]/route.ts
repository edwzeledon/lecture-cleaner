import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getJob, deleteJob, toPublicJob, beginManualRetry, getDatabase } from '@/lib/db';
import { enqueueDispatch } from '@/lib/queue/dispatch';
import { isJobActive } from '@/lib/job-display';
import { outputUrl, outputPackageDir } from '@/lib/processing/output-paths';
import { jobsDataDir, outputsDir } from '@/lib/paths';

function jobResponse(id: string) {
  const job = getJob(id);
  if (!job) return null;
  const done = job.status === 'COMPLETED';
  const packageDir = outputPackageDir(job);
  return {
    job: toPublicJob(job),
    outputUrl: done && job.outputPath ? outputUrl(job.outputPath) : null,
    qaDigestUrl: done && job.qaDigestPath ? outputUrl(job.qaDigestPath) : null,
    scenesUrl: done && fs.existsSync(path.join(packageDir, 'scenes.json'))
      ? outputUrl(path.join(packageDir, 'scenes.json'))
      : null,
    quizUrl: done && fs.existsSync(path.join(packageDir, 'quiz.json'))
      ? outputUrl(path.join(packageDir, 'quiz.json'))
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
  try {
    const body = await req.json().catch(() => ({}));
    if (body.resume) {
      const dispatch = getDatabase().transaction(() => {
        const job = getJob(id);
        if (!job) return 'missing';
        if ((job.status !== 'FAILED' && !(isJobActive(job.status) && job.queueGeneration > 0))
          || (!job.transcriptPath && !job.slidesPath)) return 'conflict';
        const retry = beginManualRetry(id);
        return retry === 'already-queued'
          ? { jobId: id, generation: job.queueGeneration }
          : retry;
      }).immediate();
      if (dispatch === 'missing') return NextResponse.json({ error: 'Job not found' }, { status: 404 });
      if (dispatch === 'conflict') {
        return NextResponse.json({ error: 'Only failed jobs with saved inputs can be retried' }, { status: 409 });
      }
      await enqueueDispatch(dispatch);
    }
    if (!getJob(id)) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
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
  try {
    // Serialize terminal deletion against manual retry in other web processes.
    const result = getDatabase().transaction(() => {
      const job = getJob(id);
      if (!job) return 'missing';
      if (isJobActive(job.status)) return 'active';
      for (const dir of [path.join(jobsDataDir(), id), path.join(outputsDir(), id)]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      deleteJob(id);
      return 'deleted';
    }).immediate();
    if (result === 'missing') return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    if (result === 'active') {
      return NextResponse.json({ error: 'Queued or processing jobs cannot be deleted' }, { status: 409 });
    }
    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json(
      { error: "Couldn't delete the job's files. Try again." },
      { status: 500 }
    );
  }
}
