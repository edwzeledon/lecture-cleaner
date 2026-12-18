import type { JobStage } from '@/lib/types';
import { isJobActive } from '@/lib/job-display';

/** Subscribe only while the latest known job state is nonterminal. */
export function pollActiveJob(
  getStatus: () => JobStage | undefined,
  load: () => Promise<void>,
  isStopped: () => boolean = () => false,
): () => void {
  if (isStopped() || !isJobActive(getStatus())) return () => {};
  const interval = setInterval(() => {
    if (isStopped() || !isJobActive(getStatus())) { clearInterval(interval); return; }
    void load();
  }, 2000);
  return () => clearInterval(interval);
}

/** Apply the authoritative retry result before attempting a fallible refresh. */
export async function applyRetryAndRefresh<T>(
  response: Pick<Response, 'json'>,
  accept: (body: T) => void,
  refresh: () => Promise<void>,
): Promise<void> {
  const body: T = await response.json();
  accept(body);
  await refresh();
}
