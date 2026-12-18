# LectureCleaner — Turn Lecture Slides into a Narrated Study Review

LectureCleaner turns a slide deck into a narrated review video you can watch before an exam. Upload your slides, optionally add a transcript and notes, and get a focused explanation with chapters, a searchable narration transcript, and, when available, active-recall questions. The goal is simple: make it easier to revisit what matters without replaying an entire lecture.

## Inspiration

Lecture recordings can be long, hard to navigate, or unavailable to download. Slides are easier to work with, but they often leave out the explanation that makes a concept click. I wanted to turn those materials into something useful for studying: a review that follows the course content, explains the important ideas, and lets you jump straight to the topic you need.

The project began by cutting lecture recordings, then evolved into generating a new review from the slides themselves. A transcript adds context when one is available; the slides remain the source of truth.

## What it does

- **Slides-to-Video Reviews:** Upload a PDF or PPTX deck and receive a downloadable `condensed_lecture.mp4` with synthesized narration, original slide visuals, and generated explanation slides.
- **Quick and Standard Modes:** Quick focuses on exam-critical definitions, algorithms, and worked examples. Standard includes supporting explanations. The outline chooses a word target based on the deck's content; these modes are editorial choices rather than fixed video lengths.
- **Structured Explanations:** Reviews open with a roadmap, organize material into named sections, and finish with a key-takeaways checklist. A coverage audit looks for missing exam-critical concepts and can add repair scenes.
- **Interactive Study Player:** Navigate chapters, search the review's narration transcript, and seek directly to a scene. Quiz checkpoints and a review deck support active recall when quiz data is available.
- **Transcript-Based Q&A:** Optional VTT, SRT, TXT, or Whisper JSON transcripts add teaching context. Student questions and instructor answers appear in a separate timestamped Q&A digest when present; they are not narrated into the review.
- **Resumable Local Processing:** A background worker processes one lecture at a time. Valid intermediate artifacts can be reused after an interruption or retry, and the results page shows progress, warnings, and retry controls.

![Current LectureCleaner upload screen with deck upload, fine-tune options, and saved reviews](docs/screenshots/upload.jpg)

![Current study player showing a completed cache-coherence review, chapter navigation, and transcript search](docs/screenshots/results.jpg)

The screenshots show the current dark theme; the app also supports light mode. Generated review slides follow the same visual identity; see the [opening roadmap slide](docs/screenshots/slide-roadmap.png).

## How I built it

- **Next.js 16 + React 19 + TypeScript:** The App Router provides the upload interface, job API routes, progress views, and interactive study player.
- **Google Gemini:** Multimodal document calls read the slide deck, plan an outline, write narration, and audit coverage. Script generation defaults to `gemini-2.5-flash`, configurable through `GEMINI_MODEL`.
- **BullMQ + Redis:** A separate worker handles queued processing, retries, and stalled-job recovery. Queue delivery is coordinated with SQLite job generations and ownership checks.
- **SQLite + Local Artifact Storage:** Job state, processing selections, and completion records live locally. Artifact fingerprints, streamed SHA-256 checks, and immutable publication help keep resumed work consistent.
- **FFmpeg, Poppler, Python, and Pillow:** Poppler renders and inspects PDFs; Pillow creates review slides; edge-tts synthesizes narration; FFmpeg composes scenes, embeds chapters, and validates the finished media. LibreOffice converts PPTX inputs when installed.
- **Tailwind CSS 4 + Vitest:** Responsive styling supports the study interface. Unit, integration, and worker tests cover script generation, artifact reuse, media correctness, queue recovery, and process lifecycle behavior.

## Challenges I ran into

- **Condensing Without Losing the Teaching:** A shorter script still needs definitions, examples, and a coherent explanation. Outline-first generation, a coverage audit, and priority-based trimming help preserve the most important content without cutting narration mid-scene.
- **Recovering Interrupted Work Safely:** Retrying a job must reuse valid work while preventing stale attempts from publishing results. This required coordinating queue delivery, SQLite ownership, artifact selection, and subprocess cleanup.
- **Verifying Real Media:** A file that exists is not necessarily a complete video. Validation checks audio and video evidence, duration, and container timing before accepting artifacts or marking a review complete.
- **Balancing Reliability and Speed:** Guarded subprocesses and stronger validation add processing time. Sequential benchmarks separate rendering and finalization costs from live AI latency so the reliability tradeoffs stay visible.

