import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { throwIfInterrupted, type OperationContext } from './operation';

interface Box { type: string; data: number; end: number }
interface Edit { start: number; end: number }
export interface TrackEdits { ranges: Edit[]; roundingSeconds: number }

const invalid = () => new Error('Invalid MP4 presentation edit.');
const maxEditRecords = 4096;
const maxBoxHeaders = 65536;

async function inspect(file: FileHandle, ctx: OperationContext, requiredIds: number[]) {
  const stat = await file.stat();
  if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw invalid();
  let headers = 0, records = 0;
  async function read(at: number, bytes: number) {
    throwIfInterrupted(ctx);
    const buffer = Buffer.allocUnsafe(bytes);
    if ((await file.read(buffer, 0, bytes, at)).bytesRead !== bytes) throw invalid();
    return buffer;
  }
  // Only descend the fixed moov/trak/{mdia,edts} hierarchy. Skip mdat and
  // sample-table payloads positionally, including 64-bit extended boxes.
  async function* boxes(begin: number, end: number): AsyncGenerator<Box> {
    let at = begin;
    while (at < end) {
      if (++headers > maxBoxHeaders || end - at < 8) throw invalid();
      const header = await read(at, 8);
      let size = header.readUInt32BE(0), length = 8;
      if (size === 1) {
        if (end - at < 16) throw invalid();
        size = Number((await read(at + 8, 8)).readBigUInt64BE()); length = 16;
      } else if (size === 0) size = end - at;
      if (!Number.isSafeInteger(size) || size < length || size > end - at) throw invalid();
      yield { type: header.toString('latin1', 4, 8), data: at + length, end: at + size };
      at += size;
    }
  }
  async function child(box: Box, type: string) {
    for await (const item of boxes(box.data, box.end)) if (item.type === type) return item;
  }
  // Track ID (tkhd) and timescale (mvhd/mdhd) both follow the versioned
  // creation and modification times in their respective full boxes.
  async function headerValue(box: Box | undefined) {
    if (!box || box.end - box.data < 16) throw invalid();
    const prefix = await read(box.data, Math.min(24, box.end - box.data));
    const version = prefix[0];
    if (version > 1 || (version === 1 && prefix.length < 24)) throw invalid();
    const value = prefix.readUInt32BE(version ? 20 : 12);
    if (!value) throw invalid();
    return value;
  }
  const movie = await child({ type: '', data: 0, end: stat.size }, 'moov');
  if (!movie) throw invalid();
  const movieScale = await headerValue(await child(movie, 'mvhd'));
  const fragmented = Boolean(await child(movie, 'mvex'));
  const tracks = new Map<number, TrackEdits | undefined>();
  for await (const track of boxes(movie.data, movie.end)) {
    if (track.type !== 'trak') continue;
    const id = await headerValue(await child(track, 'tkhd'));
    if (!requiredIds.includes(id)) continue;
    if (tracks.has(id)) throw invalid();
    tracks.set(id, undefined);
    const edits = await child(track, 'edts');
    const list = edits && await child(edits, 'elst');
    if (!list) continue;
    const media = await child(track, 'mdia');
    const mediaScale = await headerValue(media && await child(media, 'mdhd'));
    if (list.end - list.data < 8) throw invalid();
    const prefix = await read(list.data, 8);
    const version = prefix[0], count = prefix.readUInt32BE(4);
    const width = version === 1 ? 20 : 12;
    records += count;
    if (version > 1 || records > maxEditRecords || list.end - list.data !== 8 + count * width) throw invalid();
    const entries = await read(list.data + 8, count * width);
    const ranges: Edit[] = [];
    for (let at = 0; at < entries.length; at += width) {
      const duration = version ? Number(entries.readBigUInt64BE(at)) : entries.readUInt32BE(at);
      const mediaTime = version ? Number(entries.readBigInt64BE(at + 8)) : entries.readInt32BE(at + 4);
      if (!Number.isSafeInteger(duration) || !Number.isSafeInteger(mediaTime) || mediaTime < -1) throw invalid();
      if (mediaTime === -1) continue; // empty timeline segment
      if (duration === 0) {
        // A fragmented movie can leave its last segment's duration open
        // until the fragments finish. Its media start still needs coverage.
        if (fragmented && at + width === entries.length) ranges.push({ start: mediaTime / mediaScale, end: Infinity });
        continue;
      }
      const rate = entries.readInt32BE(at + width - 4) / 65536;
      const start = mediaTime / mediaScale, end = start + duration / movieScale * rate;
      ranges.push({ start: Math.min(start, end), end: Math.max(start, end) });
    }
    if (!ranges.length) throw invalid();
    tracks.set(id, { ranges: ranges.sort((a, b) => a.start - b.start), roundingSeconds: 1 / movieScale + 1 / mediaScale });
  }
  if (tracks.size !== requiredIds.length) throw invalid();
  return tracks;
}

export async function readTrackEdits(input: string, ctx: OperationContext, ids: number[]) {
  let release!: () => void;
  ctx.scope.track(new Promise<void>(resolve => { release = resolve; }));
  try {
    const file = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
    try { return await inspect(file, ctx, ids); }
    finally { await file.close(); }
  } finally { release(); }
}

// A nonempty edit needs a physical frame/sample inside it and both ends
// inside the decoded track. An empty lead-in has no media-time requirement.
// Decoders output presentation-ordered frames. Visit each edit only once.
export function editCoverage(edits: TrackEdits) {
  let next = 0;
  return {
    frame(start: number, end: number) {
      while (next < edits.ranges.length && edits.ranges[next].start < end) {
        const range = edits.ranges[next++];
        if (range.end < start || (range.end === start && range.start !== range.end)) throw invalid();
      }
    },
    check(start: number, end: number) {
      const slack = edits.roundingSeconds;
      if (next !== edits.ranges.length || edits.ranges.some(range => range.start < start - slack || (range.end !== Infinity && range.end > end + slack))) throw invalid();
    },
  };
}
