// lib/ffmpeg.ts
// FFmpeg wrapper for video processing

import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { TimeRange } from './types';

/**
 * Check if FFmpeg is installed and accessible
 */
export async function checkFFmpegInstalled(): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', ['-version']);
    
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
    
    // Kill after 2 seconds if still running
    setTimeout(() => {
      proc.kill();
      resolve(false);
    }, 2000);
  });
}

/**
 * Get video duration in seconds
 */
export async function getVideoDuration(inputFile: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const args = [
      '-i', inputFile,
      '-f', 'null',
      '-'
    ];
    
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    proc.on('close', () => {
      // Parse duration from ffmpeg output
      // Format: "Duration: 00:45:30.50, start: 0.000000, bitrate: 1234 kb/s"
      const match = stderr.match(/Duration: (\d{2}):(\d{2}):(\d{2}\.\d{2})/);
      
      if (match) {
        const hours = parseInt(match[1]);
        const minutes = parseInt(match[2]);
        const seconds = parseFloat(match[3]);
        
        const totalSeconds = hours * 3600 + minutes * 60 + seconds;
        resolve(totalSeconds);
      } else {
        reject(new Error('Could not parse video duration'));
      }
    });
  });
}

/**
 * Cut and stitch video segments
 * Uses FFmpeg concat demuxer for lossless stitching
 */
export async function stitchVideoSegments(
  inputFile: string,
  segments: TimeRange[],
  outputFile: string,
  tempDir: string,
  onProgress?: (progress: number) => void
): Promise<void> {
  // Ensure temp directory exists
  await fs.mkdir(tempDir, { recursive: true });
  
  if (segments.length === 0) {
    throw new Error('No segments to stitch');
  }
  
  try {
    // Step 1: Cut individual segments
    const segmentFiles: string[] = [];
    
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const segmentFile = path.join(tempDir, `segment_${i}.mp4`);
      
      await cutSegment(inputFile, segment, segmentFile);
      segmentFiles.push(segmentFile);
      
      if (onProgress) {
        const progress = ((i + 1) / segments.length) * 90; // 90% for cutting
        onProgress(progress);
      }
    }
    
    // Step 2: Create concat file list
    const concatFile = path.join(tempDir, 'concat_list.txt');
    const concatContent = segmentFiles
      .map(file => `file '${file}'`)
      .join('\n');
    
    await fs.writeFile(concatFile, concatContent);
    
    // Step 3: Stitch segments together
    await concatSegments(concatFile, outputFile);
    
    if (onProgress) {
      onProgress(100);
    }
    
    // Step 4: Cleanup temp files
    await Promise.all(segmentFiles.map(file => fs.unlink(file).catch(() => {})));
    await fs.unlink(concatFile).catch(() => {});
  } catch (error) {
    // Cleanup on error
    await cleanupTempDir(tempDir);
    throw error;
  }
}

/**
 * Cut a single segment from video
 * Uses -c copy for lossless cutting
 */
async function cutSegment(
  inputFile: string,
  segment: TimeRange,
  outputFile: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const duration = segment.end - segment.start;
    
    const args = [
      '-i', inputFile,
      '-ss', segment.start.toString(),
      '-t', duration.toString(),
      '-c', 'copy', // Lossless stream copy
      '-avoid_negative_ts', '1',
      outputFile,
      '-y' // Overwrite output file
    ];
    
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg failed: ${stderr}`));
      }
    });
    
    proc.on('error', (err) => {
      reject(new Error(`FFmpeg spawn error: ${err.message}`));
    });
  });
}

/**
 * Concatenate segments using concat demuxer
 */
async function concatSegments(
  concatFile: string,
  outputFile: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-f', 'concat',
      '-safe', '0',
      '-i', concatFile,
      '-c', 'copy', // Lossless
      outputFile,
      '-y'
    ];
    
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg concat failed: ${stderr}`));
      }
    });
    
    proc.on('error', (err) => {
      reject(new Error(`FFmpeg spawn error: ${err.message}`));
    });
  });
}

/**
 * Cleanup temporary directory
 */
export async function cleanupTempDir(tempDir: string): Promise<void> {
  try {
    const files = await fs.readdir(tempDir);
    await Promise.all(
      files.map(file => fs.unlink(path.join(tempDir, file)).catch(() => {}))
    );
    await fs.rmdir(tempDir).catch(() => {});
  } catch (error) {
    // Silent fail - cleanup is best effort
    console.error('Cleanup error:', error);
  }
}

/**
 * Validate video file exists and is readable
 */
export async function validateVideoFile(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) {
      return false;
    }
    
    // Try to read video metadata
    await getVideoDuration(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract video metadata
 */
export interface VideoMetadata {
  duration: number; // seconds
  width?: number;
  height?: number;
  bitrate?: number; // kb/s
  codec?: string;
}

export async function getVideoMetadata(inputFile: string): Promise<VideoMetadata> {
  return new Promise((resolve, reject) => {
    const args = [
      '-i', inputFile,
      '-f', 'null',
      '-'
    ];
    
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    proc.on('close', () => {
      try {
        const metadata: VideoMetadata = {
          duration: 0,
        };
        
        // Parse duration
        const durationMatch = stderr.match(/Duration: (\d{2}):(\d{2}):(\d{2}\.\d{2})/);
        if (durationMatch) {
          const h = parseInt(durationMatch[1]);
          const m = parseInt(durationMatch[2]);
          const s = parseFloat(durationMatch[3]);
          metadata.duration = h * 3600 + m * 60 + s;
        }
        
        // Parse resolution
        const resolutionMatch = stderr.match(/(\d{3,4})x(\d{3,4})/);
        if (resolutionMatch) {
          metadata.width = parseInt(resolutionMatch[1]);
          metadata.height = parseInt(resolutionMatch[2]);
        }
        
        // Parse bitrate
        const bitrateMatch = stderr.match(/bitrate: (\d+) kb\/s/);
        if (bitrateMatch) {
          metadata.bitrate = parseInt(bitrateMatch[1]);
        }
        
        // Parse codec
        const codecMatch = stderr.match(/Video: ([a-zA-Z0-9]+)/);
        if (codecMatch) {
          metadata.codec = codecMatch[1];
        }
        
        resolve(metadata);
      } catch (error) {
        reject(new Error('Failed to parse video metadata'));
      }
    });
  });
}