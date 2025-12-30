// lib/jobStore.ts
// Shared job state management
// In production, replace with Redis or database

import { ProcessingJob } from './types';

/**
 * In-memory job storage
 * IMPORTANT: This is cleared on server restart
 * Production should use Redis or a database
 */
class JobStore {
  private jobs = new Map<string, ProcessingJob>();
  
  set(jobId: string, job: ProcessingJob): void {
    this.jobs.set(jobId, job);
  }
  
  get(jobId: string): ProcessingJob | undefined {
    return this.jobs.get(jobId);
  }
  
  getAll(): ProcessingJob[] {
    return Array.from(this.jobs.values());
  }
  
  delete(jobId: string): boolean {
    return this.jobs.delete(jobId);
  }
  
  has(jobId: string): boolean {
    return this.jobs.has(jobId);
  }
  
  /**
   * Cleanup old jobs (older than 24 hours)
   */
  cleanupOld(): void {
    const cutoff = new Date();
    cutoff.setHours(cutoff.getHours() - 24);
    
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.createdAt < cutoff) {
        this.jobs.delete(jobId);
      }
    }
  }
}

// Singleton instance
export const jobStore = new JobStore();

// Periodic cleanup (run every hour)
if (typeof global !== 'undefined') {
  setInterval(() => {
    jobStore.cleanupOld();
  }, 60 * 60 * 1000);
}