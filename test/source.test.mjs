import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DomUtils, parseDocument } from 'htmlparser2';
import { buildLinks } from '../public/links.mjs';
import { playerPage, sharePage } from '../site.mjs';
import { isGlobalAddress } from '../network.mjs';
import { normalizeSourceUrl, resolveSource } from '../source.mjs';

const PUBLIC = '93.184.216.34';
const A = { address: PUBLIC, family: 4 };
const START = 'https://source.example.org/program.scroll';
const RAW = 'https://raw.githubusercontent.com/ethanwillis/KNOWSCAM/refs/heads/main/readme.scroll';
const BLOB = 'https://github.com/ethanwillis/KNOWSCAM/blob/main/readme.scroll';
const BUTTON = 'https://github.com/ethanwillis/KNOWSCAM/raw/refs/heads/main/readme.scroll';
const SOURCE_BYTES = 256 * 1024;
const WIRE_BYTES = 2 * 1024 * 1024;
const raw = (body, type = 'text/plain', headers = {}) => ({ status: 200, headers: { 'content-type': type, ...headers }, body });
const html = body => raw(body, 'text/html; charset=UTF-8');
const redirect = (location, body = '') => ({ status: 302, headers: { location }, body });
const button = href => `<a data-testid="raw-button" href="${href}">Raw</a>`;
const mark = contents => `<pre><code class="language-scroll">${contents}</code></pre>`;

// No real DNS, TCP or TLS. Model lookup, socket, handshake, request end, and
// response chunks independently so policy tests can observe what was *sent*.
function network(serve, { records = () => [A], peer, encrypted = true, authorized = true } = {}) {
  const lookups = [], requests = [], sent = [], writeStages = [], pins = [], chunks = [];
  const destroyedRequests = [], destroyedResponses = [];
  const deps = {
    async resolve(host) {
      lookups.push(host);
      return records(host, lookups.length);
    },
    request(url, options, receive) {
      requests.push(options);
      const req = new EventEmitter();
      let closed = false, stage = 'lookup';
      req.destroy = () => { closed = true; destroyedRequests.push(url.href); };
      req.end = () => {
        writeStages.push(stage);
        sent.push(url.href);
        const result = serve(url, sent.length);
        const res = Object.assign(new EventEmitter(), {
          statusCode: result.status, headers: result.headers, complete: result.complete ?? true,
          destroy() { closed = true; destroyedResponses.push(url.href); },
        });
        receive(res);
        for (const piece of Array.isArray(result.body) ? result.body : [result.body ?? '']) {
          if (closed) break;
          const data = Buffer.from(piece);
          chunks.push(data.length);
          res.emit('data', data);
          result.afterChunk?.();
        }
        if (!closed && !result.stall) res.emit('end');
      };
      queueMicrotask(() => {
        options.lookup(url.hostname, { all: false }, (error, address, family) => {
          if (error) { req.emit('error', error); return; }
          pins.push({ address, family });
          const socket = Object.assign(new EventEmitter(), {
            connecting: true, remoteAddress: peer ?? address, encrypted, authorized: false,
          });
          req.emit('socket', socket);
          stage = 'tcp'; socket.connecting = false; socket.emit('connect');
          stage = 'tls'; socket.authorized = authorized; socket.emit('secureConnect');
        });
      });
      return req;
    },
  };
  return { deps, lookups, requests, sent, writeStages, pins, chunks, destroyedRequests, destroyedResponses };
}
const renderInput = (net, url = START) => resolveSource({ url }, net.deps);

// The outer form is an HTTP concern: a successfully decoded string is now
// literal, even where it contains a percent sign or resembles another escape.
test('inline text is literal Unicode after one outer decoding', async () => {
  const encoded = 'source=title+A%2BB%0Ahtml%0A+%3Cp%3E%23+%25+%252B+%F0%9F%8C%B1%3C%2Fp%3E%0A';
  const source = new URLSearchParams(encoded).get('source');
  assert.equal(await resolveSource({ source }), 'title A+B\nhtml\n <p># % %2B 🌱</p>\n');
  for (const input of [null, {}, { source: '', url: START }, { source: 'a', headers: {} }, { source: ['one', 'two'] },
    { url: [START, START] }, { source: null }, { source: '' }, { source: ' \t\n' }, { source: 'a\0b' },
    { source: '\ud800' }, Object.create({ source: 'not an own field' })]) {
    await assert.rejects(resolveSource(input), { code: 'bad_input' });
  }
  const exact = '🌱'.repeat(SOURCE_BYTES / 4);
  assert.equal(await resolveSource({ source: exact }), exact);
  await assert.rejects(resolveSource({ source: `${exact}x` }), { code: 'too_large' });
});

