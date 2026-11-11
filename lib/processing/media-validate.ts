import path from 'node:path';
import { readTrackEdits, editCoverage, type TrackEdits } from './media-edits';
import { checkCompleteness, inspectMp3, type DecodedEvidence, type StreamExpectation } from './media-completeness';
import { createOperationContext, runOperation, type OperationContext } from './operation';
import { runCommand } from './subprocess';

export interface MediaMetadata { duration: number }
export interface ValidationProgress { stream: 'audio' | 'video'; decodedSeconds: number; expectedSeconds: number }
export interface ValidationOptions { context?: OperationContext; onProgress?: (p: ValidationProgress) => void }
interface Stream {
  index: number; id?: string; start_pts?: number; tags?: { DURATION?: string }; codec_type: string; codec_name: string; disposition?: { attached_pic?: number };
  time_base: string; duration_ts?: number; avg_frame_rate?: string; nb_frames?: string; sample_rate?: string; initial_padding?: number; extradata?: string;
}
interface Packet { stream_index: number; side_data_list?: { skip_samples?: number; discard_padding?: number }[] }
interface Probe { streams: Stream[]; format: { duration?: string; format_name: string }; packets?: Packet[] }

function rational(value?: string) {
  const [num, den] = (value ?? '').split('/').map(Number);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) throw Error('Invalid media time base.');
  return { num, den };
}

async function probe(input: string, ctx: OperationContext, entries: string, selection: string[] = []): Promise<Probe> {
  const result = await runCommand('ffprobe', ['-v', 'error', ...selection, '-read_intervals', '%+#32',
    '-show_entries', entries, '-show_data', '-of', 'json', input], ctx, {
    stdout: { mode: 'complete', limitBytes: 1024 * 1024 }, stderrTailBytes: 4096 });
  return JSON.parse(result.stdout);
}

// The pipeline's AAC-LC AudioSpecificConfig uses an indexed sample rate and
// GASpecificConfig.frameLengthFlag. One MP4 sample-table entry is one access unit.
function aacFrameSamples(stream: Stream) {
  const prefix = stream.extradata?.match(/00000000: ([0-9a-f]{4})/i)?.[1];
  if (!prefix) return undefined;
  const bits = parseInt(prefix, 16);
  if ((bits >> 11) !== 2 || ((bits >> 7) & 15) === 15) return undefined;
  return bits & 4 ? 960 : 1024;
}

// The Matroska tag uses block timestamps. FFmpeg subtracts CodecDelay when it
// demuxes Opus packet PTS, and the final packet may explicitly discard PCM.
// Compare on the coded clock first, then verify the audible end after decoding.
async function opusAudibleEnd(input: string, ctx: OperationContext, stream: Stream, expected: StreamExpectation) {
  const tick = expected.timeBase.num / expected.timeBase.den;
  const rate = expected.sampleRate!;
  let delay = stream.initial_padding;
  if (delay === undefined) {
    // Older FFprobe omits initial_padding. OpusHead pre-skip is an unsigned
    // little-endian 48kHz sample count (RFC7845 section 5.1), never zero by default.
    const prefix = stream.extradata?.match(/00000000: ((?:[0-9a-f]{4} ){7}[0-9a-f]{4})/i)?.[1];
    const header = Buffer.from(prefix?.replace(/ /g, '') ?? '', 'hex');
    if (header.length !== 16 || header.toString('ascii', 0, 8) !== 'OpusHead' ||
        header[8] >= 16 || !header[9]) throw Error('Invalid Opus codec delay.');
    delay = header.readUInt16LE(10) * rate / 48000;
  }
  if (!Number.isSafeInteger(delay) || delay < 0) throw Error('Invalid Opus codec delay.');
  const tagEnd = expected.durationSeconds + (stream.start_pts ?? 0) * tick;
  const requiredCodedEnd = tagEnd - delay / rate;
  let codedEnd = -Infinity, discard = 0;
  await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
    '-read_intervals', Math.max(0, requiredCodedEnd - 1).toFixed(6) + '%',
    '-show_entries', 'packet=pts,duration:packet_side_data=discard_padding', '-of', 'compact', input], ctx, {
    stdout: { mode: 'lines', maxLineBytes: 1024, onLine(line) {
      if (!line) return;
      const packet = /^packet\|pts=(-?\d+)\|duration=(\d+)(?:\||$)/.exec(line);
      if (!packet) throw Error('Invalid Opus packet timing.');
      const pts = Number(packet[1]), length = Number(packet[2]);
      discard = Number(/(?:\||:)discard_padding=(\d+)(?:\||$)/.exec(line)?.[1] ?? 0);
      if (!Number.isSafeInteger(pts + length) || !length || !Number.isSafeInteger(discard) ||
          discard > (length + 1) * tick * rate) throw Error('Invalid Opus terminal padding.');
      codedEnd = (pts + length) * tick;
    } }, stderrTailBytes: 4096,
  });
  // Both times are rounded to container ticks. No codec-period allowance is
  // needed: even a very long final Opus packet needs explicit discard metadata.
  if (codedEnd + Math.min(0.1, 2 * tick) + Number.EPSILON * tagEnd < requiredCodedEnd) {
    throw Error('Incomplete Matroska Opus packet timeline.');
  }
  return codedEnd - discard / rate;
}

