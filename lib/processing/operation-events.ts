import { writeDiagnostic } from './diagnostics';
import type { OperationName } from './operation-limits';

export interface OperationIdentity {
  jobId?: string;
  generation?: number;
  attempt?: number;
  scene?: number;
}
export interface OperationDetails {
  bytes?: number;
  mediaSeconds?: number;
  reuse?: 'reused' | 'regenerated';
}
export interface OperationEvent extends OperationIdentity, OperationDetails {
  operationId: string;
  parentOperationId?: string;
  operation: OperationName;
  phase: 'start' | 'end';
  monotonicMs: number;
  durationMs?: number;
  cancelledAtMs?: number;
  cleanupMs?: number;
  outcome?: 'success' | 'error' | 'timeout' | 'shutdown' | 'ownership-lost';
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function eventFields(identity: OperationIdentity, details: OperationDetails, parentOperationId?: string) {
  const fields: OperationIdentity & OperationDetails & { parentOperationId?: string } = {};
  if (typeof parentOperationId === 'string' && uuid.test(parentOperationId)) fields.parentOperationId = parentOperationId;
  if (typeof identity.jobId === 'string' && uuid.test(identity.jobId)) fields.jobId = identity.jobId;
  for (const key of ['attempt', 'generation', 'scene'] as const) {
    const n = identity[key];
    if (n !== undefined && Number.isSafeInteger(n) && n >= 0) fields[key] = n;
  }
  if (details.bytes !== undefined && Number.isSafeInteger(details.bytes) && details.bytes >= 0) fields.bytes = details.bytes;
  if (details.mediaSeconds !== undefined && Number.isFinite(details.mediaSeconds) && details.mediaSeconds >= 0) fields.mediaSeconds = details.mediaSeconds;
  if (details.reuse === 'reused' || details.reuse === 'regenerated') fields.reuse = details.reuse;
  return fields;
}

export function emitEvent(sink: (event: OperationEvent) => void, event: OperationEvent): void {
  const report = () => writeDiagnostic('pipeline', { code: 'telemetry-failure', message: '' });
  try {
    // A void callback may in practice be an async sink.
    void Promise.resolve(sink(event)).catch(report);
  } catch {
    report();
  }
}
