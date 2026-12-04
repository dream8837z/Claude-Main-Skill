#!/usr/bin/env python3
"""Draw the invitation's location sketch (an SVG) from OpenStreetMap data.

Roads, buildings and water come from an OpenStreetMap extract (the JSON returned by
api.openstreetmap.org/api/0.6/map.json for a small bounding box). Everything specific to a
venue - where to centre the map, the walking route, the labels - lives in a small spec file
kept outside the repository (private/map.spec.json). Text is converted to outlines, so the
SVG looks the same on every phone and needs no web font.

Usage:
  python3 tools/make_map.py --spec private/map.spec.json --out private/map.svg

Spec (JSON):
  osm          path of the OSM extract, relative to the spec file
  center       [lat, lon] of the middle of the map
  widthMeters  ground distance shown across the map's width
  size         [width, height] of the SVG canvas (default [800, 1000])
  venueWay     id of the venue's building outline in the extract (drawn solid, with a cross)
  route        [[lat, lon], ...] walking route, drawn as a dotted line
  exit         { "at": [lat, lon], "number": "2" }  station exit badge (optional)
  labels       [{ "text", "at": [lat, lon], "size", "font": "kr"|"kr-bold"|"caps"|"italic",
                  "rotate": degrees, "anchor": "start"|"middle"|"end", "color": "ink"|"ink2"|...,
                  "dx", "dy", "tracking", "halo": true|false }]
  arrows       [{ "at": [lat, lon], "rotate": degrees, "color" }]  small direction arrows
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
FONT_DIR = ROOT / ".cache" / "fonts"
FONTS = {
    "kr": FONT_DIR / "nanummyeongjo" / "NanumMyeongjo-Regular.ttf",
    "kr-bold": FONT_DIR / "nanummyeongjo" / "NanumMyeongjo-Bold.ttf",
    "caps": FONT_DIR / "ebgaramond" / "EBGaramond[wght].ttf",
    "italic": FONT_DIR / "cormorantgaramond" / "CormorantGaramond-Italic[wght].ttf",
}
COLOR = {
    "ground": "#EFE9DA",
    "block": "#E3DBC8",
    "road": "#FBF8F0",
    "casing": "#CDC4AE",
    "water": "#BFCBB9",
    "ink": "#27322A",
    "ink2": "#55604A",
    "sage": "#8E997C",
    "gilt": "#A98B57",
    "umber": "#85592F",
    "forest": "#2B382E",
    "paper": "#F3EEE2",
}
# drawn width in metres (a little narrower than life so the sketch stays airy)
ROAD_WIDTH = {
    "primary": 24, "primary_link": 10, "secondary": 17, "secondary_link": 8,
    "tertiary": 10, "tertiary_link": 6, "residential": 5.5, "unclassified": 5.5,
    "pedestrian": 4, "service": 3,
}
ROAD_ORDER = ["service", "pedestrian", "residential", "unclassified", "tertiary_link", "tertiary",
              "secondary_link", "primary_link", "secondary", "primary"]


class Face:
    def __init__(self, path: Path) -> None:
        if not path.exists():
            raise SystemExit(f"font missing: {path} (run python3 tools/fetch_fonts.py)")
        self.font = TTFont(str(path))
        self.glyphs = self.font.getGlyphSet()
        self.cmap = self.font.getBestCmap()
        self.upm = self.font["head"].unitsPerEm

    def outline(self, text: str, size: float, tracking: float = 0.0) -> tuple[str, float]:
        """SVG path data for `text` with its baseline at y=0 starting at x=0, and its width."""
        scale = size / self.upm
        x = 0.0
        parts = []
        for char in text:
            name = self.cmap.get(ord(char))
            if name is None:
                raise SystemExit(f"the font has no glyph for {char!r}")
            pen = SVGPathPen(self.glyphs, ntos=lambda value: f"{value:.1f}")
            self.glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, 0)))
            commands = pen.getCommands()
            if commands:
                parts.append(commands)
            x += self.glyphs[name].width * scale + tracking * size
        return " ".join(parts), x - tracking * size


class Sketch:
    def __init__(self, spec: dict, base: Path) -> None:
        self.spec = spec
        data = json.loads((base / spec["osm"]).read_text(encoding="utf-8"))
        self.nodes = {e["id"]: (e["lat"], e["lon"]) for e in data["elements"] if e["type"] == "node"}
        self.ways = [e for e in data["elements"] if e["type"] == "way"]
        self.width, self.height = spec.get("size", [800, 1000])
        self.lat0, self.lon0 = spec["center"]
        self.scale = self.width / float(spec["widthMeters"])            # px per metre
        self.faces: dict[str, Face] = {}
        self.out: list[str] = []

    # -- geometry ------------------------------------------------------------------
    def xy(self, lat: float, lon: float) -> tuple[float, float]:
        east = math.radians(lon - self.lon0) * 6371008.8 * math.cos(math.radians(self.lat0))
        north = math.radians(lat - self.lat0) * 6371008.8
        return self.width / 2 + east * self.scale, self.height / 2 - north * self.scale

    def points(self, way: dict) -> list[tuple[float, float]]:
        return [self.xy(*self.nodes[n]) for n in way.get("nodes", []) if n in self.nodes]

    def visible(self, pts: list[tuple[float, float]], margin: float = 60) -> bool:
        return any(-margin <= x <= self.width + margin and -margin <= y <= self.height + margin for x, y in pts)

    @staticmethod
    def d(pts: list[tuple[float, float]], close: bool = False) -> str:
        text = "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts)
        return text + (" Z" if close else "")

    def face(self, key: str) -> Face:
        if key not in self.faces:
            self.faces[key] = Face(FONTS[key])
        return self.faces[key]

    # -- layers --------------------------------------------------------------------
    def draw(self) -> str:
        w, h = self.width, self.height
        add = self.out.append
        add(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" role="img" aria-label="{self.spec.get("alt", "location sketch")}">')
        add('<defs>'
            f'<clipPath id="c"><rect width="{w}" height="{h}" rx="4"/></clipPath>'
            '<radialGradient id="v" cx="50%" cy="50%" r="72%">'
            f'<stop offset="62%" stop-color="{COLOR["ground"]}" stop-opacity="0"/>'
            f'<stop offset="100%" stop-color="{COLOR["ground"]}" stop-opacity="0.94"/></radialGradient></defs>')
        add('<g clip-path="url(#c)">')
        add(f'<rect width="{w}" height="{h}" fill="{COLOR["ground"]}"/>')

        venue_way = self.spec.get("venueWay")
        blocks = []
        for way in self.ways:
            if "building" in way.get("tags", {}) and way.get("id") != venue_way:
                pts = self.points(way)
                if len(pts) > 2 and self.visible(pts):
                    blocks.append(self.d(pts, close=True))
        if blocks:
            add(f'<path d="{" ".join(blocks)}" fill="{COLOR["block"]}"/>')

        for way in self.ways:
            if way.get("tags", {}).get("waterway"):
                pts = self.points(way)
                if len(pts) > 1 and self.visible(pts, 400):
                    add(f'<path d="{self.d(pts)}" fill="none" stroke="{COLOR["water"]}" stroke-width="{9 * self.scale:.1f}" '
                        'stroke-linecap="round" stroke-linejoin="round"/>')

        roads: dict[str, list[str]] = {}
        for way in self.ways:
            kind = way.get("tags", {}).get("highway")
            if kind in ROAD_WIDTH:
                pts = self.points(way)
                if len(pts) > 1 and self.visible(pts, 200):
                    roads.setdefault(kind, []).append(self.d(pts))
        for stroke, extra in ((COLOR["casing"], 2.6), (COLOR["road"], 0.0)):
            for kind in ROAD_ORDER:
                if kind in roads:
                    width = ROAD_WIDTH[kind] * self.scale + extra
                    add(f'<path d="{" ".join(roads[kind])}" fill="none" stroke="{stroke}" stroke-width="{width:.1f}" '
                        'stroke-linecap="round" stroke-linejoin="round"/>')

        add(f'<rect width="{w}" height="{h}" fill="url(#v)"/>')

        route = [self.xy(*p) for p in self.spec.get("route", [])]
        if len(route) > 1:
            add(f'<path d="{self.d(route)}" fill="none" stroke="{COLOR["gilt"]}" stroke-width="7" stroke-linecap="round" '
                'stroke-linejoin="round" stroke-dasharray="0.1 15"/>')

        if venue_way:
            way = next((w_ for w_ in self.ways if w_.get("id") == venue_way), None)
            if way is None:
                raise SystemExit(f"way {venue_way} is not in the extract")
            pts = self.points(way)
            cx = sum(x for x, _ in pts[:-1]) / (len(pts) - 1)
            cy = sum(y for _, y in pts[:-1]) / (len(pts) - 1)
            add(f'<path d="{self.d(pts, close=True)}" fill="{COLOR["forest"]}" stroke="{COLOR["forest"]}" stroke-width="5" stroke-linejoin="round"/>')
            add(f'<path d="M{cx:.1f} {cy - 24:.1f}V{cy + 26:.1f}M{cx - 15:.1f} {cy - 8:.1f}H{cx + 15:.1f}" fill="none" '
                f'stroke="{COLOR["paper"]}" stroke-width="4.5" stroke-linecap="round"/>')

        exit_spec = self.spec.get("exit")
        if exit_spec:
            x, y = self.xy(*exit_spec["at"])
            add(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="19" fill="{COLOR["paper"]}" stroke="{COLOR["forest"]}" stroke-width="3"/>')
            path, width = self.face("caps").outline(str(exit_spec.get("number", "")), 27)
            add(f'<path d="{path}" transform="translate({x - width / 2:.1f} {y + 9:.1f})" fill="{COLOR["forest"]}"/>')

        for arrow in self.spec.get("arrows", []):
            x, y = self.xy(*arrow["at"])
            color = COLOR.get(arrow.get("color", "ink2"), arrow.get("color", COLOR["ink2"]))
            add(f'<path d="M0 -20V18M-9 7L0 19L9 7" transform="translate({x:.1f} {y:.1f}) rotate({arrow.get("rotate", 0)})" fill="none" '
                f'stroke="{color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>')

        for label in self.spec.get("labels", []):
            self.label(label)

        # compass
        nx, ny = w - 58, 70
        add(f'<path d="M{nx} {ny + 26}V{ny - 22}M{nx - 8} {ny - 11}L{nx} {ny - 24}L{nx + 8} {ny - 11}" fill="none" stroke="{COLOR["ink2"]}" '
            'stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>')
        path, width = self.face("caps").outline("N", 24)
        add(f'<path d="{path}" transform="translate({nx - width / 2:.1f} {ny + 54})" fill="{COLOR["ink2"]}"/>')

        add('</g></svg>')
        return "\n".join(self.out) + "\n"

    def label(self, label: dict) -> None:
        x, y = self.xy(*label["at"])
        x += label.get("dx", 0)
        y += label.get("dy", 0)
        size = label.get("size", 28)
        path, width = self.face(label.get("font", "kr")).outline(label["text"], size, label.get("tracking", 0.0))
        shift = {"start": 0.0, "middle": -width / 2, "end": -width}[label.get("anchor", "middle")]
        color = COLOR.get(label.get("color", "ink"), label.get("color", COLOR["ink"]))
        transform = f'translate({x:.1f} {y:.1f}) rotate({label.get("rotate", 0)}) translate({shift:.1f} {size * 0.36:.1f})'
        if label.get("halo", True):
            self.out.append(f'<path d="{path}" transform="{transform}" fill="none" stroke="{COLOR["ground"]}" stroke-width="{max(5, size * 0.3):.1f}" '
                            'stroke-linejoin="round" stroke-opacity="0.92"/>')
        self.out.append(f'<path d="{path}" transform="{transform}" fill="{color}"/>')


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--spec", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    spec = json.loads(args.spec.read_text(encoding="utf-8"))
    svg = Sketch(spec, args.spec.parent).draw()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(svg, encoding="utf-8")
    print(f"wrote {args.out} ({len(svg) / 1024:.0f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
