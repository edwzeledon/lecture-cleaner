import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateAudio, validateVideo } from '@/lib/processing/media-validate';
import { av, cutPackets, edgeFormat, encode, omitInteriorRecord } from './helpers/media-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-media-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it('validates a fractional video clock on FFmpeg 5.1 and current releases without losing interior frame evidence',async()=>{
  const media=encode(dir,'fractional-clock.mp4','-f','lavfi','-i','color=c=blue:s=64x64:r=30000/1001:d=2',
    '-f','lavfi','-i','sine=sample_rate=44100:duration=3','-c:v','libx264','-c:a','aac','-movflags','+faststart');
  await expect(validateVideo(media,3)).resolves.toMatchObject({duration:expect.any(Number)});
  const {context,packetCount}=omitInteriorRecord(0);
  try{await expect(validateVideo(media,3,{context})).rejects.toThrow(/incomplete/i);expect(packetCount()).toBeGreaterThan(10);}
  finally{await context.scope.close();}
});

describe('declared totals and decoded evidence', () => {
  it.each([[3, 2], [2, 3], [3, 3]])('validates video %is and audio %is independently', async (v, a) => {
    const unequalTail = av(dir, `tails-${v}-${a}.mp4`, v, a);
    const expectedSeconds = 2.5;
    await expect(validateVideo(unequalTail, expectedSeconds)).resolves.toMatchObject({ duration: 3 });
  });

  const mp3 = new Map<number, string>();
  beforeAll(() => {
    for (const seconds of [30, 900]) mp3.set(seconds, edgeFormat(dir, `header-${seconds}.mp3`, seconds, true));
  });
  it.each([[900, 5], [900, 8.9], [900, 9.1], [30, 0.28], [30, 0.32], [30, 0.024]])(
    'rejects a complete-packet cut in a %is MP3 missing %ss', async (seconds, missing) => {
      const truncatedMp3 = cutPackets(mp3.get(seconds)!, missing);
      await expect(validateAudio(truncatedMp3)).rejects.toThrow();
    });
  it('accepts intact encoder delay and padding and headerless Edge-format MP3', async () => {
    await expect(validateAudio(mp3.get(30)!)).resolves.toMatchObject({ duration: expect.any(Number) });
    await expect(validateAudio(edgeFormat(dir, 'headerless.mp3', 2, false))).resolves.toMatchObject({ duration: expect.any(Number) });
  });
  it('normalizes a positive start with AAC edits and reports the container duration', async () => {
    const delayed = av(dir, 'offset.mp4', 2, 2, '-output_ts_offset', '1');
    const probed = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
      'format=duration:stream=start_time', '-of', 'json', delayed], { encoding: 'utf8' }));
    // FFmpeg 5.1 includes the offset in format.duration; 8.0 excludes it.
    expect(probed.streams.every((stream: { start_time: string }) => Number(stream.start_time) > 0)).toBe(true);
    expect((await validateVideo(delayed)).duration).toBe(Number(probed.format.duration));
    const { context } = omitInteriorRecord(1);
    try { await expect(validateVideo(delayed, undefined, { context })).rejects.toThrow(/incomplete/i); }
    finally { await context.scope.close(); }
  });
  it('accepts a consistent shorter remux without an external length claim', async () => {
    const source = av(dir, 'source.mp4', 4, 4);
    const shorter = encode(dir, 'shorter.mp4', '-i', source, '-t', '2', '-c', 'copy');
    await expect(validateVideo(shorter)).resolves.toMatchObject({ duration: expect.any(Number) });
    await expect(validateVideo(shorter, 10)).rejects.toThrow(/duration/i);
    await expect(validateVideo(shorter, NaN)).rejects.toThrow(/duration/i);
  });
  it('rejects a truncated faststart MP4 and invalid duration inputs', async () => {
    const truncatedVideo = av(dir, 'truncated.mp4', 3, 3);
    fs.truncateSync(truncatedVideo, Math.floor(fs.statSync(truncatedVideo).size * 0.9));
    await expect(validateVideo(truncatedVideo)).rejects.toThrow();
    const empty = path.join(dir, 'empty.mp4');
    fs.writeFileSync(empty, '');
    await expect(validateVideo(empty)).rejects.toThrow();
  });
  it('requires audio and moving video and rejects cover-only video', async () => {
    const picture = encode(dir, 'cover.png', '-f', 'lavfi', '-i', 'color=s=64x64', '-frames:v', '1');
    const audio = edgeFormat(dir, 'audio.mp3', 1, true);
    const cover = encode(dir, 'art.mp3', '-i', audio, '-i', picture, '-map', '0:a', '-map', '1:v', '-c', 'copy', '-disposition:v', 'attached_pic');
    await expect(validateVideo(cover)).rejects.toThrow(/video/i);
    await expect(validateVideo(audio)).rejects.toThrow(/video/i);
    await expect(validateVideo(encode(dir, 'only.mp4', '-f', 'lavfi', '-i', 'color=d=1:s=64x64'))).rejects.toThrow(/audio/i);
  });
  it('reports independent progress and still rejects corrupt packets', async () => {
    const file = av(dir, 'progress.mp4', 2, 3);
    const seen = new Map<string, number>();
    await validateVideo(file, 3, { onProgress: p => seen.set(p.stream, p.expectedSeconds) });
    expect(seen.get('video')).toBe(2);
    expect(seen.get('audio')).toBeCloseTo(3.023, 2);
    const bytes = fs.readFileSync(file);
    const payload = bytes.indexOf('mdat') + 4;
    bytes.fill(0xff, payload, payload + 100);
    fs.writeFileSync(file, bytes);
    await expect(validateVideo(file, 3, { onProgress() {} })).rejects.toThrow();
  });
});
describe('completeness policy', () => {
  const base = {kind: 'video', timeBase: {num: 1, den: 1000}, durationSeconds: 10,
    framePeriodSeconds: 0.04, durationBasis: 'independently-declared', primingSamples: 0, paddingSamples: 0} as const;
  it('rejects a missing declared video frame even at the expected timestamp', async () => {
    const { checkCompleteness } = await import('@/lib/processing/media-completeness');
    expect(() => checkCompleteness({...base, declaredFrames: 250}, {frames: 249, startSeconds: 1, endSeconds: 11})).toThrow();
  });
  it('bounds an independently advertised duration by codec periods and 100ms', async () => {
    const { checkCompleteness } = await import('@/lib/processing/media-completeness');
    const evidence = { frames: 248, startSeconds: 1, endSeconds: 10.925 };
    expect(() => checkCompleteness(base, evidence)).not.toThrow();
    expect(() => checkCompleteness(base, {...evidence, endSeconds: 10.91})).toThrow();
    expect(() => checkCompleteness({...base, framePeriodSeconds: 0.2}, {...evidence, endSeconds: 10.89})).toThrow();
    expect(() => checkCompleteness({...base, timeBase: {num: 0, den: 1}}, evidence)).toThrow();
    expect(() => checkCompleteness({...base, durationSeconds: NaN}, evidence)).toThrow();
    expect(() => checkCompleteness({...base, durationBasis: 'estimated-from-content'}, {...evidence, endSeconds: 5})).not.toThrow();
  });
});
describe('per-stream evidence from one guarded decode', () => {
  it('decodes both streams once and compares their own clocks', async () => {
    const { createCommandHost } = await import('@/lib/processing/command-host');
    const { createOperationContext } = await import('@/lib/processing/operation');
    const host = createCommandHost();
    let decodes = 0;
    const context = createOperationContext({ emit() {}, commandHost: { ...host, run(command, args, ctx, options) {
      if (command === 'ffmpeg') decodes++;
      return host.run(command, args, ctx, options);
    } } });
    const media = av(dir, 'paired-decode.mp4', 4, 3);
    const seen = new Map<string, number>();
    try { await validateVideo(media, 4, { context, onProgress: p => seen.set(p.stream, p.expectedSeconds) }); }
    finally { await context.scope.close(); }
    expect(seen.get('video')).toBe(4);
    expect(seen.get('audio')).toBeCloseTo(3.023, 2);
    expect(decodes).toBe(1);
  });

  it('checks audible samples after explicit priming/padding even when timestamps agree', async () => {
    const { checkCompleteness } = await import('@/lib/processing/media-completeness');
    const audio = { kind: 'audio', durationSeconds: 1, durationBasis: 'independently-declared',
      timeBase: {num: 1, den: 24000}, sampleRate: 24000, declaredSamples: 25000, primingSamples: 576, paddingSamples: 424 } as const;
    expect(() => checkCompleteness(audio, { samples: 24000, startSeconds: 1, endSeconds: 2 })).not.toThrow();
    expect(() => checkCompleteness(audio, { samples: 23999, startSeconds: 1, endSeconds: 2 })).toThrow();
  });
});
it('validates a seek/remux whose edit list hides complete H.264 and AAC preroll frames', async () => {
  const source = av(dir, 'preroll-source.mp4', 4, 4);
  const edited = encode(dir, 'preroll.mp4', '-ss', '1', '-i', source, '-c', 'copy');
  const presentation = await validateVideo(edited, 3);
  expect(presentation.duration).toBeCloseTo(3, 2);
});
it.each([0, 1])('rejects one missing interior record from stream %i despite both intact end times', async stream => {
  const { context, packetCount } = omitInteriorRecord(stream);
  try {
    await expect(validateVideo(av(dir, 'missing-' + stream + '.mp4', 2, 3), 3, { context })).rejects.toThrow(/incomplete/i);
    expect(packetCount()).toBeGreaterThan(10);
  } finally { await context.scope.close(); }
});

