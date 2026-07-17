import path from 'path';

/** Job working files root (env-overridable for tests). */
export function jobsDataDir(): string {
  return process.env.JOBS_DATA_DIR || path.join(process.cwd(), 'data', 'jobs');
}

/** Public outputs root (env-overridable for tests). */
export function outputsDir(): string {
  return process.env.OUTPUTS_DIR || path.join(process.cwd(), 'public', 'outputs');
}
