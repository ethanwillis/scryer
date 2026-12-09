import { readFileSync } from 'node:fs';
import { buildLinks, escapeHtml as esc, localPath } from './public/links.mjs';

const file = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const card = file('./examples/card.scroll');
const greeting = file('./examples/greeting.scroll');
const familyFeud = file('./examples/family-feud.scroll');
const scenario = file('./examples/knowscam-preview.scroll');
const rawUrl = 'https://raw.githubusercontent.com/ethanwillis/KNOWSCAM/refs/heads/main/readme.scroll';
const blobUrl = 'https://github.com/ethanwillis/KNOWSCAM/blob/main/readme.scroll';

// No filesystem path comes from a request, including for the .scroll downloads.
export const siteAssets = new Map([
  ['/assets/site.css', { type: 'text/css; charset=utf-8', body: file('./public/site.css') }],
  ['/assets/studio.mjs', { type: 'text/javascript; charset=utf-8', body: file('./public/studio.mjs') }],
  ['/assets/links.mjs', { type: 'text/javascript; charset=utf-8', body: file('./public/links.mjs') }],
  ['/examples/card.scroll', { type: 'text/plain; charset=utf-8', body: card }],
  ['/examples/greeting.scroll', { type: 'text/plain; charset=utf-8', body: greeting }],
  ['/examples/family-feud.scroll', { type: 'text/plain; charset=utf-8', body: familyFeud }],
  ['/examples/knowscam-preview.scroll', { type: 'text/plain; charset=utf-8', body: scenario }],
]);

const head = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="stylesheet" href="/assets/site.css">`;
const brand = '<a class="brand" href="/">Scryer</a>';
const skip = '<a class="skip" href="#main">Skip to content</a>';
const href = url => esc(localPath(url));

function copyField(id, label, action, value = '', { multiline = false, share = false } = {}) {
  const field = multiline
    ? `<textarea readonly rows="3" spellcheck="false" id="${id}">${esc(value)}</textarea>`
    : `<input readonly type="url" id="${id}" value="${esc(value)}"${share ? ` data-share-url disabled aria-describedby="${id}-status"` : ''}>`;
  return `<div class="field"><label for="${id}">${label}</label><div class="copy-row">${field}
    <button hidden ${share ? 'data-copy-share disabled' : 'class="secondary"'} type="button" data-copy="${id}">${action}</button></div>
    ${share ? `<p class="hint" role="status" data-share-status id="${id}-status"></p>` : ''}</div>`;
}

function linkFields(prefix, media = '') {
  return copyField(`${prefix}share-url`, 'Link with preview', 'Copy link with preview', '', { share: true })
    + copyField(`${prefix}media-url`, 'Direct media URL', 'Copy direct media URL', media);
}

function exampleLinks(name, format, links) {
  const ext = format.toLowerCase(), motion = ext !== 'png';
  return `<details class="example-links" data-share="${esc(links.share)}"${motion ? ` data-stream="${esc(links.stream)}"` : ''}><summary>Share or embed the ${format}</summary>
    <div hidden data-link-fields>${linkFields(`${name}-`, links.media)}</div>
    <div class="actions"><a data-open-share hidden>Open share page</a>
      <noscript><a href="${href(links.share)}">Open share page</a></noscript><a href="${href(links.media)}">Open ${format} media</a>${motion ? `<a href="${href(links.media)}" download="scryer.${ext}">Download ${format} to upload</a>` : ''}</div>
  </details>`;
}

function exampleEditor(name, source, format) {
  return `<details class="source-details"><summary>Edit the Scroll source</summary>
    <label for="edit-${name}">${name}.scroll</label>
    <textarea id="edit-${name}" class="code" rows="10" spellcheck="false" autocapitalize="off">${esc(source)}</textarea>
    <div class="actions"><button hidden type="button" data-use-source="edit-${name}" data-format="${format}">Use in generator</button>
    <a href="/examples/${name}.scroll">Open original file</a></div>
  </details>`;
}

function figure(links, alt, caption) {
  return `<figure class="example-figure"><a href="${href(links.poster)}" aria-label="${esc(alt + ' — open full PNG')}">
    <img data-poster src="${href(links.poster)}" width="1200" height="630" alt="${esc(alt)}" loading="lazy" decoding="async"></a>
    <figcaption>${caption}<span hidden class="poster-error"> Poster unavailable. <a href="${href(links.poster)}">Open the render response</a>.</span></figcaption></figure>`;
}

function knowScam(origin, name, url, label, note) {
  const links = buildLinks(origin, { url }, 'png');
  return `<article class="example"><h4>${label}</h4><p>${note}</p>
    ${figure(links, `KnowScam dashboard from the ${label.toLowerCase()}`, 'Initial app screen · PNG')}
    <a class="source-address" href="${esc(url)}">${esc(url)}</a>
    ${exampleLinks(name, 'PNG', links)}
    <div class="actions"><button hidden type="button" class="secondary" data-use-url="${esc(url)}">Use this URL</button></div></article>`;
}

export function homePage(origin) {
  const example = (name, source) => origin.startsWith('https:') ? { url: `${origin}/examples/${name}.scroll` } : { source };
  const still = buildLinks(origin, example('card', card), 'png');
  const greetingInput = example('greeting', greeting);
  const gif = buildLinks(origin, greetingInput, 'gif');
  const video = buildLinks(origin, greetingInput, 'mp4');
  const feud = buildLinks(origin, example('family-feud', familyFeud), 'mp4');
  const illustrated = buildLinks(origin, example('knowscam-preview', scenario), 'gif');
  return `<!doctype html>
