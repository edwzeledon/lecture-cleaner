import fs from 'fs';
import { inflateSync } from 'zlib';

export function validatePng(file: string): void {
  const data = fs.readFileSync(file);
  if (!data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid PNG');
  let pos = 8; let end = false; let header = false; const chunks: Buffer[] = [];
  while (pos + 12 <= data.length) {
    const length = data.readUInt32BE(pos); const type = data.toString('ascii', pos + 4, pos + 8);
    if (pos + length + 12 > data.length) throw new Error('Truncated PNG');
    let crc = 0xffffffff;
    for (const byte of data.subarray(pos + 4, pos + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    if (((crc ^ 0xffffffff) >>> 0) !== data.readUInt32BE(pos + 8 + length)) throw new Error('Invalid PNG checksum');
    if (type === 'IHDR') {
      if (pos !== 8 || length !== 13 || !data.readUInt32BE(pos + 8) || !data.readUInt32BE(pos + 12)) throw new Error('Invalid PNG header');
      header = true;
    }
    if (type === 'IDAT') chunks.push(data.subarray(pos + 8, pos + 8 + length));
    pos += length + 12;
    if (type === 'IEND') { end = true; break; }
  }
  if (!header || !end || pos !== data.length || !chunks.length || !inflateSync(Buffer.concat(chunks)).length) throw new Error('Invalid PNG');
}
