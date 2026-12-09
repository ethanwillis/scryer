#!/usr/bin/env node
// Run on an idle, dedicated Linux worker as a non-root test operator, not the API account.
// Requires the running broker (SCRYER_SOCKET), loopback API (PUBLIC_ORIGIN), local Docker CLI,
// both fixed images, cmark, and a sandboxable client browser (npx playwright-core install chromium).
// The client only opens public pages. Only the worker ever compiles Scroll or renders the app.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DomUtils, parseDocument } from 'htmlparser2';
import { brokerClient } from '../broker-client.mjs';

const run = promisify(execFile);
const width = 1200, height = 630, frameBytes = width * height * 3;
const formats = { png: 'image/png', gif: 'image/gif', mp4: 'video/mp4' };
const mediaLimit = 16 * 1024 ** 2;
const label = 'org.scryer.worker=0.1.0';
const seccomp = fileURLToPath(new URL('../worker/seccomp.json', import.meta.url));
const dockerFlags = ['--host=unix:///var/run/docker.sock', `--config=${dirname(seccomp)}`];
const dockerEnv = { PATH: '/usr/bin:/bin', LANG: 'C' };

export function loopbackOrigin() {
  const u = new URL(process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:8787');
  assert.ok(['http:', 'https:'].includes(u.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) &&
    u.pathname === '/' && !(u.username || u.password || u.search || u.hash), 'Run against a loopback PUBLIC_ORIGIN.');
  return u.origin;
}

export function link(origin, path, input) {
  const u = new URL(path, origin);
  u.search = new URLSearchParams(input).toString();
  return u.href;
}

export const request = (url, options = {}) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(90000), ...options });

async function ok(response) {
  if (response.status === 200) return response;
  const body = await response.json().catch(() => ({}));
  const code = /^[a-z_]{1,32}$/.test(body.error) ? body.error : 'unexpected_error';
  throw new Error(`HTTP ${response.status} (${code})`);
}

function signature(bytes, format) {
  if (format === 'png') assert.ok(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'Missing PNG signature');
  if (format === 'gif') assert.match(bytes.toString('ascii', 0, 6), /^GIF8[79]a$/);
  if (format === 'mp4') assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
}

export async function media(url, format, options) {
  const response = await ok(await request(url, options));
  const h = response.headers;
  assert.equal(h.get('content-type'), formats[format]);
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('access-control-allow-origin'), '*');
  assert.equal(h.get('access-control-allow-credentials'), null);
  assert.match(h.get('content-disposition') || '', /^inline(?:;|$)/i);
  assert.equal(h.get('cache-control'), options?.method === 'POST' ? 'no-store' : 'public, max-age=60');
  const length = Number(h.get('content-length'));
  assert.ok(length > 0 && length <= mediaLimit, 'Encoded media size outside limits');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, length);
  signature(bytes, format);
  return { bytes, headers: h };
}

// Parse only the initial HTML; Open Graph crawlers do not run page scripts. In particular,
// compare decoded input values instead of treating HTML escaping as URL encoding.
export async function view(origin, input, format) {
  const response = await ok(await request(link(origin, `/view/${format}`, input)));
  assert.match(response.headers.get('content-type') || '', /^text\/html\b/);
  const doc = parseDocument(await response.text());
  const all = tag => DomUtils.findAll(el => el.name === tag, doc.children);
  const meta = (key, attribute = 'property') => {
    const matches = all('meta').filter(el => el.attribs[attribute] === key);
    assert.equal(matches.length, 1, `Expected one ${key}`);
    return matches[0].attribs.content;
  };
  function exactLink(value, path) {
    let u;
    try { u = new URL(value); } catch { throw new Error('Missing absolute share-card URL'); }
    assert.ok(u.origin === origin && u.pathname === path && !u.username && !u.password && !u.hash &&
      u.searchParams.size === 1 && Object.entries(input).every(([k, v]) => u.searchParams.get(k) === v), 'Incorrect share-card representation or input');
    return u.href;
  }
  const poster = exactLink(meta('og:image'), '/media/poster.png');
  const share = exactLink(meta('og:url'), `/view/${format}`);
  const canonical = all('link').filter(el => el.attribs.rel === 'canonical');
  assert.deepEqual(canonical.map(el => el.attribs.href), [share]);
  const animated = format !== 'png';
  assert.equal(meta('og:type'), animated ? 'video.other' : 'website');
  assert.equal(meta('og:site_name'), 'Scryer');
  assert.equal(meta('og:image:type'), 'image/png');
  assert.equal(meta('og:image:width'), '1200');
  assert.equal(meta('og:image:height'), '630');
  assert.ok(meta('og:image:alt')?.trim(), 'Missing poster alt text');
  assert.equal(meta('twitter:card', 'name'), animated ? 'player' : 'summary_large_image');
  for (const suffix of ['title', 'description', 'image', 'image:alt']) {
    assert.equal(meta(`twitter:${suffix}`, 'name'), meta(`og:${suffix}`));
  }
  assert.ok([...meta('og:description')].length <= 80, 'Card description must stay short');
  assert.equal(all('iframe').length, 0, 'App document must not be embedded in a share page');
  const discovery = all('link').filter(el => el.attribs.rel === 'alternate' && el.attribs.type === 'application/json+oembed');
  let player, stream, oembed;
  if (animated) {
    stream = exactLink(meta('og:video'), '/media/render.mp4');
    if (origin.startsWith('https:')) assert.equal(meta('og:video:secure_url'), stream);
    assert.equal(meta('og:video:type'), 'video/mp4');
    assert.equal(meta('og:video:width'), '1200');
    assert.equal(meta('og:video:height'), '630');
    player = exactLink(meta('twitter:player', 'name'), '/view/player');
    assert.equal(meta('twitter:player:width', 'name'), '1200');
    assert.equal(meta('twitter:player:height', 'name'), '630');
    assert.equal(meta('twitter:player:stream', 'name'), stream);
    assert.equal(meta('twitter:player:stream:content_type', 'name'), 'video/mp4');
    assert.equal(discovery.length, 1);
    oembed = exactLink(discovery[0].attribs.href, '/view/oembed');
  } else {
    assert.equal(discovery.length, 0);
    assert.ok(!all('meta').some(el => el.attribs.property?.startsWith('og:video') || el.attribs.name?.startsWith('twitter:player')));
  }
  let visible;
  if (format === 'mp4') {
    const videos = all('video');
    assert.equal(videos.length, 1);
    const v = videos[0];
    assert.ok('controls' in v.attribs && 'playsinline' in v.attribs, 'Video controls or playsinline missing');
    exactLink(v.attribs.poster, '/media/render.png');
    visible = exactLink(v.attribs.src || DomUtils.findOne(el => el.name === 'source', v.children)?.attribs.src, '/media/render.mp4');
  } else {
    const imgs = all('img').filter(el => el.attribs.src?.includes('/media/render.'));
    assert.equal(imgs.length, 1);
    visible = exactLink(imgs[0].attribs.src, `/media/render.${format}`);
    if (format === 'gif') {
      const still = all('source').find(el => el.attribs.media === '(prefers-reduced-motion: reduce)');
      exactLink(still?.attribs.srcset, '/media/render.png');
    }
  }
  return { poster, visible, player, stream, oembed, title: meta('og:title'), description: meta('og:description'), doc, headers: response.headers };
}

