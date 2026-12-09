import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';

const width = 1200, height = 630, byteLimit = 600_000;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const end = Buffer.from('0000000049454e44ae426082', 'hex');
const invalid = () => new Error('Unexpected capture PNG');
let encoders = 0;

// Take only a capture buffer, never a source document, URL, or file path. An
// oversized capture is cloned into a bounded encoder thread, not transferred:
// the render cache still owns the original download. Keep HTTP responsive and
// let the last departing cache consumer stop both capture and conversion.
export async function socialPoster(png, signal) {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(png) || png.length < 45 || png.length > 16 * 1024 ** 2 ||
      !png.subarray(0, 8).equals(signature) || png.readUInt32BE(8) !== 13 ||
      png.toString('latin1', 12, 16) !== 'IHDR' || png.readUInt32BE(16) !== width ||
      png.readUInt32BE(20) !== height || !png.subarray(-12).equals(end)) throw invalid();
  if (png.length < byteLimit) return png;
  if (encoders >= 2) throw Object.assign(new Error('Poster encoders busy'), { code: 'busy' });

  const worker = new Worker(new URL(import.meta.url), { workerData: { scryerPoster: png } });
  encoders++;
  const stop = () => { void worker.terminate(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      let poster;
      worker.once('message', bytes => { poster = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength); });
      worker.once('error', reject);
      worker.once('exit', code => code === 0 && poster ? resolve(poster) : reject(invalid()));
    });
  } finally {
    signal.removeEventListener('abort', stop);
    encoders--;
  }
}

function decode(png) {
  // pngjs bounds its non-interlaced inflate using IHDR. Don't let a second
  // header replace those dimensions, or an overlong palette/chunk list drive
  // allocations. Its Adam7 path needs an independent inflate bound.
  const adam7 = png[28] === 1, idat = [];
  let palette = false, chunks = 0;
  for (let pos = 8; pos < png.length;) {
    if (++chunks > 16_384 || pos + 12 > png.length) throw invalid();
    const size = png.readUInt32BE(pos), type = png.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + size > png.length || (type === 'IHDR' && pos !== 8)) throw invalid();
    if (type === 'PLTE') {
      if (palette || size > 768) throw invalid();
      palette = true;
    }
    if (adam7 && type === 'IDAT') idat.push(png.subarray(pos + 8, pos + 8 + size));
    pos += 12 + size;
  }
  if (adam7) inflateSync(Buffer.concat(idat), { maxOutputLength: 8 * 1024 ** 2 }); // even 16-bit RGBA fits
  return PNG.sync.read(png).data;
}

// Build an adaptive palette over occupied RGB555 bins. Splitting the widest
// channel at its weighted mean keeps detail in frequently used colors. Each
// prefix of the index is itself a palette, so a noisy image that needs fewer
// colors doesn't require decoding, clustering, or rendering again.
function cluster(rgba) {
  const pixels = new Uint16Array(width * height), histogram = new Array(32 ** 3);
  for (let i = 0; i < pixels.length; i++) {
    const p = i * 4, a = rgba[p + 3];
    let r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    if (a !== 255) { // The capture viewport has a white background.
      r = Math.round(255 - a + r * a / 255);
      g = Math.round(255 - a + g * a / 255);
      b = Math.round(255 - a + b * a / 255);
    }
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    pixels[i] = key;
    const c = histogram[key] ??= { key, count: 0, r: 0, g: 0, b: 0 };
    c.count++; c.r += r; c.g += g; c.b += b;
  }
  const colors = histogram.filter(Boolean), indices = new Uint8Array(histogram.length);
  function split(group, first, slots) {
    if (group.length === 1 || slots === 1) {
      for (const c of group) indices[c.key] = first;
      return;
    }
    let span = -1, axis, threshold;
    for (const shift of [5, 10, 0]) { // prefer green when ranges tie
      let lo = 31, hi = 0, sum = 0, count = 0;
      for (const c of group) {
        const v = (c.key >> shift) & 31;
        lo = Math.min(lo, v); hi = Math.max(hi, v); sum += v * c.count; count += c.count;
      }
      if (hi - lo > span) { span = hi - lo; axis = shift; threshold = sum / count; }
    }
    const left = [], right = [];
    for (const c of group) (((c.key >> axis) & 31) < threshold ? left : right).push(c);
    split(left, first, slots / 2);
    split(right, first + slots / 2, slots / 2);
  }
  split(colors, 0, 256);
  return { pixels, colors, indices };
}

function chunk(type, data) {
  const bytes = Buffer.allocUnsafe(data.length + 12);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4, 4, 'ascii');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function indexedPng({ pixels, colors, indices }, bits) {
  const size = 1 << bits, shift = 8 - bits, depth = bits > 4 ? 8 : 4;
  const counts = new Uint32Array(size), sums = new Uint32Array(size * 3);
  for (const c of colors) {
    const i = indices[c.key] >> shift;
    counts[i] += c.count;
    sums[3 * i] += c.r; sums[3 * i + 1] += c.g; sums[3 * i + 2] += c.b;
  }
  const palette = Buffer.alloc(size * 3);
  for (let i = 0; i < palette.length; i++) {
    const count = counts[Math.floor(i / 3)];
    if (count) palette[i] = Math.round(sums[i] / count);
  }
  const stride = 1 + width * depth / 8, rows = Buffer.alloc(stride * height); // filter None
  for (let y = 0, p = 0; y < height; y++) {
    const start = y * stride + 1;
    for (let x = 0; x < width; x++, p++) {
      const index = indices[pixels[p]] >> shift;
      if (depth === 8) rows[start + x] = index;
      else rows[start + (x >> 1)] |= index << (x % 2 ? 0 : 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = depth; header[9] = 3;
  return Buffer.concat([signature, chunk('IHDR', header), chunk('PLTE', palette), chunk('IDAT', deflateSync(rows)), end]);
}

if (!isMainThread && workerData?.scryerPoster) {
  const input = workerData.scryerPoster;
  const image = cluster(decode(Buffer.from(input.buffer, input.byteOffset, input.byteLength)));
  // The last pass has only 378,630 uncompressed scanline bytes, so even a
  // completely incompressible capture fits. Always check the actual PNG size.
  for (const bits of [8, 6, 4]) {
    const png = indexedPng(image, bits);
    if (png.length < byteLimit) {
      parentPort.postMessage(png, png.buffer.byteLength === png.length ? [png.buffer] : []);
      break;
    }
  }
}
