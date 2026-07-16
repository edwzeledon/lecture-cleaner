# LectureCleaner v3 — Architecture

## Overview

v3 regenerates a lecture instead of cutting one: transcript (+ optional
slides, notes) go in; a condensed narrated-slides video and a Q&A digest come
out. No source video is required or produced. The full design rationale
lives in the design spec at
`docs/superpowers/specs/2026-07-14-lecture-regenerator-design.md` (a local
planning document, not committed to the repo) — this document covers the
pipeline as built.

## Pipeline stages

```
UPLOADED ──▶ PARSING_INPUTS ──▶ SCRIPT_GENERATION ──▶ AUDIO_SYNTHESIS ──▶ VIDEO_RENDER ──▶ COMPLETED
                                                                                        ↘ FAILED (any stage)
```

| Stage | What happens | Key artifacts |
|-------|--------------|----------------|
| `UPLOADED` | Input files (transcript, optional slides/notes) are saved and the job row is created. | `transcript.*`, `slides.pdf`/`.pptx`, `notes.txt` under `data/jobs/<id>/inputs/` |
| `PARSING_INPUTS` | Transcript is parsed into segments (`lib/transcript`) and stored in the `segments` table. If slides were uploaded, poppler renders each page to a PNG and extracts slide text. | `segments` rows, `slide-*.png`, `slide_texts.json` |
| `SCRIPT_GENERATION` | Gemini receives the full transcript, slide texts, and notes and produces `script.json`: ordered scenes (`slideNumber`, condensed `narration`, source timestamp range) plus a separate `qa` list (`question`, `answer`, `timestamp`). A second, cheap Gemini pass checks transcript-topic coverage and appends anything the first pass missed (the **coverage self-check**). If no slide deck was uploaded, each scene's title/bullets are rendered locally to a clean PNG (Pillow) so the pipeline always yields a video. | `script.json`, generated `slide-*.png` (no-slides case) |
| `AUDIO_SYNTHESIS` | Each scene's narration (and the combined Q&A text) is synthesized to a separate MP3 via edge-tts (`en-US-AndrewMultilingualNeural`), one file per scene so failures are cheap to retry. | `scene_NNN.mp3`, `qa.mp3` |
| `VIDEO_RENDER` | Each scene's slide PNG + audio is composed into a clip with ffmpeg, clips are concatenated, a Q&A chapter is appended if there were any questions, and chapter markers are embedded. Output duration is validated against the sum of scene audio durations before the job is marked complete. | `public/outputs/<id>/condensed_lecture.mp4`, `qa_digest.md` |
| `COMPLETED` / `FAILED` | Terminal states. `FAILED` records `errorStage` and `errorMessage`; a resume/retry re-enters `processJob` and re-runs only incomplete stages. | — |

## Conservative-content principle

Every substantive teaching point in the transcript must appear in the
generated script — only *delivery* is compressed, never content. This is
enforced by the coverage self-check in `SCRIPT_GENERATION`: a second Gemini
pass lists transcript topics missing from the first draft, and any misses are
appended as additional scenes rather than silently dropped. Generation
errors are expected to degrade to awkward phrasing, never to missing
content.

## Module map

| Module | Responsibility |
|--------|----------------|
| `lib/transcript.ts` | Parses VTT/SRT/Whisper-JSON transcripts into normalized `TranscriptSegment[]`, with caption dedup for overlapping/repeated cues. |
| `lib/slides/` | `pdf.ts` — poppler wrapper (`pdftoppm`/`pdftotext`) for slide PDFs, plus PPTX→PDF conversion via LibreOffice. `generate.ts` — Pillow-based fallback slide rendering (title + bullets → PNG) when no deck is uploaded. |
| `lib/script/` | `generate.ts` — builds the Gemini prompt from transcript/slides/notes and drives the coverage self-check. `schema.ts` — validates the shape of `script.json` (scenes + qa). |
| `lib/tts/` | `TtsEngine` interface (`types.ts`) so the narration engine is swappable; `edgeTts.ts` is the current implementation (edge-tts CLI, Andrew multilingual voice). |
| `lib/render/video.ts` | ffmpeg composition: still-image + audio → scene clip, scene concatenation, chapter-metadata embedding, and output-duration validation. |
| `lib/processing/orchestrator.ts` | The state machine: runs the four stages in order, skips a stage if its output artifact already exists (resume), and fails a job with its current stage recorded. |
| `lib/db/` | SQLite persistence (`better-sqlite3`): jobs, segments, checksummed artifacts; cascade deletes; schema-version guard (`npm run db:reset` on mismatch). |
| `lib/gemini/` | `client.ts` — Gemini API wrapper with retry/backoff and JSON-mode parsing (model overridable via `GEMINI_MODEL`, default `gemini-2.5-flash`). `prompts.ts` — system prompts for script generation and the coverage pass. |

## Resume semantics

The orchestrator (`ProcessingOrchestrator.processJob`) always runs all four
stage methods in order, but each stage method checks for its own completed
output before doing any work and returns immediately if it's already there:

- `runParsing` skips each input independently: transcript parsing is skipped
  if segments already exist, and slide processing is skipped only if the
  slide work outputs (`slide_texts.json`, rendered PNGs) are already present —
  so a job that failed mid-slide-processing still picks up its uploaded deck
  on resume.
- `runScriptGeneration` skips if `script.json` exists on disk.
- `runAudioSynthesis` skips per-scene: any `scene_NNN.mp3` that already
  exists (and is non-empty) is not re-synthesized.
- `runVideoRender` skips per-scene clips that already exist, and skips
  entirely if the job is already `COMPLETED` with its output file present.

This per-stage/per-scene skip logic makes re-running a job cheap: only the
work whose outputs are missing is redone. Resume is triggered manually —
`PATCH /api/jobs/[id]` with `{"resume": true}` re-invokes `processJob` for a
`FAILED` job (any other status returns 409, which prevents duplicate
concurrent runs and pointless re-processing of completed jobs). There is no automatic resume on server
restart: `getResumableJobs()` exists in the DB layer to find jobs left in a
non-terminal stage, intended for a future startup hook, but nothing calls it
from application code yet. Every artifact (transcript, slides, script, scene audio,
final video, qa digest) is recorded in the `artifacts` table with a checksum
via `saveArtifact`, giving an auditable trail of what was produced at each
stage.

## API surface

`GET /api/jobs` and `GET /api/jobs/[id]` return a `PublicJob` — an allowlisted
projection of the `jobs` row (`id`, `status`, `progress`, `currentStep`,
`originalFilename`, durations, error fields, timestamps, `lectureContext`)
via `toPublicJob`. Server-side filesystem paths (`transcriptPath`,
`scriptPath`, `outputPath`, etc.) are never exposed to the client; the
finished video and digest are served from `public/outputs/<id>/` instead.

## See also

- [`docs/SETUP.md`](SETUP.md) — installation and troubleshooting.
- `docs/superpowers/specs/2026-07-14-lecture-regenerator-design.md` — the full design spec and decision rationale (v2→v3 pivot); local planning doc, not committed.
