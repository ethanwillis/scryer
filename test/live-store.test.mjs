import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PNG } from 'pngjs';
import { publishReviewed, setRevisionEnabled } from '../live-publish.mjs';
import { openRevision, reviewedPrograms, validateManifest } from '../live-store.mjs';

const app = new URL('../', import.meta.url);
const source = await readFile(new URL('examples/greeting.scroll', app), 'utf8');
const feudSource = await readFile(new URL('examples/family-feud.scroll', app), 'utf8');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const engine = 'a'.repeat(64);
const run = promisify(execFile);
const cli = fileURLToPath(new URL('live-publish.mjs', app));

// Broker result fixture, not a fallback compiler. In this one reviewed document
// the three source literals appear verbatim in the isolated compiler's wrapper.
function literal(cue) {
  return source.split(`\n${cue}\n`)[1].split('\n\n')[0].split('\n').map(row => row.slice(1)).join('\n');
}
const html = `<!DOCTYPE html>\n<html lang="en">\n<body>\n${literal('html')}\n<style>${literal('css')}</style>\n<script>${literal('script')}</script>\n</body>\n</html>`;
const line = s => source.split('\n').indexOf(s) + 1;
const compiled = { html, title: 'Greeting desk', description: source.split('\n')[1].slice('description '.length), timeline: {
  version: 1, durationMs: 2500, posterMs: 1500, steps: [
    { atMs: 0, actions: [{ op: 'caption', text: 'Enter a name.', line: line('  caption Enter a name.') }] },
    { atMs: 500, actions: [{ op: 'fill', id: 'name', text: 'Ada', line: line('  fill #name {person}') }] },
    { atMs: 1000, actions: [{ op: 'click', id: 'greet', line: line('  click #greet') },
      { op: 'caption', text: 'The app greets Ada.', line: line('  caption The app greets {person}.') }] },
  ],
} };
const raster = { width: 1200, height: 630, data: Buffer.alloc(1200 * 630 * 4, 255) };
const png = PNG.sync.write(raster);
// Opaque transport fixture. The real worker/integration proof verifies H.264.
const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d000000096d6f6f7600000000096d64617400', 'hex');
function worker(overrides = {}) {
  return { engine: async () => engine, compile: async () => compiled,
    capture: async (_c, kind) => kind === 'png' ? png : mp4, ...overrides };
}
const noRender = worker({ compile: () => assert.fail('Published input was recompiled'), capture: () => assert.fail('Published input was recaptured') });
async function fixture(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'scryer-pub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: join(dir, 'store') };
}

test('one reviewed compile, two replay captures, only the standalone browser document published', async t => {
  const { store } = await fixture(t), calls = [];
  const raw = PNG.sync.write(raster, { deflateLevel: 0, deflateStrategy: 0 });
  assert.ok(raw.length >= 600_000);
  const w = worker({ engine: async () => { calls.push('engine'); return engine; },
    compile: async (input, expected) => { calls.push('compile'); assert.equal(input, source); assert.equal(expected, engine); return compiled; },
    capture: async (input, kind, expected) => {
      calls.push(kind); assert.equal(input, compiled); assert.equal(expected, engine); return kind === 'png' ? raw : mp4;
    } });
  const id = await publishReviewed(store, { worker: w });
  assert.deepEqual(calls, ['engine', 'compile', 'png', 'mp4']);
  const rev = await openRevision(store, id);
  assert.deepEqual(Object.keys(rev).sort(), ['description', 'read', 'sourceSha256', 'title']);
  assert.equal(rev.sourceSha256, hash(source));
  assert.equal(rev.title, compiled.title); assert.equal(rev.description, compiled.description);
  const doc = await rev.read('index.html'), poster = await rev.read('poster.png'), video = await rev.read('preview.mp4');
  assert.deepEqual(doc, Buffer.from(html)); assert.ok(!doc.includes('Ada')); assert.deepEqual(video, mp4);
  assert.ok(poster.length < 600_000);
  assert.deepEqual([poster.readUInt32BE(16), poster.readUInt32BE(20)], [1200, 630]);
  const bytes = await readFile(join(store, id + '.json')), m = JSON.parse(bytes);
  assert.equal(id, hash(bytes)); assert.equal(m.engine, engine);
  assert.deepEqual(m.source, { path: 'examples/greeting.scroll', sha256: hash(source) });
  assert.deepEqual(m.assets, { inlineStyleSha256: hash(literal('css')), inlineScriptSha256: hash(literal('script')), external: [] });
  for (const [name, body] of Object.entries({ 'index.html': doc, 'poster.png': poster, 'preview.mp4': video }))
    assert.deepEqual(m.files[name], { size: body.length, sha256: hash(body) });
  for (const name of ['manifest.json', '../index.html', '/index.html', 'INDEX.HTML', 'poster.png\0', '__proto__', null])
    await assert.rejects(rev.read(name), { status: 404 });
});

