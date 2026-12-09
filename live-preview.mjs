// Workstation preview only. No CA installation, DNS changes, or public listener.
import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createLiveHandler } from './live-serve.mjs';
import { openRevision } from './live-store.mjs';

const [store, ids, certPath, keyPath, mode, ...extra] = process.argv.slice(2);
const revisions = ids?.split(',') ?? [];
if (!store || !revisions.length || revisions.length > 16 || !revisions.every(id => /^[0-9a-f]{64}$/.test(id)) || !certPath || !keyPath || (mode && mode !== '--studio') || extra.length) {
  console.error('Usage: node live-preview.mjs STORE REVISION[,REVISION...] CERT.pem KEY.pem [--studio]');
  process.exit(2);
}
const port = 9443;
const host = 'scryer.localhost', runtime = 'scroll-runtime.localhost';
const publicOrigin = `https://${host}:${port}`, runtimeOrigin = `https://${runtime}:${port}`;
for (const id of revisions) await openRevision(store, id);
const handlers = new Map([[host, 'web'], [runtime, 'runtime']].map(([name, role]) => [
  name, createLiveHandler({ role, store, publicOrigin, runtimeOrigin, xCardRevisions: revisions }),
]));
// Only the named web site can reach the local VM's Studio/media API. Pass no
// browser credentials and never forward arbitrary destinations or live routes.
function studio(req, res) {
  const target = req.url.split('?', 1)[0];
  const read = ['GET', 'HEAD'].includes(req.method);
  if (!(read && (target === '/' || /^\/(?:assets|examples|view|media)\//.test(target)) ||
        req.method === 'POST' && /^\/media\/render\.(png|gif|mp4)$/.test(target))) return false;
  const headers = {};
  for (const key of ['range', 'content-type', 'content-length', 'content-encoding']) if (req.headers[key] !== undefined) headers[key] = req.headers[key];
  const upstream = request({ hostname: '127.0.0.1', port: 8787, path: req.url, method: req.method, headers }, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
    reply.once('error', () => res.destroy());
  });
  upstream.on('error', () => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('Local renderer unavailable. Start ./start.sh studio.');
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
  return true;
}
const server = createServer({ cert: await readFile(certPath), key: await readFile(keyPath), minVersion: 'TLSv1.2' }, (req, res) => {
  const name = req.socket.servername;
  if (!handlers.has(name) || req.headers.host !== `${name}:${port}`) {
    res.writeHead(421, { 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (mode === '--studio' && name === host && studio(req, res)) return;
  handlers.get(name)(req, res);
});
server.listen(port, '127.0.0.1', () => console.log(`Local live app: ${publicOrigin}/app/${revisions[0]}${mode === '--studio' ? `\nStudio: ${publicOrigin}/` : ''}`));
