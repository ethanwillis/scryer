import { MIMEType } from 'node:util';
import { Parser } from 'htmlparser2';
import { createSourceTransport, parseSourceUrl, sourceError } from './network.mjs';
import { playgroundSource } from './public/links.mjs';

const SOURCE_BYTES = 256 * 1024;
const MAX_HTML_DEPTH = 128;
const RAW_TYPES = new Set(['text/plain', 'text/x-scroll', 'application/octet-stream']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const unsupported = message => sourceError('unsupported_source', message);
const sizeError = () => sourceError('too_large', 'A Scroll document must not exceed 256 KiB.');
const markerError = () => unsupported('The page must contain exactly one pre > code.language-scroll block.');
const rawButtonError = () => unsupported('The GitHub page must identify exactly one Raw link for the same repository.');

// The playground stores source in its fragment. Nothing at that address needs
// to be fetched. Other URL fragments retain their ordinary, ignored meaning.
function playgroundDocument(value) {
  const text = playgroundSource(value);
  return text === undefined ? undefined : documentText(text, false);
}

export function sourceFromUrl(value) {
  const text = playgroundDocument(value);
  return text === undefined ? { url: normalizeSourceUrl(value) } : { source: text };
}

export function normalizeSourceUrl(url) {
  return parseSourceUrl(url).href;
}

function documentText(text, remote) {
  const code = remote ? 'unsupported_source' : 'bad_input';
  if (typeof text !== 'string') throw sourceError(code, 'A single text document is required.');
  if (text.length > SOURCE_BYTES || Buffer.byteLength(text) > SOURCE_BYTES) throw sizeError();
  if (!text.isWellFormed() || text.includes('\0') || !/\S/u.test(text)) {
    throw sourceError(code, 'The source must be nonempty UTF-8 text without NUL characters.');
  }
  return text;
}

// Inspect only a document opener, not HTML in the body of an ordinary Scroll
// program. Permit a BOM, leading whitespace, HTML comments or an XML prolog.
function looksLikeHtmlDocument(text) {
  const prologue = /(?:\s+|<!--[\s\S]*?-->|<\?xml\b[\s\S]*?\?>)/iy;
  let offset = 0;
  while (prologue.exec(text)) offset = prologue.lastIndex;
  const opener = /(?:<!doctype\s+html(?=[\s>])|<html(?=[\s/>]))/iy;
  opener.lastIndex = offset;
  return opener.test(text);
}

function mediaType(value) {
  let mime;
  try { mime = new MIMEType(value ?? ''); }
  catch { throw unsupported('A supported source Content-Type is required.'); }
  const charset = mime.params.get('charset');
  if (charset !== null && !/^(?:utf-?8|us-ascii)$/i.test(charset)) {
    throw unsupported('The source response must use UTF-8.');
  }
  return mime.essence;
}

// Decode incrementally and fatally, including a final flush for a truncated
// code point at EOF. Keep a literal BOM rather than changing the source identity.
function utf8Sink(onText, end, limit) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function decode(bytes, stream) {
    let text;
    try { text = decoder.decode(bytes, { stream }); }
    catch { throw unsupported('The source response is not valid UTF-8.'); }
    if (text.includes('\0')) throw unsupported('The source response contains a NUL character.');
    if (text) onText(text);
  }
  return { limit, write: bytes => decode(bytes, true), end() { decode(undefined, false); return end(); } };
}

function rawSink() {
  const chunks = [];
  return utf8Sink(text => chunks.push(text), () => {
    const source = documentText(chunks.join(''), true);
    if (looksLikeHtmlDocument(source)) throw unsupported('The raw source response is an HTML document.');
    return { source };
  }, SOURCE_BYTES);
}