<html lang="en"><head>${head}
<title>Scryer — Scroll to media</title>
<meta name="description" content="Turn one Scroll program into an embeddable image, animation or silent video with its own link preview.">
<script type="module" src="/assets/studio.mjs"></script></head><body>${skip}
<header class="mast wrap">${brand}<nav aria-label="Page sections"><a href="#studio">Generator</a><a href="#interactive">Share on X</a><a href="#examples">Examples</a><a href="#timeline">Timeline</a></nav></header>
<main class="wrap" id="main">
  <section class="intro" aria-labelledby="page-title">
    <div><p class="kicker">Scroll media studio</p><h1 id="page-title">One program.<br>Ready to embed.</h1>
    <p class="lede">Turn a Scroll drawing into a PNG, a walkthrough into a looping GIF, or an app demo into a silent MP4. Your audience needs an image or video player, not a Scroll runtime.</p></div>
    <dl class="key"><div><dt>Link with preview</dt><dd>Share a PNG for a still card, or a GIF or MP4 for a playable preview on platforms that support video cards.</dd></div>
      <div><dt>Direct media URL</dt><dd>Use the PNG, GIF or MP4 itself in Markdown, an image tag or a video player.</dd></div>
      <div><dt><a href="#interactive">Interactive X link</a></dt><dd>Share a published app that people can use, rather than a recording. No render is needed to choose a published app.</dd></div></dl>
  </section>

  <section id="studio" class="section" aria-labelledby="studio-title">
    <p class="kicker">01 / Generator</p><h2 id="studio-title">Make an embed</h2>
    <p>Start with Greeting desk, load the <a href="#family-feud">Family Feud example</a>, or paste your own Scroll or Playground link.</p>
    <noscript><p class="notice">Enable JavaScript to match your input to a reviewed interactive X link or generate custom media links. Without it, you can still open the <a href="${href(feud.share)}">Family Feud video preview</a> and use the example media links and source files below.</p></noscript>
    <div class="studio-grid">
      <form class="panel" id="builder" data-origin="${esc(origin)}">
        <fieldset class="modes"><legend>Input mode</legend>
          <label><input id="mode-source" type="radio" name="mode" value="source" checked> Paste Scroll</label>
          <label><input id="mode-url" type="radio" name="mode" value="url"> Paste a source URL</label>
        </fieldset>
        <div class="field" id="source-field"><label for="scroll-source">Scroll program</label>
          <textarea id="scroll-source" rows="12" class="code" required spellcheck="false" autocapitalize="off" aria-describedby="source-help">${esc(greeting)}</textarea>
          <p class="hint" id="source-help">Paste plain Scroll or a complete <code>try.scroll.surf/#…</code> share link. Spaces, indentation and literal + signs in the program are kept.</p></div>
        <div class="field" id="url-field" hidden><label for="source-url">HTTPS source URL</label>
          <input id="source-url" type="url" required disabled spellcheck="false" placeholder="https://example.org/demo.scroll" aria-describedby="url-help">
          <p class="hint" id="url-help">Paste a Scroll Playground share link including its <code>#</code> fragment, a raw Scroll URL, a GitHub file page, or a page with one marked Scroll code block.</p></div>
        <div class="field"><label for="format">Output format</label><select id="format">
          <option value="png">PNG · still poster</option><option value="gif">GIF · looping animation</option><option value="mp4">MP4 · silent video</option></select></div>
        <div class="actions"><button id="generate" type="submit" disabled>Generate links</button><button id="cancel" type="button" class="secondary" hidden>Cancel</button>
          <button type="button" class="secondary" hidden data-use-original="edit-family-feud" data-format="mp4">Load Family Feud example</button></div>
        <p class="hint">Share only public material: embed links contain the source text or its URL. If the link exceeds 8 KiB, host the source at an HTTPS URL instead.</p>
      </form>
      <div class="result-stack">
      <section class="panel interactive-panel" id="interactive" aria-labelledby="interactive-title">
        <h3 id="interactive-title">Share an interactive app on X</h3>
        <p>Only reviewed, published apps have an interactive link. Match the source in the generator or choose a published app without rendering. X decides whether to show a player in the post.</p>
        <fieldset class="modes" id="x-targets" hidden><legend>Link for</legend>
          <label><input type="radio" name="x-target" id="x-current" value="" checked> My generator input</label>
        </fieldset>
        <div class="field"><label for="x-share-url">Interactive X link</label>
          <div class="copy-row"><input type="url" id="x-share-url" readonly disabled aria-describedby="x-status">
            <button type="button" data-copy="x-share-url" id="copy-x" disabled>Copy interactive X link</button></div>
          <p class="hint" role="status" id="x-status">An interactive link is available only if this exact app has been enabled for X sharing.</p>
          <a id="open-x" hidden>Open interactive share page</a></div>
        <p class="hint">For a poster or recording instead, <a href="#builder">generate a media link</a> and choose <strong>Copy link with preview</strong>.</p>
      </section>
      <section id="result" class="panel results" aria-labelledby="preview-title"><h3 id="preview-title">Media preview</h3>
        <p role="status" id="render-status">Generate links to request a render.</p>
        <div id="preview"></div><button id="gif-toggle" type="button" class="secondary" hidden>Play GIF</button>
        <div id="outputs" hidden>
          ${linkFields('')}
          <div class="actions"><a hidden data-open-share>Open share page</a><a id="open-media">Open media</a><a hidden id="download-motion">Download animation to upload</a></div>
          <details><summary>Embed snippet</summary>${copyField('embed-snippet', 'Embed code', 'Copy embed snippet', '', { multiline: true })}
            <p class="hint" id="snippet-help"></p></details>
        </div>
      </section>
      </div>
    </div>
  </section>

  <section class="section" id="examples" aria-labelledby="examples-title">
    <p class="kicker">02 / Examples</p><h2 id="examples-title">Share an example</h2>
    <p>Open a format’s sharing controls to prepare its preview. These links use the example as supplied; to share an edit, choose <strong>Use in generator</strong>, then <strong>Generate links</strong>.</p>
    <article class="example pair" id="family-feud"><div><p class="tag">Survey game → live app or MP4</p><h3>Family Feud</h3>
      <p>Two teams compete to name the most popular survey answers. The video shows the board; it does not accept guesses. To share the playable game, check for Family Feud under <a href="#interactive">Share an interactive app on X</a>.</p>
      ${exampleLinks('family-feud', 'MP4', feud)}
      ${exampleEditor('family-feud', familyFeud, 'mp4')}</div>
      ${figure(feud, 'The opening board of the Family Feud survey game', 'Initial board · rendered PNG')}
    </article>
    <div class="pair"><article class="example"><p class="tag">Drawing → PNG</p><h3>Tide lines</h3>
      <p>A short loop draws twenty waves in SVG. Embed the finished print in a Markdown document or any image view.</p>
      ${figure(still, 'Tide lines print with twenty blue waves and an orange sun', 'Programmatically drawn SVG · rendered PNG')}
      ${exampleLinks('card', 'PNG', still)}
      ${exampleEditor('card', card, 'png')}</article>
    <article class="example"><p class="tag">Interaction → GIF / MP4</p><h3>Greeting desk</h3>
      <p>The script types Ada, presses a button and changes the caption. Use a GIF in a README or the silent video in a desktop, mobile or web player.</p>
      ${figure(gif, 'Greeting desk after the button click, showing Hello, Ada!', 'Poster at 1,500 ms · clip length 2.5 seconds')}
      ${exampleLinks('greeting-gif', 'GIF', gif)}${exampleLinks('greeting-mp4', 'MP4', video)}
      ${exampleEditor('greeting', greeting, 'gif')}
      <details><summary>Copy a working embed</summary>
        ${copyField('readme-demo', 'Linked README image (Markdown)', 'Copy Markdown', gif.snippet, { multiline: true })}
        ${copyField('player-demo', 'Video player (HTML)', 'Copy player HTML', video.snippet, { multiline: true })}
      </details></article></div>
    <article class="example scenario"><div><p class="tag">Timeline → preview</p><h3>KnowScam — Robot or human?</h3>
      <p>This illustrated scenario is authored for Scryer. At 800 ms the script reveals “Unverified”: no audio was tested. The <code>poster 1200</code> frame keeps that outcome centered, even in a small Telegram thumbnail.</p>
      ${exampleLinks('knowscam-demo', 'GIF', illustrated)}
      ${exampleEditor('knowscam-preview', scenario, 'gif')}</div>
      ${figure(illustrated, 'KnowScam illustrated example: Unverified. No audio tested. Call back on a known number.', 'Scripted example · poster at 1,200 ms, after the reveal')}
    </article>
    <h3 class="subhead">One app, two sources: KnowScam</h3>
    <p>Both links refer to the same file on the live <code>main</code> branch. Compare captures of its robot and gauge, not a saved thumbnail. No microphone is available, so this is the initial UI, not an acoustic test.</p>
    <div class="pair">
      ${knowScam(origin, 'knowscam-raw', rawUrl, 'Raw file', 'The resolver reads the UTF-8 Scroll document directly.')}
      ${knowScam(origin, 'knowscam-blob', blobUrl, 'GitHub file page', 'The resolver follows the page’s Raw button, not the repository’s page chrome.')}
    </div>
  </section>

  <section class="section guide" id="timeline" aria-labelledby="timeline-title">
    <p class="kicker">03 / Authoring notes</p><h2 id="timeline-title">Script the shot</h2>
    <p>Add one top-level <code>scryer</code> block to the Scroll file; the greeting example has the complete script. No import is needed. Without a script you get 3 seconds of ordinary playback and a poster at 0.</p>
    <dl class="notes"><div><dt>Clock</dt><dd><code>duration</code>, <code>poster</code> and <code>at</code> use milliseconds in multiples of 100 (10 frames per second). Set a duration of 100–10,000 ms. Put nonempty <code>at</code> blocks in increasing order from 0 to before the end. Actions run in order before that frame; PNG replays through the poster time.</dd></div>
      <div><dt>Inputs</dt><dd><code>input person Ada</code> binds literal text. In fill text or captions, <code>{person}</code> inserts its value; inserted values are not expanded again. Names start with a letter and contain only ASCII letters, digits or underscores (32 characters maximum).</dd></div>
      <div><dt>Actions</dt><dd><code>fill #name {person}</code> sets a text, search, email, URL or telephone input, or a textarea. <code>click #greet</code> activates an enabled button, button input, checkbox or radio. Use a single unique <code>#id</code>, not a CSS selector list. No uploads, external navigation or device input.</dd></div>
      <div><dt>Captions</dt><dd><code>caption Hello, {person}.</code> shows plain text until replaced. A bare <code>caption</code> clears the band. A script can use up to 16 bindings and 100 actions; each text value is at most 256 Unicode code points before and after substitution.</dd></div>
    </dl>
    <h3>Source and sharing limits</h3>
    <p>One UTF-8 document, up to 256 KiB. To offer Scroll on your own HTML page, place the source in exactly one <code>pre &gt; code.language-scroll</code> and HTML-escape its text. The resolver extracts that block, not surrounding scripts. Do not depend on sibling files: inline your app’s assets and motion. The workers have no outbound network or microphone, and MP4 has no audio track.</p>
    <p>GitHub and chat crawlers need a publicly reachable HTTPS Scryer origin. A loopback demo is not a deployment. A branch URL can change, and Scryer and third-party preview caches can delay updates. For a stable example use a revision-pinned source URL.</p>
    <p>For Discord, paste the preview link by itself, without angle brackets or backticks. In Telegram, choose the link and preview size when composing. For a stale Facebook or Messenger card, check the share page (not the PNG) in the <a href="https://developers.facebook.com/tools/debug/">Sharing Debugger</a>. People and channels can turn previews off.</p>
    <p>If a post must animate in the feed, download the GIF or MP4 and attach it to the post. X and other apps decide whether a link gets a player, a tap-to-play poster, or only an image. For a website or README that accepts animated images, embed the direct GIF instead.</p>
  </section>