test('a v1 Greeting store needs no migration and a new publish cannot undo its old disable', async t => {
  const { dir, store } = await fixture(t);
  await mkdir(store);
  // Serialize the original schema, independent of the implementation's review
  // table; reordering even the nested fields would change an existing URL.
  const members = { 'index.html': Buffer.from(html), 'poster.png': png, 'preview.mp4': mp4 };
  const files = Object.fromEntries(Object.entries(members).map(([k, b]) => [k, { sha256: hash(b), size: b.length }]));
  const bytes = Buffer.from(JSON.stringify({
    format: 'scryer-greeting-bundle/1', source: { path: 'examples/greeting.scroll', sha256: hash(source) }, engine,
    assets: { inlineStyleSha256: hash(literal('css')), inlineScriptSha256: hash(literal('script')), external: [] },
    title: compiled.title, description: compiled.description, files,
  }) + '\n');
  const id = hash(bytes);
  for (const body of Object.values(members)) await writeFile(join(store, hash(body) + '.blob'), body, { mode: 0o444 });
  await writeFile(join(store, id + '.json'), bytes, { mode: 0o444 });
  const state = join(store, 'a44ea1c89fd5a5dc8515d9dc398cba1516db04f9ba45144ee096759ef6136f01.state');
  await writeFile(state, `${id} disabled\n`, { mode: 0o444 });

  assert.equal(await publishReviewed(store, { program: 'greeting', worker: noRender }), id);
  await assert.rejects(openRevision(store, id), { status: 410 });
  await setRevisionEnabled(store, id, true);
  assert.equal(await readFile(state, 'utf8'), `${id} enabled\n`);
  assert.deepEqual(await (await openRevision(store, id)).read('index.html'), members['index.html']);
  assert.equal(await publishReviewed(join(dir, 'fresh'), { worker: worker() }), id);
});

test('manifest validation binds each document and all dependencies to its own reviewed source', () => {
  for (const [name, review] of Object.entries(reviewedPrograms)) {
    const m = { format: review.format, source: structuredClone(review.source), engine, assets: structuredClone(review.assets),
      title: name, description: '', files: { 'index.html': { sha256: review.htmlSha256, size: 1024 },
        'poster.png': { sha256: hash(png), size: png.length }, 'preview.mp4': { sha256: hash(mp4), size: mp4.length } } };
    assert.equal(m.source.sha256, hash(name === 'greeting' ? source : feudSource));
    assert.equal(validateManifest(m), m);
    const other = reviewedPrograms[name === 'greeting' ? 'family-feud' : 'greeting'];
    const changes = [
      bad => { bad.format = other.format; }, bad => { bad.source.path = other.source.path; },
      bad => { bad.source.sha256 = other.source.sha256; }, bad => { bad.files['index.html'].sha256 = other.htmlSha256; },
      bad => { bad.assets.external.push('https://example.com/theme.css'); }, bad => { bad.assets = {}; },
      bad => { bad.files['preview.mp4'].size = 16 * 1024 ** 2 + 1; }, bad => { bad.files['app.js'] = bad.files['index.html']; },
    ];
    if (name === 'family-feud') changes.push(
      bad => { delete bad.source.imports; }, bad => { bad.source.imports.push(bad.source.imports[0]); },
      bad => { bad.source.imports[0].sha256 = engine; }, bad => { bad.source.imports[0].url += '?changed'; },
      bad => { bad.source.imports[0].path = '../parser'; },
    );
    for (const change of changes) {
      const bad = structuredClone(m);
      change(bad);
      assert.throws(() => validateManifest(bad), /damaged/);
    }
  }
});

