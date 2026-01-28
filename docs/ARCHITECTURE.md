# LectureCleaner v2 - Production Architecture

## Overview

LectureCleaner v2 is a local-first application that transforms raw lecture recordings into clean, focused educational content by intelligently removing student questions and professor tangents using Gemini AI.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           LectureCleaner v2                                  │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌──────────┐    ┌─────────────┐    ┌──────────────┐    ┌──────────────┐   │
│  │  Upload  │───▶│  WhisperX   │───▶│    Gemini    │───▶│   Review     │   │
│  │   UI     │    │ Transcribe  │    │  Classify    │    │     UI       │   │
│  └──────────┘    └─────────────┘    └──────────────┘    └──────────────┘   │
│       │                │                   │                   │            │
│       ▼                ▼                   ▼                   ▼            │
│  ┌──────────────────────────────────────────────────────────────────────┐  │
│  │                        SQLite Database                                │  │
│  │  ┌─────────┐  ┌────────────┐  ┌─────────────────┐  ┌──────────────┐  │  │
│  │  │  Jobs   │  │ Segments   │  │ Classifications │  │   Artifacts  │  │  │
│  │  └─────────┘  └────────────┘  └─────────────────┘  └──────────────┘  │  │
│  └──────────────────────────────────────────────────────────────────────┘  │
│       │                                                     │               │
│       ▼                                                     ▼               │
│  ┌──────────────┐                                   ┌──────────────┐       │
│  │    FFmpeg    │◀──────────────────────────────────│   Export     │       │
│  │  Processing  │                                   │   Trigger    │       │
│  └──────────────┘                                   └──────────────┘       │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Processing Pipeline Stages

```
UPLOADED ──▶ TRANSCRIBING ──▶ TRANSCRIPT_READY ──▶ CLASSIFYING_GEMINI
                                                          │
                                                          ▼
COMPLETED ◀── VIDEO_PROCESSING ◀── REVIEW_READY ◀────────┘
     │
     ▼
  FAILED (can occur at any stage)
```

### Stage Definitions

| Stage | Description | Artifacts Created | Resumable From |
|-------|-------------|-------------------|----------------|
| `UPLOADED` | Video file received and stored | `original.mp4` | - |
| `TRANSCRIBING` | WhisperX processing audio | - | Previous stage |
| `TRANSCRIPT_READY` | Transcript JSON available | `transcript.json` | This stage |
| `CLASSIFYING_GEMINI` | Gemini analyzing segments | - | Previous stage |
| `REVIEW_READY` | Classifications complete, awaiting user review | `classifications.json` | This stage |
| `VIDEO_PROCESSING` | FFmpeg cutting/stitching | segment files | Partial |
| `COMPLETED` | All outputs ready | `clean_lecture.mp4`, `questions.mp4` | - |
| `FAILED` | Error occurred | error log | Last successful stage |

## Database Schema

### Jobs Table
```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'UPLOADED',
  progress INTEGER DEFAULT 0,
  current_step TEXT,
  
  -- Metadata
  original_filename TEXT,
  original_duration REAL,
  
  -- Lecture context (for Gemini)
  course_name TEXT,
  lecture_topic TEXT,
  audience_level TEXT DEFAULT 'undergraduate',
  
  -- Results
  clean_duration REAL,
  questions_duration REAL,
  removed_duration REAL,
  
  -- Paths
  video_path TEXT,
  transcript_path TEXT,
  clean_lecture_path TEXT,
  questions_path TEXT,
  
  -- Error handling
  error_message TEXT,
  error_stage TEXT,
  retry_count INTEGER DEFAULT 0,
  
  -- Timestamps
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME
);
```

