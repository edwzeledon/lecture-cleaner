import { afterEach, expect, it, vi } from 'vitest';
import { safeDiagnostic, writeDiagnostic } from '@/lib/processing/diagnostics';
import { ConfigurationError, InputError, OperationTimeoutError, OwnershipLostError, ShutdownError } from '@/lib/processing/errors';
import { createOperationContext, runOperation, type OperationEvent } from '@/lib/processing/operation';

afterEach(() => { vi.restoreAllMocks(); });

it('allows actionable categories while excluding narration, credentials, URLs and arbitrary diagnostic fields', () => {
  const sink = vi.spyOn(console, 'error').mockImplementation(() => {});
  const secret = 'NARRATION-and-token-canary';
  const url = 'https://user:' + secret + '@host/path?key=' + secret;
  const errors = [
    new InputError(secret), new ConfigurationError(url), new ShutdownError(secret), new OwnershipLostError(url),
    new OperationTimeoutError('model'), Object.assign(new Error(secret, { cause: url }), { code: 'ENOENT', stderr: secret }),
    new Error(secret, { cause: new Error(url) }),
  ];
  const diagnostics = errors.map(safeDiagnostic);
  expect(new Set(diagnostics.map(d => d.code)).size).toBe(errors.length);
  for (const diagnostic of diagnostics) {
    expect(diagnostic.message.length).toBeGreaterThan(12);
    writeDiagnostic('worker', { ...diagnostic, message: url, stderr: secret } as typeof diagnostic);
  }
  writeDiagnostic(url as 'worker', { code: secret, message: secret });
  expect(sink).toHaveBeenCalledTimes(errors.length + 1);
  expect(JSON.stringify([diagnostics, sink.mock.calls])).not.toContain(secret);
});

it('emits only event fields and safe identity, measurement and reuse values', async () => {
  const events: OperationEvent[] = [];
  const identity = { jobId: 'cf0de68c-ef15-49cd-845f-1619098ac7d6', generation: 1, attempt: 2, scene: 3 };
  const ctx = createOperationContext({ emit: event => events.push(event), identity });
  await runOperation(ctx, 'tts', async () => {}, { bytes: 32, mediaSeconds: 0.5, reuse: 'reused' });
  expect(events[1]).toMatchObject({ ...identity, bytes: 32, mediaSeconds: 0.5, reuse: 'reused' });
  const secret = 'secret-canary';
  const malicious = { jobId: secret, scene: secret, attempt: NaN, extra: secret };
  await runOperation({ ...ctx, identity: malicious as never, operationId: secret }, 'pdf', async () => {},
    { bytes: secret, reuse: secret, stderr: secret } as never);
  expect(events[3]).not.toHaveProperty('attempt');
  expect(JSON.stringify(events)).not.toContain(secret);
});

it.each([true, false])('isolates a failing telemetry sink even when safe diagnostic output fails (%s)', async logFails => {
  const secret = 'CANARY';
  const sink = vi.spyOn(console, 'error').mockImplementation(() => { if (logFails) throw new Error(secret); });
  const ctx = createOperationContext({ emit: () => { throw new Error(secret); } });
  await expect(runOperation(ctx, 'db-completion', async () => 'committed')).resolves.toBe('committed');
  expect(sink).toHaveBeenCalled();
  expect(JSON.stringify(sink.mock.calls)).not.toContain(secret);
});

it('observes asynchronous sink failures without disturbing committed success', async () => {
  const secret = 'async-failure-canary';
  const sink = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ctx = createOperationContext({ emit: async () => { throw new Error(secret); } });
  await expect(runOperation(ctx, 'db-completion', async () => 'committed')).resolves.toBe('committed');
  expect(sink).toHaveBeenCalled();
  expect(JSON.stringify(sink.mock.calls)).not.toContain(secret);
});