async function expectations(input: string, video: boolean, ctx: OperationContext) {
  const fields = 'format=format_name,duration:stream=codec_type,codec_name,index,id,start_pts,sample_rate,initial_padding,' +
    'nb_frames,time_base,duration_ts,avg_frame_rate,extradata:stream_tags=DURATION:stream_disposition=attached_pic';
  const presentation = await probe(input, ctx, fields + ':packet=stream_index:packet_side_data=skip_samples,discard_padding');
  const duration = Number(presentation.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw Error('Media duration must be positive.');
  const mp4 = presentation.format.format_name.split(',').includes('mov');
  // stsz/nb_frames describes the physical track. An edit can hide complete
  // preroll packets as well as fractional AAC priming. Read and decode the
  // *same* unedited table, including those packets, even on a seek/remux.
  const demuxOptions = mp4 ? ['-ignore_editlist', '1'] : [];
  const physical = mp4 ? await probe(input, ctx, fields, demuxOptions) : presentation;
  const audio = physical.streams.find(s => s.codec_type === 'audio');
  if (!audio) throw Error('Media is missing an audio stream.');
  const moving = physical.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (video && !moving) throw Error('Media is missing a video stream.');
  function expectation(stream: Stream, kind: 'audio' | 'video'): StreamExpectation {
    const timeBase = rational(stream.time_base);
    const tag = stream.tags?.DURATION;
    // FFmpeg's Matroska DURATION tag stores this track's endpoint on the
    // container clock, including its start offset. It survives cluster loss.
    let declaredEndpoint: number | undefined;
    if (presentation.format.format_name.includes('matroska') && tag !== undefined) {
      const fields = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(tag);
      if (!fields) throw Error('Invalid Matroska stream duration.');
      declaredEndpoint = Number(fields[1]) * 3600 + Number(fields[2]) * 60 + Number(fields[3]);
    }
    const seconds = declaredEndpoint !== undefined ? declaredEndpoint - (stream.start_pts ?? 0) * timeBase.num / timeBase.den :
      stream.duration_ts === undefined ? duration : stream.duration_ts * timeBase.num / timeBase.den;
    if (!Number.isFinite(seconds) || seconds <= 0) throw Error('Invalid media stream duration.');
    return { kind, timeBase, durationSeconds: seconds,
      durationBasis: declaredEndpoint !== undefined || (mp4 && stream.duration_ts !== undefined) ? 'independently-declared' : 'estimated-from-content',
      primingSamples: 0, paddingSamples: 0 };
  }
  const sound = expectation(audio, 'audio');
  sound.sampleRate = Number(audio.sample_rate);
  if (!Number.isSafeInteger(sound.sampleRate) || sound.sampleRate <= 0) throw Error('Invalid audio sample rate.');
  const aacSamples = audio.codec_name === 'aac' ? aacFrameSamples(audio) : undefined;
  if (aacSamples) sound.framePeriodSeconds = aacSamples / sound.sampleRate;
  let physicalMp3Samples: number | undefined;
  if (presentation.format.format_name === 'mp3') {
    const { physicalSamples, ...mpeg } = await inspectMp3(input, ctx);
    physicalMp3Samples = physicalSamples;
    if (mpeg.sampleRate !== sound.sampleRate) throw Error('Inconsistent MPEG sample rate.');
    Object.assign(sound, mpeg);
    if (mpeg.declaredSamples !== undefined) {
      sound.durationSeconds = (mpeg.declaredSamples - mpeg.primingSamples - mpeg.paddingSamples) / mpeg.sampleRate;
      sound.durationBasis = 'independently-declared';
    }
  } else if (mp4 && audio.nb_frames !== undefined) {
    const units = Number(audio.nb_frames);
    if (!Number.isSafeInteger(units) || units <= 0) throw Error('Invalid audio sample table.');
    if (aacSamples) {
      sound.declaredSamples = units * aacSamples;
    } else if (audio.codec_name.startsWith('pcm_')) {
      sound.declaredSamples = audio.duration_ts! * sound.timeBase.num * sound.sampleRate / sound.timeBase.den;
    } else {
      sound.declaredFrames = units;
    }
  }
  const opusEnd = audio.codec_name === 'opus' && presentation.format.format_name.includes('matroska') && audio.tags?.DURATION !== undefined
    ? await opusAudibleEnd(input, ctx, audio, sound) : undefined;
  const streams = [];
  if (video && moving) {
    const picture = expectation(moving, 'video');
    if (moving.nb_frames !== undefined) picture.declaredFrames = Number(moving.nb_frames);
    if (moving.avg_frame_rate && moving.avg_frame_rate !== '0/0') {
      const rate = rational(moving.avg_frame_rate);
      picture.framePeriodSeconds = rate.den / rate.num;
    }
    streams.push(picture);
  }
  streams.push(sound);
  const ids = streams.map(s => Number(s.kind === 'audio' ? audio.id : moving?.id));
  const trackEdits = mp4 ? await readTrackEdits(input, ctx, ids) : undefined;
  const edit = presentation.packets?.find(p => p.stream_index === audio.index)?.side_data_list?.find(s => s.skip_samples !== undefined);
  return { duration, streams, opusEnd, edits: ids.map(id => trackEdits?.get(id)), demuxOptions, physicalMp3Samples, presentationPriming: edit?.skip_samples ?? 0, presentationPadding: edit?.discard_padding ?? 0 };
}

function accumulator(expected: StreamExpectation, edits: TrackEdits | undefined, report?: ValidationOptions['onProgress']) {
  let tick = 0, frames = 0, samples = 0, start = Infinity, end = -Infinity, lastReport = -Infinity;
  const audio = expected.kind === 'audio';
  const coverage = edits && editCoverage(edits);
  return {
    setTimeBase(value: string) {
      const base = rational(value);
      tick = base.num / base.den;
      if (audio && base.den !== expected.sampleRate! * base.num) throw Error('Invalid PCM evidence time base.');
    },
    packet(pts: number, length: number) {
      if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(length) || length <= 0 || !tick) throw Error('Invalid decoded evidence.');
      coverage?.frame(pts * tick, (pts + length) * tick);
      frames++;
      if (audio) samples += length;
      start = Math.min(start, pts * tick);
      end = Math.max(end, (pts + length) * tick);
      if (report && performance.now() - lastReport >= 1000) {
        lastReport = performance.now();
        report({ stream: expected.kind, decodedSeconds: end - start, expectedSeconds: expected.durationSeconds });
      }
    },
    check(physicalSamples?: number, opusEnd?: number) {
      if (physicalSamples !== undefined && audio && samples !== physicalSamples) throw Error('Incomplete MPEG audio decode.');
      const evidence: DecodedEvidence = { frames, ...(audio && { samples }), startSeconds: start, endSeconds: end };
      // Normalize the verified audible endpoint to the first decoded PCM PTS.
      // Strict decoding must produce at least one sample, including tiny clips.
      const required = audio && opusEnd !== undefined
        ? { ...expected, durationSeconds: Math.max(1 / expected.sampleRate!, opusEnd - start) } : expected;
      checkCompleteness(required, evidence);
      coverage?.check(start, end);
    },
  };
}

