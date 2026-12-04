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

_FACE_DETECTORS: dict | None = None

# cascade file -> minNeighbors. The frontal cascades miss turned heads and the
# profile cascade only knows faces looking left, so it is also run mirrored.
_CASCADES = {
    "haarcascade_frontalface_default.xml": 7,
    "haarcascade_frontalface_alt2.xml": 5,
    "haarcascade_profileface.xml": 5,
}


def face_backend() -> str:
    """'haar' when OpenCV with its bundled Haar face cascades is usable, else 'none'."""
    global _FACE_DETECTORS
    if _FACE_DETECTORS is None:
        _FACE_DETECTORS = {}
        try:
            import cv2  # type: ignore

            folder = Path(getattr(cv2.data, "haarcascades", ""))
            if hasattr(cv2, "CascadeClassifier"):
                for name in _CASCADES:
                    xml = folder / name
                    if xml.is_file():
                        det = cv2.CascadeClassifier(str(xml))
                        if not det.empty():
                            _FACE_DETECTORS[name] = det
        except Exception:  # noqa: BLE001 - optional dependency
            _FACE_DETECTORS = {}
    return "haar" if _FACE_DETECTORS else "none"


def _overlap(a, b) -> float:
    """Intersection over the smaller box (1 = one box lies inside the other)."""
    ix = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    iy = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    if ix <= 0 or iy <= 0:
        return 0.0
    return ix * iy / min(a[2] * a[3], b[2] * b[3])


def detect_heads(im: Image.Image) -> list[tuple[float, float, float, float]] | None:
    """Head boxes (x0, y0, x1, y1) as fractions of the image.

    None  -> no detector available (the caller uses the anchor fallback)
    []    -> detectors ran and found no face
    Frontal and profile cascades are combined. A Haar box covers eyebrows-to-chin,
    so it is grown to include hair and chin. Detection is a hint, never a promise:
    faces that are turned away, veiled or small are often missed, which is why
    place_window() keeps a top-biased crop and only moves it to make room for the
    heads that were found.
    """
    if face_backend() != "haar":
        return None
    import cv2  # type: ignore
    import numpy as np

    w, h = im.size
    k = min(1.0, 1280 / max(w, h))
    small = im.resize((max(1, round(w * k)), max(1, round(h * k))), Image.BILINEAR) if k < 1 else im
    gray = cv2.equalizeHist(np.asarray(small.convert("L")))
    mirrored = np.ascontiguousarray(gray[:, ::-1])
    sw, sh = small.size
    side = max(24, int(min(sw, sh) * 0.035))
    found: list[tuple[int, int, int, int]] = []
    for name, det in _FACE_DETECTORS.items():
        for (x, y, fw, fh) in det.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=_CASCADES[name],
                                                   minSize=(side, side)):
            found.append((int(x), int(y), int(fw), int(fh)))
        if "profile" in name:
            for (x, y, fw, fh) in det.detectMultiScale(mirrored, scaleFactor=1.1,
                                                       minNeighbors=_CASCADES[name], minSize=(side, side)):
                found.append((sw - int(x) - int(fw), int(y), int(fw), int(fh)))
    if not found:
        return []
    found.sort(key=lambda b: -b[2])
    kept: list[tuple[int, int, int, int]] = []
    for box in found:  # the same face seen by two cascades counts once (the larger box wins)
        if all(_overlap(box, other) < 0.5 for other in kept):
            kept.append(box)
    biggest = kept[0][2]
    heads = []
    for (x, y, fw, fh) in kept:
        if fw < 0.45 * biggest:  # tiny hits next to real faces are usually false positives
            continue
        x0, x1 = x - 0.22 * fw, x + 1.22 * fw
        y0, y1 = y - 0.45 * fh, y + 1.25 * fh
        heads.append((max(0.0, x0 / sw), max(0.0, y0 / sh), min(1.0, x1 / sw), min(1.0, y1 / sh)))
    return heads


def union_box(boxes):
    return (min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes))