</main><footer class="wrap foot">${brand}<a href="#studio">Back to generator</a></footer><div id="copy-status" role="status"></div></body></html>`;
}

function publicText(value, fallback, max) {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!clean) return fallback;
  let end = 0, count = 0;
  for (const char of clean) {
    if (++count === max && end + char.length < clean.length) {
      // Reserve one code point for the ellipsis without splitting a grapheme.
      // Prefer a complete word unless it would discard over half the preview.
      const cut = new Intl.Segmenter().segment(clean).containing(end).index;
      const space = clean.lastIndexOf(' ', cut);
      const prefix = clean.slice(0, space >= cut / 2 ? space : cut).trimEnd();
      return prefix ? `${prefix}…` : fallback;
    }
    end += char.length;
  }
  return clean;
}

export function sharePage({ origin, input, format, title, description, twitterSite }) {
  const links = buildLinks(origin, input, format);
  const animated = format !== 'png';
  const label = format.toUpperCase();
  title = publicText(title, 'Scryer render', 160);
  description = publicText(description, 'Media rendered from a Scroll program.', 80);
  const alt = `Poster for ${title}`;
  const meta = [
    ['og:site_name', 'Scryer'],
    ['og:title', title], ['og:description', description], ['og:type', animated ? 'video.other' : 'website'],
    ['og:url', links.share], ['og:image', links.socialPoster], ['og:image:type', 'image/png'], ['og:image:width', 1200],
    ['og:image:height', 630], ['og:image:alt', alt],
    ['twitter:card', animated ? 'player' : 'summary_large_image'],
    ['twitter:title', title], ['twitter:description', description],
    ['twitter:image', links.socialPoster], ['twitter:image:alt', alt],
  ];
  if (twitterSite) meta.push(['twitter:site', twitterSite]);
  if (animated) {
    // A GIF stays a GIF at its media URL. Players receive the silent MP4 of
    // the same timeline, and image-only clients still have the social poster.
    meta.push(['og:video', links.stream]);
    if (links.stream.startsWith('https://')) meta.push(['og:video:secure_url', links.stream]);
    meta.push(['og:video:type', 'video/mp4'], ['og:video:width', 1200], ['og:video:height', 630],
      ['twitter:player', links.player], ['twitter:player:width', 1200], ['twitter:player:height', 630],
      ['twitter:player:stream', links.stream], ['twitter:player:stream:content_type', 'video/mp4']);
  }
  // Even the visible media is just an image/player. Never send compiled HTML.
  const picture = format === 'mp4'
    ? `<video controls playsinline preload="none" width="1200" height="630" poster="${esc(links.poster)}" src="${esc(links.media)}" aria-label="${esc(title)}">Your browser does not support this video.</video>`
    : `<picture>${format === 'gif' ? `<source media="(prefers-reduced-motion: reduce)" srcset="${esc(links.poster)}">` : ''}<img width="1200" height="630" alt="${esc(title)}" src="${esc(links.media)}"></picture>`;
  return `<!doctype html>
