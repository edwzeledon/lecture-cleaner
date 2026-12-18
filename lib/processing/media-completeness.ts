import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { throwIfInterrupted, type OperationContext } from './operation';

export interface StreamExpectation {
  kind: 'audio' | 'video';
  declaredFrames?: number;
  declaredSamples?: number;
  sampleRate?: number;
  framePeriodSeconds?: number;
  timeBase: { num: number; den: number };
  durationSeconds: number;
  durationBasis: 'independently-declared' | 'estimated-from-content';
  primingSamples: number;
  paddingSamples: number;
}
export interface DecodedEvidence { frames?: number; samples?: number; startSeconds: number; endSeconds: number }

function positive(value: number) { return Number.isFinite(value) && value > 0; }
function count(value: number) { return Number.isSafeInteger(value) && value >= 0; }

export function checkCompleteness(expected: StreamExpectation, decoded: DecodedEvidence): void {
  const { declaredFrames, declaredSamples, primingSamples, paddingSamples, framePeriodSeconds } = expected;
  const fail = () => {
    // Numeric evidence stays attached to the internal error. Public diagnostics
    // expose neither media metadata nor command output.
    throw Object.assign(new Error('Media stream evidence is incomplete or inconsistent.'), { evidence: {
      method: declaredSamples !== undefined ? 2 : declaredFrames !== undefined ? 1 : expected.durationBasis === 'independently-declared' ? 3 : 0,
      primingSamples, paddingSamples, declaredFrames, declaredSamples, decodedFrames: decoded.frames, decodedSamples: decoded.samples,
    } });
  };
  const span = decoded.endSeconds - decoded.startSeconds;
  if (!positive(expected.durationSeconds) || !positive(span) ||
      !positive(expected.timeBase.num) || !positive(expected.timeBase.den) ||
      !Number.isSafeInteger(expected.timeBase.num) || !Number.isSafeInteger(expected.timeBase.den) ||
      !count(primingSamples) || !count(paddingSamples) ||
      (framePeriodSeconds !== undefined && !positive(framePeriodSeconds))) fail();
  const actual = expected.kind === 'audio' ? decoded.samples : decoded.frames;
  if (!actual || !count(actual)) fail();
  if (declaredFrames !== undefined && (!count(declaredFrames) || declaredFrames !== decoded.frames)) fail();
  if (declaredSamples !== undefined && (!count(declaredSamples) || !positive(expected.sampleRate ?? 0) ||
      declaredSamples - primingSamples - paddingSamples !== decoded.samples)) fail();
  if (expected.durationBasis === 'independently-declared') {
    const rounding = Math.min(0.1, 2 * (framePeriodSeconds ?? expected.timeBase.num / expected.timeBase.den));
    if (span + rounding + Number.EPSILON * expected.durationSeconds < expected.durationSeconds) fail();
  }
}

function mpegHeader(header: Buffer) {
  const [sync, flags, rate, layout] = header;
  const version = (flags >> 3) & 3;
  const bitrateIndex = rate >> 4, frequencyIndex = (rate >> 2) & 3;
  if (sync !== 0xff || (flags & 0xe0) !== 0xe0 || version === 1 || ((flags >> 1) & 3) !== 1 ||
      bitrateIndex < 1 || bitrateIndex > 14 || frequencyIndex > 2) throw Error('Invalid MPEG audio frame.');
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] :
    [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[bitrateIndex];
  const sampleRate = [44100,48000,32000][frequencyIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const mono = (layout >> 6) === 3;
  return { sampleRate, samples: mpeg1 ? 1152 : 576,
    size: Math.floor((mpeg1 ? 144000 : 72000) * kbps / sampleRate) + ((rate >> 1) & 1),
    xing: 4 + (mpeg1 ? mono ? 17 : 32 : mono ? 9 : 17) };
}

function mp3Declaration(frame: Buffer, offset: number) {
  const magic = frame.toString('ascii', offset, offset + 4);
  if (magic === 'Xing' || magic === 'Info') {
    const flags = frame.readUInt32BE(offset + 4);
    let cursor = offset + 8;
    const frames = flags & 1 ? frame.readUInt32BE(cursor) : undefined;
    if (flags & 1) cursor += 4;
    if (flags & 2) cursor += 4;
    if (flags & 4) cursor += 100;
    if (flags & 8) cursor += 4;
    let delay = 0, padding = 0;
    if (/^(LAME|Lavc|Lavf)/.test(frame.toString('ascii', cursor, cursor + 4))) {
      const packed = frame.readUIntBE(cursor + 21, 3);
      delay = packed >> 12; padding = packed & 0xfff;
    }
    return { frames, delay, padding };
  }
  if (frame.toString('ascii', 36, 40) === 'VBRI' && frame.readUInt16BE(40) === 1) {
    return { frames: frame.readUInt32BE(50), delay: 0, padding: 0 };
  }
}

// Inspect the physical Layer III frame boundaries as well as the decoder output.
// FFmpeg can decode a packet-aligned prefix successfully with a stale Xing total.
export async function inspectMp3(input: string, ctx: OperationContext) {
  let released!: () => void;
  ctx.scope.track(new Promise<void>(resolve => { released = resolve; }));
  try {
    const file = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw Error('Media input must be a regular file.');
      const cache = Buffer.allocUnsafe(65536);
      let base = -1, valid = 0;
      async function refill(at: number) {
        throwIfInterrupted(ctx);
        base = at;
        valid = (await file.read(cache, 0, cache.length, at)).bytesRead;
      }
      await refill(0);
      let pos = 0;
      if (valid >= 10 && cache.toString('ascii', 0, 3) === 'ID3') {
        let length = 0;
        for (const byte of cache.subarray(6, 10)) {
          if (byte >= 128) throw Error('Invalid ID3 tag size.');
          length = length * 128 + byte;
        }
        pos = 10 + length + (cache[3] === 4 && (cache[5] & 16) ? 10 : 0);
      }
      let first = true, frames = 0, rate = 0, samples = 0;
      let declaration: ReturnType<typeof mp3Declaration>;
      while (pos < stat.size) {
        if (pos < base || (pos + 2048 > base + valid && base + valid < stat.size)) await refill(pos);
        const bytes = cache.subarray(pos - base, valid);
        if (stat.size - pos === 128 && bytes.toString('ascii', 0, 3) === 'TAG') break;
        const frame = mpegHeader(bytes);
        if (frame.size > bytes.length) throw Error('Incomplete MPEG audio frame.');
        if (first) {
          rate = frame.sampleRate; samples = frame.samples;
          declaration = mp3Declaration(bytes.subarray(0, frame.size), frame.xing);
        }
        if (rate !== frame.sampleRate || samples !== frame.samples) throw Error('Inconsistent MPEG audio format.');
        if (!first || !declaration) frames++;
        first = false;
        pos += frame.size;
      }
      if (!frames || (declaration?.frames !== undefined && declaration.frames !== frames)) {
        throw Error('Incomplete MPEG audio frame count.');
      }
      return { physicalSamples: frames * samples - (declaration?.delay ?? 0) - (declaration?.padding ?? 0),
        declaredSamples: declaration?.frames === undefined ? undefined : declaration.frames * samples,
        sampleRate: rate, framePeriodSeconds: samples / rate, primingSamples: declaration?.delay ?? 0,
        paddingSamples: declaration?.padding ?? 0 };
    } finally { await file.close(); }
  } finally { released(); }
}
