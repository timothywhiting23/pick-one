#!/usr/bin/env python3
"""Fetch proper brand marks from Wikipedia/Wikimedia for items whose own site
favicon is useless.

Why this exists: the Coca-Cola Company serves ONE generic icon from every brand
domain (coca-cola.com, sprite.com, fanta.com, fresca.com, barqs.com), so eleven
different sodas all rendered the same tile. Big-brand favicons are also often 16 px.
Wikipedia's infobox logo file is the actual product wordmark, usually as vector SVG.

    python3 scripts/fetch-brand-logos.py             # fetch what is listed below
    python3 scripts/fetch-brand-logos.py --dry-run   # resolve + report only

Vector files are kept as .svg (crisp at any size, white CSS plate). Raster files are
flattened onto a readable plate by luminance, same rule as scripts/prepare-logos.py.
"""
import json
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
LOGOS = ROOT / "public" / "logos"
UA = {"user-agent": "PickOneApp/1.0 (personal family project; contact: timothywhiting@gmail.com)"}

# item id -> Wikimedia file title. Chosen so each soda gets ITS OWN mark rather than
# the parent company's shared icon.
SOURCES = {
    # sodas
    "coca-cola": "File:Coca-Cola logo.svg",
    "cherry-coke": "File:Coca cola cherry purple logo.png",
    "vanilla-coke": "File:Coca-cola vanilla logo 2024.svg",
    "coke-zero": "File:Cocacola zerosugar logo.svg",
    "diet-coke": "File:Diet Coke logo.svg",
    "sprite": "File:Sprite Logo.svg",
    "fanta-orange": "File:Fanta 2023.svg",
    "fanta-grape": "File:Fanta 2023.svg",
    "fanta-strawberry": "File:Fanta 2023.svg",
    "fresca": "File:Fresca logo.png",
    "barqs": "File:Barq's wordmark.svg",
    "mountain-dew": "File:Mountain Dew 2025 logo.svg",
    "code-red": "File:Mountain Dew Code Red logo.svg",
    "baja-blast": "File:Baja Blast logo.svg",
    "livewire": "File:Mountain Dew LiveWire logo.svg",
    "pepsi": "File:Pepsi 2023.svg",
    "diet-pepsi": "File:Diet Pepsi Logo 2014.svg",
    "pepsi-zero": "File:Pepsi Zero Sugar 2023.svg",
    "dr-pepper": "File:Dr Pepper modern.svg",
    "dr-pepper-cherry": "File:Dr Pepper modern.svg",
    "squirt": "File:The logo of Squirt, a grapefruit flavored soda.png",
    "crush-orange": "File:Crush Soda Logo New.png",
    "crush-grape": "File:Crush Soda Logo New.png",
    "sunkist-orange": "File:Sunkist logo.svg",
    "schweppes-ginger-ale": "File:Schweppes wordmark.svg",
    "7up": "File:7Up logo (2024).svg",
    "aw-root-beer": "File:A&W Root Beer logo.svg",
    "canada-dry-ginger-ale": "File:New Canada Dry US Logo 2024.png",
    "rc-cola": "File:RC Cola logo.png",
    # airlines / streaming / fast food that were 16–24 px favicons
    "southwest": "File:Southwest Airlines logo 2014.svg",
    "qatar-airways": "File:Qatar Airways Logo.svg",
    "allegiant": "File:Allegiant Air logo.svg",
    "british-airways": "File:British Airways Logo.svg",
    "lufthansa": "File:Lufthansa Logo 2018.svg",
    "apple-tv": "File:Apple TV (logo).svg",
    "subway": "File:Subway 2016 logo.svg",
}

NAVY = (26, 18, 55)
WHITE = (255, 255, 255)
LIGHT_THRESHOLD = 205
MIN_COVERAGE = 0.35


def api(params):
    url = "https://en.wikipedia.org/w/api.php?" + urllib.parse.urlencode(params)
    return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=45))


