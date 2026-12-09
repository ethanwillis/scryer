## Description

Single-file Scroll examples for Scryer's landing page. The page reads these files directly for the editable source, example links and previews. It never runs them in the visitor's browser. Edit a source, choose a format, and generate links to see a new render.

## Contents

- `card.scroll` — **Tide lines**, a static SVG print. An inline script calculates each point of twenty polylines. Its PNG is a capture of the drawing, not the SVG source.
- `greeting.scroll` — **Greeting desk**, a silent 2.5-second interaction. The `scryer` block declares `person`, fills `#name` at 500 ms, clicks `#greet` at 1000 ms, and selects the post-click state at 1500 ms as its poster. Use the GIF in a Markdown README or the MP4 in a video player.
  The same source is the reviewed [live app](../docs/README.md#publish-and-run-the-reviewed-live-app). There, the visitor chooses the name and presses the button; the timeline is used only for the recorded preview.
- `greeting.gif` — output of the real GIF endpoint for `greeting.scroll`, displayed in the [usage guide](../docs/README.md#script-a-readme-explainer). Not served by the renderer.
- `knowscam-preview.scroll` — **KnowScam — Robot or human?**, an illustrative result card. The timeline reveals a centered “Unverified” result and selects it as the poster. No microphone measurement is made.
- `family-feud.scroll` — the five-round playground board for **The Kamas** and **The Nakamuras**. The worker supplies its reviewed microlang without network access. PNG, GIF and MP4 render a board; the separate interactive share lets viewers guess, reveal answers, take strikes and award points.

Use `input NAME TEXT` for literal bindings and `{NAME}` in `fill` or `caption`. Actions run in order at their `at` time, in milliseconds on the 100 ms frame grid. A caption persists until the next `caption`; a bare `caption` clears it. To try a different greeting, edit `input person Ada` and regenerate.
