import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'tldts';
import { embedPage, sharePage, videoPage } from './live-pages.mjs';
import { openRevision } from './live-store.mjs';

const html = 'text/html; charset=utf-8';
const sealed = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// frame-ancestors checks *every* ancestor, including the independent site
// around the wrapper. Limiting it to PUBLIC_ORIGIN would break nested embeds.
// The child stays opaque even when navigated directly. The reviewed document
// needs its inline scripts and CSS, but no fetches, workers or external assets.
const programPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors https:";
const permissions = [
  'accelerometer', 'bluetooth', 'camera', 'clipboard-read', 'clipboard-write', 'display-capture',
  'fullscreen', 'geolocation', 'gyroscope', 'hid', 'idle-detection', 'local-fonts', 'magnetometer',
  'microphone', 'midi', 'payment', 'publickey-credentials-create', 'publickey-credentials-get',
  'screen-wake-lock', 'serial', 'speaker-selection', 'storage-access', 'usb', 'web-share', 'xr-spatial-tracking',
].map(feature => `${feature}=()`).join(', ');

function siteOrigin(value, name) {
  const invalid = () => new Error(`${name} must be a canonical HTTPS origin with a registrable DNS name.`);
  if (typeof value !== 'string' || !URL.canParse(value)) throw invalid();
  const url = new URL(value);
  if (url.protocol !== 'https:' || (value !== url.origin && value !== url.origin + '/') || url.port === '0' ||
      url.hostname.length > 253 || !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw invalid();

  // Use the pinned ICANN PSL, including multi-label suffixes, wildcard rules
  // and exceptions. Deliberately do not count tenants of one private suffix
  // as independently registered operator sites. Reserved dev names are explicit.
  const { domain, isIcann, isIp, publicSuffix } = parse(url.hostname, { allowPrivateDomains: false });
  if (isIp || !domain || (!isIcann && !['test', 'localhost'].includes(publicSuffix))) throw invalid();
  return { url, site: domain };
}

function matchRoute(role, target) {
  if (role === 'runtime') {
    const m = /^\/program\/([0-9a-f]{64})$/.exec(target);
    return m && { id: m[1], kind: 'program' };
  }
  if (target === '/app/interactive') return { kind: 'catalog' };
  const embed = /^\/embed\/app\/([0-9a-f]{64})$/.exec(target);
  if (embed) return { id: embed[1], kind: 'embed' };
  const app = /^\/app\/([0-9a-f]{64})(?:\/(video|poster\.png|preview\.mp4|x))?$/.exec(target);
  return app && { id: app[1], kind: app[2] ?? 'share' };
}

function byteRange(value, size) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!m || (!m[1] && !m[2])) return null;
  const first = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const last = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return first <= last ? [first, last] : null;
}

function send(req, res, status, type, body, policy, headers) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': type, 'Content-Length': Buffer.byteLength(body),
    'Content-Security-Policy': policy, 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'X-DNS-Prefetch-Control': 'off', ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const messages = {
  404: 'Not found.', 405: 'Method not allowed.', 410: 'This app revision is disabled.',
  416: 'Byte range not satisfiable.', 421: 'Misdirected request.', 500: 'Could not read this app revision.',
};
function fail(req, res, status, headers) {
  send(req, res, status, 'text/plain; charset=utf-8', messages[status] + '\n', sealed, { 'X-Frame-Options': 'DENY', ...headers });
}