test('playground fragments are literal source, decoded once without a network request', async () => {
  const net = network(() => { throw new Error('Unexpected playground request'); });
  const text = "// %2F + #\n# Ça va?\n";
  assert.equal(await renderInput(net, 'https://try.scroll.surf/#' + encodeURIComponent(text)), text);
  for (const fragment of ['', '%ff', '%00']) {
    await assert.rejects(renderInput(net, 'https://try.scroll.surf/#' + fragment), { code: 'bad_input' });
  }
  assert.deepEqual(net.lookups, []);
});

test('URL normalization preserves encoded paths and queries, never local authority or fragments', async () => {
  const input = 'HTTPS://Source.Example.ORG.:443/ref%2Fdir/a.scroll?q=%252F+%2B#L1-L3';
  const key = 'https://source.example.org/ref%2Fdir/a.scroll?q=%252F+%2B';
  assert.equal(normalizeSourceUrl(input), key);
  const net = network(() => raw('title OK'));
  assert.equal(await renderInput(net, input), 'title OK');
  assert.deepEqual(net.sent, [key]);
  for (const url of [null, '', 'program.scroll', '/tmp/source.scroll', 'file:///tmp/a', 'http://source.example.org/',
    'https:source.example.org', 'https:///source.example.org', 'https://source.example.org:444/',
    'https://user:secret@source.example.org/', 'https://@source.example.org/', 'https://8.8.8.8/',
    'https://[2606:4700:4700::1111]/', 'https://localhost/', 'https://host.local/', 'https://host.test/', 'https://metadata.google.internal/',
    'https://bad_name.example.org/', `${START}%z`, `${START}%ff`, `${START}%00`, `${START}\0`, `${START}\\other`]) {
    assert.throws(() => normalizeSourceUrl(url), { code: 'bad_input' });
  }
});

test('DNS answers must all be global and match their address family', async () => {
  for (const address of ['0.0.0.0', '127.0.0.1', '10.0.0.8', '100.64.0.1', '169.254.169.254', '168.63.129.16',
    '192.0.2.1', '192.0.0.1', '198.18.0.1', '224.0.0.1', '::1', '::ffff:8.8.8.8', '64:ff9b::808:808', 'fd00::1',
    'fe80::1%lo0', '2001:db8::1', '2001::1', '3fff::1', '2002:0808:0808::1', '2606:4700::5efe:8.8.8.8']) {
    assert.equal(isGlobalAddress(address), false, address);
  }
  assert.equal(isGlobalAddress(PUBLIC), true);
  assert.equal(isGlobalAddress('2606:4700:4700::1111'), true);
  for (const answer of [[A, { address: 'fd00::1', family: 6 }], [{ ...A, family: 6 }], [{ address: '10.1.2.3', family: 4 }]]) {
    const net = network(() => raw('unused'), { records: () => answer });
    await assert.rejects(renderInput(net), { code: 'bad_input' });
    assert.equal(net.requests.length, 0);
  }
  const notFound = network(() => raw('unused'), { records: () => [] });
  await assert.rejects(renderInput(notFound), { code: 'upstream_failed' });
});