async function docker(...argv) {
  // Never dump worker stderr, submitted programs, or a full `docker inspect` on failure.
  try { return (await run('/usr/bin/docker', [...dockerFlags, ...argv], { env: dockerEnv, timeout: 10000, maxBuffer: 1024 ** 2 })).stdout.trim(); }
  catch { throw new Error(`Local Docker ${argv[0]} failed`); }
}

export async function imageId(stage) {
  const id = await docker('image', 'inspect', '--format', '{{.Id}}', `scryer-${stage}:0.1.0`);
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  return id;
}

// Inspect pixels using the pinned *local* capture image. The media comes in on stdin only:
// no bind mounts, host FFmpeg, host paths in media arguments, or networked decoder.
async function codec(image, command, args, input, limit) {
  const name = `scryer-proof-codec-${randomUUID()}`;
  const argv = [...dockerFlags, 'run', '--pull=never', '--rm', '-i', '--name', name, '--runtime=runc', '--network=none',
    '--ipc=private', '--cgroupns=private', '--read-only', '--user=1000:1000', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', `--security-opt=seccomp=${seccomp}`, '--cpus=1', '--pids-limit=256',
    '--memory=1g', '--memory-swap=1g', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=384m,uid=1000,gid=1000,mode=0700', '--shm-size=128m', '--log-driver=none',
    '--entrypoint', command, image, ...args];
  const r = spawnSync('/usr/bin/docker', argv, { env: dockerEnv, input, maxBuffer: limit + 65536, timeout: 60000, killSignal: 'SIGKILL' });
  if (r.error || r.status !== 0 || r.stdout.length > limit) {
    if (await docker('ps', '-aq', '--filter', `name=^/${name}$`)) await docker('rm', '-f', name);
    throw new Error(`${command} failed in the isolated capture image`);
  }
  return r.stdout;
}

async function probe(image, bytes, format) {
  const data = await codec(image, 'ffprobe', ['-v', 'error', '-protocol_whitelist', 'pipe', ...(format === 'gif' ? ['-ignore_loop', '1'] : []),
    '-show_format', '-show_streams', '-show_frames', '-show_entries',
    'format=format_name,duration:stream=codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,duration:frame=best_effort_timestamp_time,duration_time,pkt_duration_time',
    '-of', 'json', '-i', 'pipe:0'], bytes, 128 * 1024);
  const { streams, frames, format: container } = JSON.parse(data);
  assert.equal(streams.length, 1, `${format} must have one visual stream and no audio`);
  const [s] = streams;
  assert.deepEqual([s.codec_type, s.width, s.height], ['video', width, height]);
  assert.equal(s.codec_name, format === 'mp4' ? 'h264' : format);
  if (format === 'png') { assert.equal(frames.length, 1); return; }
  const times = frames.map(f => Math.round(Number(f.best_effort_timestamp_time) * 1000));
  if (format === 'mp4') {
    assert.ok(container.format_name.split(',').includes('mp4'));
    assert.equal(s.pix_fmt, 'yuv420p');
    const [num, den] = s.avg_frame_rate.split('/').map(Number);
    assert.equal(num / den, 10);
    assert.deepEqual(times, Array.from({ length: 25 }, (_, i) => i * 100));
    assert.equal(Math.round(Number(s.duration || container.duration) * 1000), 2500);
  } else {
    // Some encoders coalesce identical GIF frames. Use their presentation intervals,
    // not an assumed number of GIF image descriptors or an average frame-rate string.
    assert.equal(times[0], 0);
    assert.ok(times.length >= 2 && times.length <= 25);
    for (let i = 0; i < times.length; i++) {
      const dt = Math.round(Number(frames[i].duration_time ?? frames[i].pkt_duration_time) * 1000);
      assert.ok(dt >= 100 && dt % 100 === 0 && times[i] + dt === (times[i + 1] ?? 2500), 'Incorrect GIF presentation interval');
    }
    assert.ok(bytes.includes(Buffer.from('\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00', 'latin1')), 'GIF must loop forever');
  }
}

