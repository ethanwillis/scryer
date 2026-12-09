# Scryer

## Description

Scryer turns a single self-contained [Scroll](https://github.com/breck7/scroll) program into a PNG, a looping GIF, or a silent H.264 video. For Discord, Facebook, Telegram, WhatsApp, Slack, Messages or X, choose **Copy link with preview** and paste the bare link into the post. Choose **Copy direct media URL** when an image tag, video player or Markdown embed needs the media bytes. The rendered program is never served as an interactive page on Scryer's origin.

**Greeting desk** and **Family Feud** can also be shared as operator-published live apps. The viewer chooses **Run app** and operates the compiled Scroll program on a separate sandboxed site. A media share is a recording; an interactive X link offers the playable app.

## Run locally

From the repository root, run **`./start.sh`**, then open **http://127.0.0.1:8787/**. Install [Lima 2.2 or later](https://lima-vm.io/docs/installation/) first (`brew install lima` on macOS; QEMU/KVM required on Linux). No host Node, Docker daemon or `sudo` is needed to serve or render. The first start downloads Debian and the worker dependencies and builds both images; later starts reuse the VM disk and Docker cache under `~/.scryer-lima/`.

```sh
./start.sh              # Start the site and renderer; leave them running on loopback
./start.sh studio       # Prepare the same renderer for the integrated HTTPS Studio (see below)
./start.sh test         # Fast unit suite on the host (Node 24+, npm and Git; no VM)
./start.sh integration  # Exercise the real renderer, isolation, browser and Markdown embeds
./start.sh live         # Test both upstream KnowScam links; needs internet
./start.sh stop         # Shut down the VM and release memory; keep caches
```

Rerun `./start.sh` after editing source to copy the changes and restart the services. The guest does not mount your checkout or home directory. Use an idle VM for `integration`; don’t submit other renders while the test inspects worker jobs.

Try the running API:

```sh
curl -fG --data-urlencode 'source=# Hello Scryer' \
  http://127.0.0.1:8787/media/render.png -o hello.png
curl -fG --data-urlencode 'source@examples/greeting.scroll' \
  http://127.0.0.1:8787/media/render.gif -o greeting.gif
curl -fG --data-urlencode 'url=https://github.com/ethanwillis/KNOWSCAM/blob/main/readme.scroll' \
  http://127.0.0.1:8787/view/png
```

`GET` or `HEAD /media/render.{png,gif,mp4}` returns the original media in the named format. Share `/view/gif` or `/view/mp4` for motion: each offers an X Player Card, an Open Graph H.264 video, and oEmbed video discovery. `/view/player` is the frameable, script-free video player; `/view/oembed` describes it. `/view/png` is intentionally a still-image card. All three retain the program title and the same 1200 × 630 fallback poster (`/media/poster.png`, under 600,000 bytes).

The studio prepares the video and poster before enabling **Copy link with preview** for animated formats. Some clients play the clip inline; others show a play button, a cached still, or no preview. For a native media post on X or another image-only unfurler, choose **Download GIF to upload** or **Download MP4 to upload** and attach the file. Autoplay is still the viewer’s choice. Use the direct GIF for Markdown or an image tag, or the MP4 for a video element. Old PNG links remain stills.

Pass **one** outer form-encoded `source` or `url` field. Use `URLSearchParams` or `curl --data-urlencode`: `%2B` represents a plus, `+` represents a space. For a link exceeding the 8 KiB request-target limit, use a public source URI. For a direct download only, `curl -f --data-urlencode 'source@file.scroll' http://127.0.0.1:8787/media/render.mp4 -o demo.mp4` submits a form POST. MP4 supports byte ranges.

**Scroll playground links:** paste the entire `https://try.scroll.surf/#…` into the Studio’s URL field, including the `#` and everything after it. For the API, pass the entire URL as `--data-urlencode "url=$PLAYGROUND_URL"` so the fragment reaches Scryer. The source is decoded locally; the playground is not fetched. The exact import `https://scroll.surf/microlangs/familyFeud.parsers` selects the bundled Family Feud grammar in the isolated worker, including for edited questions and teams. Other remote parser imports are not enabled. New boards can be rendered and shared as media; only reviewed, published revisions have interactive links.

A remote input must be a public HTTPS UTF-8 document. Raw text, a GitHub blob's Raw link, and an HTML page with exactly one `pre > code.language-scroll` are supported. The network resolver does not clone repositories. Render jobs do not fetch siblings, external media, or live application data, nor do they get a microphone. KnowScam's UI is renderable; its acoustic test cannot run. Mutable branch refs are re-fetched after the short cache expires; use a commit permalink when the source should be fixed. An embed is public: do not include secrets in code or URLs. GitHub and other embedders can cache previews independently.

## Script a README explainer

Add a top-level `scryer` block to the same Scroll program. Times are milliseconds on a 100 ms frame grid. Actions at one time run in order, then the frame is captured. `input` binds literal text, not an expression; fills and clicks target a single app element by ID. Captions are plain text; bare `caption` clears them. The poster is a replay through its timestamp, including earlier inputs. Without a timeline the program is recorded on load for three seconds with the first frame as poster. See [the complete greeting app](../examples/greeting.scroll).

Choose a `poster` timestamp **after** the important change, such as the first frame showing a result. Keep that result near the center and large enough to read as a thumbnail. Telegram lets the sender choose the media size and, when posting several links, which one to preview. If Facebook has an older card cached, use the [Sharing Debugger](https://developers.facebook.com/tools/debug/) with the **share page URL**, not the PNG.

```scroll
scryer
 input person Ada
 duration 2500
 poster 1500
 at 0
  caption Enter a name.
 at 500
  fill #name {person}
 at 1000
  click #greet
  caption The app greets {person}.
```

![Greeting desk replay: Scryer fills Ada, clicks Say hello, and changes the caption.](../examples/greeting.gif)

This checked-in GIF was rendered from `examples/greeting.scroll` so the demonstration also plays in an offline README. The website and API render the submitted source; neither uses this file as a fallback.

Use `[![App demonstration](MEDIA_GIF_URL)](SHARE_URL)` in a README, or `<video controls playsinline poster="MEDIA_PNG_URL" src="MEDIA_MP4_URL"></video>` in a web app. The link builder generates actual absolute URLs. Publish behind HTTPS before sharing: a crawler cannot reach your loopback server.

## Publish and run the reviewed live app

Use Node 24+ with the locked dependencies installed. The operator publisher needs a private connection to the installed compiler broker (`SCRYER_SOCKET`), not Docker access. The read-only live services need the publication store, not the broker. The reviewed programs are `examples/greeting.scroll` and `examples/family-feud.scroll`. Changed source or compiler output requires review before interactive publication.

```sh
store="$HOME/.local/share/scryer/live"
mkdir -p "$(dirname "$store")"
revision=$(node live-publish.mjs publish "$store" family-feud)
node live-preview.mjs "$store" "$revision" /path/to/local-cert.pem /path/to/local-key.pem --studio
```

For an integrated local Studio, first run `./start.sh studio`. This installs the renderer and operator CLI in the local Lima VM with the correct HTTPS origin. To publish and copy the bundle **without forwarding the broker socket**, use the following instead of the workstation `publish` command. Export to a new directory so an existing revision’s state is never overwritten.

```sh
guest() { LIMA_HOME="$HOME/.scryer-lima" limactl --tty=false shell --workdir=/opt/scryer scryer "$@"; }
remote_store=$(guest sudo -n -u scryer-api mktemp -d /tmp/scryer-live.XXXXXXXX)
revision=$(guest sudo -n -u scryer-api sh -ec 'exec /var/lib/scryer-local/node-v24.21.0-linux-*/bin/node live-publish.mjs publish "$1" family-feud' sh "$remote_store")
store=$(mktemp -d "$HOME/scryer-live.XXXXXXXX")
guest sudo -n -u scryer-api tar -C "$remote_store" -cf - . | tar -C "$store" -xf -
node live-preview.mjs "$store" "$revision" /path/to/local-cert.pem /path/to/local-key.pem --studio
```

`live-preview.mjs` listens only on `127.0.0.1:9443`. Supply a locally trusted TLS certificate for **both** `scryer.localhost` and `scroll-runtime.localhost`. With `--studio`, open **https://scryer.localhost:9443/** for the link builder and all render formats; only the web hostname proxies the VM’s HTTP interface. Without that flag, the launcher serves just the immutable live pages. To advertise several reviewed programs, pass their revision IDs separated by commas. If configuring local DNS manually, map both names to 127.0.0.1. The launcher does not install a CA, change public DNS, or contact X.

For a self-signed workstation certificate, an alternative to changing system trust is to trust only that certificate’s public key in a temporary Chrome profile. On macOS, with `cert` set to the preview certificate path:

```sh
pin=$(openssl x509 -in "$cert" -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
open -na 'Google Chrome' --args --user-data-dir="$(mktemp -d)" \
  --ignore-certificate-errors-spki-list="$pin" "https://scryer.localhost:9443/"
```

| URL | What the viewer gets |
|---|---|
| `/app/REVISION` on the share site | Static share page with a recorded video, small poster and **Open live app** |
| `/app/REVISION/x` on the share site | **Copy interactive X link**. Offers a 480 × 480 HTML player; keeps the poster and a link to the recording. Available only for the selected revision. |
| `/embed/app/REVISION` on the share site | Trusted wrapper, standalone or in an HTTPS frame. The app is not loaded until **Run app**. |
| `/program/REVISION` on the runtime site | Reviewed compiled program only; opaque sandbox even if opened directly |

Use `node live-publish.mjs disable "$store" "$revision"` to withdraw a revision, or `enable` to restore it. New requests to a disabled revision must not serve the program; bytes already running in another browser cannot be recalled. The legacy `/view/player` and media render endpoints are unchanged. Live revisions are public examples, not a way to publish secrets, private data or arbitrary user code.

**Interactive X share.** Use **Copy interactive X link** in the main Studio for a reviewed publication, or open `/app/REVISION/x` directly. The copied URL ends in `/x`; it is neither the iframe URL nor an MP4. It has a separate canonical URL and server-rendered `twitter:card=player`, `twitter:player` pointing to `/embed/app/REVISION`, a 480 × 480 player and no MP4 stream tag. The ordinary `/app/REVISION` still requests a recorded-video card. A crawler and a person receive the same page; **Open live app** works independently of inline placement.

The [Everyone Below post](https://x.com/jsnnsa/status/2129652093199745048) has a [480 × 480 HTML player in X’s card record](https://cdn.syndication.twimg.com/tweet-result?id=2129652093199745048&lang=en&token=1). This verifies that post, not Scryer’s eligibility. Public readers default to video-only: set `LIVE_X_CARD_REVISIONS` **only on the web reader** to a comma-separated list of up to 16 exact revision IDs for an authorized trial. The Studio reads the same-origin `/app/interactive` catalog; withdrawn, missing and unselected apps are not listed. X cannot fetch `.localhost`. To block executable content in previously cached cards, disable the revision itself.

## Isolated Linux worker

Use a dedicated Linux host/VM with Docker Engine, cgroup v2, `runsc`, unprivileged Chromium user namespaces and no sensitive workloads. Do not mount a Docker socket into the public service. See [worker configuration](../worker/README.md). At build time (network required):

```sh
npm ci
docker build -f worker/Dockerfile --target compile -t scryer-compile:0.1.0 .
docker build -f worker/Dockerfile --target capture -t scryer-capture:0.1.0 .
```

Run `npm run broker` as a dedicated account with access to Docker. Pre-create `/run/scryer` owned by that account and an IPC group shared with the web user, mode `2710`. On the same machine run `npm start` as the web user **without** Docker access. Both processes use `SCRYER_SOCKET` (default `/run/scryer/broker.sock`). `PORT` defaults to 8787; the HTTP listener is loopback-only. Set `PUBLIC_ORIGIN=https://your-public-host` when terminating TLS at a reverse proxy; use a proxy timeout long enough for a cold render. Neither the raw route nor the broker deploys or exposes Scryer automatically.

Set `TWITTER_SITE` to the publisher’s actual `@handle` to attribute X Player Cards. Serve the share page, player, poster and stream over public HTTPS. Allow third-party framing of **only** the media-only `/view/player`; a reverse proxy that adds a global `X-Frame-Options: DENY` or `frame-ancestors 'none'` to that route prevents embedded playback.

Build-time Scroll code runs in a disposable networkless gVisor container. Rendering takes place in a separate disposable container with a fresh Chromium process, an opaque-origin app frame, explicit browser capabilities and fixed encoder arguments. Each stage has resource, time, and output limits. The broker does not fall back to running Scroll, browsers or subprocesses on the API host.

## Verification

- `npm test`: offline source admission, web interface, cache, grammar and worker policy checks.
- On a configured worker: run the broker and service. Install `cmark` for the README viewer check and install the test client's browser with `npx playwright-core install --with-deps chromium`. Run `npm run test:integration` under a non-root verifier account with socket and (for test inspection) Docker access. This is **not** the public API account.
- `npm run test:live`: also requires internet access for the public source resolver; exercises the proposal's raw/blob URLs. A known upstream outage is distinct from a successful live check.

## Contents

`server.mjs`, `source.mjs`, `network.mjs`, `cache.mjs` and `broker-client.mjs` implement the public service. `social-poster.mjs` prepares the card image without changing direct media. `site.mjs`, `public/` and `examples/` supply the website. `timeline.mjs`, `broker.mjs` and `worker/` supply the authoring language and isolated execution. `test/` contains behavioral verification; `release_notes/` records verified releases.

## Render the cover GIF

The [cover animation](../readme.gif) comes from [readme.scroll](../readme.scroll). Its `scryer` timeline fills in a constellation name and clicks **Connect**; the 5.2-second poster shows the result. With Scryer running, regenerate the GIF from the repository root:

```sh
curl --fail --data-urlencode 'source@readme.scroll' \
  http://127.0.0.1:8787/media/render.gif -o readme.gif
```