it('checks VBR Xing and VBRI declared frame counts against actual packets', async () => {
  const xing = encode(dir, 'vbr.mp3', '-f', 'lavfi', '-i', 'sine=sample_rate=44100:duration=2', '-q:a', '3');
  expect(fs.readFileSync(xing).includes(Buffer.from('Xing'))).toBe(true);
  await expect(validateAudio(xing)).resolves.toMatchObject({ duration: expect.any(Number) });

  // Replace only the synthetic metadata frame with a VBRI v1 header. The
  // unchanged MPEG-2 audio frames have no LAME delay/padding in this variant.
  const vbri = edgeFormat(dir, 'vbri.mp3', 2, true);
  const bytes = fs.readFileSync(vbri);
  const info = bytes.indexOf('Info');
  const frame = info - 13; // 4-byte header + 9-byte MPEG-2 mono side information
  const frames = bytes.readUInt32BE(info + 8);
  bytes.fill(0, frame + 4, bytes.length - 144 * frames);
  const pos = frame + 36;
  bytes.write('VBRI', pos);
  bytes.writeUInt16BE(1, pos + 4);
  bytes.writeUInt32BE(bytes.length - frame, pos + 10);
  bytes.writeUInt32BE(frames, pos + 14);
  fs.writeFileSync(vbri, bytes);
  await expect(validateAudio(vbri)).resolves.toMatchObject({ duration: expect.any(Number) });
  await expect(validateAudio(cutPackets(vbri, 0.024))).rejects.toThrow();
});

