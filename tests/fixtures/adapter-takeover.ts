import { independentCleanup, cleanupRegisteredGuard } from '../helpers/independent-cleanup';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, openSync, closeSync, constants, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createCommandHost, createGuardRegistry } from '../../lib/processing/command-host';
import { createOperationContext } from '../../lib/processing/operation';
import type { GuardIdentity, WorkloadCleanupEvidence } from '../../lib/processing/command-types';
import { GuardFailureError } from '../../lib/processing/errors';

export async function auditAdapterTakeover() {
  const root = mkdtempSync(path.join(tmpdir(), 'lc-takeover-'));
  const evidence = mkdtempSync(path.join(tmpdir(), 'lc-takeover-evidence-'));
  console.info('Adapter takeover evidence '+evidence);
  const python = process.env.PYTHON || 'python3';
  const original = process.env.LC_FOUNDATION_FIXTURE;
  process.env.LC_FOUNDATION_FIXTURE = randomUUID();
  const env = { ...process.env, HOME:root, TMPDIR:root };
  const fifo = path.join(root, 'input.pdf');
  const png = path.join(root, 'output.png');
  const fodp = path.join(root, 'slides.fodp');
  const pptx = path.join(root, 'slides.pptx');
  const profile = (name: string) => '-env:UserInstallation=' + pathToFileURL(path.join(root,name)).href;
  const convert = (src:string,ext:string) => [profile('profile-'+ext),'--headless','--convert-to',ext,'--outdir',root,src];
  const ctx = createOperationContext({emit() {}});
  const audit: string[] = [];
  let cleanupFailed=false;
  try {
    execFileSync('mkfifo',[fifo,png]);
    const page = (i:number) => '<draw:page draw:name="Slide'+i+'"><draw:frame><draw:text-box><text:p>offline</text:p></draw:text-box></draw:frame></draw:page>';
    writeFileSync(fodp,'<?xml version="1.0"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation>'+Array.from({length:800},(_,i)=>page(i)).join('')+'</office:presentation></office:body></office:document>');
    const samplePng = path.join(root, 'completed.png');
    await createCommandHost().run(python, ['scripts/render_slide.py','--title','offline','--output',samplePng],ctx,{env});
    if (!readFileSync(samplePng).subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw Error('Slide did not render.');
    await createCommandHost().run('soffice',convert(fodp,'pptx'),ctx,{env});
    const cases: [string,string,string[],RegExp][] = [
      ['ffmpeg','ffmpeg',['-nostdin','-v','error','-i',fifo,'-f','null','-'],/^ffmpeg$/],
      ['ffprobe','ffprobe',['-v','error','-show_streams',fifo],/^ffprobe$/],
      ['pdftoppm','pdftoppm',['-png',fifo,path.join(root,'page')],/^pdftoppm$/],
      ['pdftotext','pdftotext',['-layout',fifo,path.join(root,'text')],/^pdftotext$/],
      ['slides',python,['scripts/render_slide.py','--title','offline','--output',png],/^python/i],
      ['edge-tts',python,['-m','edge_tts','--voice','en-US-AriaNeural','--file',fifo,'--write-media',path.join(root,'voice.mp3')],/^python/i],
      ['soffice','soffice',convert(pptx,'pdf'),process.platform==='linux' ? /^soffice\.bin$/ : /^soffice$/],
    ];
    for (const [name, command, argv, expected] of cases) {
      const registry=createGuardRegistry(),journalErrors:unknown[]=[];
      function journal(stage:string,data:unknown){try{appendFileSync(path.join(evidence,name+'.jsonl'),JSON.stringify({at:new Date().toISOString(),stage,data})+'\n',{mode:0o600});}catch(error){journalErrors.push(error);}}
      journal('case',{root,fixture:process.env.LC_FOUNDATION_FIXTURE,platform:process.platform,command,argv});
      let id: GuardIdentity | undefined, cleaned:WorkloadCleanupEvidence | undefined, uncertain = false;
      const host = createCommandHost({ registerGuard:async value=>{id=value;registry.register(value);journal('registered',value);}, onWorkloadCleaned(identity,e){cleaned=e;journal('host-receipt',{identity,e,retired:registry.cleaned(identity,e)});},
        onCleanupUncertain(){uncertain=true;journal('uncertain',id);} });
      let ended = false;
      const commandResult = host.run(command,argv,ctx,{env}).catch(e=>e).finally(()=>{ended=true;});
      type Row = [number,string,boolean,number,number];
      let observed: Row[] = [];
      let writer: number | undefined;
      const readsFifo = name === 'edge-tts';
      // Nonblocking writer admission proves the real adapter opened its input.
      // Keep it open with no bytes until termination, including for Edge TTS.
      function readyForInput() {
        if (!readsFifo || writer !== undefined) return true;
        try { writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK); return true; }
        catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENXIO') return false; throw err; }
      }
      const until = performance.now()+15000;
      const inspect = (entry:GuardIdentity):Row[] | null => JSON.parse(execFileSync(python,['-I','-S','tests/fixtures/observe-adapter.py',
        String(entry.pgid),entry.processStartToken,entry.guardId],{encoding:'utf8',timeout:2500}));
      async function completeSnapshot(entry: GuardIdentity): Promise<Row[]> {
        const deadline = performance.now() + 2000;
        for (;;) {
          const rows = inspect(entry);
          if (rows !== null) return rows;
          if (performance.now() >= deadline) throw Error(name+' adapter observation remained incomplete');
          await delay(20);
        }
      }
      let primary:unknown;
      try {
        while (!ended && !uncertain && performance.now()<until) {
          if (id) {
            observed=await completeSnapshot(id);
            if (observed.some(row=>expected.test(row[1])) && readyForInput()) break;
          }
          await delay(10);
        }
        if ((readsFifo && writer === undefined) || !id || !observed.some(row=>expected.test(row[1]))) throw Error(name+' not observed executing');
        if (observed.some(row=>!row[2] || row[3]!==id!.pgid || row[4]!==id!.pgid)) {
          throw Error(name+' has unverified live group members: '+JSON.stringify(observed));
        }
        journal('before-injection',{identity:id,observed});
        // Inject guard loss only. The host must perform the workload cleanup.
        execFileSync(python,['-I','-S','tests/fixtures/signal-foundation-fixture.py',String(id.pid),'SIGKILL'],{timeout:2500});
        while (!ended && !uncertain && performance.now()<until) await delay(20);
        const result = ended ? await commandResult : undefined;
        const survivors = await completeSnapshot(id);
        journal('before-harness-cleanup',{identity:id,uncertain,ended,error:result?.constructor?.name,cleaned,survivors,pending:registry.size});
        if (uncertain || !ended || !(result instanceof GuardFailureError) || cleaned?.workload!=='terminated' ||
            cleaned.guard!=='reaped' || survivors.length) {
          throw Error(name+' takeover failed: '+JSON.stringify({uncertain,ended,error:result?.constructor?.name,cleaned,survivors}));
        }
        audit.push(name+' ['+observed.map(row=>row[1]).join(',')+']');
      } catch(error) { primary=error;cleanupFailed=true;journal('primary-failure',{error:String(error),identity:id,cleaned,observed,pending:registry.size});throw error; }
      finally {
        journal('cleanup-start',{identity:id,cleaned,pending:registry.size});
        const failures=await independentCleanup([
          ()=>{if(writer!==undefined)closeSync(writer);},
          ()=>cleanupRegisteredGuard(registry,async()=>{if(id){const rows=await completeSnapshot(id);journal('cleanup-snapshot',rows);const signals=await independentCleanup(rows.map(([pid])=>()=>execFileSync(python,['-I','-S','tests/fixtures/signal-foundation-fixture.py',String(pid),'SIGKILL'],{timeout:2500})));if(signals.length)throw new AggregateError(signals);}}),
          ()=>cleanupRegisteredGuard(registry,()=>{if(id){journal('pending-leader-signal',id);execFileSync(python,['-I','-S','tests/fixtures/signal-foundation-fixture.py',String(id.pid),'SIGKILL'],{timeout:2500});}}),
        ]);
        journal('cleanup-end',{pending:registry.size,errors:failures.map(String),primary:primary?String(primary):null});
        failures.push(...journalErrors);
        if(failures.length){
          cleanupFailed=true;try{writeFileSync(path.join(root,'unresolved-'+name+'.json'),JSON.stringify({identity:id,errors:failures.map(String)}));}catch(error){failures.push(error);}
          if(!primary)throw new AggregateError(failures,'Adapter cleanup incomplete; retained '+root);
        }
      }
    }
    return audit;
  } finally {
    if (original === undefined) delete process.env.LC_FOUNDATION_FIXTURE;
    else process.env.LC_FOUNDATION_FIXTURE=original;
    if(!cleanupFailed)rmSync(root,{recursive:true,force:true});
  }
}
