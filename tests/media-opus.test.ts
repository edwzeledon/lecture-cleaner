import { describe, expect, it } from 'vitest';
import { opusHeader } from '../lib/processing/media-opus';
function dump(header:Buffer){const lines=[];for(let i=0;i<header.length;i+=16)lines.push(i.toString(16).padStart(8,'0')+': '+header.subarray(i,i+16).toString('hex')+'  .');return lines.join('\n');}
function header(channels=2,family=0){const bytes=Buffer.alloc(family?21+channels:19);bytes.write('OpusHead');bytes[8]=1;bytes[9]=channels;bytes[18]=family;if(family){bytes[19]=channels;bytes[20]=0;for(let i=0;i<channels;i++)bytes[21+i]=i;}return bytes;}
describe('direct OpusHead parser regression sensitivity',()=>{
  it('rejects raw signature high bits, short headers and invalid version/channel fields directly',()=>{
    for(const change of [(b:Buffer)=>{b[0]|=128;},(b:Buffer)=>{b[8]=16;},(b:Buffer)=>{b[9]=0;}]){const bytes=header();change(bytes);expect(()=>opusHeader(dump(bytes))).toThrow();}
    for(let n=1;n<19;n++)expect(()=>opusHeader(dump(header().subarray(0,n)))).toThrow();
  });
  it('validates family 0 and family 2 for every nonzero byte channel count',()=>{
    const ambisonic=(n:number)=>n>0&&n<=225&&Number.isInteger(Math.sqrt(n));
    for(let channels=1;channels<=255;channels++){
      if(channels<=2)expect(opusHeader(dump(header(channels)))[9]).toBe(channels);else expect(()=>opusHeader(dump(header(channels)))).toThrow();
      const run=()=>opusHeader(dump(header(channels,2)));
      if(ambisonic(channels)||ambisonic(channels-2))expect(run()[9]).toBe(channels);else expect(run).toThrow();
    }
  });
  it('rejects each invalid mapping layout directly rather than via container comparison',()=>{
    for(const change of [(b:Buffer)=>{b[19]=0;},(b:Buffer)=>{b[20]=3;},(b:Buffer)=>{b[19]=255;b[20]=1;},(b:Buffer)=>{b[21]=2;}]){
      const bytes=header(2,1);change(bytes);expect(()=>opusHeader(dump(bytes))).toThrow();
    }
    expect(()=>opusHeader(dump(header(4,2).subarray(0,-1)))).toThrow();
  });
});
