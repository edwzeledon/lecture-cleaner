import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isInterruption, OperationTimeoutError, OwnershipLostError, ShutdownError } from '@/lib/processing/errors';
import { readLimits } from '@/lib/processing/operation-limits';
import {
  abortableDelay, createOperationContext, remainingTermGraceMs, runOperation, throwIfInterrupted,
  type OperationContext, type OperationEvent,
} from '@/lib/processing/operation';
import type { CommandHostOptions } from '@/lib/processing/command-types';

function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('reads the engineering defaults without a total lecture deadline', () => {
  expect(createOperationContext().deadlineMs).toBeNull();
  expect(readLimits({ NODE_ENV: 'test' })).toEqual({
    model: 300000, image: 300000, tts: 180000, pdf: 600000, 'slide-render': 120000,
    'scene-render': 900000, probe: 30000, dependency: 30000, stitch: 1800000, chapters: 1800000,
    'final-validation': 1800000, decode: 1800000, integrity: 1800000, publication: 1800000,
    'db-completion': 30000, startup: 120000, shutdown: 30000,
  });
  expect(readLimits({ NODE_ENV: 'test', LECTURE_TIMEOUT_FINAL_VALIDATION_MS: '1' })['final-validation']).toBe(1);
  expect(readLimits({ NODE_ENV: 'test', LECTURE_TIMEOUT_TTS_MS: '2147483647' }).tts).toBe(2147483647);
  expect(readLimits({ NODE_ENV: 'test' }, { tts: 2147483647 }).tts).toBe(2147483647);
  expect(readLimits({ NODE_ENV: 'test', LECTURE_TIMEOUT_TTS_MS: '40' }, { tts: 1 }).tts).toBe(1);
  expect(() => readLimits({ NODE_ENV: 'test', LECTURE_TIMEOUT_UNKNOWN_MS: '1' })).toThrow();
  expect(() => readLimits({ NODE_ENV: 'test' }, { invalid: 1 } as never)).toThrow();
});

it.each(['', ' ', '0', '-1', '1.5', 'NaN', 'Infinity', '2147483648'])('rejects invalid timer %j', value => {
  expect(() => readLimits({ NODE_ENV: 'test', LECTURE_TIMEOUT_TTS_MS: value })).toThrow();
  expect(() => createOperationContext({ limits: { tts: Number(value) } })).toThrow();
});