// Only the repository identity is interpreted. The provider owns the spelling
// of the entire ref/path suffix (in particular, a ref can itself contain '/').
function repository(url, kind) {
  const path = url.pathname;
  let match;
  if (url.hostname === 'github.com') {
    match = /^\/([^/]+)\/([^/]+)\/(blob|raw)\/(.+)$/.exec(path);
    if (!match || match[3] !== kind) return null;
  } else if (kind === 'raw' && url.hostname === 'raw.githubusercontent.com') {
    match = /^\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
    if (!match) return null;
  } else return null;
  const owner = decodeURIComponent(match[1]);
  const repo = decodeURIComponent(match[2]);
  const suffix = decodeURIComponent(match.at(-1));
  if (![owner, repo].every(s => /^[a-z0-9_.-]+$/i.test(s)) || suffix.includes('\\') ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(suffix)) throw rawButtonError();
  return `${owner}/${repo}`.toLowerCase();
}

function htmlSink(url, blobRepository) {
  const stack = [], chunks = [];
  let candidates = 0, selectedDepth = 0, bytes = 0, rawHref;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (stack.length >= MAX_HTML_DEPTH) throw sourceError('too_large', 'The embedding page is nested too deeply.');
      const parent = stack.at(-1);
      stack.push(name);
      if (blobRepository) {
        if (name !== 'a' || attrs['data-testid'] !== 'raw-button') return;
        if (++candidates !== 1 || !attrs.href) throw rawButtonError();
        rawHref = attrs.href;
      } else if (name === 'code' && parent === 'pre' &&
                 /(?:^|[\t\n\f\r ])language-scroll(?:[\t\n\f\r ]|$)/.test(attrs.class ?? '')) {
        if (++candidates !== 1) throw markerError();
        selectedDepth = stack.length;
      }
    },
    ontext(text) {
      if (!selectedDepth) return;
      bytes += Buffer.byteLength(text);
      if (bytes > SOURCE_BYTES) throw sizeError();
      chunks.push(text);
    },
    onclosetag() {
      if (selectedDepth === stack.length) selectedDepth = 0;
      stack.pop();
    },
  }, { decodeEntities: true, xmlMode: false });
  return utf8Sink(text => parser.write(text), () => {
    parser.end();
    if (blobRepository) {
      if (candidates !== 1) throw rawButtonError();
      const next = parseSourceUrl(rawHref, url);
      if (repository(next, 'raw') !== blobRepository) throw rawButtonError();
      return { next: next.href, rawRepository: blobRepository };
    }
    if (candidates !== 1) throw markerError();
    return { source: documentText(chunks.join(''), true) };
  });
}

// The HTTP boundary has already strictly decoded the outer form exactly once.
// Only a recognized playground URL has a second, independently encoded layer.
export async function resolveSource(input, deps = {}) {
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Reflect.ownKeys(input) : [];
  if (keys.length !== 1 || (keys[0] !== 'source' && keys[0] !== 'url')) {
    throw sourceError('bad_input', 'Supply exactly one source or url field.');
  }
  if (keys[0] === 'source') return documentText(input.source, false);
  const inline = playgroundDocument(input.url);
  if (inline !== undefined) return inline;

  const get = createSourceTransport(deps);
  let target = input.url, rawRepository = null;
  for (;;) {
    const result = await get(target, (url, status, header) => {
      const blobRepository = repository(url, 'blob');
      if (REDIRECTS.has(status)) {
        const location = header('location');
        if (!location) throw sourceError('upstream_failed', 'The source redirect has no destination.');
        const next = parseSourceUrl(location, url);
        if ((rawRepository && repository(next, 'raw') !== rawRepository) ||
            (blobRepository && repository(next, 'blob') !== blobRepository)) throw rawButtonError();
        // Discard redirect bodies but still charge their bytes to the session.
        return { end: () => ({ next: next.href, rawRepository }) };
      }
      if (status !== 200) throw sourceError('upstream_failed', 'The source server did not return a successful document.');
      const type = mediaType(header('content-type'));
      if (!blobRepository && RAW_TYPES.has(type)) return rawSink();
      if (!rawRepository && type === 'text/html') return htmlSink(url, blobRepository);
      throw unsupported('The response is not a supported Scroll source representation.');
    });
    if ('source' in result) return result.source;
    target = result.next;
    rawRepository = result.rawRepository;
  }
}