test('GET is pinned, authenticated for the original host, and not sent before peer validation', async () => {
  const net = network(() => raw('# Hello'), { records: () => [A, { address: '1.1.1.1', family: 4 }] });
  assert.equal(await renderInput(net), '# Hello');
  assert.deepEqual(net.pins, [A]);
  assert.deepEqual(net.writeStages, ['tls']);
  const [opts] = net.requests;
  assert.equal(opts.agent, false); assert.equal(opts.autoSelectFamily, false); assert.equal(opts.family, 4);
  assert.equal(opts.servername, new URL(START).hostname); assert.equal(opts.rejectUnauthorized, true);
  assert.equal(opts.method, 'GET');
  assert.deepEqual(opts.headers, { 'User-Agent': 'Scryer/0.1', 'Accept-Encoding': 'identity', Connection: 'close' });
  for (const socket of [{ peer: '127.0.0.1' }, { peer: '1.1.1.1' }, { authorized: false }, { encrypted: false }]) {
    const mismatch = network(() => raw('unused'), socket);
    await assert.rejects(renderInput(mismatch), { code: 'bad_input' });
    assert.deepEqual(mismatch.sent, []);
    assert.deepEqual(mismatch.destroyedRequests, [START]);
  }
  const ipv6 = network(() => raw('# Hello'), { records: () => [{ address: '2606:4700:4700::1111', family: 6 }],
    peer: '2606:4700:4700:0:0:0:0:1111' });
  assert.equal(await renderInput(ipv6), '# Hello');
});

test('every redirect is vetted afresh before any request bytes', async () => {
  const rebound = network(() => redirect('/next.scroll'), { records: (_host, n) => n === 1 ? [A] : [{ address: '10.2.3.4', family: 4 }] });
  await assert.rejects(renderInput(rebound), { code: 'bad_input' });
  assert.deepEqual(rebound.lookups, ['source.example.org', 'source.example.org']);
  assert.deepEqual(rebound.sent, [START]);
  for (const link of ['http://source.example.org/file', 'https://127.0.0.1/private', '//user:secret@source.example.org/file']) {
    const net = network(() => redirect(link));
    await assert.rejects(renderInput(net), { code: 'bad_input' });
    assert.deepEqual(net.sent, [START]);
  }
});

test('offline proposal adapters', async () => {
  // The Raw-button marker and href are the recorded representation link from
  // the proposal's blob page. The document payload is a local Unicode fixture,
  // not a claim about what the mutable main branch contains today.
  const source = 'title Fixture 🌱\nhtml\n <b>+ % # &lt; 🌱</b>\n';
  const bytes = Buffer.from(source);
  const split = bytes.indexOf(Buffer.from('🌱')) + 1;
  const page = '<html><body><nav>Chrome</nav><a href="/not-source">other</a>' +
    '<a data-testid="raw-button" href="https://github.com/ethanwillis/KNOWSCAM/raw/refs/heads/main/readme.scroll">Raw</a></body></html>';
  const embed = '<script>"<pre><code class=language-scroll>not source</code></pre>"</script>' +
    '<pre><code class="highlight\tlanguage-scroll extra">title <span>Fixture &#x1F331;</span>\nhtml\n ' +
    '&lt;b&gt;+ % # &amp;lt; 🌱&lt;/b&gt;\n</code></pre><footer>Chrome</footer>';
  const routes = new Map([[RAW, raw([bytes.subarray(0, split), bytes.subarray(split)], 'text/plain; charset=utf-8')],
    [BLOB, html(page)], [BUTTON, redirect(RAW)], [START, html(embed)]]);
  for (const [url, expected] of [[RAW, [RAW]], [BLOB, [BLOB, BUTTON, RAW]], [START, [START]]]) {
    const net = network(request => routes.get(request.href));
    assert.equal(await renderInput(net, url), source);
    assert.deepEqual(net.sent, expected);
  }
});

test('the GitHub adapter follows the provided encoded ref/path rather than constructing one', async () => {
  const relative = '/ETHANWILLIS/knowscam/raw/ref%2Fwith%2Fslashes/a%20b.scroll?keep=%2B&amp;n=%2525#L4';
  const provided = 'https://github.com/ETHANWILLIS/knowscam/raw/ref%2Fwith%2Fslashes/a%20b.scroll?keep=%2B&n=%2525';
  const net = network((_url, n) => [redirect(`${BLOB}#L1`), html(button(relative)), redirect(RAW), raw('title Raw')][n - 1]);
  assert.equal(await renderInput(net), 'title Raw');
  assert.deepEqual(net.sent, [START, BLOB, provided, RAW]);
  const direct = network((_url, n) => n === 1 ? html(button(RAW)) : raw('title Raw'));
  assert.equal(await renderInput(direct, BLOB), 'title Raw');
  assert.deepEqual(direct.sent, [BLOB, RAW]);
});

