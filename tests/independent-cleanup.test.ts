import { expect, it } from 'vitest';
import { independentCleanup, cleanupRegisteredGuard } from './helpers/independent-cleanup';
import { createCommandHost, createGuardRegistry } from '../lib/processing/command-host';
import { createOperationContext } from '../lib/processing/operation';
import { ShutdownError } from '../lib/processing/errors';
it.each(['terminated','never-started'] as const)('does not re-signal a real host registration retired by its %s receipt',async workload=>{
  const registry=createGuardRegistry(),abort=new AbortController();let receipt:unknown;
  const host=createCommandHost({registerGuard:async id=>{registry.register(id);if(workload==='never-started')abort.abort(new ShutdownError());},onWorkloadCleaned(id,e){receipt=e;expect(registry.cleaned(id,e)).toBe(true);}});
  const ctx=createOperationContext({signal:abort.signal,emit(){}});
  try{await host.run(process.execPath,['-e','process.exit(0)'],ctx);}catch(error){if(workload!=='never-started')throw error;expect(error).toBeInstanceOf(ShutdownError);}finally{await ctx.scope.close();}
  expect(receipt).toMatchObject({workload,guard:'reaped'});expect(registry.size).toBe(0);
  let signals=0;await cleanupRegisteredGuard(registry,()=>{signals++;});expect(signals).toBe(0);
});
it('independently attempts pending registered guard cleanup after an observation failure',async()=>{
  const registry=createGuardRegistry(),id={guardId:'fixture',pid:1234,pgid:1234,processStartToken:'birth'};registry.register(id);
  expect(registry.cleaned({...id,processStartToken:'wrong'},{guardId:id.guardId,guard:'reaped',workload:'terminated'})).toBe(false);
  let signals=0;const observation=new Error('unknown snapshot');
  const failures=await independentCleanup([()=>{throw observation;},()=>cleanupRegisteredGuard(registry,()=>{signals++;})]);
  expect(signals).toBe(1);expect(registry.size).toBe(1);expect(failures).toEqual([observation]);
});
it('retains each cleanup failure while independently attempting later owned closes',async()=>{
  const error=new Error('runtime.close failed'),events:string[]=[];
  const failures=await independentCleanup([()=>{events.push('runtime');throw error;},()=>{events.push('queue');},()=>{events.push('database');},()=>{events.push('environment');},()=>{events.push('compose');}]);
  expect(events).toEqual(['runtime','queue','database','environment','compose']);expect(failures).toEqual([error]);
});
it('still attempts authenticated leader cleanup when snapshot observation and member signaling fail',async()=>{
  const events:string[]=[],snapshot=new Error('unknown snapshot');
  const failures=await independentCleanup([async()=>{events.push('snapshot');throw snapshot;},()=>{events.push('authenticated leader');}]);
  expect(events).toEqual(['snapshot','authenticated leader']);expect(failures).toEqual([snapshot]);
});
