import { buildLinks, localPath, playgroundSource } from './links.mjs';

const byId = id => document.getElementById(id);
const form = byId('builder');
const preview = byId('preview');
const outputs = byId('outputs');
const status = byId('render-status');
const generate = byId('generate');
const cancel = byId('cancel');
const toggle = byId('gif-toggle');
const mime = { png: 'image/png', gif: 'image/gif', mp4: 'video/mp4' };
let active = null;

const errors = new Map([
  [400, ['bad_input', 'Check the input. A source URL must be a public HTTPS address.']],
  [413, ['too_large', 'The source is too large for Scryer.']],
  [414, ['link_too_long', 'This embed link is too long. Use a public HTTPS source URL instead.']],
  [415, ['unsupported_source', 'Use raw UTF-8 Scroll, a GitHub file page, or a page with exactly one marked Scroll block.']],
  [422, ['invalid_program', 'The Scroll program or its timeline could not be rendered.']],
  [429, ['busy', 'The renderer is busy. Try again in 5 seconds.']],
  [502, ['upstream_failed', 'The resolver could not read the source URL.']],
  [503, ['sandbox_unavailable', 'The rendering sandbox is unavailable. No preview was generated.']],
  [504, ['deadline', 'The request exceeded the time limit. Try a smaller document or a shorter clip.']],
]);
function httpError(statusCode) {
  const [code, message] = errors.get(statusCode) ?? ['render_failed', 'The service could not complete the render.'];
  return Object.assign(new Error(message), { code });
}
async function getError(response) {
  const error = httpError(response.status);
  if (response.headers.get('content-type')?.split(';')[0].trim() === 'application/json') {
    try {
      const detail = await response.json();
      if (detail?.error === error.code && typeof detail.message === 'string' && detail.message.trim()) {
        error.message = detail.message.slice(0, 400);
        if (Number.isSafeInteger(detail.line) && detail.line > 0) error.line = detail.line;
      }
    } catch { /* A truncated/non-JSON error still gets the bounded HTTP message. */ }
  }
  return error;
}
function describe(error) {
  if (!error?.code) return 'Could not reach Scryer. Check the connection and try again.';
  return (error.line ? `Line ${error.line}: ` : '') + error.message;
}

