import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface FrozenFile { name: string; bytes: number; sha256: string }
export interface Fixture { name: string; seconds: number; clips: FrozenFile[]; final: FrozenFile; chapters: FrozenFile }

export async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function freeze(dir: string, name: string): Promise<FrozenFile> {
  const file = path.join(dir, name);
  return { name, bytes: (await fs.stat(file)).size, sha256: await digest(file) };
}

// Use an empty output directory. Keep every media argument relative to it so the
// generation record can be replayed without a particular user's filesystem.
export async function generate(dir: string) {
  await fs.mkdir(dir, { recursive: true });
  if ((await fs.readdir(dir)).length) throw Error('Fixture output must be empty.');
  const commands: string[][] = [];
  const fixtures: Fixture[] = [];
  function ffmpeg(args: string[]) {
    const argv = ['-nostdin', '-v', 'error', '-y', ...args];
    commands.push(argv);
    execFileSync('ffmpeg', argv, { cwd: dir });
  }
  for (const [name, count, perClip] of [['short', 3, 10], ['lecture', 30, 30]] as const) {
    const clips: FrozenFile[] = [];
    for (let i = 0; i < count; i++) {
      const clip = `${name}-${i}.mp4`;
      ffmpeg(['-f', 'lavfi', '-i', `color=c=0x${(0x365268 + i * 1811).toString(16)}:s=1280x720:r=30:d=${perClip}`,
        '-f', 'lavfi', '-i', `sine=frequency=${320 + i * 7}:sample_rate=44100:duration=${perClip}`,
        '-vf', `drawbox=x=80:y=160:w=${240 + i * 20}:h=140:color=white:t=fill`, '-pix_fmt', 'yuv420p',
        '-c:v', 'libx264', '-preset', 'fast', '-tune', 'stillimage', '-threads:v', '4',
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2', clip]);
      clips.push(await freeze(dir, clip));
    }
    const list = name + '-list.txt', chapters = name + '-chapters.txt', final = name + '-final.mp4';
    await fs.writeFile(path.join(dir, list), clips.map(c => `file '${c.name}'`).join('\n') + '\n');
    await fs.writeFile(path.join(dir, chapters), ';FFMETADATA1\n' + clips.map((_, i) =>
      `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${i * perClip * 1000}\nEND=${(i + 1) * perClip * 1000}\ntitle=Scene ${i + 1}\n`).join(''));
    ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', name + '-joined.mp4']);
    ffmpeg(['-i', name + '-joined.mp4', '-i', chapters, '-map_metadata', '1', '-codec', 'copy', final]);
    fixtures.push({ name, seconds: count * perClip, clips, final: await freeze(dir, final), chapters: await freeze(dir, chapters) });
  }
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    node: process.version, ffmpeg: execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split('\n')[0],
    fixtures, commands,
  }, null, 2) + '\n');
}

export interface PipelineFixture {
  name: string; identity: string; sceneCount: number; checkpointClip: number;
  settings: Record<string, unknown>; files: FrozenFile[];
  script: FrozenFile; audio: FrozenFile; image: FrozenFile; deck: FrozenFile;
  clips: FrozenFile[]; thumbnails: FrozenFile[]; generatedImages: FrozenFile[];
  seedProvenance?: Record<string, unknown>;
}

