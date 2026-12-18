import { createOperationContext, type OperationEvent } from '@/lib/processing/operation';
import { ShutdownError, OwnershipLostError, OperationTimeoutError } from '@/lib/processing/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import { ReadStream } from 'node:fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import * as db from '@/lib/db';
import type { Run } from '@/lib/db/job-runs';
import {
  hashFile, artifactFingerprint, getSelectedArtifact, publishArtifact, selectUnavailableQuiz,
} from '@/lib/processing/artifact-store';

import { validateAudio, validateVideo } from '@/lib/processing/media-validate';

const now = 1_800_000_000_000;
let dir: string;
let previousPath: string | undefined;
let run: Run;
const fingerprint = 'inputs-and-settings-v1';
const validateText = async (file: string) => {
  if (!(await fs.readFile(file, 'utf8')).startsWith('valid')) throw new Error('Invalid content');
  return {};
};
async function temporary(content = 'valid artifact') {
  const file = path.join(dir, 'pending.txt');
  await fs.writeFile(file, content);
  return file;
}

beforeEach(async () => {
  db.closeDatabase();
  previousPath = process.env.DB_PATH;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-artifacts-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const job = db.createJob('lecture.vtt');
  const dispatch = db.markInputsReady(job.id, { transcriptPath: '/input/lecture.vtt' });
  run = { ...dispatch, token: 'owner' };
  expect(db.claimRun(run.jobId, run.generation, run.token, now).status).toBe('claimed');
});
afterEach(async () => {
  db.closeDatabase();
  if (previousPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = previousPath;
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('immutable artifact selection', () => {
  it('exposes the renamed orphan before selecting it, with ownership rechecked afterward', async () => {
    let renamed = '';
    const input = await temporary();
    const result = await publishArtifact(run, 'script', input, fingerprint, validateText, {
      afterRename: async file => {
        renamed = file;
        expect(await fs.readFile(file, 'utf8')).toBe('valid artifact');
        await expect(fs.stat(input)).rejects.toThrow();
        expect(db.readArtifactSelection(run.jobId, 'script')).toBeNull();
        vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
      },
    });
    expect(result).toBe('lost-ownership');
    expect(renamed).not.toBe('');
    expect(await fs.readFile(renamed, 'utf8')).toBe('valid artifact');
    expect(db.readArtifactSelection(run.jobId, 'script')).toBeNull();
  });
  it('validates and renames a closed temporary file, persisting metadata and an audit entry', async () => {
    const input = await temporary();
    const selected = await publishArtifact(run, 'script', input, fingerprint, validateText);
    expect(selected).not.toBe('lost-ownership');
    if (selected === 'lost-ownership' || selected.outcome !== 'available') throw new Error('Not selected');
    expect(selected).toMatchObject({ jobId: run.jobId, logicalKey: 'script', outcome: 'available',
      fingerprint, producerToken: run.token, size: 14 });
    expect(selected.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(selected.filePath).not.toBe(input);
    expect(await fs.readFile(selected.filePath, 'utf8')).toBe('valid artifact');
    await expect(fs.stat(input)).rejects.toThrow();
    expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toEqual(selected);
    expect(db.getDatabase().prepare('SELECT file_path, checksum FROM artifacts WHERE job_id=?').all(run.jobId))
      .toEqual([{ file_path: selected.filePath, checksum: selected.sha256 }]);
  });

  it('selects a fresh path on same-key republication and preserves the old bytes', async () => {
    const first = await publishArtifact(run, 'script', await temporary(), fingerprint, validateText);
    const second = await publishArtifact(run, 'script', await temporary('valid replacement'), fingerprint, validateText);
    if (first === 'lost-ownership' || first.outcome !== 'available'
      || second === 'lost-ownership' || second.outcome !== 'available') throw new Error('Not selected');
    expect(second.filePath).not.toBe(first.filePath);
    expect(await fs.readFile(first.filePath, 'utf8')).toBe('valid artifact');
    expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toEqual(second);
    expect(db.getDatabase().prepare('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 2 });
  });

  it('never selects invalid content or changes the previous selection', async () => {
    const first = await publishArtifact(run, 'script', await temporary(), fingerprint, validateText);
    await expect(publishArtifact(run, 'script', await temporary('invalid'), fingerprint, validateText))
      .rejects.toThrow('Invalid content');
    expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toEqual(first);
  });

  it.each(['token', 'generation', 'expired', 'takeover', 'terminal'] as const)(
    'rejects %s ownership after validation without replacing a selection', async (cause) => {
      const first = await publishArtifact(run, 'script', await temporary(), fingerprint, validateText);
      const stale = { ...run };
      if (cause === 'token') stale.token = 'wrong';
      if (cause === 'generation') stale.generation++;
      const validate = async (file: string) => {
        await validateText(file);
        if (cause === 'expired' || cause === 'takeover') {
          vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
          if (cause === 'takeover') db.claimRun(run.jobId, run.generation, 'next', now + 90_000);
        }
        if (cause === 'terminal') db.completeJob(run.jobId, '/legacy.mp4', null, 10);
        return {};
      };
      expect(await publishArtifact(stale, 'script', await temporary('valid stale'), fingerprint, validate))
        .toBe('lost-ownership');
      expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toEqual(first);
      expect(db.getDatabase().prepare('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 1 });
    }
  );

  it('records unavailable quiz and warning atomically and fences stale warnings', async () => {
    expect(selectUnavailableQuiz(run, fingerprint, 'Quiz unavailable')).toBe(true);
    expect(await getSelectedArtifact(run.jobId, 'quiz', fingerprint)).toMatchObject({
      logicalKey: 'quiz', outcome: 'unavailable', warning: 'Quiz unavailable', fingerprint,
    });
    expect(db.getJob(run.jobId)!.warnings).toEqual(['Quiz unavailable']);
    expect(selectUnavailableQuiz({ ...run, token: 'wrong' }, fingerprint, 'Stale')).toBe(false);
    expect(db.getJob(run.jobId)!.warnings).toEqual(['Quiz unavailable']);
    expect(await getSelectedArtifact(run.jobId, 'quiz', 'changed')).toBeNull();
  });

  it('fingerprints parts unambiguously and changes for settings, bytes, or order', () => {
    expect(artifactFingerprint(['ab', 'c'])).not.toBe(artifactFingerprint(['a', 'bc']));
    expect(artifactFingerprint(['script', 'voice-a'])).not.toBe(artifactFingerprint(['script', 'voice-b']));
    expect(artifactFingerprint([Buffer.from('x')])).toBe(artifactFingerprint(['x']));
    expect(artifactFingerprint(['a', 'b'])).not.toBe(artifactFingerprint(['b', 'a']));
  });
});


describe('artifact reuse integrity', () => {
  it('rejects an unchanged-size checksum mismatch, missing files, and changed fingerprints', async () => {
    const selected = await publishArtifact(run, 'script', await temporary(), fingerprint, validateText);
    if (selected === 'lost-ownership' || selected.outcome !== 'available') throw new Error('Not selected');
    expect(await getSelectedArtifact(run.jobId, 'script', 'new-settings')).toBeNull();
    await fs.writeFile(selected.filePath, 'valid tampered');
    expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toBeNull();
    await fs.unlink(selected.filePath);
    expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toBeNull();
  });

  it('rejects changed size, even when the prefix is unchanged', async () => {
    const selected = await publishArtifact(run, 'script', await temporary(), fingerprint, validateText);
    if (selected === 'lost-ownership' || selected.outcome !== 'available') throw new Error('Not selected');
    await fs.appendFile(selected.filePath, 'more');
    expect(await getSelectedArtifact(run.jobId, 'script', fingerprint)).toBeNull();
  });

  it('migrates v6 without changing existing ownership, audit rows, or completed paths', () => {
    const done = db.createJob('completed.vtt');
    db.completeJob(done.id, '/legacy/output.mp4', null, 1);
    const connection = db.getDatabase();
    connection.prepare("INSERT INTO artifacts (job_id, artifact_type, file_path, stage, checksum) VALUES (?, 'script', '/old/script.json', 'SCRIPT_GENERATION', 'old-md5')").run(run.jobId);
    connection.exec('DROP TABLE selected_artifacts; PRAGMA user_version = 6;');
    db.closeDatabase();
    expect(db.getDatabase().pragma('user_version', { simple: true })).toBe(7);
    expect(db.getJob(run.jobId)).toMatchObject({ runToken: run.token, queueGeneration: 1, leaseUntilMs: now + 90_000 });
    expect(db.getJob(done.id)).toMatchObject({ status: 'COMPLETED', outputPath: '/legacy/output.mp4' });
    expect(db.getDatabase().prepare('SELECT checksum FROM artifacts').get()).toEqual({ checksum: 'old-md5' });
    expect(db.getDatabase().prepare('SELECT COUNT(*) AS n FROM selected_artifacts').get()).toEqual({ n: 0 });
  });
});

// Synthetic media belongs only in tests; no model or TTS requests are made.
function media(name: string, streams: 'audio' | 'video' | 'both'): string {
  const output = path.join(dir, name);
  const args = ['-v', 'error', '-y'];
  if (streams !== 'audio') args.push('-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10');
  if (streams !== 'video') args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000');
  args.push('-t', '1');
  if (streams !== 'audio') args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (name.endsWith('.mp4') && streams !== 'video') args.push('-c:a', 'aac');
  execFileSync('ffmpeg', [...args, output]);
  return output;
}

describe('checked media validation', () => {
  it('validates real audio and persists positive duration', async () => {
    const input = media('valid.mp3', 'audio');
    const metadata = await validateAudio(input);
    expect(metadata.duration).toBeGreaterThan(0.9);
    expect(metadata.duration).toBeLessThan(1.2);
    const events: OperationEvent[] = [];
    const context = createOperationContext({ emit: event => events.push(event) });
    try {
      const selected = await publishArtifact(run, 'audio:0', input, fingerprint, validateAudio, { context });
      expect(selected).toMatchObject({ outcome: 'available', duration: metadata.duration });
      const publication = events.find(e => e.operation === 'publication' && e.phase === 'start');
      expect(publication).toBeDefined();
      for (const operation of ['probe', 'decode']) {
        expect(events).toContainEqual(expect.objectContaining({ operation, phase: 'end', outcome: 'success', parentOperationId: publication!.operationId }));
      }
      expect(await getSelectedArtifact(run.jobId, 'audio:0', fingerprint)).toEqual(selected);
    } finally { await context.scope.close(); }
  });

  it('rejects nonempty truncated MP3 rather than trusting a decodable prefix', async () => {
    const input = media('truncated.mp3', 'audio');
    const bytes = await fs.readFile(input);
    await fs.writeFile(input, bytes.subarray(0, Math.floor(bytes.length / 2)));
    expect((await fs.stat(input)).size).toBeGreaterThan(0);
    await expect(publishArtifact(run, 'audio:0', input, fingerprint, validateAudio)).rejects.toThrow();
    expect(await getSelectedArtifact(run.jobId, 'audio:0', fingerprint)).toBeNull();
  });

  it('requires both audio and video streams in MP4, and audio in an audio artifact', async () => {
    const videoOnly = media('video-only.mp4', 'video');
    const audioOnly = media('audio-only.mp4', 'audio');
    await expect(validateVideo(videoOnly)).rejects.toThrow(/audio/i);
    await expect(validateVideo(audioOnly)).rejects.toThrow(/video/i);
    await expect(validateAudio(videoOnly)).rejects.toThrow(/audio/i);
  });

  it('validates video with both streams and rejects a duration mismatch', async () => {
    const input = media('both.mp4', 'both');
    expect((await validateVideo(input, 1)).duration).toBeGreaterThan(0.9);
    await expect(validateVideo(input, 20)).rejects.toThrow(/duration/i);
    await expect(validateVideo(input, NaN)).rejects.toThrow(/duration/i);
  });

  it('maps moving video rather than an attached cover stream', async () => {
    const cover = path.join(dir, 'cover.png');
    const input = path.join(dir, 'cover-first.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=64x64', '-frames:v', '1', cover]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', cover, '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440', '-map', '0:v', '-map', '1:v', '-map', '2:a', '-t', '1',
      '-c:v:0', 'png', '-disposition:v:0', 'attached_pic', '-c:v:1', 'libx264', '-c:a', 'aac', input]);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
      'stream=codec_type:stream_disposition=attached_pic', '-of', 'json', input], { encoding: 'utf8' }));
    expect(probe.streams.some((stream: { disposition?: { attached_pic?: number } }) => stream.disposition?.attached_pic === 1)).toBe(true);
    const binary = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    const wrapper = path.join(dir, 'ffmpeg');
    const log = path.join(dir, 'ffmpeg-args');
    await fs.writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\nexec "${binary}" "$@"\n`, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = `${dir}:${previous}`;
    try { await validateVideo(input); } finally { process.env.PATH = previous; }
    const args = (await fs.readFile(log, 'utf8')).split('\n');
    expect(args[args.indexOf('-map') + 1]).toBe('0:V:0');
  });

  it('rejects a corrupt video payload even when FFprobe can read the container', async () => {
    const input = media('corrupt-payload.mp4', 'both');
    const bytes = await fs.readFile(input);
    const payload = bytes.indexOf(Buffer.from('mdat')) + 4;
    expect(payload).toBeGreaterThan(4);
    bytes.fill(0xff, payload, payload + 100);
    await fs.writeFile(input, bytes);
    // Container metadata alone is insufficient: decoding must run and its exit must be checked.
    expect(() => execFileSync('ffprobe', ['-v', 'quiet', '-show_format', input])).not.toThrow();
    await expect(validateVideo(input)).rejects.toThrow(/ffmpeg/i);
  });

  it('rejects invalid container bytes and empty input', async () => {
    await expect(validateAudio(await temporary('broken MP3'))).rejects.toThrow();
    await expect(validateVideo(await temporary('broken MP4'))).rejects.toThrow();
    await expect(publishArtifact(run, 'script', await temporary(''), fingerprint, validateText)).rejects.toThrow(/nonempty/i);
  });
});

describe.each([new ShutdownError(), new OwnershipLostError(), new OperationTimeoutError('integrity')])('artifact interruption %j', reason => {
  it('closes a partially read hash stream before rejecting with the cancellation reason', async () => {
    const file = await temporary('valid ' + 'x'.repeat(256 * 1024));
    const controller = new AbortController();
    const ctx = createOperationContext({ signal: controller.signal, emit() {} });
    const push = ReadStream.prototype.push;
    let closed = false;
    let interrupted = false;
    const spy = vi.spyOn(ReadStream.prototype, 'push').mockImplementation(function(this: ReadStream, chunk, encoding) {
      if (this.path === file && chunk && !interrupted) {
        interrupted = true;
        this.once('close', () => { closed = true; });
        queueMicrotask(() => controller.abort(reason));
      }
      return push.call(this, chunk, encoding);
    });
    try {
      await expect(hashFile(file, ctx)).rejects.toBe(reason);
      expect(interrupted).toBe(true);
      expect(closed).toBe(true);
      expect(db.readArtifactSelection(run.jobId, 'script')).toBeNull();
    } finally { spy.mockRestore(); await ctx.scope.close(); }
  });

  it('fences hash, reuse, and publication after rename', async () => {
    const controller = new AbortController();
    const context = createOperationContext({ signal: controller.signal, emit() {} });
    const input = await temporary();
    try {
      await expect(publishArtifact(run, 'script', input, fingerprint, validateText, {
        context, afterRename: async () => { controller.abort(reason); },
      })).rejects.toBe(reason);
      expect(db.readArtifactSelection(run.jobId, 'script')).toBeNull();
      await expect(hashFile(input, context)).rejects.toBe(reason);
      await expect(getSelectedArtifact(run.jobId, 'script', fingerprint, context)).rejects.toBe(reason);
    } finally { await context.scope.close(); }
  });
});

it.each(['validator', 'rename observer'] as const)('joins a gated local %s before publishing an interruption', async kind => {
  const controller = new AbortController();
  const reason = new ShutdownError();
  const ctx = createOperationContext({ signal: controller.signal, emit() {} });
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  async function observer(file: string) {
    enter();
    await gate;
    await fs.writeFile(file + '.observed', 'closed');
    order.push('file closed');
    if (kind === 'rename observer') throw Error('observer failed after shutdown');
  }
  let callbackSignal: AbortSignal | undefined;
  const result = publishArtifact(run, 'script', await temporary(), fingerprint, kind === 'validator'
    ? (file, options) => { callbackSignal = options?.context.signal; return observer(file); }
    : validateText, {
    context: ctx,
    afterRename: kind === 'rename observer'
      ? (file, child) => { callbackSignal = child?.signal; return observer(file); } : undefined,
  }).catch(error => error)
    .finally(async () => { await ctx.scope.close(); order.push('drained'); });
  try {
    await Promise.race([entered, result]);
    controller.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);
    expect(callbackSignal?.reason).toBe(reason);
  } finally { release(); await result; }
  expect(await result).toBe(reason);
  expect(order).toEqual(['file closed', 'drained']);
  expect(db.readArtifactSelection(run.jobId, 'script')).toBeNull();
});
