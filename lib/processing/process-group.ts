import { execFile } from 'node:child_process';
import path from 'node:path';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { writeDiagnostic } from './diagnostics';
import { readLimits } from './operation-limits';
import type { GuardIdentity, WorkloadCleanupEvidence } from './command-types';

const inspector = path.resolve('scripts/inspect-process-group.py');
function inspect(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.env.PYTHON || 'python3', ['-I', '-S', inspector, ...args], {
      timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 1024, encoding: 'utf8',
    }, (error, stdout) => {
      if (!error) {
        try {
          const data: unknown = JSON.parse(stdout);
          if (typeof data === 'string') { resolve(data); return; }
        } catch { /* malformed or incomplete observation */ }
      }
      reject(new Error('Process inspection unavailable.'));
    });
  });
}

export async function guardBirth(pid: number): Promise<string> {
  const birth = await inspect(['birth', String(pid)]);
  if (!/^\d+(\.\d+\.\d+)?$/.test(birth)) throw new Error('Invalid process identity.');
  return birth;
}

interface RecoveryOptions {
  termGraceMs: number;
  onCleanupUncertain: () => void;
  force?: AbortSignal;
}

let fatalAt = Infinity;
let watchdog: ReturnType<typeof setTimeout> | undefined;
export function armCleanupWatchdog(ms?: number) {
  if (ms === undefined) {
    try { ms = readLimits().shutdown; } catch { ms = readLimits({ NODE_ENV: 'production' }).shutdown; }
  }
  const deadline = performance.now() + ms;
  if (deadline >= fatalAt) return;
  const first = !watchdog;
  fatalAt = deadline;
  clearTimeout(watchdog);
  watchdog = setTimeout(() => process.exit(1), ms);
  if (first) writeDiagnostic('pipeline', { code: 'cleanup-uncertain', message: '' });
}

export async function recoverGuard(identity: GuardIdentity, options: RecoveryOptions): Promise<WorkloadCleanupEvidence> {
  const deadline = performance.now() + options.termGraceMs;
  try {
    if (identity.pid !== identity.pgid || !Number.isSafeInteger(identity.pid) || identity.pid <= 1 ||
        !Number.isFinite(options.termGraceMs) || options.termGraceMs < 0) throw new Error('Invalid guard identity.');
    let sentTerm = false;
    for (;;) {
      const signal = options.force?.aborted || performance.now() >= deadline ? constants.signals.SIGKILL :
        sentTerm ? 0 : constants.signals.SIGTERM;
      const observation = await inspect(['scan', String(identity.pgid), identity.processStartToken, identity.guardId, String(signal)]);
      if (observation === 'absent') return { guardId: identity.guardId, guard: 'absent', workload: 'terminated' };
      if (observation !== 'live') throw new Error('Unknown observation.');
      sentTerm = true;
      await delay(50);
    }
  } catch {
    // Unknown is terminal for this observer. A later empty table cannot turn an
    // ambiguous observation into proof. The owning process has its own watchdog.
    try { void Promise.resolve(options.onCleanupUncertain()).catch(() => armCleanupWatchdog()); }
    catch { armCleanupWatchdog(); }
    return new Promise<never>(() => {});
  }
}
