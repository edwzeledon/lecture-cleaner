#!/usr/bin/env python3
"""
Simple wrapper to call WhisperX (if available) or fallback to whisper.
Produces a JSON transcript file (list of cues) or SRT file at the specified output path.

Usage:
  python scripts/whisperx_infer.py --input /path/to/video.mp4 --output /path/to/out.json

This script prefers `whisperx` if on PATH; otherwise tries `whisper` Python package.
"""
import argparse
import json
import os
import subprocess
import sys

parser = argparse.ArgumentParser()
parser.add_argument('--input', required=True)
parser.add_argument('--output', required=True)
parser.add_argument('--format', choices=['json','srt'], default='json')
args = parser.parse_args()

input_path = args.input
output_path = args.output
out_dir = os.path.dirname(output_path)
if not os.path.exists(out_dir):
    os.makedirs(out_dir, exist_ok=True)

# Try whisperx CLI
def run_whisperx():
    try:
        cmd = ['whisperx', input_path, '--output_format', 'json', '--output_dir', out_dir]
        print('Running whisperx:', ' '.join(cmd))
        subprocess.check_call(cmd)
        # whisperx outputs a file in out_dir; try to find a json file
        for root, dirs, files in os.walk(out_dir):
            for f in files:
                if f.endswith('.json'):
                    candidate = os.path.join(root, f)
                    with open(candidate, 'r', encoding='utf-8') as fh:
                        data = json.load(fh)
                    with open(output_path, 'w', encoding='utf-8') as outfh:
                        json.dump(data, outfh)
                    return True
    except Exception as e:
        print('whisperx failed:', e)
    return False

# Fallback to whisper (python package) if installed
def run_whisper_python():
    try:
        import whisper
        model = whisper.load_model('small')
        print('Running whisper (python) infer...')
        result = model.transcribe(input_path)
        # result contains 'segments' list with start/end/text
        segments = result.get('segments', [])
        if args.format == 'json':
            with open(output_path, 'w', encoding='utf-8') as outfh:
                json.dump(segments, outfh)
        else:
            # write srt
            from datetime import timedelta
            def fmt(t):
                ms = int((t - int(t))*1000)
                s = int(t)
                return f"{s//3600:02d}:{(s%3600)//60:02d}:{s%60:02d},{ms:03d}"
            with open(output_path, 'w', encoding='utf-8') as outfh:
                for i, seg in enumerate(segments, start=1):
                    outfh.write(str(i) + '\n')
                    outfh.write(f"{fmt(seg['start'])} --> {fmt(seg['end'])}\n")
                    outfh.write(seg['text'].strip() + '\n\n')
        return True
    except Exception as e:
        print('whisper python fallback failed:', e)
    return False

ok = run_whisperx()
if not ok:
    ok = run_whisper_python()

if not ok:
    print('No working whisper/whisperx found. Please install whisperx or whisper Python package.')
    sys.exit(2)

print('Transcript written to', output_path)
sys.exit(0)
