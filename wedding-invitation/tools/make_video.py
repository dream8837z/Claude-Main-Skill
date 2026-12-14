#!/usr/bin/env python3
"""Cinematic photo film for the invitation.

The photos are used exactly as they are: they are only scaled, cropped to the
frame (or shown whole, on the paper or over a blurred copy of themselves), moved
slowly and cross-dissolved. Nothing is generated or retouched. Every word on the
cards is read from the site config at run time.

Usage:
  python3 tools/make_video.py --photos private/photos \
      --config private/site.config.json --music assets/audio/<track>.mp3 \
      --out private/video/invitation.mp4 --poster private/video/poster.jpg \
      [--music-end 60] [--duration 61] [--preview] [--style style.json]

Film:   title card -> opening verse -> photos (verses.film card half-way) -> ending card
Output: MP4 1080x1350 (4:5), 30 fps, H.264 High, yuv420p (BT.709), AAC stereo
        44.1 kHz, +faststart, kept under --max-mb (default 23 MB, hard limit 24 MB
        because Cloudflare Pages refuses static assets over 25 MiB).
Poster: a still of one photo as it appears in the film (photos.hero from the
        config, else the first photo; --poster-photo picks another), under 200 kB.

Length: --duration sets the film length; --music-end names the place in the music
        (seconds, e.g. the last chord of a verse) where the film should end, and the
        length follows from it. The time per photo is derived from the length.

Checks while working:
  --preview            half resolution, 15 fps, fast encoder
  --stills DIR         write PNG frames (see --at) instead of encoding a film
  --at framing         with --stills: the first and last clear frame of every photo
  --style style.json   override any key of DEFAULT_STYLE below (colours, fonts, timing ...)
  --no-grain / --no-vignette / --no-faces

Per-photo settings (all optional, keyed by file name):
  <photo folder>/focus.json     { "IMG_1234.jpg": [0.5, 0.2] }
  config "photos": { "focus":     { "IMG_1234.jpg": [0.5, 0.2] },
                     "overrides": { "IMG_1234.jpg": { "fit": "cover" | "contain" | "paper",
                                                      "focus": [0.5, 0.2] } } }
  focus = the point (fractions of the photo, x then y) the crop must keep, for a
          face the detector cannot see.
  fit   = cover:   fill the frame (cropped)
          contain: the whole photo over a blurred, dimmed copy of itself
          paper:   the whole photo, smaller, mounted on the paper background; the
                   right choice for a soft or low-resolution picture

Cropping never relies on face detection alone: the crop of a tall photo starts at
the top (anchor_y) and only moves down to make room for detected heads, moves
never take more than top_guard off the top, and a photo that would have to be
enlarged past max_upscale is mounted on the paper instead.

Optional packages: pillow-heif (HEIC input), opencv-python-headless<5 (face-aware
crops with the bundled Haar cascades).

Music shorter than the film is looped with a cross-fade (music_loop_crossfade);
music longer than the film is trimmed and faded out.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
import media_common as mc  # noqa: E402

FULL_W, FULL_H, FULL_FPS = 1080, 1350, 30
OVERSAMPLE = 1.25          # working images are kept this much larger than the frame
HARD_LIMIT_BYTES = 24_000_000

POSTER_MAX_BYTES = 200_000

DEFAULT_STYLE = {
    # colours (the page's cotton paper, ink and gilt)
    "paper": "#F3EEE2",
    "ink": "#27322A",
    "accent": "#A98B57",
    # fonts: paths relative to the project root, or absolute. *_weight is used by variable fonts.
    "font_ko": ".cache/fonts/nanummyeongjo/NanumMyeongjo-Regular.ttf",
    "font_ko_weight": None,
    "font_latin": ".cache/fonts/cormorantgaramond/CormorantGaramond[wght].ttf",
    "font_latin_weight": 500,
    "font_fallback": ".cache/fonts/notoserifkr/NotoSerifKR[wght].ttf",
    "font_fallback_weight": 400,
    # type: sizes in px on the 1080-wide frame, tracking in em
    "names_px": 84, "names_tracking": 0.14, "names_separator": "·",
    "date_px": 48, "date_tracking": 0.22,
    "verse_px": 50, "verse_leading": 2.0, "verse_max_width": 0.72,
    "ref_px": 30, "ref_tracking": 0.16,
    "ending_px": 44, "ending_tracking": 0.03, "ending_leading": 1.9,
    "ending_verse_px": 40,
    "title_extras": [],            # any of "english", "service": small extra lines on the title card
    "title_ornament": True,        # fine-line olive branches above the names
    "card_center_y": 0.475,        # vertical centre of the text block (fraction of the height)
    "card_margin": 90,             # px: nothing on a card comes closer than this to the frame edge
    # timing (seconds)
    "title_seconds": 4.5, "verse_seconds": 5.0, "film_verse_seconds": 4.6, "ending_seconds": 7.0,
    "photo_seconds": 4.6, "photo_seconds_max": 5.8,   # lengthened towards the max when photos are few
    "photo_seconds_min": 3.2,                         # --duration / --music-end never go below this
    "dissolve_seconds": 1.2,
    # motion (fractions of the frame over one photo)
    "zoom": 0.08, "pan": 0.045, "pan_tall": 0.10, "contain_zoom": 0.045, "paper_zoom": 0.028,
    "card_zoom": 0.018,
    # photo layout
    "max_crop_tall": 0.32,   # a taller-than-frame photo may lose this much of its height when filling the frame
    "max_crop_wide": 0.12,   # a wider-than-frame photo may lose this much of its width; beyond that it is shown whole
    "anchor_y": 0.12,        # vertical crop anchor of a tall photo (0 top .. 0.5 centre): keeps the heads' side
    "top_guard": 0.045,      # a move may take at most this fraction of the photo height off the top
    "max_upscale": 1.0,      # a photo that would be enlarged beyond this is mounted on the paper instead
    "contain_margin": 0.055, "blur": 34, "blur_dim": 0.50, "blur_saturation": 0.85,
    "frame_alpha": 0.80, "shadow": 0.35,
    "paper_margin_x": 0.10, "paper_margin_y": 0.105,   # free paper around a mounted photo
    "paper_max_scale": 0.80,                           # a mounted photo is shown at most at this scale
    "paper_shadow": 0.20, "paper_border_gap": 14,      # soft shadow; gilt hairline this far outside the photo
    # finish
    "vignette": 0.13,        # 0 switches it off
    "grain": 1.5,            # grey levels (of 255) standard deviation; 0 switches it off
    # encoding
    "crf": 18, "x264_preset": "slow", "audio_kbps": 160,
    "loudness": -16.0, "true_peak": -1.5,
    "music_delay": 0.5,      # the picture starts in silence; the music enters after this long
    "music_fade_in": 0.6, "music_fade_out": 3.0, "music_loop_crossfade": 3.0,
}


# =========================================================================== small maths

def clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def ease_fade(p: float) -> float:
    p = clamp(p, 0.0, 1.0)
    return p * p * (3 - 2 * p)


def ease_motion(p: float) -> float:
    """Eased, but never at a standstill: the move is already under way during the dissolve."""
    p = clamp(p, 0.0, 1.0)
    s = p * p * p * (p * (6 * p - 15) + 10)
    return 0.4 * p + 0.6 * s


def lerp_box(a, b, p):
    return tuple(a[i] + (b[i] - a[i]) * p for i in range(4))


def safe_box(box, size):
    w, h = size
    x0, y0, x1, y1 = box
    return (clamp(x0, 0.0, w - 1.0), clamp(y0, 0.0, h - 1.0), clamp(x1, 1.0, float(w)), clamp(y1, 1.0, float(h)))


class Geometry:
    def __init__(self, preview: bool):
        if preview:
            self.w, self.h, self.fps = FULL_W // 2, 2 * round(FULL_H / 4), FULL_FPS // 2
        else:
            self.w, self.h, self.fps = FULL_W, FULL_H, FULL_FPS
        self.u = self.w / FULL_W                      # layout unit: 1 px on the full-size frame
        self.cw, self.ch = round(self.w * OVERSAMPLE), round(self.h * OVERSAMPLE)
        self.k = self.cw / FULL_W                     # full-size px -> oversampled canvas px
        self.aspect = self.w / self.h


# =========================================================================== fonts and text

def resolve_path(p: str, extra_dirs=()) -> Path:
    path = Path(p).expanduser()
    if path.is_absolute():
        return path
    for base in (*extra_dirs, mc.ROOT, Path.cwd()):
        if (base / path).is_file():
            return base / path
    return mc.ROOT / path


def codepoints(path: Path):
    try:
        from fontTools.ttLib import TTFont  # type: ignore

        font = TTFont(str(path), lazy=True, fontNumber=0)
        cps = set(font.getBestCmap().keys())
        font.close()
        return cps
    except Exception:  # noqa: BLE001 - fontTools is optional
        return None


class Fonts:
    """Fonts by role ('ko', 'latin') with a per-character fallback so nothing renders as tofu."""

    def __init__(self, style: dict, extra_dirs=()):
        self.paths, self.weights, self.cmaps, self._cache = {}, {}, {}, {}
        self.missing: set[str] = set()
        self.used: set[str] = set()
        for role in ("ko", "latin", "fallback"):
            path = resolve_path(style[f"font_{role}"], extra_dirs)
            if not path.is_file():
                if role == "ko":
                    raise SystemExit(f"font not found: {path}\nrun: python3 tools/fetch_fonts.py")
                mc.warn(f"font_{role} not found ({path}); using font_ko instead")
                path = self.paths["ko"]
            self.paths[role] = path
            self.weights[role] = style.get(f"font_{role}_weight")
            self.cmaps[role] = codepoints(path)

    def font(self, role: str, px: float) -> ImageFont.FreeTypeFont:
        key = (role, round(px * 4) / 4)
        if key not in self._cache:
            f = ImageFont.truetype(str(self.paths[role]), key[1])
            weight = self.weights[role]
            if weight is not None:
                try:
                    axes = f.get_variation_axes()
                    values = [a["default"] for a in axes]
                    for i, a in enumerate(axes):
                        name = a.get("name")
                        name = name.decode() if isinstance(name, bytes) else str(name)
                        if name.lower() in ("weight", "wght"):
                            values[i] = clamp(float(weight), a["minimum"], a["maximum"])
                    f.set_variation_by_axes(values)
                except Exception:  # noqa: BLE001 - not a variable font
                    pass
            self._cache[key] = f
        return self._cache[key]

    def has(self, role: str, ch: str) -> bool:
        cmap = self.cmaps[role]
        if cmap is not None:
            return ord(ch) in cmap
        f = self.font(role, 40)  # no fontTools: compare with the "missing glyph" box
        a, b = f.getmask(ch), f.getmask("\U0010FFFE")
        return not (a.size == b.size and bytes(a) == bytes(b))

    def role_for(self, role: str, ch: str) -> str:
        if ch.isspace():
            return role
        self.used.add(ch)
        if self.has(role, ch):
            return role
        for alt in ("fallback", "ko", "latin"):
            if alt != role and self.has(alt, ch):
                return alt
        self.missing.add(ch)
        return role


def shape(fonts: Fonts, text: str, role: str, px: float, tracking: float = 0.0):
    """Lay one line out glyph by glyph (needed for letter-spacing). -> (glyphs, width)"""
    x, glyphs = 0.0, []
    for ch in text:
        f = fonts.font(fonts.role_for(role, ch), px)
        glyphs.append((ch, f, x))
        x += f.getlength(ch) + tracking * px
    return glyphs, (x - tracking * px if glyphs else 0.0)


def wrap_balanced(text: str, width_of, max_width: float) -> list[str]:
    """Wrap at spaces only (a Korean word is never split), with the fewest lines
    that fit and line lengths as even as possible. '\\n' in the text is kept."""
    out: list[str] = []
    for para in str(text).split("\n"):
        words = para.split()
        if not words:
            continue
        n = len(words)
        memo: dict[tuple[int, int], float] = {}

        def lw(i, j):
            if (i, j) not in memo:
                memo[(i, j)] = width_of(" ".join(words[i:j]))
            return memo[(i, j)]

        def fits(i, j):
            return j == i + 1 or lw(i, j) <= max_width  # a single over-long word still gets a line

        lines, i = 0, 0
        while i < n:  # greedy pass = minimum number of lines
            j = i + 1
            while j < n and fits(i, j + 1):
                j += 1
            lines, i = lines + 1, j
        inf = float("inf")
        best = [[inf] * (lines + 1) for _ in range(n + 1)]
        back = [[0] * (lines + 1) for _ in range(n + 1)]
        best[0][0] = 0.0
        for j in range(1, n + 1):
            for l in range(1, lines + 1):
                for i in range(l - 1, j):
                    if best[i][l - 1] < inf and fits(i, j):
                        cost = best[i][l - 1] + lw(i, j) ** 2
                        if cost < best[j][l]:
                            best[j][l], back[j][l] = cost, i
        cuts, j = [], n
        for l in range(lines, 0, -1):
            i = back[j][l]
            cuts.append((i, j))
            j = i
        out.extend(" ".join(words[i:j]) for i, j in reversed(cuts))
    return out


# =========================================================================== textures

def make_paper(w: int, h: int, paper: tuple[int, int, int], u: float, seed: int) -> Image.Image:
    """Paper-toned background: soft mottling, a fine tooth and slightly shaded corners."""
    rng = np.random.default_rng(seed)

    def cloud(cell: float, amount: float):
        gw, gh = max(2, int(w / (cell * u)) + 2), max(2, int(h / (cell * u)) + 2)
        small = Image.fromarray(rng.normal(0, 1, (gh, gw)).astype(np.float32), mode="F")
        return np.asarray(small.resize((w, h), Image.BICUBIC), dtype=np.float32) * amount

    lum = cloud(140, 1.3) + cloud(18, 0.7) + cloud(3, 0.6)
    lum += rng.normal(0, 0.9, (h, w)).astype(np.float32)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    r = np.sqrt(((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2) / math.sqrt(2)
    lum -= 7.0 * np.clip((r - 0.35) / 0.65, 0, 1) ** 2
    arr = np.asarray(paper, np.float32)[None, None, :] + lum[..., None]
    arr += rng.random((h, w, 1), dtype=np.float32) - 0.5  # dither before rounding
    return Image.fromarray(np.clip(np.rint(arr), 0, 255).astype(np.uint8))


def make_vignettes(w: int, h: int, strength: float, seed: int, n: int = 4) -> list[Image.Image]:
    """Multiply masks (dithered so the falloff does not band)."""
    if strength <= 0:
        return []
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    r = np.sqrt(((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2) / math.sqrt(2)
    t = np.clip((r - 0.42) / 0.58, 0, 1)
    v = (1.0 - strength * t * t * (3 - 2 * t)) * 255.0
    out = []
    for _ in range(n):
        m = np.clip(np.floor(v + rng.random((h, w), dtype=np.float32)), 0, 255).astype(np.uint8)
        layer = Image.fromarray(m)
        out.append(Image.merge("RGB", (layer, layer, layer)))
    return out


def make_grain(w: int, h: int, sigma: float, u: float, seed: int, n: int = 4) -> list[Image.Image]:
    """Monochrome film grain tiles centred on 128 (added with ImageChops.add(..., offset=-128))."""
    if sigma <= 0:
        return []
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(n):
        g = rng.normal(0, 1, (h, w)).astype(np.float32)
        if u >= 0.75:  # slight clumping at full size so it reads as grain, not as pixel noise
            g = g + 0.55 * (np.roll(g, 1, 0) + np.roll(g, 1, 1)) + 0.3 * np.roll(np.roll(g, 1, 0), 1, 1)
        g *= sigma / float(g.std())
        m = np.clip(np.rint(128 + g), 0, 255).astype(np.uint8)
        layer = Image.fromarray(m)
        out.append(Image.merge("RGB", (layer, layer, layer)))
    return out


# =========================================================================== cards

class Layer:
    """One text/ornament layer of a card: a coverage mask on the oversampled canvas."""

    def __init__(self, geom: Geometry, colour, delay: float):
        self.mask = Image.new("L", (geom.cw, geom.ch), 0)
        self.draw = ImageDraw.Draw(self.mask)
        self.colour, self.delay = colour, delay
        self.bbox = None

    def finish(self):
        self.bbox = self.mask.getbbox()
        self.draw = None


def draw_rule(layer: Layer, cx: float, cy: float, k: float, width: float = 150, gap: float = 15):
    """Thin ornamental rule: hairline - small diamond - hairline (drawn 4x, then reduced)."""
    ss = 4
    pw, ph = int(width * k) + 8, int(18 * k) + 8
    tile = Image.new("L", (pw * ss, ph * ss), 0)
    d = ImageDraw.Draw(tile)
    mx, my = pw * ss / 2, ph * ss / 2
    t = max(1.0, 1.3 * k) * ss
    half, g, dia = width * k * ss / 2, gap * k * ss, 4.6 * k * ss
    d.rectangle([mx - half, my - t / 2, mx - g, my + t / 2], fill=255)
    d.rectangle([mx + g, my - t / 2, mx + half, my + t / 2], fill=255)
    d.polygon([(mx, my - dia), (mx + dia, my), (mx, my + dia), (mx - dia, my)], fill=255)
    tile = tile.resize((pw, ph), Image.LANCZOS)
    ox, oy = round(cx - pw / 2), round(cy - ph / 2)
    region = layer.mask.crop((ox, oy, ox + pw, oy + ph))
    layer.mask.paste(ImageChops.lighter(region, tile), (ox, oy))


def _leaf_outline(bx, by, angle, length, width, n=14):
    """Closed outline of an olive leaf: slender, widest a little before the middle."""
    ca, sa = math.cos(angle), math.sin(angle)
    upper, lower = [], []
    for i in range(n + 1):
        t = i / n
        half = width * 0.5 * math.sin(math.pi * t ** 0.85) ** 0.9
        x, y = bx + ca * length * t, by + sa * length * t
        upper.append((x - sa * half, y + ca * half))
        lower.append((x + sa * half, y - ca * half))
    return upper + lower[::-1]


def draw_olive_branch(layer: Layer, cx: float, top: float, k: float, width: float = 430,
                      height: float = 124):
    """Two fine-line olive sprigs that rise from the sides and meet, not quite
    touching, over the centre: an arch of leaves with a few olives (outlines only,
    drawn 4x and reduced). `top` is the top of the block; sizes are in frame px."""
    ss = 4
    pad = 40
    pw, ph = int((width + 2 * pad) * k), int((height + 2 * pad) * k)
    tile = Image.new("L", (pw * ss, ph * ss), 0)
    d = ImageDraw.Draw(tile)
    u = k * ss                                   # one frame px on the tile
    stroke = max(1, round(1.55 * u))
    fine = max(1, round(1.15 * u))
    half_w = width / 2
    radius = (half_w ** 2 + height ** 2) / (2 * height)   # circle through both feet and the apex
    span = math.asin(half_w / radius)                      # angle from the apex to a foot
    ox, oy = pw * ss / 2, (pad + radius) * u               # circle centre on the tile

    def on_arc(a, r=radius):
        return ox + r * u * math.sin(a), oy - r * u * math.cos(a)

    for side in (-1, 1):
        gap = 0.125 * span                                    # the sprigs do not touch at the apex
        stem = [on_arc(side * (gap + (span - gap) * i / 60)) for i in range(61)]
        d.line(stem, fill=255, width=stroke, joint="curve")
        nodes = 10
        for j in range(nodes):
            f = j / (nodes - 1)                               # 0 at the tip (apex) .. 1 at the foot
            a = side * (gap + (span - gap) * (0.07 + 0.90 * f))
            bx, by = on_arc(a)
            heading = math.atan2(-side * math.sin(a), -side * math.cos(a))   # along the arc, towards the apex
            length = (28 + 14 * f) * u
            leaf_w = length * 0.30
            outer = j % 2 == 0                                    # leaves alternate: outside / inside the arch
            tilt = side * (0.62 if outer else -0.58)
            ang = heading + tilt
            pts = _leaf_outline(bx, by, ang, length, leaf_w)
            d.line(pts + [pts[0]], fill=255, width=fine, joint="curve")
            d.line([(bx, by), (bx + math.cos(ang) * length * 0.72, by + math.sin(ang) * length * 0.72)],
                   fill=255, width=max(1, fine // 2))
            if j in (3, 7):                                        # an olive on a short stalk, opposite the leaf
                oa = heading - tilt * 1.5
                sx, sy = bx + math.cos(oa) * 13 * u, by + math.sin(oa) * 13 * u
                d.line([(bx, by), (sx, sy)], fill=255, width=max(1, fine // 2))
                r = 5.4 * u
                ex, ey = sx + math.cos(oa) * r, sy + math.sin(oa) * r
                d.ellipse([ex - r * 0.86, ey - r, ex + r * 0.86, ey + r], outline=255, width=fine)
        # the leaf that ends the sprig
        tx, ty = on_arc(side * gap)
        heading = math.atan2(-side * math.sin(side * gap), -side * math.cos(side * gap))
        pts = _leaf_outline(tx, ty, heading + side * 0.12, 21 * u, 6.6 * u)
        d.line(pts + [pts[0]], fill=255, width=fine, joint="curve")
    tile = tile.resize((pw, ph), Image.LANCZOS)
    px0, py0 = round(cx - pw / 2), round(top - pad * k)
    region = layer.mask.crop((px0, py0, px0 + pw, py0 + ph))
    layer.mask.paste(ImageChops.lighter(region, tile), (px0, py0))


class CardScene:
    kind = "card"

    def __init__(self, name: str, geom: Geometry, paper: Image.Image, layers: list[Layer],
                 pitch: float, zoom: float, text_in: float, fade_out: tuple[float, float] | None,
                 lines: list[str]):
        self.name, self.geom, self.paper, self.layers = name, geom, paper, layers
        self.pitch, self.zoom, self.text_in, self.fade_out = pitch, zoom, text_in, fade_out
        self.fade_in_len = 0.95
        self.xfade_in = 0.0
        self.lines = lines  # the wrapped text, for the summary

    def margins(self) -> tuple[float, float, float, float] | None:
        """Free space (left, top, right, bottom) around the ink, in px of the full-size
        frame, at the end of the slow zoom (when the text is largest)."""
        boxes = [l.bbox for l in self.layers if l.bbox]
        if not boxes:
            return None
        g = self.geom
        z = 1.0 + self.zoom
        cx, cy = g.cw / 2, g.ch / 2
        x0 = cx + (min(b[0] for b in boxes) - cx) * z
        y0 = cy + (min(b[1] for b in boxes) - cy) * z
        x1 = cx + (max(b[2] for b in boxes) - cx) * z
        y1 = cy + (max(b[3] for b in boxes) - cy) * z
        return (x0 / g.k, y0 / g.k, (g.cw - x1) / g.k, (g.ch - y1) / g.k)

    def full_time(self) -> float:
        """A moment when every layer is fully visible."""
        t = self.text_in + max(l.delay for l in self.layers) + self.fade_in_len + 0.05
        return min(t, self.fade_out[0]) if self.fade_out else t

    def render(self, t: float, dur: float, fi: int = 0) -> Image.Image:
        g = self.geom
        frame = self.paper.copy()
        z = 1.0 + self.zoom * clamp(t / dur, 0.0, 1.0)
        bw, bh = g.cw / z, g.ch / z
        bx, by = (g.cw - bw) / 2, (g.ch - bh) / 2
        sx, sy = bw / g.w, bh / g.h
        out_a = 1.0
        if self.fade_out:
            out_a = 1.0 - ease_fade((t - self.fade_out[0]) / self.fade_out[1])
        for layer in self.layers:
            alpha = ease_fade((t - self.text_in - layer.delay) / self.fade_in_len) * out_a
            if alpha <= 0.002 or layer.bbox is None:
                continue
            x0, y0, x1, y1 = layer.bbox
            ox0 = clamp(math.floor((x0 - bx) / sx) - 1, 0, g.w)
            oy0 = clamp(math.floor((y0 - by) / sy) - 1, 0, g.h)
            ox1 = clamp(math.ceil((x1 - bx) / sx) + 1, 0, g.w)
            oy1 = clamp(math.ceil((y1 - by) / sy) + 1, 0, g.h)
            if ox1 <= ox0 or oy1 <= oy0:
                continue
            src = (bx + ox0 * sx, by + oy0 * sy, bx + ox1 * sx, by + oy1 * sy)
            m = layer.mask.resize((ox1 - ox0, oy1 - oy0), Image.BICUBIC, box=safe_box(src, layer.mask.size))
            if alpha < 0.998:
                m = m.point([round(i * alpha) for i in range(256)])
            frame.paste(layer.colour, (ox0, oy0, ox1, oy1), m)
        return frame


class CardBuilder:
    """Stacks centred blocks (text lines, rules, gaps) and draws them into layers."""

    def __init__(self, geom: Geometry, fonts: Fonts, style: dict):
        self.g, self.fonts, self.style = geom, fonts, style
        self.blocks = []
        self.layers: list[Layer] = []
        self.lines: list[str] = []

    def layer(self, colour, delay) -> int:
        self.layers.append(Layer(self.g, colour, delay))
        return len(self.layers) - 1

    def gap(self, px: float):
        self.blocks.append(("gap", px * self.g.k))

    def rule(self, layer: int, width: float = 150):
        self.blocks.append(("rule", 18 * self.g.k, layer, width))

    def ornament(self, layer: int, width: float = 430, height: float = 124):
        self.blocks.append(("ornament", height * self.g.k, layer, width, height))

    def text(self, layer: int, text: str, role: str, px: float, tracking: float = 0.0,
             leading: float = 1.6, max_width: float = 0.82, shrink: bool = False):
        """max_width is a fraction of the frame width. shrink=True keeps one line and
        reduces the size instead of wrapping (used for the names)."""
        if not text:
            return
        k = self.g.k
        size = px * k
        max_width = min(max_width, 1.0 - 2.0 * (self.style["card_margin"] + 6) / FULL_W)
        limit = max_width * self.g.cw
        if shrink:
            width = shape(self.fonts, text, role, size, tracking)[1]
            if width > limit:
                size *= limit / width
            lines = [text]
        else:
            lines = wrap_balanced(text, lambda s: shape(self.fonts, s, role, size, tracking)[1], limit)
        self.lines.extend(lines)
        for line in lines:
            self.blocks.append(("text", size * leading, layer, line, role, size, tracking))

    def build(self, name: str, paper: Image.Image, pitch: float, text_in: float,
              fade_out=None) -> CardScene:
        g = self.g
        total = sum(b[1] for b in self.blocks)
        y = self.style["card_center_y"] * g.ch - total / 2
        for b in self.blocks:
            if b[0] == "rule":
                draw_rule(self.layers[b[2]], g.cw / 2, y + b[1] / 2, g.k, b[3])
            elif b[0] == "ornament":
                draw_olive_branch(self.layers[b[2]], g.cw / 2, y, g.k, b[3], b[4])
            elif b[0] == "text":
                _, height, li, line, role, size, tracking = b
                glyphs, width = shape(self.fonts, line, role, size, tracking)
                baseline = y + height / 2 + size * 0.34
                x0 = (g.cw - width) / 2
                for ch, f, x in glyphs:
                    if not ch.isspace():
                        self.layers[li].draw.text((x0 + x, baseline), ch, font=f, fill=255, anchor="ls")
            y += b[1]
        for layer in self.layers:
            layer.finish()
        return CardScene(name, g, paper, self.layers, pitch, self.style["card_zoom"], text_in,
                         fade_out, self.lines)


def film_texts(config: dict, style: dict) -> dict:
    order = mc.cfg(config, "order", ["bride", "groom"]) or ["bride", "groom"]
    names = [str(mc.cfg(config, f"couple.{side}.name")) for side in order]
    english = [str(mc.cfg(config, f"couple.{side}.english")) for side in order]
    sep = f" {style['names_separator']} "
    date = ""
    raw = str(mc.cfg(config, "event.datetime"))
    try:
        dt = datetime.fromisoformat(raw)
        date = f"{dt.year}. {dt.month}. {dt.day}"
    except ValueError:
        date = str(mc.cfg(config, "event.dateText"))
    venue = " ".join(s for s in (str(mc.cfg(config, "venue.denomination")).strip(),
                                 str(mc.cfg(config, "venue.name")).strip()) if s)
    return {
        "names": sep.join(n for n in names if n),
        "english": " & ".join(n for n in english if n),
        "service": str(mc.cfg(config, "event.service")),
        "date": date,
        "date_text": str(mc.cfg(config, "event.dateText")),
        "venue": venue,
        "opening": (str(mc.cfg(config, "verses.opening.text")), str(mc.cfg(config, "verses.opening.ref"))),
        "film": (str(mc.cfg(config, "verses.film.text")), str(mc.cfg(config, "verses.film.ref"))),
        "closing": (str(mc.cfg(config, "verses.closing.text")), str(mc.cfg(config, "verses.closing.ref"))),
    }


def build_cards(geom: Geometry, fonts: Fonts, style: dict, texts: dict, paper: Image.Image,
                dissolve: float) -> dict[str, CardScene]:
    paper_rgb, ink, accent = (mc.parse_hex(style[c]) for c in ("paper", "ink", "accent"))
    ink_soft = mc.mix(ink, paper_rgb, 0.22)
    s = style
    cards = {}

    # --- title: olive branches, names, rule, date
    b = CardBuilder(geom, fonts, s)
    l_names, l_rule, l_date = b.layer(ink, 0.0), b.layer(accent, 0.4), b.layer(ink_soft, 0.7)
    if s["title_ornament"]:
        b.ornament(l_rule)
        b.gap(46)
    if "service" in s["title_extras"] and texts["service"]:
        b.text(l_date, texts["service"], "ko", s["ref_px"], 0.5, leading=1.6)
        b.gap(34)
    b.text(l_names, texts["names"], "ko", s["names_px"], s["names_tracking"], leading=1.5, shrink=True)
    if "english" in s["title_extras"] and texts["english"]:
        b.gap(4)
        b.text(l_date, texts["english"], "latin", s["date_px"] * 0.82, 0.12, leading=1.5)
    b.gap(30)
    b.rule(l_rule)
    b.gap(30)
    b.text(l_date, texts["date"], "latin", s["date_px"], s["date_tracking"], leading=1.5)
    if s["title_ornament"]:
        b.gap(60)   # optical balance: the names sit a little above the middle of the card
    t = s["title_seconds"]
    cards["title"] = b.build("title", paper, t, text_in=0.35, fade_out=(t - 0.95, 0.85))

    # --- verse cards
    def verse_card(name, verse, seconds):
        b = CardBuilder(geom, fonts, s)
        l_text, l_ref = b.layer(ink, 0.0), b.layer(accent, 0.35)
        b.rule(l_ref, width=110)
        b.gap(48)
        b.text(l_text, verse[0], "ko", s["verse_px"], 0.02, leading=s["verse_leading"],
               max_width=s["verse_max_width"])
        b.gap(40)
        b.text(l_ref, verse[1], "ko", s["ref_px"], s["ref_tracking"], leading=1.6)
        return b.build(name, paper, seconds, text_in=0.15)

    cards["opening"] = verse_card("opening verse", texts["opening"], s["verse_seconds"])
    cards["film"] = verse_card("film verse", texts["film"], s["film_verse_seconds"])

    # --- ending: date, church, rule, closing verse
    b = CardBuilder(geom, fonts, s)
    l_main, l_rule = b.layer(ink, 0.0), b.layer(accent, 0.3)
    l_verse, l_ref = b.layer(ink_soft, 0.5), b.layer(accent, 0.7)
    b.text(l_main, texts["date_text"], "ko", s["ending_px"], s["ending_tracking"], leading=s["ending_leading"])
    b.text(l_main, texts["venue"], "ko", s["ending_px"], s["ending_tracking"], leading=s["ending_leading"])
    b.gap(48)
    b.rule(l_rule)
    b.gap(48)
    b.text(l_verse, texts["closing"][0], "ko", s["ending_verse_px"], 0.02, leading=s["verse_leading"],
           max_width=0.74)
    b.gap(30)
    b.text(l_ref, texts["closing"][1], "ko", s["ref_px"], s["ref_tracking"], leading=1.6)
    t = s["ending_seconds"]
    cards["ending"] = b.build("ending", paper, t, text_in=0.15, fade_out=(t - 1.45, 1.1))
    return cards


# =========================================================================== photo scenes

MOTIONS = ("in", "pan", "out", "pan")


class PhotoScene:
    kind = "photo"

    def __init__(self, geom: Geometry, pitch: float, info: dict, vignettes: list[Image.Image]):
        self.geom, self.pitch, self.info, self.vignettes = geom, pitch, info, vignettes
        self.xfade_in = 0.0
        self.work = self.b0 = self.b1 = None                 # cover: one layer
        self.bg = self.g0 = self.g1 = None                   # contain: blurred backdrop
        self.fg = self.f0 = self.f1 = None                   # contain / paper: the whole photo, framed
        self.paper = None                                    # paper: the card background, at frame size

    def render(self, t: float, dur: float, fi: int = 0) -> Image.Image:
        g = self.geom
        p = ease_motion(t / dur)
        if self.paper is not None:
            frame = self.paper.copy()
            fg = self.fg.resize((g.w, g.h), Image.BICUBIC,
                                box=safe_box(lerp_box(self.f0, self.f1, p), self.fg.size))
            frame.paste(fg, (0, 0), fg)
            return frame
        vig = self.vignettes[fi % len(self.vignettes)] if self.vignettes else None
        if self.work is not None:
            frame = self.work.resize((g.w, g.h), Image.LANCZOS,
                                     box=safe_box(lerp_box(self.b0, self.b1, p), self.work.size))
            return ImageChops.multiply(frame, vig) if vig else frame
        frame = self.bg.resize((g.w, g.h), Image.BICUBIC,
                               box=safe_box(lerp_box(self.g0, self.g1, p), self.bg.size))
        if vig:
            frame = ImageChops.multiply(frame, vig)
        fg = self.fg.resize((g.w, g.h), Image.BICUBIC,
                            box=safe_box(lerp_box(self.f0, self.f1, p), self.fg.size))
        frame.paste(fg, (0, 0), fg)
        return frame


def heads_inside(win, heads_px, pad: float = 0.0) -> bool:
    x0, y0, w, h = win
    return all(hx0 >= x0 - pad and hy0 >= y0 - pad and hx1 <= x0 + w + pad and hy1 <= y0 + h + pad
               for hx0, hy0, hx1, hy1 in heads_px)


def plan_cover(pw: int, ph: int, geom: Geometry, style: dict, heads, focus, mode: str, direction: int):
    """Start/end crop windows (x, y, w, h in photo px) for a frame-filling photo, or None when
    the heads cannot be kept inside the frame (the caller then shows the photo whole).

    Face detection misses turned, veiled and small faces, so the windows are safe without it:
    the base window is top-biased, and no window of the move starts lower than `top_guard`
    (a fraction of the photo height) below the base window, unless a focus point says where
    the subject is."""
    x0, y0, bw, bh, ok = mc.place_window(pw, ph, geom.aspect, heads or None,
                                         anchor_y=style["anchor_y"], focus=focus)
    if not ok:
        return None
    heads_px = [(a * pw, b * ph, c * pw, d * ph) for a, b, c, d in (heads or [])]
    base = (x0, y0, bw, bh)
    if heads_px and not heads_inside(base, heads_px, pad=1.0):
        return None
    guard = style["top_guard"] * ph
    if focus is not None:
        fx, fy = clamp(focus[0] * pw, x0, x0 + bw), clamp(focus[1] * ph, y0, y0 + bh)
    elif heads_px:
        u = mc.union_box(heads_px)
        fx, fy = (u[0] + u[2]) / 2, (u[1] + u[3]) / 2
    else:
        fx, fy = x0 + bw / 2, y0 + bh * 0.30

    def tight(z, dx=0.0):
        w, h = bw / z, bh / z
        rx, ry = (fx - x0) / bw, (fy - y0) / bh
        tx = clamp(fx - rx * w + dx, x0, x0 + bw - w)
        ty = fy - ry * h
        if focus is None:                       # an unseen head near the top must survive the zoom
            ty = min(ty, y0 + guard)
        return (tx, clamp(ty, y0, y0 + bh - h), w, h)

    slack_x, slack_y = pw - bw, ph - bh
    if mode == "pan" and slack_y > 0.05 * bh:
        # tall photo: drift upwards through the spare height and settle on the top-biased window
        d = min(style["pan_tall"] * bh, slack_y - y0, guard)
        if d > 0.02 * bh:
            start = (x0, y0 + d, bw, bh)
            while heads_px and not heads_inside(start, heads_px) and abs(start[1] - y0) > 1:
                start = (x0, y0 + (start[1] - y0) * 0.5, bw, bh)
            return start, base
    if mode == "pan" and slack_x > 0.05 * bw:
        d = min(style["pan"] * bw, slack_x)
        xs = clamp(x0 - direction * d / 2, 0.0, slack_x)
        xe = clamp(x0 + direction * d / 2, 0.0, slack_x)
        start, end = (xs, y0, bw, bh), (xe, y0, bw, bh)
        if not heads_px or (heads_inside(start, heads_px) and heads_inside(end, heads_px)):
            return start, end
    z = 1.0 + style["zoom"] * (0.75 if mode == "pan" else 1.0)
    while heads_px and z > 1.004 and not heads_inside(tight(z), heads_px):
        z = 1.0 + (z - 1.0) * 0.6
    if z <= 1.004:
        return None
    if mode == "pan":
        room = bw - bw / z
        d = min(style["pan"] * bw, room) / 2
        while heads_px and d > 0.5 and not (heads_inside(tight(z, -d), heads_px)
                                            and heads_inside(tight(z, d), heads_px)):
            d *= 0.5
        return tight(z, -direction * d), tight(z, direction * d)
    return (base, tight(z)) if mode == "in" else (tight(z), base)


def build_photo_scene(path: Path, index: int, geom: Geometry, style: dict, pitch: float,
                      vignettes, use_faces: bool, override: dict, paper: Image.Image) -> PhotoScene:
    photo = mc.load_photo(path, max_edge=int(max(geom.w, geom.h) * OVERSAMPLE * 2.2))
    pw, ph = photo.size
    aspect = pw / ph
    mode = MOTIONS[index % len(MOTIONS)]
    if override.get("motion") in ("in", "out", "pan"):
        mode = override["motion"]
    direction = 1 if (index // 2) % 2 == 0 else -1
    heads = mc.detect_heads(photo) if use_faces else None
    focus = override.get("focus")
    if focus is not None:
        focus = (float(focus[0]), float(focus[1]))

    if aspect <= geom.aspect:
        crop = 1.0 - aspect / geom.aspect
        cover = crop <= style["max_crop_tall"]
    else:
        crop = 1.0 - geom.aspect / aspect
        cover = crop <= style["max_crop_wide"]
    reason = ""
    on_paper = False
    forced = override.get("fit") if override.get("fit") in ("cover", "contain", "paper") else None
    if forced:
        cover, on_paper = forced == "cover", forced == "paper"
        reason = "config override"
    elif override.get("fit"):
        mc.warn(f"{path.name}: fit must be cover, contain or paper (ignored: {override['fit']})")
    plan = None
    if cover:
        plan = plan_cover(pw, ph, geom, style, heads, focus, mode, direction)
        if plan is None:
            cover, reason = False, "faces would not fit in a full-frame crop"
        elif not forced and FULL_W / min(plan[0][2], plan[1][2]) > style["max_upscale"] + 1e-6:
            # filling the frame would enlarge the photo: softness would show
            cover, on_paper = False, True
            reason = (f"too small to fill the frame ({pw} px wide would be enlarged "
                      f"{FULL_W / min(plan[0][2], plan[1][2]):.2f}x)")

    info = {
        "file": path.name, "size": [pw, ph], "aspect": round(aspect, 3), "motion": mode,
        "faces": None if heads is None else len(heads),
        "crop_basis": ("focus override" if focus is not None else "faces" if heads else
                       "anchor (no face found)" if heads is not None else "anchor (no face detector)"),
    }
    scene = PhotoScene(geom, pitch, info, vignettes)

    if cover:
        start, end = plan
        rx0 = max(0.0, min(start[0], end[0]) - 1)
        ry0 = max(0.0, min(start[1], end[1]) - 1)
        rx1 = min(float(pw), max(start[0] + start[2], end[0] + end[2]) + 1)
        ry1 = min(float(ph), max(start[1] + start[3], end[1] + end[3]) + 1)
        s = min(1.0, OVERSAMPLE * geom.w / min(start[2], end[2]))
        ww, wh = max(1, round((rx1 - rx0) * s)), max(1, round((ry1 - ry0) * s))
        scene.work = photo.resize((ww, wh), Image.LANCZOS, box=(rx0, ry0, rx1, ry1), reducing_gap=3.0)
        kx, ky = ww / (rx1 - rx0), wh / (ry1 - ry0)

        def to_work(win):
            return ((win[0] - rx0) * kx, (win[1] - ry0) * ky,
                    (win[0] + win[2] - rx0) * kx, (win[1] + win[3] - ry0) * ky)

        scene.b0, scene.b1 = to_work(start), to_work(end)
        info.update({
            "layout": "cover", "cropped": round(crop, 3), **({"note": reason} if reason else {}),
            "window_start": [round(start[0] / pw, 4), round(start[1] / ph, 4),
                             round((start[0] + start[2]) / pw, 4), round((start[1] + start[3]) / ph, 4)],
            "window_end": [round(end[0] / pw, 4), round(end[1] / ph, 4),
                           round((end[0] + end[2]) / pw, 4), round((end[1] + end[3]) / ph, 4)],
            "upscaled": round(FULL_W / min(start[2], end[2]), 2),
        })
        return scene

    cw, ch = geom.cw, geom.ch
    if on_paper:
        # ---- paper: the whole photo, smaller, mounted on the card paper with a gilt hairline
        k = min(cw * (1 - 2 * style["paper_margin_x"]) / pw, ch * (1 - 2 * style["paper_margin_y"]) / ph,
                style["paper_max_scale"] * geom.k)
        fw, fh = max(2, round(pw * k)), max(2, round(ph * k))
        fx, fy = (cw - fw) // 2, (ch - fh) // 2
        canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        if style["paper_shadow"] > 0:
            sh = Image.new("L", (cw, ch), 0)
            off = round(9 * geom.k)
            ImageDraw.Draw(sh).rectangle([fx, fy + off, fx + fw, fy + fh + off],
                                         fill=round(255 * style["paper_shadow"]))
            sh = sh.filter(ImageFilter.GaussianBlur(16 * geom.k))
            ink = mc.parse_hex(style["ink"])
            canvas = Image.merge("RGBA", (*Image.new("RGB", (cw, ch), ink).split(), sh))
        gap = round(style["paper_border_gap"] * geom.k)
        if gap > 0:
            line = max(1, round(1.5 * geom.k))
            ImageDraw.Draw(canvas).rectangle([fx - gap, fy - gap, fx + fw + gap - 1, fy + fh + gap - 1],
                                             outline=(*mc.parse_hex(style["accent"]), 255), width=line)
        canvas.paste(photo.resize((fw, fh), Image.LANCZOS, reducing_gap=3.0), (fx, fy))
        scene.fg, scene.paper = canvas, paper

        def zoomed(z):
            w, h = cw / z, ch / z
            cx, cy = cw / 2, fy + fh / 2
            x, y = cx - w / 2, clamp(cy - h / 2, 0.0, ch - h)
            return (x, y, x + w, y + h)

        pz = 1.0 + style["paper_zoom"]
        grow = mode != "out" if mode != "pan" else index % 2 == 0
        scene.f0, scene.f1 = (zoomed(1.0), zoomed(pz)) if grow else (zoomed(pz), zoomed(1.0))
        info.update({
            "layout": "paper", "cropped": 0.0, "would_crop": round(crop, 3),
            "shown": [round(fw / geom.k), round(fh / geom.k)],
            "upscaled": round(k / geom.k * pz, 2),
            "paper_margin": [round(fx / geom.k), round(fy / geom.k)],
        })
        if reason:
            info["note"] = reason
        return scene

    # ---- contain: the whole photo, framed, over a blurred and dimmed enlargement of itself
    m = style["contain_margin"]
    k = min(cw * (1 - 2 * m) / pw, ch * (1 - 2 * m) / ph)
    fw, fh = max(2, round(pw * k)), max(2, round(ph * k))
    fx, fy = (cw - fw) // 2, (ch - fh) // 2
    canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    if style["shadow"] > 0:
        sh = Image.new("L", (cw, ch), 0)
        off = round(7 * geom.k)
        ImageDraw.Draw(sh).rectangle([fx, fy + off, fx + fw, fy + fh + off], fill=round(255 * style["shadow"]))
        sh = sh.filter(ImageFilter.GaussianBlur(20 * geom.k))
        canvas.putalpha(sh)
    paper_rgb = mc.parse_hex(style["paper"])
    t = max(1, round(1.6 * geom.k))
    ImageDraw.Draw(canvas).rectangle([fx - t, fy - t, fx + fw + t - 1, fy + fh + t - 1],
                                     fill=(*paper_rgb, round(255 * style["frame_alpha"])))
    canvas.paste(photo.resize((fw, fh), Image.LANCZOS, reducing_gap=3.0), (fx, fy))
    scene.fg = canvas

    bx0, by0, bw, bh, _ = mc.place_window(pw, ph, geom.aspect, None, anchor_y=0.5)
    sw, sh_ = max(8, round(geom.w * 0.3)), max(8, round(geom.h * 0.3))
    bg = photo.resize((sw, sh_), Image.BILINEAR, box=(bx0, by0, bx0 + bw, by0 + bh), reducing_gap=2.0)
    bg = bg.filter(ImageFilter.GaussianBlur(style["blur"] * geom.u * 0.3))
    bg = ImageEnhance.Color(bg).enhance(style["blur_saturation"])
    scene.bg = ImageEnhance.Brightness(bg).enhance(style["blur_dim"])

    def centred(size, z, dx=0.0):
        w, h = size[0] / z, size[1] / z
        x, y = (size[0] - w) / 2 + dx, (size[1] - h) / 2
        return (x, y, x + w, y + h)

    cz = style["contain_zoom"]
    if mode == "in":
        scene.f0, scene.f1 = centred((cw, ch), 1.0), centred((cw, ch), 1.0 + cz)
        scene.g0, scene.g1 = centred((sw, sh_), 1.10), centred((sw, sh_), 1.20)
    elif mode == "out":
        scene.f0, scene.f1 = centred((cw, ch), 1.0 + cz), centred((cw, ch), 1.0)
        scene.g0, scene.g1 = centred((sw, sh_), 1.20), centred((sw, sh_), 1.10)
    else:
        d = direction * style["pan"] * 0.35 * cw
        z = 1.0 + cz * 0.5
        d = clamp(d, -(cw - cw / z) / 2, (cw - cw / z) / 2)
        scene.f0, scene.f1 = centred((cw, ch), z, -d), centred((cw, ch), z, d)
        db = -direction * 0.03 * sw
        scene.g0, scene.g1 = centred((sw, sh_), 1.16, -db), centred((sw, sh_), 1.16, db)
    info.update({
        "layout": "contain", "cropped": 0.0, "would_crop": round(crop, 3),
        "shown": [round(fw / geom.k), round(fh / geom.k)],
        "upscaled": round(k / geom.k, 2),
    })
    if reason:
        info["note"] = reason
    return scene


# =========================================================================== timeline

class Timeline:
    def __init__(self, scenes: list, fps: int):
        self.entries, t = [], 0.0
        for i, sc in enumerate(scenes):
            nxt = scenes[i + 1] if i + 1 < len(scenes) else None
            overlap = nxt.xfade_in if nxt else 0.0
            self.entries.append((sc, t, t + sc.pitch + overlap))
            t += sc.pitch
        self.duration = t
        self.fps = fps
        self.frames = round(t * fps)

    def frame(self, fi: int) -> Image.Image:
        t = fi / self.fps
        active = [(sc, s, e) for sc, s, e in self.entries if s <= t < e]
        if not active:
            active = [self.entries[-1]]
        sc, s, e = active[0]
        img = sc.render(t - s, e - s, fi)
        for sc2, s2, e2 in active[1:]:
            a = ease_fade((t - s2) / sc2.xfade_in) if sc2.xfade_in > 0 else 1.0
            img = Image.blend(img, sc2.render(t - s2, e2 - s2, fi), a)
        return img

    def default_stills(self) -> list[float]:
        out = []
        for sc, s, e in self.entries:
            if sc.xfade_in > 0:
                out.append(s + sc.xfade_in / 2)                 # dissolve midpoint
            out.append(s + (sc.full_time() if sc.kind == "card" else sc.xfade_in + (sc.pitch - sc.xfade_in) / 2))
        return out


    def framing_stills(self) -> list[float]:
        """The first and the last frame on which each photo is alone on screen."""
        out = []
        for sc, s, e in self.entries:
            if sc.kind == "photo":
                out += [s + sc.xfade_in, s + sc.pitch - 1.0 / self.fps]
        return out


def apply_grain(frame: Image.Image, grain: list[Image.Image], fi: int, rng) -> Image.Image:
    if not grain:
        return frame
    tile = grain[fi % len(grain)]
    tile = ImageChops.offset(tile, int(rng.integers(0, tile.width)), int(rng.integers(0, tile.height)))
    return ImageChops.add(frame, tile, 1, -128)


# =========================================================================== audio

def run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def probe_duration(path: Path) -> float:
    r = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)])
    try:
        return float(r.stdout.strip())
    except ValueError:
        raise SystemExit(f"could not read the duration of {path}:\n{r.stderr}")


def loudnorm_json(stderr: str) -> dict:
    blocks = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", stderr, flags=re.S)
    if not blocks:
        raise RuntimeError("loudnorm produced no measurement:\n" + stderr[-800:])
    return json.loads(blocks[-1])


def measure_loudness(path: Path) -> dict:
    r = run(["ffmpeg", "-nostdin", "-hide_banner", "-i", str(path), "-vn", "-af",
             "loudnorm=print_format=json", "-f", "null", "-"])
    j = loudnorm_json(r.stderr)
    return {"lufs": float(j["input_i"]), "true_peak": float(j["input_tp"]), "lra": float(j["input_lra"])}


def prepare_audio(music: Path, duration: float, style: dict, tmp: Path, start: float = 0.0):
    """Trim (or loop) the music to the film length, fade, normalise loudness. -> (m4a path, info)

    The music enters `music_delay` seconds after the first frame and is faded out over the
    last `music_fade_out` seconds of the film."""
    src_len = probe_duration(music)
    fin, fout, xf = style["music_fade_in"], style["music_fade_out"], style["music_loop_crossfade"]
    delay = clamp(float(style["music_delay"]), 0.0, max(0.0, duration - fout - 1.0))
    fmt = "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo"
    usable = src_len - start
    pre = ["-ss", f"{start:.3f}"] if start > 0 else []
    if usable >= duration - delay:
        graph, how = f"[0:a]{fmt}[m]", "trimmed"
    else:
        xf = min(xf, usable / 3)
        n = max(2, math.ceil((duration - delay - xf) / (usable - xf)))
        parts = [f"[0:a]{fmt},asplit={n}" + "".join(f"[c{i}]" for i in range(n))]
        prev = "c0"
        for i in range(1, n):
            parts.append(f"[{prev}][c{i}]acrossfade=d={xf:.3f}:c1=tri:c2=tri[x{i}]")
            prev = f"x{i}"
        graph = ";".join(parts) + f";[{prev}]anull[m]"
        how = f"looped x{n} with a {xf:.1f} s cross-fade (track {usable:.1f} s < film {duration:.1f} s)"
    late = f"adelay={round(delay * 1000)}:all=1," if delay > 0 else ""
    fades = (f"{late}atrim=0:{duration:.4f},asetpts=PTS-STARTPTS,"
             f"afade=t=in:st={delay:.4f}:d={fin}:curve=qsin,"
             f"afade=t=out:st={max(0.0, duration - fout):.4f}:d={fout}:curve=qsin")
    target_i, limit_tp = style["loudness"], style["true_peak"]
    aim_tp = limit_tp - 0.5  # head-room: AAC coding moves peaks by a few tenths of a dB
    base = ["ffmpeg", "-nostdin", "-hide_banner", "-y", *pre, "-i", str(music)]

    r = run(base + ["-filter_complex",
                    f"{graph};[m]{fades},loudnorm=I={target_i}:TP={aim_tp}:LRA=11:print_format=json[out]",
                    "-map", "[out]", "-f", "null", "-"])
    m = loudnorm_json(r.stderr)
    lra = clamp(math.ceil(float(m["input_lra"])) + 1, 11, 50)  # keep the music's own dynamics
    out = tmp / "audio.m4a"
    extra, info = 0.0, {}
    for attempt in range(4):
        ln = (f"loudnorm=I={target_i}:TP={aim_tp}:LRA={lra}:measured_I={m['input_i']}:"
              f"measured_TP={m['input_tp']}:measured_LRA={m['input_lra']}:"
              f"measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true:print_format=json")
        vol = f",volume={extra:.2f}dB" if extra else ""
        r = run(base + ["-filter_complex", f"{graph};[m]{fades},{ln}{vol},aresample=44100[out]",
                        "-map", "[out]", "-c:a", "aac", "-b:a", f"{style['audio_kbps']}k",
                        "-ar", "44100", "-ac", "2", str(out)])
        if r.returncode != 0:
            raise SystemExit("audio encoding failed:\n" + r.stderr[-1500:])
        mode = loudnorm_json(r.stderr).get("normalization_type", "?")
        got = measure_loudness(out)
        info = {"source_seconds": round(src_len, 2), "fit": how, "delay": delay,
                "music_ends_at": round(start + duration - delay, 2), "source_lufs": float(m["input_i"]),
                "source_true_peak": float(m["input_tp"]), "normalisation": mode,
                "lufs": got["lufs"], "true_peak": got["true_peak"], "passes": attempt + 2}
        if got["true_peak"] <= limit_tp:
            break
        extra -= got["true_peak"] - limit_tp + 0.15
    return out, info


# =========================================================================== encode and verify

def mp4_atoms(path: Path) -> list[str]:
    names = []
    with path.open("rb") as fh:
        while True:
            head = fh.read(8)
            if len(head) < 8:
                break
            size, name = struct.unpack(">I4s", head)
            names.append(name.decode("latin-1"))
            if size == 1:
                size = struct.unpack(">Q", fh.read(8))[0]
                fh.seek(size - 16, 1)
            elif size == 0:
                break
            else:
                fh.seek(size - 8, 1)
    return names


def probe_streams(path: Path) -> dict:
    r = run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)])
    return json.loads(r.stdout)


def video_rate_kbps(duration: float, max_mb: float, audio_kbps: float) -> tuple[int, int]:
    """VBV cap so that video + audio + container cannot exceed max_mb.
    x264 never emits more than maxrate * duration + bufsize bits."""
    total_kbit = max_mb * 8000.0 * 0.992 - (audio_kbps + 4) * duration   # 0.8 % container overhead
    buf_seconds = 1.5
    maxrate = int(clamp(total_kbit / (duration + buf_seconds), 300, 12000))
    return maxrate, int(maxrate * buf_seconds)


def encode(timeline: Timeline, geom: Geometry, grain, seed: int, audio: Path | None, out: Path,
           style: dict, preview: bool, max_mb: float, log: Path) -> dict:
    duration = timeline.frames / geom.fps
    maxrate, bufsize = video_rate_kbps(duration, max_mb, style["audio_kbps"] if audio else 0)
    cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{geom.w}x{geom.h}",
           "-framerate", str(geom.fps), "-i", "pipe:0"]
    if audio:
        cmd += ["-i", str(audio)]
    cmd += ["-map", "0:v"] + (["-map", "1:a", "-c:a", "copy"] if audio else [])
    cmd += ["-vf", "scale=in_range=full:out_range=tv:out_color_matrix=bt709:"
                   "flags=bicubic+accurate_rnd+full_chroma_int,format=yuv420p",
            "-c:v", "libx264", "-profile:v", "high",
            "-preset", "veryfast" if preview else style["x264_preset"],
            "-crf", str(style["crf"] + (5 if preview else 0)),
            "-maxrate", f"{maxrate}k", "-bufsize", f"{bufsize}k",
            "-g", str(geom.fps * 5), "-pix_fmt", "yuv420p",
            "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
            "-movflags", "+faststart", "-t", f"{duration:.6f}", str(out)]
    rng = np.random.default_rng(seed + 7)
    t0 = time.time()
    with log.open("wb") as errlog:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=errlog)
        try:
            for fi in range(timeline.frames):
                frame = apply_grain(timeline.frame(fi), grain, fi, rng)
                proc.stdin.write(frame.tobytes())
                if fi % (geom.fps * 5) == 0 or fi == timeline.frames - 1:
                    el = time.time() - t0
                    print(f"\r  frame {fi + 1}/{timeline.frames}  {el:5.0f} s  "
                          f"({(fi + 1) / max(el, 1e-6):4.1f} fps)", end="", flush=True)
            proc.stdin.close()
        except BrokenPipeError:
            pass
        code = proc.wait()
    print()
    if code != 0:
        raise SystemExit(f"ffmpeg failed (exit {code}):\n{log.read_text(errors='replace')[-2000:]}")
    return {"maxrate_kbps": maxrate, "bufsize_kbit": bufsize, "render_seconds": round(time.time() - t0, 1)}


def save_poster(frame: Image.Image, path: Path, max_bytes: int = POSTER_MAX_BYTES) -> tuple[int, int]:
    """Progressive JPEG under max_bytes: the highest quality that fits. -> (bytes, quality)"""
    import io

    data, quality = b"", 0
    for quality in (90, 88, 86, 84, 82, 80, 77, 74, 71, 68, 64, 60, 55, 50):
        buf = io.BytesIO()
        frame.save(buf, "JPEG", quality=quality, optimize=True, progressive=True, subsampling="4:2:0")
        data = buf.getvalue()
        if len(data) <= max_bytes:
            break
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data), quality


# =========================================================================== main

def load_style(path: str | None) -> tuple[dict, list[Path]]:
    style = dict(DEFAULT_STYLE)
    dirs: list[Path] = []
    if path:
        p = Path(path)
        with p.open(encoding="utf-8") as fh:
            user = json.load(fh)
        unknown = sorted(k for k in user if k not in DEFAULT_STYLE and not k.startswith("_"))
        if unknown:
            mc.warn(f"style keys ignored (not known): {', '.join(unknown)}")
        style.update({k: v for k, v in user.items() if k in DEFAULT_STYLE})
        dirs.append(p.resolve().parent)
    return style, dirs


def main() -> int:
    ap = argparse.ArgumentParser(description="Cinematic photo film (photos untouched, slow moves, dissolves, verse cards, music).")
    ap.add_argument("--photos", required=True, help="folder with the photos (jpg, jpeg, png, webp, heic)")
    ap.add_argument("--config", required=True, help="site config JSON (all card text comes from here)")
    ap.add_argument("--music", help="music file; trimmed/looped to the film, faded, loudness-normalised")
    ap.add_argument("--music-start", type=float, default=0.0, help="start this many seconds into the music")
    ap.add_argument("--out", help="output .mp4")
    ap.add_argument("--duration", type=float,
                    help="film length in seconds; the time per photo follows from it")
    ap.add_argument("--music-end", type=float,
                    help="place in the music (seconds) where the film should end, e.g. the last chord "
                         "of a verse; sets the film length (ignored when --duration is given)")
    ap.add_argument("--poster", help="poster JPEG (a still of one photo, 1080x1350, under 200 kB); "
                                     "default: poster.jpg next to --out")
    ap.add_argument("--poster-photo", help="file name of the poster photo (default: photos.hero from "
                                           "the config, else the first photo)")
    ap.add_argument("--preview", action="store_true", help="half resolution, 15 fps, fast encoder")
    ap.add_argument("--style", help="JSON file overriding keys of DEFAULT_STYLE")
    ap.add_argument("--max-mb", type=float, default=23.0, help="size budget in MB (10^6 bytes); hard limit 24")
    ap.add_argument("--no-grain", action="store_true")
    ap.add_argument("--no-vignette", action="store_true")
    ap.add_argument("--no-faces", action="store_true", help="do not use OpenCV face detection even if installed")
    ap.add_argument("--stills", help="folder: write PNG frames instead of encoding (see --at)")
    ap.add_argument("--at", help="for --stills: comma-separated times in seconds, or 'framing' for the first "
                                 "and last clear frame of every photo (default: every scene and dissolve)")
    ap.add_argument("--report", help="write the layout decisions and measurements to this JSON file")
    ap.add_argument("--seed", type=int, default=20, help="seed of the paper texture and grain")
    args = ap.parse_args()
    if not args.out and not args.stills:
        ap.error("give --out (film) or --stills (frames only)")
    if args.max_mb * 1e6 > HARD_LIMIT_BYTES:
        ap.error("--max-mb must not exceed 24")
    if not shutil.which("ffmpeg") and not args.stills:
        raise SystemExit("ffmpeg is not installed")

    t_start = time.time()
    style, style_dirs = load_style(args.style)
    if args.no_grain:
        style["grain"] = 0
    if args.no_vignette:
        style["vignette"] = 0
    config = mc.load_config(args.config)
    geom = Geometry(args.preview)
    fonts = Fonts(style, style_dirs)
    texts = film_texts(config, style)
    paper_rgb = mc.parse_hex(style["paper"])
    dissolve = float(style["dissolve_seconds"])

    files = mc.list_photos(args.photos, config)
    use_faces = not args.no_faces and mc.face_backend() != "none"
    settings = mc.photo_settings(args.photos, config, files)
    n = len(files)

    paper = make_paper(geom.w, geom.h, paper_rgb, geom.u, args.seed)
    vignettes = make_vignettes(geom.w, geom.h, style["vignette"], args.seed + 1)
    grain = make_grain(geom.w, geom.h, style["grain"], geom.u, args.seed + 2)
    cards = build_cards(geom, fonts, style, texts, paper, dissolve)

    # ---- length: explicit, from the music, or from the default time per photo
    cards_seconds = sum(c.pitch for c in cards.values())
    target = args.duration
    if target is None and args.music_end is not None:
        target = args.music_end - args.music_start + float(style["music_delay"])
    if target is not None and n:
        pitch = (target - cards_seconds) / n
        if pitch < style["photo_seconds_min"]:
            mc.warn(f"{target:.1f} s leaves {pitch:.2f} s per photo; using the minimum of "
                    f"{style['photo_seconds_min']} s (the film will be longer than asked)")
            pitch = float(style["photo_seconds_min"])
    else:
        pitch = min(style["photo_seconds_max"], style["photo_seconds"] + 0.15 * max(0, 12 - n))
    dissolve = min(dissolve, pitch * 0.4)
    print(f"{n} photo(s), {pitch:.2f} s each, {dissolve:.1f} s dissolves; "
          f"frame {geom.w}x{geom.h} @ {geom.fps} fps{' (preview)' if args.preview else ''}; "
          f"face detection: {'OpenCV Haar (frontal + profile)' if use_faces else 'off (top-biased anchor)'}")

    photo_scenes = []
    for i, path in enumerate(files):
        try:
            sc = build_photo_scene(path, len(photo_scenes), geom, style, pitch, vignettes, use_faces,
                                   settings.get(path.name, {}), paper)
        except Exception as exc:  # noqa: BLE001 - an unreadable photo must not stop the film
            mc.warn(f"skipped {path.name}: {exc}")
            continue
        photo_scenes.append(sc)
        inf = sc.info
        if inf["layout"] == "cover":
            detail = f"cover, {inf['cropped'] * 100:4.1f}% cropped"
        elif inf["layout"] == "paper":
            detail = f"whole photo on paper, {inf['shown'][0]}x{inf['shown'][1]} px"
        else:
            detail = f"whole photo over blur ({inf['would_crop'] * 100:.0f}% would be cropped)"
        note = f"  [{inf['note']}]" if inf.get("note") else ""
        soft = "  ENLARGED: may look soft (try fit: paper)" if inf["upscaled"] > style["max_upscale"] + 0.005 else ""
        print(f"  {len(photo_scenes):02d} {inf['file']:<28} {inf['size'][0]}x{inf['size'][1]:<5} "
              f"{detail:<44} motion {inf['motion']:<3} crop by {inf['crop_basis']}{note}{soft}")
    if not photo_scenes:
        mc.warn("no photos found: the film will contain the text cards only")

    half = math.ceil(len(photo_scenes) / 2)
    scenes = [cards["title"], cards["opening"], *photo_scenes[:half], cards["film"],
              *photo_scenes[half:], cards["ending"]]
    for prev, cur in zip(scenes, scenes[1:]):
        cur.xfade_in = 0.0 if (prev.kind == "card" and cur.kind == "card") else dissolve
        if cur.kind == "card" and prev.kind == "photo":
            cur.text_in = dissolve * 0.75          # the words appear on clear paper, not over the photo
        if prev.kind == "card" and prev.fade_out is None and (cur.kind == "photo" or not photo_scenes):
            prev.fade_out = (prev.pitch - 0.9, 0.85)   # ... and are gone before the next picture comes
    timeline = Timeline(scenes, geom.fps)
    duration = timeline.frames / geom.fps

    if fonts.missing:
        mc.warn("no font has a glyph for: " + " ".join(sorted(fonts.missing)) + "  (these would show as boxes)")
    else:
        print(f"glyph check: all {len(fonts.used)} distinct characters on the cards are covered by the fonts")
    card_margins = {}
    for name in ("title", "opening", "film", "ending"):
        m = cards[name].margins()
        card_margins[name] = [round(v) for v in m] if m else None
        free = f"free edge {min(m):.0f} px" if m else "empty"
        print(f"  card {name:<8} {free:<18} " + " / ".join(cards[name].lines))
        if m and min(m) < style["card_margin"] - 0.5:
            mc.warn(f"card {name}: the text comes within {min(m):.0f} px of the frame edge "
                    f"(card_margin is {style['card_margin']} px)")

    report = {"duration": duration, "frames": timeline.frames, "size": [geom.w, geom.h], "fps": geom.fps,
              "photo_seconds": pitch, "photos": [sc.info for sc in photo_scenes],
              "card_margins_px": card_margins,
              "scenes": [{"kind": sc.kind, "name": getattr(sc, "name", sc.info["file"] if sc.kind == "photo" else ""),
                          "start": round(s, 3), "end": round(e, 3)} for sc, s, e in timeline.entries]}

    if args.stills:
        outdir = Path(args.stills)
        outdir.mkdir(parents=True, exist_ok=True)
        if args.at == "framing":
            times = timeline.framing_stills()
        else:
            times = [float(x) for x in args.at.split(",")] if args.at else timeline.default_stills()
        rng = np.random.default_rng(args.seed + 7)
        for t in times:
            fi = int(clamp(round(t * geom.fps), 0, timeline.frames - 1))
            frame = apply_grain(timeline.frame(fi), grain, fi, rng)
            frame.save(outdir / f"still-{fi / geom.fps:06.2f}s.png")
        print(f"{len(times)} still(s) -> {outdir}   (film would be {duration:.1f} s)")
        if args.report:
            Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
        return 0

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="film-") as tmpname:
        tmp = Path(tmpname)
        audio, audio_info = None, None
        if args.music:
            music = Path(args.music)
            if not music.is_file():
                raise SystemExit(f"music not found: {music}")
            audio, audio_info = prepare_audio(music, duration, style, tmp, args.music_start)
            print(f"music: {audio_info['fit']}; {audio_info['source_lufs']:.1f} LUFS -> "
                  f"{audio_info['lufs']:.1f} LUFS, true peak {audio_info['true_peak']:.1f} dBTP "
                  f"({audio_info['normalisation']} gain)")
        else:
            mc.warn("no --music: the film will be silent")
        enc = encode(timeline, geom, grain, args.seed, audio, out, style, args.preview, args.max_mb,
                     tmp / "ffmpeg.log")

    # poster: one photo as it appears in the film, always at full size
    poster = Path(args.poster) if args.poster else out.with_name("poster.jpg")
    wanted = args.poster_photo or str(mc.cfg(config, "photos.hero", "") or "")
    shown = [sc.info["file"] for sc in photo_scenes]
    hit = mc.find_photo(wanted, [f for f in files if f.name in shown]) if wanted else None
    if wanted and hit is None:
        mc.warn(f"poster photo {wanted} is not in the film; using the first photo")
    poster_info = None
    if photo_scenes:
        idx = shown.index(hit.name) if hit else 0
        sc = photo_scenes[idx]
        if args.preview:
            g_full = Geometry(False)
            sc = build_photo_scene(next(f for f in files if f.name == shown[idx]), idx, g_full, style, pitch,
                                   make_vignettes(g_full.w, g_full.h, style["vignette"], args.seed + 1),
                                   use_faces, settings.get(shown[idx], {}),
                                   make_paper(g_full.w, g_full.h, paper_rgb, g_full.u, args.seed))
        frame = sc.render(sc.pitch * 0.5, sc.pitch + dissolve)
        size_p, quality = save_poster(frame, poster)
        poster_info = {"file": str(poster), "photo": shown[idx], "bytes": size_p, "quality": quality,
                       "size": list(frame.size)}
        if size_p > POSTER_MAX_BYTES:
            mc.warn(f"the poster is {size_p / 1000:.0f} kB, over {POSTER_MAX_BYTES // 1000} kB")
    else:
        mc.warn("no photo for the poster: none written")

    # verify what was written
    size = out.stat().st_size
    meta = probe_streams(out)
    v = next(s for s in meta["streams"] if s["codec_type"] == "video")
    a = next((s for s in meta["streams"] if s["codec_type"] == "audio"), None)
    atoms = mp4_atoms(out)
    faststart = "moov" in atoms and "mdat" in atoms and atoms.index("moov") < atoms.index("mdat")
    real = float(meta["format"]["duration"])
    print(f"\nfilm    {out}")
    print(f"  video   {v['codec_name']} {v.get('profile')} {v['pix_fmt']} {v['width']}x{v['height']} "
          f"{v['r_frame_rate']} fps, {real:.2f} s, {int(v.get('bit_rate', 0)) / 1000:.0f} kb/s "
          f"(cap {enc['maxrate_kbps']} kb/s, crf {style['crf'] + (5 if args.preview else 0)})")
    if a:
        print(f"  audio   {a['codec_name']} {a.get('profile', '')} {a['sample_rate']} Hz {a['channels']} ch "
              f"{int(a.get('bit_rate', 0)) / 1000:.0f} kb/s; {audio_info['lufs']:.1f} LUFS, "
              f"true peak {audio_info['true_peak']:.1f} dBTP")
    print(f"  size    {size / 1e6:.2f} MB ({size} bytes; budget {args.max_mb:g} MB, hard limit 24 MB)")
    print(f"  layout  moov before mdat (faststart): {'yes' if faststart else 'NO'}   atoms: {' '.join(atoms)}")
    if poster_info:
        print(f"  poster  {poster} ({poster_info['size'][0]}x{poster_info['size'][1]}, photo {poster_info['photo']}, "
              f"{poster_info['bytes'] / 1000:.0f} kB, JPEG quality {poster_info['quality']})")
    print(f"  time    render+encode {enc['render_seconds']:.0f} s, total {time.time() - t_start:.0f} s")
    report.update({"file": str(out), "bytes": size, "faststart": faststart, "audio": audio_info,
                   "poster": poster_info,
                   "encode": enc, "video": {k: v.get(k) for k in ("codec_name", "profile", "pix_fmt", "width",
                                                                 "height", "r_frame_rate", "bit_rate")}})
    if args.report:
        Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    if size >= HARD_LIMIT_BYTES:
        print(f"ERROR: the film is {size / 1e6:.2f} MB, over the 24 MB limit. Re-run with a lower --max-mb.",
              file=sys.stderr)
        return 2
    if not faststart:
        print("ERROR: the moov atom is not at the start of the file.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
