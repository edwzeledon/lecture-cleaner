import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { throwIfInterrupted, type OperationContext } from './operation';

const invalid = () => new Error('Invalid Opus codec delay.');

export function opusHeader(dump?: string): Buffer {
  const parts: Buffer[] = [];
  let length = 0;
  for (const line of (dump ?? '').trim().split('\n')) {
    const match = /^([0-9a-f]{8}): (.*?) {2}/i.exec(line);
    if (!match || parseInt(match[1], 16) !== length) throw invalid();
    const hex = match[2].replace(/ /g, '');
    if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw invalid();
    const bytes = Buffer.from(hex, 'hex');parts.push(bytes);length += bytes.length;
    if (length > 4096) throw invalid();
  }
  const header = Buffer.concat(parts);
  if (header.length < 19 || !header.subarray(0, 8).equals(Buffer.from('OpusHead')) || header[8] >= 16 || !header[9]) throw invalid();
  const channels = header[9], family = header[18];
  if (family === 0) {
    if (channels > 2) throw invalid();
  } else {
    // RFC 8486 family 2 uses the same table as 1/255; family 3 uses a matrix.
    const ambisonic = (count: number) => count > 0 && count <= 225 && Number.isInteger(Math.sqrt(count));
    if (![1, 2, 255].includes(family) || (family === 1 && channels > 8) ||
        (family === 2 && !ambisonic(channels) && !ambisonic(channels - 2)) || header.length < 21 + channels) throw invalid();
    const streams = header[19], coupled = header[20];
    if (!streams || coupled > streams || streams + coupled > 255 ||
        header.subarray(21, 21 + channels).some(value => value !== 255 && value >= streams + coupled)) throw invalid();
  }
  return header;
}

/** Read CodecDelay from the matching track, not the codec-private pre-skip.
 * Ambiguous matching tracks must agree; otherwise the clock is unverifiable. */
export async function matroskaOpusDelay(input: string, header: Buffer, ctx: OperationContext): Promise<number> {
  let release!: () => void;
  ctx.scope.track(new Promise<void>(resolve => { release = resolve; }));
  try {
    const file = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw invalid();
      let count = 0;
      async function read(at: number, length: number) {
        throwIfInterrupted(ctx);
        const bytes = Buffer.alloc(length);
        if ((await file.read(bytes, 0, length, at)).bytesRead !== length) throw invalid();
        return bytes;
      }
      async function* elements(begin: number, end: number): AsyncGenerator<{ id: number; data: number; end: number }> {
        let at = begin;
        while (at < end) {
          if (++count > 65536) throw invalid();
          const bytes = await read(at, Math.min(12, end - at));
          const width = (offset: number, max: number) => {
            for (let n = 1; n <= max; n++) if (bytes[offset] & (1 << (8 - n))) return n;
            throw invalid();
          };
          const idBytes = width(0, 4), sizeBytes = width(idBytes, 8);
          if (idBytes + sizeBytes > bytes.length) throw invalid();
          const id = bytes.readUIntBE(0, idBytes);
          let size = BigInt(bytes[idBytes] & ((1 << (8 - sizeBytes)) - 1));
          for (let i = 1; i < sizeBytes; i++) size = size * BigInt(256) + BigInt(bytes[idBytes + i]);
          const data = at + idBytes + sizeBytes;
          const unknown = size === (BigInt(1) << BigInt(7 * sizeBytes)) - BigInt(1);
          if (unknown && id !== 0x18538067) throw invalid();
          // A tail cut can retain the complete Tracks header inside a shortened Segment.
          // Its original endpoint is checked independently against packets by the caller.
          const stop = id === 0x18538067 ? Math.min(end, unknown ? end : data + Number(size)) : data + Number(size);
          if (!Number.isSafeInteger(stop) || stop > end) throw invalid();
          yield { id, data, end: stop };at = stop;
        }
      }
      async function uint(data: number, end: number) {
        if (end <= data || end - data > 8) throw invalid();
        let value = BigInt(0);
        for (const byte of await read(data, end - data)) value = value * BigInt(256) + BigInt(byte);
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
        return Number(value);
      }
      const delays: number[] = [];
      for await (const segment of elements(0, stat.size)) if (segment.id === 0x18538067) {
        for await (const tracks of elements(segment.data, segment.end)) if (tracks.id === 0x1654ae6b) {
          for await (const entry of elements(tracks.data, tracks.end)) if (entry.id === 0xae) {
            let type: number | undefined, codec: Buffer | undefined, privateData: { data: number; end: number } | undefined, delay = 0;
            const seen = new Set<number>();
            for await (const item of elements(entry.data, entry.end)) {
              if (![0x83, 0x86, 0x63a2, 0x56aa].includes(item.id)) continue;
              if (seen.has(item.id)) throw invalid();seen.add(item.id);
              if (item.id === 0x83) type = await uint(item.data, item.end);
              else if (item.id === 0x56aa) delay = await uint(item.data, item.end);
              else if (item.id === 0x63a2) privateData = item;
              else {
                if (item.end - item.data > 4096) throw invalid();
                codec = await read(item.data, item.end - item.data);
              }
            }
            // CodecPrivate can precede CodecID and can be much larger for an
            // unrelated track. Only a possible exact header match needs a read.
            if (type === 2 && codec?.equals(Buffer.from('A_OPUS')) && privateData && privateData.end - privateData.data === header.length &&
                (await read(privateData.data, header.length)).equals(header)) delays.push(delay);
          }
          if (!delays.length || delays.some(value => value !== delays[0])) throw invalid();
          return delays[0] / 1e9;
        }
      }
      throw invalid();
    } finally { await file.close(); }
  } finally { release(); }
}
