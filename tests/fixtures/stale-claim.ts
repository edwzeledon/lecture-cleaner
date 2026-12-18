import fs from 'fs/promises';
import path from 'path';
import { claimRun, completeRun } from '../../lib/db/job-runs';
import { selectArtifact } from '../../lib/db/artifacts';
import { closeDatabase } from '../../lib/db/client';
import { observeSqliteBusy } from './sqlite-observer';

async function main() {
  const root = process.env.RECOVERY_TEST_ROOT!;
  observeSqliteBusy(path.join(root, 'sqlite-busy'));
  const jobId = process.env.CLAIM_JOB_ID!;
  const generation = Number(process.env.CLAIM_GENERATION);
  const token = 'stale-process-token';
  const claim = claimRun(jobId, generation, token, Date.now());
  await fs.writeFile(path.join(root, 'stale-claimed'), claim.status);
  while (await fs.access(path.join(root, 'stale-release')).then(() => false, () => true)) await new Promise(r => setTimeout(r, 50));
  const run = { jobId, generation, token };
  const artifact = { ...run, producerToken: token, logicalKey: 'final_video', outcome: 'available' as const,
    filePath: path.join(root, 'stale.mp4'), sha256: 'stale', size: 1, fingerprint: 'stale' };
  const selected = selectArtifact(run, artifact);
  const completed = completeRun(run, { artifacts: [artifact], duration: 1 });
  await fs.writeFile(path.join(root, 'stale-result'), JSON.stringify({ selected, completed }));
  closeDatabase();
}
void main();
