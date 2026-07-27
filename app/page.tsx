'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { PublicJob } from '@/lib/db';

const ACCEPTED_SLIDES = ['.pdf', '.pptx'];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hasAcceptedExt(name: string): boolean {
  const lower = name.toLowerCase();
  return ACCEPTED_SLIDES.some((ext) => lower.endsWith(ext));
}

export default function HomePage() {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<PublicJob[]>([]);

  const slidesInputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [slidesFile, setSlidesFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dropNotice, setDropNotice] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/jobs')
      .then((r) => r.json())
      .then((d) => setJobs(d.jobs ?? []))
      .catch(() => {});
  }, []);

  function openPicker() {
    slidesInputRef.current?.click();
  }

  function onSlidesChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0] ?? null;
    setSlidesFile(file);
    if (file) setDropNotice(null);
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (!hasAcceptedExt(file.name)) {
      setDropNotice(`"${file.name}" isn’t a PDF or PPTX — ignored.`);
      return;
    }
    // Push the dropped file into the real input so FormData picks it up.
    const dt = new DataTransfer();
    dt.items.add(file);
    if (slidesInputRef.current) slidesInputRef.current.files = dt.files;
    setSlidesFile(file);
    setDropNotice(null);
  }

  function clearSlides() {
    if (slidesInputRef.current) slidesInputRef.current.value = '';
    setSlidesFile(null);
    setDropNotice(null);
  }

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
    <main className="min-h-screen bg-bg text-ink">
      <header className="border-b border-line px-8 py-5">
        <div className="mx-auto flex max-w-2xl items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent font-display text-sm font-semibold text-bg"
          >
            LC
          </span>
          <div>
            <h1 className="font-display text-xl font-semibold leading-none">
              Lecture<span className="hl-swipe-tilt">Cleaner</span>
            </h1>
            <p className="mt-1 text-sm text-muted">Slides in → short review video out</p>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-2xl px-8 py-10">
        <form onSubmit={handleSubmit} className="relative rounded-xl border border-line bg-surface p-6">
          <span className="absolute right-4 top-4 rounded-md border border-line bg-bg px-2 py-0.5 font-display text-xs text-accent">
            01
          </span>

          {/* Drop-zone — top margin clears the absolute "01" index tab so its
              dashed border doesn't collide with the tab (tab bottom ≈ 36px from
              card top; zone now starts at 24px padding + 24px margin = 48px). */}
          <div className="relative mt-6">
            <div
              role="button"
              tabIndex={0}
              aria-label="Upload slide deck — drop a PDF or PPTX here, or activate to browse"
              onClick={openPicker}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openPicker();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                dragDepth.current += 1;
                setDragging(true);
              }}
              onDragOver={(e) => e.preventDefault()}
              onDragLeave={() => {
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (dragDepth.current === 0) setDragging(false);
              }}
              onDrop={onDrop}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
                dragging ? 'border-accent bg-accent/10' : 'border-line hover:border-accent'
              }`}
            >
              {slidesFile ? (
                <div
                  className="flex items-center gap-3 rounded-lg border border-line bg-bg px-3 py-2 text-sm"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="font-medium text-ink">{slidesFile.name}</span>
                  <span className="text-muted">{formatSize(slidesFile.size)}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      clearSlides();
                    }}
                    aria-label="Remove selected file"
                    className="ml-1 rounded text-muted hover:text-accent-2"
                  >
                    <svg
                      aria-hidden="true"
                      className="h-4 w-4"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              ) : (
                <>
                  <svg
                    aria-hidden="true"
                    className="h-6 w-6 text-accent"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 2v16M7 12l5 5 5-5M2 20h20" />
                  </svg>
                  <span className="mt-2 font-display text-base text-ink">drop your deck</span>
                  <span className="text-sm text-muted">or click to browse</span>
                  <span className="mt-2 text-xs text-muted">PDF · 32MB · 100 pages</span>
                </>
              )}
            </div>
            {/* Real input kept in the form so FormData picks up `slides`.
                opacity-0 + pointer-events-none (not sr-only): keeps native
                required-validation bubble anchored over the zone, while the
                zone div handles all click/drag interaction. */}
            <input
              ref={slidesInputRef}
              id="slides-input"
              type="file"
              name="slides"
              required
              accept=".pdf,.pptx"
              onChange={onSlidesChange}
              tabIndex={-1}
              className="pointer-events-none absolute bottom-0 left-1/2 h-0 w-0 -translate-x-1/2 opacity-0"
            />
          </div>
          {dropNotice && <p className="mt-2 text-sm text-warn">{dropNotice}</p>}

          {/* Review depth — card radios */}
          <fieldset className="mt-6">
            <legend className="mb-2 text-sm font-medium text-ink">Review depth</legend>
            <div className="grid grid-cols-2 gap-3">
              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 transition-colors has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent-2 has-[:focus-visible]:ring-offset-2">
                <input type="radio" name="mode" value="standard" defaultChecked className="peer sr-only" />
                <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border border-line peer-checked:border-accent">
                  <span className="h-2 w-2 rounded-full bg-accent opacity-0 peer-checked:opacity-100" />
                </span>
                <span className="text-sm">
                  <span className="block font-medium text-ink">Standard</span>
                  <span className="block text-muted">thorough review</span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 transition-colors has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent-2 has-[:focus-visible]:ring-offset-2">
                <input type="radio" name="mode" value="quick" className="peer sr-only" />
                <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border border-line peer-checked:border-accent">
                  <span className="h-2 w-2 rounded-full bg-accent opacity-0 peer-checked:opacity-100" />
                </span>
                <span className="text-sm">
                  <span className="block font-medium text-ink">Quick</span>
                  <span className="block text-muted">essentials only</span>
                </span>
              </label>
            </div>
            <p className="mt-2 text-xs text-muted">
              Length is chosen per lecture from how much the deck actually covers.
            </p>
          </fieldset>

          {/* Transcript / notes — compact secondary rows */}
          <div className="mt-6 space-y-3">
            <div>
              <label htmlFor="transcript-input" className="mb-1 block text-sm font-medium text-ink">
                Transcript <span className="text-muted">(optional, recommended)</span>
              </label>
              <input
                id="transcript-input"
                type="file"
                name="transcript"
                accept=".vtt,.srt,.txt,.json"
                className="block w-full text-sm text-muted file:mr-3 file:rounded-lg file:border file:border-line file:bg-bg file:px-3 file:py-1 file:text-sm file:text-ink hover:file:border-accent"
              />
              <p className="mt-1 text-xs text-muted">
                Zoom/YouTube captions (VTT, SRT, timestamped TXT, Whisper JSON) — adds instructor
                emphasis and the student Q&amp;A digest. Plain prose without timestamps is not supported.
              </p>
            </div>
            <div>
              <label htmlFor="notes-input" className="mb-1 block text-sm font-medium text-ink">
                Notes <span className="text-muted">(optional)</span>
              </label>
              <input
                id="notes-input"
                type="file"
                name="notes"
                accept=".txt,.md"
                className="block w-full text-sm text-muted file:mr-3 file:rounded-lg file:border file:border-line file:bg-bg file:px-3 file:py-1 file:text-sm file:text-ink hover:file:border-accent"
              />
            </div>
          </div>

          {/* Course / Topic / Audience */}
          <div className="mt-6 grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="courseName-input" className="mb-1 block text-sm font-medium text-ink">
                Course
              </label>
              <input
                id="courseName-input"
                name="courseName"
                placeholder="e.g. CS101"
                className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted"
              />
            </div>
            <div>
              <label htmlFor="lectureTopic-input" className="mb-1 block text-sm font-medium text-ink">
                Topic
              </label>
              <input
                id="lectureTopic-input"
                name="lectureTopic"
                placeholder="e.g. Sorting"
                className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted"
              />
            </div>
          </div>
          <div className="mt-4">
            <label htmlFor="audienceLevel-input" className="mb-1 block text-sm font-medium text-ink">
              Audience level
            </label>
            <select
              id="audienceLevel-input"
              name="audienceLevel"
              defaultValue="undergraduate"
              className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink"
            >
              <option value="high_school">High school</option>
              <option value="undergraduate">Undergraduate</option>
              <option value="graduate">Graduate</option>
              <option value="professional">Professional</option>
            </select>
          </div>

          {error && <p className="mt-4 text-sm text-warn">{error}</p>}

          <button
            type="submit"
            disabled={submitting}
            className="mt-6 w-full rounded-xl bg-accent px-5 py-2.5 font-medium text-bg transition-colors hover:bg-ink disabled:opacity-50"
          >
            {submitting ? 'Uploading…' : 'Create review video'}
          </button>
        </form>

        {jobs.length > 0 && (
          <section className="mt-10">
            <h2 className="mb-3 font-display text-sm font-semibold uppercase tracking-wide text-muted">
              Recent
            </h2>
            <ul className="space-y-2">
              {jobs.map((job) => {
                const done = job.status === 'COMPLETED';
                const failed = job.status === 'FAILED';
                const dotClass = done ? 'bg-accent' : failed ? 'bg-warn' : 'bg-muted';
                const label = done ? 'Done' : failed ? 'Failed' : `${job.progress}%`;
                const labelClass = done ? 'text-accent' : failed ? 'text-warn' : 'text-muted';
                return (
                  <li key={job.id}>
                    <a
                      href={`/results/${job.id}`}
                      className="flex items-center justify-between rounded-xl border border-line bg-surface px-4 py-3 text-sm transition-colors hover:border-accent"
                    >
                      <span className="truncate text-ink">{job.originalFilename}</span>
                      <span className={`ml-3 flex shrink-0 items-center gap-2 ${labelClass}`}>
                        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dotClass}`} />
                        {label}
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
