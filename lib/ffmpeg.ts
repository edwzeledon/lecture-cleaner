// lib/ffmpeg.ts
// FFmpeg wrapper for video processing

import { spawn } from 'child_process';

/**
 * Check if FFmpeg is installed and accessible
 */
export async function checkFFmpegInstalled(): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', ['-version']);
    const timer = setTimeout(() => {
      proc.kill();
      resolve(false);
    }, 2000);
    proc.on('error', () => { clearTimeout(timer); resolve(false); });
    proc.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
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
