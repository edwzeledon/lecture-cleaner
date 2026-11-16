import { afterAll, afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { validatePng } from '../lib/processing/png-validate';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'png-raster-'));
afterAll(()=>fs.rmSync(root,{recursive:true,force:true}));
afterEach(()=>{for(const name of fs.readdirSync(root))fs.unlinkSync(path.join(root,name));});
function chunk(type:string,data:Buffer) {
  const body=Buffer.concat([Buffer.from(type),data]);let crc=0xffffffff;
  for(const byte of body){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^(crc&1?0xedb88320:0);}
  const result=Buffer.alloc(data.length+12);result.writeUInt32BE(data.length);body.copy(result,4);result.writeUInt32BE((crc^0xffffffff)>>>0,result.length-4);return result;
}
function image(width:number,height:number,depth:number,color:number,raster:Buffer,interlace=0,padding=Buffer.alloc(0)) {
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=depth;header[9]=color;header[12]=interlace;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),...(color===3?[chunk('PLTE',Buffer.alloc(6))]:[]),chunk('IDAT',Buffer.concat([deflateSync(raster),padding])),chunk('IEND',Buffer.alloc(0))]);
}
function verify(data:Buffer){const file=path.join(root,'image.png');fs.writeFileSync(file,data);return ()=>validatePng(file);}
describe('complete PNG raster validation',()=>{
  it('rejects a CRC-valid nonempty inflated prefix for declared rows',()=>{
    expect(verify(image(2,2,8,2,Buffer.alloc(7)))).toThrow();
  });
  it('accepts final IDAT padding after a complete zlib stream but rejects truncated padded rows',()=>{
    expect(verify(image(1,2,8,2,Buffer.alloc(8),0,Buffer.from([0,255,1])))).not.toThrow();
    expect(verify(image(1,2,8,2,Buffer.alloc(4),0,Buffer.from([0])))).toThrow();
  });
  it('rejects excess scanlines and invalid per-row filters',()=>{
    expect(verify(image(1,1,8,2,Buffer.alloc(8)))).toThrow();
    expect(verify(image(1,1,8,2,Buffer.from([5,0,0,0])))).toThrow();
  });
  it('rejects a CRC-valid truncated zlib stream and encoded inputs beyond the bound',()=>{
    const valid=image(1,2,8,2,Buffer.alloc(8)),length=valid.readUInt32BE(33);
    expect(verify(Buffer.concat([valid.subarray(0,33),chunk('IDAT',valid.subarray(41,41+length-1)),chunk('IEND',Buffer.alloc(0))]))).toThrow();
    const file=path.join(root,'oversize.png'),fd=fs.openSync(file,'w');
    try{fs.ftruncateSync(fd,256*1024*1024+1);}finally{fs.closeSync(fd);}
    expect(()=>validatePng(file)).toThrow('PNG exceeds resource limit');
  });
  for(const [color,channels,depths] of [[0,1,[1,2,4,8,16]],[2,3,[8,16]],[3,1,[1,2,4,8]],[4,2,[8,16]],[6,4,[8,16]]] as const)
    for(const depth of depths)it(`accepts complete color ${color}, depth ${depth}, packed rows`,()=>{
      expect(verify(image(3,2,depth,color,Buffer.alloc(2*(1+Math.ceil(3*channels*depth/8)))))).not.toThrow();
    });
  it('accepts all seven Adam7 passes including reduced empty passes',()=>{
    for(const width of [1,2,3,8,9])for(const height of [1,2,3,8,9]){
      let size=0;
      for(const [x,y,dx,dy] of [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]]){
        const w=Math.max(0,Math.ceil((width-x)/dx)),h=Math.max(0,Math.ceil((height-y)/dy));if(w&&h)size+=h*(1+Math.ceil(w*3));
      }
      expect(verify(image(width,height,8,2,Buffer.alloc(size),1))).not.toThrow();
      expect(verify(image(width,height,8,2,Buffer.alloc(size-1),1))).toThrow();
    }
  });
  it('rejects illegal header layouts and unreasonable inflation before allocation',()=>{
    for(const [depth,color,interlace] of [[1,2,0],[8,1,0],[8,2,2]])expect(verify(image(1,1,depth,color,Buffer.alloc(4),interlace))).toThrow();
    expect(verify(image(0xffffffff,0xffffffff,16,6,Buffer.from([0])))).toThrow();
  });
});