function request(path, method, signal, cache = 'default') {
  return fetch(path, { method, signal, cache, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
}
function checkType(response, format) {
  if (response.headers.get('content-type')?.split(';')[0].trim() !== mime[format]) {
    throw Object.assign(new Error('The service did not return the requested media type.'), { code: 'render_failed' });
  }
}
async function inspectGet(path, format, signal) {
  const response = await request(path, 'GET', signal);
  if (!response.ok) throw await getError(response);
  checkType(response, format);
  // The real image/player consumes the public URL. Do not hold a second copy
  // of a successful GET in a blob, and never put response text into the DOM.
  await response.body?.cancel();
}
async function requireRender(path, format, signal, cache = 'default') {
  const response = await request(path, 'HEAD', signal, cache);
  if (response.status === 200) {
    checkType(response, format);
    return response.headers.get('X-Scryer-Source-Sha256');
  }
  // HEAD has no diagnostic body. For an author-fixable error ask GET for its
  // message and source line; don't resubmit overloaded or unavailable jobs.
  if ([400, 415, 422].includes(response.status)) return inspectGet(path, format, signal);
  throw httpError(response.status);
}

// A pasted Playground share is a URL even in the text editor. Keep its fragment
// intact in media links; the decoded text is only used for exact-byte matching.
function readEditor() {
  const remote = byId('mode-url').checked;
  const value = byId(remote ? 'source-url' : 'scroll-source').value;
  try {
    const fragment = (remote || !value.includes('\n')) ? playgroundSource(value) : undefined;
    if (remote || fragment !== undefined) return { input: { url: value }, text: fragment };
    return { input: { source: value }, text: value };
  } catch (error) {
    return { error };
  }
}

const xTargets = byId('x-targets');
const isDigest = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/.test(value);
let published = [], catalogNote = 'Checking which reviewed apps are published…';
let sourceDigest, sourceNote, identityVersion = 0;

function showInteractive() {
  const chosen = xTargets.querySelector('input:checked').value;
  const matches = published.filter(app => chosen ? app.revision === chosen : app.sourceSha256 === sourceDigest);
  const app = matches.length === 1 ? matches[0] : undefined;
  const url = app ? `${form.dataset.origin}/app/${app.revision}/x` : '';
  const field = byId('x-share-url'), open = byId('open-x');
  field.value = url;
  field.disabled = byId('copy-x').disabled = !app;
  open.hidden = !app;
  if (app) open.href = url;
  else open.removeAttribute('href');
  byId('x-status').textContent = app
    ? (chosen ? `Sharing the published ${app.title}, not edits in the generator.` : `This source matches the published ${app.title}.`)
    : catalogNote || (matches.length > 1 ? 'Several published revisions match. Choose one above.'
      : sourceDigest ? 'This exact source has no published interactive X link. Generating media does not publish an app.' : sourceNote);
}

async function matchEditor(editor = readEditor()) {
  const version = ++identityVersion;
  byId('x-current').checked = true;
  sourceDigest = undefined;
  const { input, text, error } = editor;
  if (error) sourceNote = describe(error);
  else if (!(input.url ?? input.source).trim()) sourceNote = 'Enter Scroll or a source URL, or choose a published app.';
  else if (text === undefined) sourceNote = 'Generate links to check which Scroll this URL resolves to, or choose a published app above.';
  else if (!text.trim() || text.length > 256 * 1024 || /[\u0000\uD800-\uDFFF]/u.test(text)) sourceNote = 'Enter a valid Scroll document to check for a published app.';
  else if (!globalThis.crypto?.subtle) sourceNote = 'Generate links so the renderer can identify this source, or choose a published app.';
  else if (published.length) {
    sourceNote = 'Checking the exact source against published apps…';
    showInteractive(); // Clear the old link before the asynchronous digest.
    try {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      if (version !== identityVersion) return;
      sourceDigest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
    } catch {
      if (version !== identityVersion) return;
      sourceNote = 'Generate links so the renderer can identify this source.';
    }
  }
  showInteractive();
}

function renderedIdentity(digest) {
  if (isDigest(digest)) {
    // The successful HEAD for this input takes precedence over an in-flight
    // text digest. Never hash a remote address or trust an app title as identity.
    ++identityVersion;
    sourceDigest = digest;
  } else if (!sourceDigest) {
    sourceNote = 'Could not verify the source from this render. Choose a published app or try generating links again.';
  }
  showInteractive();
}

async function loadPublished() {
  try {
    const response = await request('/app/interactive', 'GET', undefined, 'no-store');
    if (response.status === 404) {
      catalogNote = 'This installation does not offer interactive X links. Use a media link with preview instead.';
    } else {
      if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new Error();
      const { apps } = await response.json();
      if (!Array.isArray(apps) || !apps.every(app => isDigest(app?.sourceSha256) && isDigest(app.revision) &&
        typeof app.title === 'string' && app.title.trim())) throw new Error();
      if (new Set(apps.map(app => app.revision)).size !== apps.length) throw new Error();
      for (const app of apps) {
        const radio = document.createElement('input'), label = document.createElement('label');
        radio.type = 'radio';
        radio.name = 'x-target';
        radio.value = app.revision;
        label.append(radio, ` ${app.title}`);
        xTargets.append(label);
      }
      published = apps;
      xTargets.hidden = !apps.length;
      catalogNote = apps.length ? '' : 'No reviewed apps are enabled for interactive X sharing on this installation.';
    }
  } catch {
    catalogNote = 'Could not read the list of published apps. Reload to try again, or use a media link with preview.';
  }
  // A render may already have identified a remote URL while the catalog loaded.
  if (sourceDigest) showInteractive();
  else void matchEditor();
}
xTargets.addEventListener('change', showInteractive);

function setShare(group, url = '') {
  const field = group.querySelector('[data-share-url]');
  field.value = url;
  field.disabled = !url;
  group.querySelector('[data-copy-share]').disabled = !url;
  const open = group.querySelector('[data-open-share]');
  open.hidden = !url;
  if (url) open.href = localPath(url);
  else open.removeAttribute('href');
}
async function prepareShare(group, url, signal, readyStream) {
  const note = group.querySelector('[data-share-status]');
  note.dataset.kind = 'working';
  note.textContent = readyStream ? 'Preparing the poster and playable video…' : 'Preparing the poster for this link…';
  try {
    // Contact the service even if this browser has seen the page before. A
    // cached HEAD in the browser says nothing about the crawler's poster.
    const response = await request(localPath(url), 'HEAD', signal, 'no-store');
    if (response.status !== 200) throw httpError(response.status);
    if (response.headers.get('content-type')?.split(';')[0].trim() !== 'text/html') {
      throw Object.assign(new Error('Scryer did not return a share page.'), { code: 'render_failed' });
    }
    if (readyStream) await readyStream();
    if (signal.aborted) return;
    setShare(group, url);
    note.dataset.kind = 'ready';
    note.textContent = readyStream ? 'Video and poster ready. Paste the link by itself; playback depends on the app.' : 'Poster ready. Paste the link by itself in your message.';
  } catch (error) {
    if (signal.aborted) return;
    note.dataset.kind = 'error';
    const retry = group === outputs ? 'Generate links again to retry.' : 'Close and reopen these controls to retry.';
    note.textContent = `Preview link unavailable. ${describe(error)} ${retry}`;
  }
}

function report(message, kind = '') {
  status.dataset.kind = kind;
  status.textContent = message;
}
function busy(value) {
  generate.disabled = value;
  cancel.hidden = !value;
  preview.setAttribute('aria-busy', String(value));
}
function clearResult() {
  active?.abort();
  active = null;
  const oldVideo = preview.querySelector('video');
  if (oldVideo) {
    oldVideo.pause();
    oldVideo.removeAttribute('src');
    oldVideo.load();
  }
  preview.replaceChildren();
  setShare(outputs);
  byId('media-url').value = '';
  byId('embed-snippet').value = '';
  byId('open-media').removeAttribute('href');
  byId('download-motion').hidden = true;
  byId('download-motion').removeAttribute('href');
  outputs.hidden = true;
  toggle.hidden = true;
  toggle.onclick = null;
  busy(false);
}
function invalidate() {
  if (active || !outputs.hidden || status.dataset.kind) {
    clearResult();
    report('Generate links to preview these changes.');
  }
}
function switchMode() {
  const remote = byId('mode-url').checked;
  byId('source-field').hidden = remote;
  byId('scroll-source').disabled = remote;
  byId('url-field').hidden = !remote;
  byId('source-url').disabled = !remote;
}
function showLinks(links, format) {
  byId('media-url').value = links.media;
  byId('embed-snippet').value = links.snippet;
  byId('snippet-help').textContent = format === 'mp4' ? 'HTML for a silent video with a poster and native controls.' : 'Markdown: the image links to its share page.';
  byId('open-media').href = localPath(links.media);
  const download = byId('download-motion');
  if (format !== 'png') {
    download.href = localPath(links.media);
    download.download = `scryer.${format}`;
    download.textContent = `Download ${format.toUpperCase()} to upload`;
    download.hidden = false;
  }
  outputs.hidden = false;
}
function showPreview(links, format, signal) {
  function display(selected) {
    const path = localPath(selected === 'png' ? links.poster : links.media);
    const isVideo = selected === 'mp4';
    const node = document.createElement(isVideo ? 'video' : 'img');
    node.width = 1200;
    node.height = 630;
    if (isVideo) {
      node.controls = true;
      node.playsInline = true;
      node.preload = 'metadata';
      node.poster = localPath(links.poster);
      node.setAttribute('aria-label', 'Your rendered Scroll video');
    } else {
      node.alt = selected === 'gif' ? 'Your animated Scroll render' : 'Your rendered Scroll poster';
    }
    node.addEventListener('error', async () => {
      if (signal.aborted || !node.isConnected) return;
      // The native media GET can fail independently of the HEAD (cache expiry,
      // network, unsupported decoder). GET errors may have a public diagnostic.
      let message = 'The browser could not display this media. Open the media URL or try a different format.';
      try { await inspectGet(path, selected, signal); } catch (error) { message = describe(error); }
      if (!signal.aborted && node.isConnected) report(message, 'error');
    }, { once: true });
    preview.replaceChildren(node);
    node.src = path;
    if (format === 'gif') {
      toggle.textContent = selected === 'gif' ? 'Show still poster' : 'Play GIF';
      toggle.onclick = () => display(selected === 'gif' ? 'png' : 'gif');
      toggle.hidden = false;
    }
  }
  display(format === 'gif' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'png' : format);
}

async function loadPreview(links, format, signal, mediaReady) {
  report(`Requesting ${format.toUpperCase()} from the renderer…`, 'working');
  try {
    const digest = await mediaReady;
    if (signal.aborted) return;
    renderedIdentity(digest);
    showPreview(links, format, signal);
    report(`Render ready. ${format === 'mp4' ? 'Use the player controls for playback.' : 'The preview uses the generated media.'}`, 'ready');
  } catch (error) {
    if (!signal.aborted) {
      renderedIdentity();
      report(describe(error), 'error');
    }
  }
}

for (const event of ['input', 'change']) {
  form.addEventListener(event, () => { switchMode(); invalidate(); void matchEditor(); });
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  clearResult();
  const controller = new AbortController();
  active = controller;
  const format = byId('format').value;
  const editor = readEditor();
  void matchEditor(editor);
  try {
    if (editor.error) throw editor.error;
    const links = buildLinks(form.dataset.origin, editor.input, format);
    showLinks(links, format);
    busy(true);
    // A GIF card needs an MP4 as well. For MP4 the preview and card share one request.
    const signal = controller.signal;
    const mediaReady = requireRender(localPath(links.media), format, signal, 'no-store');
    const readyStream = format === 'mp4' ? () => mediaReady :
      format === 'gif' ? () => requireRender(localPath(links.stream), 'mp4', signal, 'no-store') : null;
    await Promise.all([
      prepareShare(outputs, links.share, signal, readyStream),
      loadPreview(links, format, signal, mediaReady),
    ]);
  } catch (error) {
    if (!controller.signal.aborted) report(describe(error), 'error');
  } finally {
    if (!controller.signal.aborted) busy(false);
  }
});
cancel.addEventListener('click', () => {
  clearResult();
  void matchEditor();
  report('Request cancelled. Your input is unchanged.');
  generate.focus();
});
switchMode();
generate.disabled = false;
void loadPublished();

function useExample(remote, value, format) {
  clearResult();
  byId(remote ? 'mode-url' : 'mode-source').checked = true;
  switchMode();
  const field = byId(remote ? 'source-url' : 'scroll-source');
  field.value = value;
  byId('format').value = format;
  void matchEditor();
  report('Example loaded. Edit it or generate links as it is.');
  field.focus();
}
for (const button of document.querySelectorAll('[data-use-source], [data-use-original], [data-use-url]')) {
  button.hidden = false;
  button.addEventListener('click', () => {
    if (button.dataset.useUrl) useExample(true, button.dataset.useUrl, 'png');
    else if (button.dataset.useOriginal) useExample(false, byId(button.dataset.useOriginal).defaultValue, button.dataset.format);
    else useExample(false, byId(button.dataset.useSource).value, button.dataset.format);
  });
}

// Preparing every example at startup would render posters nobody asked for.
// Opening a format's disclosure opts in; closing it cancels that request.
for (const group of document.querySelectorAll('details[data-share]')) {
  group.querySelector('[data-link-fields]').hidden = false;
  let controller;
  function toggleLinks() {
    controller?.abort();
    setShare(group);
    if (!group.open) return;
    controller = new AbortController();
    const { signal } = controller;
    const readyStream = group.dataset.stream && (() => requireRender(localPath(group.dataset.stream), 'mp4', signal, 'no-store'));
    void prepareShare(group, group.dataset.share, signal, readyStream);
  }
  group.addEventListener('toggle', toggleLinks);
  if (group.open) toggleLinks();
}

let copyTimer;
for (const button of document.querySelectorAll('button[data-copy]')) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    const field = byId(button.dataset.copy);
    const value = field.value;
    if (!value || field.disabled) return;
    let message;
    try {
      // Start the write inside the click, not after a render or permission query.
      await navigator.clipboard.writeText(value);
      message = 'Copied to clipboard.';
    } catch {
      if (field.disabled || field.value !== value || !field.getClientRects().length) return;
      field.focus();
      field.select();
      message = 'Text selected. Use your device’s Copy command.';
    }
    if (field.value !== value || !field.getClientRects().length) return;
    byId('copy-status').textContent = message;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { byId('copy-status').textContent = ''; }, 4000);
  });
}
for (const image of document.querySelectorAll('img[data-poster]')) {
  function unavailable() {
    image.closest('a').hidden = true;
    image.closest('figure').querySelector('.poster-error').hidden = false;
  }
  image.addEventListener('error', unavailable, { once: true });
  if (image.complete && !image.naturalWidth) unavailable();
}
