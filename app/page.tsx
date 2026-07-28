'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createIndexTab } from './components/index-tab';
import JobsRail from './components/JobsRail';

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

  const slidesInputRef = useRef<HTMLInputElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  const [slidesFile, setSlidesFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const [slidesError, setSlidesError] = useState<string | null>(null);

  function openPicker() {
    slidesInputRef.current?.click();
  }

  function onSlidesChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0] ?? null;
    setSlidesFile(file);
    if (file) {
      setDropNotice(null);
      setSlidesError(null);
    }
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
    setSlidesError(null);
  }

  function clearSlides() {
    if (slidesInputRef.current) slidesInputRef.current.value = '';
    setSlidesFile(null);
    setDropNotice(null);
  }

  // Gate lives on the submit button's onClick — it runs before the browser's
  // native `required` validation, so it can preventDefault() the button's
  // activation before a submit is even attempted (no bubble, no native GET
  // fallback). If JS hasn't hydrated yet, `required` on the input is the
  // backstop and blocks submission natively. Duplicated here defensively in
  // case handleSubmit is ever reached some other way (e.g. Enter in a text
  // field triggers form submit without going through the button's click).
  function onSubmitClick(e: React.MouseEvent<HTMLButtonElement>) {
    if (!slidesFile) {
      e.preventDefault();
      setSlidesError('Choose a PDF or PPTX deck to review.');
      setDropNotice(null);
      dropZoneRef.current?.focus();
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!slidesFile) {
      setSlidesError('Choose a PDF or PPTX deck to review.');
      setDropNotice(null);
      dropZoneRef.current?.focus();
      return;
    }
    setSlidesError(null);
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

  // Fresh per render — each tab() call numbers the next card in JSX order.
  const tab = createIndexTab();

  return (
    <main id="main" tabIndex={-1} className="min-h-screen bg-bg text-ink">
      <header className="border-b border-line px-4 py-5 sm:px-8">
        <div className="mx-auto flex max-w-6xl items-center gap-3">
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

      <div className="mx-auto max-w-6xl px-4 py-10 sm:px-8">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-8">
          <form onSubmit={handleSubmit} className="space-y-8">
            {/* 01 — hero drop-zone */}
            <div className="relative rounded-xl border border-line bg-surface p-6">
              <h2 className="sr-only">Upload your deck</h2>
              {tab()}

              {/* Drop-zone — top margin clears the absolute "01" index tab so its
                  dashed border doesn't collide with the tab (tab bottom ≈ 36px from
                  card top; zone now starts at 24px padding + 24px margin = 48px). */}
              <div className="relative mt-6">
                <div
                  ref={dropZoneRef}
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
                  className={`flex min-h-[280px] cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-16 text-center [transition-property:color,background-color,border-color] ${
                    dragging
                      ? 'border-accent bg-accent/10'
                      : slidesError
                        ? 'border-warn'
                        : 'border-line hover:border-accent'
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
                        className="-m-3.5 rounded p-3.5 text-muted hover:text-accent-2"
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
                        className="h-8 w-8 text-accent"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M12 2v16M7 12l5 5 5-5M2 20h20" />
                      </svg>
                      <span className="mt-2 font-display text-2xl text-ink">drop your deck</span>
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
              {slidesError && (
                <p role="alert" className="mt-2 text-sm text-warn">
                  {slidesError}
                </p>
              )}
              {dropNotice && (
                <p role="alert" className="mt-2 text-sm text-warn">
                  {dropNotice}
                </p>
              )}
            </div>

            {/* 02 — optional detail, collapsed by default. Uncontrolled fields
                inside a closed <details> are still in the DOM and form-associated,
                so they submit exactly as before. */}
            <div className="relative rounded-xl border border-line bg-surface p-6">
              <h2 className="sr-only">Fine-tune options</h2>
              {tab()}

              <details className="group">
                {/* pr-10 keeps the label/chevron clear of the absolute "02" tab. */}
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg pr-10 font-display text-base font-medium text-ink [&::-webkit-details-marker]:hidden">
                  <span>
                    Fine-tune <span className="text-muted">(optional)</span>
                  </span>
                  <svg
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </summary>

                {/* Review depth — card radios */}
                <fieldset className="mt-4">
                  <legend className="mb-2 text-sm font-medium text-ink">Review depth</legend>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 transition-colors has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent-2 has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-surface">
                      <input type="radio" name="mode" value="standard" defaultChecked className="peer sr-only" />
                      <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border border-line peer-checked:border-accent peer-checked:[&>span]:opacity-100">
                        <span className="h-2 w-2 rounded-full bg-accent opacity-0" />
                      </span>
                      <span className="text-sm">
                        <span className="block font-medium text-ink">Standard</span>
                        <span className="block text-muted">thorough review</span>
                      </span>
                    </label>
                    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 transition-colors has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent-2 has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-surface">
                      <input type="radio" name="mode" value="quick" className="peer sr-only" />
                      <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border border-line peer-checked:border-accent peer-checked:[&>span]:opacity-100">
                        <span className="h-2 w-2 rounded-full bg-accent opacity-0" />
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
                      className="block w-full text-sm text-muted file:mr-3 file:rounded-lg file:border file:border-line file:bg-bg file:px-3 file:py-2 file:text-sm file:text-ink hover:file:border-accent"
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
                      className="block w-full text-sm text-muted file:mr-3 file:rounded-lg file:border file:border-line file:bg-bg file:px-3 file:py-2 file:text-sm file:text-ink hover:file:border-accent"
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
                      className="w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-base text-ink placeholder:text-muted sm:text-sm"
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
                      className="w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-base text-ink placeholder:text-muted sm:text-sm"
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
                    className="w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-base text-ink sm:text-sm"
                  >
                    <option value="high_school">High school</option>
                    <option value="undergraduate">Undergraduate</option>
                    <option value="graduate">Graduate</option>
                    <option value="professional">Professional</option>
                  </select>
                </div>
              </details>
            </div>

            {/* 03 — submit */}
            <div className="relative rounded-xl border border-line bg-surface p-6">
              {tab()}

              <h2 className="font-display text-sm font-semibold uppercase tracking-wide text-muted">
                Create
              </h2>

              {error && (
                <p role="alert" className="mt-3 text-sm text-warn">
                  {error}
                </p>
              )}

              <button
                type="submit"
                onClick={onSubmitClick}
                disabled={submitting}
                className="mt-4 w-full rounded-xl bg-accent px-5 py-2.5 font-medium text-bg [transition-property:color,background-color,border-color] hover:bg-ink disabled:opacity-50"
              >
                {submitting ? 'Uploading…' : 'Create review video'}
              </button>
            </div>
          </form>

          <aside className="lg:sticky lg:top-10 lg:max-h-[calc(100vh-5rem)] lg:self-start lg:overflow-y-auto lg:has-[li:nth-child(8)]:[mask-image:linear-gradient(to_bottom,black_92%,transparent)]">
            <JobsRail />
          </aside>
        </div>
      </div>
    </main>
  );
}