it('detects an incomplete final MPEG frame even without a declared total', async () => {
  const file = edgeFormat(dir, 'partial-headerless.mp3', 2, false);
  fs.truncateSync(file, fs.statSync(file).size - 1);
  await expect(validateAudio(file)).rejects.toThrow();
});
it('compares headerless MPEG frame boundaries with decoded PCM without inventing an original length', async () => {
  const { context } = omitInteriorRecord(0);
  try {
    const file = edgeFormat(dir, 'headerless-evidence.mp3', 2, false);
    await expect(validateAudio(file, { context })).rejects.toThrow(/incomplete/i);
  } finally { await context.scope.close(); }
});
describe('declared presentation ranges', () => {
  it.each([5, 50])('rejects an AAC edit starting %is into an intact 3s track', async start => {
    const file = av(dir, 'bad-edit-' + start + '.mp4', 3, 3);
    const bytes = fs.readFileSync(file);
    const audioEdit = bytes.indexOf('elst', bytes.indexOf('elst') + 4);
    expect(bytes.readUInt32BE(audioEdit + 8)).toBe(1);
    bytes.writeInt32BE(start * 44100, audioEdit + 16);
    fs.writeFileSync(file, bytes);
    await expect(validateVideo(file, 3)).rejects.toThrow();
  });
  it('rejects an edit whose end extends beyond a partially playable audio track', async () => {
    const file = av(dir, 'partly-playable.mp4', 3, 3);
    const bytes = fs.readFileSync(file);
    const audioEdit = bytes.indexOf('elst', bytes.indexOf('elst') + 4);
    bytes.writeInt32BE(44100, audioEdit + 16);
    fs.writeFileSync(file, bytes);
    await expect(validateVideo(file, 3)).rejects.toThrow();
  });
  it('rejects a complete-cluster cut when Matroska still advertises both original stream endpoints', async () => {
    const file = encode(dir, 'cluster-cut.mkv', '-i', av(dir, 'mkv-input.mp4', 6, 5), '-c', 'copy',
      '-cluster_time_limit', '500', '-cluster_size_limit', '4096');
    await expect(validateVideo(file, 6)).resolves.toMatchObject({ duration: expect.any(Number) });
    const bytes = fs.readFileSync(file);
    const cluster = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
    const cut = bytes.indexOf(cluster, Math.floor(bytes.length / 2));
    expect(cut).toBeGreaterThan(0);
    fs.truncateSync(file, cut);
    await expect(validateVideo(file, 6)).rejects.toThrow();
  });
});

