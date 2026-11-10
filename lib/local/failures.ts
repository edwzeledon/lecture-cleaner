import { ConfigurationError } from '../processing/errors';
import { safeDiagnostic } from '../processing/diagnostics';

const messages = {
  'invalid-port': 'Set PORT to a whole number from 1 to 65535.',
  'invalid-outputs': 'Local OUTPUTS_DIR must equal the canonical project public/outputs root.',
  'launcher-lock': 'A launcher lock is live, incomplete or uncertain. Stop its owner or inspect the project/database lock before retrying.',
  'missing-google-key': 'Set GOOGLE_API_KEY in .env.local before starting local services.',
  'port-unavailable': 'The configured local port is occupied or unavailable. Free it or choose another PORT.',
  'startup-timeout': 'Startup readiness deadline exceeded. Check Redis and local processing prerequisites.',
  'service-exit': 'A local service exited unexpectedly. Check safe service diagnostics before restarting.',
  'worker-shutdown': 'Worker shutdown lacked acknowledged clean completion. Stalled recovery may be required.',
  'cleanup-uncertain': 'Local resource cleanup could not be verified. Forced or stalled recovery may be required.',
  'forced-stop': 'Forced shutdown; stalled recovery may be required.',
} as const;
export type LocalFailureCode = keyof typeof messages;
export class LocalLauncherError extends ConfigurationError {
  constructor(readonly localCode: LocalFailureCode) { super(messages[localCode]); }
}
export function localDiagnostic(error: unknown): {code:string;message:string} {
  if (error instanceof LocalLauncherError && Object.hasOwn(messages,error.localCode)) {
    return {code:error.localCode,message:messages[error.localCode]};
  }
  return safeDiagnostic(error);
}
export function writeLocalFailure(error:unknown):void {
  try {console.error(JSON.stringify({service:'local',...localDiagnostic(error)}));} catch { /* logging cannot alter cleanup */ }
}
