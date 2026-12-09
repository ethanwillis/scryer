// Broker-only, one invocation per disposable capture container. Nothing is
// written to stdout until there is a complete, validated result.
import { validateTimeline } from '../timeline.mjs';
import { replayFrames } from './capture-browser.mjs';
import { captureCode, captureError } from './capture-errors.mjs';
import { makeMedia } from './capture-media.mjs';

const MAX_ENVELOPE = 2 * 1024 * 1024;
const fields = ['html', 'title', 'description', 'timeline'];
const invalidEnvelope = () => captureError('invalid_program', 'Invalid compiled document.');

async function readCompiled() {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_ENVELOPE) throw invalidEnvelope();
    chunks.push(chunk);
  }
  let compiled;
  try {
    compiled = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    throw invalidEnvelope();
  }
  if (!compiled || typeof compiled !== 'object' || Array.isArray(compiled) ||
      Object.keys(compiled).length !== fields.length || !fields.every(key => Object.hasOwn(compiled, key))) {
    throw invalidEnvelope();
  }
  for (const key of ['html', 'title', 'description']) {
    if (typeof compiled[key] !== 'string' || !compiled[key].isWellFormed() || compiled[key].includes('\0')) {
      throw invalidEnvelope();
    }
  }
  if (!compiled.html.trim()) throw invalidEnvelope();
  try {
    validateTimeline(compiled.timeline);
  } catch (err) {
    if (err.code === 'invalid_program') throw captureError(err.code, err.message, err.line);
    throw err;
  }
  return compiled;
}

async function main() {
  if (process.argv.length !== 3 || !['png', 'gif', 'mp4'].includes(process.argv[2])) {
    throw new Error('Unsupported capture command.');
  }
  const format = process.argv[2];
  const compiled = await readCompiled();
  const bytes = await makeMedia(format, compiled.timeline.durationMs,
    emit => replayFrames(compiled, format, emit));
  process.stdout.write(bytes);
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    if (captureCode(err) === 'invalid_program') {
      const line = Number.isSafeInteger(err.line) && err.line > 0 ? err.line : undefined;
      process.stdout.write(JSON.stringify({ error: 'invalid_program', message: err.message, line }));
      process.exitCode = 2;
    } else if (captureCode(err) === 'sandbox_unavailable') {
      process.stderr.write('Capture worker prerequisites are unavailable.\n');
      process.exitCode = 3;
    } else {
      process.stderr.write('Capture or media validation failed.\n');
      process.exitCode = 1;
    }
  }
}
