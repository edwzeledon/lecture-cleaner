/** Fixed, file-controlled interleavings for the frozen adapter. Never loaded in normal mode. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { abortableDelay, throwIfInterrupted, type OperationContext } from '../../lib/processing/operation';

export async function launcherCheckpoint(key: string, file: string, ctx?: OperationContext): Promise<void> {
  if (!ctx) throw new Error('Missing checkpoint context');
  const root = process.env.RECOVERY_TEST_ROOT!;
  throwIfInterrupted(ctx);
  const target = await fs.readFile(path.join(root, 'checkpoint-target'), 'utf8').catch(() => '');
  throwIfInterrupted(ctx);
  if (key !== target) return;
  await fs.writeFile(path.join(root, 'checkpoint-reached'), JSON.stringify({ key, file, pid: process.pid, ...ctx.identity }));
  while (await fs.access(path.join(root, 'checkpoint-target')).then(() => true, () => false)) await abortableDelay(50, ctx);
}

if (process.argv[2]==='--seed') void (async()=>{
  const { ProcessingOrchestrator }=await import('../../lib/processing/orchestrator');
  const { getJob,markInputsReady,closeDatabase }=await import('../../lib/db');
  const root=process.env.RECOVERY_TEST_ROOT!;
  const id=await new ProcessingOrchestrator().prepareJob({slides:{name:'fixture.pdf',content:await fs.readFile(path.join(root,'fixture.pdf'))},lectureContext:{}});
  const dispatch=markInputsReady(id,getJob(id)!);
  if(process.argv[3]!=='--no-enqueue'){
    const {createLectureQueue}=await import('../../lib/queue/queue');const {enqueueDispatch}=await import('../../lib/queue/dispatch');
    const queue=createLectureQueue();try{await enqueueDispatch(dispatch,queue);}finally{await queue.close();}
  }
  closeDatabase();console.info(id);
})().catch(()=>{process.exitCode=1;});
