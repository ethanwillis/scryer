import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkerGate, createWorkerRunner } from '../broker.mjs';

const MiB = 1024 ** 2;
const id = 'a'.repeat(64), image = `sha256:${'1'.repeat(64)}`;
const source = Buffer.from('title Test\n# ABI fixture');
const product = { html: '<p>Fixture</p>', title: 'Test', description: '',
  timeline: { version: 1, durationMs: 3000, posterMs: 0, steps: [] } };
const encode = value => Buffer.from(JSON.stringify(value));
const policy = JSON.stringify(JSON.parse(await readFile(new URL('../worker/seccomp.json', import.meta.url))));
const answer = (stdout = Buffer.alloc(0), code = 0) => ({ stdout, code });

// A recording Docker CLI boundary, not a renderer. No host subprocess, HTTP
// route, compiler or browser is run. The integration suite separately observes
// the real daemon/cgroups and pauses a test-owned job on the isolated VM.
function daemon({ stage = 'compile', mutate, start, onRemove, output = encode(product), exit = 0, failedRemoval = false } = {}) {
  const calls = [], names = [];
  let container, inspection, started = 0;
  const invoke = async (argv, options) => {
    calls.push(argv);
    const op = argv[1];
    assert.equal(argv[0], 'container');
    if (op === 'create') {
      assert.equal(options.input, undefined, 'Nothing is sent to a worker before inspection');
      const cap = stage === 'capture', tmp = cap ? '/tmp' : '/tmp/job';
      const name = argv.find(a => a.startsWith('--name=')).slice(7);
      assert.match(name, /^scryer-[\da-f-]{36}$/); names.push(name);
      assert.ok(!argv.includes(source.toString()));
      const labels = { 'org.scryer.worker': '0.1.0', 'org.scryer.stage': stage, 'org.scryer.owner': 'integration' };
      const mount = `rw,nosuid,nodev,noexec,size=${cap ? 384 : 32}m,uid=1000,gid=1000,mode=0700`;
      const runtime = cap ? 'runc' : 'runsc', memory = cap ? 1024 : 512, shm = cap ? 128 * MiB : 4096;
      for (const flag of ['--pull=never', `--runtime=${runtime}`, '--user=1000:1000', '--network=none', '--ipc=private',
        '--read-only', '--cgroupns=private', '--cpus=1', '--pids-limit=256', '--cap-drop=ALL', '--security-opt=no-new-privileges=true',
        '--log-driver=none', '--no-healthcheck', `--memory=${memory}m`, `--memory-swap=${memory}m`,
        `--tmpfs=${tmp}:${mount}`, `--shm-size=${shm}`, '--entrypoint=/usr/bin/env',
        ...Object.entries(labels).map(([k, v]) => `--label=${k}=${v}`)]) assert.ok(argv.includes(flag), flag);
      if (cap) assert.match(argv.find(a => a.startsWith('--security-opt=seccomp=')), /\/worker\/seccomp\.json$/);
      const cmd = argv.slice(argv.indexOf(image) + 1);
      assert.equal(cmd[0], '-i');
      if (cap) assert.deepEqual(cmd.slice(-3, -1), ['/usr/local/bin/node', '/opt/scryer/worker/capture.mjs']);
      else assert.deepEqual(cmd.slice(-6), ['/usr/local/bin/node', '--permission', '--allow-fs-read=/opt/scryer',
        '--allow-fs-read=/tmp/job', '--allow-fs-write=/tmp/job', '/opt/scryer/worker/compile.cjs']);
      inspection = { Id: id, Name: `/${name}`, Image: image, State: { Status: 'created' }, Mounts: [],
        Config: { Image: image, Labels: labels, User: '1000:1000', WorkingDir: '/opt/scryer', OpenStdin: true,
          Tty: false, Entrypoint: ['/usr/bin/env'], Cmd: cmd, Healthcheck: { Test: ['NONE'] } },
        HostConfig: { Runtime: runtime, NetworkMode: 'none', PidMode: '', IpcMode: 'private', CgroupnsMode: 'private',
          UTSMode: '', UsernsMode: '', Privileged: false, ReadonlyRootfs: true, PublishAllPorts: false, RestartPolicy: { Name: 'no' },
          LogConfig: { Type: 'none' }, CapDrop: ['ALL'], NanoCpus: 1e9, PidsLimit: 256, Memory: memory * MiB,
          MemorySwap: memory * MiB, ShmSize: shm, Tmpfs: { [tmp]: mount },
          SecurityOpt: ['no-new-privileges=true', ...(cap ? [`seccomp=${policy}`] : [])] } };
      mutate?.(inspection);
      container = name; return answer(Buffer.from(`${id}\n`));
    }
    if (op === 'inspect') {
      assert.equal(argv.at(-1), id);
      const value = argv.at(-2) === '{{json .}}' ? inspection : { Status: 'exited', Running: false, Error: '', ExitCode: exit };
      return answer(encode(value));
    }
    if (op === 'start') {
      assert.deepEqual(argv, ['container', 'start', '--attach', '--interactive', id]);
      assert.equal(options.limit, stage === 'capture' ? 16 * MiB : 2 * MiB);
      started++;
      return start ? start(options, started) : answer(output, exit);
    }
    if (op === 'rm') {
      assert.deepEqual(argv, ['container', 'rm', '--force', '--volumes', container]);
      assert.equal(options.signal.aborted, false, 'Cleanup inherited the expired job deadline');
      onRemove?.();
      if (failedRemoval) return answer(Buffer.alloc(0), 1);
      container = undefined; return answer();
    }
    if (op === 'ls' && failedRemoval) return answer(Buffer.from(`${id}\n`));
    assert.fail('Unexpected Docker command');
  };
  return { run: createWorkerRunner(invoke), calls, names, remains: () => container };
}

