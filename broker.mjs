import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readFile, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateTimeline } from './timeline.mjs';

const KiB = 1024, MiB = KiB * KiB;
const SOURCE = 256 * KiB, PRODUCT = 2 * MiB, MEDIA = 16 * MiB;
const VERSION = '0.1.0';
const SECCOMP = fileURLToPath(new URL('./worker/seccomp.json', import.meta.url));
const POLICY_HASH = 'f922c7c9bfc1ece0b72b244e56dc85756ded002c837fb46054cfd8b275c74b6b';
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const mime = new Map([['png', 'image/png'], ['gif', 'image/gif'], ['mp4', 'video/mp4']]);
const profile = {
  compile: { runtime: 'runsc', memory: 512, tmp: '/tmp/job', scratch: 32, shmBytes: 4096, ms: 15_000 },
  capture: { runtime: 'runc', memory: 1024, tmp: '/tmp', scratch: 384, shmBytes: 128 * MiB, ms: 60_000 },
};
const errors = {
  bad_input: [400, 'Invalid worker request.'], too_large: [413, 'The input exceeds the size limit.'],
  unsupported_source: [415, 'Unsupported content type or encoding.'],
  invalid_program: [422, 'The Scroll program or interaction is invalid.'],
  busy: [429, 'The workers are busy. Try again shortly.'],
  sandbox_unavailable: [503, 'The isolated workers are unavailable.'],
  deadline: [504, 'The worker deadline expired.'], render_failed: [500, 'The render failed.'],
};
function safeLine(n) { return Number.isSafeInteger(n) && n >= 1 && n <= SOURCE + 1; }
function failure(code, line) {
  return Object.assign(new Error(errors[code][1]), { code }, safeLine(line) ? { line } : {});
}
function requireProfile(ok, check) {
  // Only static check names reach the operator; never include inspect data or worker stderr.
  if (!ok) throw Object.assign(failure('sandbox_unavailable'), { check });
}
function checkSignal(signal) {
  if (signal.aborted) throw failure(signal.reason?.code === 'sandbox_unavailable' ? 'sandbox_unavailable' : 'deadline');
}
const sha = data => createHash('sha256').update(data).digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function json(bytes, code) {
  try { return JSON.parse(decoder.decode(bytes)); } catch { throw failure(code); }
}
function exactKeys(obj, keys) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
}
function smallText(s, max) {
  return typeof s === 'string' && s.length <= 2 * max && s.isWellFormed() && !s.includes('\0') && [...s].length <= max;
}
function validateSource(bytes) {
  if (bytes.length > SOURCE) throw failure('too_large');
  let source;
  try { source = decoder.decode(bytes); } catch { throw failure('bad_input'); }
  if (!source.trim() || source.includes('\0')) throw failure('bad_input');
}
function compiled(bytes, fromWorker) {
  const invalid = fromWorker ? 'render_failed' : 'bad_input';
  if (bytes.length > PRODUCT) throw failure(fromWorker ? 'render_failed' : 'too_large');
  const obj = json(bytes, invalid);
  if (!exactKeys(obj, ['html', 'title', 'description', 'timeline']) ||
      typeof obj.html !== 'string' || !obj.html.trim() || !obj.html.isWellFormed() || obj.html.includes('\0') ||
      !smallText(obj.title, 160) || !smallText(obj.description, 320)) throw failure(invalid);
  try { validateTimeline(obj.timeline); }
  catch (err) { throw failure(fromWorker ? 'render_failed' : 'invalid_program', fromWorker ? undefined : err.line); }
  // Forward only a new encoding of validated data, never ambiguous or extra wire bytes.
  const canonical = Buffer.from(JSON.stringify(obj));
  if (canonical.length > PRODUCT) throw failure(fromWorker ? 'render_failed' : 'too_large');
  return canonical;
}
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex'), pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
function checkMedia(bytes, format) {
  // Cheap envelope checks only. Pixel, codec, frame and duration probing belongs inside capture.
  let ok = bytes.length <= MEDIA;
  if (format === 'png') ok &&= bytes.length > 45 && bytes.subarray(0, 8).equals(pngMagic) &&
    bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR' &&
    bytes.readUInt32BE(16) === 1200 && bytes.readUInt32BE(20) === 630 && bytes.subarray(-12).equals(pngEnd);
  else if (format === 'gif') ok &&= bytes.length > 13 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6)) &&
    bytes.readUInt16LE(6) === 1200 && bytes.readUInt16LE(8) === 630 && bytes.at(-1) === 0x3b;
  else {
    let pos = 0, boxes = 0, moov = false, mdat = false;
    while (ok && pos + 8 <= bytes.length) {
      const n = bytes.readUInt32BE(pos), type = bytes.toString('latin1', pos + 4, pos + 8);
      ok &&= n >= 8 && pos + n <= bytes.length && ++boxes <= 64 && (pos !== 0 || type === 'ftyp');
      if (type === 'moov') moov = !mdat && n > 8;
      if (type === 'mdat') mdat = moov && n > 8;
      pos += n;
    }
    ok &&= pos === bytes.length && moov && mdat;
  }
  if (!ok) throw failure('render_failed');
  return bytes;
}

