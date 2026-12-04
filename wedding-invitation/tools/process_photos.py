#!/usr/bin/env python3
"""Turn the couple's photos into web gallery assets.

Usage:
  python3 tools/process_photos.py --photos private/photos \
      --config private/site.config.json --out dist/assets/photos

Per photo (film/gallery order: `photos.order` from the config, else natural
filename order) it writes
  NN.webp        long edge 1600, quality 82
  NN-thumb.webp  long edge 640
plus
  og.jpg         1200x630 JPEG crop of the hero photo (link previews need JPEG)
  manifest.json  { "hero": {...} | null, "photos": [{ id, src, thumb, width, height, orientation }] }

Guarantees
  * EXIF orientation is applied to the pixels, then ALL metadata is dropped
    (no EXIF, GPS, ICC, XMP, comments). Every written file is re-read and
    checked; the run fails if any metadata is found.
  * Pixels are converted to sRGB when the source carries another profile
    (iPhone photos are Display P3).
  * Output names are numbers only: original file names never leave this machine.
  * Photos are only resized (and, for og.jpg, cropped). Nothing is retouched.
  * With no photos it writes an empty manifest and exits with status 0.

Hero = `photos.hero` (a file name) from the config when set, else the first
portrait photo, else the first photo.
"""
from __future__ import annotations

import argparse
import json
import re
import struct
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import media_common as mc  # noqa: E402

FULL_EDGE = 1600
THUMB_EDGE = 640
OG_SIZE = (1200, 630)
GENERATED = re.compile(r"^(\d{2,3}(-thumb)?\.webp|og\.jpg|manifest\.json)$")


def fit_long_edge(im: Image.Image, edge: int) -> Image.Image:
    w, h = im.size
    k = edge / max(w, h)
    if k >= 1:  # never upscale
        return im.copy()
    size = (max(1, round(w * k)), max(1, round(h * k)))
    return im.resize(size, Image.LANCZOS, reducing_gap=3.0)


def save_webp(im: Image.Image, path: Path, quality: int) -> None:
    im.save(path, "WEBP", quality=quality, method=6, exif=b"", icc_profile=None, xmp=b"")


def webp_metadata(path: Path) -> list[str]:
    """Names of metadata found in a WebP file (empty list = clean)."""
    data = path.read_bytes()
    found = []
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return ["not a WebP file"]
    pos = 12
    while pos + 8 <= len(data):
        fourcc = data[pos:pos + 4]
        size = struct.unpack("<I", data[pos + 4:pos + 8])[0]
        if fourcc in (b"EXIF", b"XMP ", b"ICCP"):
            found.append(fourcc.decode().strip())
        if fourcc == b"VP8X" and size >= 1 and data[pos + 8] & 0b00101100:
            found.append("VP8X metadata flags")
        pos += 8 + size + (size & 1)
    with Image.open(path) as im:
        if len(im.getexif()):
            found.append("exif (decoder)")
        for key in ("exif", "icc_profile", "xmp"):
            if im.info.get(key):
                found.append(f"{key} (decoder)")
    return found


def jpeg_metadata(path: Path) -> list[str]:
    """Names of metadata segments in a JPEG (empty list = clean). APP0/JFIF is not metadata."""
    data = path.read_bytes()
    found = []
    pos = 2
    while pos + 4 <= len(data) and data[pos] == 0xFF:
        marker = data[pos + 1]
        if marker == 0xDA:  # start of scan: image data follows
            break
        size = struct.unpack(">H", data[pos + 2:pos + 4])[0]
        if 0xE1 <= marker <= 0xEF or marker == 0xFE:
            found.append("COM" if marker == 0xFE else f"APP{marker - 0xE0}")
        pos += 2 + size
    with Image.open(path) as im:
        if len(im.getexif()):
            found.append("exif (decoder)")
    return found


def og_crop(im: Image.Image, anchor_y: float) -> tuple[Image.Image, str]:
    w, h = im.size
    heads = mc.detect_heads(im)
    x0, y0, bw, bh, ok = mc.place_window(w, h, OG_SIZE[0] / OG_SIZE[1], heads or None,
                                         anchor_y=anchor_y, head_line=0.45)
    how = ("faces" if ok else "faces (do not all fit)") if heads else \
          ("anchor (no face found)" if heads is not None else "anchor (no face detector)")
    out = im.resize(OG_SIZE, Image.LANCZOS, box=(x0, y0, x0 + bw, y0 + bh), reducing_gap=3.0)
    return out, how


