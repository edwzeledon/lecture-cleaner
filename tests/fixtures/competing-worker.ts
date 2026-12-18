import fs from 'fs/promises';
import path from 'path';
import { Queue, Worker } from 'bullmq';
import { createLectureWorker } from '../../lib/queue/worker';
import { producerConnectionOptions } from '../../lib/queue/queue';
import { completeRun, type Dispatch } from '../../lib/db/job-runs';
import { publishArtifact, hashFile } from '../../lib/processing/artifact-store';
import { closeDatabase } from '../../lib/db/client';

async function main() {
  const root = process.env.RECOVERY_TEST_ROOT!;
  const role = process.env.COMPETING_ROLE!;
  const queueName = process.env.COMPETING_QUEUE!;
  const queue = new Queue<Dispatch>(queueName, { connection: producerConnectionOptions() });
  queue.on('error', () => {});
  const runtime = await createLectureWorker({ queue,
    workerFactory: (_name, processor, options) => new Worker<Dispatch>(queueName, processor, options),
    processor: async run => {
      await fs.writeFile(path.join(root, `${role}-started`), JSON.stringify(run));
      const temp = path.join(root, `${role}-audio.tmp`);
      await fs.writeFile(temp, `${role}-audio-bytes`);
      const result = await publishArtifact(run, 'audio/0', temp, 'competing-audio', async () => {}, {
        afterRename: async file => {
          if (role !== 'a') return;
          await fs.writeFile(path.join(root, 'a-renamed'), file);
          while (await fs.access(path.join(root, 'a-release')).then(() => false, () => true)) await new Promise(r => setTimeout(r, 50));
        },
      });
      const output = path.join(root, `${role}-package`);
      await fs.mkdir(output, { recursive: true });
      const artifacts = [];
      for (const [logicalKey, name] of [['final_video', 'video.mp4'], ['scenes_manifest', 'scenes.json']] as const) {
        const filePath = path.join(output, name);
        const bytes = `${role}-${name}`;
        await fs.writeFile(filePath, bytes);
        artifacts.push({ jobId: run.jobId, generation: run.generation, producerToken: run.token,
          logicalKey, outcome: 'available' as const, filePath, fingerprint: name,
          sha256: await hashFile(filePath), size: Buffer.byteLength(bytes) });
      }
      const completed = completeRun(run, { artifacts, duration: 1 });
      await fs.writeFile(path.join(root, `${role}-result`), JSON.stringify({ result: typeof result === 'string' ? result : result.outcome, completed }));
      if (role === 'b' && (result === 'lost-ownership' || !completed)) throw new Error('replacement failed');
    },
  });
  await fs.writeFile(path.join(root, `${role}-ready`), String(process.pid));
  const stop = async () => { await runtime.close(); await queue.close(); closeDatabase(); };
  process.once('SIGTERM', () => { void stop(); });
}
void main();
