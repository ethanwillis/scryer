import { createHash } from 'node:crypto';
import { escapeHtml as esc } from './public/links.mjs';

// The wrapper's launch script contains no interpolated metadata or program bytes.
// The runtime URL is a data attribute, not a src/preload; loading the wrapper doesn't launch it.
const launch = `const run = document.querySelector('#run-app');
run.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const frame = document.createElement('iframe');
  frame.id = 'program';
  frame.title = 'Live Scroll app';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('credentialless', '');
  frame.referrerPolicy = 'no-referrer';
  frame.src = run.dataset.program;
  document.querySelector('#stage').replaceChildren(frame);
  frame.focus();
});
run.hidden = false;`;

const copyLink = `const button = document.querySelector('#copy-x');
button.hidden = false;
button.addEventListener('click', async () => {
  const link = document.querySelector('#x-share-url');
  try {
    await navigator.clipboard.writeText(link.href);
    document.querySelector('#copy-status').textContent = 'Copied.';
  } catch {
    document.querySelector('#copy-status').textContent = 'Copy the link address below.';
  }
});`;

const style = `* { box-sizing: border-box }
body { margin: 0; background: #f4f8f7; color: #172f3a; font: 1rem/1.5 system-ui,sans-serif; overflow-wrap: anywhere }
a { color: #16565b; text-underline-offset: .18em }
button, .action { display: inline-block; border: 0; border-radius: .5rem; padding: .7rem 1.2rem; min-height: 44px; font: inherit; font-weight: 700; background: #c4ef94; color: #162b46; cursor: pointer; text-decoration: none }
[hidden] { display: none !important }
a:focus-visible, button:focus-visible, iframe:focus-visible { outline: 3px solid #e87918; outline-offset: 2px }
.share { max-width: 56rem; margin: auto; padding: clamp(1rem,4vw,3rem) }
.share h1 { margin: .25em 0; line-height: 1.1; font-size: clamp(2rem,6vw,4rem) }
.brand { font-weight: 700; letter-spacing: .06em; text-transform: uppercase }
video { display: block; width: 100%; height: auto; background: #14263b; object-fit: contain }
.player video { height: 100vh; height: 100dvh }
.embed { height: 100vh; height: 100dvh; min-height: 8rem; display: grid; grid-template-rows: minmax(0,1fr) auto }
#stage { position: relative; min-width: 0; background: #14263b; color: white; display: grid; place-items: center }
#stage img, #stage iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; object-fit: contain }
.launch { position: relative; max-width: 100%; text-align: center; padding: .4rem; background: #14263b; border-radius: .7rem }
.launch p { margin: 0 }
.links { display: flex; align-items: center; flex-wrap: wrap; column-gap: 1rem; padding: 0 .75rem; font-size: .9rem }
.links a { display: inline-flex; align-items: center; min-height: 44px }`;

const hashSource = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const basePolicy = `default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; style-src ${hashSource(style)}; img-src 'self'`;
const launchSource = hashSource(launch);
const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${style}</style>`;

function video(path, label, loop = false) {
  return `<video src="${path}/preview.mp4" poster="${path}/poster.png" width="1200" height="630" controls playsinline muted${loop ? ' loop' : ''} preload="none" aria-label="${esc(label)}"><a href="${path}/preview.mp4">Open the MP4 preview</a></video>`;
}

export function sharePage({ id, publicOrigin, title, description, offerX = false, interactive = false }) {
  const path = `/app/${id}`, base = publicOrigin + path;
  const canonical = interactive ? `${base}/x` : base;
  const poster = `${base}/poster.png`, stream = `${base}/preview.mp4`;
  const alt = `Still preview of ${title}`;
  const metadata = [
    ['og:site_name', 'Scryer'], ['og:type', interactive ? 'website' : 'video.other'], ['og:url', canonical],
    ['og:title', title], ['og:description', description], ['og:image', poster],
    ['og:image:type', 'image/png'], ['og:image:width', 1200], ['og:image:height', 630], ['og:image:alt', alt],
    ...(interactive ? [] : [
      ['og:video', stream], ['og:video:secure_url', stream], ['og:video:type', 'video/mp4'],
      ['og:video:width', 1200], ['og:video:height', 630],
    ]),
    ['twitter:card', 'player'], ['twitter:title', title], ['twitter:description', description],
    ['twitter:image', poster], ['twitter:image:alt', alt],
    ['twitter:player', interactive ? `${publicOrigin}/embed${path}` : `${base}/video`],
    ['twitter:player:width', interactive ? 480 : 1200], ['twitter:player:height', interactive ? 480 : 630],
    ...(interactive ? [] : [['twitter:player:stream', stream], ['twitter:player:stream:content_type', 'video/mp4']]),
  ];
  const xControls = interactive ? `<section aria-label="Share on X"><h2>Interactive X share link</h2>
