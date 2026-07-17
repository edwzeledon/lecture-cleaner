import { NextRequest, NextResponse } from 'next/server';
import { getAllJobs, toPublicJob } from '@/lib/db';
import { getOrchestrator } from '@/lib/processing';
import { AudienceLevel, JobStage } from '@/lib/types';

export async function GET(request: NextRequest) {
  try {
    const status = request.nextUrl.searchParams.get('status') as JobStage | null;
    return NextResponse.json({ jobs: getAllJobs(status ?? undefined).map(toPublicJob) });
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
    const transcript = await filePart(form, 'transcript');
    if (!transcript) {
      return NextResponse.json({ error: 'A transcript file is required' }, { status: 400 });
    }
    const slides = await filePart(form, 'slides');
    // v4: slides are the required input (Task 4 rewrites this route with the
    // full slides-first contract; this guard keeps startJob's JobInputs typed).
    if (!slides) {
      return NextResponse.json({ error: 'A slide deck is required' }, { status: 400 });
    }
    if (!/\.(pdf|pptx)$/i.test(slides.name)) {
      return NextResponse.json(
        { error: 'Slides must be a PDF (or PPTX if LibreOffice is installed)' },
        { status: 400 }
      );
    }
    const notes = await filePart(form, 'notes');

    const jobId = await getOrchestrator().startJob({
      transcript,
      slides,
      notes,
      lectureContext: {
        courseName: form.get('courseName')?.toString() || undefined,
        lectureTopic: form.get('lectureTopic')?.toString() || undefined,
        audienceLevel: (form.get('audienceLevel')?.toString() as AudienceLevel) || 'undergraduate',
      },
    });
    return NextResponse.json({ jobId, status: 'UPLOADED' }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Upload failed' },
      { status: 500 }
    );
  }
}
