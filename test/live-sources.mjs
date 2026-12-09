#!/usr/bin/env node
// Optional, live-network suite. Start the real API/broker with loopback PUBLIC_ORIGIN.
// ONLY the service's resolver contacts GitHub; this client never downloads the upstream page,
// its assets or the source itself. Set SCRYER_EVIDENCE_DIR to an existing directory to keep PNGs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerClient } from '../broker-client.mjs';
import { decodeFrames, imageId, link, loopbackOrigin, media, view } from './integration.mjs';

const samples = {
  raw: 'https://raw.githubusercontent.com/ethanwillis/KNOWSCAM/refs/heads/main/readme.scroll',
  blob: 'https://github.com/ethanwillis/KNOWSCAM/blob/main/readme.scroll',
};
// A discovery observation, NOT an immutable assertion about the contents of main.
const observedInPlanning = '61e9a08b3207994ab61cb1f2cbed82c7c0eb76d8996bed5aac82c4e04181fa21';

function offlineAdapters() {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=offline proposal adapters',
    fileURLToPath(new URL('./source.test.mjs', import.meta.url))], { encoding: 'utf8', timeout: 30000, maxBuffer: 256 * 1024 });
  const ran = result.stdout?.split('\n').some(l => /^\s*ok \d+ - .*offline proposal adapters/i.test(l) && !/# (skip|todo)/i.test(l));
  assert.ok(!result.error && result.status === 0 && ran, 'Offline proposal adapter fixture did not run and pass');
  console.log('OFFLINE PASS: raw and GitHub Raw-button adapters agree on a recorded fixture; this is not live-provider evidence.');
}

function dashboard(frame) {
  // In the supplied UI the left figure has two filled, separated robot eyes. The semicircular
  // meter has a warm left arc, a green right arc and a light central needle on a dark stage.
  // Inspect independent regions to reject e.g. a solid poster, Scroll text, or an error page.
  // These are visual regression landmarks, not an assertion about microphone measurements.
  const offset = (x, y) => (1200 * y + x) * 3;
  const robotInk = (x, y) => {
    const i = offset(x, y), r = frame[i], g = frame[i+1], b = frame[i+2];
    return r > 36 && r < 140 && g > r && b > g + 6;
  };
  let eyes = 0, warm = 0, green = 0, needle = 0;
  for (let y = 80; y < 350; y++) {
    for (let x = 85; x < 265; x++) {
      if (robotInk(x, y) && robotInk(x+10, y) && !robotInk(x+27, y) && robotInk(x+39, y) && robotInk(x+49, y)) eyes++;
    }
    for (let x = 345; x < 860; x++) {
      const i = offset(x, y), r = frame[i], g = frame[i+1], b = frame[i+2];
      if (x < 590 && r > 130 && r > g * 1.35 && r > b * 1.35) warm++;
      if (x > 610 && g > 120 && g > r * 1.35 && g > b * 1.08) green++;
      if (Math.abs(x - 600) <= 5 && Math.min(r, g, b) > 190) needle++;
    }
  }
  assert.ok(eyes > 20, 'No paired robot eyes in the left dashboard figure');
  assert.ok(warm > 350 && green > 350 && needle > 50, 'No colored gauge and initial needle in the dashboard');
}

async function sample(origin, name, url, image, dir) {
  // Exercise BOTH public routes, even when one fails upstream. Don't use an injected source
  // or assert equality based on URL shape. Compare the bytes' source identities from the API.
  const results = await Promise.allSettled([view(origin, { url }, 'png'), media(link(origin, '/media/render.png', { url }), 'png')]);
  for (const r of results) if (r.status === 'rejected') throw r.reason;
  const [{ value: card }, { value: png }] = results;
  const digest = png.headers.get('x-scryer-source-sha256');
  assert.ok(/^[0-9a-f]{64}$/.test(digest) && card.headers.get('x-scryer-source-sha256') === digest, 'Missing or different media/view source identity');
  if (digest !== observedInPlanning) console.log(`LIVE ${name}: source changed since discovery; current SHA-256 ${digest}`);
  assert.ok(card.title.toLowerCase().includes('knowscam'), 'Share metadata no longer describes the supplied dashboard');
  const { bytes: still, headers } = await media(card.poster, 'png');
  assert.equal(headers.get('x-scryer-source-sha256'), digest);
  assert.deepEqual([still.readUInt32BE(16), still.readUInt32BE(20)], [1200, 630]);
  assert.ok(still.length < 600_000, 'Social card exceeds the image budget');
  if (png.bytes.length < 600_000) assert.deepEqual(still, png.bytes, 'Small poster should keep the original capture');
  assert.deepEqual([png.bytes.readUInt32BE(16), png.bytes.readUInt32BE(20)], [1200, 630]);
  if (dir) await writeFile(join(dir, `${name}.png`), png.bytes, { flag: 'wx', mode: 0o600 });
  const [frame] = await decodeFrames(image, png.bytes, 'png');
  dashboard(frame);
  console.log(`LIVE ${name}: 1200×630 dashboard, robot/gauge landmarks, generated Open Graph poster; source SHA-256 ${digest}`);
  return digest;
}

async function main() {
  const origin = loopbackOrigin();
  await brokerClient().engine().catch(() => { throw new Error('No healthy broker at SCRYER_SOCKET; live rendering requires real workers.'); });
  const image = await imageId('capture');
  const dir = process.env.SCRYER_EVIDENCE_DIR ? await mkdtemp(join(process.env.SCRYER_EVIDENCE_DIR, 'knowscam-')) : null;
  if (dir) console.log(`PNG evidence directory: ${dir}`);
  const digests = [];
  for (const [name, url] of Object.entries(samples)) {
    try { digests.push(await sample(origin, name, url, image, dir)); }
    catch (error) { console.error(`LIVE ${name} FAILED: ${String(error.message).split('\n')[0].slice(0, 180)}`); }
  }
  if (digests.length !== 2 || digests[0] !== digests[1]) {
    if (digests.length === 2) console.error('LIVE: source digests differ; the two requests may have straddled a branch update.');
    offlineAdapters();
    throw new Error('Both live references were not verified at the same revision.');
  }
  if (digests[0] !== observedInPlanning) {
    console.log('LIVE CHANGED: both URLs now resolve to the same new source; the discovery digest is historical.');
    offlineAdapters();
  }
  console.log('LIVE PASS: both public routes rendered the same upstream revision. No acoustic test was requested.');
}

main().catch(error => { console.error(`FAIL: ${String(error.message).split('\n')[0].slice(0, 200)}`); process.exitCode = 1; });
