#!/usr/bin/env python3
"""Bake a readable background into each raster logo.

Favicons are frequently white or very light artwork on a transparent canvas, which
disappears inside a white logo tile (an airline's white wordmark becomes an empty
square). This pass picks a background per image from its own pixel luminance — white
for dark artwork, deep stage-navy for light artwork — and flattens the result at the
source image's own size, so nothing is resampled and the app needs no per-item CSS.

    python3 scripts/prepare-logos.py            # all rasters
    python3 scripts/prepare-logos.py --dry-run  # report only

SVG school logos are left alone: they keep the white CSS tile.
"""
from pathlib import Path
import sys

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
LOGOS = ROOT / "public" / "logos"

WHITE = (255, 255, 255)
NAVY = (26, 18, 55)
RASTERS = {".png", ".jpg", ".jpeg", ".webp"}
# Above this mean luminance the artwork reads as "light" and needs a dark plate.
LIGHT_THRESHOLD = 205
# Below this share of visible pixels the image is mostly transparent: keep it on white.
MIN_COVERAGE = 0.35


def analyse(im):
    rgba = im.convert("RGBA")
    px = rgba.load()
    total = rgba.width * rgba.height
    visible = 0
    lum = 0.0
    for y in range(rgba.height):
        for x in range(rgba.width):
            r, g, b, a = px[x, y]
            if a > 40:
                visible += 1
                lum += 0.2126 * r + 0.7152 * g + 0.0722 * b
    if not visible:
        return None, 0.0
    return lum / visible, visible / total


def flatten(path, dry_run):
    im = Image.open(path)
    lum, coverage = analyse(im)
    if lum is None:
        return None
    bg = NAVY if (lum > LIGHT_THRESHOLD and coverage >= MIN_COVERAGE) else WHITE
    if not dry_run:
        plate = Image.new("RGBA", im.size, bg + (255,))
        plate.alpha_composite(im.convert("RGBA"))
        out = path.with_suffix(".png")
        plate.convert("RGB").save(out, optimize=True)
        if out != path:
            path.unlink()
    return (path.name, round(lum, 1), round(coverage, 2), "navy" if bg == NAVY else "white")


def rebuild_manifest():
    """The manifest is derived state: id -> file extension, read by the server."""
    import json

    manifest = {}
    for path in sorted(LOGOS.iterdir()):
        if path.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp", ".svg"}:
            continue
        manifest[path.stem] = path.suffix.lstrip(".").lower()
    (LOGOS / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return len(manifest)


def main():
    dry = "--dry-run" in sys.argv
    changed = []
    for path in sorted(LOGOS.iterdir()):
        if path.suffix.lower() not in RASTERS:
            continue
        result = flatten(path, dry)
        if result is None:
            continue
        name, lum, coverage, plate = result
        if plate == "navy":
            changed.append((name, lum, coverage))
    print(f"{len(changed)} logo(s) get a dark plate:")
    for name, lum, coverage in changed:
        print(f"  {name:<28} luminance {lum:>6}  coverage {coverage}")
    if not dry:
        print(f"manifest rebuilt: {rebuild_manifest()} logos")


if __name__ == "__main__":
    main()