it('waits for nested local cleanup before timeout settlement, final telemetry and slot release', async () => {
  const cleanup = gate<void>();
  const events: OperationEvent[] = [];
  const root = createOperationContext({ limits: { pdf: 20, decode: 80 }, emit: e => events.push(e) });
  let child!: OperationContext;
  let released = false;
  const processing = runOperation(root, 'pdf', outer => runOperation(outer, 'decode', async inner => {
    child = inner;
    inner.scope.track(cleanup.promise);
    return gate<void>().promise;
  })).finally(() => { released = true; });
  const outcome = processing.catch(error => error);
  expect(child.deadlineMs).toBe(20);
  expect(remainingTermGraceMs(child)).toBe(5000);
  await vi.advanceTimersByTimeAsync(20);
  expect(child.signal.reason).toBeInstanceOf(OperationTimeoutError);
  expect(child.signal.reason.operation).toBe('pdf');
  expect(() => child.scope.track(Promise.resolve())).toThrow();
  await vi.advanceTimersByTimeAsync(3000);
  expect(remainingTermGraceMs(child)).toBe(2000);
  expect(released).toBe(false);
  expect(events.map(e => e.phase)).toEqual(['start', 'start']);
  cleanup.resolve();
  expect(await outcome).toBe(child.signal.reason);
  expect(released).toBe(true);
  expect(events[1].parentOperationId).toBe(events[0].operationId);
  for (const operation of ['decode', 'pdf']) {
    const ends = events.filter(e => e.phase === 'end' && e.operation === operation);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ outcome: 'timeout', durationMs: 3020, cancelledAtMs: 20, cleanupMs: 3000 });
  }
  await root.scope.close();
  expect(getEventListeners(root.signal, 'abort')).toHaveLength(0);
  expect(getEventListeners(child.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('holds the first child timeout across later shutdown and an ordinary command failure', async () => {
  const source = new AbortController();
  const root = createOperationContext({ signal: source.signal, limits: { probe: 8 } });
  const cleanup = gate<void>();
  let child!: OperationContext;
  const result = runOperation(root, 'startup', outer => runOperation(outer, 'probe', async inner => {
    child = inner;
    inner.scope.track(cleanup.promise);
    throw new Error('command failed');
  })).catch(error => error);
  await vi.advanceTimersByTimeAsync(10);
  source.abort(new ShutdownError());
  cleanup.resolve();
  expect(await result).toBe(child.signal.reason);
  expect(child.signal.reason).toBeInstanceOf(OperationTimeoutError);
  expect(child.signal.reason.operation).toBe('probe');
  expect(remainingTermGraceMs(child)).toBe(4998);
});

it.each([true, false])('joins independent command cleanup when command success is %s', async success => {
  const root = createOperationContext();
  const cleanup = gate<void>();
  const command = gate<string>();
  let released = false;
  const error = new Error('command failed');
  const result = runOperation(root, 'probe', async child => {
    child.scope.track(cleanup.promise);
    return command.promise;
  }).finally(() => { released = true; }).catch(error => error);
  if (success) command.resolve('ok');
  else command.reject(error);
  await vi.advanceTimersByTimeAsync(100);
  expect(released).toBe(false);
  cleanup.resolve();
  expect(await result).toBe(success ? 'ok' : error);
});

it('keeps the slot through host-fatal shutdown when cleanup evidence is unknown', async () => {
  const source = new AbortController();
  const root = createOperationContext({ signal: source.signal });
  const host: CommandHostOptions = { onCleanupUncertain: () => source.abort(new ShutdownError()) };
  const evidence = gate<void>();
  let child!: OperationContext;
  let released = false;
  const result = runOperation(root, 'probe', async c => {
    child = c;
    c.scope.track(evidence.promise);
    throw new Error('command lost');
  }).finally(() => { released = true; }).catch(error => error);
  await vi.advanceTimersByTimeAsync(1);
  host.onCleanupUncertain!({ guardId: 'fixture', pid: 1, pgid: 1, processStartToken: 'birth' });
  await vi.advanceTimersByTimeAsync(30000);
  expect(remainingTermGraceMs(child)).toBe(0);
  expect(released).toBe(false);
  evidence.resolve();
  expect(await result).toBe(source.signal.reason);
});

it('uses one absolute shutdown budget across sequential shutdown stages', async () => {
  const root = createOperationContext({ limits: { shutdown: 30 } });
  const deadlines: (number | null)[] = [];
  const result = runOperation(root, 'shutdown', async owner => {
    deadlines.push(owner.deadlineMs);
    await abortableDelay(24, owner);
    return runOperation(owner, 'shutdown', async worker => {
      deadlines.push(worker.deadlineMs);
      await abortableDelay(20, worker);
    });
  }).catch(error => error);
  await vi.advanceTimersByTimeAsync(30);
  expect(await result).toBeInstanceOf(OperationTimeoutError);
  expect(deadlines).toEqual([30, 30]);
  expect(vi.getTimerCount()).toBe(0);
});

it('immediately rejects an expired inherited deadline before admitting the callback', async () => {
  const ctx = { ...createOperationContext(), deadlineMs: performance.now() };
  const fn = vi.fn(async () => 'bad');
  await expect(runOperation(ctx, 'tts', fn)).rejects.toBeInstanceOf(OperationTimeoutError);
  expect(fn).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('uses a monotonic clock and releases timers and signal subscriptions on success', async () => {
  const source = new AbortController();
  const events: OperationEvent[] = [];
  const ctx = createOperationContext({ signal: source.signal, emit: e => events.push(e) });
  let child!: OperationContext;
  const result = runOperation(ctx, 'tts', async c => {
    child = c;
    await abortableDelay(9, c);
    return 42;
  });
  vi.setSystemTime(new Date(1990, 1));
  await vi.advanceTimersByTimeAsync(9);
  expect(await result).toBe(42);
  expect(events[1]).toMatchObject({ outcome: 'success', durationMs: 9 });
  await ctx.scope.close();
  expect(getEventListeners(source.signal, 'abort')).toHaveLength(0);
  expect(getEventListeners(child.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['late success', 'late rejection'])('fences provider effects and observes %s after shutdown', async late => {
  const remote = gate<string>();
  const source = new AbortController();
  const reason = new ShutdownError();
  const ctx = createOperationContext({ signal: source.signal });
  const effects: string[] = [];
  let requestSignal!: AbortSignal;
  const result = runOperation(ctx, 'model', async child => {
    requestSignal = child.signal;
    const response = await remote.promise;
    throwIfInterrupted(child);
    effects.push(response);
  }).catch(error => error);
  source.abort(reason);
  expect(await result).toBe(reason);
  expect(requestSignal.aborted).toBe(true);
  if (late === 'late success') remote.resolve('private');
  else remote.reject(new Error('private'));
  await vi.advanceTimersByTimeAsync(1);
  expect(effects).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects a pre-aborted root with the canonical ownership error', async () => {
  const source = new AbortController();
  const reason = new OwnershipLostError();
  source.abort(reason);
  const ctx = createOperationContext({ signal: source.signal });
  await expect(runOperation(ctx, 'model', async () => 1)).rejects.toBe(reason);
  await expect(abortableDelay(20, ctx)).rejects.toBe(reason);
  expect(() => ctx.scope.track(Promise.resolve())).toThrow();
  expect(isInterruption(reason)).toBe(true);
  expect(isInterruption(new Error())).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('retains one nested timeout reason and timestamp when an abort listener triggers shutdown', async () => {
  const source = new AbortController();
  const events: OperationEvent[] = [];
  const root = createOperationContext({ signal: source.signal, emit: e => events.push(e), limits: { probe: 8 } });
  let outer!: OperationContext;
  let inner!: OperationContext;
  const result = runOperation(root, 'startup', owner => {
    outer = owner;
    return runOperation(owner, 'probe', async probe => {
      inner = probe;
      probe.signal.addEventListener('abort', () => {
        vi.advanceTimersByTime(2);
        source.abort(new ShutdownError());
      }, { once: true });
      return gate<void>().promise;
    });
  }).catch(error => error);
  await vi.advanceTimersByTimeAsync(8);
  expect(inner.signal.reason).toBeInstanceOf(OperationTimeoutError);
  expect(await result).toBe(inner.signal.reason);
  expect(outer.signal.reason).toBe(inner.signal.reason);
  expect(events.filter(event => event.phase === 'end').map(event => event.cancelledAtMs)).toEqual([8, 8]);
});

it('clears a losing delay and settles its waiter as soon as the successful scope closes', async () => {
  const root = createOperationContext();
  let child!: OperationContext;
  let waiter!: Promise<unknown>;
  const result = runOperation(root, 'model', async c => {
    child = c;
    const delay = abortableDelay(150, c);
    waiter = delay.catch(error => error);
    return Promise.race([Promise.resolve('winner'), delay]);
  });
  expect(await result).toBe('winner');
  expect(getEventListeners(child.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(await waiter).toBeInstanceOf(Error);
  await expect(abortableDelay(150, child)).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it('still cancels a delay from its context signal when the enclosing scope stays open', async () => {
  const root = createOperationContext();
  const owner = new AbortController();
  const reason = new OwnershipLostError();
  const delay = abortableDelay(150, { ...root, signal: owner.signal }).catch(error => error);
  owner.abort(reason);
  expect(vi.getTimerCount()).toBe(0);
  expect(await delay).toBe(reason);
  await root.scope.close();
});