// Grow by capacity, not by event count: one-byte writes can't retain millions of Buffer objects.
class Bytes {
  #data = Buffer.alloc(0); length = 0;
  constructor(limit) { this.limit = limit; }
  append(chunk) {
    const size = this.length + chunk.length;
    if (size > this.limit) return false;
    if (size > this.#data.length) {
      const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(size, 1024, this.#data.length * 2)));
      this.#data.copy(next, 0, 0, this.length); this.#data = next;
    }
    chunk.copy(this.#data, this.length); this.length = size; return true;
  }
  bytes() { return this.#data.subarray(0, this.length); }
}

// Neither the service environment nor ~/.docker (contexts, credentials, proxy config) participates.
// worker/ is an operator-owned, read-only directory with no Docker client config.json.
const dockerFlags = ['--host=unix:///var/run/docker.sock', `--config=${dirname(SECCOMP)}`];
function docker(args, { input, limit = 64 * KiB, signal = AbortSignal.timeout(6000) } = {}) {
  checkSignal(signal);
  return new Promise((accept, reject) => {
    const child = spawn('/usr/bin/docker', [...dockerFlags, ...args], {
      shell: false, env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = new Bytes(limit);
    let err;
    const stop = reason => { if (!err) { err = reason; child.kill('SIGKILL'); } };
    const abort = () => stop(failure(signal.reason?.code === 'sandbox_unavailable' ? 'sandbox_unavailable' : 'deadline'));
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', data => { if (!err && !output.append(data)) stop(failure('render_failed')); });
    // The worker is hostile: drain stderr to avoid pipe stalls, retain zero diagnostic bytes.
    child.stderr.resume();
    child.on('error', () => { err ||= failure('sandbox_unavailable'); });
    child.stdin.on('error', e => { if (e.code !== 'EPIPE') stop(failure('sandbox_unavailable')); });
    child.on('close', (code, sig) => {
      signal.removeEventListener('abort', abort);
      if (err || sig) reject(err || failure('sandbox_unavailable'));
      else accept({ code, stdout: output.bytes() });
    });
    child.stdin.end(input);
  });
}
async function checked(invoke, argv, options, check) {
  const result = await invoke(argv, options);
  requireProfile(result.code === 0, check);
  return result.stdout;
}
let compactPolicy;
async function pinnedPolicy() {
  if (!compactPolicy) {
    const bytes = await readFile(SECCOMP);
    requireProfile(sha(bytes) === POLICY_HASH, 'seccomp digest');
    compactPolicy = JSON.stringify(json(bytes, 'sandbox_unavailable'));
  }
  return compactPolicy;
}
function specFor(stage, image, format, owner) {
  if (!Object.hasOwn(profile, stage) || !IMAGE_ID.test(image) ||
      !(stage === 'compile' ? format === null : mime.has(format)) ||
      !(owner === 'integration' || CONTAINER_ID.test(owner))) throw failure('bad_input');
  const p = profile[stage];
  const name = `scryer-${randomUUID()}`;
  const mount = `rw,nosuid,nodev,noexec,size=${p.scratch}m,uid=1000,gid=1000,mode=0700`;
  const label = { 'org.scryer.worker': VERSION, 'org.scryer.stage': stage, 'org.scryer.owner': owner };
  const command = ['-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LANG=C.UTF-8', 'TZ=UTC', `HOME=${p.tmp}`, `TMPDIR=${p.tmp}`];
  if (stage === 'compile') command.push('/usr/local/bin/node', '--permission', '--allow-fs-read=/opt/scryer',
    '--allow-fs-read=/tmp/job', '--allow-fs-write=/tmp/job', '/opt/scryer/worker/compile.cjs');
  else command.push('PLAYWRIGHT_BROWSERS_PATH=/opt/browsers', '/usr/local/bin/node', '/opt/scryer/worker/capture.mjs', format);
  const argv = ['container', 'create', '--pull=never', `--name=${name}`, ...Object.entries(label).map(([k, v]) => `--label=${k}=${v}`),
    `--runtime=${p.runtime}`, '--user=1000:1000', '--read-only', '--network=none', '--ipc=private', '--cgroupns=private',
    '--cap-drop=ALL', '--security-opt=no-new-privileges=true', '--cpus=1', `--memory=${p.memory}m`, `--memory-swap=${p.memory}m`,
    '--pids-limit=256', `--tmpfs=${p.tmp}:${mount}`, `--shm-size=${p.shmBytes}`, '--log-driver=none', '--restart=no', '--no-healthcheck',
    '--workdir=/opt/scryer', '--interactive', '--entrypoint=/usr/bin/env'];
  if (stage === 'capture') argv.push(`--security-opt=seccomp=${SECCOMP}`);
  return { ...p, stage, image, name, mount, label, command, argv: [...argv, image, ...command] };
}
const equalArray = (a, b) => Array.isArray(a) && a.length === b.length && b.every((v, i) => a[i] === v);
const empty = v => v == null || (typeof v === 'object' && Object.keys(v).length === 0);
function checkContainer(c, id, s, seccomp) {
  const h = c?.HostConfig, conf = c?.Config;
  requireProfile(h && conf && c.Id === id && c.Image === s.image && conf.Image === s.image && c.Name === `/${s.name}` &&
    c.State?.Status === 'created' && Object.entries(s.label).every(([k, v]) => conf.Labels?.[k] === v), 'created image and labels');
  requireProfile(conf.User === '1000:1000' && conf.WorkingDir === '/opt/scryer' && conf.OpenStdin === true && !conf.Tty &&
    equalArray(conf.Entrypoint, ['/usr/bin/env']) && equalArray(conf.Cmd, s.command) &&
    equalArray(conf.Healthcheck?.Test, ['NONE']), 'worker command');
  requireProfile(h.Runtime === s.runtime && h.NetworkMode === 'none' && !h.PidMode && h.IpcMode === 'private' &&
    h.CgroupnsMode === 'private' && !h.UTSMode && h.UsernsMode !== 'host' && !h.Privileged && h.ReadonlyRootfs &&
    !h.PublishAllPorts && !h.OomKillDisable && !h.AutoRemove && h.RestartPolicy?.Name === 'no' &&
    h.LogConfig?.Type === 'none', 'namespaces and isolation');
  requireProfile(equalArray(h.CapDrop?.map(cap => cap.toUpperCase()), ['ALL']) &&
    [h.CapAdd, h.GroupAdd, h.Devices, h.DeviceRequests, h.DeviceCgroupRules, h.Binds, h.VolumesFrom, h.Mounts,
      h.PortBindings, h.Links, conf.Volumes].every(empty), 'host grants');
  requireProfile(h.NanoCpus === 1e9 && h.PidsLimit === 256 && h.Memory === s.memory * MiB &&
    h.MemorySwap === h.Memory && h.ShmSize === s.shmBytes, 'cgroup and shm limits');
  requireProfile(exactKeys(h.Tmpfs, [s.tmp]) && h.Tmpfs[s.tmp] === s.mount && Array.isArray(c.Mounts) &&
    c.Mounts.every(m => m.Type === 'tmpfs' && m.Destination === s.tmp), 'scratch-only mounts');
  const opts = h.SecurityOpt;
  requireProfile(Array.isArray(opts) && opts.some(o => /^no-new-privileges([=:]true)?$/.test(o)) &&
    (s.stage === 'compile' ? opts.length === 1 : opts.length === 2 && opts.includes(`seccomp=${seccomp}`)), 'security options');
}
async function forceRemove(invoke, idOrName) {
  // Cleanup has its OWN deadline: an already-aborted render must not cancel its rm.
  // If the daemon can't attest removal, fail closed until an exclusive broker restart.
  const signal = AbortSignal.timeout(10_000);
  try {
    for (let i = 0; i < 2; i++) {
      const result = await invoke(['container', 'rm', '--force', '--volumes', idOrName], { signal });
      if (result.code === 0) return;
      const filter = CONTAINER_ID.test(idOrName) ? `id=${idOrName}` : `name=^/${idOrName}$`;
      const list = await checked(invoke, ['container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', filter], { signal }, 'cleanup lookup');
      if (!list.length) return;
    }
  } catch { /* no proof of cleanup */ }
  throw Object.assign(failure('sandbox_unavailable'), { check: 'container cleanup' });
}
function workerError(stdout) {
  if (stdout.length > 4096) throw failure('render_failed');
  const e = json(stdout, 'render_failed');
  if (!(exactKeys(e, ['error', 'message']) || (exactKeys(e, ['error', 'message', 'line']) && safeLine(e.line))) ||
      e.error !== 'invalid_program' || typeof e.message !== 'string') throw failure('render_failed');
  // An attacker can write any text to stdout or stderr. Never relay it.
  return failure('invalid_program', e.line);
}

// Dependency injection here exercises CLI lifecycle ordering in offline unit tests. The
// socket listener below is wired only to `docker`; no IPC field selects a backend or image.
export function createWorkerRunner(invoke) {
  return async function run(stage, image, format, input, { timeoutMs, signal: caller, onCreated, owner = 'integration' } = {}) {
    const s = specFor(stage, image, format, owner);
    if (!Buffer.isBuffer(input)) throw failure('bad_input');
    if (stage === 'compile') validateSource(input);
    else input = compiled(input, false);
    const ms = timeoutMs ?? s.ms;
    if (!Number.isInteger(ms) || ms < 1 || ms > s.ms) throw failure('bad_input');
    const deadline = AbortSignal.timeout(ms);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    checkSignal(signal);
    const seccomp = stage === 'capture' ? await pinnedPolicy() : null;
    checkSignal(signal);
    let result;
    try {
      // Don't detach from an in-flight create on client cancellation: wait for its bounded
      // acknowledgement, then remove by our preallocated name. User code has not run yet.
      let created;
      try { created = await checked(invoke, s.argv, { signal: AbortSignal.timeout(6000), limit: 128 }, 'docker create'); }
      catch { throw Object.assign(failure('sandbox_unavailable'), { check: 'docker create' }); }
      checkSignal(signal);
      const id = created.toString('ascii').trim();
      requireProfile(CONTAINER_ID.test(id), 'container ID');
      const inspected = await checked(invoke, ['container', 'inspect', '--format', '{{json .}}', id], { signal }, 'container inspect');
      checkContainer(json(inspected, 'sandbox_unavailable'), id, s, seccomp);
      onCreated?.(s.name); // Trusted in-process integration observer, never on the wire.
      checkSignal(signal);
      const r = await invoke(['container', 'start', '--attach', '--interactive', id], { signal, input, limit: stage === 'compile' ? PRODUCT : MEDIA });
      checkSignal(signal);
      // A CLI failure to launch/attach is not a program diagnostic, even if its exit code overlaps.
      const st = json(await checked(invoke, ['container', 'inspect', '--format', '{{json .State}}', id], { signal }, 'exit inspect'), 'sandbox_unavailable');
      requireProfile(st?.Status === 'exited' && !st.Running && !st.Error && st.ExitCode === r.code, 'worker exit');
      if (r.code === 2) throw workerError(r.stdout);
      if (r.code === 3 && stage === 'capture' && !r.stdout.length) throw failure('sandbox_unavailable');
      if (r.code !== 0 || st.OOMKilled) throw failure('render_failed');
      result = stage === 'compile' ? compiled(r.stdout, true) : checkMedia(r.stdout, format);
    } finally {
      await forceRemove(invoke, s.name);
    }
    checkSignal(signal); // Cancellation during cleanup still discards the entire result.
    return result;
  };
}
const runPinned = createWorkerRunner(docker);

// The trusted operator's lifecycle test runs outside the listener, so it doesn't
// inherit the listener's startup pins. It may exercise only the same two local images.
export async function runContainer(stage, image, format, input, { timeoutMs, signal, onCreated } = {}) {
  if (!Object.hasOwn(profile, stage) || !IMAGE_ID.test(image)) throw failure('bad_input');
  const probe = AbortSignal.timeout(6000);
  requireProfile(image === await imageId(stage, signal ? AbortSignal.any([signal, probe]) : probe), 'test image identity');
  return runPinned(stage, image, format, input, { timeoutMs, signal, onCreated });
}

export class WorkerGate {
  #active = 0; #queue = [];
  async enter(signal) {
    checkSignal(signal);
    if (this.#active >= 2) {
      if (this.#queue.length >= 8) throw failure('busy');
      await new Promise((accept, reject) => {
        const abort = () => { this.#queue.splice(this.#queue.indexOf(wake), 1); reject(failure('deadline')); };
        const wake = () => { signal.removeEventListener('abort', abort); accept(); };
        this.#queue.push(wake); signal.addEventListener('abort', abort, { once: true });
      });
    } else this.#active++;
    let released = false;
    return () => {
      if (released) return; released = true;
      if (this.#queue.length) this.#queue.shift()(); else this.#active--;
    };
  }
}

async function readBody(req, cap, signal) {
  checkSignal(signal);
  if (Number(req.headers['content-length']) > cap) throw failure('too_large');
  return new Promise((accept, reject) => {
    const bytes = new Bytes(cap);
    const finish = err => {
      req.off('end', end); req.off('data', data); req.off('error', broken); req.off('aborted', broken);
      signal.removeEventListener('abort', abort);
      if (err) { req.pause(); reject(err); } else accept(bytes.bytes());
    };
    const data = chunk => { if (!bytes.append(chunk)) finish(failure('too_large')); };
    const end = () => finish(), abort = () => finish(failure('deadline')), broken = () => finish(failure('bad_input'));
    req.on('data', data); req.once('end', end); req.once('error', broken); req.once('aborted', broken);
    signal.addEventListener('abort', abort, { once: true });
  });
}
function send(res, status, type, body, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', Connection: 'close', ...headers });
  return new Promise(resolve => {
    // A slow IPC reader must not retain a media buffer indefinitely. The caller
    // keeps its admission slot until the response flushes or the connection closes.
    const timer = setTimeout(() => res.destroy(), 8000);
    const done = () => {
      clearTimeout(timer); res.off('finish', done); res.off('close', done); resolve();
    };
    res.once('finish', done); res.once('close', done); res.end(body);
  });
}
function sendError(res, err, status, headers = {}) {
  const code = Object.hasOwn(errors, err?.code) ? err.code : 'render_failed';
  if (code === 'busy') headers['Retry-After'] = '5';
  return send(res, status ?? errors[code][0], 'application/json', Buffer.from(JSON.stringify({ error: code, message: errors[code][1],
    ...(code === 'invalid_program' && safeLine(err.line) ? { line: err.line } : {}) })), headers);
}

function checkDaemon(info) {
  requireProfile(info.OSType === 'linux' && info.CgroupVersion === '2' && info.CgroupDriver !== 'none' &&
    ['MemoryLimit', 'SwapLimit', 'CpuCfsQuota', 'CpuCfsPeriod', 'PidsLimit'].every(k => info[k] === true), 'Linux cgroup controllers');
  const rt = info.Runtimes;
  requireProfile(rt?.runsc && (basename(rt.runsc.path || '') === 'runsc' || rt.runsc.runtimeType === 'io.containerd.runsc.v1') &&
    rt.runc && (basename(rt.runc.path || '') === 'runc' || rt.runc.runtimeType === 'io.containerd.runc.v2'), 'registered runtimes');
  requireProfile((empty(rt.runsc.runtimeArgs) || equalArray(rt.runsc.runtimeArgs, ['--platform=systrap'])) &&
    empty(rt.runsc.options) && empty(rt.runc.runtimeArgs) && empty(rt.runc.options), 'runtime configuration');
  requireProfile(info.SecurityOptions?.some(s => s.startsWith('name=seccomp')), 'daemon seccomp');
}
async function imageId(stage, signal) {
  const data = await checked(docker, ['image', 'inspect', '--format', '{{json .}}', `scryer-${stage}:${VERSION}`], { signal, limit: 256 * KiB }, 'worker tag');
  const img = json(data, 'sandbox_unavailable');
  requireProfile(IMAGE_ID.test(img.Id) && img.Os === 'linux' && img.Config?.Labels?.['org.scryer.image'] === stage &&
    img.Config?.Labels?.['org.scryer.version'] === VERSION && img.Config?.User === '1000:1000' && empty(img.Config.Volumes), 'image identity');
  return img.Id;
}
async function initialize(owner, shutdown) {
  const setup = AbortSignal.any([shutdown, AbortSignal.timeout(20_000)]);
  await pinnedPolicy();
  const jobs = await checked(docker, ['container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', 'label=org.scryer.worker',
    '--filter', `label=org.scryer.owner=${owner}`], { signal: setup }, 'abandoned jobs');
  for (const id of jobs.toString('ascii').split(/\s+/).filter(Boolean)) {
    requireProfile(CONTAINER_ID.test(id), 'abandoned container ID');
    checkSignal(setup); await forceRemove(docker, id);
  }
  checkDaemon(json(await checked(docker, ['info', '--format', '{{json .}}'], { signal: setup, limit: 256 * KiB }, 'docker info'), 'sandbox_unavailable'));
  const compile = await imageId('compile', setup), capture = await imageId('capture', setup);
  requireProfile(compile !== capture, 'distinct worker images');
  const options = { owner, signal: shutdown };
  const smoke = await runPinned('compile', compile, null, Buffer.from('title Scryer readiness\n# Scryer readiness\nscryer\n duration 100'), options);
  const example = json(smoke, 'sandbox_unavailable');
  requireProfile(example.title === 'Scryer readiness' && example.html.includes('Scryer readiness') && example.timeline.durationMs === 100, 'compiler self-test');
  // Each real capture first attests the fresh Chromium renderer sandbox using chrome://sandbox.
  // Exercise the two encoders as well as the poster before advertising the engine.
  for (const format of mime.keys()) await runPinned('capture', capture, format, smoke, options);
  return { compile, capture, engine: sha(JSON.stringify(['scryer-broker-v1', compile, capture, POLICY_HASH])) };
}

// flock is tied to the open file description, not a pidfile. The child locks a duplicate of
// our fd; the kernel releases it on process death. Never delete/recreate this lock file.
async function socketLock(socket) {
  requireProfile(process.platform === 'linux' && isAbsolute(socket) && socket === resolve(socket) &&
    !socket.includes('\0') && Buffer.byteLength(socket) < 108, 'local socket path');
  const dir = dirname(socket), d = await lstat(dir);
  requireProfile(dir === await realpath(dir) && d.isDirectory() && d.uid === process.getuid() && !(d.mode & 0o027), 'private socket directory');
  const lock = await open(join(dir, '.scryer.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const st = await lock.stat();
    requireProfile(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o077), 'private lock file');
    const code = await new Promise((accept, reject) => {
      const proc = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], {
        env: {}, stdio: ['ignore', 'ignore', 'ignore', lock.fd], timeout: 3000, killSignal: 'SIGKILL',
      });
      proc.once('error', reject); proc.once('close', accept);
    });
    requireProfile(code === 0, 'exclusive broker lock');
    try {
      const old = await lstat(socket);
      requireProfile(old.isSocket() && old.uid === d.uid, 'stale socket');
      await unlink(socket);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return lock;
  } catch (err) { await lock.close(); throw err; }
}

async function serve(socket) {
  const lock = await socketLock(socket);
  const owner = sha(socket), gate = new WorkerGate(), shutdown = new AbortController(), requests = new Set();
  let ready;
  async function handle(req, res) {
    const engine = req.url === '/engine', compile = req.url === '/compile';
    const format = !engine && !compile ? /^\/capture\/(png|gif|mp4)$/.exec(req.url)?.[1] : undefined;
    if (!engine && !compile && !format) return sendError(res, failure('bad_input'), 404);
    const method = engine ? 'GET' : 'POST';
    if (req.method !== method) return sendError(res, failure('bad_input'), 405, { Allow: method });
    if (!ready) throw failure('sandbox_unavailable');
    if (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity') throw failure('unsupported_source');
    if (engine) {
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) throw failure('bad_input');
      return send(res, 200, 'application/json', Buffer.from(JSON.stringify({ engine: ready.engine })), { 'X-Scryer-Engine': ready.engine });
    }
    const type = compile ? /^text\/plain(?:\s*;\s*charset=utf-8)?$/i : /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
    if (!type.test(req.headers['content-type'] || '')) throw failure('unsupported_source');
    const disconnect = new AbortController();
    const cancel = () => { if (!res.writableFinished) disconnect.abort(); };
    req.on('aborted', cancel); res.on('close', cancel);
    const caller = AbortSignal.any([shutdown.signal, disconnect.signal]);
    let leave;
    try {
      // Reserve admission before consuming bodies. Queued connections use stream backpressure.
      leave = await gate.enter(AbortSignal.any([caller, AbortSignal.timeout(65_000)]));
      if (!ready) throw failure('sandbox_unavailable');
      const body = await readBody(req, compile ? SOURCE : PRODUCT, AbortSignal.any([caller, AbortSignal.timeout(8000)]));
      const stage = compile ? 'compile' : 'capture', current = ready;
      if (!current) throw failure('sandbox_unavailable');
      const bytes = await runPinned(stage, current[stage], format ?? null, body, { owner, signal: caller });
      await send(res, 200, compile ? 'application/json' : mime.get(format), bytes, { 'X-Scryer-Engine': current.engine });
    } catch (err) {
      if (err.code === 'sandbox_unavailable') { ready = null; console.error('Scryer worker unavailable; restart after checking isolation.'); }
      throw err;
    } finally { leave?.(); req.off('aborted', cancel); res.off('close', cancel); }
  }
  const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 80_000,
    keepAliveTimeout: 1000, connectionsCheckingInterval: 1000, highWaterMark: 16 * KiB }, (req, res) => {
    // A connection may fail even while its request is still waiting for a slot.
    req.on('error', () => {}); res.on('error', () => {});
    const work = handle(req, res).catch(err => sendError(res, err)).finally(() => requests.delete(work));
    requests.add(work);
  });
  server.maxConnections = 32; server.maxRequestsPerSocket = 1; server.maxHeadersCount = 32;
  server.on('checkContinue', (_req, res) => sendError(res, failure('bad_input')));
  server.on('clientError', (_err, socket) => socket.destroy());
  try {
    await new Promise((accept, reject) => { server.once('error', reject); server.listen(socket, accept); });
    await chmod(socket, 0o660);
  } catch (err) { server.close(); await lock.close(); throw err; }
  const startup = initialize(owner, shutdown.signal).then(state => {
    if (!shutdown.signal.aborted) { ready = state; console.info('Scryer isolated workers ready.'); }
  }).catch(err => { console.error(`Scryer startup self-test failed (${err.check || 'worker setup or render'}); execution disabled.`); });
  let closing = false;
  const close = async () => {
    if (closing) return; closing = true; ready = null;
    shutdown.abort(failure('sandbox_unavailable'));
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await Promise.allSettled([closed, startup, ...requests]); await lock.close();
  };
  process.once('SIGTERM', close); process.once('SIGINT', close);
}

if (import.meta.main) {
  process.umask(0o177);
  serve(process.env.SCRYER_SOCKET || '/run/scryer/broker.sock').catch(err => {
    console.error(`Scryer broker could not acquire its private socket (${err.check || 'socket setup'}).`);
    process.exitCode = 1;
  });
}
