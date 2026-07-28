#!/usr/bin/env python3
"""Render a review slide (title + bullets) to a 1280x720 PNG.

Used when no original deck page is displayed. v9 "Highlight Reel" identity:
paper-white frame, pen-ink type (Bricolage Grotesque title + Atkinson
Hyperlegible bullets), a rotated yellow highlighter bar behind the first title
line, a hairline rule, square pen-blue bullet markers, and an optional index tab.
"""
import argparse
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT = 1280, 720
BG = (250, 250, 248)        # paper #FAFAF8
INK = (34, 38, 61)          # pen ink #22263D
ACCENT = (40, 70, 201)      # pen blue #2846C9
BORDER = (230, 231, 227)    # hairline #E6E7E3
MUTED = (92, 97, 114)       # muted #5C6172 -- used for the bullet-overflow marker line
HIGHLIGHT = (253, 230, 138)  # highlighter yellow #FDE68A
SURFACE = (255, 255, 255)   # raised surface #FFFFFF

# Content block geometry (measured from the left edge of the frame).
CONTENT_LEFT = 96
TITLE_MAX_W = WIDTH - CONTENT_LEFT - 150   # right breathing room for the title
BULLET_TEXT_X = CONTENT_LEFT + 44          # text indent past the marker
BULLET_MAX_W = WIDTH - BULLET_TEXT_X - 210  # cap bullets so text never crowds the edge
TOP_BOTTOM_PAD = 64      # min padding above/below the centered block

FONT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'fonts')


def _font_path(name):
    return os.path.join(FONT_DIR, name)


# Static instances -- no variable axes, so weight is a file choice, not a coordinate.
_DISPLAY = {
    600: _font_path('BricolageGrotesque-SemiBold.ttf'),
    700: _font_path('BricolageGrotesque-Bold.ttf'),
}
_SANS = {
    400: _font_path('AtkinsonHyperlegible-Regular.ttf'),
    700: _font_path('AtkinsonHyperlegible-Bold.ttf'),
}

_FALLBACKS = [
    '/System/Library/Fonts/Helvetica.ttc',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
]