test('GitHub does not fall back to page chrome, follow other repositories or accept an HTML raw response', async () => {
  for (const page of [mark('not the Raw button'), button(BUTTON) + button(BUTTON), '<a data-testid="raw-button">no href</a>',
    button('https://other.example.org/a/raw/x'), button('/ethanwillis/another/raw/main/x'),
    button('https://raw.githubusercontent.com/ethanwillis/KNOWSCAM-other/main/x'), button(BLOB)]) {
    const net = network(() => html(page));
    await assert.rejects(renderInput(net, BLOB), { code: 'unsupported_source' });
    assert.deepEqual(net.sent, [BLOB]);
  }
  const moved = network(() => redirect('https://github.com/elsewhere/KNOWSCAM/blob/main/readme.scroll'));
  await assert.rejects(renderInput(moved, BLOB), { code: 'unsupported_source' });
  assert.deepEqual(moved.sent, [BLOB]);
  for (const response of [redirect('https://raw.githubusercontent.com/elsewhere/KNOWSCAM/main/x'), html(mark('not raw'))]) {
    const net = network((_url, n) => n === 1 ? html(button(BUTTON)) : response);
    await assert.rejects(renderInput(net, BLOB), { code: 'unsupported_source' });
    assert.deepEqual(net.sent, [BLOB, BUTTON]);
  }
});

test('generic HTML requires one direct, exactly class-marked code element and preserves descendant text', async () => {
  for (const page of ['<pre>no code</pre>', '<pre><div><code class="language-scroll">indirect</code></div></pre>',
    '<pre><code class="other-language-scroll">wrong class</code></pre>', mark('one') + mark('two'), mark(' \n')]) {
    await assert.rejects(renderInput(network(() => html(page))), { code: 'unsupported_source' });
  }
  const nested = network(() => html(`<div>${'x'.repeat(SOURCE_BYTES)}</div><pre><code class="language-scroll">` +
    '  <span>A<b>&amp;</b></span><i>B</i>\n</code></pre><img src="/not-requested">'));
  assert.equal(await renderInput(nested), '  A&B\n');
  assert.deepEqual(nested.sent, [START]);
  const deep = network(() => html(['<div>'.repeat(129), mark('late')]));
  await assert.rejects(renderInput(deep), { code: 'too_large' });
  assert.equal(deep.chunks.length, 1);
  assert.deepEqual(deep.destroyedResponses, [START]);
});

test('raw requires an allowed MIME type, strict UTF-8, and a document rather than HTML', async () => {
  const source = 'html\n <html>embedded markup in Scroll</html>\n';
  for (const type of ['TEXT/PLAIN; charset=UTF-8', 'text/x-scroll', 'application/octet-stream']) {
    assert.equal(await renderInput(network(() => raw(source, type))), source);
  }
  for (const text of ['<!DOCTYPE HTML PUBLIC "example">', ' \n<HTML lang="en">', '\ufeff<!-- hello -->\n<!doctype html>',
    '<?xml version="1.0"?>\n<html>', '\0broken', '', '\t\n']) {
    await assert.rejects(renderInput(network(() => raw(text))), { code: 'unsupported_source' });
  }
  for (const response of [{ status: 200, headers: {}, body: 'title Missing type' }, raw('title No', 'application/json'),
    raw('title No', 'text/plain; charset=iso-8859-1'), raw(Buffer.from([0xc3])), raw(Buffer.from([0xe2, 0x28, 0xa1])),
    html([Buffer.from(mark('ok')), Buffer.from([0xff])]), raw('title No', 'text/plain', { 'content-encoding': 'gzip' }),
    raw('title No', 'text/plain', { 'transfer-encoding': 'gzip, chunked' })]) {
    await assert.rejects(renderInput(network(() => response)), { code: 'unsupported_source' });
  }
  for (const response of [{ status: 404, headers: {}, body: 'private marker' }, { status: 302, headers: {}, body: '' },
    raw('x', 'text/plain', { 'content-length': '90' }), { ...raw('title OK'), complete: false }]) {
    await assert.rejects(renderInput(network(() => response)), err => err.code === 'upstream_failed' && !err.message.includes('private marker'));
  }
});