export async function decodeFrames(image, bytes, format) {
  const still = format === 'png';
  const samples = still ? [0] : [0, 4, 5, 9, 10, 15];
  const raw = await codec(image, 'ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'pipe',
    ...(format === 'gif' ? ['-ignore_loop', '1'] : []), '-i', 'pipe:0', '-map', '0:v:0', '-an',
    ...(still ? [] : ['-vf', `fps=10:start_time=0,select='${samples.map(n => `eq(n,${n})`).join('+')}'`, '-fps_mode', 'passthrough']),
    '-frames:v', String(samples.length), '-threads:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    bytes, frameBytes * samples.length);
  assert.equal(raw.length, frameBytes * samples.length, 'Unexpected decoded canvas size or frame count');
  return samples.map((_, i) => raw.subarray(i * frameBytes, (i + 1) * frameBytes));
}

const pre = [22, 43, 70], post = [18, 96, 88], band = [23, 34, 52];
function colorAt(frame, x, y) { const i = (y * width + x) * 3; return Array.from(frame.subarray(i, i + 3)); }
function near(a, b, tolerance = 12) { return a.every((v, i) => Math.abs(v - b[i]) <= tolerance); }
function changed(a, b, [x0, y0, x1, y1], threshold) {
  let count = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * width + x) * 3;
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > threshold) count++;
  }
  return count;
}
const captionArea = [200, 551, 1000, 625];

