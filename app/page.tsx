'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { PublicJob } from '@/lib/db';

export default function HomePage() {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<PublicJob[]>([]);

  useEffect(() => {
    fetch('/api/jobs')
      .then((r) => r.json())
      .then((d) => setJobs(d.jobs ?? []))
      .catch(() => {});
  }, []);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/jobs', { method: 'POST', body: new FormData(e.currentTarget) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Upload failed');
      router.push(`/results/${body.jobId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#FDFCF8] text-stone-900">
      <header className="border-b border-stone-200 px-8 py-4">
        <h1 className="text-xl font-semibold">
          Lecture<span className="text-[#556B2F]">Cleaner</span>
        </h1>
        <p className="text-sm text-stone-500">
          Slides in → short review video out
        </p>
      </header>

      <div className="mx-auto max-w-2xl px-8 py-10">
        <form onSubmit={handleSubmit} className="space-y-5 rounded-xl border border-stone-200 bg-white p-6 shadow-sm">
          <div>
            <label htmlFor="slides-input" className="mb-1 block text-sm font-medium">
              Slides <span className="text-red-600">*</span>
            </label>
            <input id="slides-input" type="file" name="slides" required accept=".pdf,.pptx" className="block w-full text-sm" />
            <p className="mt-1 text-xs text-stone-500">PDF preferred (PPTX needs LibreOffice). Max 32MB / 100 pages.</p>
          </div>
          <div>
            <label htmlFor="transcript-input" className="mb-1 block text-sm font-medium">Transcript (optional, recommended)</label>
            <input id="transcript-input" type="file" name="transcript" accept=".vtt,.srt,.txt,.json"
              className="block w-full text-sm" />
            <p className="mt-1 text-xs text-stone-500">
              Zoom/YouTube captions (VTT, SRT, timestamped TXT, Whisper JSON) — adds instructor emphasis and the student Q&A digest. Plain prose without timestamps is not supported.
            </p>
          </div>
          <div>
            <label htmlFor="notes-input" className="mb-1 block text-sm font-medium">Notes (optional)</label>
            <input id="notes-input" type="file" name="notes" accept=".txt,.md" className="block w-full text-sm" />
          </div>
          <div>
            <span className="mb-1 block text-sm font-medium">Review depth</span>
            <div className="flex gap-5 text-sm">
              <label className="flex items-center gap-2">
                <input type="radio" name="mode" value="standard" defaultChecked /> Standard — thorough review
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="mode" value="quick" /> Quick — essentials only
              </label>
            </div>
            <p className="mt-1 text-xs text-stone-500">
              Length is chosen per lecture from how much the deck actually covers.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="courseName-input" className="mb-1 block text-sm font-medium">Course</label>
              <input id="courseName-input" name="courseName" placeholder="Course (e.g. CS101)"
                className="rounded-lg border border-stone-300 px-3 py-2 text-sm w-full" />
            </div>
            <div>
              <label htmlFor="lectureTopic-input" className="mb-1 block text-sm font-medium">Topic</label>
              <input id="lectureTopic-input" name="lectureTopic" placeholder="Topic (e.g. Sorting)"
                className="rounded-lg border border-stone-300 px-3 py-2 text-sm w-full" />
            </div>
          </div>
          <div>
            <label htmlFor="audienceLevel-input" className="mb-1 block text-sm font-medium">Audience level</label>
            <select id="audienceLevel-input" name="audienceLevel" defaultValue="undergraduate"
              className="w-full rounded-lg border border-stone-300 px-3 py-2 text-sm">
              <option value="high_school">High school</option>
              <option value="undergraduate">Undergraduate</option>
              <option value="graduate">Graduate</option>
              <option value="professional">Professional</option>
            </select>
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button type="submit" disabled={submitting}
            className="w-full rounded-xl bg-[#556B2F] px-5 py-2.5 font-medium text-white transition-all hover:opacity-90 disabled:opacity-50">
            {submitting ? 'Uploading…' : 'Create review video'}
          </button>
        </form>

        {jobs.length > 0 && (
          <section className="mt-10">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-stone-500">Recent jobs</h2>
            <ul className="space-y-2">
              {jobs.map((job) => (
                <li key={job.id}>
                  <a href={`/results/${job.id}`}
                    className="flex items-center justify-between rounded-lg border border-stone-200 bg-white px-4 py-3 text-sm hover:border-[#556B2F]">
                    <span className="truncate">{job.originalFilename}</span>
                    <span className={
                      job.status === 'COMPLETED' ? 'text-green-700'
                        : job.status === 'FAILED' ? 'text-red-600'
                        : 'text-amber-600'
                    }>
                      {job.status === 'COMPLETED' ? 'Done' : job.status === 'FAILED' ? 'Failed' : `${job.progress}%`}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
