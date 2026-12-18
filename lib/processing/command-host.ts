import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CommandHost, CommandHostOptions, CommandOptions, GuardIdentity, WorkloadCleanupEvidence } from './command-types';
import { GuardFailureError, ShutdownError } from './errors';
import { remainingTermGraceMs, throwIfInterrupted, type OperationContext } from './operation';
import { armCleanupWatchdog, guardBirth, recoverGuard } from './process-group';
import { createCapture } from './subprocess';

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

export function createCommandHost(options: CommandHostOptions = {}): CommandHost {
  return managedHost(options).host;
}

function managedHost(options: CommandHostOptions) {
  const active = new Map<Promise<void>, (immediate: boolean) => void>();
  let sealed = false, watchdog = false;
  function fatal(ms: number) {
    if (watchdog) return;
    watchdog = true; sealed = true;
    armCleanupWatchdog(ms);
    for (const cancel of active.values()) cancel(true);
  }
  async function run(command: string, args: readonly string[], ctx: OperationContext, opts: CommandOptions = {}) {
    throwIfInterrupted(ctx);
    if (sealed) throw new ShutdownError('Command host is closed.');
    const capture = createCapture(opts);
    const barrier = latch(), finish = latch(), closed = latch();
    ctx.scope.track(barrier.promise);
    const force = new AbortController();
    const shutdown = new AbortController();
    active.set(barrier.promise, immediate => immediate ? force.abort() : shutdown.abort());
    try {
      const guardId = randomUUID();
      const child = fork(path.resolve('scripts/process-guard.ts'), [guardId], {
        execArgv: [], detached:true, stdio:['ignore','pipe','pipe','ipc'],
        // A user preload or inherited inspector must never run before the guard handshake.
        env: { ...process.env, NODE_OPTIONS: '', LECTURE_GUARD_LAUNCH: guardId },
      });
      let identity: GuardIdentity | undefined;
      let admitted = false, ready = false, succeeded = false, finishing = false, unknown = false;
      let failure: Error | undefined, preparation: Promise<void> | undefined;
      let graceEnd = Infinity;
      const timeout = setTimeout(() => {
        try { throwIfInterrupted(ctx); stop(new GuardFailureError('Guard registration timed out.')); }
        catch (error) { stop(error as Error); }
      }, Math.max(1, Math.ceil(Math.min(30000, (ctx.deadlineMs ?? Infinity) - performance.now()))));
      function send(message: Record<string, unknown>) {
        if (!child.connected) return;
        child.send({ protocol:1, guardId, ...message }, error => {
          if (error) stop(new GuardFailureError('Guard channel closed.'));
        });
      }
      function stop(reason?: Error, immediate = false) {
        if (reason && !failure) { failure = reason; capture.stop(); }
        const grace = immediate ? 0 : remainingTermGraceMs(ctx);
        graceEnd = Math.min(graceEnd, performance.now() + grace);
        if (admitted && !unknown && (reason || immediate)) sendCancel();
        if (!finishing) {
          finishing = true; clearTimeout(timeout);
          if (!admitted) child.kill('SIGKILL'); // no guard-start sent; our direct child only
          finish.release();
        }
      }
      function sendCancel() {
        // An IPC failure during cancellation cannot recursively send another cancel.
        if (child.connected) child.send({protocol:1, guardId, type:'guard-cancel',
          graceMs: Math.max(0, Math.ceil(graceEnd - performance.now()))}, () => {});
      }
      const abort = () => {
        try { throwIfInterrupted(ctx); } catch (error) { stop(error as Error); }
      };
      const stopNow = () => stop(new ShutdownError('Launcher disconnected.'));
      const forceNow = () => { if (!unknown) stop(new ShutdownError('Forced shutdown.'), true); };
      function safeCapture(fn: () => void) {
        try { fn(); } catch (error) { stop(error as Error); }
      }
      child.stdout!.on('data', (chunk: Buffer) => safeCapture(() => capture.stdout(chunk)));
      child.stdout!.on('end', () => safeCapture(() => capture.end()));
      child.stderr!.on('data', (chunk: Buffer) => capture.stderr(chunk));
      child.stdout!.on('error', () => stop(new GuardFailureError('Command output unavailable.')));
      child.stderr!.on('error', () => stop(new GuardFailureError('Command output unavailable.')));
      child.on('error', () => stop(new GuardFailureError('Guard failed.')));
      const lost = () => { if (!finishing) stop(new GuardFailureError('Guard exited without a command result.')); };
      child.once('exit', lost);
      child.once('disconnect', lost);
      child.once('close', () => { lost(); closed.release(); });
      async function register() {
        const processStartToken = await guardBirth(child.pid!, guardId);
        if (finishing) return;
        identity = { guardId, pid: child.pid!, pgid: child.pid!, processStartToken };
        // The registration callback may never settle. Its late effects are fenced
        // here, and it owns no child/process resource needed for the barrier.
        void Promise.resolve().then(() => options.registerGuard?.({ ...identity! })).then(() => {
          if (finishing) return;
          throwIfInterrupted(ctx);
          admitted = true; // IPC delivery is ambiguous once we attempt the send
          clearTimeout(timeout);
          send({ type:'guard-start', command, args, cwd:opts.cwd, env:opts.env ?? process.env, birth:processStartToken });
        }).catch(() => stop(new GuardFailureError('Guard registration failed.')));
      }
      child.on('message', raw => {
        const msg = raw as {protocol?:number; guardId?:string; type?:string; code?:number | null; missing?:boolean};
        if (finishing || msg?.protocol !== 1 || msg.guardId !== guardId) return;
        if (msg.type === 'guard-ready' && !ready) {
          ready = true;
          preparation = register().catch(() => stop(new GuardFailureError('Guard identity unavailable.')));
        } else if (msg.type === 'guard-result' && admitted) {
          succeeded = msg.code === 0;
          if (!succeeded) failure = Object.assign(new Error('Command execution failed.'), msg.missing ? {code:'ENOENT'} : {});
          stop();
        }
      });
      ctx.signal.addEventListener('abort', abort, {once:true});
      shutdown.signal.addEventListener('abort', stopNow, {once:true});
      force.signal.addEventListener('abort', forceNow, {once:true});
      try {
        await finish.promise;
        await preparation;
        if (admitted) {
          const registered = identity!;
          await recoverGuard(registered, {
            termGraceMs: Math.max(0, Math.ceil(graceEnd - performance.now())), force:force.signal,
            onCleanupUncertain() {
              unknown = true; sealed = true;
              if (options.onCleanupUncertain) {
                try {
                  void Promise.resolve(options.onCleanupUncertain({...registered})).catch(() => fatal(ctx.limits.shutdown));
                  return;
                } catch { /* arm the default watchdog */ }
              }
              fatal(ctx.limits.shutdown);
            },
          });
        }
        await closed.promise; // libuv reaped our direct child and closed IPC and capture streams
        if (identity) {
          try {
            const notification = options.onWorkloadCleaned?.({...identity}, {
              guardId, guard:'reaped', workload:admitted ? 'terminated' : 'never-started',
            });
            void Promise.resolve(notification).catch(() => fatal(ctx.limits.shutdown));
          }
          catch { fatal(ctx.limits.shutdown); }
        }
        throwIfInterrupted(ctx);
        if (failure) throw failure;
        if (!succeeded) throw new GuardFailureError('Guard lost the command result.');
        return capture.result();
      } finally {
        ctx.signal.removeEventListener('abort', abort);
        shutdown.signal.removeEventListener('abort', stopNow);
        force.signal.removeEventListener('abort', forceNow);
        clearTimeout(timeout);
      }
    } finally {
      active.delete(barrier.promise); barrier.release();
    }
  }
  async function drain() { sealed = true; await Promise.all(active.keys()); }
  async function stopAll(immediate: boolean) {
    sealed = true;
    for (const cancel of active.values()) cancel(immediate);
    await drain();
  }
  const host: CommandHost = { run, drain, forceStop: () => stopAll(true) };
  return { host, disconnect: () => stopAll(false) };
}

