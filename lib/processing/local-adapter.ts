import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigurationError, GuardFailureError, InputError, isInterruption, OutputLimitError } from './errors';
import { safeDiagnostic } from './diagnostics';
import { createOperationContext, runOperation, throwIfInterrupted, type OperationContext, type OperationName } from './operation';
import { runCommand } from './subprocess';

// Only local work belongs here. Its completion includes closing files and
// deleting temporary inputs after the guarded command has verified termination.
export async function runLocalAdapter<T>(
  context: OperationContext | undefined, operation: OperationName, work: (ctx: OperationContext) => Promise<T>,
): Promise<T> {
  const root = context ?? createOperationContext();
  try {
    return await runOperation(root, operation, async ctx => {
      let release!: () => void;
      ctx.scope.track(new Promise<void>(resolve => { release = resolve; }));
      try {
        return await work(ctx);
      } catch (error) {
        throwIfInterrupted(ctx);
        if (isInterruption(error) || error instanceof ConfigurationError || error instanceof InputError ||
            error instanceof OutputLimitError || error instanceof GuardFailureError) throw error;
        throw new Error(safeDiagnostic(error).message);
      } finally { release(); }
    });
  } finally {
    if (!context) await root.scope.close();
  }
}

async function inspectorUnavailable(): Promise<boolean> {
  // A missing Python also prevents guard identity inspection, before the
  // payload has an opportunity to report ENOENT. Check only on guard failure.
  const python = process.env.PYTHON || 'python3';
  const paths = python.includes('/') ? [python] :
    (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter).map(dir => path.join(dir, python));
  for (const candidate of paths) {
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') return false;
    }
  }
  return true;
}

export async function runAdapterCommand(command: string, args: string[], ctx: OperationContext) {
  throwIfInterrupted(ctx);
  try {
    const result = await runCommand(command, args, ctx);
    throwIfInterrupted(ctx);
    return result;
  } catch (error) {
    throwIfInterrupted(ctx);
    if ((error instanceof Error && 'code' in error && error.code === 'ENOENT') ||
        (error instanceof GuardFailureError && await inspectorUnavailable())) {
      throwIfInterrupted(ctx);
      throw new ConfigurationError(safeDiagnostic(new ConfigurationError()).message);
    }
    throw error;
  }
}

export function checkExecutable(command: string, args: string[], context?: OperationContext): Promise<boolean> {
  return runLocalAdapter(context, 'dependency', async ctx => {
    try {
      await runAdapterCommand(command, args, ctx);
      return true;
    } catch (error) {
      throwIfInterrupted(ctx);
      if (isInterruption(error) || error instanceof GuardFailureError || error instanceof OutputLimitError) throw error;
      return false;
    }
  });
}

// The calling local adapter has already registered its cleanup barrier.
export async function withPrivateDirectory<T>(
  prefix: string, ctx: OperationContext, work: (directory: string) => Promise<T>, parent = os.tmpdir(),
): Promise<T> {
  throwIfInterrupted(ctx);
  const directory = await fs.mkdtemp(path.join(parent, prefix));
  try {
    throwIfInterrupted(ctx);
    return await work(directory);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