async function assertRepresentation(origin, source, mp4, url) {
  const head = await request(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  for (const h of ['accept-ranges', 'content-type', 'content-length', 'content-disposition', 'access-control-allow-origin', 'cache-control'])
    assert.equal(head.headers.get(h), mp4.headers.get(h), `HEAD ${h}`);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const partial = await request(url, { headers: { Range: 'bytes=0-15' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('accept-ranges'), 'bytes');
  assert.equal(partial.headers.get('content-range'), `bytes 0-15/${mp4.bytes.length}`);
  assert.equal(partial.headers.get('content-length'), '16');
  assert.ok(Buffer.from(await partial.arrayBuffer()).equals(mp4.bytes.subarray(0, 16)));
  const beyond = await request(url, { headers: { Range: `bytes=${mp4.bytes.length}-` } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), `bytes */${mp4.bytes.length}`);
  await beyond.body?.cancel();
  const escaped = 'Not a tag: <em data-scryer-note> & "quotes"';
  const card = await view(origin, { source: `title ${escaped}\ndescription ${escaped}\n# Safe metadata` }, 'png');
  assert.equal(card.title, escaped);
  assert.equal(card.description, escaped);
  assert.equal(DomUtils.findAll(el => 'data-scryer-note' in el.attribs, card.doc.children).length, 0);
  const htmlHead = await request(link(origin, '/view/mp4', { source }), { method: 'HEAD' });
  assert.equal(htmlHead.status, 200); assert.ok(Number(htmlHead.headers.get('content-length')) > 0);
  assert.equal((await htmlHead.arrayBuffer()).byteLength, 0);
}

function replace(source, before, after) {
  assert.equal(source.split(before).length, 2, 'Greeting fixture no longer has the documented unique command');
  return source.replace(before, after);
}

async function mediaProof(origin, image, source, compiled) {
  const card = await view(origin, { source }, 'mp4');
  assert.equal(card.title, 'Greeting desk');
  assert.equal(card.title, compiled.title);
  assert.equal(card.description, compiled.description);
  const social = await media(card.poster, 'png');
  assert.ok(social.bytes.length < 600000, 'Social PNG must be under 600 KB');
  assert.deepEqual([social.bytes.readUInt32BE(16), social.bytes.readUInt32BE(20)], [width, height]);
  const png = await media(link(origin, '/media/render.png', { source }), 'png');
  const gifCard = await view(origin, { source }, 'gif');
  const gif = await media(gifCard.visible, 'gif');
  for (const key of ['poster', 'player', 'stream', 'oembed']) assert.equal(gifCard[key], card[key]);
  assert.equal(gifCard.stream, card.visible);
  const mp4 = await media(gifCard.stream, 'mp4');
  for (const [format, result] of Object.entries({ png, gif, mp4 })) await probe(image, result.bytes, format);
  const [poster] = await decodeFrames(image, png.bytes, 'png');
  const [cardFrame] = social.bytes.equals(png.bytes) ? [poster] : await decodeFrames(image, social.bytes, 'png');
  assert.ok(near(colorAt(cardFrame, 40, 40), post) && near(colorAt(cardFrame, 20, 610), band),
    'The social poster must show the scripted post-click frame, not the opening screen');
  const posterFor = async s => (await decodeFrames(image, (await media(`${origin}/media/render.png`, 'png', {
    method: 'POST', body: new URLSearchParams({ source: s }) })).bytes, 'png'))[0];
  const late = await posterFor(replace(source, ' at 1000\n', ' at 2000\n'));
  const cleared = await posterFor(replace(source, '  caption The app greets {person}.', '  caption'));
  const renamed = await posterFor(replace(source, ' input person Ada', ' input person Grace'));
  for (const [name, frame, color] of [['poster', poster, post], ['delayed click', late, pre], ['cleared caption', cleared, post]]) {
    assert.ok(near(colorAt(frame, 40, 40), color), `${name}: wrong app state outside caption`);
  }
  assert.ok(near(colorAt(poster, 20, 610), band) && near(colorAt(cleared, 20, 610), post) &&
    near(colorAt(cleared, 600, 588), post), 'Clearing must uncover the app underneath the caption band');
  assert.ok(changed(poster, late, captionArea, 100) > 150, 'Expected different caption text');
  assert.ok(changed(poster, renamed, [95, 122, 1100, 245], 75) > 30, 'Changing the binding must change the displayed greeting, not just the input');
  assert.ok(changed(poster, renamed, captionArea, 100) > 80, 'Changing the binding must change caption text');
  for (const [type, result] of [['gif', gif], ['mp4', mp4]]) {
    const [initial, beforeFill, atFill, beforeClick, atClick, after] = await decodeFrames(image, result.bytes, type);
    assert.ok(changed(beforeFill, atFill, [100, 290, 475, 400], 75) > 30, `${type}: fill must first appear at 500 ms`);
    for (const f of [initial, beforeClick]) assert.ok(near(colorAt(f, 40, 40), pre), `${type}: click applied too soon`);
    for (const f of [atClick, after]) assert.ok(near(colorAt(f, 40, 40), colorAt(poster, 40, 40)), `${type}: missing click at 1000 ms`);
    assert.ok(near(colorAt(initial, 20, 610), band) && near(colorAt(after, 20, 610), band), `${type}: missing caption band`);
    assert.ok(changed(initial, after, captionArea, 100) > 150, `${type}: caption did not change`);
    const wrongCaption = changed(initial, after, captionArea, 100);
    assert.ok(changed(initial, late, captionArea, 100) < wrongCaption / 2 && changed(after, poster, captionArea, 100) < wrongCaption / 2,
      `${type}: caption glyphs disagree with the PNG at the same script state`);
  }
  // Animation local time starts when the click creates it, not at document time zero.
  // The timer and the animation must both advance, including between PNG poster samples.
  const animation = `html
 <main style="position:fixed;inset:0;background:white"><button type="button" id="start">Start</button><div id="tile" style="position:fixed;left:100px;top:100px;width:80px;height:80px;background:#2864d0"></div></main>
script
 const tile = document.getElementById("tile")
 document.getElementById("start").onclick = () => {
   tile.animate([{transform:"translateX(0px)"},{transform:"translateX(400px)"}], {duration:1000,fill:"forwards"})
   setTimeout(() => tile.style.background = "#15904a", 300)
 }
scryer
 duration 2000
 poster 1000
 at 1000
  click #start`;
  const started = await posterFor(animation), halfway = await posterFor(replace(animation, ' poster 1000', ' poster 1500'));
  assert.ok(near(colorAt(started, 130, 130), [40, 100, 208]) && near(colorAt(halfway, 130, 130), [255, 255, 255]) &&
    near(colorAt(halfway, 330, 130), [21, 144, 74]), 'Action-created animation or JavaScript timer used the wrong clock');
  await assertRepresentation(origin, source, mp4, gifCard.stream);
  return gifCard;
}

async function expectError(response, status, code, line) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type') || '', /^application\/json\b/);
  const e = await response.json();
  assert.deepEqual(Object.keys(e).sort(), line ? ['error', 'line', 'message'] : ['error', 'message']);
  assert.equal(e.error, code);
  assert.ok(typeof e.message === 'string' && e.message.length > 0 && e.message.length < 512);
  assert.equal(e.line, line);
}

async function diagnostics(origin, source, client, engine) {
  const feudImport = 'https://scroll.surf/microlangs/familyFeud.parsers';
  const cases = [
    ['scryer\n duration 2500\n at 123\n  caption Soon', 3],
    ['scryer\n at 0\n  caption Welcome {Unknown}', 3],
    ['scryer\n duration 2500\nscryer\n poster 0', 3],
    ['title Local document\nimport missing.scroll\n# Section', 2],
    ['title Local document\nmissing.scroll\n# Section', 2],
    ['title Local document\nmissing.parsers\n# Section', 2],
    [`${feudImport}\r\n\r\nhttps://scroll.surf/microlangs/other.parsers`, 3],
    [`title Local document\nimport ${feudImport}`, 2],
    ['title Local document\nprogram.py\n# Section', 2],
    ['title Local document\nimportOnly\n# Section', 2],
    ['title Local document\nbuildTxt\n# Section', 2],
  ];
  const missing = replace(source, '  click #greet', '  click #missing');
  cases.push([missing, missing.split('\n').indexOf('  click #missing') + 1]);
  const disabled = replace(source, 'id="greet"', 'id="greet" disabled');
  cases.push([disabled, disabled.split('\n').indexOf('  click #greet') + 1]);
  for (const [program, line] of cases) {
    await expectError(await request(`${origin}/media/render.png`, { method: 'POST', body: new URLSearchParams({ source: program }) }), 422, 'invalid_program', line);
  }
  const literal = await client.compile(`title Script literal\nscript\n const note = \`\n scryer\n  at 99999\n ${feudImport}\n \`;\nfamilyFeud\n# Ordinary page`, engine);
  assert.ok(literal.html.includes(`\n${feudImport}\n`), 'Indented script data must survive unchanged');
  assert.ok(!literal.html.includes('class="feud-board"'), 'A literal must not install a parser');
  assert.deepEqual(literal.timeline, { version: 1, durationMs: 3000, posterMs: 0, steps: [] });
  await assert.rejects(client.capture({ ...literal, timeline: { ...literal.timeline,
    steps: [{ atMs: 0, actions: [{ op: 'click', id: 'not an id', line: 4 }] }] } }, 'png', engine), { code: 'invalid_program', line: 4 });

  // Exercise a different filename, teams, rounds and both point notations through
  // the real broker. Inspect the data emitted into the board, not fallback paragraphs.
  const edited = await client.compile([
    'permalink pantry.html', 'buildHtml', 'title Pantry survey', 'description Kitchen picks.',
    'baseUrl https://example.invalid/', 'twitter @kitchen', 'twitterPlayerMetaTags', feudImport,
    'familyFeud', 'teams Blue, Gold', '# Pick a utensil', 'Spoon 12', '42 Fork', '# Pick a drink', 'Tea 22',
  ].join('\r\n'), engine);
  assert.equal(edited.title, 'Pantry survey'); assert.equal(edited.description, 'Kitchen picks.');
  const doc = parseDocument(edited.html);
  const meta = name => DomUtils.findOne(el => el.name === 'meta' && el.attribs.name === name, doc.children)?.attribs.content;
  assert.equal(meta('twitter:card'), 'player'); assert.equal(meta('twitter:site'), '@kitchen');
  assert.equal(meta('twitter:player'), 'https://example.invalid/pantry.html');
  assert.equal(meta('twitter:image'), 'https://example.invalid/pantry.png');
  const payload = /const game = (.+?);const rounds = game\.rounds;/.exec(edited.html);
  assert.ok(payload, 'Missing game data in compiled board');
  assert.deepEqual(JSON.parse(payload[1]), { teams: ['Blue', 'Gold'], rounds: [
    { question: 'Pick a utensil', answers: [{ text: 'Fork', points: 42 }, { text: 'Spoon', points: 12 }] },
    { question: 'Pick a drink', answers: [{ text: 'Tea', points: 22 }] },
  ] });
}

async function listen(server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}

async function deniedNetwork(origin, dir) {
  let hits = 0;
  const counter = createServer((_req, res) => { hits++; res.writeHead(204).end(); });
  const instrument = await listen(counter);
  try {
    assert.equal((await request(`${instrument}/control`)).status, 204); assert.equal(hits, 1);
    const source = `title Optional image\nhtml\n <h1>Offline page</h1><img src="${instrument}/optional-image" alt="Optional">`;
    await media(`${origin}/media/render.png`, 'png', { method: 'POST', body: new URLSearchParams({ source }) });
    assert.equal(hits, 1, 'Worker contacted the test origin');
  } finally { await close(counter); }
  // A second, real API with a deliberately absent Unix socket; never stop the live broker.
  const { createService } = await import('../server.mjs');
  const isolated = createService({ worker: brokerClient(join(dir, 'absent.sock')) });
  const noWorker = await listen(isolated);
  try {
    const home = await ok(await request(`${noWorker}/`));
    assert.ok((await home.text()).includes('Generate links'), 'Landing page should still explain the service');
    await expectError(await request(link(noWorker, '/media/render.png', { source: '# Fresh request' })), 503, 'sandbox_unavailable');
  } finally { await close(isolated); }
}

function sizeOption(options) {
  const m = /(?:^|,)size=(\d+)([kmgt]?)(?:b)?(?:,|$)/i.exec(options || '');
  return m ? Number(m[1]) * 1024 ** ['', 'k', 'm', 'g', 't'].indexOf(m[2].toLowerCase()) : NaN;
}
function profile(info, stage, image) {
  const h = info.HostConfig, c = info.Config, capture = stage === 'capture';
  assert.equal(info.Image, image);
  assert.match(c.User, /^(?!0(?:[:]|$)|root(?:[:]|$)).+/);
  assert.equal(h.Runtime, capture ? 'runc' : 'runsc');
  assert.equal(h.NetworkMode, 'none'); assert.equal(h.IpcMode, 'private');
  assert.ok(!h.PidMode || h.PidMode === 'private'); assert.equal(h.CgroupnsMode, 'private');
  assert.ok(h.ReadonlyRootfs && !h.Privileged && !h.PublishAllPorts);
  assert.deepEqual(h.CapDrop?.map(s => s.toUpperCase()), ['ALL']);
  assert.ok(!(h.CapAdd?.length || h.Devices?.length || h.DeviceRequests?.length || h.DeviceCgroupRules?.length));
  assert.ok(!h.Binds?.length && !h.VolumesFrom?.length && info.Mounts.every(m => m.Type === 'tmpfs'), 'Host/persistent mount in a job');
  assert.ok(h.SecurityOpt.some(opt => /^no-new-privileges(?:[=:]true)?$/.test(opt)));
  if (capture) assert.ok(h.SecurityOpt.some(opt => /^seccomp[=:]/.test(opt) && !opt.includes('unconfined')), 'Missing Chromium seccomp policy');
  assert.equal(h.NanoCpus || h.CpuQuota / h.CpuPeriod * 1e9, 1e9);
  assert.equal(h.Memory, (capture ? 1024 : 512) * 1024 ** 2); assert.equal(h.MemorySwap, h.Memory);
  assert.equal(h.PidsLimit, 256); assert.equal(h.LogConfig.Type, 'none');
  assert.equal(sizeOption(h.Tmpfs?.[capture ? '/tmp' : '/tmp/job']), (capture ? 384 : 32) * 1024 ** 2);
  if (capture) assert.equal(h.ShmSize, 128 * 1024 ** 2);
  else {
    const args = [info.Path, ...info.Args];
    assert.ok(args.includes('--permission') && !args.some(arg => /^--allow-(?:child-process|worker|addons|net)(?:=|$)/.test(arg)), 'Missing restricted Node entrypoint');
    assert.deepEqual(args.filter(arg => arg.startsWith('--allow-')).sort(),
      ['--allow-fs-read=/opt/scryer', '--allow-fs-read=/tmp/job', '--allow-fs-write=/tmp/job']);
  }
  assert.ok(!c.Env?.some(e => e.startsWith('SCRYER_SOCKET=') || e.startsWith('DOCKER_HOST=')), 'Scheduler environment inside a job');
}

// The inspect JSON is configuration, not proof that the Linux kernel applied it. Read the
// actual v2 controllers of the running container PID (allow a runtime to add a child cgroup).
async function hostLimits(pid, memory) {
  assert.ok(Number.isInteger(pid) && pid > 1, 'Missing running host PID');
  const cg = (await readFile(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find(s => s.startsWith('0::/'));
  assert.ok(cg && cg !== '0::/', 'Expected isolated unified cgroup');
  const root = '/sys/fs/cgroup', confirmed = new Set();
  for (let dir = join(root, cg.slice(3)); dir.startsWith(root + '/'); dir = dirname(dir)) {
    for (const key of ['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max']) {
      if (confirmed.has(key)) continue;
      let v;
      try { v = (await readFile(join(dir, key), 'utf8')).trim(); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      const [a, b] = v.split(/\s+/).map(Number);
      if ((key === 'cpu.max' && a === b && a > 0) || (key === 'memory.max' && a === memory) ||
          (key === 'memory.swap.max' && a === 0) || (key === 'pids.max' && a === 256)) confirmed.add(key);
    }
    if (confirmed.size === 4) return;
  }
  throw new Error('Job cgroup did not enforce the CPU, memory, swap and PID limits');
}

// Observe real IPC jobs in the short interval before the broker removes them. Read-only
// inspection; destructive operations below are ONLY on names from our own onCreated hook.
async function observed(stage, image, invoke) {
  const filters = ['--filter', `label=${label}`, '--filter', `label=org.scryer.stage=${stage}`];
  assert.equal(await docker('ps', '-aq', ...filters), '', 'Use an idle, dedicated worker for integration');
  let finished = false;
  const job = invoke().finally(() => { finished = true; });
  const observe = async () => {
    while (!finished) {
      const ids = (await docker('ps', '-q', '--no-trunc', ...filters)).split('\n').filter(Boolean);
      assert.ok(ids.length <= 1, 'Concurrent job detected on the test worker');
      if (ids.length) {
        const [info] = JSON.parse(await docker('inspect', ids[0]));
        profile(info, stage, image);
        await hostLimits(info.State.Pid, info.HostConfig.Memory);
        assert.match(info.NetworkSettings.SandboxID, /^[0-9a-f]{64}$/, 'Missing private network sandbox');
        return { container: info.Id, sandbox: info.NetworkSettings.SandboxID };
      }
      await delay(25);
    }
    throw new Error(`Did not observe the broker's ${stage} container`);
  };
  return Promise.all([job, observe()]);
}

async function observeRenderer(name) {
  // Read only the test job's process state, independently of the worker's chrome://sandbox
  // attestation. A seccomp filter on the container alone is not Chromium's renderer sandbox.
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    const ps = await docker('top', name, '-eo', 'pid,uid,args');
    assert.ok(!/(?:^|\s)--no-sandbox(?:\s|$)/m.test(ps), 'Found unsandboxed Chromium');
    for (const row of ps.split('\n').filter(s => /\s--type=renderer(?:\s|$)/.test(s))) {
      const [, pid, uid] = /^\s*(\d+)\s+(\d+)\s/.exec(row) || [];
      assert.ok(Number(uid) > 0, 'Root or unidentified renderer');
      let status;
      try { status = await readFile(`/proc/${pid}/status`, 'utf8'); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      const levels = /^NSpid:\s*(.+)$/m.exec(status)?.[1].trim().split(/\s+/).length || 0;
      const filters = /^Seccomp_filters:\s*(\d+)$/m.exec(status);
      if (levels >= 3 && /^NoNewPrivs:\s*1$/m.test(status) && /^Seccomp:\s*2$/m.test(status) && (!filters || Number(filters[1]) >= 2)) return;
    }
    await delay(75);
  }
  throw new Error('Did not observe a non-root Chromium renderer in its nested PID and seccomp sandbox');
}

async function scratchAndDeadline(compiled, image, dir) {
  const { runContainer } = await import('../broker.mjs');
  const hostMarker = join(dir, 'dummy-host-marker');
  const scratch = `/tmp/scryer-proof-${randomUUID()}`;
  const input = Buffer.from(JSON.stringify(compiled));
  await writeFile(hostMarker, 'test-only marker', { mode: 0o600 });
  const envKey = 'SCRYER_TEST_DUMMY_MARKER', prior = process.env[envKey];
  process.env[envKey] = randomUUID();
  const names = [];
  try {
    for (const delayed of [true, false]) {
      const created = Promise.withResolvers();
      const controller = new AbortController();
      const result = runContainer('capture', image, 'mp4', input, { ...(delayed ? { timeoutMs: 8000 } : {}),
        signal: controller.signal, onCreated: name => created.resolve(name) }).then(bytes => ({ bytes }), error => ({ error }));
      try {
        const name = await Promise.race([created.promise, result.then(() => { throw new Error('Test-owned worker did not reach create'); })]);
        names.push(name);
        const until = Date.now() + 5000;
        while (await docker('inspect', '-f', '{{.State.Running}}', name) !== 'true') {
          assert.ok(Date.now() < until, 'Test-owned worker did not start'); await delay(30);
        }
        const script = `const fs = require('node:fs'); const [host, scratch, write] = process.argv.slice(1);
          if (process.getuid() === 0 || fs.existsSync(host) || fs.existsSync(scratch) || process.env.SCRYER_TEST_DUMMY_MARKER !== undefined) process.exit(1);
          if (write === 'yes') { fs.writeFileSync(scratch, 'job-local', {flag:'wx'}); if (!fs.existsSync(scratch)) process.exit(1); }`;
        await docker('exec', name, 'node', '-e', script, hostMarker, scratch, delayed ? 'yes' : 'no');
        // Freeze our known-good job rather than introducing a hang or a hostile program.
        if (delayed) { await docker('pause', name); assert.equal(await docker('inspect', '-f', '{{.State.Paused}}', name), 'true'); }
        else await observeRenderer(name);
        const out = await result;
        if (delayed) { assert.equal(out.error?.code, 'deadline'); assert.ok(!out.bytes, 'Deadline returned partial media'); }
        else { assert.ok(!out.error, 'Fresh capture failed after timeout'); signature(out.bytes, 'mp4'); }
        assert.equal(await docker('ps', '-aq', '--filter', `name=^/${name}$`), '', 'Surviving test worker after completion');
      } finally { controller.abort(); await result; }
    }
    assert.notEqual(names[0], names[1]);
  } finally {
    if (prior === undefined) delete process.env[envKey]; else process.env[envKey] = prior;
    for (const name of names) if (await docker('ps', '-aq', '--filter', `name=^/${name}$`)) await docker('rm', '-f', name);
  }
}

async function animatedImage(image) {
  await image.evaluate(i => i.decode());
  assert.deepEqual(await image.evaluate(i => [i.naturalWidth, i.naturalHeight]), [width, height]);
  const first = await image.screenshot({ animations: 'allow' });
  for (let i = 0; i < 12; i++) {
    await delay(300);
    if (!first.equals(await image.screenshot({ animations: 'allow' }))) return;
  }
  throw new Error('Browser displayed a still image instead of playing the GIF');
}

async function playEmbeddedCard(context, origin, card) {
  const discovery = await ok(await request(card.oembed));
  const embed = await discovery.json();
  assert.equal(embed.type, 'video'); assert.equal(embed.thumbnail_url, card.poster);
  // Serve the discovered iframe verbatim on a different loopback origin; no
  // social client, external network, or cooperation from a platform is assumed.
  const parent = new URL('/test-embed-consumer', origin);
  parent.hostname = '127.0.0.1'; parent.port = parent.port === '18787' ? '18788' : '18787';
  const page = await context.newPage();
  try {
    await page.route(parent.href, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: embed.html }));
    await page.goto(parent.href, { waitUntil: 'domcontentloaded' });
    const video = page.frameLocator('iframe').locator('video');
    await video.waitFor();
    const player = page.frame({ url: u => u.href === card.player });
    assert.ok(player, 'oEmbed must frame the advertised player');
    assert.ok(await video.evaluate(v => v.controls && v.muted && v.playsInline && v.loop));
    await video.click(); // Exercise playback after user activation, not automatic playback.
    await video.evaluate(v => v.play());
    await player.waitForFunction(stream => {
      const v = document.querySelector('video');
      return v && !v.error && v.currentSrc === stream && v.videoWidth === 1200 && v.videoHeight === 630 && v.currentTime >= 1;
    }, card.stream, { timeout: 15000 });
  } finally { await page.close(); }
}

async function browserProof(origin, source, card) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ chromiumSandbox: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1,
      reducedMotion: 'reduce', serviceWorkers: 'block', acceptDownloads: false });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await context.route('**/*', r => {
      const u = new URL(r.request().url());
      return u.origin === origin && !u.searchParams.has('url') ? r.continue() : r.abort(); // Never fetch the live examples in this suite.
    });
    await playEmbeddedCard(context, origin, card);
    const page = await context.newPage(); page.setDefaultTimeout(90000);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.locator('#scroll-source').fill(source);
    const outputs = page.locator('#outputs'), shareAction = 'Copy link with preview', directAction = 'Copy direct media URL';
    const headFor = url => req => req.method() === 'HEAD' && req.url() === url;
    async function checkCopy(group, action, url) {
      await group.getByRole('button', { name: action, exact: true }).click();
      await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, url, { timeout: 5000 });
    }
    for (const format of ['png', 'gif', 'mp4']) {
      if (format === 'mp4') await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#format').selectOption(format);
      const mediaUrl = link(origin, `/media/render.${format}`, { source }), share = link(origin, `/view/${format}`, { source });
      // Hold the last prerequisite even on a hot cache. An animated share
      // must wait for its MP4 HEAD, not just for the share page's poster.
      const prerequisite = format === 'png' ? share : link(origin, '/media/render.mp4', { source });
      const release = Promise.withResolvers();
      await page.route(u => u.href === prerequisite, async route => {
        if (route.request().method() === 'HEAD') await release.promise;
        await route.continue();
      }, { times: 1 });
      try {
        await Promise.all([page.waitForRequest(headFor(prerequisite)), page.locator('#generate').click()]);
        await page.waitForFunction(expected => document.querySelector('#media-url')?.value === expected, mediaUrl);
        assert.ok(await outputs.getByRole('button', { name: shareAction, exact: true }).isDisabled());
        assert.equal(await page.locator('#share-url').inputValue(), '');
        await checkCopy(outputs, directAction, mediaUrl);
      } finally { release.resolve(); }
      await checkCopy(outputs, shareAction, share);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Horizontal overflow in builder');
      const snippet = await page.locator('#embed-snippet').inputValue();
      if (format === 'mp4') {
        const video = page.locator('#preview video');
        await video.waitFor();
        assert.ok(await video.evaluate(v => v.controls && v.playsInline));
        const embedded = DomUtils.findOne(el => el.name === 'video', parseDocument(snippet).children)?.attribs;
        assert.ok(embedded && 'controls' in embedded && 'playsinline' in embedded && embedded.src === mediaUrl &&
          embedded.poster === link(origin, '/media/render.png', { source }), 'Copied HTML must play the real MP4 with its generated poster');
        await video.evaluate(v => { v.muted = true; void v.play(); });
        await page.waitForFunction(() => { const v = document.querySelector('#preview video'); return v && !v.error && v.videoWidth === 1200 && v.videoHeight === 630 && v.currentTime >= 1; }, null, { timeout: 15000 });
      } else {
        const img = page.locator('#preview img'); await img.waitFor();
        if (format === 'png') { await img.evaluate(i => i.decode()); assert.equal(await img.evaluate(i => i.naturalWidth), width); }
        if (format === 'gif') {
          const toggle = page.locator('#gif-toggle');
          if (await toggle.isVisible() && /play/i.test(await toggle.innerText())) await toggle.click();
          await animatedImage(img);
          const rendered = spawnSync('cmark', [], { input: snippet, encoding: 'utf8', timeout: 5000, maxBuffer: 65536 });
          assert.ok(!rendered.error && rendered.status === 0, 'Install the cmark CLI for the Markdown client check');
          const md = await context.newPage();
          try {
            await md.setContent(rendered.stdout);
            assert.ok(await md.locator('a').getAttribute('href') === share, 'README image must link to the share page');
            assert.ok(await md.locator('a > img').getAttribute('src') === mediaUrl, 'Markdown must use the direct media URL');
            await animatedImage(md.locator('a > img'));
          } finally { await md.close(); }
        }
      }
    }
    const bad = 'scryer\n duration 2500\n at 123\n  caption Soon';
    await page.locator('#scroll-source').fill(bad);
    assert.ok(await outputs.isHidden() && await page.locator('#share-url').inputValue() === '', 'Editing must invalidate prepared links');
    await page.locator('#generate').click();
    await page.locator('#render-status[data-kind="error"]').waitFor();
    assert.ok((await page.locator('#render-status').innerText()).includes('Line 3'));
    assert.ok(await page.locator('#scroll-source').inputValue() === bad, 'The input was erased on a render error');
    await outputs.locator('[data-share-status][data-kind="error"]').waitFor();
    assert.ok(await outputs.getByRole('button', { name: shareAction, exact: true }).isDisabled());

    const example = page.locator('.scenario'), illustrated = await page.locator('#edit-knowscam-preview').inputValue();
    const exampleShare = link(origin, '/view/gif', { source: illustrated });
    await Promise.all([page.waitForRequest(headFor(exampleShare)), example.locator('.example-links summary').click()]);
    await checkCopy(example, shareAction, exampleShare);

    // Remote requests are blocked above. A failed poster must leave the direct
    // media URL usable, including in a browser with no clipboard API.
    const raw = page.locator('.example').filter({ has: page.getByRole('heading', { name: 'Raw file', exact: true }) });
    const direct = link(origin, '/media/render.png', { url: await raw.locator('.source-address').getAttribute('href') });
    await raw.locator('.example-links summary').click();
    await raw.locator('[data-share-status][data-kind="error"]').waitFor();
    assert.ok(await raw.getByRole('button', { name: shareAction, exact: true }).isDisabled());
    await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); });
    await raw.getByRole('button', { name: directAction, exact: true }).click();
    assert.ok(await page.evaluate(url => {
      const field = document.activeElement;
      return field.value === url && field.selectionStart === 0 && field.selectionEnd === url.length;
    }, direct), 'Manual copy must select the complete direct media URL');
  } finally { await browser.close(); }
}

