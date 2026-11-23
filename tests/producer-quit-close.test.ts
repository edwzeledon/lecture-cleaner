import { expect,it } from 'vitest';
import { Queue } from 'bullmq';
import { createLectureQueue,producerConnectionOptions } from '../lib/queue/queue';
import { redisQuitPeer } from './helpers/redis-quit-peer';

it.each(['ok','peer-close','error'] as const)('retains legacy pinned ready QUIT classification and joins physical end (%s)',async mode=>{
  const outcomes=[];
  for(const factory of ['legacy','owned'] as const){
    const peer=await redisQuitPeer(mode),url='redis://127.0.0.1:'+peer.port+'/3';
    const queue=factory==='legacy'?new Queue('lectures',{connection:producerConnectionOptions(url)}):createLectureQueue(url);
    queue.on('error',()=>{});
    try{
      const client=await queue.waitUntilReady();let ended=false;const physicalEnd=new Promise<void>(resolve=>client.once('end',()=>{ended=true;resolve();}));
      let failure:unknown;try{await queue.close();}catch(error){failure=error;}
      if(mode==='error'){
        expect(failure).toBeInstanceOf(Error);
        if(factory==='owned')expect(String(failure)).toContain('Producer connection close failed');
      }else{expect(failure).toBeUndefined();if(factory==='owned')expect(ended).toBe(true);await physicalEnd;expect(client.status).toBe('end');}
      expect(peer.commands.filter(args=>args[0].toLowerCase()==='quit')).toHaveLength(1);
      outcomes.push({factory,rejected:!!failure,ended});
    }finally{await peer.close();}
  }
  expect(outcomes.map(r=>r.rejected)).toEqual(mode==='error'?[true,true]:[false,false]);
});
