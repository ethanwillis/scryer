import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { captureError } from './capture-errors.mjs';

export const VIEWPORT = Object.freeze({ width: 1200, height: 630 });
export const FRAME_MS = 100;
const MAX_OUTPUT = 16 * 1024 * 1024;
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');
const GIF_LOOP = Buffer.from('\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00', 'latin1');
const exec = promisify(execFile);

function isScreenshot(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length >= 45 && bytes.length <= MAX_OUTPUT &&
    bytes.subarray(0, 8).equals(PNG_HEADER) && bytes.readUInt32BE(8) === 13 &&
    bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(16) === VIEWPORT.width &&
    bytes.readUInt32BE(20) === VIEWPORT.height && bytes.subarray(-12).equals(PNG_END);
}

// No protocols besides files, no interactive stdin or shell. Inputs below are
// produced by the screenshotter, never a media URL/filename from the compiler.
async function tool(binary, args, dir) {
  try {
    const { stdout, stderr } = await exec(`/usr/bin/${binary}`, args, {
      cwd: dir, env: { LANG: 'C', LC_ALL: 'C', HOME: '/tmp', TMPDIR: '/tmp' },
      maxBuffer: binary === 'ffprobe' ? 65536 : 16384, encoding: 'utf8',
      timeout: 30000, killSignal: 'SIGKILL',
    });
    if (stderr) throw new Error('Media tool reported an error.');
    return stdout;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EACCES') {
      throw captureError('sandbox_unavailable', 'Media tools are unavailable.');
    }
    throw new Error('Media processing failed.');
  }
}

const ffmpeg = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-xerror',
  '-filter_threads', '1', '-filter_complex_threads', '1'];
const frames = ['-protocol_whitelist', 'file', '-f', 'image2', '-framerate', '10',
  '-start_number', '0', '-threads', '1', '-i', 'frame%03d.png'];
const mute = ['-an', '-sn', '-dn', '-map_metadata', '-1', '-threads', '1'];
// Advisory muxer cap; the actual completed file is independently checked.
const outputLimit = ['-fs', String(MAX_OUTPUT + 1)];

async function encode(dir, format) {
  if (format === 'png') return 'frame000.png';
  if (format === 'mp4') {
    await tool('ffmpeg', [...ffmpeg, ...frames, '-map', '0:v:0', ...mute, '-c:v', 'libx264',
      '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      ...outputLimit, 'output.mp4'], dir);
    return 'output.mp4';
  }
  // Two passes avoid a filter graph buffering the entire decoded clip while
  // waiting for its palette. Chromium has already closed before either pass.
  await tool('ffmpeg', [...ffmpeg, ...frames, '-map', '0:v:0', ...mute,
    '-vf', 'palettegen', '-frames:v', '1', '-update', '1', 'palette.png'], dir);
  await tool('ffmpeg', [...ffmpeg, ...frames, '-protocol_whitelist', 'file', '-threads', '1', '-i', 'palette.png',
    '-filter_complex', '[0:v][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle[v]',
    '-map', '[v]', ...mute, '-loop', '0', '-final_delay', '10', ...outputLimit, 'output.gif'], dir);
  return 'output.gif';
}

function isLoopingGif(bytes) {
  if (bytes.length < 14 || bytes.toString('ascii', 0, 6) !== 'GIF89a' || bytes.at(-1) !== 0x3b) return false;
  // The fixed GIF muxer puts its loop extension immediately after the global palette.
  const offset = 13 + ((bytes[10] & 0x80) ? 3 * (2 << (bytes[10] & 7)) : 0);
  return bytes.subarray(offset, offset + GIF_LOOP.length).equals(GIF_LOOP);
}

function isFastStartMp4(bytes) {
  if (bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  let moov = false;
  for (let pos = 0; pos + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos);
    if (size < 8 || size > bytes.length - pos) return false;
    const kind = bytes.toString('ascii', pos + 4, pos + 8);
    if (kind === 'moov') moov = true;
    if (kind === 'mdat') return moov;
    pos += size;
  }
  return false;
}

function timeMs(seconds) {
  const ms = Number(seconds) * 1000;
  // ffprobe emits decimals in seconds. All expected times are integer ms.
  return typeof seconds === 'string' && Math.abs(ms - Math.round(ms)) < 0.001 ? Math.round(ms) : NaN;
}

async function inspect(dir, filename, format, durationMs) {
  const size = (await stat(join(dir, filename))).size;
  if (!size || size > MAX_OUTPUT) throw new Error('Media size exceeds the output budget.');
  const info = JSON.parse(await tool('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
    '-threads', '1', '-show_frames', '-show_entries',
    'format=format_name,duration:stream=codec_type,codec_name,width,height,pix_fmt,avg_frame_rate:frame=best_effort_timestamp_time,pkt_duration_time,duration_time',
    '-of', 'json', '-i', filename], dir));
  const stream = info.streams?.[0];
  const decoded = info.frames;
  const codec = { png: 'png', gif: 'gif', mp4: 'h264' }[format];
  if (info.streams?.length !== 1 || stream.codec_type !== 'video' || stream.codec_name !== codec ||
      stream.width !== VIEWPORT.width || stream.height !== VIEWPORT.height || !decoded?.length) {
    throw new Error('Invalid output stream.');
  }
  const bytes = await readFile(join(dir, filename));
  if (format === 'png') {
    if (decoded.length !== 1 || !isScreenshot(bytes)) throw new Error('Invalid PNG poster.');
    return bytes;
  }
  if (!info.format.format_name.split(',').includes(format) || timeMs(info.format.duration) !== durationMs) {
    throw new Error('Invalid clip container or duration.');
  }
  const samples = durationMs / FRAME_MS;
  if (format === 'mp4' && (!isFastStartMp4(bytes) || stream.pix_fmt !== 'yuv420p' ||
      stream.avg_frame_rate !== '10/1' || decoded.length !== samples)) throw new Error('Invalid MP4 clip.');
  if (format === 'gif' && (!isLoopingGif(bytes) || decoded.length > samples)) throw new Error('Invalid GIF loop.');
  for (let i = 0; i < decoded.length; i++) {
    const start = timeMs(decoded[i].best_effort_timestamp_time);
    const end = i + 1 === decoded.length ? durationMs : timeMs(decoded[i + 1].best_effort_timestamp_time);
    const length = end - start;
    // GIF may coalesce identical samples. Each displayed frame must still cover
    // a positive whole number of ticks; MP4 must retain each individual tick.
    const reported = decoded[i].duration_time ?? decoded[i].pkt_duration_time;
    if ((i === 0 && start !== 0) || !(length > 0) || length % FRAME_MS !== 0 ||
        (format === 'mp4' && length !== FRAME_MS) || (reported !== undefined && timeMs(reported) !== length)) {
      throw new Error('Invalid output frame timing.');
    }
  }
  return bytes;
}

export async function makeMedia(format, durationMs, replay) {
  const dir = await mkdtemp('/tmp/scryer-media-');
  const expected = format === 'png' ? 1 : durationMs / FRAME_MS;
  let written = 0;
  try {
    await replay(async png => {
      if (!isScreenshot(png) || written >= expected) throw new Error('Invalid viewport sample.');
      const filename = `frame${String(written++).padStart(3, '0')}.png`;
      await writeFile(join(dir, filename), png, { flag: 'wx', mode: 0o600 });
    });
    if (written !== expected) throw new Error('Incomplete viewport sequence.');
    const filename = await encode(dir, format);
    return await inspect(dir, filename, format, durationMs);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
