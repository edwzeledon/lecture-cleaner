# LectureCleaner — Architecture

## Overview

v4 regenerates a review instead of cutting a lecture: a slide deck (required)
plus optional transcript and notes go in; a short narrated review video and,
when a transcript is present, a Q&A digest come out. The job picks one of two
**modes** — Quick (exam-critical material only) or Standard (+ important
supporting explanations/examples) — but a mode is an editorial stance, not a
fixed duration: the outline call decides how long *this* deck's review needs
to be, so runtime varies with deck content within each mode's guard range. No
source video is required or produced. The full design rationale lives in the
design spec under `docs/superpowers/specs/` (local planning documents, not
committed to the repo) — this document covers the pipeline as built.

## Pipeline stages

```
UPLOADED ──▶ PARSING_INPUTS ──▶ SCRIPT_GENERATION ──▶ AUDIO_SYNTHESIS ──▶ VIDEO_RENDER ──▶ COMPLETED
                                                                                        ↘ FAILED (any stage)
```

| Stage | What happens | Key artifacts |
|-------|--------------|----------------|
| `UPLOADED` | Input files (slides, optional transcript/notes) are saved and the job row is created. The deck is capped at 32MB up front. | `slides.pdf`/`.pptx`, optional `transcript.*`, `notes.txt` under `data/jobs/<id>/inputs/` |
| `PARSING_INPUTS` | Poppler renders each deck page to a PNG and extracts slide text; the deck is capped at 100 pages. If a transcript was uploaded it is parsed into segments (`lib/transcript`) and stored in the `segments` table. | `slide-*.png`, `slide_texts.json`, optional `segments` rows |
| `SCRIPT_GENERATION` | Outline-first, multimodal over the deck (+ optional transcript/notes): an **outline** call plans topic sections, per-section word allocations, and the review's own total word target (with a one-sentence rationale), then a **script** call writes the arc-structured `script.json` (roadmap first, body sections, key-takeaways checklist last) against that target, plus a `qa` list (only kept when a transcript was uploaded). An **audit** call lists exam-critical omissions; if any, a **repair** call writes new scenes that are de-duplicated and inserted into their body section. If the finished script still runs more than 10% over target, a deterministic **priority trim** drops scenes from the lowest-priority sections (tail-first) until it fits. Generated scenes are rendered to clean PNGs (Pillow). | `script.json`, `gen-*.png` |
| `AUDIO_SYNTHESIS` | Each scene's narration is synthesized to a separate MP3 via edge-tts (`en-US-AndrewMultilingualNeural`), one file per scene so failures are cheap to retry. Q&A is never narrated. | `scene_NNN.mp3` |
| `VIDEO_RENDER` | Each scene's slide PNG + audio is composed into a clip with ffmpeg, clips are concatenated, and chapter markers are embedded. Output duration is validated against the sum of scene audio durations before the job is marked complete. A `qa_digest.md` is written when there were any questions. | `public/outputs/<id>/condensed_lecture.mp4`, optional `qa_digest.md` |
| `COMPLETED` / `FAILED` | Terminal states. `FAILED` records `errorStage` and `errorMessage`; a resume/retry re-enters `processJob` and re-runs only incomplete stages. | — |

## SCRIPT_GENERATION in detail

Generation is **outline-first**: a planning call decides the section structure
— and the review's own length — before any narration is written. The deck PDF
is uploaded **once per job** through the Gemini **Files API**, and the same
uploaded file is referenced by every document call via a per-`Buffer` cache
inside `GeminiClient` (a fresh client per job means no cross-job staleness).
Gemini SEES each deck page, not just its extracted text.

The mode (`quick`/`standard`) hands the outline call an editorial **stance**
(`MODE_STANCE` in `lib/gemini/prompts.ts`) — quick keeps only exam-critical
material, standard adds important supporting explanations/examples — not a
fixed length. The outline call itself chooses `totalWords` (with a one-sentence
`rationale`) for this specific deck, clamped to a guard range so a runaway
response can't produce a degenerate video: `BUDGET_RANGE` is
`{ quick: 350–1600, standard: 1000–4000 }` words (`lib/gemini/prompts.ts`).
Duration estimates (`estimateMinutes`) use a measured edge-tts speaking rate,
`SPOKEN_WPM = 115` (observed 102–132 wpm across runs).

The flow (`lib/script/generate.ts → generateReviewScript`) — always the outline,
script, and audit calls; the repair call only when needed, and the trim pass
only when the script overshoots:

1. **Outline** — `generateJsonWithDocument` returns `totalWords`, a `rationale`,
   and 3–8 topic sections in teaching order, each with a deck page range, a
   priority, and a `wordAllocation`. `validateOutline` checks structure only
   (each `deckPages` within `1..pageCount`, `wordAllocation >= 0`); the chosen
   `totalWords` is clamped into the mode's `BUDGET_RANGE` (a warning is recorded
   if clamping changed it), and if the section allocations sum to more than
   **1.25×** the clamped target the caller records a warning — an
   over-allocation is never a failure.