def resolve(titles):
    """One batched imageinfo call for every file title."""
    out = {}
    for i in range(0, len(titles), 20):
        chunk = titles[i:i + 20]
        data = api({
            "action": "query", "format": "json", "prop": "imageinfo",
            "iiprop": "url|size|mime", "iiurlwidth": "600",
            "titles": "|".join(chunk),
        })
        for page in data.get("query", {}).get("pages", {}).values():
            info = (page.get("imageinfo") or [{}])[0]
            if info.get("url"):
                out[page["title"]] = {
                    "url": info["url"],
                    "thumb": info.get("thumburl") or info["url"],
                    "mime": info.get("mime", ""),
                    "width": info.get("width"),
                    "height": info.get("height"),
                }
    return out


def fetch(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def plate_rgb(im):
    rgba = im.convert("RGBA")
    px = list(rgba.getdata())
    visible = [(r, g, b) for r, g, b, a in px if a > 40]
    if not visible:
        return WHITE
    lum = sum(0.2126 * r + 0.7152 * g + 0.0722 * b for r, g, b in visible) / len(visible)
    coverage = len(visible) / len(px)
    return NAVY if (lum > LIGHT_THRESHOLD and coverage >= MIN_COVERAGE) else WHITE


def save_raster(item_id, raw):
    tmp = LOGOS / f".{item_id}.tmp"
    tmp.write_bytes(raw)
    try:
        im = Image.open(tmp)
        im.load()
    finally:
        tmp.unlink(missing_ok=True)
    im = im.convert("RGBA")
    plate = Image.new("RGBA", im.size, plate_rgb(im) + (255,))
    plate.alpha_composite(im)
    for old in LOGOS.glob(f"{item_id}.*"):
        if old.name != "manifest.json":
            old.unlink()
    out = LOGOS / f"{item_id}.png"
    plate.convert("RGB").save(out, optimize=True)
    return out, im.size


def save_vector(item_id, raw):
    text = raw.decode("utf-8", "ignore")
    if "<svg" not in text:
        raise ValueError("not an svg")
    for old in LOGOS.glob(f"{item_id}.*"):
        if old.name != "manifest.json":
            old.unlink()
    out = LOGOS / f"{item_id}.svg"
    out.write_bytes(raw)
    return out, None


def rebuild_manifest():
    manifest = {}
    for path in sorted(LOGOS.iterdir()):
        if path.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp", ".svg"}:
            continue
        manifest[path.stem] = path.suffix.lstrip(".").lower()
    (LOGOS / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return len(manifest)


def main():
    dry = "--dry-run" in sys.argv
    info = resolve(list(SOURCES.values()))
    missing = sorted({t for t in SOURCES.values() if t not in info})
    if missing:
        print("not resolved:", missing)

    ok = failed = 0
    for item_id, title in sorted(SOURCES.items()):
        meta = info.get(title)
        if not meta:
            print(f"  ✗ {item_id:<20} no file for {title}")
            failed += 1
            continue
        try:
            is_svg = title.lower().endswith(".svg") or meta["mime"] == "image/svg+xml"
            if dry:
                print(f"  · {item_id:<20} {'svg' if is_svg else 'png'} {meta['width']}x{meta['height']} <- {title}")
                ok += 1
                continue
            raw = fetch(meta["url"] if is_svg else meta["thumb"])
            if is_svg:
                path, size = save_vector(item_id, raw)
            else:
                path, size = save_raster(item_id, raw)
            print(f"  ✓ {item_id:<20} {path.suffix[1:]:<4} {len(raw):>7}b  {size or ''}")
            ok += 1
        except Exception as exc:
            print(f"  ✗ {item_id:<20} {exc}")
            failed += 1

    if not dry:
        total = rebuild_manifest()
        print(f"\n{ok} fetched, {failed} failed, manifest rebuilt: {total} logos")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
