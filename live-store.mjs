// Read side of the operator store. It needs neither the source tree nor a broker.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// These identities are part of the operator's review, not choices made by a
// request, the broker, or a file in the store. The reader uses no source files.
const external = Object.freeze([]);
export const reviewedPrograms = Object.freeze({
  greeting: Object.freeze({
    format: 'scryer-greeting-bundle/1',
    source: Object.freeze({ path: 'examples/greeting.scroll', sha256: '72d20cccc89126245c7e7e8518ca29f403a94b43d76bdd6aa9e5f114b928eadf' }),
    htmlSha256: 'b4fc4efb5e402c52e6c5cd891f7d2ce39aad81ee6127fec28b9eb541fb497fe9',
    assets: Object.freeze({
      inlineStyleSha256: '59b23b391cca343f8446075c21fd721dd407bd0cb21da907143ae213157cff80',
      inlineScriptSha256: '3ba7a9a9ba24cf0982b16fb8f52a089863f090884f7c1d31d9222899c10d205c',
      external,
    }),
  }),
  'family-feud': Object.freeze({
    format: 'scryer-reviewed-bundle/2',
    source: Object.freeze({
      path: 'examples/family-feud.scroll', sha256: '62419dcba12fb03456a5bc8f6da0429665b435d323fe8357c84457d48014e82c',
      // The URL identifies the import; the digest identifies the local,
      // networkless adaptation used in place of that remote file.
      imports: Object.freeze([Object.freeze({
        url: 'https://scroll.surf/microlangs/familyFeud.parsers',
        path: 'worker/familyFeud.parsers', sha256: '89d0193e3b1f3c3eb6fc57ae28cfa01b22f974ea61ec03c3feda2347b052e35a',
      })]),
    }),
    htmlSha256: '1ff4f3d3060addd49d8f1097d740e467b23b28f39e9f59f774e1c87ed9baa233',
    assets: Object.freeze({
      inlineStyleSha256: '9f554049fa4ed5ca250ce06b7aea4505da32e221d12d18f43e3396d33b0dbc13',
      inlineScriptSha256: 'a86ad0956fb8807101dc9ad3b8e4a26c58c16691f968f9358a3ce0e34618fb64',
      external,
    }),
  }),
});
const reviewsBySource = new Map(Object.values(reviewedPrograms).map(p => [p.source.sha256, p]));
export const limits = Object.freeze({ 'index.html': 2 * 1024 ** 2, 'poster.png': 599_999, 'preview.mp4': 16 * 1024 ** 2 });
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const isDigest = s => typeof s === 'string' && s.length === 64 && /^[a-f0-9]{64}$/.test(s);
const missing = () => Object.assign(new Error('Revision not found.'), { status: 404 });
const disabled = () => Object.assign(new Error('Revision disabled.'), { status: 410 });
const corrupt = () => new Error('Invalid or damaged live bundle.');

// No caller or manifest supplies a filename. All records are immediate children of
// one directory; only the publication record is mutable. Its initial creation is
// the commit point for a fully written bundle, and binds one input to one revision.
export function buildKey({ format, source }, engine, html) {
  // Keep the Greeting key: existing disable records bind to this identity.
  const identity = [format, source.path, source.sha256, engine, html];
  for (const dep of source.imports ?? []) identity.push(dep.sha256);
  return sha256(JSON.stringify(identity));
}
function recordPath(root, id, suffix) {
  if (!isDigest(id)) throw missing();
  return join(root, id + suffix);
}
export const blobPath = (root, id) => recordPath(root, id, '.blob');
export const manifestPath = (root, id) => recordPath(root, id, '.json');
export const statePath = (root, key) => recordPath(root, key, '.state');

export function storePath(store) {
  if (typeof store !== 'string' || !store.length || store.includes('\0') || store.split(sep).includes('..'))
    throw new Error('Expected an operator store path without traversal.');
  const root = resolve(store);
  if (root === parse(root).root) throw new Error('Use a dedicated store directory.');
  return root;
}
export async function checkStoreParent(root) {
  // Walk from the trusted filesystem root. Do not create/open anything through
  // a symlink or an ancestor where unrelated writers could substitute the store.
  let p = parse(root).root;
  for (const part of dirname(root).slice(p.length).split(sep).filter(Boolean)) {
    p = join(p, part);
    const st = await lstat(p);
    if (!st.isDirectory() || ((st.mode & 0o022) && !(st.mode & 0o1000)))
      throw new Error('Store ancestors must be real directories under trusted control.');
  }
}
export async function checkStore(root) {
  await checkStoreParent(root);
  const st = await lstat(root);
  if (!st.isDirectory() || (st.mode & 0o022))
    throw new Error('Expected a canonical, operator-writable-only store directory.');
}