test('raw and extracted document budgets stop an oversize stream before subsequent chunks', async () => {
  const exact = 'x'.repeat(SOURCE_BYTES);
  assert.equal(await renderInput(network(() => raw(exact))), exact);
  assert.equal(await renderInput(network(() => html(mark(exact)))), exact);
  for (const response of [raw([exact, 'x', 'unread']), html([`<pre><code class="language-scroll">${exact}`, 'x', 'unread'])]) {
    const net = network(() => response);
    await assert.rejects(renderInput(net), { code: 'too_large' });
    assert.equal(net.chunks.length, 2);
    assert.deepEqual(net.destroyedResponses, [START]);
    assert.deepEqual(net.destroyedRequests, [START]);
  }
  const declared = network(() => raw('unread', 'text/plain', { 'content-length': String(SOURCE_BYTES + 1) }));
  await assert.rejects(renderInput(declared), { code: 'too_large' });
  assert.deepEqual(declared.chunks, []);
});

test('wire bytes are shared across redirects and HTML/source representations', async () => {
  const page = button(BUTTON);
  const padding = Buffer.alloc(WIRE_BYTES - Buffer.byteLength(page) - 1, 0x20);
  for (const [last, valid] of [['x', true], [['x', 'y', 'unread'], false]]) {
    const net = network((_url, n) => [html(page), redirect(RAW, padding), raw(last)][n - 1]);
    if (valid) assert.equal(await renderInput(net, BLOB), 'x');
    else {
      await assert.rejects(renderInput(net, BLOB), { code: 'too_large' });
      assert.deepEqual(net.chunks, [Buffer.byteLength(page), padding.length, 1, 1]);
      assert.deepEqual(net.destroyedResponses, [RAW]);
    }
  }
});

test('request count and elapsed time are shared across every hop', async () => {
  const loop = network((_url, n) => redirect(`/page${n}`));
  await assert.rejects(renderInput(loop), { code: 'upstream_failed' });
  assert.equal(loop.sent.length, 4); assert.equal(loop.lookups.length, 4);
  let clock = 0;
  const slow = network((_url, n) => { clock += 3_000; return redirect(`/page${n}`); });
  await assert.rejects(resolveSource({ url: START }, { ...slow.deps, now: () => clock, timeoutMs: 60_000 }), { code: 'deadline' });
  assert.equal(slow.sent.length, 3);
  assert.equal(slow.destroyedRequests.length, 1); assert.equal(slow.destroyedResponses.length, 1);
  const dns = network(() => raw('unused'), { records: () => new Promise(() => {}) });
  await assert.rejects(resolveSource({ url: START }, { ...dns.deps, timeoutMs: 20 }), { code: 'deadline' });
  assert.deepEqual(dns.sent, []);
  const stalled = network(() => ({ ...raw('partial'), stall: true }));
  await assert.rejects(resolveSource({ url: START }, { ...stalled.deps, now: () => 0, timeoutMs: 20 }), { code: 'deadline' });
  assert.deepEqual(stalled.destroyedResponses, [START]);
});

test('caller cancellation stops pending DNS or an active body without reading another chunk', async () => {
  const before = new AbortController();
  let settle;
  const pending = network(() => raw('unused'), { records: () => new Promise(resolve => { settle = resolve; }) });
  const reading = resolveSource({ url: START }, { ...pending.deps, signal: before.signal });
  before.abort();
  await assert.rejects(reading, { code: 'upstream_failed' });
  settle([A]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pending.requests, []);
  const during = new AbortController();
  const net = network(() => ({ ...raw(['partial', 'unread']), afterChunk: () => during.abort() }));
  await assert.rejects(resolveSource({ url: START }, { ...net.deps, signal: during.signal }), { code: 'upstream_failed' });
  assert.deepEqual(net.chunks, [7]);
  assert.deepEqual(net.destroyedResponses, [START]); assert.deepEqual(net.destroyedRequests, [START]);
});