it('accepts a fragmented MP4 with an open-ended edit beginning at real media', async () => {
  const source = av(dir, 'fragment-source.mp4', 3, 3);
  const file = encode(dir, 'fragment-edits.mp4', '-i', source, '-c', 'copy', '-movflags', 'delay_moov+frag_keyframe');
  await expect(validateVideo(file, 3)).resolves.toMatchObject({ duration: expect.any(Number) });
});

it('normalizes a delayed Matroska audio tag on its own clock and checks its tail independently', async () => {
  const file = encode(dir, 'delayed.mkv', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=30:d=4',
    '-itsoffset', '1.25', '-f', 'lavfi', '-i', 'sine=sample_rate=44100:duration=2', '-c:v', 'libx264', '-c:a', 'aac');
  await expect(validateVideo(file, 4)).resolves.toMatchObject({ duration: 4 });
  // Extend only the stored audio endpoint. All video packets and the 4s
  // video tag still reach the container end, masking this deficit in a mux clock.
  const bytes = fs.readFileSync(file);
  const endpoint = bytes.indexOf('00:00:03.');
  expect(endpoint).toBeGreaterThan(0);
  bytes.write('00:00:03.900000000', endpoint, 'ascii');
  fs.writeFileSync(file, bytes);
  await expect(validateVideo(file, 4)).rejects.toThrow(/incomplete/i);
});