/** One registry per authenticated worker IPC channel. Retire only this exact registration. */
export function createGuardRegistry() {
  const records = new Map<string, GuardIdentity>();
  const takingOver = new Map<string, { barrier: Promise<void>; force: AbortController }>();
  let sealed = false;
  return {
    get size() { return records.size; },
    register(identity: GuardIdentity) {
      if (sealed) throw new GuardFailureError('Guard registry is closed.');
      const previous = records.get(identity.guardId);
      if (previous && (previous.pid !== identity.pid || previous.pgid !== identity.pgid ||
          previous.processStartToken !== identity.processStartToken)) throw new GuardFailureError('Conflicting guard registration.');
      records.set(identity.guardId, { ...identity });
    },
    cleaned(identity: GuardIdentity, evidence: WorkloadCleanupEvidence) {
      const record = records.get(identity.guardId);
      if (!record || record.pid !== identity.pid || record.pgid !== identity.pgid || record.processStartToken !== identity.processStartToken ||
          takingOver.has(identity.guardId) || evidence.guardId !== identity.guardId || evidence.guard !== 'reaped' ||
          !['terminated','never-started'].includes(evidence.workload)) return false;
      return records.delete(identity.guardId);
    },
    async recoverAll(options: Parameters<typeof recoverGuard>[1]) {
      sealed = true;
      await Promise.all(Array.from(records.values(), identity => {
        const existing = takingOver.get(identity.guardId);
        if (existing) {
          if (options.termGraceMs === 0) existing.force.abort();
          return existing.barrier;
        }
        const force = new AbortController();
        const stop = options.force ? AbortSignal.any([options.force, force.signal]) : force.signal;
        const barrier = recoverGuard(identity, { ...options, force:stop }).then(() => {
          records.delete(identity.guardId);
          takingOver.delete(identity.guardId);
        });
        takingOver.set(identity.guardId, { barrier, force });
        return barrier;
      }));
    },
  };
}