async function decode(input: string, plan: Awaited<ReturnType<typeof expectations>>, ctx: OperationContext, report?: ValidationOptions['onProgress']) {
  const counters = plan.streams.map((s, i) => accumulator(s, plan.edits[i], report));
  function onLine(line: string) {
    if (line.startsWith('#tb ')) {
      const match = /^#tb (\d+): (\d+\/\d+)$/.exec(line);
      if (!match || !counters[Number(match[1])]) throw Error('Invalid framecrc time base.');
      counters[Number(match[1])].setTimeBase(match[2]);
    } else if (line && !line.startsWith('#')) {
      const cols = line.split(',');
      const counter = counters[Number(cols[0])];
      if (cols.length < 6 || !counter) throw Error('Invalid framecrc stream.');
      counter.packet(Number(cols[2]), Number(cols[3]));
    }
  }
  const maps = plan.streams.flatMap(s => ['-map', s.kind === 'audio' ? '0:a:0' : '0:V:0']);
  const video = plan.streams.find(s => s.kind === 'video');
  // Each mapped stream retains its own clock and records. Wrapped video frames
  // avoid a raw pixel copy; no mux-level timestamp is used as decode evidence.
  // An explicit physical clock also works on FFmpeg versions predating the
  // symbolic encoder time-base keyword, without rounding to the frame rate.
  try {
    await runCommand('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-copyts',
      ...plan.demuxOptions, '-i', input, ...maps, '-c:a', 'pcm_s16le',
      ...(video ? ['-fps_mode:v', 'passthrough', '-enc_time_base:v', `${video.timeBase.num}/${video.timeBase.den}`, '-c:v', 'wrapped_avframe'] : []),
      '-f', 'framecrc', 'pipe:1'], ctx, { stdout: { mode: 'lines', maxLineBytes: 1024, onLine }, stderrTailBytes: 4096 });
  } catch (error) {
    if (error instanceof Error && error.message === 'Command execution failed.' && !('code' in error)) {
      throw Error('FFmpeg strict decode failed.');
    }
    throw error;
  }
  try {
    for (const counter of counters) counter.check(plan.physicalMp3Samples, plan.opusEnd);
  } catch (error) {
    // Presentation edits are reported separately. Physical MP4 validation
    // deducts zero samples, including at boundaries with explicit edit trims.
    if (error instanceof Error) Object.assign(error, { presentationPriming: plan.presentationPriming, presentationPadding: plan.presentationPadding });
    throw error;
  }
}

async function validate(filePath: string, video: boolean, options: ValidationOptions = {}): Promise<MediaMetadata> {
  const input = path.resolve(filePath);
  const ctx = options.context ?? createOperationContext();
  try {
    const plan = await runOperation(ctx, 'probe', child => expectations(input, video, child));
    await runOperation(ctx, 'decode', child => decode(input, plan, child, options.onProgress), { mediaSeconds: plan.duration });
    return { duration: plan.duration };
  } finally {
    if (!options.context) await ctx.scope.close();
  }
}

export function validateAudio(filePath: string, options?: ValidationOptions): Promise<MediaMetadata> {
  return validate(filePath, false, options);
}

export async function validateVideo(filePath: string, expectedDuration?: number, options?: ValidationOptions): Promise<MediaMetadata> {
  if (expectedDuration !== undefined && (!Number.isFinite(expectedDuration) || expectedDuration <= 0)) {
    throw Error('Expected video duration must be positive.');
  }
  const metadata = await validate(filePath, true, options);
  if (expectedDuration !== undefined && Math.abs(metadata.duration - expectedDuration) > 2) throw Error('Video duration mismatch.');
  return metadata;
}