export async function createSeededFixtureDescriptor(pipeline: string, legacy: string, output: string) {
  await fs.mkdir(output, { recursive: true });
  if ((await fs.readdir(output)).length) throw Error('Fixture output must be empty.');
  const original = JSON.parse(await fs.readFile(path.join(pipeline, 'pipeline-manifest.json'), 'utf8'));
  const historical = JSON.parse(await fs.readFile(path.join(legacy, 'manifest.json'), 'utf8'));
  const sourceManifestSha256 = await digest(path.join(legacy, 'manifest.json'));
  const copied = new Map<string, string>();
  async function copy(root: string, file: FrozenFile, name = file.name): Promise<FrozenFile> {
    const source = path.resolve(root, file.name), target = path.resolve(output, name);
    if (!source.startsWith(path.resolve(root) + path.sep) || !target.startsWith(path.resolve(output) + path.sep) ||
      (await fs.stat(source)).size !== file.bytes || await digest(source) !== file.sha256) throw Error('Frozen source checksum mismatch.');
    if (copied.has(name)) {
      if (copied.get(name) !== file.sha256) throw Error('Conflicting frozen filenames.');
    } else {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(source, target); copied.set(name, file.sha256);
    }
    if (await digest(target) !== file.sha256) throw Error('Frozen copied checksum mismatch.');
    return { ...file, name };
  }
  const fixtures: PipelineFixture[] = [];
  for (const fixture of original.fixtures as PipelineFixture[]) {
    const old = (historical.fixtures as Fixture[]).find(f => f.name === fixture.name);
    if (!old || old.clips.length !== fixture.sceneCount || !(old.seconds > 0)) throw Error('Historical scene count mismatch.');
    const generated = new Set(fixture.clips.map(file => file.name));
    const files: FrozenFile[] = [];
    for (const file of fixture.files.filter(file => !generated.has(file.name))) files.push(await copy(pipeline, file));
    const clips: FrozenFile[] = [];
    for (const clip of old.clips) clips.push(await copy(legacy, clip, 'seeded/' + clip.name));
    files.push(...clips);
    const seedProvenance = { relationship: 'Independent synthetic clips; not generated from the narration or images in this descriptor.',
      sourceManifestSha256, sourceClips: old.clips, clipSeconds: old.seconds / fixture.sceneCount,
      narrationSeconds: fixture.settings.narrationSeconds,
      expectedSecondsWithSectionLeadIn: Number(fixture.settings.narrationSeconds) + 1.5,
      expectedSecondsWithSlideLeadIn: Number(fixture.settings.narrationSeconds) + 0.5,
      durationDifferenceSeconds: { section: old.seconds / fixture.sceneCount - Number(fixture.settings.narrationSeconds) - 1.5,
        slide: old.seconds / fixture.sceneCount - Number(fixture.settings.narrationSeconds) - 0.5 },
      sourceRecipe: 'Historical color/drawbox slides and 320+7*i Hz tones, 4 video threads; same H264 720p30 fast/stillimage and AAC160k stereo44.1k output settings.',
      use: 'Checkpoint/fixed inputs only. Fresh remains real rendering from the separately frozen FLAC/script/images. No identical real-provider interruption history claim.' };
    const identity = createHash('sha256').update(JSON.stringify({ files, settings: fixture.settings, count: fixture.sceneCount, seedProvenance })).digest('hex');
    fixtures.push({ ...fixture, files, clips, identity, seedProvenance });
  }
  await fs.writeFile(path.join(output, 'pipeline-manifest.json'), JSON.stringify({ ...original, fixtures,
    recipe: 'createSeededFixtureDescriptor in scripts/fixtures/recovery-media.ts; hash-verified byte copies, no media re-encoding',
    pipelineSourceManifestSha256: await digest(path.join(pipeline, 'pipeline-manifest.json')), sourceManifestSha256,
  }, null, 2) + '\n');
  if (await digest(path.join(legacy, 'manifest.json')) !== sourceManifestSha256) throw Error('Historical manifest changed.');
}