2. **Script** — a second `generateJsonWithDocument` call writes the arc-structured
   scenes following the approved outline: a **roadmap** scene first (generated
   "Overview" slide), the body sections in outline order, and a **key-takeaways
   checklist** scene last, all against the clamped target word count. If no
   transcript was uploaded, any `qa` the model volunteers is discarded (Q&A is
   a transcript-only feature).
3. **Audit → repair** — an audit call lists exam-critical concepts entirely
   absent from the draft. If any, a repair call writes new scenes constrained to
   the existing **body** sections (never the roadmap/checklist). Repair scenes
   pass through `filterDuplicateScenes` (source-range overlap > 50% of the
   shorter range OR narration Jaccard similarity > 0.6) so only genuinely-new
   teaching content survives, then `insertRepairScenes` appends each to the end
   of its section, ordered by `originalSlide` (scenes with no page number sort
   last). A malformed audit or repair response degrades to a warning and is
   skipped — it never fails the job. Accepted repair scenes are protected from
   the trim pass below (exam-critical by construction).
4. **Priority trim** (`trimToTarget`, replaces the old compression pass) — a
   deterministic word count of the final scene set. Scripts within 10% of the
   target (`TRIM_TOLERANCE = 1.1`) ship unchanged. Past that, scenes are
   dropped one at a time from the **lowest-priority** outline section,
   **tail-first** within it, until the total fits — never the roadmap (first
   scene), the checklist (last scene), a protected repair scene, or the last
   surviving scene of any section (so a section can shrink but never vanish
   from the roadmap it was previewed in). If the script is still over target
   after trimming exhausts its candidates, the job records a **warning** with
   the estimated overrun — narration is never truncated mid-scene, and length
   is advisory throughout: it only ever produces a warning, never a failure.

## Scene model

Each scene shows exactly one image and plays one narration, and belongs to a
named section:

- **`sectionTitle`** — required on every scene (`validateReviewScenes` throws if
  missing). It groups scenes into the topic sections planned by the outline and
  drives the video's chapter labels.
- **`originalSlide`** — a deck page number, shown **verbatim**. Chosen only for
  genuinely high-value visuals (a diagram/chart worth seeing as-authored). The
  page number is validated against the rendered deck (`1..pageCount`).
- **generated slide** — `slideTitle` + `slideBullets`, rendered locally to a
  clean PNG by Pillow. Used for everything that isn't a must-see deck visual.

A scene must carry at least one of `originalSlide` or a generated-slide spec
(`slideTitle`); the schema requires at least one, never neither. The prompt
instructs the model to use "never both" (preferring `originalSlide` for must-see
deck visuals), but if the model sets both, `originalSlide` wins at render time.

Beyond the per-scene checks, `validateReviewScript` enforces the review **arc**
across the whole script: sections must be **contiguous** (a section title, once
left, may not reappear later — throws otherwise), the **first** scene must be a
generated slide (has `slideTitle`, so it can serve as the roadmap), and the
**last** scene must be a generated slide (the key-takeaways checklist). The
validator checks these structural properties; the roadmap/checklist *wording* is
what the script prompt asks the model to produce.

Deck pages keep poppler's zero-padded `slide-NN.png` names (lexical sort == page
order); generated slides are written as `gen-NNN.png` (padded scene index) and
are deliberately excluded from the deck-page glob. When a transcript is present,
scenes also carry `sourceStart`/`sourceEnd` timestamps anchoring them to the
original delivery.

## Video chapters

Each scene becomes one embedded chapter. Chapter titles are prefixed with a
1-based section number so the chapter list reads as a table of contents —
`` `${n}. ${sectionTitle} — ${label}` `` (e.g. `1. Overview — …`,
`2. Bubble Sort — …`), where `label` is the scene's `slideTitle`, or
`Slide N` for an `originalSlide` scene (`orchestrator.ts → runVideoRender`).

## Conservative-content principle

Every substantive teaching point the deck (and transcript) covers must appear in
the review — trimming removes whole low-priority scenes when the script runs
long, it never rewrites or truncates the narration that survives. This is
enforced by the audit/repair pass in `SCRIPT_GENERATION`: missing exam-critical
concepts are appended as additional scenes (after de-duplication) rather than
silently dropped, those repair scenes are protected from the length trim, and
any length overshoot that trimming can't resolve degrades to a warning, never
a failure.

## Design system

