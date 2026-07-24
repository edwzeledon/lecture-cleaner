# LectureCleaner

LectureCleaner turns a slide deck into a short narrated review you can actually
watch before an exam. Feed it your **slides** (PDF/PPTX — required) and,
optionally, a **transcript** (Zoom/YouTube captions — VTT, SRT, TXT, or Whisper
JSON) and your **notes**, and it produces:

- **`condensed_lecture.mp4`** — a narrated-slides video that reviews what the
  deck teaches. Pick one of **two modes** at upload time — these are editorial
  stances, not fixed durations:
  - **Quick** — exam-critical material only: core definitions, central
    theorems/algorithms, and the single best worked example per concept.
  - **Standard** (the default) — exam-critical material plus important
    supporting explanations and examples.

  Within that stance, the model itself decides how long the review needs to
  be: the outline call proposes a total narration word count for *this*
  deck's actual content (never padding toward a maximum), guard-clamped to
  350–1,600 words for Quick or 1,000–4,000 for Standard, plus a one-sentence
  rationale shown on the results page alongside the target duration
  (narration runs at a measured ~115 words/minute). If the finished script
  overshoots that target by more than 10%, a trim pass drops scenes from the
  lowest-priority sections (starting from the end of each) until it fits —
  the roadmap, the checklist, audit-repaired scenes, and the last scene of
  every section are never dropped. Length is advisory throughout: if a script
  still runs over after trimming, the job records a **warning** rather than
  failing or truncating narration. Every video opens with a **roadmap** slide
  that previews the sections and closes with a **key-takeaways checklist**;
  the embedded video chapters read as a table of contents (`1. Overview — …`,
  `2. …`).
- **A Q&A digest** — when (and only when) a transcript is uploaded, student
  questions and the professor's answers are pulled out into a `qa_digest.md`
  text summary with original timestamps. Q&A is **digest-only**: it is never
  narrated and there is no Q&A chapter in the video.

The slides are the source of truth; a transcript, when provided, sharpens the
narration and anchors each scene to the moment it was taught.

## The App

![LectureCleaner upload screen showing a drag-and-drop interface for slides and transcript files](docs/screenshots/upload.png)

![Results page showing the finished condensed_lecture.mp4 alongside metadata and download links](docs/screenshots/results.png)

The app ships in light and dark modes (preview [dark mode](docs/screenshots/upload-dark.png)). Generated video slides share the same design identity; see [slide-roadmap.png](docs/screenshots/slide-roadmap.png) for an example of the opening roadmap slide the renderer produces.

## Prerequisites

- **Node.js 18+**
- **ffmpeg** — video/audio composition
- **poppler** (`pdftoppm`) — slide PDF rendering
- **python3** with `pip3 install edge-tts pillow` — narration synthesis and
  generated-slide rendering
- A **`GOOGLE_API_KEY`** (Gemini) in `.env.local` — required for script
  generation. The free tier is enough; a job makes one Files-API deck upload
  plus 3–4 Gemini generation calls (outline + script + audit always; repair
  only when the audit finds a gap — the post-repair length trim is local and
  deterministic, no extra call).

See [`docs/SETUP.md`](docs/SETUP.md) for OS-specific install commands and
troubleshooting.

## Quickstart

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000), upload a slide deck
(transcript and notes optional), and watch the job progress through the
pipeline stages to a finished video.

## Learn more

- [`docs/SETUP.md`](docs/SETUP.md) — installing dependencies, environment
  variables, and troubleshooting.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — pipeline stages, module
  map, and resume semantics.

## About v2 and v3

This is LectureCleaner **v4**: slides in (transcript optional), a short
narrated review video out (quick or standard length). Earlier approaches live
in git history:

- **v3** (transcript-first: transcript required, slides optional, condensed
  narrated-slides video out) predates the slides-first pivot.
- **v4** was briefly built on Anthropic Claude (commits `0ff23e8..d4560a0`)
  before returning to Gemini.
- **v2** (downloading a lecture recording and cutting out questions/tangents
  with FFmpeg) was retired because the lectures that actually need cleaning are
  Zoom recordings that can't be downloaded; its code lives before the pivot
  commit (`177182d chore: prune v2 cutting pipeline, review UI, and python
  scripts`).
