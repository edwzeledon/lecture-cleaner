# LectureCleaner v4 — Setup Guide

## Overview

LectureCleaner v4 turns a slide deck (plus an optional transcript and notes)
into a short, narrated review video, capped at roughly 20 minutes of narration,
with student Q&A written to a separate text digest when a transcript is
provided. It's local-first: everything runs on your machine except calls to the
Gemini API (script generation) and Microsoft's edge-tts service (narration).

## Prerequisites

- **Node.js 18+**
- **ffmpeg** — composes narration audio with slide images into video
- **poppler** (`pdftoppm`, `pdftotext`) — renders slide PDFs to PNGs and
  extracts slide text
- **python3** with the `edge-tts` and `pillow` packages — narration synthesis
  and generated review-slide rendering
- **LibreOffice** (optional) — only needed if you want to upload `.pptx`
  slide decks directly; `soffice --convert-to pdf` converts them to PDF
  before the normal PDF pipeline runs. Without it, PPTX uploads are rejected
  with a message asking for a PDF instead.
- A **Gemini API key** — required for script generation (there is no
  heuristic fallback; Gemini is the only script generator)

Uploaded decks are capped at **32MB** and **100 pages**; larger decks are
rejected with a clear message so you can split or re-export them.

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
| `GOOGLE_API_KEY` | Yes | — | Gemini API key for script generation. Get one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). The free tier is enough; a job makes 3–5 requests. |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Overrides the Gemini model used for script generation, the coverage audit, and the repair pass. |
| `PYTHON` | No | `python3` | Python executable path, if not on `PATH`. |

### 5. Start the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Resetting the database

If the app reports a schema-version mismatch on startup, or you want a clean
slate, reset the database:

```bash
npm run db:reset
```

This deletes `data/lecture-cleaner.db` and restarts the dev server; a fresh
schema is created on next request. Existing job files under `data/jobs/` and
`public/outputs/` are not touched by this command — remove them by hand if you
want a fully clean slate.

A database from an earlier v3 install migrates automatically on first run — no
reset needed: v5 adds the `mode` and `warnings` columns via an additive
`ALTER TABLE`, leaving existing job rows intact.

## Usage

1. Upload a slide deck (PDF, or PPTX with LibreOffice installed) — required.
2. Optionally upload a transcript (VTT, SRT, TXT, or Whisper JSON) and notes.
   A transcript sharpens the narration and is what produces the Q&A digest.
3. Fill in course name, topic, and audience level (all optional, but they
   sharpen the generated script).
4. Submit — the job runs automatically through all four stages with no
   review step. The results page polls progress and shows the finished
   video plus the Q&A digest (if a transcript was uploaded) when done.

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
- **"A slide deck (PDF or PPTX) is required"** — every job needs a deck; the
  transcript is optional.
- **"Slide PDF rendered zero pages"** — the uploaded PDF is empty or corrupt;
  re-export it.
- **"Could not parse transcript"** — the transcript isn't recognizable
  VTT/SRT/JSON/timestamped TXT; check it opens as plain text with real
  timestamp lines.
- **Database schema mismatch on startup** — run `npm run db:reset` (see
  above).
- Processing logs (including Gemini retries and ffmpeg output) print to the
  terminal running `npm run dev`.

## See also

- [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) — pipeline stages, module map,
  and resume semantics.
