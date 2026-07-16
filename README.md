# LectureCleaner

LectureCleaner turns a missed lecture into something you can actually catch up
on quickly. Feed it a **transcript** (Zoom/YouTube captions — VTT, SRT, TXT,
or Whisper JSON) and optionally the **slides** (PDF/PPTX) and your **notes**,
and it produces:

- **`condensed_lecture.mp4`** — a narrated-slides video that teaches what the
  professor actually taught, designed to condense delivery to roughly 25–35%
  of the original runtime (the coverage self-check errs on the side of
  keeping content, so actual ratios can run higher). If no slide deck is
  provided, clean slides are generated for you.
- **A Q&A chapter** — student questions and the professor's answers are pulled
  out of the main narration into a separate chapter at the end of the video,
  plus a `qa_digest.md` text summary with original timestamps.

No video of the lecture itself is required or produced — the transcript is
the source of truth.

## Prerequisites

- **Node.js 18+**
- **ffmpeg** — video/audio composition
- **poppler** (`pdftoppm`) — slide PDF rendering
- **python3** with `pip3 install edge-tts pillow` — narration synthesis and
  fallback slide generation
- A **`GOOGLE_API_KEY`** (Gemini) in `.env.local` — required for script
  generation

See [`docs/SETUP.md`](docs/SETUP.md) for OS-specific install commands and
troubleshooting.

## Quickstart

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000), upload a transcript
(slides and notes optional), and watch the job progress through the
pipeline stages to a finished video.

## Learn more

- [`docs/SETUP.md`](docs/SETUP.md) — installing dependencies, environment
  variables, and troubleshooting.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — pipeline stages, module
  map, and resume semantics.

## About v2

This is LectureCleaner **v3**: transcript + slides in, condensed
narrated-slides video out. The earlier v2 approach (downloading a lecture
recording and cutting out questions/tangents with FFmpeg) was retired because
the lectures that actually need cleaning are Zoom recordings that can't be
downloaded. v2's code still lives in git history, before the pivot commit
(`177182d chore: prune v2 cutting pipeline, review UI, and python scripts`).
