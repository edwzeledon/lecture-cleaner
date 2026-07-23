# LectureCleaner v4 — Architecture

## Overview

v4 regenerates a review instead of cutting a lecture: a slide deck (required)
plus optional transcript and notes go in; a ≤20-minute narrated review video
and, when a transcript is present, a Q&A digest come out. No source video is
required or produced. The full design rationale lives in the design spec under
`docs/superpowers/specs/` (local planning documents, not committed to the
repo) — this document covers the pipeline as built.

## Pipeline stages

```
UPLOADED ──▶ PARSING_INPUTS ──▶ SCRIPT_GENERATION ──▶ AUDIO_SYNTHESIS ──▶ VIDEO_RENDER ──▶ COMPLETED
                                                                                        ↘ FAILED (any stage)
```

| Stage | What happens | Key artifacts |
|-------|--------------|----------------|
| `UPLOADED` | Input files (slides, optional transcript/notes) are saved and the job row is created. The deck is capped at 32MB up front. | `slides.pdf`/`.pptx`, optional `transcript.*`, `notes.txt` under `data/jobs/<id>/inputs/` |
| `PARSING_INPUTS` | Poppler renders each deck page to a PNG and extracts slide text; the deck is capped at 100 pages. If a transcript was uploaded it is parsed into segments (`lib/transcript`) and stored in the `segments` table. | `slide-*.png`, `slide_texts.json`, optional `segments` rows |
| `SCRIPT_GENERATION` | One primary multimodal Gemini call over the deck (+ optional transcript/notes) produces `script.json`: prioritized review scenes under the word budget, plus a `qa` list (only kept when a transcript was uploaded). Up to three follow-up calls handle compression retry (if over word budget), audit (exam-critical omissions), and repair (new scenes for missing topics, de-duplicated). Generated scenes are rendered to clean PNGs (Pillow). | `script.json`, `gen-*.png` |
| `AUDIO_SYNTHESIS` | Each scene's narration is synthesized to a separate MP3 via edge-tts (`en-US-AndrewMultilingualNeural`), one file per scene so failures are cheap to retry. Q&A is never narrated. | `scene_NNN.mp3` |
| `VIDEO_RENDER` | Each scene's slide PNG + audio is composed into a clip with ffmpeg, clips are concatenated, and chapter markers are embedded. Output duration is validated against the sum of scene audio durations before the job is marked complete. A `qa_digest.md` is written when there were any questions. | `public/outputs/<id>/condensed_lecture.mp4`, optional `qa_digest.md` |
| `COMPLETED` / `FAILED` | Terminal states. `FAILED` records `errorStage` and `errorMessage`; a resume/retry re-enters `processJob` and re-runs only incomplete stages. | — |

## SCRIPT_GENERATION in detail

The heart of v4 is one primary multimodal Gemini call, plus up to three
follow-ups (compression, audit, repair). The deck PDF is uploaded **once per
job** through the Gemini **Files API**, and the same uploaded file is referenced
by all document calls via a per-`Buffer` cache inside `GeminiClient` (a fresh
client per job means no cross-job staleness). Gemini SEES each deck page, not
just its extracted text.

The flow (`lib/script/generate.ts → generateReviewScript`):

1. **Main call** — `generateJsonWithDocument` sends the deck plus a prompt built
   from the lecture context, page count, and (optional) transcript/notes, and
   returns prioritized review scenes. If no transcript was uploaded, any `qa`
   the model volunteers is discarded (Q&A is a transcript-only feature).
2. **Compression retry** — a deterministic word count checks the total narration
   against `WORD_BUDGET` (**2,800 words**, ~20 spoken minutes). If it's over, one
   compression call rewrites the script to tighten wording only. If it's still
   over afterward, the job records a **warning** in its progress step — narration
   is never truncated.
3. **Audit + repair** — an audit call lists exam-critical concepts missing from
   the draft; if any, a repair call writes new scenes for them, which pass
   through `filterDuplicateScenes` (source-range overlap > 50% of the shorter
   range OR narration Jaccard similarity > 0.6) so only genuinely-new teaching
   content is appended. With a transcript, the merged scenes are re-sorted by
   `sourceStart`.

## Scene model

Each scene shows exactly one image and plays one narration:

- **`originalSlide`** — a deck page number, shown **verbatim**. Chosen only for
  genuinely high-value visuals (a diagram/chart worth seeing as-authored). The
  page number is validated against the rendered deck (`1..pageCount`).
- **generated slide** — `slideTitle` + `slideBullets`, rendered locally to a
  clean PNG by Pillow. Used for everything that isn't a must-see deck visual.

