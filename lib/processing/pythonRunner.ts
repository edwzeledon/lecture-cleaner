// lib/processing/pythonRunner.ts
// Helper to run Python scripts for transcription and classification

import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs/promises';

/**
 * Configuration for Python execution
 */
export interface PythonConfig {
  pythonPath: string;
  scriptsDir: string;
  timeout: number;  // ms
}

const DEFAULT_CONFIG: PythonConfig = {
  pythonPath: process.env.PYTHON || 'python3',
  scriptsDir: path.join(process.cwd(), 'scripts'),
  timeout: 30 * 60 * 1000,  // 30 minutes
};

/**
 * Run a Python script and return when complete
 */
export async function runPythonScript(
  scriptName: string,
  args: string[],
  config: Partial<PythonConfig> = {},
  onProgress?: (progress: number, message: string) => void
): Promise<{ stdout: string; stderr: string }> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const scriptPath = path.join(cfg.scriptsDir, scriptName);

  // Verify script exists
  try {
    await fs.access(scriptPath);
  } catch {
    throw new Error(`Python script not found: ${scriptPath}`);
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(cfg.pythonPath, [scriptPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // Ensure Python can find local packages
        PYTHONUNBUFFERED: '1',
      },
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;
      
      // Try to parse progress from output
      const match = text.match(/(\d+)%|Processing batch (\d+)\/(\d+)/);
      if (match && onProgress) {
        if (match[1]) {
          onProgress(parseInt(match[1]), text.trim());
        } else if (match[2] && match[3]) {
          const progress = Math.round((parseInt(match[2]) / parseInt(match[3])) * 100);
          onProgress(progress, text.trim());
        }
      }
      
      console.log('[Python]', text.trim());
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      console.log('[Python:stderr]', text.trim());
    });

    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Python script timed out after ${cfg.timeout / 1000}s`));
    }, cfg.timeout);

    proc.on('close', (code) => {
      clearTimeout(timeout);
      
      if (code !== 0) {
        reject(new Error(`Python script exited with code ${code}: ${stderr}`));
        return;
      }

      resolve({ stdout, stderr });
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(new Error(`Failed to run Python script: ${err.message}`));
    });
  });
}

/**
 * Run Whisper transcription via Python script
 */
export async function runWhisperTranscription(
  inputPath: string,
  outputPath: string,
  onProgress?: (progress: number, message: string) => void
): Promise<void> {
  const args = ['--input', inputPath, '--output', outputPath];
  
  // Add model from env if specified
  const model = process.env.WHISPER_MODEL;
  if (model) {
    args.push('--model', model);
  }

  await runPythonScript('whisperx_infer.py', args, {}, onProgress);
  
  // Verify output was created
  try {
    await fs.access(outputPath);
  } catch {
    throw new Error('Transcription completed but output file not found');
  }
}

/**
 * Run Gemini classification via Python script
 */
export async function runGeminiClassification(
  inputPath: string,
  outputPath: string,
  onProgress?: (progress: number, message: string) => void
): Promise<void> {
  const args = ['--input', inputPath, '--output', outputPath];
  
  // Add batch size from env if specified
  const batchSize = process.env.GEMINI_BATCH_SIZE;
  if (batchSize) {
    args.push('--batch-size', batchSize);
  }

  await runPythonScript('gemini_classify.py', args, {
    // Classification can take longer due to rate limits
    timeout: 60 * 60 * 1000,  // 60 minutes
  }, onProgress);
  
  // Verify output was created
  try {
    await fs.access(outputPath);
  } catch {
    throw new Error('Classification completed but output file not found');
  }
}

/**
 * Check if Python and required packages are available
 */
export async function checkPythonEnvironment(): Promise<{
  python: boolean;
  whisper: boolean;
  gemini: boolean;
}> {
  const pythonPath = process.env.PYTHON || 'python3';
  
  const checkPackage = async (pkg: string): Promise<boolean> => {
    return new Promise((resolve) => {
      const proc = spawn(pythonPath, ['-c', `import ${pkg}`]);
      proc.on('close', (code) => resolve(code === 0));
      proc.on('error', () => resolve(false));
      setTimeout(() => {
        proc.kill();
        resolve(false);
      }, 5000);
    });
  };

  const python = await new Promise<boolean>((resolve) => {
    const proc = spawn(pythonPath, ['--version']);
    proc.on('close', (code) => resolve(code === 0));
    proc.on('error', () => resolve(false));
  });

  const whisper = await checkPackage('whisper');
  const gemini = await checkPackage('google.genai');  // New package name

  return { python, whisper, gemini };
}

/**
 * Check if Whisper is available for transcription
 */
export async function isWhisperAvailable(): Promise<boolean> {
  const { python, whisper } = await checkPythonEnvironment();
  return python && whisper;
}