### Segments Table
```sql
CREATE TABLE segments (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  
  -- Timing
  start_time REAL NOT NULL,
  end_time REAL NOT NULL,
  
  -- Content
  speaker TEXT,
  text TEXT NOT NULL,
  
  -- Classification
  classification TEXT, -- 'lecture' | 'student_question' | 'tangent' | 'filler'
  confidence REAL,
  reason TEXT,
  
  -- Review state
  flagged_for_review BOOLEAN DEFAULT FALSE,
  user_override TEXT, -- User's manual classification
  included_in_output BOOLEAN DEFAULT TRUE,
  
  -- Ordering
  sequence_number INTEGER,
  
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);
```

### Artifacts Table
```sql
CREATE TABLE artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  artifact_type TEXT NOT NULL, -- 'transcript' | 'classifications' | 'segment_video' | 'final_video'
  file_path TEXT NOT NULL,
  stage TEXT NOT NULL,
  checksum TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);
```

## Gemini Integration Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                    Gemini Classification Flow                    │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  1. Load transcript segments                                     │
│                    │                                             │
│                    ▼                                             │
│  2. Chunk into ≤30 second windows                               │
│     (maintain speaker continuity)                                │
│                    │                                             │
│                    ▼                                             │
│  3. For each chunk:                                              │
│     ┌──────────────────────────────────────────────┐            │
│     │  Build prompt with:                          │            │
│     │  - System instructions                       │            │
│     │  - Lecture context (course, topic)           │            │
│     │  - Segment array                             │            │
│     └──────────────────────────────────────────────┘            │
│                    │                                             │
│                    ▼                                             │
│  4. Call Gemini API (gemini-1.5-flash)                          │
│     - responseType: application/json                            │
│     - temperature: 0.1 (deterministic)                          │
│                    │                                             │
│                    ▼                                             │
│  5. Parse structured response                                    │
│     ┌──────────────────────────────────────────────┐            │
│     │  {                                           │            │
│     │    "segments": [{                            │            │
│     │      "id": "seg_12",                         │            │
│     │      "classification": "student_question",   │            │
│     │      "confidence": 0.97,                     │            │
│     │      "reason": "Student asked..."            │            │
│     │    }]                                        │            │
│     │  }                                           │            │
│     └──────────────────────────────────────────────┘            │
│                    │                                             │
│                    ▼                                             │
│  6. Flag low-confidence (< 0.6) for review                      │
│                    │                                             │
│                    ▼                                             │
│  7. Store classifications in SQLite                             │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

## Error Recovery Matrix

| Error Type | Detection | Recovery Action | User Message |
|------------|-----------|-----------------|--------------|
| WhisperX not installed | Process exit code | Show install instructions | "WhisperX required. Run: pip install whisperx" |
| WhisperX timeout | 30min timeout | Retry with smaller model | "Transcription taking longer than expected. Retrying..." |
| Gemini rate limit | 429 response | Exponential backoff + retry | "Processing paused. Resuming shortly..." |
| Gemini unavailable | Network error | Fallback to heuristic | "AI unavailable. Using rule-based classification." |
| FFmpeg segment fail | Non-zero exit | Retry individual segment | "Re-processing segment..." |
| FFmpeg concat fail | Non-zero exit | Rebuild concat list | "Finalizing video..." |
| Disk full | ENOSPC | Alert + cleanup temp | "Disk space low. Please free space." |
| Server restart | Job in PROCESSING state | Resume from last artifact | "Resuming previous session..." |