def place_window(pw: float, ph: float, aspect: float, heads=None,
                 anchor_y: float = 0.25, focus=None, head_line: float = 0.40):
    """Largest window of `aspect` (w/h) inside a pw x ph photo.

    Returns (x0, y0, w, h, ok).
      focus  an explicit point (fractions of the photo): the window puts it on the
             head line (`head_line` of the window height from the top), centred.
      else   the window starts at the vertical anchor (0 = top, 0.5 = centre; keep
             it small so that the top of a tall subject is not lost) and is then
             moved only as far as needed to hold every detected head. A missed
             face near the top therefore stays in the picture.
    `ok` is False when the heads cannot all fit.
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
    else:
        x0 = slack_x * 0.5
        y0 = slack_y * anchor_y
    if heads:
        u = union_box(heads)
        ux0, uy0, ux1, uy1 = u[0] * pw, u[1] * ph, u[2] * pw, u[3] * ph
        ok = (ux1 - ux0) <= bw and (uy1 - uy0) <= bh
        if ok:  # never let the window edge cut through a head
            x0 = min(max(x0, ux1 - bw), ux0)
            y0 = min(max(y0, uy1 - bh), uy0)
        elif focus is None:
            x0 = (ux0 + ux1) / 2 - bw / 2
            y0 = (uy0 + uy1) / 2 - head_line * bh
    x0 = min(max(x0, 0.0), slack_x)
    y0 = min(max(y0, 0.0), slack_y)
    return x0, y0, bw, bh, ok


# --------------------------------------------------------------------------- per-photo settings

FOCUS_SIDECAR = "focus.json"


def _point(value):
    try:
        x, y = float(value[0]), float(value[1])
    except (TypeError, ValueError, IndexError, KeyError):
        return None
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
        return None
    return (x, y)


def photo_settings(photo_dir: str | Path, config: dict, files: list[Path]) -> dict[str, dict]:
    """Per-photo settings keyed by the real file name: {"focus": (x, y), "fit": str}.

    Read, later sources winning, from
      <photo folder>/focus.json        {"IMG_1.jpg": [0.5, 0.2]}
      config photos.focus              {"IMG_1.jpg": [0.5, 0.2]}
      config photos.overrides          {"IMG_1.jpg": {"focus": [0.5, 0.2], "fit": "paper"}}
    A focus is the point of the photo (x then y, 0..1 from the top-left corner)
    that a crop must keep, e.g. a face the detector cannot see.
    """
    out: dict[str, dict] = {}

    def entry(name: str, source: str):
        hit = _match_name(str(name), files)
        if hit is None:
            warn(f"{source} names a file that is not among the photos: {name}")
            return None
        return out.setdefault(hit.name, {})

    def add_focus(mapping, source: str):
        if not isinstance(mapping, dict):
            return
        for name, value in mapping.items():
            point = _point(value)
            if point is None:
                warn(f"{source}: the focus of {name} must be [x, y] with both between 0 and 1")
                continue
            slot = entry(name, source)
            if slot is not None:
                slot["focus"] = point

    sidecar = Path(photo_dir) / FOCUS_SIDECAR
    if sidecar.is_file():
        try:
            with sidecar.open(encoding="utf-8") as fh:
                add_focus(json.load(fh), sidecar.name)
        except (OSError, ValueError) as exc:
            warn(f"{sidecar.name} could not be read ({exc})")
    add_focus(cfg(config, "photos.focus", {}), "photos.focus")
    overrides = cfg(config, "photos.overrides", {})
    if isinstance(overrides, dict):
        for name, value in overrides.items():
            if not isinstance(value, dict):
                continue
            slot = entry(name, "photos.overrides")
            if slot is None:
                continue
            if "focus" in value:
                point = _point(value["focus"])
                if point is None:
                    warn(f"photos.overrides: the focus of {name} must be [x, y] with both between 0 and 1")
                else:
                    slot["focus"] = point
            for key in ("fit", "motion"):
                if key in value:
                    slot[key] = str(value[key])
    return out


def orientation_of(w: int, h: int) -> str:
    if abs(w - h) <= 0.02 * max(w, h):
        return "square"
    return "portrait" if h > w else "landscape"
