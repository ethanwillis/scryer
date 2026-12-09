import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { DomUtils, parseDocument } from 'htmlparser2';
import { createLiveHandler } from '../live-serve.mjs';

const id = '0123456789abcdef'.repeat(4), app = `/app/${id}`, embed = `/embed${app}`, program = `/program/${id}`;
const config = { store: '/read-only-store', publicOrigin: 'https://scryer.test', runtimeOrigin: 'https://scroll-runtime.test' };
const title = 'Greeting <small>desk</small> & "friends"', description = 'A <b>name</b>, a button and a greeting.';
const files = {
  'index.html': Buffer.from('<!doctype html><title>Stored program</title><main>Authored document bytes</main>'),
  'poster.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  'preview.mp4': Buffer.from('preview bytes for single range reads'),
};
const httpError = status => Object.assign(new Error('internal store diagnostic'), { status });

function request(port, host, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { Host: host, ...headers }, agent: false }, res => {
      buffer(res).then(bytes => resolve({ status: res.statusCode, headers: res.headers, bytes }), reject);
    });
    req.on('error', reject).end();
  });
}

async function fixture(t, xCardRevision) {
  const state = { enabled: true, readError: null, opens: [], reads: [] };
  const lookup = async (store, key) => {
    assert.equal(store, config.store);
    state.opens.push(key);
    if (key !== id) throw httpError(404);
    if (!state.enabled) throw httpError(410);
    return { title, description, sourceSha256: 'd'.repeat(64), async read(name) {
      state.reads.push(name);
      if (state.readError) throw state.readError;
      assert.ok(Object.hasOwn(files, name));
      return files[name];
    } };
  };
  async function listen(role, origin) {
    const server = http.createServer(createLiveHandler({ role, ...config, xCardRevisions: xCardRevision ? [xCardRevision] : [] }, lookup));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    return (path, options) => request(server.address().port, new URL(origin).host, path, options);
  }
  return { state, web: await listen('web', config.publicOrigin), runtime: await listen('runtime', config.runtimeOrigin) };
}

const tags = r => DomUtils.findAll(() => true, parseDocument(r.bytes.toString()).children);
const rules = r => r.headers['content-security-policy'].split(';').map(s => s.trim());
const cspHash = el => `'sha256-${createHash('sha256').update(DomUtils.textContent(el)).digest('base64')}'`;
const assertPrivate = r => {
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['set-cookie'], undefined);
  assert.equal(r.headers['access-control-allow-credentials'], undefined);
};

async function getAndHead(get, path) {
  const response = await get(path), head = await get(path, { method: 'HEAD' });
  assert.equal(response.status, 200); assert.equal(head.status, 200);
  assertPrivate(response); assertPrivate(head);
  assert.equal(response.headers['content-length'], String(response.bytes.length));
  for (const key of ['content-length', 'content-type', 'content-security-policy', 'permissions-policy', 'accept-ranges'])
    assert.equal(head.headers[key], response.headers[key], `HEAD ${key}`);
  assert.equal(head.bytes.length, 0);
  return response;
}

test('both roles require HTTPS origins on independently registrable sites', () => {
  const make = extra => createLiveHandler({ role: 'web', ...config, ...extra });
  assert.throws(() => make({ role: 'publish' }), /web\|runtime/);
  assert.throws(() => make({ store: '' }), /LIVE_STORE/);
  for (const runtimeOrigin of [undefined, 'http://runtime.test', 'https://localhost', 'https://127.0.0.1', 'https://[::1]',
    'https://co.uk', 'https://foo.invalid', 'https://*.runtime.test', 'https://runtime.test.', 'https://user@runtime.test',
    'https://runtime.test/path', 'https://runtime.test/?q', 'https://runtime.test/#id']) {
    assert.throws(() => make({ runtimeOrigin }), /LIVE_RUNTIME_ORIGIN/);
  }
  for (const [publicOrigin, runtimeOrigin] of [
    [config.publicOrigin, config.publicOrigin], [config.publicOrigin, 'https://app.scryer.test:9443'],
    ['https://one.desk.co.uk', 'https://two.desk.co.uk'], ['https://a.github.io', 'https://b.github.io'],
    ['https://scryer.localhost:9443', 'https://sub.scryer.localhost:8443'],
  ]) assert.throws(() => make({ publicOrigin, runtimeOrigin }), /separate registrable sites/);
  for (const [publicOrigin, runtimeOrigin] of [
    [config.publicOrigin, config.runtimeOrigin], ['https://a.one.co.uk', 'https://b.two.co.uk'],
    ['https://scryer.localhost:9443', 'https://scroll-runtime.localhost:9443'],
  ]) assert.doesNotThrow(() => make({ publicOrigin, runtimeOrigin }));
});

