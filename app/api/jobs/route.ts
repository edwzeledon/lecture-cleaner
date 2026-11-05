import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getAllJobs, getJob, markInputsReady, toPublicJob } from '@/lib/db';
import { enqueueDispatch } from '@/lib/queue/dispatch';
import { getOrchestrator } from '@/lib/processing';
import { outputUrl, outputPackageDir } from '@/lib/processing/output-paths';
import { AudienceLevel, JobStage, ReviewMode } from '@/lib/types';

const LIST_LIMIT = 12;

export async function GET(request: NextRequest) {
  try {
    const status = request.nextUrl.searchParams.get('status') as JobStage | null;
    const allJobs = getAllJobs(status ?? undefined);

    // Cap at LIST_LIMIT and add thumbUrl to each job
    const jobs = allJobs.slice(0, LIST_LIMIT).map(job => {
      const publicJob = toPublicJob(job);
      const done = job.status === 'COMPLETED';
      const thumbUrl = done && fs.existsSync(path.join(outputPackageDir(job), 'thumbs', 'scene-000.png'))
        ? outputUrl(path.join(outputPackageDir(job), 'thumbs', 'scene-000.png'))
        : null;
      return { ...publicJob, thumbUrl };
    });

    return NextResponse.json({ jobs });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to list jobs' },
      { status: 500 }
    );
  }
}

async function filePart(form: FormData, field: string) {
  const value = form.get(field);
  if (!(value instanceof File) || value.size === 0) return null;
  return { name: value.name, content: Buffer.from(await value.arrayBuffer()) };
}

export async function POST(request: NextRequest) {
  try {
    const form = await request.formData();

    const slides = await filePart(form, 'slides');
    if (!slides) {
      return NextResponse.json({ error: 'A slide deck (PDF or PPTX) is required' }, { status: 400 });
    }
    if (!/\.(pdf|pptx)$/i.test(slides.name)) {
      return NextResponse.json(
        { error: 'Slides must be a PDF (or PPTX if LibreOffice is installed)' },
        { status: 400 }
      );
    }
    if (slides.content.length > 32 * 1024 * 1024) {
      return NextResponse.json({ error: 'Slide deck exceeds the 32MB limit' }, { status: 400 });
    }

    const transcript = await filePart(form, 'transcript');
    if (transcript && !/\.(vtt|srt|txt|json)$/i.test(transcript.name)) {
      return NextResponse.json(
        { error: 'Transcript must be VTT, SRT, TXT, or Whisper JSON' },
        { status: 400 }
      );
    }
    const notes = await filePart(form, 'notes');

    const modeRaw = form.get('mode')?.toString();
    if (modeRaw && modeRaw !== 'quick' && modeRaw !== 'standard') {
      return NextResponse.json({ error: "mode must be 'quick' or 'standard'" }, { status: 400 });
    }

    const jobId = await getOrchestrator().prepareJob({
      slides,
      transcript,
      notes,
      mode: (modeRaw as ReviewMode) || 'standard',
      lectureContext: {
        courseName: form.get('courseName')?.toString() || undefined,
        lectureTopic: form.get('lectureTopic')?.toString() || undefined,
        audienceLevel: (form.get('audienceLevel')?.toString() as AudienceLevel) || 'undergraduate',
      },
    });
    const saved = getJob(jobId)!;
    const dispatch = markInputsReady(jobId, {
      slidesPath: saved.slidesPath, transcriptPath: saved.transcriptPath, notesPath: saved.notesPath,
    });
    await enqueueDispatch(dispatch);
    // An unavailable broker leaves the durable row for worker reconciliation.
    return NextResponse.json({ jobId, status: 'QUEUED' }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Upload failed' },
      { status: 500 }
    );
  }
}
