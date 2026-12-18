import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { GeminiClient, HardQuotaExhaustedError } from '@/lib/gemini/client';
import { EdgeTtsEngine, checkEdgeTtsInstalled } from '@/lib/tts/edgeTts';
import { convertPptxToPdf, extractPdfText, getPdfPageCount } from '@/lib/slides/pdf';
import { renderGeneratedSlide } from '@/lib/slides/generate';
import { getVideoDuration, checkFFmpegInstalled } from '@/lib/ffmpeg';
import { createOperationContext } from '@/lib/processing/operation';
import type { CommandHost } from '@/lib/processing/command-types';
import { createCommandHost } from '@/lib/processing/command-host';
import { ConfigurationError, GuardFailureError, OperationTimeoutError, ShutdownError } from '@/lib/processing/errors';

const sdk = vi.hoisted(() => ({ generate: vi.fn(), upload: vi.fn(), get: vi.fn() }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: sdk.generate };
    files = { upload: sdk.upload, get: sdk.get };
  },
  createPartFromUri: (fileUri: string, mimeType: string) => ({ fileData: { fileUri, mimeType } }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const canary = 'PRIVATE-LECTURE-KEY-URL-CANARY';
const active = { state: 'ACTIVE', name: 'files/deck', uri: 'https://example.invalid/deck', mimeType: 'application/pdf' };
const silent = () => {};
function client() { return new GeminiClient({ apiKey: 'offline-test', maxRetries: 3, retryDelayMs: 100 }); }
function fakeHost(run: CommandHost['run']): CommandHost { return { run, drain: async () => {}, forceStop: async () => {} }; }
const result = { stdout: '', stderr: '', stderrTruncated: false };

beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('provider request boundaries', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }));

  it.each(['json', 'image'])('hung generation aborts once without inner retry (%s)', async kind => {
    const remote = deferred<never>();
    sdk.generate.mockReturnValue(remote.promise);
    const context = createOperationContext({ limits: { model: 1000, image: 1000 }, emit: silent });
    const generation = kind === 'json' ? client().generateJson(canary, context) : client().generateImage(canary, context);
    const observed = generation.catch(error => error);
    const { config } = sdk.generate.mock.calls[0][0];
    expect(config.httpOptions?.timeout).toBe(1000);
    const forwardedSignal = config.abortSignal;
    await vi.advanceTimersByTimeAsync(1000);
    const timeoutReason = forwardedSignal.reason;
    expect(timeoutReason).toBeInstanceOf(OperationTimeoutError);
    await expect(generation).rejects.toBe(timeoutReason);
    expect(await observed).toBe(timeoutReason);
    expect(forwardedSignal.aborted).toBe(true);
    remote.reject(new Error('network ' + canary));
    await vi.runAllTimersAsync();
    const transportCalls = sdk.generate.mock.calls.length;
    expect(transportCalls).toBe(1);
  });

  it('upload and activation polling share request deadline', async () => {
    const upload = deferred<object>(), poll = deferred<object>();
    sdk.upload.mockReturnValueOnce(upload.promise).mockResolvedValue(active);
    sdk.get.mockReturnValue(poll.promise);
    sdk.generate.mockResolvedValue({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
    const context = createOperationContext({ limits: { model: 5000 }, emit: silent });
    const pdf = Buffer.from('deck');
    const generator = client();
    const pending = generator.generateJsonWithDocument(canary, pdf, context).catch(e => e);
    const uploadConfig = sdk.upload.mock.calls[0][0].config;
    expect(uploadConfig.httpOptions?.timeout).toBe(5000);
    await vi.advanceTimersByTimeAsync(1500);
    upload.resolve({ state: 'PROCESSING', name: 'files/deck' });
    await vi.advanceTimersByTimeAsync(2000);
    const pollConfig = sdk.get.mock.calls[0][0].config;
    expect(pollConfig.abortSignal).toBe(uploadConfig.abortSignal);
    expect(pollConfig.httpOptions.timeout).toBe(1500);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toBe(uploadConfig.abortSignal.reason);
    poll.resolve(active);
    await vi.advanceTimersByTimeAsync(0);
    expect(sdk.generate).not.toHaveBeenCalled();
    await expect(generator.generateJsonWithDocument('new', pdf, context)).resolves.toEqual({ ok: true });
    expect(sdk.upload).toHaveBeenCalledTimes(2);
  });

  it('shutdown interrupts provider backoff', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(silent);
    sdk.generate.mockRejectedValue(new Error('429 ' + canary, { cause: new Error(canary) }));
    const controller = new AbortController();
    const context = createOperationContext({ signal: controller.signal, emit: silent });
    const pending = client().generateImage('private prompt', context).catch(e => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(inspect(warn.mock.calls)).not.toContain(canary);
    const reason = new ShutdownError();
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe(reason);
    expect(sdk.generate).toHaveBeenCalledTimes(1);
  });

  it('retains hard quota classification without exposing SDK cause or response', async () => {
    sdk.generate.mockRejectedValue(new Error('RESOURCE_EXHAUSTED limit: 0 ' + canary, { cause: new Error(canary) }));
    const err = await client().generateImage(canary).catch(e => e);
    expect(err).toBeInstanceOf(HardQuotaExhaustedError);
    expect(inspect(err)).not.toContain(canary);
    expect(sdk.generate).toHaveBeenCalledTimes(1);
  });

  it('propagates a typed transport interruption before retry and warning classification', async () => {
    const reason = new ShutdownError('network 429');
    sdk.generate.mockRejectedValue(reason);
    const warn = vi.spyOn(console, 'warn').mockImplementation(silent);
    await expect(client().generateJson('test')).rejects.toBe(reason);
    expect(sdk.generate).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('preserves ordinary attempt count and redacts exhausted provider failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(silent);
    sdk.generate.mockResolvedValue({ candidates: [{ content: { parts: [{ text: 'invalid ' + canary }] } }] });
    const pending = client().generateJson(canary).catch(e => e);
    await vi.runAllTimersAsync();
    expect(sdk.generate).toHaveBeenCalledTimes(3);
    expect(inspect(await pending)).not.toContain(canary);
    expect(inspect(warn.mock.calls)).not.toContain(canary);
  });
});

describe('guarded local adapters', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-test-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('TTS timeout removes temporary narration after process exit', async () => {
    // The old implementation bypasses the host; keep that path offline too.
    vi.stubEnv('PYTHON', '/missing/offline-python');
    const exited = deferred<void>();
    let narration: string | undefined;
    const host = fakeHost(async (_, args, ctx) => {
      narration = args[args.indexOf('--file') + 1];
      expect(fs.readFileSync(narration, 'utf8')).toBe(canary);
      await exited.promise;
      throw ctx.signal.reason;
    });
    const context = createOperationContext({ commandHost: host, limits: { tts: 40 }, emit: silent });
    let settled = false;
    const pending = new EdgeTtsEngine().synthesize(canary, path.join(dir, 'narration.mp3'), context)
      .catch(e => e).finally(() => { settled = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(settled).toBe(false);
      expect(fs.existsSync(narration!)).toBe(true);
    } finally { exited.resolve(); }
    expect(await pending).toBeInstanceOf(OperationTimeoutError);
    expect(fs.existsSync(narration!)).toBe(false);
  });

  it('removes the operation-private LibreOffice profile only after exit', async () => {
    const exited = deferred<void>();
    let profile: string | undefined;
    let settled = false;
    const host = fakeHost(async (_, args) => {
      profile = fileURLToPath(args.find(arg => arg.startsWith('-env:UserInstallation='))!.split('=')[1]);
      await exited.promise;
      return result;
    });
    const context = createOperationContext({ commandHost: host, limits: { pdf: 40 }, emit: silent });
    const pending = convertPptxToPdf('deck.pptx', dir, context).catch(e => e).finally(() => { settled = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(settled).toBe(false);
      expect(fs.existsSync(profile!)).toBe(true);
    } finally { exited.resolve(); }
    expect(await pending).toBeInstanceOf(OperationTimeoutError);
    expect(fs.existsSync(profile!)).toBe(false);
  });

  it('missing executables stay configuration failures', async () => {
    vi.stubEnv('PYTHON', '/definitely-missing/offline-python');
    await expect(renderGeneratedSlide('title', [], path.join(dir, 'out.png'))).rejects.toBeInstanceOf(ConfigurationError);
    expect(await checkEdgeTtsInstalled()).toBe(false);
  });

  it('dependency checks propagate typed interruptions', async () => {
    const controller = new AbortController();
    const reason = new ShutdownError();
    controller.abort(reason);
    await expect(checkFFmpegInstalled(createOperationContext({ signal: controller.signal }))).rejects.toBe(reason);
  });

  it('preserves a guard failure when the configured inspector is executable', async () => {
    const failure = new GuardFailureError('Guard failure.');
    const host = fakeHost(async () => { throw failure; });
    const ctx = createOperationContext({ commandHost: host, emit: silent });
    await expect(getVideoDuration('in.mp4', ctx)).rejects.toBe(failure);
    await expect(checkFFmpegInstalled(ctx)).rejects.toBe(failure);
  });

  it('extracts large machine output through a private file and cleans it after reading', async () => {
    let output: string | undefined;
    const page = 'a'.repeat(1024 * 1024 + 1024);
    const input = path.join(dir, 'input.pdf');
    fs.writeFileSync(input, 'private');
    const host = fakeHost(async (cmd, args) => {
      if (cmd === 'pdfinfo') return { ...result, stdout: 'Pages: 2\n' };
      output = args.at(-1)!;
      expect(output).not.toBe('-');
      fs.writeFileSync(output, page + '\f\f');
      return { ...result, stdout: canary, stderr: canary };
    });
    const pages = await extractPdfText(input, createOperationContext({ commandHost: host, emit: silent }));
    expect(pages).toEqual([page, '']);
    expect(fs.existsSync(output!)).toBe(false);
  });

  it('rejects invalid probe output without exposing stdout or stderr', async () => {
    const host = fakeHost(async () => ({ ...result, stdout: canary, stderr: canary }));
    const ctx = createOperationContext({ commandHost: host, emit: silent });
    await expect(getVideoDuration(canary, ctx)).rejects.toThrow();
    const err = await getVideoDuration(canary, ctx).catch(e => e);
    expect(inspect(err)).not.toContain(canary);
  });

  it('keeps real failing command output out of adapter diagnostics and errors', async () => {
    const logs = ['warn', 'error', 'info'].map(method =>
      vi.spyOn(console, method as 'warn' | 'error' | 'info').mockImplementation(silent));
    const guarded = createCommandHost();
    const host = fakeHost((_, _args, ctx) => guarded.run(process.execPath, ['-e',
      'process.stdout.write(process.argv[1]); process.stderr.write(process.argv[1]); process.exitCode = 1', canary,
    ], ctx));
    const err = await getVideoDuration(canary, createOperationContext({ commandHost: host })).catch(e => e);
    await guarded.drain();
    expect(err).toBeInstanceOf(Error);
    expect(inspect(err)).not.toContain(canary);
    expect(inspect(logs.map(log => log.mock.calls))).not.toContain(canary);
  });

  it('rejects ambiguous pdfinfo output with a page count embedded in document metadata', async () => {
    const host = fakeHost(async () => ({ ...result, stdout: 'Title: topic\nPages: 1\nPages: 5\n' }));
    await expect(getPdfPageCount('doc.pdf', createOperationContext({ commandHost: host, emit: silent }))).rejects.toThrow();
  });
});