test('republication is byte-idempotent; revocation affects the selected revision, even on an open handle', async t => {
  const { dir, store } = await fixture(t);
  const id = await publishReviewed(store, { worker: worker() });
  assert.equal(await publishReviewed(join(dir, 'second-copy'), { worker: worker() }), id);
  const other = await publishReviewed(store, { worker: worker({ engine: async () => 'b'.repeat(64) }) });
  assert.notEqual(other, id);
  const before = await openRevision(store, id);
  const initial = await before.read('index.html');
  await setRevisionEnabled(store, id, false);
  await setRevisionEnabled(store, id, false);
  assert.equal(await publishReviewed(store, { worker: noRender }), id);
  await assert.rejects(openRevision(store, id), { status: 410 });
  for (const name of ['index.html', 'poster.png', 'preview.mp4']) await assert.rejects(before.read(name), { status: 410 });
  assert.deepEqual(await (await openRevision(store, other)).read('preview.mp4'), mp4);
  await setRevisionEnabled(store, id, true);
  assert.deepEqual(await (await openRevision(store, id)).read('index.html'), initial);
  for (const bad of [undefined, id.toUpperCase(), id + '\n', '../' + id, '3'.repeat(63), 'e'.repeat(64)])
    await assert.rejects(openRevision(store, bad), { status: 404 });
  await assert.rejects(setRevisionEnabled(store, 'e'.repeat(64), true), { status: 404 });
});

test('a late publisher cannot replace the winner or undo a concurrent disable', async t => {
  const { store } = await fixture(t), started = Promise.withResolvers(), release = Promise.withResolvers();
  const late = publishReviewed(store, { worker: worker({ capture: async (_c, kind) => {
    if (kind === 'png') return png;
    started.resolve(); await release.promise;
    const alternate = Buffer.from(mp4); alternate[alternate.length - 1] ^= 1;
    return alternate;
  } }) });
  try {
    await Promise.race([started.promise, late.then(() => assert.fail('Publication bypassed pending capture'))]);
    assert.deepEqual(await readdir(store), []);
    const winner = await publishReviewed(store, { worker: worker() });
    await setRevisionEnabled(store, winner, false);
    release.resolve(); assert.equal(await late, winner);
    await assert.rejects(openRevision(store, winner), { status: 410 });
    for (const file of await readdir(store)) if (file.endsWith('.json') && file !== winner + '.json')
      await assert.rejects(openRevision(store, file.slice(0, -5)), { status: 404 }, 'An uncommitted manifest must not be addressable');
    await setRevisionEnabled(store, winner, true);
    assert.deepEqual(await (await openRevision(store, winner)).read('preview.mp4'), mp4);
  } finally { release.resolve(); await Promise.allSettled([late]); }
});

test('no commit on unreviewed payload, unsupported dependency, invalid engine, replay or media failure', async t => {
  const { store } = await fixture(t);
  for (const [change, err] of [
    [{ engine: async () => 'latest' }, /image-versioned/],
    [{ compile: async () => ({ ...compiled, html: html.replace('</body>', '<link rel="stylesheet" href="theme.css"></body>') }) }, /unreviewed/],
    [{ compile: async () => ({ ...compiled, html: html.replace('Say hello', 'Hi') }) }, /unreviewed/],
    [{ compile: async () => ({ ...compiled, timeline: { ...compiled.timeline, steps: [] } }) }, /replay/],
    [{ capture: async () => Buffer.from('not a poster') }, /PNG/],
    [{ capture: async (_c, kind) => kind === 'png' ? png : Buffer.alloc(16 * 1024 ** 2 + 1) }, /MP4/],
    [{ capture: async (_c, kind) => { if (kind === 'png') return png; throw new Error('Capture interrupted'); } }, /interrupted/],
  ]) {
    await assert.rejects(publishReviewed(store, { worker: worker(change) }), err);
    assert.deepEqual(await readdir(store), []);
  }
});

