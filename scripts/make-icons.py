#!/usr/bin/env python3
"""Generate the Pick One app icons (PNG) — reproducible, no design tool needed.

    python3 scripts/make-icons.py

Writes public/icon-180.png (iOS home screen), icon-192.png, icon-512.png (manifest,
also used as the maskable icon) and keeps public/icon.svg as the vector source.
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
PUB = ROOT / "public"
FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"

VIOLET = (123, 61, 255)
PINK = (255, 61, 127)
AMBER = (255, 194, 71)
INK = (20, 11, 43)


def gradient(size):
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x / size) * 0.55 + (y / size) * 0.45
            px[x, y] = (
                int(VIOLET[0] + (PINK[0] - VIOLET[0]) * t),
                int(VIOLET[1] + (PINK[1] - VIOLET[1]) * t),
                int(VIOLET[2] + (PINK[2] - VIOLET[2]) * t),
            )
    return img.convert("RGBA")


def rounded_card(size, box, radius, fill):
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rounded_rectangle(box, radius=radius, fill=fill)
    return layer


def build(size):
    """Cards inset to ~88% of the canvas so iOS/Android rounding cannot clip artwork."""
    img = gradient(size)
    # soft vignette so the icon reads on both light and dark home screens
    shade = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(shade).ellipse((-size * 0.3, -size * 0.6, size * 1.1, size * 0.9), fill=(255, 255, 255, 26))
    img = Image.alpha_composite(img, shade)

    s = size / 512
    back = rounded_card(size, (int(120 * s), int(112 * s), int(404 * s), int(396 * s)), int(46 * s), AMBER + (255,))
    back = back.rotate(-9, resample=Image.BICUBIC, center=(size / 2, size / 2))
    img = Image.alpha_composite(img, back)

    front = rounded_card(size, (int(96 * s), int(110 * s), int(392 * s), int(406 * s)), int(52 * s), (255, 255, 255, 255))
    front = front.rotate(6, resample=Image.BICUBIC, center=(size / 2, size / 2))
    img = Image.alpha_composite(img, front)

    # The "1" on the front card
    draw = ImageDraw.Draw(img)
    font = ImageFont.truetype(FONT_BOLD, int(210 * s))
    text = "1"
    bbox = draw.textbbox((0, 0), text, font=font)
    tx = size / 2 - (bbox[2] - bbox[0]) / 2 - bbox[0]
    ty = size / 2 - (bbox[3] - bbox[1]) / 2 - bbox[1] - int(26 * s)
    draw.text((tx, ty), text, font=font, fill=INK)

    # VERSUS pill under the numeral
    pill_w, pill_h = int(150 * s), int(46 * s)
    px, py = size / 2 - pill_w / 2, size * 0.63
    draw.rounded_rectangle((px, py, px + pill_w, py + pill_h), radius=pill_h / 2, fill=PINK)
    small = ImageFont.truetype(FONT_BOLD, int(26 * s))
    label = "VS"
    lb = draw.textbbox((0, 0), label, font=small)
    draw.text(
        (size / 2 - (lb[2] - lb[0]) / 2 - lb[0], py + pill_h / 2 - (lb[3] - lb[1]) / 2 - lb[1]),
        label,
        font=small,
        fill=(255, 255, 255),
    )
    return img.convert("RGB")


def main():
    PUB.mkdir(parents=True, exist_ok=True)
    for size in (180, 192, 512):
        build(size).save(PUB / f"icon-{size}.png", optimize=True)
        print("wrote", PUB / f"icon-{size}.png")


if __name__ == "__main__":
    main()
