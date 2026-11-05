// Test-only processor exercises the actual worker, lease, and artifact APIs.
import fs from 'fs/promises';
import path from 'path';
import { createLectureQueue } from '../../lib/queue/queue';
import { createLectureWorker } from '../../lib/queue/worker';
import { getSelectedArtifact, publishArtifact, hashFile } from '../../lib/processing/artifact-store';
import { completeRun, updateRunProgress } from '../../lib/db/job-runs';
import { closeDatabase } from '../../lib/db/client';

async function main() {
  const root = process.env.RECOVERY_TEST_ROOT!;
  const queue = createLectureQueue();
  const runtime = await createLectureWorker({ queue, processor: async run => {
    const scriptQuizCase = await fs.access(path.join(root, 'script-quiz-case')).then(() => true, () => false);
    if (scriptQuizCase) {
      let script = await getSelectedArtifact(run.jobId, 'script', 'fixture-script-v1');
      if (!script) {
        const temp = path.join(root, `script-${run.token}.json`);
        await fs.writeFile(temp, '{"fixture":"script"}');
        const published = await publishArtifact(run, 'script', temp, 'fixture-script-v1', async file => { JSON.parse(await fs.readFile(file, 'utf8')); });
        if (published === 'lost-ownership') throw new Error('script lost ownership');
        script = published;
      }
      if (script.outcome !== 'available') throw new Error('script unavailable');
      await fs.writeFile(path.join(root, 'script-selected'), script.filePath);
    }
    updateRunProgress(run, 'AUDIO_SYNTHESIS', 50, 'test audio');
    const key = 'audio/0', fingerprint = 'fixture-audio-v1';
    let selected = await getSelectedArtifact(run.jobId, key, fingerprint);
    if (!selected) {
      const temp = path.join(root, `audio-${run.token}.tmp`);
      await fs.writeFile(temp, 'fixture-audio');
      try {
        await fs.access(path.join(root, 'hold-audio-write'));
        await fs.writeFile(path.join(root, 'audio-written'), temp);
        while (true) {
          try { await fs.access(path.join(root, 'hold-audio-write')); } catch { break; }
          await new Promise(r => setTimeout(r, 100));
          run.signal.throwIfAborted();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const published = await publishArtifact(run, key, temp, fingerprint, async () => {});
      if (published === 'lost-ownership') throw new Error('audio lost ownership');
      selected = published;
    }
    if (selected?.outcome !== 'available') throw new Error('audio not selected');
    if (scriptQuizCase && !await getSelectedArtifact(run.jobId, 'quiz', 'fixture-quiz-v1')) {
      const temp = path.join(root, `quiz-${run.token}.json`);
      await fs.writeFile(temp, '{"fixture":"quiz"}');
      const quiz = await publishArtifact(run, 'quiz', temp, 'fixture-quiz-v1', async file => { JSON.parse(await fs.readFile(file, 'utf8')); });
      if (quiz === 'lost-ownership') throw new Error('quiz lost ownership');
    }
    await fs.writeFile(path.join(root, 'audio-selected'), selected.filePath);
    while (true) {
      try { await fs.access(path.join(root, 'release')); break; } catch { await new Promise(r => setTimeout(r, 100)); }
      run.signal.throwIfAborted();
    }
    updateRunProgress(run, 'VIDEO_RENDER', 90, 'test render');
    await fs.writeFile(path.join(root, 'render-start'), run.token);
    while (true) {
      try { await fs.access(path.join(root, 'render-release')); break; } catch { await new Promise(r => setTimeout(r, 100)); }
      run.signal.throwIfAborted();
    }
    const output = path.join(process.env.OUTPUTS_DIR!, run.jobId, `fixture-package-${run.token}`);
    await fs.mkdir(output, { recursive: true });
    const artifacts = [];
    for (const [logicalKey, filename, bytes] of [['final_video', 'condensed_lecture.mp4', 'fixture-video'], ['scenes_manifest', 'scenes.json', '{}']] as const) {
      const filePath = path.join(output, filename);
      await fs.writeFile(filePath, bytes);
      artifacts.push({ jobId: run.jobId, logicalKey, outcome: 'available' as const, filePath,
        sha256: await hashFile(filePath), size: Buffer.byteLength(bytes), fingerprint: logicalKey,
        producerToken: run.token, generation: run.generation });
    }
    await fs.writeFile(path.join(root, 'package-written'), output);
    while (true) {
      try { await fs.access(path.join(root, 'package-release')); break; } catch { await new Promise(r => setTimeout(r, 100)); }
      run.signal.throwIfAborted();
    }
    if (!completeRun(run, { artifacts, duration: 1 })) throw new Error('completion lost ownership');
  } });
  await fs.writeFile(path.join(root, 'worker-ready'), String(process.pid));
  const stop = async () => { await runtime.close(); await queue.close(); closeDatabase(); };
  process.once('SIGTERM', () => { void stop(); });
  process.once('SIGINT', () => { void stop(); });
}
void main();
