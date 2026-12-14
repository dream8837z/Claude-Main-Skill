#!/usr/bin/env python3
"""Subset the invitation's four font families to small .woff2 files and write fonts.css.

Usage (tools/build.mjs runs this):
  python3 tools/build_fonts.py --config private/site.config.json \
      --out dist/assets/fonts --css dist/assets/css/fonts.css --scan src --scan dist

Families (sources in .cache/fonts, fetched by tools/fetch_fonts.py; all SIL Open Font License):
  "Invite Display"  Nanum Myeongjo      400, 700   headings, names, verses
  "Invite Body"     Noto Serif KR       400-700    running text and everything the owner types
  "Invite Latin"    Cormorant Garamond  500 roman + italic
  "Invite Caps"     EB Garamond         400-500    small capitals, numerals

Which characters are kept
  * every character found in the scanned pages, scripts, styles and JSON files, and in the config
  * printable ASCII and common punctuation
  * "Invite Body" additionally gets a second file with all 2,350 Hangul syllables of KS X 1001
    (and the compatibility jamo), so a bank or a holder name typed later is drawn in the same face.
    That file is split off with unicode-range, so a phone downloads it only when such a character
    is actually on the page.

Subsets are cached in .cache/fonts-built (keyed by source file, characters and options), so a
second build takes well under a second.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import os
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / ".cache" / "fonts"
CACHE = ROOT / ".cache" / "fonts-built"
CACHE_VERSION = "3"

TEXT_SUFFIXES = {".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt"}
SKIP_DIRS = {"fonts", "photos", "audio", "video", "node_modules"}

ASCII = set(range(0x20, 0x7F))
PUNCTUATION = set(map(ord, " ·…‘’“”–—―‐「」『』〈〉《》○●◦•※×÷~∼〜°′″©℡№→←↑↓▲▼♪♬"))
LATIN_EXTRA = set(map(ord, " ·…‘’“”–—©&°×"))
COMPAT_JAMO = set(range(0x3131, 0x3164))
LAYOUT_FEATURES = ["kern", "liga", "clig", "calt", "ccmp", "locl", "mark", "mkmk", "lnum", "onum", "tnum", "pnum"]


def ksx1001_hangul() -> set[int]:
    """The 2,350 precomposed Hangul syllables of KS X 1001 (rows 0xB0-0xC8 of EUC-KR)."""
    found = set()
    for lead in range(0xB0, 0xC9):
        for trail in range(0xA1, 0xFF):
            try:
                found.add(ord(bytes([lead, trail]).decode("euc_kr")))
            except UnicodeDecodeError:
                pass
    return found


def scan_characters(targets: list[Path], config: Path | None) -> set[int]:
    files: list[Path] = []
    for target in targets:
        if target.is_file():
            files.append(target)
        elif target.is_dir():
            for folder, dirs, names in os.walk(target):
                dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
                files.extend(Path(folder) / name for name in names)
    if config and config.is_file():
        files.append(config)
    chars: set[int] = set()
    for file in files:
        if file.suffix.lower() not in TEXT_SUFFIXES or file.name == "fonts.css":
            continue
        try:
            text = file.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        chars.update(ord(ch) for ch in text)
    # control characters, private use and anything outside the BMP are never drawn by these fonts
    return {c for c in chars if 0x20 <= c <= 0xFFFF and not 0x7F <= c < 0xA0 and not 0xE000 <= c <= 0xF8FF}


def unicode_range(codepoints: set[int]) -> str:
    parts = []
    ordered = sorted(codepoints)
    start = prev = ordered[0]
    for cp in ordered[1:] + [None]:
        if cp is not None and cp == prev + 1:
            prev = cp
            continue
        parts.append(f"U+{start:X}" if start == prev else f"U+{start:X}-{prev:X}")
        if cp is not None:
            start = prev = cp
    return ",".join(parts)


def make_subset(source: Path, wanted: set[int], axis: dict | None) -> tuple[bytes, set[int]]:
    """Returns (woff2 bytes, the code points of `wanted` the font really has)."""
    key = hashlib.sha256("|".join([
        CACHE_VERSION, source.name, str(source.stat().st_size), str(int(source.stat().st_mtime)),
        repr(sorted(axis.items())) if axis else "-", ",".join(map(str, sorted(wanted))),
    ]).encode()).hexdigest()[:24]
    cached = CACHE / f"{key}.woff2"
    cached_map = CACHE / f"{key}.txt"
    if cached.is_file() and cached_map.is_file():
        return cached.read_bytes(), {int(v) for v in cached_map.read_text().split(",") if v}

    font = TTFont(source)
    have = set(font.getBestCmap()) & wanted
    options = subset.Options()
    options.layout_features = LAYOUT_FEATURES
    options.name_IDs = [1, 2]
    options.name_languages = [0x409]
    options.notdef_outline = True
    options.hinting = False
    options.desubroutinize = True
    options.drop_tables += ["DSIG", "meta"]
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=sorted(have))
    subsetter.subset(font)
    if axis and "fvar" in font:
        font = instancer.instantiateVariableFont(font, axis)
    font.flavor = "woff2"
    buffer = io.BytesIO()
    font.save(buffer)
    data = buffer.getvalue()
    CACHE.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(data)
    cached_map.write_text(",".join(map(str, sorted(have))))
    return data, have


def main() -> int:
    ap = argparse.ArgumentParser(description="Subset the invitation fonts and write fonts.css.")
    ap.add_argument("--config", help="site config JSON (its text is always kept)")
    ap.add_argument("--out", required=True, help="folder for the .woff2 files")
    ap.add_argument("--css", required=True, help="path of fonts.css")
    ap.add_argument("--scan", action="append", default=[], help="file or folder whose text must be drawable")
    args = ap.parse_args()

    out = Path(args.out).resolve()
    css_path = Path(args.css).resolve()
    used = scan_characters([Path(p).resolve() for p in args.scan], Path(args.config).resolve() if args.config else None)
    used |= ASCII | PUNCTUATION
    korean = {c for c in used if c >= 0x1100}
    latin = {c for c in used if c < 0x2000 or c in LATIN_EXTRA} | LATIN_EXTRA | ASCII
    extended = (ksx1001_hangul() | COMPAT_JAMO) - used

    # (file name, family, source, characters, axis limits, css weight, css style, split by unicode-range)
    faces = [
        ("invite-display-400.woff2", "Invite Display", "notoserifkr/NotoSerifKR[wght].ttf", used, {"wght": 300}, "400", "normal", False),
        ("invite-display-700.woff2", "Invite Display", "notoserifkr/NotoSerifKR[wght].ttf", used, {"wght": 600}, "700", "normal", False),
        ("invite-body.woff2", "Invite Body", "notosanskr/NotoSansKR[wght].ttf", used, {"wght": 350}, "400", "normal", True),
        ("invite-body-bold.woff2", "Invite Body", "notosanskr/NotoSansKR[wght].ttf", used, {"wght": 500}, "500 700", "normal", True),
        ("invite-body-ext.woff2", "Invite Body", "notosanskr/NotoSansKR[wght].ttf", extended, {"wght": 350}, "400 700", "normal", True),
        ("invite-latin-500.woff2", "Invite Latin", "cormorantgaramond/CormorantGaramond[wght].ttf", latin, {"wght": 500}, "400 600", "normal", False),
        ("invite-latin-500-italic.woff2", "Invite Latin", "cormorantgaramond/CormorantGaramond-Italic[wght].ttf", latin, {"wght": 500}, "400 600", "italic", False),
        ("invite-caps.woff2", "Invite Caps", "ebgaramond/EBGaramond[wght].ttf", latin, {"wght": (400, 500)}, "400 500", "normal", False),
    ]

    missing = [source for _, _, source, *_ in faces if not (SOURCES / source).is_file()]
    if missing:
        print("font sources are missing (run: python3 tools/fetch_fonts.py):\n  " + "\n  ".join(sorted(set(missing))),
              file=sys.stderr)
        return 1

    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("invite-*.woff2"):
        old.unlink()
    prefix = os.path.relpath(out, css_path.parent).replace(os.sep, "/")
    rules = ["/* Written by tools/build_fonts.py. Open-licence fonts (SIL OFL), subset to this invitation's text. */"]
    total = 0
    for name, family, source, wanted, axis, weight, style, split in faces:
        data, have = make_subset(SOURCES / source, wanted, axis)
        if not have:
            continue
        (out / name).write_bytes(data)
        total += len(data)
        version = hashlib.sha256(data).hexdigest()[:8]
        rule = (f'@font-face{{font-family:"{family}";font-style:{style};font-weight:{weight};font-display:swap;'
                f'src:url("{prefix}/{name}?v={version}") format("woff2")')
        if split:
            rule += f";unicode-range:{unicode_range(have)}"
        rules.append(rule + "}")
        print(f"fonts: {name:<30} {len(have):>5} chars {len(data) / 1024:7.1f} KB")
    css_path.parent.mkdir(parents=True, exist_ok=True)
    css_path.write_text("\n".join(rules) + "\n", encoding="utf-8")

    lost = sorted(c for c in korean if 0xAC00 <= c <= 0xD7A3
                  and c not in set(TTFont(SOURCES / "notoserifkr/NotoSerifKR[wght].ttf").getBestCmap()))
    if lost:
        print(f"fonts: note - {len(lost)} Hangul syllable(s) are not in the display face and use the body face")
    print(f"fonts: {total / 1024:.0f} KB in all, {css_path.stat().st_size / 1024:.1f} KB of CSS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
