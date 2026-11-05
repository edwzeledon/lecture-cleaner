import { loadEnvConfig } from '@next/env';
import { closeDatabase } from '../lib/db/client';
import { ProcessingOrchestrator } from '../lib/processing/orchestrator';
import { createLectureQueue } from '../lib/queue/queue';
import { createLectureWorker } from '../lib/queue/worker';

async function main(): Promise<void> {
  // Match Next's local environment loading without importing a server route.
  loadEnvConfig(process.cwd());
  const queue = createLectureQueue();
  const orchestrator = new ProcessingOrchestrator();
  const starting = createLectureWorker({ queue, processor: run => orchestrator.processRun(run) });
  let closing: Promise<void> | undefined;
  const shutdown = () => closing ??= (async () => {
    try {
      const runtime = await starting;
      await runtime.close();
    } finally {
      // Worker.close has settled active work and its Redis connections first.
      try { await queue.close(); }
      finally { closeDatabase(); }
    }
  })();
  const onSignal = () => {
    void shutdown().catch(error => { console.error('[worker] shutdown failed:', error); process.exitCode = 1; });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    await starting;
    console.log('[worker] ready; concurrency=1');
  } catch (error) {
    try { await shutdown(); } catch { /* Report the original startup failure. */ }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    throw error;
  }
}

void main().catch(error => { console.error('[worker] startup failed:', error); process.exitCode = 1; });
