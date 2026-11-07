import { randomUUID } from 'node:crypto';
import type { CommandHost } from './command-types';
import { writeDiagnostic } from './diagnostics';
import { isInterruption, OperationTimeoutError, ShutdownError, OwnershipLostError } from './errors';
import { emitEvent, eventFields, type OperationDetails, type OperationEvent, type OperationIdentity } from './operation-events';
import { readLimits, type OperationLimits, type OperationName } from './operation-limits';

export type { OperationDetails, OperationEvent, OperationIdentity } from './operation-events';
export { readLimits, type OperationLimits, type OperationName } from './operation-limits';

export interface OperationScope {
  track(settled: Promise<void>): void;
  close(): Promise<void>;
  readonly drained: Promise<void>;
}

export interface OperationContext {
  signal: AbortSignal;
  deadlineMs: number | null;
  identity: OperationIdentity;
  limits: OperationLimits;
  emit: (event: OperationEvent) => void;
  operationId?: string;
  scope: OperationScope;
  commandHost?: CommandHost;
}

type Interruption = { reason: OperationTimeoutError | ShutdownError | OwnershipLostError; at: number };
interface ActiveSpan {
  deadlineOwner: OperationName;
  reserve(cause: Interruption): Interruption;
  interrupt(cause: Interruption): void;
}
const active = new WeakMap<AbortSignal, ActiveSpan>();
const interrupted = new WeakMap<AbortSignal, Interruption>();
const scopeClosing = new WeakMap<OperationScope, AbortSignal>();

function signalInterruption(signal: AbortSignal): Interruption {
  const existing = interrupted.get(signal);
  if (existing) return existing;
  const cause = { reason: isInterruption(signal.reason) ? signal.reason : new ShutdownError(), at: performance.now() };
  interrupted.set(signal, cause);
  return cause;
}

function currentInterruption(signal: AbortSignal): Interruption | undefined {
  return signal.aborted ? signalInterruption(signal) : interrupted.get(signal);
}

export function remainingTermGraceMs(ctx: OperationContext): number {
  const cause = currentInterruption(ctx.signal);
  return cause ? Math.max(0, Math.ceil(cause.at + 5000 - performance.now())) : 5000;
}

function createScope(signal: AbortSignal): OperationScope {
  const closing = new AbortController();
  let pending = 0;
  let drain!: () => void;
  const drained = new Promise<void>(resolve => { drain = resolve; });
  const scope: OperationScope = {
    drained,
    track(barrier) {
      const cause = currentInterruption(signal);
      if (cause) throw cause.reason;
      closing.signal.throwIfAborted();
      pending++;
      void barrier.then(() => {
        pending--;
        if (closing.signal.aborted && pending === 0) drain();
      }, () => {
        // Rejection is not evidence of termination. The host owns fatal shutdown.
        writeDiagnostic('pipeline', { code: 'cleanup-uncertain', message: '' });
      });
    },
    close() {
      if (!closing.signal.aborted) {
        closing.abort(currentInterruption(signal)?.reason ?? new Error('Operation scope is closed.'));
      }
      if (pending === 0) drain();
      return drained;
    },
  };
  scopeClosing.set(scope, closing.signal);
  return scope;
}

export function createOperationContext(options: {
  signal?: AbortSignal; identity?: OperationIdentity; limits?: Partial<OperationLimits>;
  emit?: (event: OperationEvent) => void; commandHost?: CommandHost;
} = {}): OperationContext {
  const limits = readLimits(process.env, options.limits);
  const signal = options.signal ?? new AbortController().signal;
  const scope = createScope(signal);
  const abort = () => {
    signalInterruption(signal);
    void scope.close();
  };
  if (signal.aborted) abort();
  else {
    signal.addEventListener('abort', abort, { once: true });
    void scope.drained.then(() => signal.removeEventListener('abort', abort));
  }
  return {
    signal, scope, limits, deadlineMs: null, identity: options.identity ?? {}, commandHost: options.commandHost,
    emit: options.emit ?? (event => console.info(JSON.stringify(event))),
  };
}

function checkDeadline(ctx: OperationContext, owner: OperationName): void {
  const cause = currentInterruption(ctx.signal);
  if (cause) throw cause.reason;
  const now = performance.now();
  if (ctx.deadlineMs !== null && now >= ctx.deadlineMs) {
    const reason = new OperationTimeoutError(owner);
    active.get(ctx.signal)?.interrupt({ reason, at: now });
    throw currentInterruption(ctx.signal)?.reason ?? reason;
  }
}

