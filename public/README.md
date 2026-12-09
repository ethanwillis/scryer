## Description

First-party static assets for Scryer's public pages. `../site.mjs` publishes only the named files below `/assets/`; no CDN, directory serving, build step or browser-side Scroll compiler is needed. The separate share page has all its Open Graph data in the initial HTML and does not need JavaScript.

## Contents

- `links.mjs` — `buildLinks(origin, {source} | {url}, format)` takes literal input. `media` and `snippet` embed the original format, `share` is the preview-page URL, and `poster`/`socialPoster` are the original and size-limited stills. Animated cards use `stream` (MP4), `player` (frameable native video) and `oembed` (JSON discovery). `localPath()` derives a same-origin request target; `escapeHtml()` is separate from form/query encoding.
- `studio.mjs` — input modes, example editing, copy and download controls, and real media previews. The share action waits for the poster and, for motion, its MP4 stream. GIF previews can switch to the still; reduced-motion users start with that still.
- Studio’s **Share on X** section reads the enabled, reviewed app list. Select a game or paste its exact source or Scroll Playground URL to enable **Copy interactive X link**. An edit clears the match; the media generator still works for unpublished sources.
- `site.css` — responsive layout, focus indicators and shared styles for the studio and share pages. No remote fonts or automatic interface animation.
