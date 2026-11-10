import { loadEnvConfig } from '@next/env';
import { closeDatabase } from '../lib/db/client';
import { createCommandHost, createLauncherCommandHost } from '../lib/processing/command-host';
import { safeDiagnostic, writeDiagnostic } from '../lib/processing/diagnostics';
import { ConfigurationError, ShutdownError } from '../lib/processing/errors';
import { createOperationContext } from '../lib/processing/operation';
import { ProcessingOrchestrator } from '../lib/processing/orchestrator';
import { createLectureQueue } from '../lib/queue/queue';
import { createLectureWorker, type WorkerRuntime } from '../lib/queue/worker';

async function main(): Promise<void> {
  loadEnvConfig(process.cwd(), true);
  // A worker owns its original process IPC registration channel, never a web descriptor.
  delete process.env.LECTURE_LOCAL_WEB_BRIDGE;
  const controlled = process.env.LECTURE_WORKER_START_PAUSED === '1';
  const adapter = process.env.LECTURE_TEST_ADAPTER;
  if (adapter !== undefined && (process.env.NODE_ENV !== 'test' || adapter !== 'frozen')) {
    throw new ConfigurationError('Unsupported worker adapter.');
  }
  const startupStop = new AbortController();
  const context = createOperationContext({ signal: startupStop.signal });
  const limit = context.limits.shutdown;
  const diagnose = (error: unknown) => writeDiagnostic('worker', safeDiagnostic(error));
  let queue: ReturnType<typeof createLectureQueue> | undefined;
  let creating: Promise<WorkerRuntime> | undefined, runtime: WorkerRuntime | undefined;
  let closing: Promise<void> | undefined, ready = false, deadline = Infinity;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const commandHost = (controlled ? createLauncherCommandHost : createCommandHost)({
    onCleanupUncertain() {
      writeDiagnostic('worker', {code:'cleanup-uncertain', message:''});
      shutdown();
    },
  });
  function notify(type: 'worker-ready' | 'worker-stopped') {
    if (!controlled || !process.connected || !process.send) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      process.send!({ type, protocol: 1 }, undefined, undefined, error => error ? reject(error) : resolve());
    });
  }
  function force() {
    void (runtime?.forceClose() ?? commandHost.forceStop()).catch(diagnose);
    void queue?.disconnect().catch(diagnose);
    // Neither forceStop nor closing Redis constitutes cleanup evidence. The parent's
    // watchdog and guard parent-loss behavior remain independent of these promises.
    process.exit(1);
  }
  function armWatchdog(until: number) {
    if (until >= deadline) return;
    deadline = until;
    clearTimeout(watchdog);
    watchdog = setTimeout(force, Math.max(0, Math.ceil(deadline - performance.now())));
  }
  function shutdown(budgetMs = limit) {
    if (closing) return closing;
    armWatchdog(performance.now() + Math.max(0, Math.min(limit, budgetMs)));
    const reason = new ShutdownError('Worker stopping.');
    startupStop.abort(reason);
    ready = false;
    closing = (async () => {
      runtime ??= await creating?.catch(() => undefined);
      await runtime?.stop(reason, Math.max(0, Math.ceil(deadline - performance.now())));
      await commandHost.drain();
      await queue?.close();
      closeDatabase();
      if (performance.now() >= deadline) force();
      await notify('worker-stopped');
      clearTimeout(watchdog);
      if (process.connected) process.disconnect();
    })().catch(error => { diagnose(error); force(); });
    return closing;
  }
  function signal() {
    if (closing) force();
    else void shutdown();
  }
  function message(raw: unknown) {
    const msg = raw as { protocol?: number; type?: string; budgetMs?: number };
    if (msg?.protocol !== 1) return;
    if (msg.type === 'worker-start' && ready) runtime?.start();
    if (msg.type === 'worker-stop' && typeof msg.budgetMs === 'number' &&
        Number.isSafeInteger(msg.budgetMs) && msg.budgetMs >= 0) void shutdown(msg.budgetMs);
  }
  process.on('SIGINT', signal);
  process.on('SIGTERM', signal);
  if (controlled) {
    process.on('message', message);
    process.once('disconnect', () => { void shutdown(); });
    if (!process.connected) { await shutdown(); return; }
  }
  try {
    const deps = adapter === 'frozen' ? (await import('../tests/fixtures/frozen-worker-deps')).frozenWorkerDeps : {};
    context.signal.throwIfAborted();
    const orchestrator = new ProcessingOrchestrator({ ...deps, commandHost });
    queue = createLectureQueue();
    creating = createLectureWorker({ queue, commandHost, autoStart: false, startupContext: context,
      onStopDeadline: armWatchdog,
      onFatal() { process.exitCode = 1; void shutdown(); },
      processor: run => orchestrator.processRun(run) });
    runtime = await creating;
    await runtime.ready;
    context.signal.throwIfAborted();
    ready = true;
    await notify('worker-ready');
    if (!controlled && !closing) runtime.start();
    console.info('[worker] ready; concurrency=1');
  } catch (error) {
    if (!closing) {
      diagnose(error);
      process.exitCode = 1;
      await shutdown();
    }
  } finally { await context.scope.close(); }
}

void main().catch(error => {
  writeDiagnostic('worker', safeDiagnostic(error));
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