<button id="copy-x" hidden type="button">Copy interactive X link</button> <span id="copy-status" role="status"></span>
<p><a id="x-share-url" href="${esc(canonical)}">${esc(canonical)}</a></p>
<p>${new URL(publicOrigin).hostname.endsWith('.localhost') ? 'Local preview only: X cannot fetch this address.' : 'Paste the link into a post. X decides whether to display the player.'}</p></section>
<script>${copyLink}</script>` : offerX ? `<p><a href="${path}/x">Share the interactive app on X</a></p>` : '';
  return {
    policy: `${basePolicy}; script-src ${interactive ? hashSource(copyLink) : "'none'"}; media-src 'self'; frame-ancestors 'none'`,
    body: `<!doctype html><html lang="en" prefix="og: https://ogp.me/ns#"><head>${head}
<title>${esc(title)}</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}">
${metadata.map(([key, value]) => `<meta ${key.startsWith('og:') ? 'property' : 'name'}="${key}" content="${esc(value)}">`).join('\n')}
</head><body><main class="share"><p class="brand">Scryer · Published app</p>
<h1>${esc(title)}</h1><p>${esc(description)}</p><p><a class="action" href="/embed${path}">Open live app</a></p>
${xControls}
<h2>Recorded preview</h2><p>This silent clip shows one run. Open the live app to try your own input.</p>
${video(path, `Recorded preview of ${title}`)}
<p class="links"><a href="${path}/preview.mp4">Open MP4 preview</a><a href="${path}/poster.png">View still poster</a></p>
</main></body></html>`,
  };
}

export function embedPage({ id, runtimeOrigin, title }) {
  const path = `/app/${id}`, program = `${runtimeOrigin}/program/${id}`;
  return {
    policy: `${basePolicy}; script-src ${launchSource}; frame-src ${program}; frame-ancestors https:`,
    body: `<!doctype html><html lang="en"><head>${head}<title>${esc(title)} · Live app</title></head>
<body><main class="embed" aria-label="${esc(title)}"><section id="stage" aria-label="Live app">
<img id="poster" src="${path}/poster.png" width="1200" height="630" alt="${esc(`Still preview of ${title}`)}">
<div class="launch"><button id="run-app" type="button" hidden aria-controls="stage" data-program="${esc(program)}">Run app</button>
<noscript><p>JavaScript is needed for live input. Watch the video preview instead.</p></noscript></div></section>
<nav class="links" aria-label="Alternatives"><a href="${path}/video">Watch video preview</a>
<a href="/embed${path}" target="_blank" rel="noopener noreferrer">Open app in a new tab</a></nav>
</main><script>${launch}</script></body></html>`,
  };
}

export function videoPage({ id, title }) {
  return {
    policy: `${basePolicy}; script-src 'none'; media-src 'self'; frame-ancestors https:`,
    body: `<!doctype html><html lang="en"><head>${head}<title>${esc(title)} · Video preview</title></head>
<body class="player">${video(`/app/${id}`, `Recorded preview of ${title}`, true)}</body></html>`,
  };
}
