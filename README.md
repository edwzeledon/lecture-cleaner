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

- **Node.js 22** (tested with 22.13.1)
- **ffmpeg and ffprobe** — video/audio composition and validation
- **Poppler** (`pdftoppm`, `pdfinfo`, and `pdftotext`) — slide PDF rendering, inspection, and text extraction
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
cp .env.example .env.local
# Set GOOGLE_API_KEY in .env.local.
npm run local
```

Open [http://localhost:3000](http://localhost:3000), upload a slide deck
(transcript and notes optional), and watch the job progress through the
pipeline stages to a finished video.

## Foreground local services

`npm run local` loads development environment settings, checks local prerequisites,
initializes SQLite, and starts Next dev plus a worker in this terminal. It prints
its URL only after the paused worker reports ready and `/api/health` reports every
required service healthy. A missing Gemini key fails locally without a paid API
request. LibreOffice is needed only for PPTX inputs; PDF users do not need it.

The launcher defaults to `HOST=127.0.0.1` and `PORT=3000`. Web `HOST=localhost`
is an alias for `127.0.0.1` throughout binding, readiness, health and the printed
URL; explicit `HOST=::1` stays IPv6. Redis's `localhost` ownership rule is separate.
`HOST` supports loopback
addresses only; `PORT` must be an integer from 1 to 65535. An occupied port fails
startup; it never selects another port. `DB_PATH` and `JOBS_DATA_DIR` may override
storage paths. Both children receive the same absolute resolved paths. Local
static serving requires `OUTPUTS_DIR` to equal this project's canonical
`public/outputs` root, including through symlink parents; nested and external
output overrides are rejected. The separate worker command still supports its
existing configurable output root.

Default unauthenticated `redis://127.0.0.1:6379/0` (also `localhost`) uses only the
project's Compose Redis service. Install Docker with Compose and start its daemon
before invoking the launcher; the launcher never starts Docker or installs
software. It preserves a running preexisting container. For a container it starts,
it records the ID before starting and stops only that same ID on exit. Containers
and Redis volumes are never removed. Every other Redis host, port, database,
credential or TLS configuration is external: the launcher checks an actual Redis
PING and preserves the service. A port conflict requires operator action.

Startup has one 120-second budget. The first Ctrl-C or SIGTERM stops worker intake,
requests bounded worker cleanup, and shuts down Next and any owned Redis within
one shared 30-second budget. When this invocation owns a Redis container, up to
five seconds of that budget are reserved for its identity checks, bounded graceful
stop and verification. The second signal or hard bound forces owned
application groups and registered worker and web subprocess groups and exits nonzero.
Unknown process ownership is never grounds to signal an unrelated process or to
claim successful cleanup. These budgets can be changed with
`LECTURE_TIMEOUT_STARTUP_MS` and `LECTURE_TIMEOUT_SHUTDOWN_MS`; operation overrides
use `LECTURE_TIMEOUT_<OPERATION>_MS` with hyphens replaced by underscores. There is
no total service or lecture lifetime deadline. Duplicate launchers for one
project or SQLite path are refused using PID/nonce locks. Incomplete or uncertain
lock owners require inspection rather than automatic removal.

Normal stop preserves generation, selections, retry count and queue attempts,
with `Stopped; waiting for restart`. Restart resumes interrupted work; terminal
failures still need manual retry in the app. Stop affects this invocation, so
another worker may resume it immediately. A supported deployment processes one
lecture at a time with sequential scenes. All workers must share the same SQLite,
storage, Redis database, queue prefix and `lectures` queue. Different Redis
configurations sharing SQLite are unsupported. Queue attempts remain three and
stalled recovery retains its existing two-stall budget. Forced cleanup or
indeterminate SQLite shutdown may require stalled recovery and consume that
budget; they do not carry the normal-stop no-attempt guarantee.

The launcher also records guarded work started by web health checks and upload
preparation through an authenticated private local socket. It closes admission on
stop and independently verifies these groups before an orderly result. The socket
exists only for this invocation.

Service output is suppressed unless it contains an allowlisted diagnostic code;
only safe reconstructed fields and a bounded suppression count are printed.
Readiness never relies on logs. Separate `npm run dev`, `npm run worker`, and
`docker compose up -d redis` remain available for manual service management.

Phase 1 recovers process interruption when files survive. Sudden power loss is
best-effort, with no fsync durability guarantee. Process-group inspection assumes
supported foreground tools do not escape their session or strip ownership
witnesses. If all supervisors disappear, or cleanup cannot be verified at the
hard bound, recovery is forced/unverified. The stalled policy is a delivery
fallback, not proof that old OS workloads stopped or that a later launch cannot
overlap them. There is no durable process registry, installation-wide pause,
automatic restart loop or Phase 2 durability implementation.

## Recovery verification

[Phase 1 verification](docs/verification/phase1-recovery.md) records the requirement map, final offline/process/build evidence and platform limits. The Opus header/container-clock correction is covered by strict media tests on both supported platforms. The user accepted the two measured local performance costs on 2026-11-11; [performance evidence](docs/performance/phase1-recovery.md) preserves their exact scope. A Linux job-API HTML 404 and independent whole-branch review remain open, so this is not blanket Phase 1 acceptance. Deterministic fake-provider tests and the installed-adapter audit do not prove live provider availability.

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
