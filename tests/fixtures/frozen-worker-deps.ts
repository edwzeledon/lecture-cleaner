import fs from 'node:fs/promises';
import { existsSync,appendFileSync,readFileSync } from 'node:fs';
import path from 'node:path';
import type { OrchestratorDeps } from '../../lib/processing/orchestrator';
import { abortableDelay } from '../../lib/processing/operation';
import { launcherCheckpoint } from './launcher-checkpoint';
import { runCommand } from '../../lib/processing/subprocess';

const root = process.env.RECOVERY_TEST_ROOT!;
// Observe the real worker IPC protocol without acting as a supervisor.
if (process.send) {
  const original = process.send;
  process.send = function (...args: Parameters<typeof original>) {
    const message = args[0] as {protocol?:number;type?:string};
    if (message?.protocol===1) appendFileSync(path.join(root,'worker-ipc.jsonl'),
      JSON.stringify({at:Date.now(),pid:process.pid,message})+'\n');
    return original.apply(process,args);
  } as typeof original;
}

const script = { scenes: [
  { sectionTitle: 'Overview', slideTitle: 'Overview', slideBullets: ['Sorting'], narration: 'This review covers sorting.' },
  { sectionTitle: 'Merge sort', originalSlide: 2, narration: 'This diagram shows merging.' },
  { sectionTitle: 'Key takeaways', slideTitle: 'Takeaways', slideBullets: ['Compare'], narration: 'Remember the key idea.' },
], qa: [{ question: 'What does merging do?', answer: 'It combines sorted halves.', timestamp: 1 }] };
export const frozenWorkerDeps: OrchestratorDeps = {
  generator: {
    async generateJson() { throw new Error('unexpected text generation'); },
    async generateJsonWithDocument(prompt, _pdf, ctx) {
      if (!ctx) throw new Error('Missing model context');
      await fs.appendFile(path.join(root, 'model-requests.jsonl'), JSON.stringify({pid:process.pid,...ctx.identity})+'\n');
      const action = await fs.readFile(path.join(root, 'model-control-'+ctx.identity.jobId), 'utf8')
        .catch(() => fs.readFile(path.join(root, 'model-control'), 'utf8').catch(() => ''));
      if (action === 'error-canary') {
        await runCommand(process.execPath,['-e',"console.log('PRIVATE_STDOUT_CANARY');console.error('PRIVATE_STDERR_CANARY');"],ctx);
        appendFileSync(path.join(root,'raw-canary-reached.jsonl'),JSON.stringify({pid:process.pid,...ctx.identity})+'\n');
        throw new Error('PRIVATE_PROVIDER_CANARY https://user:PRIVATE_CREDENTIAL_CANARY@private.invalid/raw PRIVATE_LECTURE_CANARY');
      }
      if (action === 'hold') {
        await fs.writeFile(path.join(root, 'model-reached'), JSON.stringify({pid:process.pid,...ctx.identity}));
        await abortableDelay(120_000, ctx);
      } else if (action === 'guard') {
        await runCommand(process.execPath, ['--experimental-strip-types', 'tests/fixtures/stubborn-process.ts', root], ctx, {env:{...process.env,LC_TEST_RUN:JSON.stringify({...ctx.identity,workerPid:process.pid})}});
      }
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
  tts: { name: 'fixture-tts-v1', async synthesize(_text, output, ctx) {
    if (!ctx) throw new Error('Missing audio context');
    await launcherCheckpoint('synthesis', output, ctx);
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '1', '-q:a', '9', '-y', output], ctx);
  } },
  checkpoint: launcherCheckpoint,
  operationEvents(event) {
    console.info(JSON.stringify(event));
    appendFileSync(path.join(root, 'operation-events.jsonl'), JSON.stringify({...event,pid:process.pid})+'\n');
    if (event.operation === 'db-completion' && event.outcome === 'success' && existsSync(path.join(root, 'stop-at-commit'))) {
      const owner = readFileSync(path.join(root, 'stop-at-commit'),'utf8').trim();
      if (/^\d+$/.test(owner)) process.kill(Number(owner),'SIGINT');
      else process.emit('SIGTERM');
    }
  },
};
