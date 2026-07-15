// lib/ffmpeg.ts
// FFmpeg wrapper for video processing

import { spawn } from 'child_process';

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