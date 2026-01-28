#!/usr/bin/env python3
"""
Transcription script using Whisper (OpenAI) or WhisperX.
Produces a normalized JSON transcript with timestamps.

Usage:
  python scripts/whisperx_infer.py --input /path/to/video.mp4 --output /path/to/out.json

Environment variables:
  WHISPER_MODEL - Whisper model size (default: base)
  HF_TOKEN - HuggingFace token for speaker diarization (optional)
"""
import argparse
import json
import os
import subprocess
import sys
import warnings

warnings.filterwarnings("ignore")

# PyTorch 2.6+ compatibility
os.environ.setdefault('PYTORCH_ENABLE_MPS_FALLBACK', '1')

parser = argparse.ArgumentParser()
parser.add_argument('--input', required=True, help='Input video/audio file')
parser.add_argument('--output', required=True, help='Output JSON file')
parser.add_argument('--model', default=os.environ.get('WHISPER_MODEL', 'base'), help='Whisper model size')
parser.add_argument('--format', choices=['json', 'srt'], default='json')
args = parser.parse_args()

input_path = args.input
output_path = args.output
model_size = args.model
out_dir = os.path.dirname(output_path)

if out_dir and not os.path.exists(out_dir):
    os.makedirs(out_dir, exist_ok=True)


def normalize_segments(segments: list) -> list:
    """Convert segments to normalized format for the pipeline."""
    normalized = []
    for i, seg in enumerate(segments):
        normalized.append({
            "id": f"seg_{i}",
            "start": float(seg.get('start', 0)),
            "end": float(seg.get('end', 0)),
            "text": seg.get('text', '').strip(),
            "speaker": seg.get('speaker', 'Unknown'),
        })
    return normalized


def run_whisperx_cli():
    """Try WhisperX CLI if available."""
    try:
        cmd = ['whisperx', input_path, '--model', model_size, '--output_format', 'json', '--output_dir', out_dir]
        print('Running whisperx CLI:', ' '.join(cmd))
        subprocess.check_call(cmd)
        
        # Find and process output
        for f in os.listdir(out_dir):
            if f.endswith('.json') and not f.startswith('transcript'):
                candidate = os.path.join(out_dir, f)
                with open(candidate, 'r', encoding='utf-8') as fh:
                    data = json.load(fh)
                
                segments = normalize_segments(data.get('segments', []))
                with open(output_path, 'w', encoding='utf-8') as outfh:
                    json.dump({"segments": segments, "method": "whisperx_cli"}, outfh, indent=2)
                return True
    except FileNotFoundError:
        print('whisperx CLI not found')
    except Exception as e:
        print(f'whisperx CLI failed: {e}')
    return False


def run_whisper_python():
    """Use OpenAI Whisper Python package."""
    try:
        import whisper
        print(f'Loading Whisper model ({model_size})...')
        model = whisper.load_model(model_size)
        
        print('Transcribing...')
        result = model.transcribe(input_path, verbose=False)
        
        raw_segments = result.get('segments', [])
        segments = normalize_segments(raw_segments)
        
        output_data = {
            "segments": segments,
            "language": result.get('language', 'unknown'),
            "method": "whisper_python",
            "model": model_size,
        }
        
        if args.format == 'json':
            with open(output_path, 'w', encoding='utf-8') as outfh:
                json.dump(output_data, outfh, indent=2)
        else:
            # Write SRT format
            def fmt_time(t):
                ms = int((t - int(t)) * 1000)
                s = int(t)
                return f"{s // 3600:02d}:{(s % 3600) // 60:02d}:{s % 60:02d},{ms:03d}"
            
            with open(output_path, 'w', encoding='utf-8') as outfh:
                for i, seg in enumerate(segments, start=1):
                    outfh.write(f"{i}\n")
                    outfh.write(f"{fmt_time(seg['start'])} --> {fmt_time(seg['end'])}\n")
                    outfh.write(f"{seg['text']}\n\n")
        
        print(f'✓ Transcription complete: {len(segments)} segments')
        return True
    except ImportError:
        print('OpenAI Whisper not installed')
    except Exception as e:
        print(f'Whisper transcription failed: {e}')
        import traceback
        traceback.print_exc()
    return False


def run_whisperx_python():
    """Use WhisperX Python library for word-level alignment."""
    try:
        import torch
        import whisperx
        
        device = "cuda" if torch.cuda.is_available() else "cpu"
        compute_type = "float16" if device == "cuda" else "int8"
        print(f'Device: {device}, Compute type: {compute_type}')
        
        print(f'Loading WhisperX model ({model_size})...')
        model = whisperx.load_model(model_size, device, compute_type=compute_type)
        
        print('Loading audio...')
        audio = whisperx.load_audio(input_path)
        
        print('Transcribing...')
        result = model.transcribe(audio, batch_size=16)
        
        # Align for word-level timestamps
        print('Aligning...')
        model_a, metadata = whisperx.load_align_model(
            language_code=result["language"],
            device=device
        )
        result = whisperx.align(
            result["segments"],
            model_a,
            metadata,
            audio,
            device,
            return_char_alignments=False
        )
        
        # Optional: speaker diarization
        hf_token = os.environ.get('HF_TOKEN')
        if hf_token:
            try:
                print('Running speaker diarization...')
                diarize_model = whisperx.DiarizationPipeline(use_auth_token=hf_token, device=device)
                diarize_segments = diarize_model(audio)
                result = whisperx.assign_word_speakers(diarize_segments, result)
            except Exception as e:
                print(f'Speaker diarization failed: {e}')
        
        segments = normalize_segments(result.get('segments', []))
        
        output_data = {
            "segments": segments,
            "language": result.get('language', 'unknown'),
            "method": "whisperx_python",
            "model": model_size,
        }
        
        with open(output_path, 'w', encoding='utf-8') as outfh:
            json.dump(output_data, outfh, indent=2)
        
        print(f'✓ Transcription complete: {len(segments)} segments')
        return True
    except ImportError:
        print('WhisperX not installed')
    except Exception as e:
        print(f'WhisperX transcription failed: {e}')
    return False


# Try methods in order of preference
print(f'Input: {input_path}')
print(f'Output: {output_path}')
print(f'Model: {model_size}')
print('-' * 50)

success = run_whisperx_cli()
if not success:
    success = run_whisper_python()
if not success:
    success = run_whisperx_python()

if not success:
    print('\nERROR: No working transcription method available!')
    print('Install one of:')
    print('  pip install openai-whisper')
    print('  pip install whisperx')
    sys.exit(2)

print(f'\n✓ Transcript written to: {output_path}')
sys.exit(0)
