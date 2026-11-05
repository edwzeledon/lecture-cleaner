import path from 'path';
import { outputsDir } from '@/lib/paths';
import type { Job } from '@/lib/types';

/** Old jobs may store either absolute filesystem paths or their original /outputs URLs. */
export function outputUrl(filePath: string): string {
  if (filePath.startsWith('/outputs/')) return filePath;
  return `/outputs/${path.relative(outputsDir(), filePath).split(path.sep).map(encodeURIComponent).join('/')}`;
}

export function outputPackageDir(job: Job): string {
  if (!job.outputPath) return path.join(outputsDir(), job.id);
  return job.outputPath.startsWith('/outputs/')
    ? path.dirname(path.join(outputsDir(), job.outputPath.slice('/outputs/'.length)))
    : path.dirname(job.outputPath);
}
