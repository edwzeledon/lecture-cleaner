import type { OperationName } from './operation-limits';

/** Input cannot become valid through an automatic retry. */
export class InputError extends Error {}
/** Required processing configuration is missing or invalid. */
export class ConfigurationError extends Error {}

export class OperationTimeoutError extends Error {
  constructor(readonly operation: OperationName) {
    super('Operation deadline exceeded.');
  }
}

export class ShutdownError extends Error {}
export class OwnershipLostError extends Error {}

export function isInterruption(error: unknown): error is OperationTimeoutError | ShutdownError | OwnershipLostError {
  return error instanceof OperationTimeoutError || error instanceof ShutdownError || error instanceof OwnershipLostError;
}

export class OutputLimitError extends Error {}
export class GuardFailureError extends Error {}