<html lang="en" prefix="og: https://ogp.me/ns#"><head>${head}
<title>${esc(title)}</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(links.share)}">
${meta.map(([key, value]) => `<meta ${key.startsWith('og:') ? 'property' : 'name'}="${key}" content="${esc(value)}">`).join('\n')}
${animated ? `<link rel="alternate" type="application/json+oembed" href="${esc(links.oembed)}" title="${esc(title)}">` : ''}
</head><body>${skip}<header class="mast wrap">${brand}<a href="/">Make an embed</a></header>
<main class="wrap share" id="main"><p class="kicker">Shared ${label} · 1200 × 630</p><h1>${esc(title)}</h1><p class="lede">${esc(description)}</p>
<figure class="player">${picture}</figure>
<p class="actions"><a href="${esc(links.media)}">Open direct ${label} media</a><a href="${esc(links.poster)}">Open full PNG poster</a>
${animated ? `<a href="${href(links.media)}" download="scryer.${format}">Download ${label} for native upload</a>` : ''}</p>
<p class="hint">Share the <a href="${esc(links.share)}">link with preview</a> in chat. Use the direct media URL in Markdown, an image or a player.${animated ? ' If a post shows only the poster, download the animation and attach the file to your post instead.' : ''}${format === 'gif' ? ' With reduced motion enabled, this page shows the still poster; open the GIF media to play it.' : ''}</p></main></body></html>`;
}

export function playerPage({ origin, input }) {
  const { stream, socialPoster } = buildLinks(origin, input, 'mp4');
  const src = href(stream);
  return `<!doctype html>
<html lang="en"><head>${head}
<title>Scryer animation</title></head><body class="embed-player">
<video controls muted playsinline loop preload="none" width="1200" height="630" poster="${href(socialPoster)}" src="${src}" aria-label="Scryer animation">
  <a href="${src}">Open the MP4 animation</a>
</video></body></html>`;
}
