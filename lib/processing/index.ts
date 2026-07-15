// lib/processing/index.ts — TEMPORARY STUB, replaced by the v3 orchestrator in Task 9.

export class ProcessingOrchestrator {
  async startJob(..._args: unknown[]): Promise<string> {
    throw new Error('v3 pipeline not implemented yet');
  }
  async resumeJob(_jobId: string): Promise<void> {
    throw new Error('v3 pipeline not implemented yet');
  }
  async runVideoProcessing(_jobId: string): Promise<void> {
    throw new Error('v3 pipeline not implemented yet');
  }
}

export function getOrchestrator(): ProcessingOrchestrator {
  return new ProcessingOrchestrator();
}

// v2 compatibility for app/api/health — replaced in Task 10.
export async function isWhisperAvailable(): Promise<boolean> {
  return false;
}
