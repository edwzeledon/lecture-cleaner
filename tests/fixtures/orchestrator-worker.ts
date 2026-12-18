import fs from 'fs/promises';
import path from 'path';
import { execFileSync } from 'child_process';
import { abortableDelay, throwIfInterrupted } from '../../lib/processing/operation';
import { ProcessingOrchestrator, type OrchestratorDeps } from '../../lib/processing/orchestrator';
import { createLectureQueue } from '../../lib/queue/queue';
import { createLectureWorker } from '../../lib/queue/worker';
import { closeDatabase } from '../../lib/db/client';
import { observeSqliteBusy } from './sqlite-observer';

const root = process.env.RECOVERY_TEST_ROOT!;
const script = { scenes: [
  { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Sorting'], narration: 'This review covers sorting.' },
  { sectionTitle: 'Merge sort', originalSlide: 2, narration: 'This diagram shows merging.' },
  { sectionTitle: 'Key takeaways', slideTitle: 'Takeaways', slideBullets: ['Compare'], narration: 'Remember the key idea.' },
], qa: [{ question: 'What does merging do?', answer: 'It combines sorted halves.', timestamp: 1 }] };
const deps = {
  generator: {
    async generateJson() { throw new Error('unexpected text generation'); },
    async generateJsonWithDocument(prompt: string) {
      if (prompt.startsWith('Plan a review-video OUTLINE')) return { totalWords: 1000, rationale: 'One topic', sections: [{ title: 'Merge sort', deckPages: [1, 2], priority: 1, wordAllocation: 1000 }] };
      if (prompt.includes('missingTopics')) return { missingTopics: [] };
      if (prompt.startsWith('The review script is missing')) return { scenes: [] };
      if (prompt.startsWith('Write ANALOGY')) return [{ sectionTitle: 'Merge sort', title: 'Sorted cards',
        bullets: ['Two sorted piles'], imagePrompt: 'Two sorted piles of cards on a table',
        narration: 'Imagine two piles of cards that are already sorted. Compare the top card of each pile and put the smaller one into a new pile. Continue until both piles have been combined into a single sorted pile.' }];
      if (prompt.startsWith('Write ACTIVE-RECALL')) return { questions: [{ sectionTitle: 'Merge sort', sceneIndex: 1, question: 'What does merge do?', choices: ['Combines sorted halves', 'Picks a pivot', 'Swaps neighbors', 'Builds a heap'], correctIndex: 0, explanation: 'It combines sorted halves.' }] };
      return script;
    },
  },
  imageGenerator: { async generateImage() { return fs.readFile(path.join(root, 'fixture.png')); } },
  tts: { name: 'fixture-tts-v1', async synthesize(_text: string, output: string) {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '1', '-q:a', '9', '-y', output]);
  } },
  async checkpoint(key, file, ctx) {
    if (!ctx) throw new Error('Missing checkpoint context');
    throwIfInterrupted(ctx);
    const target = await fs.readFile(path.join(root, 'checkpoint-target'), 'utf8').catch(() => '');
    throwIfInterrupted(ctx);
    if (key !== target) return;
    await fs.writeFile(path.join(root, 'checkpoint-reached'), JSON.stringify({ key, file, pid: process.pid }));
    while (await fs.access(path.join(root, 'checkpoint-target')).then(() => true, () => false)) await abortableDelay(100, ctx);
  },
} as OrchestratorDeps;

async function main() {
  observeSqliteBusy(path.join(root, 'sqlite-busy'));
  const queue = createLectureQueue();
  const orchestrator = new ProcessingOrchestrator(deps);
  const runtime = await createLectureWorker({ queue, processor: async run => {
    await fs.appendFile(path.join(root, 'claims.jsonl'), `${JSON.stringify({ jobId: run.jobId, token: run.token, pid: process.pid, at: Date.now() })}\n`);
    await orchestrator.processRun(run);
  } });
  await fs.writeFile(path.join(root, 'worker-ready'), String(process.pid));
  const stop = async () => { await runtime.close(); await queue.close(); closeDatabase(); };
  process.once('SIGTERM', () => { void stop(); });
  process.once('SIGINT', () => { void stop(); });
}
void main();
