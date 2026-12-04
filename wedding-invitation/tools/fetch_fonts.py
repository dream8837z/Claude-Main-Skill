#!/usr/bin/env python3
"""Download the open-licence (SIL OFL) font sources used by the invitation.

The full TTF sources are large, so they live in .cache/fonts (git-ignored).
Only the small subset .woff2 files produced by tools/build_fonts.py are committed.

Usage: python3 tools/fetch_fonts.py
"""
from __future__ import annotations

import sys
import urllib.parse
import urllib.request
from pathlib import Path

BASE = "https://raw.githubusercontent.com/google/fonts/main/ofl"
CACHE = Path(__file__).resolve().parent.parent / ".cache" / "fonts"

FILES = [
    "notoserifkr/NotoSerifKR[wght].ttf",
    "notoserifkr/OFL.txt",
    "notosanskr/NotoSansKR[wght].ttf",
    "notosanskr/OFL.txt",
    "gowunbatang/GowunBatang-Regular.ttf",
    "gowunbatang/GowunBatang-Bold.ttf",
    "gowunbatang/OFL.txt",
    "gowundodum/GowunDodum-Regular.ttf",
    "gowundodum/OFL.txt",
    "nanummyeongjo/NanumMyeongjo-Regular.ttf",
    "nanummyeongjo/NanumMyeongjo-Bold.ttf",
    "nanummyeongjo/NanumMyeongjo-ExtraBold.ttf",
    "nanummyeongjo/OFL.txt",
    "hahmlet/Hahmlet[wght].ttf",
    "hahmlet/OFL.txt",
    "songmyung/SongMyung-Regular.ttf",
    "songmyung/OFL.txt",
    "diphylleia/Diphylleia-Regular.ttf",
    "diphylleia/OFL.txt",
    "cormorantgaramond/CormorantGaramond[wght].ttf",
    "cormorantgaramond/CormorantGaramond-Italic[wght].ttf",
    "cormorantgaramond/OFL.txt",
    "cormorantinfant/CormorantInfant[wght].ttf",
    "cormorantinfant/CormorantInfant-Italic[wght].ttf",
    "cormorantinfant/OFL.txt",
    "ebgaramond/EBGaramond[wght].ttf",
    "ebgaramond/EBGaramond-Italic[wght].ttf",
    "ebgaramond/OFL.txt",
    "playfairdisplay/PlayfairDisplay[wght].ttf",
    "playfairdisplay/PlayfairDisplay-Italic[wght].ttf",
    "playfairdisplay/OFL.txt",
    "italiana/Italiana-Regular.ttf",
    "italiana/OFL.txt",
    "marcellus/Marcellus-Regular.ttf",
    "marcellus/OFL.txt",
    "cinzel/Cinzel[wght].ttf",
    "cinzel/OFL.txt",
    "pinyonscript/PinyonScript-Regular.ttf",
    "pinyonscript/OFL.txt",
]


def main() -> int:
    failed = []
    for rel in FILES:
        dest = CACHE / rel
        if dest.exists() and dest.stat().st_size > 0:
            print(f"cached  {rel}")
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        url = f"{BASE}/{urllib.parse.quote(rel)}"
        try:
            with urllib.request.urlopen(url, timeout=120) as resp:
                data = resp.read()
        except Exception as exc:  # noqa: BLE001 - report and continue
            failed.append((rel, str(exc)))
            print(f"FAILED  {rel}: {exc}")
            continue
        dest.write_bytes(data)
        print(f"fetched {rel} ({len(data) / 1024:.0f} KB)")
    if failed:
        print(f"\n{len(failed)} file(s) failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
