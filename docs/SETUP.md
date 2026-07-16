# LectureCleaner v3 — Setup Guide

## Overview

LectureCleaner v3 turns a transcript (plus optional slides and notes) into a
condensed, narrated-slides video with student Q&A split into its own chapter.
It's local-first: everything runs on your machine except calls to the Gemini
API (script generation) and Microsoft's edge-tts service (narration).

## Prerequisites

- **Node.js 18+**
- **ffmpeg** — composes narration audio with slide images into video
- **poppler** (`pdftoppm`, `pdftotext`) — renders slide PDFs to PNGs and
  extracts slide text
- **python3** with the `edge-tts` and `pillow` packages — narration synthesis
  and fallback slide generation when no deck is uploaded
- **LibreOffice** (optional) — only needed if you want to upload `.pptx`
  slide decks directly; `soffice --convert-to pdf` converts them to PDF
  before the normal PDF pipeline runs. Without it, PPTX uploads are rejected
  with a message asking for a PDF instead.
- A **Gemini API key** — required for script generation (there is no
  heuristic fallback in v3; Gemini is the only script generator)

## Installation

### 1. Install system dependencies

**macOS:**
```bash
brew install ffmpeg poppler python3
# Optional, for PPTX slide uploads:
brew install --cask libreoffice
```

**Debian/Ubuntu:**
```bash
sudo apt update && sudo apt install ffmpeg poppler-utils python3 python3-pip
# Optional, for PPTX slide uploads:
sudo apt install libreoffice
```

### 2. Install Python dependencies

```bash
pip3 install edge-tts pillow
```

Verify:
```bash
pdftoppm -v
python3 -c "import edge_tts, PIL"
```

### 3. Install Node dependencies

```bash
npm install
```

### 4. Configure environment

```bash
cp .env.example .env.local
```

Edit `.env.local`:

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GOOGLE_API_KEY` | Yes | — | Gemini API key for script generation. Get one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Overrides the Gemini model used for script generation and the coverage self-check. |
| `PYTHON` | No | `python3` | Python executable path, if not on `PATH`. |

### 5. Start the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Resetting the database

v3's schema is a breaking change from v2 (new job stages, new columns,
`segments` dropped its classification columns). If you have an old v2
database, or the app reports a schema-version mismatch on startup, reset it:

```bash
npm run db:reset
```

This deletes `data/lecture-cleaner.db` and restarts the dev server; a fresh
v3 schema is created on next request. Existing job files under
`data/jobs/` and `public/outputs/` are not touched by this command — remove
them by hand if you want a fully clean slate.

## Usage

1. Upload a transcript (VTT, SRT, TXT, or Whisper JSON) — required.
2. Optionally upload slides (PDF, or PPTX with LibreOffice installed) and
   notes.
3. Fill in course name, topic, and audience level (all optional, but they
   sharpen the generated script).
4. Submit — the job runs automatically through all four stages with no
   review step. The results page polls progress and shows the finished
   video plus the Q&A digest when done.

## Troubleshooting: `/api/health`

`GET /api/health` reports `healthy`, `degraded` (Gemini key missing/invalid,
everything else fine), or `unhealthy` (a required tool is missing), plus a
per-service breakdown. The four checks that map to install steps above:

| Service | Failure means | Fix |
|---------|----------------|-----|
| `ffmpeg` | `ffmpeg` not found on `PATH` | `brew install ffmpeg` / `apt install ffmpeg`; confirm with `ffmpeg -version` |
| `poppler` | `pdftoppm` not found on `PATH` | `brew install poppler` / `apt install poppler-utils`; confirm with `pdftoppm -v` |
| `edgeTts` | `python3`/`edge-tts` not found, or `PYTHON` env var points at the wrong interpreter | `pip3 install edge-tts pillow`; confirm with `python3 -c "import edge_tts"` |
| `gemini` | `GOOGLE_API_KEY` unset or still the placeholder value | Set a real key in `.env.local` and restart `npm run dev` |

Other things worth checking if a job fails partway through:
- **"Could not parse transcript"** — the file isn't recognizable VTT/SRT/JSON;
  check it opens as plain text and has real timestamp lines.
- **"Slide PDF rendered zero pages"** — the uploaded PDF is empty or corrupt;
  re-export it.
- **Database schema mismatch on startup** — run `npm run db:reset` (see
  above).
- Processing logs (including Gemini retries and ffmpeg output) print to the
  terminal running `npm run dev`.

## See also

- [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) — pipeline stages, module map,
  and resume semantics.