describe('Opus in Matroska', () => {
  // Real tools/guard remain in use; only the version-dependent probe metadata is varied.
  async function opusProbeContext(omit: boolean, edit?: (stream: { extradata: string }) => void) {
    const { createCommandHost } = await import('@/lib/processing/command-host');
    const { createOperationContext } = await import('@/lib/processing/operation');
    const host = createCommandHost();
    return createOperationContext({ emit() {}, commandHost: { ...host, async run(command, args, ctx, options) {
      const result = await host.run(command, args, ctx, options);
      if (command !== 'ffprobe' || options?.stdout?.mode !== 'complete') return result;
      const metadata = JSON.parse(result.stdout);
      for (const stream of metadata.streams) {
        if (omit) delete stream.initial_padding;
        else stream.initial_padding = 312; // The fixture's independent Matroska CodecDelay is 6.5ms.
        edit?.(stream);
      }
      return { ...result, stdout: JSON.stringify(metadata) };
    } } });
  }
  it.each([0.75, 1.25])('keeps genuine Opus offsets and remuxes with both delay metadata paths (%s)', async offset => {
    const original = encode(dir, 'offset-opus-' + offset + '.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=3',
      '-c:a', 'libopus', '-output_ts_offset', String(offset));
    const copy = encode(dir, 'offset-copy-' + offset + '.mka', '-v', 'fatal', '-i', original, '-c', 'copy');
    for (const omit of [false, true]) {
      const context = await opusProbeContext(omit);
      try { for (const file of [original, copy]) await expect(validateAudio(file, { context })).resolves.toMatchObject({ duration: expect.any(Number) }); }
      finally { await context.scope.close(); }
    }
  });
  it('accepts a complete Opus multichannel mapping header', async () => {
    const file = encode(dir, 'mapped-opus.mka', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=5.1:d=1', '-c:a', 'libopus');
    await expect(validateAudio(file)).resolves.toMatchObject({ duration: expect.any(Number) });
  });
  it.each([false, true])('accepts selected Opus beside a large companion CodecPrivate (private first=%s)', async privateFirst => {
    const file = encode(dir, 'companion-' + privateFirst + '.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=1',
      '-map', '0:a', '-map', '0:a', '-c:a:0', 'libopus', '-c:a:1', 'libvorbis', '-q:a:1', '10', '-write_crc32', '0');
    if (privateFirst) {
      const bytes = fs.readFileSync(file), codec = bytes.indexOf(Buffer.concat([Buffer.from([0x86, 0x88]), Buffer.from('A_VORBIS')]));
      expect(codec).toBeGreaterThan(0);
      const start = bytes.indexOf(Buffer.from([0x63, 0xa2]), codec + 10), sizeAt = start + 2;
      expect(start).toBeGreaterThan(codec);
      let width = 1;while (!(bytes[sizeAt] & (1 << (8 - width)))) width++;
      let size = bytes[sizeAt] & ((1 << (8 - width)) - 1);
      for (let i = 1; i < width; i++) size = size * 256 + bytes[sizeAt + i];
      const end = sizeAt + width + size;
      expect(size).toBeGreaterThan(4096);expect(end).toBeLessThan(bytes.length);
      fs.writeFileSync(file, Buffer.concat([bytes.subarray(0, codec), bytes.subarray(start, end), bytes.subarray(codec, start), bytes.subarray(end)]));
    }
    const streams = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,extradata_size', '-of', 'json', file], { encoding: 'utf8' })).streams;
    expect(streams.map((stream: { codec_name: string }) => stream.codec_name)).toEqual(['opus', 'vorbis']);
    expect(streams[0].extradata_size).toBe(19);expect(streams[1].extradata_size).toBeGreaterThan(4096);
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-i', file, '-map', '0:a:1', '-f', 'null', '-']);
    for (const omit of [false, true]) {
      const context = await opusProbeContext(omit);
      try { await expect(validateAudio(file, { context })).resolves.toMatchObject({ duration: expect.any(Number) }); }
      finally { await context.scope.close(); }
    }
  });
  it('accepts the complete standard family-2 Opus mapping', async () => {
    const file = encode(dir, 'family-two.mka', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=quad:d=1', '-c:a', 'libopus', '-mapping_family', '2');
    const bytes = fs.readFileSync(file), head = bytes.indexOf('OpusHead');
    expect(head).toBeGreaterThan(0);expect(bytes[head + 9]).toBe(4);expect(bytes[head + 18]).toBe(2);
    for (const omit of [false, true]) {
      const context = await opusProbeContext(omit);
      try { await expect(validateAudio(file, { context })).resolves.toMatchObject({ duration: 1.008 }); }
      finally { await context.scope.close(); }
    }
  });
  it('rejects conflicting container delays on otherwise matching Opus tracks', async () => {
    const file = encode(dir, 'ambiguous-opus.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=1',
      '-map', '0:a', '-map', '0:a', '-c:a', 'libopus', '-write_crc32', '0');
    const bytes = fs.readFileSync(file), cluster = bytes.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75])), positions: number[] = [];
    for (let at = 0; (at = bytes.indexOf(Buffer.from([0x56, 0xaa, 0x83]), at)) >= 0 && at < cluster; at += 3) positions.push(at);
    expect(positions).toHaveLength(2);expect(bytes.readUIntBE(positions[1] + 3, 3)).toBe(6500000);
    bytes.writeUIntBE(6500001, positions[1] + 3, 3);fs.writeFileSync(file, bytes);
    await expect(validateAudio(file)).rejects.toThrow('Invalid Opus codec delay.');
  });
  it.each(['channel count', 'missing map', 'map index', 'zero streams', 'family three'])(
    'rejects malformed family-2 evidence or an unsupported different layout: %s', async kind => {
      const file = encode(dir, 'family-two-invalid-' + kind + '.mka', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=quad:d=1', '-c:a', 'libopus', '-mapping_family', '2');
      const bytes = fs.readFileSync(file), at = bytes.indexOf('OpusHead');
      expect(at).toBeGreaterThan(0);
      for (const omit of [false, true]) {
        const context = await opusProbeContext(omit, stream => {
          let header = Buffer.from(bytes.subarray(at, at + 25));
          if (kind === 'channel count') { header[9] = 5;header = Buffer.concat([header, Buffer.from([0])]); }
          else if (kind === 'missing map') header = header.subarray(0, 24);
          else if (kind === 'map index') header[24] = header[19] + header[20];
          else if (kind === 'zero streams') { header[19] = 0;header[20] = 0; }
          else header[18] = 3;
          stream.extradata = '\n' + Array.from({ length: Math.ceil(header.length / 16) }, (_, line) =>
            (line * 16).toString(16).padStart(8, '0') + ': ' + header.subarray(line * 16, line * 16 + 16).toString('hex').match(/.{1,4}/g)!.join(' ') + '  .').join('\n');
        });
        try { await expect(validateAudio(file, { context })).rejects.toThrow('Invalid Opus codec delay.'); }
        finally { await context.scope.close(); }
      }
    });
  it.each([false, true])('retains the container tail bound with contradictory pre-skip (omitted field=%s)', async omit => {
    const original = encode(dir, 'contradictory-' + omit + '.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=3',
      '-c:a', 'libopus', '-cluster_time_limit', '150');
    const bytes = fs.readFileSync(original), head = bytes.indexOf('OpusHead');
    expect(head).toBeGreaterThan(0);expect(bytes.readUInt16LE(head + 10)).toBe(312);
    bytes.writeUInt16LE(48312, head + 10);
    fs.writeFileSync(original, bytes);
    const cut = bytes.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]), Math.floor(bytes.length * 0.8));
    expect(cut).toBeGreaterThan(0);
    const truncated = original + '.cut.mka';fs.writeFileSync(truncated, bytes.subarray(0, cut));
    expect(fs.readFileSync(truncated).includes(Buffer.from('00:00:03.008000000'))).toBe(true);
    const pcm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-i', truncated,
      '-map', '0:a:0', '-f', 's16le', 'pipe:1'], { maxBuffer: 512 * 1024 });
    expect(pcm.length).toBeGreaterThan(0);expect(pcm.length).toBeLessThan(3 * 48000 * 2);
    const context = await opusProbeContext(omit);
    try {
      await expect(validateAudio(original, { context })).resolves.toMatchObject({ duration: 3.008 });
      await expect(validateAudio(truncated, { context })).rejects.toThrow(/incomplete/i);
    } finally { await context.scope.close(); }
  });
  it.each(['high-bit magic', 'sixteen bytes', 'missing mapping', 'zero streams', 'out-of-range mapping'])(
    'rejects malformed-present Opus identification evidence: %s', async kind => {
      const file = encode(dir, 'malformed-' + kind + '.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=3', '-c:a', 'libopus');
      if (kind === 'high-bit magic') {
        const bytes = fs.readFileSync(file);bytes[bytes.indexOf('OpusHead')] = 0xcf;fs.writeFileSync(file, bytes);
      }
      for (const omit of [false, true]) {
        const context = await opusProbeContext(omit, stream => {
          if (kind === 'high-bit magic') return;
          const header = Buffer.from('4f707573486561640101380180bb0000000000', 'hex');
          let malformed = header;
          if (kind === 'sixteen bytes') malformed = header.subarray(0, 16);
          else { header[18] = 1; if (kind !== 'missing mapping') malformed = Buffer.concat([header, Buffer.from(kind === 'zero streams' ? [0, 0, 0] : [1, 0, 1])]); }
          stream.extradata = '\n' + Array.from({ length: Math.ceil(malformed.length / 16) }, (_, line) => {
            const hex = malformed.subarray(line * 16, line * 16 + 16).toString('hex').match(/.{1,4}/g)!.join(' ');
            return (line * 16).toString(16).padStart(8, '0') + ': ' + hex + '  .';
          }).join('\n');
        });
        try { await expect(validateAudio(file, { context })).rejects.toThrow('Invalid Opus codec delay.'); }
        finally { await context.scope.close(); }
      }
    });

  it.each([2.5, 20, 120])('uses independent container delay when FFprobe omits initial_padding for %ims packets', async period => {
    const { createCommandHost } = await import('@/lib/processing/command-host');
    const { createOperationContext } = await import('@/lib/processing/operation');
    const host = createCommandHost();
    let omitHeader = false;
    const context = createOperationContext({ emit() {}, commandHost: { ...host, async run(command, args, ctx, options) {
      const result = await host.run(command, args, ctx, options);
      if (command === 'ffprobe' && options?.stdout?.mode === 'complete') {
        const metadata = JSON.parse(result.stdout);
        for (const stream of metadata.streams) {
          delete stream.initial_padding;
          if (omitHeader) delete stream.extradata;
        }
        return { ...result, stdout: JSON.stringify(metadata) };
      }
      return result;
    } } });
    const original = encode(dir, 'header-opus-' + period + '.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=3',
      '-c:a', 'libopus', '-frame_duration', String(period));
    const remux = encode(dir, 'header-copy-' + period + '.mka', '-v', 'fatal', '-i', original, '-c', 'copy');
    try {
      await expect(validateAudio(original, { context })).resolves.toMatchObject({ duration: expect.any(Number) });
      await expect(validateAudio(remux, { context })).resolves.toMatchObject({ duration: expect.any(Number) });
      omitHeader = true;
      await expect(validateAudio(original, { context })).rejects.toThrow('Invalid Opus codec delay.');
    } finally { await context.scope.close(); }
  });
  it.each([2.5, 20, 120])('accepts a complete %ims packet stream before and after remux', async period => {
    const file = encode(dir, 'opus-' + period + '.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=3',
      '-c:a', 'libopus', '-frame_duration', String(period));
    await expect(validateAudio(file)).resolves.toMatchObject({ duration: expect.any(Number) });
    const remux = encode(dir, 'opus-copy-' + period + '.mka', '-v', 'fatal', '-i', file, '-c', 'copy');
    await expect(validateAudio(remux)).resolves.toMatchObject({ duration: expect.any(Number) });
  });
  it('rejects a clean cluster cut with the original Opus endpoint tag and no decoder error', async () => {
    const file = encode(dir, 'opus-cut.mka', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=3',
      '-c:a', 'libopus', '-cluster_time_limit', '150');
    const bytes = fs.readFileSync(file);
    const cluster = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
    const cut = bytes.indexOf(cluster, Math.floor(bytes.length * 0.7));
    expect(cut).toBeGreaterThan(0);
    fs.truncateSync(file, cut);
    const pcm = execFileSync('ffmpeg', ['-nostdin', '-v', 'fatal', '-xerror', '-err_detect', 'explode',
      '-i', file, '-map', '0:a:0', '-f', 's16le', 'pipe:1'], { maxBuffer: 512 * 1024 });
    expect(pcm.length).toBeGreaterThan(0);
    expect(pcm.length).toBeLessThan(3 * 48000 * 2);
    expect(fs.readFileSync(file).includes(Buffer.from('00:00:03.008000000'))).toBe(true);
    await expect(validateAudio(file)).rejects.toThrow();
  });
});