const cardOrigin = 'https://cards.example';

test('direct, share, player and discovery links carry the same single input', () => {
  for (const input of [{ source: '# A+B\n100% <chart> & notes' }, { url: `${START}?ref=a%2Bb&n=2#chart` }]) {
    const query = '?' + new URLSearchParams(input);
    for (const format of ['png', 'gif', 'mp4']) {
      const { media, share, poster, socialPoster, player, stream, oembed, snippet } = buildLinks(cardOrigin, input, format);
      assert.equal(share, `${cardOrigin}/view/${format}${query}`);
      assert.equal(media, `${cardOrigin}/media/render.${format}${query}`);
      assert.equal(poster, `${cardOrigin}/media/render.png${query}`);
      assert.equal(socialPoster, `${cardOrigin}/media/poster.png${query}`);
      assert.equal(player, `${cardOrigin}/view/player${query}`);
      assert.equal(stream, `${cardOrigin}/media/render.mp4${query}`);
      assert.equal(oembed, `${cardOrigin}/view/oembed${query}`);
      assert.equal(snippet, format === 'mp4'
        ? `<video controls playsinline poster="${poster}" src="${media}"></video>`
        : `[![Demo](${media})](${share})`);
    }
  }
  const target = '/media/poster.png?source=';
  const source = 'x'.repeat(8192 - target.length);
  for (const format of ['png', 'gif', 'mp4']) {
    const links = buildLinks(cardOrigin, { source }, format);
    assert.equal(links.socialPoster, cardOrigin + target + source);
    assert.equal(links.stream, `${cardOrigin}/media/render.mp4?source=${source}`);
    assert.throws(() => buildLinks(cardOrigin, { source: source + 'x' }, format), { code: 'link_too_long' });
    assert.throws(() => buildLinks(cardOrigin, { source, url: START }, format), { code: 'bad_input' });
  }
});

function cardDocument(options) {
  const doc = parseDocument(sharePage({ origin: cardOrigin, input: { source: '# Card' }, format: 'png', ...options }));
  const head = DomUtils.findOne(el => el.name === 'head', doc.children);
  const tags = DomUtils.findAll(el => el.name === 'meta', head.children);
  const headLinks = DomUtils.findAll(el => el.name === 'link', head.children).map(el => el.attribs);
  const meta = key => {
    const attr = key.startsWith('og:') ? 'property' : 'name';
    const matches = tags.filter(el => el.attribs[attr] === key);
    assert.ok(matches.length <= 1, `Duplicate meta ${attr}="${key}" in the share head`);
    return matches[0]?.attribs.content;
  };
  return { doc, headLinks, meta };
}

test('only animated cards advertise the iframe, MP4 stream and oEmbed; all retain the still fallback', () => {
  const title = 'Greeting desk: "A+B" & <friends>', description = 'Pick a name & read the greeting.';
  const input = { url: `${START}?a=%25&b=2` };
  const twitterSite = '@snickerdo0dle';
  for (const format of ['png', 'gif', 'mp4']) {
    const animated = format !== 'png';
    const { doc, headLinks, meta } = cardDocument({ input, format, title, description, twitterSite });
    const { share, socialPoster, player, stream, oembed } = buildLinks(cardOrigin, input, format);
    for (const [key, text] of Object.entries({
      'og:site_name': 'Scryer', 'og:url': share, 'og:type': animated ? 'video.other' : 'website',
      'og:title': title, 'twitter:title': title, 'og:description': description, 'twitter:description': description,
      'og:image': socialPoster, 'twitter:image': socialPoster, 'twitter:card': animated ? 'player' : 'summary_large_image',
      'twitter:site': twitterSite,
      'og:image:type': 'image/png', 'og:image:width': '1200', 'og:image:height': '630',
    })) assert.equal(meta(key), text, key);
    assert.ok(meta('og:image:alt').includes(title));
    assert.equal(meta('twitter:image:alt'), meta('og:image:alt'));
    for (const [key, value] of Object.entries({
      'og:video': stream, 'og:video:secure_url': stream, 'og:video:type': 'video/mp4',
      'og:video:width': '1200', 'og:video:height': '630',
      'twitter:player': player, 'twitter:player:width': '1200', 'twitter:player:height': '630',
      'twitter:player:stream': stream, 'twitter:player:stream:content_type': 'video/mp4',
    })) assert.equal(meta(key), animated ? value : undefined, key);
    assert.deepEqual(headLinks.filter(l => l.rel === 'canonical').map(l => l.href), [share]);
    assert.deepEqual(headLinks.filter(l => l.rel === 'alternate').map(l => [l.type, l.href, l.title]),
      animated ? [['application/json+oembed', oembed, title]] : []);
    const downloads = DomUtils.findAll(el => el.name === 'a' && 'download' in el.attribs, doc.children);
    assert.deepEqual(downloads.map(a => [a.attribs.download, a.attribs.href]),
      animated ? [[`scryer.${format}`, `/media/render.${format}?${new URLSearchParams(input)}`]] : []);
    if (animated) assert.match(DomUtils.textContent(downloads[0]), /upload/i);
  }
});