The app UI and Pillow-rendered video slides share one design identity: **Highlight Reel**, using Bricolage Grotesque for headings and Atkinson Hyperlegible for body text, on a paper-white (`#FAFAF8`) field with pen-ink (`#22263D`) text, a pen-blue (`#2846C9`) accent, and a highlighter-yellow (`#FDE68A`) signature mark under titles. Video slide fonts are vendored as OFL-licensed TTFs in `assets/fonts/` with a system-font fallback chain, and `render_slide.py` reproduces the same tokens (paper field, pen-ink text, pen-blue accents, highlighter-yellow title bar) so rendered slides and the web app read as one identity. The web app supports dark mode via `prefers-color-scheme` CSS media query, with all colors defined as semantic CSS custom properties to keep light and dark variants in sync.

## Module map

| Module | Responsibility |
|--------|----------------|
| `lib/paths.ts` | Central derivation of the job data root (`data/jobs/`) and outputs root (`public/outputs/`), both env-overridable for tests. |
| `lib/transcript.ts` | Parses VTT/SRT/Whisper-JSON/timestamped-TXT transcripts into normalized `TranscriptSegment[]`, with caption dedup for overlapping/repeated cues. |
| `lib/slides/` | `pdf.ts` — poppler wrapper (`pdftoppm`/`pdftotext`) for slide PDFs, plus PPTX→PDF conversion via LibreOffice. `generate.ts` — Pillow-based generated review-slide rendering (title + bullets → `gen-NNN.png`). |
| `lib/script/` | `generate.ts` — drives the outline → script → audit → repair → priority-trim flow (`filterDuplicateScenes`, `insertRepairScenes`, `trimToTarget`). `schema.ts` — validates the outline (`validateOutline`, including `totalWords`/`rationale`) and `script.json` (scenes + qa): every scene needs a `sectionTitle` and at least one of `originalSlide`/generated-slide spec, and the whole script must have contiguous sections with a generated first (roadmap) and last (checklist) scene. |
| `lib/tts/` | `TtsEngine` interface (`types.ts`) so the narration engine is swappable; `edgeTts.ts` is the current implementation (edge-tts CLI, Andrew multilingual voice). |
| `lib/render/video.ts` | ffmpeg composition: still-image + audio → scene clip, scene concatenation, chapter-metadata embedding, and output-duration validation. |
| `lib/processing/orchestrator.ts` | The state machine: runs the four stages in order, skips a stage if its output artifact already exists (resume), and fails a job with its current stage recorded. |
| `lib/db/` | SQLite persistence (`better-sqlite3`): jobs, segments, checksummed artifacts; cascade deletes; **schema v5** (`schema.ts`). Migrations are additive `ALTER TABLE`s, no data rewrite: a pre-existing **v3** database gains `mode`/`warnings` (→ v4) and a pre-existing **v4** database gains `target_words`/`target_rationale` (→ v5) automatically on first run; any other version mismatch still errors with `npm run db:reset`. `jobs.ts` persists `warnings` (JSON, best-effort via `setJobWarnings`) and exposes `mode`/`warnings`/`targetWords`/`targetRationale` through `toPublicJob`. |
| `lib/gemini/` | `client.ts` — Gemini API wrapper (`@google/genai`) with retry/backoff, JSON-mode parsing, and the Files-API deck upload/cache (model overridable via `GEMINI_MODEL`, default `gemini-2.5-flash`). `prompts.ts` — system prompt and the outline/script/audit/repair prompts, `BUDGET_RANGE`, `MODE_STANCE`, and `SPOKEN_WPM`/`estimateMinutes`. |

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
`notes` are optional. It also accepts an optional `mode` field (`quick` or
`standard`; anything else is a 400, and an omitted/empty value defaults to
`standard`). It creates the job and starts processing, returning
`{ jobId, status: "UPLOADED" }`. `GET /api/jobs` returns `{ jobs: PublicJob[] }`
with only job metadata; `GET /api/jobs/[id]` returns
`{ job: PublicJob, outputUrl, qaDigestUrl }`, where `PublicJob` is an
allowlisted projection of the `jobs` row (`id`, `status`, `progress`,
`currentStep`, `originalFilename`, durations, error fields, timestamps,
`lectureContext`, `mode`, `warnings` — the persisted warning strings, or
`undefined` when none — and `targetWords`/`targetRationale`, the outline's
self-chosen length target and its one-sentence justification) via
`toPublicJob`. The results page renders the target as "Targeted ~N min (X
words)" plus the rationale. The sibling `qaDigestUrl` is non-null only
when the job is `COMPLETED` and produced a digest (transcript present). Server-side
filesystem paths (`slidesPath`, `scriptPath`, `outputPath`, `qaDigestPath`)
are never exposed to the client; the finished video and digest are served from
`public/outputs/<id>/` instead.

## See also

- [`docs/SETUP.md`](SETUP.md) — installation and troubleshooting.
