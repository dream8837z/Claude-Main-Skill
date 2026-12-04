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
| `tools/build.mjs` | Renders `dist/` from the site config, subsets fonts, makes the link-preview image |
| `tools/make_hymn.py` | Orchestral render of a four-part hymn score (`tools/scores/`) |
| `tools/audio_master.py` | Brings any music file to one loudness |
| `tools/make_map.py` | Location sketch (SVG) from an OpenStreetMap extract |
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
npm run test:e2e                      # browser checks against the local preview
npm run deploy                        # build and publish to Cloudflare Pages
```

## Photos and the film

Put the photos in `private/photos/` (jpg, png, webp or heic), then:

```bash
python3 tools/make_video.py --photos private/photos --config private/site.config.json \
  --music assets/audio/hymn-604.mp3 --out private/video/invitation.mp4 --poster private/video/poster.jpg
npm run deploy
```

Photos are used exactly as they are (crop, slow zoom and dissolves only) and are processed on
this machine; nothing is uploaded to an image service.

## The owner's page

`/admin#k=<key>` opens the entry page. The key is a long random string; only its SHA-256 hash is
stored on the server as the Pages secret `ADMIN_KEY_HASH`. Account numbers, contacts and the
music choice are saved to the KV namespace bound as `INVITE_KV`, and guests only ever receive
the rows marked as visible.

## Credits

- Hymn tune O PERFECT LOVE, Joseph Barnby (1838-1896), public domain; arrangement rendered with
  FluidSynth and the MuseScore General soundfont (MIT licence).
- Map data (c) OpenStreetMap contributors, ODbL.
- Fonts: Nanum Myeongjo, Noto Serif KR, Cormorant Garamond, EB Garamond (SIL Open Font License).