def main() -> int:
    ap = argparse.ArgumentParser(description="Web gallery assets from the wedding photos.")
    ap.add_argument("--photos", required=True, help="folder with the original photos")
    ap.add_argument("--config", required=True, help="site config JSON")
    ap.add_argument("--out", required=True, help="output folder (e.g. dist/assets/photos)")
    ap.add_argument("--quality", type=int, default=82, help="WebP quality of NN.webp (default 82)")
    ap.add_argument("--thumb-quality", type=int, default=78, help="WebP quality of NN-thumb.webp")
    ap.add_argument("--url-prefix", default="", help="prefix for src/thumb in the manifest, "
                    "e.g. /assets/photos/ (default: bare file names, relative to the manifest)")
    ap.add_argument("--anchor-y", type=float, default=0.25,
                    help="vertical anchor of the og.jpg crop when no face is found (0 top .. 0.5 centre)")
    args = ap.parse_args()

    config = mc.load_config(args.config)
    files = mc.list_photos(args.photos, config)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.iterdir():  # drop a previous run's files so no stale photo stays published
        if old.is_file() and GENERATED.match(old.name):
            old.unlink()

    digits = 2 if len(files) < 100 else 3
    entries, loaded, problems = [], {}, []
    for src in files:
        try:
            im = mc.load_photo(src)
        except Exception as exc:  # noqa: BLE001 - one unreadable file must not stop the rest
            mc.warn(f"skipped {src.name}: {exc}")
            continue
        pid = f"{len(entries) + 1:0{digits}d}"
        full = fit_long_edge(im, FULL_EDGE)
        thumb = fit_long_edge(im, THUMB_EDGE)
        save_webp(full, out / f"{pid}.webp", args.quality)
        save_webp(thumb, out / f"{pid}-thumb.webp", args.thumb_quality)
        for name in (f"{pid}.webp", f"{pid}-thumb.webp"):
            bad = webp_metadata(out / name)
            if bad:
                problems.append(f"{name}: {', '.join(bad)}")
        entry = {
            "id": pid,
            "src": f"{args.url_prefix}{pid}.webp",
            "thumb": f"{args.url_prefix}{pid}-thumb.webp",
            "width": full.width,
            "height": full.height,
            "orientation": mc.orientation_of(full.width, full.height),
        }
        entries.append(entry)
        loaded[src] = (entry, im)
        kb = (out / f"{pid}.webp").stat().st_size / 1024
        tkb = (out / f"{pid}-thumb.webp").stat().st_size / 1024
        print(f"  {pid}  {full.width}x{full.height} {entry['orientation']:<9} "
              f"{kb:6.0f} KB  thumb {thumb.width}x{thumb.height} {tkb:4.0f} KB   <- {src.name} "
              f"({im.width}x{im.height})")

    hero = None
    if entries:
        hero_src = None
        wanted = str(mc.cfg(config, "photos.hero", "") or "")
        if wanted:
            hero_src = mc.find_photo(wanted, list(loaded))
            if hero_src is None:
                mc.warn(f"photos.hero is not among the photos: {wanted}; using the default hero")
        if hero_src is None:
            hero_src = next((s for s, (e, _) in loaded.items() if e["orientation"] == "portrait"),
                            next(iter(loaded)))
        hero_entry, hero_im = loaded[hero_src]
        og, how = og_crop(hero_im, args.anchor_y)
        og.save(out / "og.jpg", "JPEG", quality=86, optimize=True, progressive=True, subsampling="4:2:0")
        bad = jpeg_metadata(out / "og.jpg")
        if bad:
            problems.append(f"og.jpg: {', '.join(bad)}")
        hero = dict(hero_entry, og=f"{args.url_prefix}og.jpg")
        print(f"  hero {hero_entry['id']} ({'photos.hero' if wanted and mc.find_photo(wanted, list(loaded)) else 'first portrait'})"
              f"  og.jpg {OG_SIZE[0]}x{OG_SIZE[1]} {(out / 'og.jpg').stat().st_size / 1024:.0f} KB, crop by {how}")

    manifest = {"hero": hero, "photos": entries}
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                                       encoding="utf-8")
    print(f"{len(entries)} photo(s) -> {out}  (manifest.json written"
          f"{'' if entries else ', empty list'})")
    if problems:
        print("METADATA CHECK FAILED:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1
    if entries:
        print(f"metadata check: {2 * len(entries)} WebP + og.jpg re-read, no EXIF/GPS/ICC/XMP/comment found")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