test('immutable compiler command; one clean result only after inspected exit and removal', async () => {
  const d = daemon({ start: ({ input }) => { assert.deepEqual(input, source); return answer(encode(product)); } });
  assert.deepEqual(JSON.parse(await d.run('compile', image, null, source)), product);
  assert.deepEqual(d.calls.map(a => a[1]), ['create', 'inspect', 'start', 'inspect', 'rm']);
  assert.equal(d.remains(), undefined);
});

test('no command can be selected with a route, format, source, tag or unvalidated product', async () => {
  const run = createWorkerRunner(() => assert.fail('Invalid input reached Docker'));
  for (const args of [ ['compile', 'latest', null, source], ['other', image, null, source],
    ['compile', image, 'gif', source], ['capture', image, '--help', encode(product)], ['compile', image, null, Buffer.from('  \n')],
    ['compile', image, null, Buffer.from([0xff])], ['compile', image, null, Buffer.from('a\0b')],
    ['capture', image, 'png', Buffer.from('not JSON')], ['capture', image, 'gif', encode({ ...product, argv: [] })],
    ['capture', image, 'png', encode({ ...product, html: ' ' })], ['capture', image, 'mp4', encode({ ...product, title: 'A'.repeat(161) })] ]) {
    await assert.rejects(run(...args), { code: 'bad_input' });
  }
  await assert.rejects(run('compile', image, null, Buffer.alloc(256 * 1024 + 1)), { code: 'too_large' });
  await assert.rejects(run('capture', image, 'png', Buffer.alloc(2 * MiB + 1)), { code: 'too_large' });
  await assert.rejects(run('capture', image, 'png', encode({ ...product, timeline: { ...product.timeline, durationMs: 99 } })), { code: 'invalid_program' });
  await assert.rejects(run('compile', image, null, source, { timeoutMs: 15001 }), { code: 'bad_input' });
});

test('incorrect job grants, IDs or command: remove the created container without starting it', async () => {
  for (const mutate of [ c => { c.Image = 'a-tag'; }, c => { c.Config.User = '0'; }, c => { c.Config.Cmd.push('--extra'); },
    c => { c.HostConfig.Runtime = 'runc'; }, c => { c.HostConfig.IpcMode = 'host'; }, c => { c.HostConfig.NetworkMode = 'bridge'; },
    c => { c.HostConfig.MemorySwap = -1; }, c => { c.HostConfig.PidsLimit = 0; }, c => { c.HostConfig.NanoCpus = 0; },
    c => { c.HostConfig.CapAdd = ['SYS_ADMIN']; }, c => { c.HostConfig.Privileged = true; },
    c => { c.HostConfig.LogConfig.Type = 'json-file'; }, c => { c.HostConfig.Devices = [{}]; },
    c => { c.HostConfig.Binds = ['volume:/tmp/job']; }, c => { c.Mounts = [{ Type: 'bind', Destination: '/tmp/job' }]; },
    c => { c.HostConfig.SecurityOpt = []; } ]) {
    const d = daemon({ mutate });
    await assert.rejects(d.run('compile', image, null, source), { code: 'sandbox_unavailable' });
    assert.deepEqual(d.calls.map(a => a[1]), ['create', 'inspect', 'rm']);
  }
  const d = daemon({ stage: 'capture', mutate: c => { c.HostConfig.SecurityOpt[1] = 'seccomp=unconfined'; } });
  await assert.rejects(d.run('capture', image, 'png', encode(product)), { code: 'sandbox_unavailable' });
  assert.deepEqual(d.calls.map(a => a[1]), ['create', 'inspect', 'rm']);
});