A scene must carry at least one of `originalSlide` or a generated-slide spec
(`slideTitle`); the schema requires at least one, never neither. The prompt
instructs the model to use "never both" (preferring `originalSlide` for must-see
deck visuals), but if the model sets both, `originalSlide` wins at render time.
Deck pages keep poppler's zero-padded
`slide-NN.png` names (lexical sort == page order); generated slides are written
as `gen-NNN.png` (padded scene index) and are deliberately excluded from the
deck-page glob. When a transcript is present, scenes also carry `sourceStart`/
`sourceEnd` timestamps anchoring them to the original delivery.

## Conservative-content principle

Every substantive teaching point the deck (and transcript) covers must appear in
the review — only *delivery* is compressed, never content. This is enforced by
the audit/repair pass in `SCRIPT_GENERATION`: missing exam-critical concepts are
appended as additional scenes (after de-duplication) rather than silently
dropped, and the word-budget overflow degrades to a warning, never truncation.

## Module map

| Module | Responsibility |
|--------|----------------|
| `lib/paths.ts` | Central derivation of the job data root (`data/jobs/`) and outputs root (`public/outputs/`), both env-overridable for tests. |
| `lib/transcript.ts` | Parses VTT/SRT/Whisper-JSON/timestamped-TXT transcripts into normalized `TranscriptSegment[]`, with caption dedup for overlapping/repeated cues. |
| `lib/slides/` | `pdf.ts` — poppler wrapper (`pdftoppm`/`pdftotext`) for slide PDFs, plus PPTX→PDF conversion via LibreOffice. `generate.ts` — Pillow-based generated review-slide rendering (title + bullets → `gen-NNN.png`). |
| `lib/script/` | `generate.ts` — builds the Gemini prompt from deck/transcript/notes and drives the compression retry and audit/repair passes (`filterDuplicateScenes`). `schema.ts` — validates the shape of `script.json` (scenes + qa), requiring at least one of `originalSlide` or generated-slide spec per scene. |
| `lib/tts/` | `TtsEngine` interface (`types.ts`) so the narration engine is swappable; `edgeTts.ts` is the current implementation (edge-tts CLI, Andrew multilingual voice). |
| `lib/render/video.ts` | ffmpeg composition: still-image + audio → scene clip, scene concatenation, chapter-metadata embedding, and output-duration validation. |
| `lib/processing/orchestrator.ts` | The state machine: runs the four stages in order, skips a stage if its output artifact already exists (resume), and fails a job with its current stage recorded. |
| `lib/db/` | SQLite persistence (`better-sqlite3`): jobs, segments, checksummed artifacts; cascade deletes; schema-version guard (`npm run db:reset` on mismatch). |
| `lib/gemini/` | `client.ts` — Gemini API wrapper (`@google/genai`) with retry/backoff, JSON-mode parsing, and the Files-API deck upload/cache (model overridable via `GEMINI_MODEL`, default `gemini-2.5-flash`). `prompts.ts` — system prompt and the generation/audit/repair/compression prompts. |

## Resume semantics

The orchestrator (`ProcessingOrchestrator.processJob`) always runs all four
stage methods in order, but each stage method checks for its own completed
output before doing any work and returns immediately if it's already there:

- `runParsing` skips each input independently: slide processing is skipped only
  if the slide work outputs (`slide_texts.json`, rendered PNGs) are already
  present — so a job that failed mid-slide-processing still picks up its deck on
  resume — and transcript parsing is skipped if segments already exist.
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
from application code yet. Every artifact (slides, transcript, script, scene audio,
final video, qa digest) is recorded in the `artifacts` table with a checksum
via `saveArtifact`, giving an auditable trail of what was produced at each
stage.

## API surface

`POST /api/jobs` requires a `slides` file part (PDF or PPTX); `transcript` and
`notes` are optional. It creates the job and starts processing, returning
`{ jobId, status: "UPLOADED" }`. `GET /api/jobs` returns `{ jobs: PublicJob[] }`
with only job metadata; `GET /api/jobs/[id]` returns
`{ job: PublicJob, outputUrl, qaDigestUrl }`, where `PublicJob` is an
allowlisted projection of the `jobs` row (`id`, `status`, `progress`,
`currentStep`, `originalFilename`, durations, error fields, timestamps,
`lectureContext`) via `toPublicJob`. The sibling `qaDigestUrl` is non-null only
when the job is `COMPLETED` and produced a digest (transcript present). Server-side
filesystem paths (`slidesPath`, `scriptPath`, `outputPath`, `qaDigestPath`)
are never exposed to the client; the finished video and digest are served from
`public/outputs/<id>/` instead.

## See also

- [`docs/SETUP.md`](SETUP.md) — installation and troubleshooting.
