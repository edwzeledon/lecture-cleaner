import { throwIfInterrupted, type OperationContext } from './operation';

/** A file producer/observer owns its local work until its callback settles. */
export async function withLocalWork<T>(ctx: OperationContext, work: () => Promise<T>): Promise<T> {
  throwIfInterrupted(ctx);
  let finished!: () => void;
  ctx.scope.track(new Promise<void>(resolve => { finished = resolve; }));
  try { return await work(); }
  finally { finished(); }
}

export type FileCheckpoint = (key: string, file: string, context?: OperationContext) => Promise<void>;