test('integrity and size failures are closed, never repaired by replacement or re-enabling', async t => {
  const { store } = await fixture(t);
  const id = await publishReviewed(store, { worker: worker() });
  const file = join(store, hash(html) + '.blob');
  const changed = Buffer.from(html); changed[0] ^= 1;
  await chmod(file, 0o600); await writeFile(file, changed);
  await assert.rejects((await openRevision(store, id)).read('index.html'), /damaged/);
  await assert.rejects(publishReviewed(store, { worker: noRender }), /damaged/);
  assert.deepEqual(await readFile(file), changed);
  await setRevisionEnabled(store, id, false); // A damaged bundle can still be withdrawn.
  await truncate(file, 2 * 1024 ** 2 + 1);
  await assert.rejects(setRevisionEnabled(store, id, true), /damaged/);
  await assert.rejects(openRevision(store, id), { status: 410 });
  const manifest = join(store, id + '.json');
  await chmod(manifest, 0o600); await writeFile(manifest, '{}\n');
  await assert.rejects(openRevision(store, id), /damaged/);
});

test('the store never follows links in the path, member, manifest or revocation record', async t => {
  const { dir, store } = await fixture(t);
  const id = await publishReviewed(store, { worker: worker() });
  const alias = join(dir, 'alias'); await symlink(store, alias, 'dir');
  const aliasParent = join(dir, 'parent'); await symlink(dir, aliasParent, 'dir');
  for (const path of [alias, join(aliasParent, 'store'), dir + '/store/../store']) {
    await assert.rejects(openRevision(path, id)); await assert.rejects(publishReviewed(path, { worker: noRender }));
  }
  const state = (await readdir(store)).find(n => n.endsWith('.state'));
  for (const name of [hash(html) + '.blob', id + '.json', state]) {
    const dest = join(store, name), elsewhere = join(dir, 'outside');
    await rename(dest, elsewhere); await symlink(elsewhere, dest);
    // Even a link to exactly the expected bytes isn't a store member.
    await assert.rejects(async () => (await openRevision(store, id)).read('index.html'));
    await assert.rejects(publishReviewed(store, { worker: noRender }));
    if (name === state) await assert.rejects(setRevisionEnabled(store, id, false));
    await unlink(dest); await rename(elsewhere, dest);
  }
  const collision = join(dir, 'collision'); await mkdir(collision);
  const occupied = join(collision, hash(html) + '.blob'); await writeFile(occupied, 'keep');
  await assert.rejects(publishReviewed(collision, { worker: worker() }), /replace/);
  assert.deepEqual(await readdir(collision), [hash(html) + '.blob']); assert.equal(await readFile(occupied, 'utf8'), 'keep');
});

