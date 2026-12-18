import { updateRunProgress, type Run } from '@/lib/db';
import { OwnershipLostError } from './errors';
import type { ValidationProgress } from './media-validate';
import { throwIfInterrupted, type OperationContext } from './operation';

export function createValidationReporter(run: Run, ctx: OperationContext): (progress: ValidationProgress) => void {
  let ended = false;
  let lastWrite = -Infinity;
  void ctx.scope.drained.then(() => { ended = true; });
  return ({ stream, decodedSeconds, expectedSeconds }) => {
    if (ended || ctx.signal.aborted) return;
    throwIfInterrupted(ctx);
    const now = performance.now();
    if (now - lastWrite < 1000) return;
    const step = `Validating video — ${stream} ${decodedSeconds.toFixed(1)}s / ${expectedSeconds.toFixed(1)}s`;
    if (!updateRunProgress(run, 'VIDEO_RENDER', 94, step)) throw new OwnershipLostError('Run lost ownership');
    lastWrite = now;
  };
}