test('deadline and caller cancellation force-remove the container, not just its attach CLI', async () => {
  for (const cause of ['timeout', 'cancel']) {
    const controller = new AbortController();
    const d = daemon({ start: async ({ signal }, n) => {
      if (n !== 1) return answer(encode(product));
      if (cause === 'cancel') controller.abort();
      // Independent simulated daemon process: it remains alive until an explicit rm, even
      // after the timed-out CLI signals that its data pipe has closed with partial bytes.
      try { await delay(2000, null, { signal }); assert.fail('No deadline enforced'); }
      catch (err) { assert.equal(err.name, 'AbortError'); }
      return answer(Buffer.from('{"ht'), 137);
    } });
    await assert.rejects(d.run('compile', image, null, source, { timeoutMs: 50, signal: controller.signal }), { code: 'deadline' });
    assert.equal(d.remains(), undefined);
    assert.deepEqual(d.calls.map(a => a[1]), ['create', 'inspect', 'start', 'rm']);
    assert.deepEqual(JSON.parse(await d.run('compile', image, null, source)), product);
    assert.notEqual(d.names[0], d.names[1]);
  }
});

test('cancellation during create waits for acknowledgement and never starts the new box', async () => {
  const c = new AbortController();
  const d = daemon({ mutate: () => c.abort() });
  await assert.rejects(d.run('compile', image, null, source, { signal: c.signal }), { code: 'deadline' });
  assert.deepEqual(d.calls.map(a => a[1]), ['create', 'rm']);
});

test('even a complete result is discarded if the caller disconnects during removal', async () => {
  const c = new AbortController();
  const d = daemon({ onRemove: () => c.abort() });
  await assert.rejects(d.run('compile', image, null, source, { signal: c.signal }), { code: 'deadline' });
  assert.equal(d.remains(), undefined);
});

test('a broken attach, overflowing output, or unconfirmed removal never delivers success bytes', async () => {
  const d = daemon({ start: () => { throw Object.assign(new Error('CLI pipe limit'), { code: 'render_failed' }); } });
  await assert.rejects(d.run('compile', image, null, source), { code: 'render_failed' });
  assert.deepEqual(d.calls.map(a => a[1]), ['create', 'inspect', 'start', 'rm']);
  const stuck = daemon({ failedRemoval: true });
  await assert.rejects(stuck.run('compile', image, null, source), { code: 'sandbox_unavailable' });
  assert.ok(stuck.calls.filter(a => a[1] === 'rm').length >= 1);
});

test('no logs, other products, malformed UTF-8, or partial media pass the output boundary', async () => {
  for (const output of [Buffer.concat([Buffer.from('debug\n'), encode(product)]), Buffer.from([0xff]), Buffer.from('{'),
    encode({ ...product, filename: '/tmp/job/output' }), encode({ ...product, timeline: null }), Buffer.alloc(2 * MiB + 1)]) {
    await assert.rejects(daemon({ output }).run('compile', image, null, source), { code: 'render_failed' });
  }
  for (const [format, output] of [['png', Buffer.from('89504e470d0a1a0a', 'hex')], ['gif', Buffer.from('GIF89a')],
    ['mp4', Buffer.from('0000001866747970', 'hex')]]) {
    await assert.rejects(daemon({ stage: 'capture', output }).run('capture', image, format, encode(product)), { code: 'render_failed' });
  }
  const diagnostic = { error: 'invalid_program', message: 'intentionally private job contents', line: 7 };
  await assert.rejects(daemon({ exit: 2, output: encode(diagnostic) }).run('compile', image, null, source), err =>
    err.code === 'invalid_program' && err.line === 7 && !err.message.includes('private'));
  await assert.rejects(daemon({ exit: 2, output: encode({ ...diagnostic, line: -1 }) }).run('compile', image, null, source), { code: 'render_failed' });
  await assert.rejects(daemon({ exit: 1 }).run('compile', image, null, source), { code: 'render_failed' });
  await assert.rejects(daemon({ stage: 'capture', exit: 3, output: Buffer.alloc(0) }).run('capture', image, 'png', encode(product)), { code: 'sandbox_unavailable' });
});

test('admission reserves only two slots, eight pending, and releases disconnected waiters', async () => {
  const gate = new WorkerGate(), signal = new AbortController().signal;
  const leave1 = await gate.enter(signal), leave2 = await gate.enter(signal);
  const cancel = new AbortController();
  const first = gate.enter(cancel.signal), waiting = Array.from({ length: 7 }, () => gate.enter(signal));
  await assert.rejects(gate.enter(signal), { code: 'busy' });
  cancel.abort(); await assert.rejects(first, { code: 'deadline' });
  waiting.push(gate.enter(signal));
  await assert.rejects(gate.enter(signal), { code: 'busy' });
  leave1(); leave2();
  for (const next of waiting) { const leave = await next; leave(); }
  (await gate.enter(signal))();
});
