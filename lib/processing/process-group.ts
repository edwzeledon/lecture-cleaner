import { execFile } from 'node:child_process';
import path from 'node:path';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { writeDiagnostic } from './diagnostics';
import { readLimits } from './operation-limits';
import type { GuardIdentity, WorkloadCleanupEvidence } from './command-types';

const inspectionBudgetMs = 2000;
const inspector = path.resolve('scripts/inspect-process-group.py');
function inspect(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.env.PYTHON || 'python3', ['-I', '-S', inspector, ...args], {
      timeout: inspectionBudgetMs, killSignal: 'SIGKILL', maxBuffer: 1024, encoding: 'utf8',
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

export async function guardBirth(pid: number, guardId: string): Promise<string> {
  const birth = await inspect(['birth', String(pid), guardId]);
  if (!/^\d+(\.\d+\.\d+)?$/.test(birth)) throw new Error('Invalid process identity.');
  return birth;
}

/** Positive endpoint ownership for the private launcher readiness gate only. */
export async function ownedListener(identity: GuardIdentity, host: string, port: number, signal: AbortSignal, budgetMs: number): Promise<boolean> {
  signal.throwIfAborted();
  if (identity.pid !== identity.pgid || !Number.isSafeInteger(identity.pid) || identity.pid <= 1 || budgetMs <= 0) throw new Error('Listener inspection unavailable.');
  return new Promise((resolve, reject) => {
    let observed=false,closed=false,failed=false,output='';
    const finish=()=>{
      if(!observed||!closed)return;
      if(signal.aborted){reject(signal.reason);return;}
      if(!failed)try{const result:unknown=JSON.parse(output);if(result==='listening'||result==='not-listening'){resolve(result==='listening');return;}}catch{/* incomplete evidence fails closed */}
      reject(new Error('Listener inspection unavailable.'));
    };
    const child=execFile(process.env.PYTHON || 'python3', ['-I', '-S', inspector, 'listener', String(identity.pid), identity.processStartToken, identity.guardId, host, String(port)], {
      timeout: Math.max(1, Math.ceil(Math.min(inspectionBudgetMs, budgetMs))), signal, killSignal:'SIGKILL', maxBuffer:1024, encoding:'utf8',
    }, (error, stdout) => {observed=true;failed=!!error;output=stdout;finish();});
    // Abort's execFile callback can precede reap/pipe closure. Join both before
    // returning the canonical shutdown reason or a readiness observation.
    child.once('close',()=>{closed=true;finish();});
  });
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
  const termDeadline = performance.now() + options.termGraceMs;
  let confirmBy = termDeadline + inspectionBudgetMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let uncertain = false;

  function disarm() {
    clearTimeout(timer);
    options.force?.removeEventListener('abort', force);
  }
  function reportUncertain() {
    if (uncertain) return;
    uncertain = true;
    disarm();
    try { void Promise.resolve(options.onCleanupUncertain()).catch(() => armCleanupWatchdog()); }
    catch { armCleanupWatchdog(); }
  }
  function arm() {
    clearTimeout(timer);
    const left = confirmBy - performance.now();
    if (left <= 0) reportUncertain();
    else timer = setTimeout(arm, Math.min(2147483647, Math.ceil(left)));
  }
  function force() {
    confirmBy = Math.min(confirmBy, performance.now() + inspectionBudgetMs);
    arm();
  }

  try {
    if (identity.pid !== identity.pgid || !Number.isSafeInteger(identity.pid) || identity.pid <= 1 ||
        !Number.isFinite(options.termGraceMs) || options.termGraceMs < 0) throw new Error('Invalid guard identity.');
    // This timer is independent of execFile's kill/close callback. A blocked
    // inspector cannot prevent the owner from arming its fatal shutdown policy.
    options.force?.addEventListener('abort', force, {once:true});
    if (options.force?.aborted) force();
    else arm();
    let sentTerm = false;
    while (!uncertain && performance.now() < confirmBy) {
      const signal = options.force?.aborted || performance.now() >= termDeadline ? constants.signals.SIGKILL :
        sentTerm ? 0 : constants.signals.SIGTERM;
      const observation = await inspect(['scan', String(identity.pgid), identity.processStartToken, identity.guardId, String(signal)]);
      // Timers can be delayed by the event loop; check the clock before accepting
      // the observation even if the timer callback hasn't run yet.
      if (uncertain || performance.now() >= confirmBy) break;
      if (observation === 'absent') return { guardId: identity.guardId, guard: 'absent', workload: 'terminated' };
      if (observation !== 'live' && observation !== 'changed') throw new Error('Unknown observation.');
      if (observation === 'live') sentTerm = true;
      await delay(50);
    }
  } catch {
    // A failed inspection is terminal for this observer.
  } finally {
    disarm();
  }
  reportUncertain();
  return new Promise<never>(() => {});
}