test('local CLI uses socket-local broker operations, returns only the ID, and toggles without a broker', async t => {
  const { dir, store } = await fixture(t), calls = [];
  const socket = join(dir, 'ipc');
  let captureEngine = engine;
  const broker = http.createServer(async (req, res) => {
    const chunks = []; for await (const part of req) chunks.push(part);
    calls.push([req.method, req.url, Buffer.concat(chunks).toString()]);
    const reply = { '/engine': JSON.stringify({ engine }), '/compile': JSON.stringify(compiled), '/capture/png': png, '/capture/mp4': mp4 }[req.url];
    res.writeHead(reply ? 200 : 404, { 'x-scryer-engine': req.url === '/capture/mp4' ? captureEngine : engine }); res.end(reply);
  });
  await new Promise((ok, fail) => broker.once('error', fail).listen(socket, ok));
  const cmd = (args, sock = socket) => run(process.execPath, [cli, ...args], { env: { ...process.env, SCRYER_SOCKET: sock } });
  try {
    const published = await cmd(['publish', store]);
    assert.match(published.stdout, /^[0-9a-f]{64}\n$/); assert.equal(published.stderr, '');
    const id = published.stdout.trim();
    assert.equal(calls.length, 4); assert.deepEqual(calls[0], ['GET', '/engine', '']); assert.deepEqual(calls[1], ['POST', '/compile', source]);
    for (const [i, fmt] of ['png', 'mp4'].entries()) {
      const [method, url, body] = calls[i + 2];
      assert.equal(method, 'POST'); assert.equal(url, '/capture/' + fmt); assert.deepEqual(JSON.parse(body), compiled);
    }
    const offline = join(dir, 'absent.sock');
    assert.equal((await cmd(['disable', store, id], offline)).stdout, '');
    await assert.rejects(openRevision(store, id), { status: 410 });
    assert.equal((await cmd(['enable', store, id], offline)).stdout, '');
    assert.equal((await openRevision(store, id)).title, 'Greeting desk');
    assert.equal((await cmd(['publish', store, 'greeting'])).stdout, published.stdout);
    const afterGreeting = calls.length;
    for (const args of [['other.scroll'], ['__proto__'], ['family-feud', '/tmp/other.scroll']])
      await assert.rejects(cmd(['publish', store, ...args]), e => e.stdout === '' && /Usage:/.test(e.stderr));
    assert.equal(calls.length, afterGreeting);
    // This broker returns the wrong (but valid, independently reviewed Greeting)
    // HTML. Selecting the game must compile the exact game bytes and refuse it.
    await assert.rejects(cmd(['publish', store, 'family-feud']), e => e.stdout === '' && /unreviewed compiled HTML/.test(e.stderr));
    assert.deepEqual(calls.slice(afterGreeting), [['GET', '/engine', ''], ['POST', '/compile', feudSource]]);
    captureEngine = 'b'.repeat(64);
    const drifted = join(dir, 'drifted');
    await assert.rejects(cmd(['publish', drifted]), e => e.code === 1 && e.stdout === '');
    assert.deepEqual(await readdir(drifted), []);
  } finally { await new Promise(done => broker.close(done)); }
});

test('local source or parser drift is refused before contacting the broker', async t => {
  const { dir, store } = await fixture(t), copy = join(dir, 'live-publish.mjs');
  // Relocate only the CLI so import.meta.url points at test-owned inputs.
  await copyFile(cli, copy);
  for (const name of ['live-store.mjs', 'broker-client.mjs', 'social-poster.mjs', 'timeline.mjs'])
    await symlink(fileURLToPath(new URL(name, app)), join(dir, name));
  await mkdir(join(dir, 'examples'));
  const cmd = program => run(process.execPath, [copy, 'publish', store, program], { env: { ...process.env, SCRYER_SOCKET: join(dir, 'absent') } });
  for (const [name, text] of [['greeting', source], ['family-feud', feudSource]]) {
    await writeFile(join(dir, `examples/${name}.scroll`), text + '\n# Changed after review\n');
    await assert.rejects(cmd(name), e => e.code === 1 && e.stdout === '' && /source differs from the reviewed bytes/.test(e.stderr));
  }
  await writeFile(join(dir, 'examples/family-feud.scroll'), feudSource);
  await mkdir(join(dir, 'worker'));
  await writeFile(join(dir, 'worker/familyFeud.parsers'), '// Not the installed grammar.');
  await assert.rejects(cmd('family-feud'), e => e.code === 1 && e.stdout === '' && /parser differs from the reviewed bytes/.test(e.stderr));
  assert.deepEqual(await readdir(store), []);
});
