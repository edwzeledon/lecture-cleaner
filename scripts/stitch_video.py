#!/usr/bin/env python3
"""
Video stitching script based on classified transcript.
Takes a classified JSON and creates clean lecture + questions videos.

Usage:
  python scripts/stitch_video.py --video <video.mp4> --classified <classified.json> --output-dir <output>
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def get_time_ranges(classified_data: dict, classification: str) -> list:
    """Extract time ranges for a specific classification."""
    segments = classified_data.get('segments', [])
    classifications = classified_data.get('classifications', [])
    
    # Build a map of segment_index -> classification
    class_map = {}
    for c in classifications:
        idx = c.get('segment_index')
        if idx is not None:
            class_map[idx] = c.get('classification', 'lecture')
    
    ranges = []
    for i, seg in enumerate(segments):
        seg_class = class_map.get(i, 'lecture')  # Default to lecture
        if seg_class == classification:
            ranges.append({
                'start': seg['start'],
                'end': seg['end'],
                'text': seg.get('text', '')[:50]
            })
    
    return ranges


def merge_adjacent_ranges(ranges: list, gap_threshold: float = 0.5) -> list:
    """Merge adjacent time ranges with small gaps."""
    if not ranges:
        return []
    
    # Sort by start time
    sorted_ranges = sorted(ranges, key=lambda x: x['start'])
    merged = [sorted_ranges[0].copy()]
    
    for r in sorted_ranges[1:]:
        last = merged[-1]
        # If this range starts close to where the last one ended, merge them
        if r['start'] <= last['end'] + gap_threshold:
            last['end'] = max(last['end'], r['end'])
        else:
            merged.append(r.copy())
    
    return merged


def cut_segment(input_file: str, start: float, end: float, output_file: str) -> bool:
    """Cut a single segment from video using FFmpeg."""
    duration = end - start
    
    cmd = [
        'ffmpeg',
        '-i', input_file,
        '-ss', str(start),
        '-t', str(duration),
        '-c', 'copy',  # Lossless copy
        '-avoid_negative_ts', '1',
        output_file,
        '-y'  # Overwrite
    ]
    
    try:
        result = subprocess.run(cmd, capture_output=True, text=True)
        return result.returncode == 0
    except Exception as e:
        print(f"  Error cutting segment: {e}")
        return False


def concat_segments(segment_files: list, output_file: str, temp_dir: str) -> bool:
    """Concatenate multiple segment files into one."""
    # Create concat file list
    concat_file = os.path.join(temp_dir, 'concat_list.txt')
    with open(concat_file, 'w') as f:
        for seg_file in segment_files:
            f.write(f"file '{seg_file}'\n")
    
    cmd = [
        'ffmpeg',
        '-f', 'concat',
        '-safe', '0',
        '-i', concat_file,
        '-c', 'copy',  # Lossless
        output_file,
        '-y'
    ]
    
    try:
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            print(f"  FFmpeg concat error: {result.stderr[:500]}")
        return result.returncode == 0
    except Exception as e:
        print(f"  Error concatenating: {e}")
        return False


def stitch_video(input_file: str, ranges: list, output_file: str, label: str) -> bool:
    """Cut and stitch video segments for given time ranges."""
    if not ranges:
        print(f"  No {label} segments to process")
        return False
    
    print(f"\n  Processing {len(ranges)} {label} segments...")
    
    # Create temp directory
    temp_dir = tempfile.mkdtemp(prefix=f'stitch_{label}_')
    segment_files = []
    
    try:
        # Cut each segment
        for i, r in enumerate(ranges):
            seg_file = os.path.join(temp_dir, f'segment_{i:04d}.mp4')
            print(f"    [{i+1}/{len(ranges)}] {r['start']:.1f}s - {r['end']:.1f}s ({r['end']-r['start']:.1f}s)")
            
            if cut_segment(input_file, r['start'], r['end'], seg_file):
                segment_files.append(seg_file)
            else:
                print(f"      WARNING: Failed to cut segment {i}")
        
        if not segment_files:
            print(f"  ERROR: No segments were successfully cut")
            return False
        
        # Concatenate
        print(f"\n  Concatenating {len(segment_files)} segments...")
        success = concat_segments(segment_files, output_file, temp_dir)
        
        if success:
            # Get output file size
            size_mb = os.path.getsize(output_file) / (1024 * 1024)
            print(f"  ✓ Created: {output_file} ({size_mb:.1f} MB)")
        
        return success
        
    finally:
        # Cleanup
        for f in segment_files:
            try:
                os.unlink(f)
            except:
                pass
        try:
            concat_file = os.path.join(temp_dir, 'concat_list.txt')
            if os.path.exists(concat_file):
                os.unlink(concat_file)
            os.rmdir(temp_dir)
        except:
            pass


def format_duration(seconds: float) -> str:
    """Format seconds as HH:MM:SS."""
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    if hours > 0:
        return f"{hours}:{minutes:02d}:{secs:02d}"
    return f"{minutes}:{secs:02d}"


def main():
    parser = argparse.ArgumentParser(description='Stitch video based on classification')
    parser.add_argument('--video', required=True, help='Input video file')
    parser.add_argument('--classified', required=True, help='Classified JSON file')
    parser.add_argument('--output-dir', default='.', help='Output directory')
    parser.add_argument('--merge-gap', type=float, default=0.5, help='Gap threshold for merging adjacent segments (seconds)')
    args = parser.parse_args()
    
    # Validate inputs
    if not os.path.exists(args.video):
        print(f"ERROR: Video file not found: {args.video}")
        sys.exit(1)
    
    if not os.path.exists(args.classified):
        print(f"ERROR: Classified JSON not found: {args.classified}")
        sys.exit(1)
    
    # Check FFmpeg
    try:
        subprocess.run(['ffmpeg', '-version'], capture_output=True, check=True)
    except:
        print("ERROR: FFmpeg not found. Please install FFmpeg.")
        sys.exit(1)
    
    # Load classified data
    print(f"Loading: {args.classified}")
    with open(args.classified) as f:
        data = json.load(f)
    
    # Print summary
    summary = data.get('summary', {})
    print(f"\nClassification Summary:")
    print(f"  Lecture:           {summary.get('lecture', 0)} segments")
    print(f"  Student Questions: {summary.get('student_question', 0)} segments")
    print(f"  Tangents:          {summary.get('tangent', 0)} segments")
    print(f"  Filler:            {summary.get('filler', 0)} segments")
    
    # Create output directory
    os.makedirs(args.output_dir, exist_ok=True)
    
    # Get video filename without extension for output naming
    video_name = Path(args.video).stem
    
    # Process LECTURE segments (clean lecture video)
    print("\n" + "="*60)
    print("CREATING CLEAN LECTURE VIDEO")
    print("="*60)
    
    lecture_ranges = get_time_ranges(data, 'lecture')
    lecture_merged = merge_adjacent_ranges(lecture_ranges, args.merge_gap)
    
    total_lecture_duration = sum(r['end'] - r['start'] for r in lecture_merged)
    print(f"  Lecture segments: {len(lecture_ranges)} -> {len(lecture_merged)} (after merge)")
    print(f"  Total duration: {format_duration(total_lecture_duration)}")
    
    lecture_output = os.path.join(args.output_dir, f"{video_name}_clean_lecture.mp4")
    stitch_video(args.video, lecture_merged, lecture_output, "lecture")
    
    # Process STUDENT_QUESTION segments
    print("\n" + "="*60)
    print("CREATING STUDENT QUESTIONS VIDEO")
    print("="*60)
    
    question_ranges = get_time_ranges(data, 'student_question')
    question_merged = merge_adjacent_ranges(question_ranges, args.merge_gap)
    
    if question_merged:
        total_question_duration = sum(r['end'] - r['start'] for r in question_merged)
        print(f"  Question segments: {len(question_ranges)} -> {len(question_merged)} (after merge)")
        print(f"  Total duration: {format_duration(total_question_duration)}")
        
        question_output = os.path.join(args.output_dir, f"{video_name}_questions.mp4")
        stitch_video(args.video, question_merged, question_output, "questions")
    else:
        print("  No student question segments found")
    
    # Process TANGENT segments (optional)
    tangent_ranges = get_time_ranges(data, 'tangent')
    if tangent_ranges:
        print("\n" + "="*60)
        print("CREATING TANGENTS VIDEO")
        print("="*60)
        
        tangent_merged = merge_adjacent_ranges(tangent_ranges, args.merge_gap)
        total_tangent_duration = sum(r['end'] - r['start'] for r in tangent_merged)
        print(f"  Tangent segments: {len(tangent_ranges)} -> {len(tangent_merged)} (after merge)")
        print(f"  Total duration: {format_duration(total_tangent_duration)}")
        
        tangent_output = os.path.join(args.output_dir, f"{video_name}_tangents.mp4")
        stitch_video(args.video, tangent_merged, tangent_output, "tangents")
    
    print("\n" + "="*60)
    print("COMPLETE!")
    print("="*60)


if __name__ == "__main__":
    main()