test('share metadata points crawlers to the recorded preview, not to live execution', async t => {
  const { web, state } = await fixture(t);
  const share = await getAndHead(web, app), doc = tags(share), absolute = config.publicOrigin + app;
  assert.ok(rules(share).includes("frame-ancestors 'none'"));
  assert.ok(rules(share).includes("script-src 'none'"));
  assert.equal(share.headers['x-frame-options'], 'DENY');
  assert.ok(!doc.some(el => ['script', 'iframe', 'small', 'b', 'object', 'embed', 'form'].includes(el.name)));
  assert.equal(DomUtils.textContent(doc.find(el => el.name === 'h1')), title);
  assert.equal(doc.find(el => el.name === 'link' && el.attribs.rel === 'canonical').attribs.href, absolute);
  const meta = Object.fromEntries(doc.filter(el => el.name === 'meta').map(({ attribs: a }) => [a.property ?? a.name, a.content]));
  for (const [key, wanted] of Object.entries({ 'og:url': absolute, 'og:title': title, 'og:description': description,
    'og:image': absolute + '/poster.png', 'og:video': absolute + '/preview.mp4', 'og:video:type': 'video/mp4',
    'twitter:card': 'player', 'twitter:player': absolute + '/video', 'twitter:player:stream': absolute + '/preview.mp4',
    'twitter:player:stream:content_type': 'video/mp4', 'twitter:image': absolute + '/poster.png' })) assert.equal(meta[key], wanted, key);
  const link = doc.find(el => el.name === 'a' && DomUtils.textContent(el) === 'Open live app');
  assert.equal(link.attribs.href, embed);
  const vid = doc.find(el => el.name === 'video').attribs;
  assert.equal(vid.poster, app + '/poster.png'); assert.equal(vid.src, app + '/preview.mp4');
  assert.ok('controls' in vid); assert.ok(!('autoplay' in vid));
  const player = await getAndHead(web, app + '/video'), playerTags = tags(player);
  assert.ok(rules(player).includes('frame-ancestors https:')); assert.ok(rules(player).includes("script-src 'none'"));
  assert.equal(player.headers['x-frame-options'], undefined);
  assert.ok(!playerTags.some(el => ['script', 'iframe', 'object', 'embed', 'form'].includes(el.name)));
  assert.deepEqual(playerTags.filter(el => el.name === 'video').map(el => el.attribs.src), [app + '/preview.mp4']);
  assert.deepEqual(state.reads, [], 'trusted pages should need only publication metadata');
});

test('interactive X share requires one selected revision and never replaces its video card', async t => {
  const off = await fixture(t);
  assert.equal((await off.web(app + '/x')).status, 404);
  const { web, runtime, state } = await fixture(t, id);
  const other = app.replace(id, 'f'.repeat(64)) + '/x';
  assert.equal((await web(other)).status, 404);
  assert.equal((await runtime(app + '/x')).status, 404);
  const card = await getAndHead(web, app + '/x'), doc = tags(card);
  const meta = Object.fromEntries(doc.filter(el => el.name === 'meta').map(({ attribs: a }) => [a.property ?? a.name, a.content]));
  assert.equal(meta['og:url'], config.publicOrigin + app + '/x');
  assert.equal(meta['twitter:player'], config.publicOrigin + embed);
  assert.ok(!('twitter:player:stream' in meta) && !('og:video' in meta));
  assert.equal(meta['twitter:image'], config.publicOrigin + app + '/poster.png');
  const legacy = tags(await web(app)).find(el => el.attribs.name === 'twitter:player');
  assert.equal(legacy.attribs.content, config.publicOrigin + app + '/video');
  state.enabled = false;
  assert.equal((await web(app + '/x')).status, 410);
  assert.deepEqual(JSON.parse((await web('/app/interactive')).bytes), { apps: [] });
  state.enabled = true;
  assert.deepEqual(JSON.parse((await web('/app/interactive')).bytes), { apps: [{ title, revision: id, sourceSha256: 'd'.repeat(64) }] });
  assert.equal((await runtime('/app/interactive')).status, 404);
});