## Review UI Interaction Model

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  Review Your Lecture                                           [Export] btn │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌──────────────────────────────────────┐  ┌────────────────────────────┐  │
│  │                                      │  │   Transcript               │  │
│  │           Video Player               │  │                            │  │
│  │                                      │  │  ┌────────────────────┐   │  │
│  │   ┌──────────────────────────────┐  │  │  │ 🟢 00:00 Professor │   │  │
│  │   │  [▶]  00:00 / 45:00          │  │  │  │ "Today we'll..."   │   │  │
│  │   └──────────────────────────────┘  │  │  └────────────────────┘   │  │
│  │                                      │  │  ┌────────────────────┐   │  │
│  └──────────────────────────────────────┘  │  │ 🔴 02:30 Student   │   │  │
│                                            │  │ "Can you explain?" │   │  │
│  ┌──────────────────────────────────────┐  │  │ [Include] [Exclude]│   │  │
│  │  Timeline                            │  │  └────────────────────┘   │  │
│  │  ████████░░░████████████░░███████   │  │  ┌────────────────────┐   │  │
│  │  └─ green=keep  red=remove          │  │  │ ⚠️ 05:00 Professor │   │  │
│  └──────────────────────────────────────┘  │  │ "Quick story..."   │   │  │
│                                            │  │ Low confidence 0.4 │   │  │
│  ┌──────────────────────────────────────┐  │  │ [Keep] [Remove]    │   │  │
│  │  Stats                               │  │  └────────────────────┘   │  │
│  │  Original: 45:00  Clean: 38:00      │  │                            │  │
│  │  Removed: 7:00 (15%)  Questions: 3  │  └────────────────────────────┘  │
│  └──────────────────────────────────────┘                                  │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Interaction Flows

1. **Click transcript segment** → Video seeks to timestamp
2. **Click timeline region** → Video seeks + highlights transcript
3. **Toggle segment** → Updates timeline colors + recalculates stats
4. **Hover segment** → Shows classification reason tooltip
5. **Click Export** → Triggers FFmpeg with current selections

## Configuration Surface (Minimal)

```typescript
// .env.local (only required config)
GOOGLE_API_KEY=your_gemini_api_key

// Optional overrides
WHISPERX_MODEL=large-v2        // default: base
GEMINI_MODEL=gemini-1.5-flash  // default
CONFIDENCE_THRESHOLD=0.6       // flag for review below this
```

## File Structure (v2)

```
lecture-cleaner/
├── app/
│   ├── api/
│   │   ├── jobs/
│   │   │   ├── route.ts              # List/create jobs
│   │   │   └── [id]/
│   │   │       ├── route.ts          # Get/update job
│   │   │       ├── segments/route.ts # Get/update segments
│   │   │       ├── review/route.ts   # Submit review decisions
│   │   │       └── export/route.ts   # Trigger final export
│   │   └── health/route.ts           # System health check
│   ├── review/
│   │   └── [id]/page.tsx             # Review UI
│   └── page.tsx                      # Upload UI
├── lib/
│   ├── db/
│   │   ├── schema.ts                 # SQLite schema
│   │   ├── client.ts                 # Database client
│   │   ├── jobs.ts                   # Job CRUD
│   │   └── segments.ts               # Segment CRUD
│   ├── gemini/
│   │   ├── client.ts                 # Gemini API client
│   │   ├── prompts.ts                # System prompts
│   │   ├── chunker.ts                # Transcript chunking
│   │   └── classifier.ts             # Classification orchestrator
│   ├── processing/
│   │   ├── orchestrator.ts           # Pipeline coordinator
│   │   ├── transcribe.ts             # WhisperX wrapper
│   │   └── ffmpeg.ts                 # Video processing
│   └── types.ts                      # Shared types
├── components/
│   ├── upload/
│   │   └── DropZone.tsx
│   ├── review/
│   │   ├── VideoPlayer.tsx
│   │   ├── Timeline.tsx
│   │   ├── TranscriptPanel.tsx
│   │   └── SegmentCard.tsx
│   └── ui/
│       ├── Button.tsx
│       ├── Progress.tsx
│       └── Toast.tsx
└── data/
    └── lecture-cleaner.db            # SQLite database
```

## Success Metrics

| Metric | Target |
|--------|--------|
| Classification accuracy | > 95% on test lectures |
| False positive rate (wrongly removed) | < 2% |
| Processing time (1hr lecture) | < 10 minutes |
| Resume reliability | 100% from any checkpoint |
| Page refresh survival | 100% |
