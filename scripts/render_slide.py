#!/usr/bin/env python3
"""Render a simple title + bullets slide to a 1280x720 PNG. Used when no slide deck is uploaded."""
import argparse
import json
import sys

from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT = 1280, 720
BG = (253, 252, 248)      # matches app off-white
FG = (23, 23, 23)
ACCENT = (85, 107, 47)    # app olive green


def load_font(size):
    candidates = [
        '/System/Library/Fonts/Helvetica.ttc',
        '/System/Library/Fonts/Supplemental/Arial.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    ]
    for p in candidates:
        try:
            return ImageFont.truetype(p, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10.1 has no size kwarg
        return ImageFont.load_default()


def wrap(draw, text, font, max_width):
    words, lines, cur = text.split(), [], ''
    for w in words:
        trial = (cur + ' ' + w).strip()
        if draw.textlength(trial, font=font) <= max_width:
            cur = trial
        else:
            if cur:
                lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--title', required=True)
    ap.add_argument('--bullets', default='[]', help='JSON array of bullet strings')
    ap.add_argument('--output', required=True)
    args = ap.parse_args()
    bullets = json.loads(args.bullets)

    im = Image.new('RGB', (WIDTH, HEIGHT), BG)
    d = ImageDraw.Draw(im)
    title_font = load_font(52)
    bullet_font = load_font(32)

    d.rectangle([0, 0, WIDTH, 8], fill=ACCENT)
    y = 80
    for line in wrap(d, args.title, title_font, WIDTH - 160):
        d.text((80, y), line, font=title_font, fill=FG)
        y += 66
    y += 30
    for b in bullets[:6]:
        d.ellipse([80, y + 14, 92, y + 26], fill=ACCENT)
        for j, line in enumerate(wrap(d, b, bullet_font, WIDTH - 220)):
            d.text((110, y), line, font=bullet_font, fill=FG)
            y += 42
        y += 12
        if y > HEIGHT - 80:
            break

    im.save(args.output)
    print(f'wrote {args.output}')


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        print(f'render_slide failed: {e}', file=sys.stderr)
        sys.exit(1)