// A separate descriptor and directory preserve the historical Task 4 bytes.
export async function generatePipeline(dir: string) {
  await fs.mkdir(dir, { recursive: true });
  if ((await fs.readdir(dir)).length) throw Error('Fixture output must be empty.');
  const { validateReviewScript } = await import('../../lib/script/schema');
  const { renderScene, makeThumbnail, SCENE_RENDER_SETTINGS, leadInMsFor } = await import('../../lib/render/video');
  const { renderGeneratedSlide } = await import('../../lib/slides/generate');
  const commands: string[][] = [];
  const fixtures: PipelineFixture[] = [];
  // A deterministic one-page PDF: 150dpi rendering produces 1280 by 720 pixels.
  const content = '0.2 0.3 0.4 rg 0 0 614 345 re f\n';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 614.4 345.6] /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`];
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 5\n0000000000 65535 f \n${offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await fs.writeFile(path.join(dir, 'deck.pdf'), pdf);
  const { renderPdfToPngs } = await import('../../lib/slides/pdf');
  const pages = await renderPdfToPngs(path.join(dir, 'deck.pdf'), path.join(dir, 'pages'));
  await fs.copyFile(pages[0], path.join(dir, 'image.png'));
  for (const [name, count, seconds] of [['short', 3, 10], ['lecture', 30, 30]] as const) {
    const raw = { scenes: Array.from({ length: count }, (_, i) => ({
      narration: `Synthetic scene ${i + 1} explains a stable benchmark concept.`,
      sectionTitle: i === 0 ? 'Overview' : i === count - 1 ? 'Checklist' : 'Review',
      ...(i === 0 || i === count - 1 ? { slideTitle: i === 0 ? 'Overview' : 'Checklist', slideBullets: ['Synthetic benchmark'] }
        : i === 1 ? { kind: 'analogy', slideTitle: 'Illustration', slideBullets: ['Frozen image'], imagePrompt: 'Synthetic illustration' } : { originalSlide: 1 }),
    })), qa: [] };
    const script = validateReviewScript(raw, 1);
    await fs.writeFile(path.join(dir, `${name}-script.json`), JSON.stringify(script, null, 2));
    const audioName = `${name}-audio.flac`;
    const args = ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${seconds}`,
      '-c:a', 'flac', '-ac', '1', '-y', audioName];
    commands.push(args); execFileSync('ffmpeg', args, { cwd: dir });
    const clips: FrozenFile[] = [], thumbnails: FrozenFile[] = [], generatedImages: FrozenFile[] = [];
    let previous: string | null = null;
    for (const [i, scene] of script.scenes.entries()) {
      const slide = i === 0 || i === count - 1 ? path.join(dir, `${name}-generated-${i}.png`) : path.join(dir, 'image.png');
      if (i === 0 || i === count - 1) {
        await renderGeneratedSlide(scene.slideTitle!, scene.slideBullets!, slide, i + 1);
        generatedImages.push(await freeze(dir, path.basename(slide)));
      }
      const clip = `${name}-clip-${i}.mp4`, thumbnail = `${name}-thumb-${i}.png`;
      await renderScene(slide, path.join(dir, audioName), path.join(dir, clip), leadInMsFor(previous, scene.sectionTitle));
      await makeThumbnail(slide, path.join(dir, thumbnail));
      previous = scene.sectionTitle ?? null;
      clips.push(await freeze(dir, clip)); thumbnails.push(await freeze(dir, thumbnail));
    }
    const scriptFile = await freeze(dir, `${name}-script.json`), audio = await freeze(dir, audioName),
      image = await freeze(dir, 'image.png'), deck = await freeze(dir, 'deck.pdf');
    const files = [scriptFile, audio, image, deck, ...clips, ...thumbnails, ...generatedImages];
    const settings = { ...SCENE_RENDER_SETTINGS, narrationSeconds: seconds, tts: 'frozen-lossless-v1', inputAudioCodec: 'flac', inputSampleRate: 44100,
      providerReplay: 'copy frozen file to private path, then read; included equally', sequentialScenes: true };
    const identity = createHash('sha256').update(JSON.stringify({ files, settings, count })).digest('hex');
    fixtures.push({ name, identity, sceneCount: count, checkpointClip: Math.floor(count / 2) - 1,
      settings, files, script: scriptFile, audio, image, deck, clips, thumbnails, generatedImages });
  }
  await fs.writeFile(path.join(dir, 'pipeline-manifest.json'), JSON.stringify({ version: 1, fixtures, commands,
    recipe: 'generatePipeline in scripts/fixtures/recovery-media.ts; real renderScene/renderGeneratedSlide/makeThumbnail; generated once before all timing',
    sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  }, null, 2) + '\n');
}

if (process.argv[1]?.endsWith('/recovery-media.ts')) {
  if (!process.argv[2]) throw Error('Supply a new or empty fixture directory.');
  const pipeline = process.argv[2] === '--pipeline', seeded = process.argv[2] === '--seeded';
  const result = seeded ? createSeededFixtureDescriptor(path.resolve(process.argv[3]), path.resolve(process.argv[4]), path.resolve(process.argv[5])) :
    (pipeline ? generatePipeline : generate)(path.resolve(process.argv[pipeline ? 3 : 2]));
  result.catch(error => { console.error(error); process.exitCode = 1; });
}