async function main() {
  const origin = loopbackOrigin(), client = brokerClient();
  const engine = await client.engine().catch(() => { throw new Error('No healthy broker at SCRYER_SOCKET; wait for its isolated startup render.'); });
  assert.match(engine, /^[a-f0-9]{64}$/, 'Broker must be healthy and image-versioned');
  await (await ok(await request(`${origin}/`))).body?.cancel();
  const source = await readFile(new URL('../examples/greeting.scroll', import.meta.url), 'utf8');
  const compileImage = await imageId('compile'), captureImage = await imageId('capture');
  const [compiled, compilerId] = await observed('compile', compileImage, () => client.compile(source, engine));
  assert.deepEqual(Object.keys(compiled).sort(), ['description', 'html', 'timeline', 'title']);
  assert.equal(compiled.title, 'Greeting desk');
  const atLine = command => source.split('\n').indexOf(command) + 1;
  assert.deepEqual(compiled.timeline, { version: 1, durationMs: 2500, posterMs: 1500, steps: [
    { atMs: 0, actions: [{ op: 'caption', text: 'Enter a name.', line: atLine('  caption Enter a name.') }] },
    { atMs: 500, actions: [{ op: 'fill', id: 'name', text: 'Ada', line: atLine('  fill #name {person}') }] },
    { atMs: 1000, actions: [{ op: 'click', id: 'greet', line: atLine('  click #greet') },
      { op: 'caption', text: 'The app greets Ada.', line: atLine('  caption The app greets {person}.') }] },
  ] }, 'Incorrect compiled greeting timeline');
  const [bytes, captureId] = await observed('capture', captureImage, () => client.capture(compiled, 'png', engine));
  signature(bytes, 'png');
  assert.notEqual(compilerId.container, captureId.container); assert.notEqual(compilerId.sandbox, captureId.sandbox);
  console.log('PASS: real compile/capture IPC and inspected worker profiles');
  const card = await mediaProof(origin, captureImage, source, compiled);
  console.log('PASS: frame cadence, app and caption pixels, silent video, share metadata, HEAD and Range');
  const dir = await mkdtemp(join(tmpdir(), 'scryer-isolation-proof-'));
  try {
    await diagnostics(origin, source, client, engine);
    await deniedNetwork(origin, dir);
    await scratchAndDeadline(compiled, captureImage, dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
  // Exercise the documented GET exactly and also submit an uncached job after the failures.
  await media(`${origin}/media/render.png`, 'png', { method: 'POST', body: new URLSearchParams({ source: `# Healthy ${randomUUID()}` }) });
  const hello = await media(link(origin, '/media/render.png', { source: '# Hello Scryer' }), 'png');
  const [heading] = await decodeFrames(captureImage, hello.bytes, 'png');
  let ink = 0;
  for (let i = 0; i < heading.length; i += 3) if (Math.abs(heading[i] - heading[heading.length - 3]) > 80) ink++;
  assert.ok(ink > 100, 'Fresh Hello Scryer page appears blank');
  assert.equal(await client.engine(), engine);
  console.log('PASS: diagnostics with source lines, denied capabilities, scratch separation, deadline cleanup and recovery');
  await browserProof(origin, source, card);
  console.log('PASS: oEmbed iframe playback, desktop/mobile builder, animated GIF, native MP4 and linked Markdown image');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const where = /integration\.mjs:\d+/.exec(error.stack)?.[0] || 'integration';
    console.error(`FAIL (${where}): ${String(error.message).split('\n')[0].split('?')[0].slice(0, 240)}`);
    process.exitCode = 1;
  });
}
