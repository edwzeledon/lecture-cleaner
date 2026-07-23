# LectureCleaner

LectureCleaner turns a slide deck into a short narrated review you can actually
watch before an exam. Feed it your **slides** (PDF/PPTX — required) and,
optionally, a **transcript** (Zoom/YouTube captions — VTT, SRT, TXT, or Whisper
JSON) and your **notes**, and it produces:

- **`condensed_lecture.mp4`** — a narrated-slides video that reviews what the
  deck teaches. Pick one of **two speeds** at upload time:
  - **Quick** (~5–8 min) — a **780-word** narration budget for a fast refresher.
  - **Standard** (~20 min, the default) — a **2,450-word** narration budget for
    a fuller review.

  The word budget is a hard design target, not a runtime cap: the script
  generator writes to the budget, and only if the narration still runs long
  after generation does it make **one** compression pass to tighten wording
  (never truncating content). If it is still over afterward, the job records a
  **warning** rather than dropping material, so actual runtime can edge over the
  target. Every video opens with a **roadmap** slide that previews the sections
  and closes with a **key-takeaways checklist**; the embedded video chapters
  read as a table of contents (`1. Overview — …`, `2. …`).
- **A Q&A digest** — when (and only when) a transcript is uploaded, student
  questions and the professor's answers are pulled out into a `qa_digest.md`
  text summary with original timestamps. Q&A is **digest-only**: it is never
  narrated and there is no Q&A chapter in the video.

The slides are the source of truth; a transcript, when provided, sharpens the
narration and anchors each scene to the moment it was taught.

## Prerequisites

- **Node.js 18+**
- **ffmpeg** — video/audio composition
- **poppler** (`pdftoppm`) — slide PDF rendering
- **python3** with `pip3 install edge-tts pillow` — narration synthesis and
  generated-slide rendering
- A **`GOOGLE_API_KEY`** (Gemini) in `.env.local` — required for script
  generation. The free tier is enough; a job makes one Files-API deck upload
  plus 3–5 Gemini generation calls (outline + script + audit always; repair and
  compression only when needed).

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
