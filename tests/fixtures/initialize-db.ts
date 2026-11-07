import { initializeDatabase } from '../../lib/db/schema';

process.once('message', () => {
  process.send?.({ type: 'starting' });
  const started = performance.now();
  try {
    const db = initializeDatabase();
    db.close();
    process.send?.({ type: 'result', ok: true, elapsedMs: performance.now() - started });
    process.disconnect();
  } catch (error) {
    const failure = error as Error & { code?: string };
    process.send?.({ type: 'result', ok: false, code: failure.code,
      message: failure.message, elapsedMs: performance.now() - started });
    process.exitCode = 1;
    process.disconnect();
  }
});
process.send?.({ type: 'ready' });
