# LectureCleaner v2 - Setup Guide

## Overview

LectureCleaner v2 is a production-ready local-first application that intelligently processes lecture recordings to remove student questions and tangents, preserving only core instructional content.

## What's New in v2

- **Persistent Job Tracking**: SQLite database survives restarts
- **Gemini-First Classification**: AI-powered intelligent content detection
- **Human-in-the-Loop Review**: Preview and adjust before export
- **Resumable Processing**: Pick up where you left off
- **Error Recovery**: Graceful degradation and retry logic

## Prerequisites

### Required
- **Node.js 18+**
- **FFmpeg** - For video processing
- **Python 3.8+** - For transcription

### Optional (but recommended)
- **Gemini API Key** - For intelligent classification
- **WhisperX** - For high-quality transcription

## Installation

### 1. Install System Dependencies

```bash
# macOS
brew install ffmpeg python3

# Ubuntu/Debian
sudo apt update && sudo apt install ffmpeg python3 python3-pip

# Windows (using Chocolatey)
choco install ffmpeg python
```

### 2. Install WhisperX (Optional but Recommended)

```bash
pip install whisperx

# Or use basic whisper
pip install openai-whisper
```

### 3. Install Node Dependencies

```bash
cd lecture-cleaner
npm install
```

### 4. Configure Environment

```bash
# Copy example config
cp .env.example .env.local

# Edit with your Gemini API key
# Get one at: https://aistudio.google.com/apikey
```

### 5. Start the Application

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000)

## Configuration

### Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GOOGLE_API_KEY` | Yes* | - | Gemini API key for classification |
| `WHISPERX_MODEL` | No | base | WhisperX model size |
| `GEMINI_MODEL` | No | gemini-1.5-flash | Gemini model to use |
| `CONFIDENCE_THRESHOLD` | No | 0.6 | Flag segments below this |
| `PYTHON` | No | python3 | Python executable path |

*Gemini API key is required for AI classification. Without it, the system falls back to rule-based heuristics.

## Usage

### 1. Upload Your Lecture

- Drag and drop a video file (MP4 recommended)
- Optionally provide lecture context (course name, topic)
- Optionally upload a transcript (VTT, SRT, or JSON)

### 2. Wait for Processing

- Transcription (if no transcript provided)
- AI classification of segments
- Progress is saved - you can close the browser

### 3. Review Classifications

- Green segments = Lecture (kept)
- Red segments = Questions (removed)
- Amber segments = Tangents (removed)
- Click any segment to preview in video
- Toggle inclusion or reclassify as needed

### 4. Export

- Click "Export Videos" when satisfied
- Download clean lecture and optional questions video

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/jobs` | GET | List all jobs |
| `/api/jobs` | POST | Create new job |
| `/api/jobs/[id]` | GET | Get job details |
| `/api/jobs/[id]` | PATCH | Update job |
| `/api/jobs/[id]` | DELETE | Delete job |
| `/api/jobs/[id]/segments` | GET | Get segments |
| `/api/jobs/[id]/segments` | PATCH | Update segments |
| `/api/jobs/[id]/review` | POST | Submit review |
| `/api/jobs/[id]/export` | POST | Trigger export |
| `/api/health` | GET | System health check |

## Processing Stages

1. **UPLOADED** - Files received
2. **TRANSCRIBING** - Running WhisperX
3. **TRANSCRIPT_READY** - Transcript available
4. **CLASSIFYING_GEMINI** - AI analyzing content
5. **REVIEW_READY** - Awaiting user review
6. **VIDEO_PROCESSING** - FFmpeg cutting/stitching
7. **COMPLETED** - Videos ready
8. **FAILED** - Error occurred

## Troubleshooting

### "WhisperX not installed"
Install WhisperX or basic whisper:
```bash
pip install whisperx
# or
pip install openai-whisper
```

### "Gemini unavailable"
- Check your API key in `.env.local`
- Verify quota at [Google AI Studio](https://aistudio.google.com/)
- System will fall back to rule-based classification

### "FFmpeg error"
Ensure FFmpeg is installed and in PATH:
```bash
ffmpeg -version
```

### "Database locked"
The SQLite database is stored in `data/lecture-cleaner.db`. To reset:
```bash
npm run db:reset
```

## Architecture

```
lecture-cleaner/
├── app/
│   ├── api/
│   │   ├── jobs/         # Job CRUD
│   │   └── health/       # Health check
│   ├── review/[id]/      # Review UI
│   └── page.tsx          # Upload UI
├── components/
│   └── review/           # Review components
├── lib/
│   ├── db/               # SQLite persistence
│   ├── gemini/           # AI classification
│   └── processing/       # Pipeline orchestration
├── data/
│   └── lecture-cleaner.db
└── docs/
    └── ARCHITECTURE.md   # Detailed architecture
```

## Development

### Reset Database
```bash
rm -f data/lecture-cleaner.db
npm run dev
```

### Check System Health
```bash
curl http://localhost:3000/api/health
```

### View Logs
Processing logs appear in the terminal running `npm run dev`.

## License

MIT