def _fallback_font(size):
    for p in _FALLBACKS:
        try:
            return ImageFont.truetype(p, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10.1 has no size kwarg
        return ImageFont.load_default()


def _load_static(table, size, weight, default_weight):
    path = table.get(weight, table[default_weight])
    try:
        return ImageFont.truetype(path, size)
    except OSError:
        print(f'warn: font unavailable, falling back: {path}', file=sys.stderr)
        return _fallback_font(size)


def load_display(size, weight=700):
    """Bricolage Grotesque display sans (static SemiBold 600 / Bold 700)."""
    return _load_static(_DISPLAY, size, weight, 700)


def load_sans(size, weight=400):
    """Atkinson Hyperlegible body sans (static Regular 400 / Bold 700)."""
    return _load_static(_SANS, size, weight, 400)


def wrap(draw, text, font, max_width):
    words, lines, cur = text.split(), [], ''
    for w in words:
        trial = (cur + ' ' + w).strip()
        if draw.textlength(trial, font=font) <= max_width or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def build_layout(draw, title, bullets, title_size, bullet_size):
    """Build a list of positioned rows (relative to y=0) and the total block height.

    Rows: ('title', text, y, line_h) | ('rule', y) | ('bullet', text, y, line_h, first)
    """
    title_font = load_display(title_size)
    bullet_font = load_sans(bullet_size)

    title_lh = int(title_size * 1.14)
    bullet_lh = int(bullet_size * 1.32)
    rule_gap_top = int(title_size * 0.42)   # space between title and rule
    rule_gap_bot = int(title_size * 0.52)   # space between rule and first bullet
    bullet_gap = int(bullet_size * 0.5)     # space between separate bullets

    rows = []
    y = 0
    for line in wrap(draw, title, title_font, TITLE_MAX_W):
        rows.append(('title', line, y, title_lh))
        y += title_lh

    has_bullets = any(b.strip() for b in bullets)
    if has_bullets:
        y += rule_gap_top
        rows.append(('rule', y))
        y += rule_gap_bot
        for b in bullets:
            if not b.strip():
                continue
            wrapped = wrap(draw, b, bullet_font, BULLET_MAX_W)
            for k, line in enumerate(wrapped):
                rows.append(('bullet', line, y, bullet_lh, k == 0))
                y += bullet_lh
            y += bullet_gap
        if rows and rows[-1][0] == 'bullet':
            y -= bullet_gap  # trim trailing gap
    else:
        # title-only slide: add the rule as a quiet flourish
        y += rule_gap_top
        rows.append(('rule', y))
        y += 2

    return rows, y, title_font, bullet_font


def _row_max_width(kind):
    return TITLE_MAX_W if kind == 'title' else BULLET_MAX_W


def max_overflow(draw, rows, title_font, bullet_font):
    """Largest amount (px) by which any text line exceeds its max width; 0 if all fit.

    wrap() only breaks on spaces, so overflow appears only for a single token
    longer than its column (e.g. a 70-char unbroken title at full scale).
    """
    worst = 0
    for row in rows:
        if row[0] == 'title':
            w = draw.textlength(row[1], font=title_font)
        elif row[0] == 'bullet':
            w = draw.textlength(row[1], font=bullet_font)
        else:
            continue
        worst = max(worst, w - _row_max_width(row[0]))
    return worst


def _ellipsize(draw, text, font, max_w):
    if draw.textlength(text, font=font) <= max_w:
        return text
    ell = '…'
    s = text
    while s and draw.textlength(s + ell, font=font) > max_w:
        s = s[:-1]
    return (s + ell) if s else ell


def truncate_rows(draw, rows, title_font, bullet_font):
    """At the type-scale floor, ellipsize any line still wider than its column."""
    out = []
    for row in rows:
        if row[0] == 'title':
            out.append((row[0], _ellipsize(draw, row[1], title_font, TITLE_MAX_W), row[2], row[3]))
        elif row[0] == 'bullet':
            out.append((row[0], _ellipsize(draw, row[1], bullet_font, BULLET_MAX_W), row[2], row[3], row[4]))
        else:
            out.append(row)
    return out


# Type-scale floor: 55% of base. Below this we ellipsize rather than shrink further,
# so text stays legible and the block never collapses.
FLOOR_TITLE = 48
FLOOR_BULLET = 24


def _overflow_marker(n):
    return f'… +{n} more'


def drop_overflowing_bullets(draw, title, bullets, title_size, bullet_size, avail):
    """At the type-scale floor, the horizontal fit is guaranteed by ellipsizing, but a
    long bullet LIST can still blow the vertical budget (e.g. 14+ single-line bullets),
    which would otherwise render rows off the bottom of the canvas.

    Drop trailing bullets one at a time until the block fits, then replace the last
    surviving bullet with a "... +N more" marker so the truncation is visible rather
    than silently clipped. Returns the possibly-shortened bullets list.
    """
    non_empty = [i for i, b in enumerate(bullets) if b.strip()]
    if len(non_empty) < 2:
        return bullets  # nothing sensible to drop -- leave the single bullet be

    kept = list(bullets)
    dropped = 0
    while True:
        rows, total_h, _tf, _bf = build_layout(draw, title, kept, title_size, bullet_size)
        if total_h <= avail:
            break
        last_idx = next((i for i in range(len(kept) - 1, -1, -1) if kept[i].strip()), None)
        # Always keep at least one bullet slot standing so the marker has somewhere to live.
        if last_idx is None or dropped >= len(non_empty) - 1:
            break
        kept[last_idx] = ''
        dropped += 1

    if dropped == 0:
        return kept

    marker_idx = next(i for i in range(len(kept) - 1, -1, -1) if kept[i].strip())
    kept[marker_idx] = _overflow_marker(dropped + 1)  # +1 for the replaced slot itself
    return kept


def fit_layout(draw, title, bullets):
    """Shrink the type scale until the block fits BOTH the vertical budget and the
    horizontal column widths; at the floor, truncate overflowing lines with an ellipsis.
    Never crashes: always returns a renderable layout."""
    title_size, bullet_size = 88, 44
    avail = HEIGHT - 2 * TOP_BOTTOM_PAD
    for _ in range(40):
        rows, total_h, tf, bf = build_layout(draw, title, bullets, title_size, bullet_size)
        fits_v = total_h <= avail
        fits_h = max_overflow(draw, rows, tf, bf) <= 0
        if fits_v and fits_h:
            return rows, total_h, tf, bf, title_size, bullet_size
        at_floor = title_size <= FLOOR_TITLE and bullet_size <= FLOOR_BULLET
        if at_floor:
            break
        title_size = max(FLOOR_TITLE, int(title_size * 0.92))
        bullet_size = max(FLOOR_BULLET, int(bullet_size * 0.92))
    # Floor reached (or exhausted): keep the block from clipping by ellipsizing wide lines.
    rows, total_h, tf, bf = build_layout(draw, title, bullets, FLOOR_TITLE, FLOOR_BULLET)
    rows = truncate_rows(draw, rows, tf, bf)
    if total_h > avail:
        # Horizontal ellipsizing alone doesn't help a too-tall bullet list -- fall back
        # to dropping trailing bullets so nothing renders off the bottom of the canvas.
        bullets = drop_overflowing_bullets(draw, title, bullets, FLOOR_TITLE, FLOOR_BULLET, avail)
        rows, total_h, tf, bf = build_layout(draw, title, bullets, FLOOR_TITLE, FLOOR_BULLET)
        rows = truncate_rows(draw, rows, tf, bf)
    return rows, total_h, tf, bf, FLOOR_TITLE, FLOOR_BULLET


HIGHLIGHT_ANGLE = -1.5  # degrees; a hand-drawn marker stroke is never quite level


def draw_highlight_bar(im, draw, text, font, x, y, title_size):
    """Lay a rotated highlighter band behind one title line, then return.

    Purely decorative: it is drawn inside the title row's own geometry using the
    already-measured text, so it never feeds back into fit_layout /
    drop_overflowing_bullets / truncate_rows. `text` is whatever those passes
    settled on (possibly ellipsized), so the band can never be wider than
    TITLE_MAX_W + 2 * pad.
    """
    text_w = min(draw.textlength(text, font=font), TITLE_MAX_W)
    if text_w <= 0:
        return

    pad = int(title_size * 0.18)
    # Centre the band on the cap-height band of this line ('H' measured from the
    # same left-ascender origin the text is drawn at), not on the full line box.
    cap = draw.textbbox((0, 0), 'H', font=font)
    cap_cy = y + (cap[1] + cap[3]) / 2

    x0 = x - pad
    x1 = x + text_w + pad
    # Rotating a band of this width by HIGHLIGHT_ANGLE raises/lowers its far
    # corners by ~ (band_width / 2) * tan(|angle|) relative to an unrotated bar
    # of the same height. On wide titles that spread pushes end-glyph ink
    # outside a fixed-height band, so grow the bar to compensate before rotating.
    band_width = x1 - x0
    spread = int(band_width * 0.0131)  # tan(1.5deg) approx.
    bar_h = max(1, int(title_size * 0.82) + spread)
    y0 = cap_cy - bar_h / 2
    y1 = y0 + bar_h

    overlay = Image.new('RGBA', im.size, (0, 0, 0, 0))
    ImageDraw.Draw(overlay).rectangle([x0, y0, x1, y1], fill=HIGHLIGHT + (255,))
    overlay = overlay.rotate(
        HIGHLIGHT_ANGLE, resample=Image.BICUBIC, center=((x0 + x1) / 2, (y0 + y1) / 2)
    )
    im.paste(overlay, (0, 0), overlay)


def draw_index_tab(d, number):
    """Small rounded white tab, top-right, pen-blue Bricolage numeral (zero-padded)."""
    label = f'{number:02d}'
    font = load_display(34, weight=600)
    tw = d.textlength(label, font=font)
    pad_x, pad_y = 20, 12
    box_w = int(tw + 2 * pad_x)
    box_h = 58
    x1 = WIDTH - 40
    x0 = x1 - box_w
    y0 = 34
    y1 = y0 + box_h
    d.rounded_rectangle([x0, y0, x1, y1], radius=12, fill=SURFACE, outline=BORDER, width=1)
    # Vertically center the numeral in the tab using its bounding box.
    bbox = d.textbbox((0, 0), label, font=font)
    tx = x0 + (box_w - (bbox[2] - bbox[0])) / 2 - bbox[0]
    ty = y0 + (box_h - (bbox[3] - bbox[1])) / 2 - bbox[1]
    d.text((tx, ty), label, font=font, fill=ACCENT)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--title', required=True)
    ap.add_argument('--bullets', default='[]', help='JSON array of bullet strings')
    ap.add_argument('--output', required=True)
    ap.add_argument('--index', type=int, default=None,
                    help='1-based scene number; renders the top-right index tab when set')
    args = ap.parse_args()
    bullets = json.loads(args.bullets)

    im = Image.new('RGB', (WIDTH, HEIGHT), BG)
    d = ImageDraw.Draw(im)

    rows, total_h, title_font, bullet_font, title_size, bullet_size = fit_layout(d, args.title, bullets)

    y0 = max(TOP_BOTTOM_PAD, (HEIGHT - total_h) // 2)
    rule_w = min(TITLE_MAX_W, 520)
    highlighted = False

    for row in rows:
        kind = row[0]
        if kind == 'title':
            _, text, ry, _lh = row
            if not highlighted:
                # Highlighter band behind the FIRST title line only, under the ink.
                draw_highlight_bar(im, d, text, title_font, CONTENT_LEFT, y0 + ry, title_size)
                highlighted = True
            d.text((CONTENT_LEFT, y0 + ry), text, font=title_font, fill=INK)
        elif kind == 'rule':
            _, ry = row
            ry_abs = y0 + ry
            d.rectangle([CONTENT_LEFT, ry_abs, CONTENT_LEFT + rule_w, ry_abs + 1], fill=BORDER)
        elif kind == 'bullet':
            _, text, ry, lh, first = row
            ry_abs = y0 + ry
            is_overflow_marker = text.startswith('… +')
            if first:
                # Square marker vertically centered on the first line's cap height.
                cy = ry_abs + int(bullet_size * 0.46)
                s = max(9, int(bullet_size * 0.28))
                top = cy - s // 2
                d.rectangle([CONTENT_LEFT, top, CONTENT_LEFT + s, top + s],
                            fill=MUTED if is_overflow_marker else ACCENT)
            d.text((BULLET_TEXT_X, ry_abs), text, font=bullet_font, fill=MUTED if is_overflow_marker else INK)

    if args.index is not None:
        draw_index_tab(d, args.index)

    im.save(args.output)
    print(f'wrote {args.output}')


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        print(f'render_slide failed: {e}', file=sys.stderr)
        sys.exit(1)
