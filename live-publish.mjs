import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brokerClient } from './broker-client.mjs';
import { socialPoster } from './social-poster.mjs';
import { validateTimeline } from './timeline.mjs';
import {
  blobPath, buildKey, checkStore, checkStoreParent, isDigest, limits, manifestPath, readBounded, readMember,
  readRecord, readState, reviewedPrograms, sha256, stateBytes, statePath, storePath, validateManifest,
} from './live-store.mjs';

const usage = 'Usage: node live-publish.mjs publish STORE [greeting|family-feud] | disable STORE REVISION | enable STORE REVISION';

async function reviewedInput(file, label) {
  // Only fixed paths in the installed release. An import URL names the parser
  // being substituted by the networkless compiler; it is never fetched here.
  const bytes = await readBounded(new URL(file.path, import.meta.url), 256 * 1024, { privateWriter: false });
  if (sha256(bytes) !== file.sha256) throw new Error(`${label} differs from the reviewed bytes.`);
  return bytes;
}

async function syncDirectory(root) {
  const fd = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}

// Same-directory temporary + hard link installs bytes only if absent, including
// under concurrent publishers. Only an explicit enable/disable can use rename.
async function install(path, bytes, replace = false) {
  const temp = join(dirname(path), `.pending-${randomUUID()}`);
  const fd = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o444);
  let renamed = false;
  try {
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    if (replace) { await rename(temp, path); renamed = true; }
    else {
      try { await link(temp, path); }
      catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    }
    return true;
  } finally { if (!renamed) await unlink(temp); }
}
async function putImmutable(path, bytes) {
  if (!await install(path, bytes) && !(await readBounded(path, bytes.length)).equals(bytes))
    throw new Error('Refusing to replace an existing store object.');
}
async function checkMembers(root, manifest) {
  for (const name of Object.keys(limits)) await readMember(root, manifest, name);
}
async function existingBuild(root, key) {
  const state = await readState(root, key);
  if (!state) return null;
  const record = await readRecord(root, state.id);
  if (record.key !== key) throw new Error('Publication record has the wrong build identity.');
  await checkMembers(root, record.manifest);
  return state.id; // Deliberately includes disabled revisions; never change the switch here.
}

export async function publishReviewed(store, { program = 'greeting', worker = brokerClient(), signal = AbortSignal.timeout(480_000) } = {}) {
  if (typeof program !== 'string' || !Object.hasOwn(reviewedPrograms, program)) throw new Error(usage);
  const review = reviewedPrograms[program];
  const root = storePath(store);
  await checkStoreParent(root);
  try { await mkdir(root, { mode: 0o755 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  await checkStore(root);
  const source = await reviewedInput(review.source, `${program} source`);
  for (const dep of review.source.imports ?? []) await reviewedInput(dep, 'Packaged parser');
  if (!isDigest(review.htmlSha256)) throw new Error('This program has no reviewed compiler output.');
  const engine = await worker.engine(signal);
  if (!isDigest(engine)) throw new Error('Expected an image-versioned Scryer broker.');
  const key = buildKey(review, engine, review.htmlSha256);
  const existing = await existingBuild(root, key);
  if (existing) return existing;

  const compiled = await worker.compile(source.toString('utf8'), engine, signal);
  const { html, title, description } = compiled ?? {};
  if (typeof html !== 'string' || Buffer.byteLength(html) > limits['index.html'] || sha256(html) !== review.htmlSha256)
    throw new Error('Refusing unreviewed compiled HTML or dependencies.');
  const timeline = validateTimeline(compiled.timeline);
  if (program === 'greeting' && !timeline.steps.length) throw new Error('Greeting desk preview needs its reviewed replay.');
  if (program === 'family-feud' && (timeline.steps.length || timeline.posterMs !== 0 || timeline.durationMs !== 3000))
    throw new Error('Family Feud uses the default on-load preview, not a replay.');
  // Both captures receive the very same compiled envelope, including its replay.
  // Only the compiler's browser document goes into index.html, never the timeline.
  const poster = await socialPoster(await worker.capture(compiled, 'png', engine, signal), signal);
  const preview = await worker.capture(compiled, 'mp4', engine, signal);
  // Codec, dimensions, frame count, duration and fast-start checks run inside the
  // existing capture worker and broker. No external media tooling in the publisher.
  if (!Buffer.isBuffer(preview) || preview.length < 12 || preview.length > limits['preview.mp4'] || preview.toString('latin1', 4, 8) !== 'ftyp')
    throw new Error('Unexpected capture MP4.');
  const members = { 'index.html': Buffer.from(html), 'poster.png': poster, 'preview.mp4': preview };
  const files = Object.fromEntries(Object.entries(members).map(([name, body]) => [name, { sha256: sha256(body), size: body.length }]));
  // The complete document pin binds its reviewed inline assets too. There is
  // no HTML scraping, dependency resolution or rendering on the operator host.
  const manifest = validateManifest({ format: review.format, source: review.source, engine,
    assets: review.assets, title, description, files });
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n');
  const id = sha256(bytes);
  signal.throwIfAborted();
  await checkStore(root);
  for (const [name, body] of Object.entries(members)) await putImmutable(blobPath(root, files[name].sha256), body);
  await putImmutable(manifestPath(root, id), bytes);
  await syncDirectory(root); // Payload and manifest durable before the commit record.
  if (!await install(statePath(root, key), stateBytes(id, true))) {
    // Another publisher won. Its captures may differ; keep its verified bytes
    // and its existing enablement, never replace it with this attempt's output.
    const winner = await existingBuild(root, key);
    if (!winner) throw new Error('Publication record disappeared.');
    return winner;
  }
  await syncDirectory(root);
  return id;
}

export async function setRevisionEnabled(store, id, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('Expected an explicit enable or disable action.');
  const root = storePath(store);
  await checkStore(root);
  const record = await readRecord(root, id);
  if (record.enabled === enabled) return;
  if (enabled) await checkMembers(root, record.manifest);
  await install(statePath(root, record.key), stateBytes(id, enabled), true);
  await syncDirectory(root);
}

async function main(args) {
  const [action, store, value] = args;
  if (action === 'publish' && (args.length === 2 || args.length === 3)) {
    process.stdout.write(await publishReviewed(store, { program: value }) + '\n');
  } else if ((action === 'disable' || action === 'enable') && args.length === 3 && isDigest(value)) {
    await setRevisionEnabled(store, value, action === 'enable');
  } else throw new Error(usage);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message || 'Publication failed.'); process.exitCode = 1; });
}