/** Internal control transport. The default owns no process-wide IPC lifetime. */
export interface LauncherCommandTransport {
  readonly connected: boolean;
  send(message: Record<string, unknown>, callback: (error: Error | null) => void): void;
  on(event: 'message' | 'disconnect', callback: (raw: unknown) => void): void;
  off(event: 'message' | 'disconnect', callback: (raw: unknown) => void): void;
  close?(): Promise<void>;
}

/** Used only by launcher-controlled workers; standalone workers need no parent IPC. */
export function createLauncherCommandHost(options: Pick<CommandHostOptions,'onCleanupUncertain'> & {transport?: LauncherCommandTransport} = {}): CommandHost {
  const transport: LauncherCommandTransport = options.transport ?? {
    get connected() { return !!process.connected && !!process.send; },
    send(message, callback) {
      if (!process.connected || !process.send) { callback(new GuardFailureError('Launcher disconnected.')); return; }
      process.send(message, undefined, undefined, callback);
    },
    on(event, callback) { process.on(event, callback); },
    off(event, callback) { process.off(event, callback); },
  };
  const pending = new Map<string, { resolve: () => void; reject: () => void }>();
  const { host, disconnect } = managedHost({
    ...options,
    registerGuard(identity) {
      return new Promise<void>((resolve, reject) => {
        if (!transport.connected) { reject(new GuardFailureError('Launcher disconnected.')); return; }
        const fail = () => reject(new GuardFailureError('Guard registration lost.'));
        pending.set(identity.guardId, {resolve, reject:fail});
        transport.send({protocol:1, type:'guard-register', guardId:identity.guardId, identity},
          error => { if (error) fail(); });
      });
    },
    onWorkloadCleaned(identity, evidence) {
      pending.get(identity.guardId)?.reject();
      pending.delete(identity.guardId);
      if (transport.connected) {
        transport.send({protocol:1, type:'workload-cleaned', guardId:identity.guardId, evidence}, () => {});
      }
    },
  });
  function acknowledge(raw: unknown) {
    const msg = raw as {protocol?:number; type?:string; guardId?:string};
    if (msg?.protocol !== 1 || msg.type !== 'guard-registered' || typeof msg.guardId !== 'string') return;
    pending.get(msg.guardId)?.resolve(); pending.delete(msg.guardId);
  }
  async function detach() {
    transport.off('message', acknowledge);
    transport.off('disconnect', disconnected);
    await transport.close?.();
  }
  function disconnected() {
    for (const entry of pending.values()) entry.reject();
    pending.clear(); void disconnect().then(detach);
  }
  transport.on('message', acknowledge);
  transport.on('disconnect', disconnected);
  if (!transport.connected) disconnected();
  return {
    run: host.run,
    async drain() { await host.drain(); await detach(); },
    async forceStop() { await host.forceStop(); await detach(); },
  };
}
