import { ConfigurationError, InputError, OperationTimeoutError, OwnershipLostError, ShutdownError } from './errors';

const messages = {
  input: 'Check the supplied lecture files and retry.',
  configuration: 'Check the required processing configuration.',
  timeout: 'The operation exceeded its configured time limit.',
  shutdown: 'Processing stopped for service shutdown.',
  'ownership-lost': 'Processing stopped because ownership changed.',
  'dependency-missing': 'Check that the required executable or file is installed and accessible.',
  'dependency-unavailable': 'Check that the required service is running and reachable.',
  'telemetry-failure': 'Operation telemetry could not be recorded.',
  'cleanup-handoff': 'Local workload cleanup transferred to the launcher for verification.',
  'cleanup-uncertain': 'Local workload cleanup could not be verified.',
  'processing-error': 'Processing failed. Check inputs and local dependencies.',
} as const;

type Code = keyof typeof messages;
type Service = 'worker' | 'web' | 'local' | 'pipeline';
type Diagnostic = { code: string; message: string };

function diagnostic(code: Code): Diagnostic {
  return { code, message: messages[code] };
}

export function safeDiagnostic(error: unknown): Diagnostic {
  if (error instanceof InputError) return diagnostic('input');
  if (error instanceof ConfigurationError) return diagnostic('configuration');
  if (error instanceof OperationTimeoutError) return diagnostic('timeout');
  if (error instanceof ShutdownError) return diagnostic('shutdown');
  if (error instanceof OwnershipLostError) return diagnostic('ownership-lost');
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'ENOENT') return diagnostic('dependency-missing');
    if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') return diagnostic('dependency-unavailable');
  }
  return diagnostic('processing-error');
}

export function writeDiagnostic(service: Service, entry: Diagnostic): void {
  try {
    const origin = ['worker', 'web', 'local', 'pipeline'].includes(service) ? service : 'pipeline';
    const code = typeof entry.code === 'string' && Object.hasOwn(messages, entry.code) ? entry.code as Code : 'processing-error';
    console.error(JSON.stringify({ service: origin, ...diagnostic(code) }));
  } catch {
    // A broken output sink cannot change the processing outcome.
  }
}