test('the frameable wrapper initially requests only the poster and pins its gesture code', async t => {
  const { web, state } = await fixture(t);
  const wrapper = await getAndHead(web, embed), doc = tags(wrapper);
  const policy = rules(wrapper), fixed = config.runtimeOrigin + program;
  assert.ok(policy.includes('frame-ancestors https:')); assert.ok(policy.includes(`frame-src ${fixed}`));
  assert.equal(wrapper.headers['x-frame-options'], undefined);
  assert.ok(!doc.some(el => ['iframe', 'object', 'embed', 'link', 'form'].includes(el.name) ||
    Object.keys(el.attribs).some(name => name.startsWith('on') || ['style', 'srcdoc', 'srcset'].includes(name))));
  assert.deepEqual(doc.filter(el => 'src' in el.attribs).map(el => [el.name, el.attribs.src]), [['img', app + '/poster.png']]);
  const run = doc.find(el => el.name === 'button' && el.attribs.id === 'run-app');
  assert.equal(run.attribs.type, 'button'); assert.equal(DomUtils.textContent(run), 'Run app');
  assert.equal(run.attribs['data-program'], fixed);
  assert.ok(doc.some(el => el.name === 'a' && el.attribs.href === app + '/video'), 'visible alternative to running code');
  const scripts = doc.filter(el => el.name === 'script'), styles = doc.filter(el => el.name === 'style');
  assert.equal(scripts.length, 1); assert.ok(policy.includes('script-src ' + cspHash(scripts[0])));
  assert.equal(styles.length, 1); assert.ok(policy.includes('style-src ' + cspHash(styles[0])));
  assert.deepEqual(state.reads, []);
});

test('direct runtime navigation gets exactly the stored bytes in an opaque HTTPS-frameable sandbox', async t => {
  const { runtime, state } = await fixture(t);
  const r = await getAndHead(runtime, program);
  assert.match(r.headers['content-type'], /^text\/html\b/); assert.deepEqual(r.bytes, files['index.html']);
  const policy = rules(r);
  for (const rule of ['sandbox allow-scripts', 'frame-ancestors https:', "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
    "default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-src 'none'", "worker-src 'none'", "object-src 'none'", "base-uri 'none'"]) assert.ok(policy.includes(rule), rule);
  assert.ok(!r.headers['content-security-policy'].includes('allow-same-origin'));
  assert.equal(r.headers['x-frame-options'], undefined); assert.equal(r.headers['access-control-allow-origin'], undefined);
  for (const feature of ['camera', 'microphone', 'geolocation', 'fullscreen', 'display-capture', 'usb', 'clipboard-read', 'storage-access'])
    assert.ok(r.headers['permissions-policy'].split(', ').includes(`${feature}=()`));
  const withCredentials = await runtime(program, { headers: { Cookie: 'irrelevant=1', Authorization: 'Bearer unused', 'X-Forwarded-Host': 'other.test' } });
  assert.deepEqual(withCredentials.bytes, r.bytes); assertPrivate(withCredentials);
  assert.deepEqual(state.reads, ['index.html', 'index.html', 'index.html']);
});

test('listeners reject host/role confusion, alternate spellings, queries and mutations before opening a revision', async t => {
  const { web, runtime, state } = await fixture(t);
  for (const [get, paths] of [[web, [program, app + '/', app + '/index.html', app + '?', embed + '?run=1',
    app + '?source=hello', '/app/' + id.toUpperCase(), '/app/%30' + id.slice(1), '/app/' + id.slice(1), '/engine', '/live-publish.mjs']],
    [runtime, [app, embed, app + '/video', program + '/index.html', program + '?url=external', '/compile']]]) {
    for (const path of paths) { const r = await get(path); assert.equal(r.status, 404, path); assertPrivate(r); }
    for (const path of ['/publish', '/disable', '/enable']) assert.equal((await get(path, { method: 'POST' })).status, 404);
  }
  for (const [get, path, wrong, expected] of [[web, app, 'scroll-runtime.test', 'scryer.test'], [runtime, program, 'scryer.test', 'scroll-runtime.test']]) {
    const misdirected = await get(path, { headers: { Host: wrong, 'X-Forwarded-Host': expected } });
    assert.equal(misdirected.status, 421); assertPrivate(misdirected);
    const post = await get(path, { method: 'POST' }); assert.equal(post.status, 405); assert.equal(post.headers.allow, 'GET, HEAD');
  }
  assert.deepEqual(state.opens, []);
});

