import { expect, it } from 'vitest';
import { independentCleanup } from './helpers/independent-cleanup';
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
