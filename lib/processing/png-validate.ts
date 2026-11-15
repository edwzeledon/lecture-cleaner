import fs from 'fs';
import { inflateSync } from 'zlib';

// Bound both the encoded input and decoded raster before allocating either.
const MAX_PNG_BYTES = 256 * 1024 * 1024;
export function validatePng(file: string): void {
  if (fs.statSync(file).size > MAX_PNG_BYTES) throw new Error('PNG exceeds resource limit');
  const data = fs.readFileSync(file);
  if (!data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid PNG');
  let pos = 8; let end = false; let header = false; let palette = false; let afterData = false;
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  const chunks: Buffer[] = [];
  while (pos + 12 <= data.length) {
    const length = data.readUInt32BE(pos); const type = data.toString('latin1', pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || pos + length + 12 > data.length) throw new Error('Truncated PNG');
    let crc = 0xffffffff;
    for (const byte of data.subarray(pos + 4, pos + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    if (((crc ^ 0xffffffff) >>> 0) !== data.readUInt32BE(pos + 8 + length)) throw new Error('Invalid PNG checksum');
    if (type === 'IHDR') {
      if (pos !== 8 || length !== 13) throw new Error('Invalid PNG header');
      width = data.readUInt32BE(pos + 8); height = data.readUInt32BE(pos + 12);
      depth = data[pos + 16]; color = data[pos + 17]; interlace = data[pos + 20];
      const depths: Record<number, readonly number[]> = {0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
      if (!width || !height || !depths[color]?.includes(depth) || data[pos + 18] || data[pos + 19] || interlace > 1) throw new Error('Invalid PNG header');
      header = true;
    } else if (!header) throw new Error('Invalid PNG header');
    else if (type === 'PLTE') {
      if (palette || chunks.length || !length || length % 3 || length > 768 || color === 0 || color === 4 || (color === 3 && length / 3 > 2 ** depth)) throw new Error('Invalid PNG palette');
      palette = true;
    } else if (type === 'IDAT') {
      if (afterData || (color === 3 && !palette)) throw new Error('Invalid PNG data order');
      chunks.push(data.subarray(pos + 8, pos + 8 + length));
    } else if (type !== 'IEND' && type[0] === type[0].toUpperCase()) throw new Error('Unsupported PNG critical chunk');
    if (chunks.length && type !== 'IDAT') afterData = true;
    pos += length + 12;
    if (type === 'IEND') { if (length) throw new Error('Invalid PNG end'); end = true; break; }
  }
  if (!header || !end || pos !== data.length || !chunks.length) throw new Error('Invalid PNG');
  const channels: Record<number, number> = {0:1,2:3,3:1,4:2,6:4};
  const rows: Array<{bytes:number;count:number}> = [];
  let expected = 0;
  for (const [x,y,dx,dy] of interlace ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]]) {
    const w = Math.max(0, Math.ceil((width-x)/dx)), h = Math.max(0, Math.ceil((height-y)/dy));
    if (!w || !h) continue;
    const bytes = 1 + Math.ceil(w * channels[color] * depth / 8);
    expected += bytes * h;
    if (!Number.isSafeInteger(expected) || expected > MAX_PNG_BYTES) throw new Error('PNG exceeds resource limit');
    rows.push({bytes,count:h});
  }
  const compressed = Buffer.concat(chunks);
  const result = inflateSync(compressed, {maxOutputLength:expected,info:true}) as unknown as {buffer:Buffer;engine:{bytesWritten:number}};
  if (result.buffer.length !== expected || result.engine.bytesWritten !== compressed.length) throw new Error('Incomplete PNG raster');
  let offset = 0;
  for (const row of rows) for (let i = 0; i < row.count; i++, offset += row.bytes) {
    if (result.buffer[offset] > 4) throw new Error('Invalid PNG row filter');
  }
}
