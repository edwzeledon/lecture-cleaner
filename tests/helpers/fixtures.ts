import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const DIR = path.resolve('.test-artifacts', 'fixtures');

/** Two-page PDF generated with Pillow (raster pages: "Slide One", "Slide Two"). */
export function fixturePdf(): string {
  fs.mkdirSync(DIR, { recursive: true });
  const p = path.join(DIR, 'deck.pdf');
  if (!fs.existsSync(p)) {
    const py = [
      'from PIL import Image, ImageDraw',
      'imgs = []',
      "for t in ['Slide One', 'Slide Two']:",
      "    im = Image.new('RGB', (1280, 720), 'white')",
      '    d = ImageDraw.Draw(im)',
      "    d.text((100, 100), t, fill='black')",
      '    imgs.append(im)',
      `imgs[0].save(r'${p}', save_all=True, append_images=imgs[1:])`,
    ].join('\n');
    execSync(`${process.env.PYTHON || 'python3'} -c "${py.replace(/"/g, '\\"')}"`);
  }
  return p;
}

/** 1280x720 solid PNG via ffmpeg. */
export function fixturePng(): string {
  fs.mkdirSync(DIR, { recursive: true });
  const p = path.join(DIR, 'slide.png');
  if (!fs.existsSync(p)) {
    execSync(`ffmpeg -f lavfi -i color=c=steelblue:s=1280x720 -frames:v 1 -y "${p}" 2>/dev/null`);
  }
  return p;
}

/** ~1 second of silence as mp3 via ffmpeg. */
export function fixtureSilence(): string {
  fs.mkdirSync(DIR, { recursive: true });
  const p = path.join(DIR, 'silence.mp3');
  if (!fs.existsSync(p)) {
    execSync(`ffmpeg -f lavfi -i anullsrc=r=24000:cl=mono -t 1 -q:a 9 -y "${p}" 2>/dev/null`);
  }
  return p;
}
