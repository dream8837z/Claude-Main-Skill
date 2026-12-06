# Mobile wedding invitation

A single-page mobile invitation (letterpress-on-cotton-paper look) with background music,
a photo film, a gallery, a location sketch, and a private page where the couple enter
their own bank account numbers. Hosted on Cloudflare Pages (static files + two small
Pages Functions + one KV namespace).

Personal content is never committed. Names, venue, photos, the map and the Pages project
name live in git-ignored places: `private/`, `wrangler.toml`, `dist/`.

## Layout

| Path | What it is |
| --- | --- |
| `src/` | Page templates, styles and scripts (no personal text) |
| `functions/api/`, `server/` | `GET /api/info` (guests) and `GET/PUT /api/admin` (owner key required) |
| `tools/build.mjs` | Renders `dist/` from the site config; runs the three tools below |
| `tools/build_fonts.py` | Subsets the four font families to the page's own text (plus the common Hangul syllables, in a file fetched only when needed) |
| `tools/make_og.mjs`, `src/og.html` | The 800x400 link-preview card (hero photo and names), drawn locally with a headless Chromium |
| `tools/make_hymn.py` | Orchestral render of a four-part hymn score (`tools/scores/`) |
| `tools/deploy_kv.mjs`, `server/worker.mjs` | Publishes `dist/` (files kept in the KV namespace, served by one worker with the API) |
| `tools/make_print.mjs` | Printed two-panel folded card (PDF and 600 dpi JPEG) from the same config |
| `tools/audio_master.py` | Brings any music file to one loudness |
| `tools/make_map.py` | Location sketch (SVG) from an OpenStreetMap extract; the build shows `private/map.svg` |
| `tools/process_photos.py`, `tools/make_video.py` | Gallery images and the photo film |
| `assets/audio/` | The background-music choices |
| `site.config.example.json`, `wrangler.example.toml` | Copy to `private/site.config.json` and `wrangler.toml` |

## Everyday commands

```bash
python3 tools/fetch_fonts.py          # once: download the open-licence fonts into .cache/
npm install                           # once
npm run build                         # private/site.config.json -> dist/
npm run dev                           # local preview on http://127.0.0.1:8788
npm test                              # API unit tests
npm run test:e2e                      # guest page in a phone-sized browser (starts its own preview)
BASE_URL=http://127.0.0.1:8788 node tests/admin.e2e.mjs   # owner page, against a running preview
npm run deploy                        # build and publish to Cloudflare Pages
```

## Photos and the film

Put the photos in `private/photos/` (jpg, png, webp or heic), then:

```bash
python3 tools/make_video.py --photos private/photos --config private/site.config.json \
  --music assets/audio/hymn-604.mp3 --music-end 60 \
  --out private/video/invitation.mp4 --poster private/video/poster.jpg
npm run deploy
```

A part without content is left out of the page: no film file, no film section; no photos, no
gallery; no saved account numbers, no gift section.

Photos are used exactly as they are (crop, slow zoom and dissolves only) and are processed on
this machine; nothing is uploaded to an image service. Every word on the cards (names, date,
church, verses) is read from the site config.

Film: title card with olive branches, opening verse, the photos with the `verses.film` card
half-way, ending card with the date, the church and the closing verse. Output is 1080x1350,
30 fps, H.264 + AAC with faststart, about -16 LUFS, kept under 23 MB. The poster is a still of
the `photos.hero` photo (or `--poster-photo NAME`), under 200 kB.

| Option | What it does |
| --- | --- |
| `--music-end S` | The film ends at second `S` of the music (the hymn's first verse closes at 60, the second at 105.3); the time per photo follows from it |
| `--duration S` | Sets the film length directly instead |
| `--preview` | Half size, 15 fps, fast: for a quick look |
| `--stills DIR` | Writes PNG frames instead of a film; `--at 3,12.5` picks the times, `--at framing` gives the first and last clear frame of every photo |
| `--style FILE` | JSON overriding any key of `DEFAULT_STYLE` in the tool (type sizes, colours, timing) |
| `--report FILE` | Layout decisions and measurements as JSON |

Framing. A crop keeps every face the detector finds, starts from the top of a tall photo and
never moves far down from there, so a head the detector missed is not cut off. Check with
`--stills DIR --at framing`. Where that is not enough, name the point the crop must keep
(x then y, 0 to 1 from the top-left corner), either in `private/photos/focus.json` or in the
config:

```json
"photos": {
  "focus":     { "IMG_0001.jpg": [0.5, 0.2] },
  "overrides": { "IMG_0002.jpg": { "fit": "paper" } }
}
```

`fit` is `cover` (fill the frame), `contain` (whole photo over a blurred copy of itself) or
`paper` (whole photo, smaller, mounted on the paper background). A photo too small to fill
the frame without being enlarged is mounted on the paper automatically; use `"fit": "paper"`
for any other picture that looks soft when it fills the frame.

## The owner's page

`/admin#k=<key>` opens the entry page. The key is a long random string; only its SHA-256 hash is
stored on the server as the Pages secret `ADMIN_KEY_HASH`. Account numbers, contacts and the
music choice are saved to the KV namespace bound as `INVITE_KV`, and guests only ever receive
the rows marked as visible.

## Credits

- Hymn tune O PERFECT LOVE, Joseph Barnby (1838-1896), public domain; arrangement rendered with
  FluidSynth and the MuseScore General soundfont (MIT licence).
- Map data (c) OpenStreetMap contributors, ODbL.
- Fonts: Noto Serif KR, Noto Sans KR, Gowun Batang, Cormorant Garamond, EB Garamond (SIL Open Font License).
