#!/usr/bin/env python3
"""Shared helpers for the media tools (make_video.py and process_photos.py).

Nothing personal lives here: every name, date and verse is read from the
site config at run time, and photos are read from the folder given on the
command line.

Optional packages (the tools work without them, with the fallback noted):
  pillow-heif              HEIC/HEIF input      -> without it .heic files are skipped
  opencv-python-headless<5 face-aware cropping  -> without it crops use a top-biased anchor
                           (OpenCV 5 no longer ships the Haar cascade, so pin < 5)
"""
from __future__ import annotations

import io
import json
import re
import sys
from pathlib import Path

from PIL import Image, ImageCms, ImageOps

ROOT = Path(__file__).resolve().parent.parent
PHOTO_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif"}
HEIF_EXTS = {".heic", ".heif"}

Image.MAX_IMAGE_PIXELS = 200_000_000  # phone panoramas are large but legitimate


def warn(msg: str) -> None:
    print(f"warning: {msg}", file=sys.stderr)


# --------------------------------------------------------------------------- config

def load_config(path: str | Path) -> dict:
    p = Path(path)
    if not p.is_file():
        raise SystemExit(f"config not found: {p}")
    with p.open(encoding="utf-8") as fh:
        return json.load(fh)


def cfg(config: dict, dotted: str, default=""):
    """config value by dotted path, e.g. cfg(c, 'verses.opening.text')."""
    node = config
    for key in dotted.split("."):
        if not isinstance(node, dict) or key not in node:
            return default
        node = node[key]
    return default if node is None else node


def parse_hex(colour: str) -> tuple[int, int, int]:
    s = colour.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        raise ValueError(f"not a #RRGGBB colour: {colour!r}")
    return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))


def mix(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


# --------------------------------------------------------------------------- photo list

_HEIF_STATE: bool | None = None


def enable_heif() -> bool:
    """Register the HEIC opener when pillow-heif is installed."""
    global _HEIF_STATE
    if _HEIF_STATE is None:
        try:
            import pillow_heif  # type: ignore

            pillow_heif.register_heif_opener()
            _HEIF_STATE = True
        except Exception:  # noqa: BLE001 - optional dependency
            _HEIF_STATE = False
    return _HEIF_STATE


def natural_key(name: str):
    return [int(part) if part.isdigit() else part.casefold()
            for part in re.split(r"(\d+)", name)]


def _match_name(wanted: str, files: list[Path]) -> Path | None:
    wanted = wanted.strip()
    for test in (
        lambda f: f.name == wanted,
        lambda f: f.name.casefold() == wanted.casefold(),
        lambda f: f.stem.casefold() == Path(wanted).stem.casefold(),
    ):
        for f in files:
            if test(f):
                return f
    return None


def list_photos(photo_dir: str | Path, config: dict) -> list[Path]:
    """Photos in film/gallery order.

    `photos.order` in the config (file names) comes first, in that order;
    files it does not mention follow in natural filename order, so a photo
    never disappears silently.
    """
    d = Path(photo_dir)
    if not d.is_dir():
        warn(f"photo folder does not exist: {d}")
        return []
    files = [f for f in d.iterdir()
             if f.is_file() and not f.name.startswith(".") and f.suffix.lower() in PHOTO_EXTS]
    heif = [f for f in files if f.suffix.lower() in HEIF_EXTS]
    if heif and not enable_heif():
        warn(f"{len(heif)} HEIC file(s) skipped: run `pip install pillow-heif` to read them")
        files = [f for f in files if f not in heif]
    files.sort(key=lambda f: natural_key(f.name))

    wanted = cfg(config, "photos.order", [])
    if not isinstance(wanted, list) or not wanted:
        return files
    ordered: list[Path] = []
    for name in wanted:
        hit = _match_name(str(name), files)
        if hit is None:
            warn(f"photos.order names a file that is not in {d}: {name}")
        elif hit not in ordered:
            ordered.append(hit)
    rest = [f for f in files if f not in ordered]
    if rest:
        print(f"note: {len(rest)} photo(s) not listed in photos.order were appended in filename order")
    return ordered + rest


def find_photo(name: str, files: list[Path]) -> Path | None:
    return _match_name(name, files) if name else None


# --------------------------------------------------------------------------- loading

_SRGB = None


def _srgb_profile():
    global _SRGB
    if _SRGB is None:
        _SRGB = ImageCms.createProfile("sRGB")
    return _SRGB


def _to_srgb(im: Image.Image, icc: bytes) -> Image.Image:
    """Convert pixels from the embedded profile (e.g. Display P3) to sRGB."""
    try:
        src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        desc = (ImageCms.getProfileDescription(src) or "").strip().lower()
        if im.mode == "RGB" and desc.startswith("srgb"):
            return im
        return ImageCms.profileToProfile(
            im, src, _srgb_profile(),
            renderingIntent=ImageCms.Intent.RELATIVE_COLORIMETRIC,
            outputMode="RGB",
        )
    except Exception as exc:  # noqa: BLE001 - a broken profile must not stop the run
        warn(f"could not apply the embedded colour profile ({exc}); pixels used as they are")
        return im


def load_photo(path: str | Path, max_edge: int | None = None) -> Image.Image:
    """Open a photo as upright sRGB RGB pixels with no metadata attached.

    max_edge: a hint for JPEG decoding speed (the result is never smaller
    than this on its long edge unless the file itself is smaller).
    """
    p = Path(path)
    if p.suffix.lower() in HEIF_EXTS and not enable_heif():
        raise RuntimeError("HEIC needs `pip install pillow-heif`")
    im = Image.open(p)
    if max_edge and im.format == "JPEG":
        long_edge = max(im.size)
        if long_edge > max_edge:
            k = max_edge / long_edge
            im.draft("RGB", (max(1, int(im.width * k)), max(1, int(im.height * k))))
    icc = im.info.get("icc_profile")
    im = ImageOps.exif_transpose(im)  # applies the EXIF Orientation tag to the pixels
    if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba, mask=rgba.getchannel("A"))
        im = flat
    if icc and im.mode in ("RGB", "CMYK", "L"):
        im = _to_srgb(im, icc)
    if im.mode != "RGB":
        im = im.convert("RGB")
    clean = Image.new("RGB", im.size)  # fresh image: no EXIF, GPS, ICC, XMP or comment survives
    clean.paste(im)
    return clean