test('single media ranges, unsatisfiable ranges, HEAD and If-Range preserve representation lengths', async t => {
  const { web } = await fixture(t);
  for (const [name, type] of [['preview.mp4', 'video/mp4'], ['poster.png', 'image/png']]) {
    const path = app + '/' + name, bytes = files[name], n = bytes.length;
    const response = await getAndHead(web, path);
    assert.equal(response.headers['content-type'], type); assert.deepEqual(response.bytes, bytes);
    assert.equal(response.headers['accept-ranges'], 'bytes'); assert.ok(rules(response).includes("frame-ancestors 'none'"));
    for (const [range, a, b] of [['bytes=0-0', 0, 0], ['bytes=2-', 2, n - 1], ['bytes=-2', n - 2, n - 1],
      ['bytes=3-99999', 3, n - 1], ['bytes=-99999', 0, n - 1]]) {
      const r = await web(path, { headers: { Range: range } });
      assert.equal(r.status, 206); assertPrivate(r); assert.deepEqual(r.bytes, bytes.subarray(a, b + 1));
      assert.equal(r.headers['content-range'], `bytes ${a}-${b}/${n}`); assert.equal(r.headers['content-length'], String(b - a + 1));
    }
    for (const range of [`bytes=${n}-`, 'bytes=-0', 'bytes=-', 'bytes=3-1']) {
      const r = await web(path, { headers: { Range: range } });
      assert.equal(r.status, 416); assertPrivate(r); assert.equal(r.headers['content-range'], `bytes */${n}`);
    }
    const head = await web(path, { method: 'HEAD', headers: { Range: 'bytes=2-3' } });
    assert.equal(head.status, 200); assert.equal(head.bytes.length, 0); assert.equal(head.headers['content-length'], String(n));
    for (const headers of [{ Range: 'bytes=2-3', 'If-Range': '"stale"' }, { Range: 'bytes=0-0,2-3' }, { Range: 'units=2-3' }]) {
      const r = await web(path, { headers }); assert.equal(r.status, 200); assert.deepEqual(r.bytes, bytes);
    }
  }
});

test('every role rechecks enablement, including metadata, bot HEAD and media ranges', async t => {
  const { web, runtime, state } = await fixture(t);
  const routes = [[runtime, program], ...[app, embed, app + '/video', app + '/poster.png', app + '/preview.mp4'].map(path => [web, path])];
  for (const [get, path] of routes) assert.equal((await get(path)).status, 200);
  const reads = state.reads.length;
  state.enabled = false;
  for (const [get, path] of routes) {
    for (const method of ['GET', 'HEAD']) {
      const r = await get(path, { method, headers: { Range: 'bytes=0-1', 'If-None-Match': '*' } });
      assert.equal(r.status, 410, `${method} ${path}`); assertPrivate(r); assert.equal(r.headers['content-range'], undefined);
      if (method === 'HEAD') assert.equal(r.bytes.length, 0); else assert.match(r.bytes.toString(), /disabled/i);
    }
    const absent = await get(path.replace(id, 'f'.repeat(64))); assert.equal(absent.status, 404); assertPrivate(absent);
  }
  assert.equal(state.reads.length, reads);
  state.enabled = true;
  for (const [get, path] of routes) assert.equal((await get(path)).status, 200);
  state.readError = httpError(410); // Also respect a disable observed by read() after openRevision().
  assert.equal((await runtime(program)).status, 410);
  state.readError = new Error('internal store diagnostic');
  const failed = await web(app + '/preview.mp4'); assert.equal(failed.status, 500); assertPrivate(failed);
  assert.ok(!failed.bytes.toString().includes(state.readError.message));
});

test('read-only CLI serves an empty store over loopback without initializing it', { timeout: 10000 }, async t => {
  const store = await mkdtemp(join(await realpath(tmpdir()), 'scryer-live-reader-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../live-serve.mjs', import.meta.url)), 'runtime'], {
    env: { LIVE_STORE: store, PUBLIC_ORIGIN: config.publicOrigin, LIVE_RUNTIME_ORIGIN: config.runtimeOrigin, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; await rm(store, { recursive: true, force: true }); });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, 'line'), closed.then(([code]) => { throw new Error(`CLI exited before listening (${code})`); })]);
  const bound = /^Scryer live runtime listening on 127\.0\.0\.1:(\d+)$/.exec(line);
  assert.ok(bound, line);
  const r = await request(Number(bound[1]), 'scroll-runtime.test', program);
  assert.equal(r.status, 404); assertPrivate(r); assert.deepEqual(await readdir(store), []);
});