test('a loopback card advertises no secure URL or unconfigured X publisher', () => {
  const origin = 'http://127.0.0.1:8787', input = { source: '# Loopback' };
  const { meta } = cardDocument({ origin, input, format: 'gif' });
  assert.equal(meta('og:video'), `${origin}/media/render.mp4?${new URLSearchParams(input)}`);
  assert.equal(meta('og:video:secure_url'), undefined);
  assert.equal(meta('twitter:site'), undefined);
});

test('the standalone player contains only native, user-initiated media and an MP4 fallback', () => {
  const source = 'title Greeting\nhtml\n <em data-program-note>Hello & goodbye</em>';
  for (const input of [{ source }, { url: `${START}?note=%2B&chapter=1` }]) {
    const doc = parseDocument(playerPage({ origin: cardOrigin, input }));
    const all = DomUtils.findAll(() => true, doc.children);
    assert.deepEqual(all.filter(el => ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base'].includes(el.name)
      || Object.keys(el.attribs).some(k => k.startsWith('on') || k === 'style' || k === 'data-program-note'))
      .map(el => el.name), []);
    assert.doesNotMatch(DomUtils.textContent(doc), /Hello & goodbye/);
    assert.deepEqual(all.filter(el => el.name === 'link').map(el => [el.attribs.rel, el.attribs.href]),
      [['stylesheet', '/assets/site.css']]);
    const videos = all.filter(el => el.name === 'video');
    assert.equal(videos.length, 1);
    const video = videos[0], query = '?' + new URLSearchParams(input);
    for (const flag of ['controls', 'muted', 'playsinline', 'loop']) assert.ok(flag in video.attribs, flag);
    assert.ok(!('autoplay' in video.attribs));
    assert.equal(video.attribs.preload, 'none');
    assert.equal(video.attribs.src, '/media/render.mp4' + query);
    assert.equal(video.attribs.poster, '/media/poster.png' + query);
    const fallback = DomUtils.findOne(el => el.name === 'a', video.children);
    assert.equal(fallback?.attribs.href, video.attribs.src);
  }
});

test('card summaries fit 80 Unicode code points without cutting a nearby word or a grapheme', () => {
  const summary = description => {
    const { meta } = cardDocument({ description });
    const text = meta('og:description');
    assert.equal(meta('twitter:description'), text);
    return text;
  };
  const lead = 'Rendered greeting '.repeat(4).trimEnd();
  assert.equal(summary(` ${lead}\nadditional details follow.`), `${lead}…`);
  assert.equal(summary('  Short\n\t description. '), 'Short description.');
  assert.equal(summary(' \n '), 'Media rendered from a Scroll program.');
  const glyph = '\u{20BB7}';
  assert.equal(summary(glyph.repeat(80)), glyph.repeat(80));
  assert.equal(summary(glyph.repeat(78) + 'e\u0301tude'), glyph.repeat(78) + '…');
});