## Accomplishments that I'm proud of

- **A Complete Study Workflow:** A slide deck becomes a narrated video with chapter navigation, searchable narration, optional quiz checkpoints, and downloadable outputs in one local app.
- **Content-Aware Review Length:** The model plans a word budget for the actual deck. Deterministic trimming protects the roadmap, checklist, repaired concepts, and at least one scene per section; remaining overruns produce warnings rather than truncated narration.
- **Recovery That Reuses Verified Work:** Processing can resume from valid selected artifacts, with explicit ownership and cleanup rules for ordinary shutdown and interrupted jobs.
- **Measured Engineering Tradeoffs:** Synthetic benchmarks documented the added recovery and validation costs. Correctness and lifecycle checks ran on macOS and Linux, with missing evidence and unresolved acceptance gates recorded rather than treated as passes.

## What I learned

- **Multimodal AI Needs Structure:** Separating outline, script, audit, and repair makes generation easier to inspect. Validating model output and treating advisory failures as warnings keeps the pipeline predictable.
- **Queue Delivery Is Only Part of Recovery:** Safe retries also depend on database ownership, artifact integrity, and the lifecycle of the external tools doing the work.
- **Media Correctness Goes Beyond Duration:** Container metadata, audio timing, and decoded stream evidence can disagree. Reuse needs the same care as fresh output validation.
- **Benchmarks Need Clear Boundaries:** Frozen-provider tests isolate local processing costs, but they cannot establish live-provider latency or full real-world speed. Failed baseline runs cannot support a fair speed comparison.

## What's next for LectureCleaner

- **Real-Lecture Performance Testing:** Compare representative decks with live providers and report processing time by stage alongside output quality.
- **Close Remaining Recovery Acceptance Gaps:** Resolve the historical job-API HTML 404 evidence gap and complete the outstanding platform checks before calling Phase 1 fully accepted.
- **Stronger Durability:** Explore power-loss durability and durable process tracking as separately scoped work beyond the current process-interruption recovery guarantees.

## Run locally

Prerequisites:

- **Node.js 22** (tested with 22.13.1).
- **Docker with Compose**, with its daemon running, for the default local Redis service.
- **FFmpeg and ffprobe** for media composition and validation.
- **Poppler** with `pdftoppm`, `pdfinfo`, and `pdftotext`.
- **Python 3** with `edge-tts` and `pillow` installed. Set `PYTHON` if your interpreter is not available as `python3`.
- A **Gemini API key** in `GOOGLE_API_KEY`. Script generation and speech synthesis use external services; uploaded materials and generated artifacts are stored locally.
- **LibreOffice**, only if you want to upload PPTX files directly.

```bash
npm install
cp .env.example .env.local
# Set GOOGLE_API_KEY in .env.local.
npm run local
```

Open the URL printed by the launcher, normally [http://127.0.0.1:3000](http://127.0.0.1:3000). Upload a slide deck; a transcript and notes are optional. The supported deployment processes one lecture at a time with sequential scenes.

<details>
<summary>Local services, configuration, and recovery limits</summary>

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

</details>

## Verification and documentation

[Phase 1 verification](docs/verification/phase1-recovery.md) records the recovery requirements, test evidence, and remaining acceptance limits. [Performance evidence](docs/performance/phase1-recovery.md) records the synthetic benchmark protocol and the narrowly accepted costs: approximately 5.9 seconds extra for short fresh processing and 1.1 seconds extra for lecture-length fixed-clip finalization. These are separate intervals, not a full real-lecture slowdown estimate.

Phase 1 acceptance remains open. Historical failure evidence, unavailable Linux managed-Docker checks, and live provider availability and latency are not established by passing deterministic tests. If all supervisors disappear or cleanup cannot be verified, recovery remains forced or unverified, and a later launch may overlap surviving work.

- [Setup guide](docs/SETUP.md) — OS-specific installation, environment variables, and troubleshooting. The foreground launcher instructions above describe this branch's standard startup.
- [Architecture](docs/ARCHITECTURE.md) — pipeline stages, module map, and resume semantics.

<details>
<summary>Earlier versions</summary>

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

</details>