export function createLiveHandler({ role, store, publicOrigin, runtimeOrigin, xCardRevisions = [] }, lookup = openRevision) {
  if (role !== 'web' && role !== 'runtime') throw new Error('Usage: node live-serve.mjs web|runtime');
  if (typeof store !== 'string' || !store.trim() || store.includes('\0')) throw new Error('LIVE_STORE is required.');
  if (!Array.isArray(xCardRevisions) || xCardRevisions.length > 16 || !xCardRevisions.every(id => typeof id === 'string' && id.length === 64 && /^[0-9a-f]+$/.test(id)))
    throw new Error('Configure at most 16 exact interactive revisions.');
  const selected = new Set(xCardRevisions);
  const root = resolve(store);
  const web = siteOrigin(publicOrigin, 'PUBLIC_ORIGIN'), runtime = siteOrigin(runtimeOrigin, 'LIVE_RUNTIME_ORIGIN');
  if (web.site === runtime.site) throw new Error('PUBLIC_ORIGIN and LIVE_RUNTIME_ORIGIN must use separate registrable sites.');
  const expected = role === 'web' ? web.url : runtime.url;
  return async function serve(req, res) {
    const host = req.headers.host?.toLowerCase();
    if (host !== expected.host && (expected.port || host !== `${expected.hostname}:443`)) return fail(req, res, 421);
    // Match the raw request target: no query, decode, redirect, directory index
    // or user-supplied filename. Neither role uses Cookie, Authorization or any
    // forwarded identity, personalizes a response, or sets cookies.
    const route = matchRoute(role, req.url);
    if (!route || (route.kind === 'x' && !selected.has(route.id))) return fail(req, res, 404);
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(req, res, 405, { Allow: 'GET, HEAD' });
    try {
      const { id, kind } = route;
      if (kind === 'catalog') {
        const apps = [];
        for (const revision of selected) {
          try {
            const { title, sourceSha256 } = await lookup(root, revision);
            apps.push({ title, revision, sourceSha256 });
          } catch (error) {
            if (![404, 410].includes(error.status)) throw error;
          }
        }
        return send(req, res, 200, 'application/json; charset=utf-8', JSON.stringify({ apps }), sealed);
      }
      const revision = await lookup(root, id);
      if (res.destroyed) return;
      if (kind === 'program') {
        const body = await revision.read('index.html');
        return send(req, res, 200, html, body, programPolicy, {
          'Permissions-Policy': permissions, 'Cross-Origin-Opener-Policy': 'same-origin',
        });
      }
      if (kind === 'poster.png' || kind === 'preview.mp4') {
        let bytes = await revision.read(kind), status = 200;
        const headers = { 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'X-Frame-Options': 'DENY' };
        const range = req.headers.range;
        // Only GET has Range semantics. We publish no If-Range validator and
        // do not generate multipart bodies; send the full representation then.
        if (req.method === 'GET' && range && /^bytes=/i.test(range) && !range.includes(',') && req.headers['if-range'] === undefined) {
          const bounds = byteRange(range, bytes.length);
          if (!bounds) return fail(req, res, 416, { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${bytes.length}` });
          const [first, last] = bounds;
          headers['Content-Range'] = `bytes ${first}-${last}/${bytes.length}`;
          bytes = bytes.subarray(first, last + 1);
          status = 206;
        }
        return send(req, res, status, kind === 'preview.mp4' ? 'video/mp4' : 'image/png', bytes, sealed, headers);
      }
      const info = { id, title: revision.title, description: revision.description, publicOrigin: web.url.origin, runtimeOrigin: runtime.url.origin };
      const share = kind === 'share' || kind === 'x';
      const { body, policy } = share ? sharePage({ ...info, offerX: selected.has(id), interactive: kind === 'x' }) : kind === 'embed' ? embedPage(info) : videoPage(info);
      const headers = share ? { 'X-Frame-Options': 'DENY' } : kind === 'embed' ? { 'Permissions-Policy': permissions } : {};
      return send(req, res, 200, html, body, policy, headers);
    } catch (error) {
      return fail(req, res, error?.status === 404 || error?.status === 410 ? error.status : 500);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node live-serve.mjs web|runtime');
    const role = process.argv[2];
    const handler = createLiveHandler({ role, store: process.env.LIVE_STORE, publicOrigin: process.env.PUBLIC_ORIGIN, runtimeOrigin: process.env.LIVE_RUNTIME_ORIGIN, xCardRevisions: process.env.LIVE_X_CARD_REVISIONS?.split(',') });
    const port = process.env.PORT ?? (role === 'web' ? '8788' : '8789');
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('PORT must be a TCP port number.');
    const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 15000 }, handler);
    server.maxConnections = 16;
    server.maxRequestsPerSocket = 1;
    server.setTimeout(15000);
    server.on('error', error => { console.error(`Live listener failed: ${error.code}`); process.exitCode = 1; });
    server.listen(Number(port), '127.0.0.1', () => console.log(`Scryer live ${role} listening on 127.0.0.1:${server.address().port}`));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
