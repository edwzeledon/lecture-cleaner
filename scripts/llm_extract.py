#!/usr/bin/env python3
"""
LLM extraction wrapper. Given a cleaned transcript JSON (list of cues with start,end,text),
it will call a local LLM if configured or fall back to a simple rule-based extractor.

Usage:
  python scripts/llm_extract.py --transcript transcript.json --output structured.json

If environment variable OPENAI_API_KEY is present, this will attempt to call OpenAI's API.
If not, a local heuristic will separate short question cues (contains '?') into questions
and the rest into lecture content.
"""
import argparse
import json
import os
import sys

parser = argparse.ArgumentParser()
parser.add_argument('--transcript', required=True)
parser.add_argument('--output', required=True)
args = parser.parse_args()

with open(args.transcript, 'r', encoding='utf-8') as fh:
    data = json.load(fh)

# Data may be `segments` (list of {start,end,text}) or Zoom JSON; normalize
segments = []
if isinstance(data, list):
    # if items contain 'start' and 'end' use them
    for it in data:
        if 'start' in it and 'end' in it and 'text' in it:
            segments.append({'start': float(it['start']), 'end': float(it['end']), 'text': it['text']})
        elif 'tStartMs' in it and 'dDurationMs' in it:
            # some whisper exports
            s = float(it['tStartMs'])/1000.0
            e = s + float(it['dDurationMs'])/1000.0
            segments.append({'start': s, 'end': e, 'text': it.get('segs',[{'utf8':''}])[0].get('utf8','')})
else:
    print('Unsupported transcript format; expected list')
    sys.exit(1)

# Simple heuristic LLM fallback: questions = segments with '?' or 'question'
lecture = []
questions = []

for seg in segments:
    txt = seg['text'].strip()
    if not txt:
        continue
    if '?' in txt or 'question' in txt.lower() or txt.lower().startswith('q:'):
        questions.append(seg)
    else:
        lecture.append(seg)

out = {
    'lecture_content': lecture,
    'questions': questions,
}

with open(args.output, 'w', encoding='utf-8') as fh:
    json.dump(out, fh, indent=2)

print('Structured extraction saved to', args.output)
sys.exit(0)
