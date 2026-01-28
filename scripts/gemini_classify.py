#!/usr/bin/env python3
"""
Gemini classification script for lecture transcripts.
Takes transcript JSON and outputs classified segments.

Usage:
  python scripts/gemini_classify.py --input transcript.json --output classified.json

Environment variables:
  GOOGLE_API_KEY - Gemini API key (required)
  GEMINI_MODEL - Model name (default: gemini-2.5-flash)
"""

import argparse
import json
import os
import sys
import time

# Load API key from .env.local if present
def load_env():
    """Load environment variables from .env.local file."""
    for env_file in ['.env.local', '.env']:
        env_path = os.path.join(os.path.dirname(__file__), '..', env_file)
        if os.path.exists(env_path):
            with open(env_path) as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith('#') and '=' in line:
                        key, value = line.split('=', 1)
                        os.environ.setdefault(key.strip(), value.strip())
            break

load_env()

CLASSIFICATION_PROMPT = """You are an expert at analyzing lecture transcripts to identify different types of content.

Your task is to classify each segment of this lecture transcript into one of these categories:

1. **lecture** - Core instructional content from the professor/instructor
   - Teaching concepts, explanations, examples
   - Rhetorical questions asked BY the instructor (not expecting real answers)
   - Answers to student questions that contain teaching content

2. **student_question** - Actual student participation
   - Real questions asked BY students (not rhetorical)
   - Student answers to instructor questions
   - Student comments or discussions
   - IMPORTANT: These are segments where a STUDENT is speaking, not the instructor

3. **tangent** - Off-topic digressions
   - Personal anecdotes not related to the lesson
   - Extended jokes or stories
   - Administrative announcements

4. **filler** - Low-value content
   - Extended "um", "uh", silence
   - Repetitive false starts
   - Technical difficulties discussion

CRITICAL RULES:
- When the instructor asks "Does anyone know...?" or "What is...?" and then ANSWERS THEMSELVES, that's lecture (rhetorical)
- When a student RESPONDS to such questions, that's student_question
- Look for cues like "Yeah", "Sure", "Say again" which often precede student responses
- Short segments after instructor questions that seem like different speaker = likely student_question

Return a JSON object with this format:
{
  "classifications": [
    {
      "segment_index": 0,
      "classification": "lecture",
      "confidence": 0.95,
      "reason": "Instructor greeting and introduction"
    },
    ...
  ]
}


TRANSCRIPT SEGMENTS:
"""


def classify_transcript(segments: list, api_key: str, max_retries: int = 5) -> dict:
    """Classify ALL segments in a single request to Gemini."""
    
    try:
        from google import genai
        from google.genai import types
    except ImportError:
        print("ERROR: google-genai not installed")
        print("Install with: pip install google-genai")
        sys.exit(1)
    
    client = genai.Client(api_key=api_key)
    model_name = os.environ.get('GEMINI_MODEL', 'gemini-2.5-flash')
    print(f"Using model: {model_name}")
    
    # Format ALL segments for the prompt
    segments_text = ""
    for i, seg in enumerate(segments):
        segments_text += f"\n[{i}] [{seg['start']:.1f}s - {seg['end']:.1f}s] {seg['text']}"
    
    full_prompt = CLASSIFICATION_PROMPT + segments_text
    print(f"Sending {len(segments)} segments to Gemini...")
    print(f"Prompt length: {len(full_prompt):,} characters")
    
    for attempt in range(max_retries):
        try:
            response = client.models.generate_content(
                model=model_name,
                contents=full_prompt,
                config=types.GenerateContentConfig(
                    temperature=0.1,
                    response_mime_type="application/json"
                )
            )
            
            result = json.loads(response.text)
            classifications = result.get('classifications', [])
            print(f"✓ Received {len(classifications)} classifications")
            return {"classifications": classifications}
            
        except json.JSONDecodeError as e:
            print(f"  Warning: Invalid JSON response, retrying... ({e})")
            time.sleep(2)
            
        except Exception as e:
            error_str = str(e)
            if "429" in error_str or "ResourceExhausted" in error_str or "quota" in error_str.lower():
                wait_time = 30 * (attempt + 1)
                print(f"  Rate limited. Waiting {wait_time}s before retry {attempt + 1}/{max_retries}...")
                time.sleep(wait_time)
            else:
                print(f"  Error: {e}")
                if attempt < max_retries - 1:
                    time.sleep(5)
                else:
                    raise
    
    print("ERROR: Max retries exceeded")
    return {"classifications": []}


def build_classified_segments(segments: list, classifications: list) -> list:
    """Combine original segments with classifications."""
    
    # Index classifications by segment_index
    class_map = {}
    for c in classifications:
        idx = c.get('segment_index')
        if idx is not None:
            class_map[idx] = c
    
    result = []
    for i, seg in enumerate(segments):
        classification = class_map.get(i, {
            'classification': 'lecture',
            'confidence': 0.5,
            'reason': 'Default classification'
        })
        
        result.append({
            "id": seg.get('id', f'seg_{i}'),
            "start": seg['start'],
            "end": seg['end'],
            "text": seg['text'],
            "speaker": seg.get('speaker', 'Unknown'),
            "classification": classification.get('classification', 'lecture'),
            "confidence": classification.get('confidence', 0.5),
            "reason": classification.get('reason', ''),
            "includedInOutput": classification.get('classification', 'lecture') == 'lecture',
        })
    
    return result


def main():
    parser = argparse.ArgumentParser(description='Classify lecture transcript segments using Gemini')
    parser.add_argument('--input', required=True, help='Input transcript JSON file')
    parser.add_argument('--output', required=True, help='Output classified JSON file')
    parser.add_argument('--verbose', '-v', action='store_true', help='Verbose output')
    args = parser.parse_args()
    
    api_key = os.environ.get('GOOGLE_API_KEY')
    if not api_key or api_key == 'your_gemini_api_key_here':
        print("ERROR: GOOGLE_API_KEY not set")
        print("Set it in .env.local or as environment variable")
        sys.exit(1)
    
    # Load transcript
    print(f"Loading transcript: {args.input}")
    with open(args.input) as f:
        data = json.load(f)
    
    segments = data.get('segments', [])
    if not segments:
        print("ERROR: No segments found in transcript")
        sys.exit(1)
    
    print(f"Total segments: {len(segments)}")
    print("-" * 50)
    
    # Classify - sends ALL segments in one request
    print("Starting classification...")
    result = classify_transcript(segments, api_key)
    classifications = result.get('classifications', [])
    
    # Build output
    classified_segments = build_classified_segments(segments, classifications)
    
    # Statistics
    stats = {'lecture': 0, 'student_question': 0, 'tangent': 0, 'filler': 0}
    for seg in classified_segments:
        cls = seg['classification']
        if cls in stats:
            stats[cls] += 1
    
    output_data = {
        "segments": classified_segments,
        "stats": stats,
        "total_segments": len(segments),
        "classified_segments": len(classifications),
    }
    
    # Save
    with open(args.output, 'w') as f:
        json.dump(output_data, f, indent=2)
    
    print("-" * 50)
    print("CLASSIFICATION COMPLETE")
    print(f"  Lecture:           {stats['lecture']} segments")
    print(f"  Student Questions: {stats['student_question']} segments")
    print(f"  Tangents:          {stats['tangent']} segments")
    print(f"  Filler:            {stats['filler']} segments")
    print(f"\nOutput saved to: {args.output}")


if __name__ == "__main__":
    main()