# --------------------------------------------------------------------------- faces

_FACE_DETECTOR = None
_FACE_BACKEND: str | None = None


def face_backend() -> str:
    """'haar' when OpenCV with its bundled Haar face cascade is usable, else 'none'."""
    global _FACE_DETECTOR, _FACE_BACKEND
    if _FACE_BACKEND is None:
        _FACE_BACKEND = "none"
        try:
            import cv2  # type: ignore

            xml = Path(getattr(cv2.data, "haarcascades", "")) / "haarcascade_frontalface_default.xml"
            if hasattr(cv2, "CascadeClassifier") and xml.is_file():
                det = cv2.CascadeClassifier(str(xml))
                if not det.empty():
                    _FACE_DETECTOR = det
                    _FACE_BACKEND = "haar"
        except Exception:  # noqa: BLE001 - optional dependency
            pass
    return _FACE_BACKEND


def detect_heads(im: Image.Image) -> list[tuple[float, float, float, float]] | None:
    """Head boxes (x0, y0, x1, y1) as fractions of the image.

    None  -> no detector available (the caller uses the anchor fallback)
    []    -> detector ran and found no face
    The Haar box covers eyebrows-to-chin, so it is grown to include hair and chin.
    """
    if face_backend() != "haar":
        return None
    import cv2  # type: ignore
    import numpy as np

    w, h = im.size
    k = min(1.0, 1280 / max(w, h))
    small = im.resize((max(1, round(w * k)), max(1, round(h * k))), Image.BILINEAR) if k < 1 else im
    gray = cv2.equalizeHist(np.asarray(small.convert("L")))
    side = max(24, int(min(small.size) * 0.035))
    found = _FACE_DETECTOR.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=7,
                                            minSize=(side, side))
    if len(found) == 0:
        return []
    biggest = max(fw for (_, _, fw, _) in found)
    heads = []
    for (x, y, fw, fh) in found:
        if fw < 0.45 * biggest:  # tiny hits next to real faces are usually false positives
            continue
        x0, x1 = x - 0.22 * fw, x + 1.22 * fw
        y0, y1 = y - 0.45 * fh, y + 1.25 * fh
        sw, sh = small.size
        heads.append((max(0.0, x0 / sw), max(0.0, y0 / sh), min(1.0, x1 / sw), min(1.0, y1 / sh)))
    return heads


def union_box(boxes):
    return (min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes))


def place_window(pw: float, ph: float, aspect: float, heads=None,
                 anchor_y: float = 0.25, focus=None, head_line: float = 0.40):
    """Largest window of `aspect` (w/h) inside a pw x ph photo.

    Returns (x0, y0, w, h, ok). The window is positioned, in order of priority,
    on an explicit focus point, on the detected heads, or with the vertical
    anchor (0 = top, 0.5 = centre). `ok` is False when the heads cannot all fit.
    """
    if pw / ph <= aspect:
        bw, bh = float(pw), pw / aspect
    else:
        bw, bh = ph * aspect, float(ph)
    slack_x, slack_y = pw - bw, ph - bh
    ok = True
    if focus is not None:
        x0 = focus[0] * pw - bw / 2
        y0 = focus[1] * ph - head_line * bh
    elif heads:
        u = union_box(heads)
        ux0, uy0, ux1, uy1 = u[0] * pw, u[1] * ph, u[2] * pw, u[3] * ph
        x0 = (ux0 + ux1) / 2 - bw / 2
        y0 = (uy0 + uy1) / 2 - head_line * bh
        ok = (ux1 - ux0) <= bw and (uy1 - uy0) <= bh
        if ok:  # never let the window edge cut through a head
            x0 = min(max(x0, ux1 - bw), ux0)
            y0 = min(max(y0, uy1 - bh), uy0)
    else:
        x0 = slack_x * 0.5
        y0 = slack_y * anchor_y
    x0 = min(max(x0, 0.0), slack_x)
    y0 = min(max(y0, 0.0), slack_y)
    return x0, y0, bw, bh, ok


def orientation_of(w: int, h: int) -> str:
    if abs(w - h) <= 0.02 * max(w, h):
        return "square"
    return "portrait" if h > w else "landscape"
