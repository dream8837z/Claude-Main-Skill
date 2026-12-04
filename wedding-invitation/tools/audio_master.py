#!/usr/bin/env python3
"""Bring a music file to one consistent loudness and write the MP3 the invitation plays.

Two passes: measure the whole file (EBU R128), then apply ONE fixed gain so the music's own
dynamics are left alone (no automatic gain riding), with a safety limiter for the peaks.

Usage:
  python3 tools/audio_master.py --in media-src/audio/track.mp3 --out assets/audio/track.mp3
  python3 tools/audio_master.py --in a.wav --out a.mp3 --lufs -16 --peak -1.5 --bitrate 160k
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
from pathlib import Path


def _ffmpeg(args: list[str]) -> str:
    result = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"ffmpeg failed:\n{result.stderr[-1500:]}")
    return result.stderr


def measure(path: Path, prefilter: str = "") -> dict:
    """Integrated loudness (LUFS), loudness range (LU) and true peak (dBTP) of a file."""
    chain = (prefilter + "," if prefilter else "") + "loudnorm=I=-16:TP=-1.5:LRA=20:print_format=json"
    log = _ffmpeg(["-i", str(path), "-af", chain, "-f", "null", "-"])
    match = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", log, re.S)
    if not match:
        raise SystemExit("could not read the loudness measurement")
    data = json.loads(match.group(0))
    return {"lufs": float(data["input_i"]), "range": float(data["input_lra"]), "peak": float(data["input_tp"])}


def master(source: Path, out: Path, lufs: float = -16.0, peak: float = -1.5, bitrate: str = "160k",
           fade_in: float = 0.0, fade_out: float = 0.0, title: str = "") -> dict:
    """Write `out` (MP3, 44.1 kHz stereo) at `lufs` integrated with peaks under `peak` dBTP."""
    before = measure(source)
    gain = lufs - before["lufs"]
    filters = [f"volume={gain:.2f}dB"]
    if before["peak"] + gain > peak - 0.3:
        # Only loud passages touch the limiter; it never lifts quiet ones.
        ceiling = 10 ** ((peak - 0.5) / 20)
        filters.append(f"alimiter=limit={ceiling:.4f}:attack=5:release=120:level=false")
    if fade_in > 0:
        filters.append(f"afade=t=in:st=0:d={fade_in}")
    if fade_out > 0:
        duration = float(subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(source)],
            capture_output=True, text=True, check=True).stdout.strip())
        filters.append(f"afade=t=out:st={max(0.0, duration - fade_out):.2f}:d={fade_out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    command = ["-y", "-i", str(source), "-vn", "-af", ",".join(filters), "-ar", "44100", "-ac", "2",
               "-c:a", "libmp3lame", "-b:a", bitrate, "-map_metadata", "-1"]
    if title:
        command += ["-metadata", f"title={title}"]
    _ffmpeg(command + [str(out)])
    after = measure(out)
    return {"before": before, "after": after, "gain": round(gain, 2), "limited": len(filters) > 1 and "alimiter" in filters[1]}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--in", dest="source", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--lufs", type=float, default=-16.0)
    parser.add_argument("--peak", type=float, default=-1.5)
    parser.add_argument("--bitrate", default="160k")
    parser.add_argument("--fade-in", type=float, default=0.0)
    parser.add_argument("--fade-out", type=float, default=0.0)
    parser.add_argument("--title", default="")
    args = parser.parse_args()
    report = master(args.source, args.out, args.lufs, args.peak, args.bitrate, args.fade_in, args.fade_out, args.title)
    b, a = report["before"], report["after"]
    print(f"{args.out}: {b['lufs']:.1f} -> {a['lufs']:.1f} LUFS, peak {b['peak']:.1f} -> {a['peak']:.1f} dBTP, "
          f"range {a['range']:.1f} LU, gain {report['gain']:+.1f} dB, limiter {'on' if report['limited'] else 'off'}, "
          f"{args.out.stat().st_size / 1e6:.2f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