export async function readBounded(path, limit, { expectedSize, privateWriter = true } = {}) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || (privateWriter && (st.mode & 0o022)) || !Number.isSafeInteger(st.size) ||
        st.size < 1 || st.size > limit || (expectedSize !== undefined && st.size !== expectedSize)) throw corrupt();
    // No readFile on a mutable/untrusted length. A truncated or growing file
    // never yields a partial success or an allocation beyond the byte budget.
    const body = Buffer.allocUnsafe(st.size);
    for (let pos = 0; pos < body.length;) {
      const { bytesRead } = await fd.read(body, pos, body.length - pos, pos);
      if (!bytesRead) throw corrupt();
      pos += bytesRead;
    }
    if ((await fd.stat()).size !== body.length) throw corrupt();
    return body;
  } finally { await fd.close(); }
}

export const stateBytes = (id, enabled) => Buffer.from(`${id} ${enabled ? 'enabled' : 'disabled'}\n`);
export async function readState(root, key) {
  let body;
  try { body = await readBounded(statePath(root, key), 80); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const id = body.toString('latin1', 0, 64);
  if (isDigest(id)) {
    for (const enabled of [true, false]) if (body.equals(stateBytes(id, enabled))) return { id, enabled };
  }
  throw corrupt();
}

const memberName = name => typeof name === 'string' && Object.hasOwn(limits, name);
const exact = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (s, n) => typeof s === 'string' && s.length <= 2 * n && !s.includes('\0') && s.isWellFormed() && [...s].length <= n;
function parseManifest(bytes, id) {
  if (sha256(bytes) !== id) throw corrupt();
  let m;
  try { m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw corrupt(); }
  return validateManifest(m);
}
export function validateManifest(m) {
  const review = reviewsBySource.get(m?.source?.sha256);
  if (!review || m.format !== review.format || !exact(m, ['format', 'source', 'engine', 'assets', 'title', 'description', 'files']) ||
      !isDeepStrictEqual(m.source, review.source) || !isDigest(m.engine) || !isDeepStrictEqual(m.assets, review.assets) ||
      !text(m.title, 160) || !text(m.description, 320) || !exact(m.files, Object.keys(limits)) ||
      m.files['index.html']?.sha256 !== review.htmlSha256) throw corrupt();
  for (const [name, f] of Object.entries(m.files)) {
    if (!exact(f, ['sha256', 'size']) || !isDigest(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 1 || f.size > limits[name]) throw corrupt();
  }
  return m;
}

export async function readRecord(root, id) {
  let bytes;
  try { bytes = await readBounded(manifestPath(root, id), 8192); }
  catch (e) { if (e.code === 'ENOENT') throw missing(); throw e; }
  const manifest = parseManifest(bytes, id);
  const key = buildKey(manifest, manifest.engine, manifest.files['index.html'].sha256);
  const state = await readState(root, key);
  if (state?.id !== id) throw missing(); // Missing/uncommitted/losing concurrent writer.
  return { manifest, key, enabled: state.enabled };
}
export async function readMember(root, manifest, name) {
  if (!memberName(name)) throw missing();
  const { sha256: digest, size } = manifest.files[name];
  const body = await readBounded(blobPath(root, digest), limits[name], { expectedSize: size });
  if (sha256(body) !== digest) throw corrupt();
  return body;
}

export async function openRevision(store, id) {
  if (!isDigest(id)) throw missing();
  const root = storePath(store);
  try { await checkStore(root); } catch (e) { if (e.code === 'ENOENT') throw missing(); throw e; }
  const { manifest, key, enabled } = await readRecord(root, id);
  if (!enabled) throw disabled();
  return {
    sourceSha256: manifest.source.sha256, title: manifest.title, description: manifest.description,
    async read(name) {
      if (!memberName(name)) throw missing();
      await checkStore(root);
      const body = await readMember(root, manifest, name);
      // Even an already-open handle cannot release bytes after a completed disable.
      const state = await readState(root, key);
      if (state?.id !== id) throw missing();
      if (!state.enabled) throw disabled();
      return body;
    },
  };
}