export function throwIfInterrupted(ctx: OperationContext): void {
  checkDeadline(ctx, active.get(ctx.signal)?.deadlineOwner ?? 'dependency');
}

export async function abortableDelay(ms: number, ctx: OperationContext): Promise<void> {
  throwIfInterrupted(ctx);
  if (!Number.isFinite(ms) || ms < 0 || ms > 2147483647) throw new RangeError('Invalid delay.');
  const closing = scopeClosing.get(ctx.scope);
  const stop = closing ? AbortSignal.any([ctx.signal, closing]) : ctx.signal;
  stop.throwIfAborted();
  const delay = ctx.deadlineMs === null ? ms : Math.min(ms, ctx.deadlineMs - performance.now());
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(currentInterruption(ctx.signal)?.reason ?? stop.reason);
    };
    const timer = setTimeout(() => {
      stop.removeEventListener('abort', abort);
      resolve();
    }, Math.max(1, Math.ceil(delay)));
    stop.addEventListener('abort', abort, { once: true });
  });
  throwIfInterrupted(ctx);
}

function outcome(error: unknown): OperationEvent['outcome'] {
  if (error instanceof OperationTimeoutError) return 'timeout';
  if (error instanceof ShutdownError) return 'shutdown';
  if (error instanceof OwnershipLostError) return 'ownership-lost';
  return 'error';
}

export async function runOperation<T>(
  ctx: OperationContext, name: OperationName, fn: (child: OperationContext) => Promise<T>, details: OperationDetails = {},
): Promise<T> {
  const parent = active.get(ctx.signal);
  checkDeadline(ctx, parent?.deadlineOwner ?? name);
  const start = performance.now();
  const ownDeadline = start + ctx.limits[name];
  const deadline = Math.min(ctx.deadlineMs ?? Infinity, ownDeadline);
  const deadlineOwner = deadline === ctx.deadlineMs ? parent?.deadlineOwner ?? name : name;
  const controller = new AbortController();
  const signal = controller.signal;
  const scope = createScope(signal);
  ctx.scope.track(scope.drained);
  const child = { ...ctx, operationId: randomUUID(), deadlineMs: deadline, scope, signal };
  const span = {
    ...eventFields(ctx.identity, details, ctx.operationId), operation: name, operationId: child.operationId,
  };

  // Reserve the cause throughout the ancestry before any synchronous abort
  // listener can initiate a competing shutdown or ownership interruption.
  function reserve(cause: Interruption): Interruption {
    const first = interrupted.get(signal);
    if (first) return first;
    const canonical = parent?.reserve(cause) ?? cause;
    interrupted.set(signal, canonical);
    return canonical;
  }

  function interrupt(cause: Interruption) {
    if (signal.aborted) return;
    const first = reserve(cause);
    controller.abort(first.reason);
    void scope.close();
    parent?.interrupt(first);
  }
  active.set(signal, { deadlineOwner, reserve, interrupt });
  const fromParent = () => interrupt(signalInterruption(ctx.signal));
  ctx.signal.addEventListener('abort', fromParent, { once: true });
  const expire = () => interrupt({ reason: new OperationTimeoutError(deadlineOwner), at: performance.now() });
  const remaining = deadline - performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (remaining <= 0) expire();
  else timer = setTimeout(expire, Math.ceil(remaining));

  let end: OperationEvent['outcome'] = 'success';
  let rejectInterrupted!: (reason: unknown) => void;
  const cancellation = new Promise<never>((_, reject) => { rejectInterrupted = reject; });
  const abort = () => rejectInterrupted(signalInterruption(signal).reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    emitEvent(ctx.emit, { ...span, phase: 'start', monotonicMs: start });
    // Observe late rejection. The callback must also fence side effects after
    // awaiting an uncooperative remote request.
    const result = new Promise<T>(resolve => {
      throwIfInterrupted(child);
      resolve(fn(child));
    });
    return await Promise.race([result, cancellation]);
  } catch (error) {
    if (isInterruption(error)) interrupt({ reason: error, at: performance.now() });
    end = outcome(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    await scope.close();
    try {
      throwIfInterrupted(child);
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', fromParent);
      active.delete(signal);
      const cause = interrupted.get(signal);
      const now = performance.now();
      emitEvent(ctx.emit, {
        ...span, phase: 'end', monotonicMs: now, durationMs: now - start,
        outcome: cause ? outcome(cause.reason) : end,
        ...(cause && { cancelledAtMs: cause.at, cleanupMs: now - cause.at }),
      });
    }
  }
}
