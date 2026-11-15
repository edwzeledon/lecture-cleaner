import { describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { producerConnectionOptions, workerConnectionOptions } from '../lib/queue/queue';
describe('external Redis URL socket interpretation',()=>{
  for(const scheme of ['redis','rediss'])it('normalizes IPv6, DB, TLS and encoded credentials for '+scheme,()=>{
    const url=scheme+'://user%40name:p%3Ass@[::1]:16379/2';
    const native=new Redis(url,{lazyConnect:true});
    try{for(const options of [producerConnectionOptions(url),workerConnectionOptions(url)]){
      expect(options.host).toBe(native.options.host);expect(options.host).toBe('::1');
      expect(options).toMatchObject({port:16379,db:2,username:'user@name',password:'p:ss'});
      expect(options.tls).toEqual(scheme==='rediss'?{}:undefined);
    }}finally{native.disconnect();}
  });
});
