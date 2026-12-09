import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

const MAX_REQUESTS = 4;
const MAX_MS = 8_000;
const MAX_WIRE_BYTES = 2 * 1024 * 1024;

// ipaddr's unicast classification plus special assignments, transition networks
// and cloud virtual services. Never unwrap mapped IPv4 or trust a zone ID.
const excluded4 = [
  '192.0.0.0/24', '192.31.196.0/24', '192.52.193.0/24', '192.88.99.0/24',
  '192.175.48.0/24', '168.63.129.16/32',
].map(cidr => ipaddr.parseCIDR(cidr));
const global6 = ipaddr.parseCIDR('2000::/3');
const excluded6 = [
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3ffe::/16', '3fff::/20',
].map(cidr => ipaddr.parseCIDR(cidr));

export function isGlobalAddress(address) {
  if (typeof address !== 'string' || !isIP(address) || address.includes('%')) return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== 'unicast') return false;
  if (ip.kind() === 'ipv4') return !excluded4.some(range => ip.match(range));
  const isatap = (ip.parts[4] === 0 || ip.parts[4] === 0x200) && ip.parts[5] === 0x5efe;
  return ip.match(global6) && !isatap && !excluded6.some(range => ip.match(range));
}

export function sourceError(code, message) {
  return Object.assign(new Error(message), { code });
}
const badDestination = () => sourceError('bad_input', 'A public HTTPS source URL on port 443 is required.');
const deadlineError = () => sourceError('deadline', 'Source retrieval exceeded its deadline.');
const upstreamError = () => sourceError('upstream_failed', 'Could not retrieve a complete source response.');
const wireLimit = () => sourceError('too_large', 'The source response exceeds the retrieval size limit.');

// A base is supplied only for links in upstream responses, never for user input.
export function parseSourceUrl(value, base) {
  if (typeof value !== 'string' || !value || !value.isWellFormed() || /[\u0000-\u0020\u007f\\]/u.test(value)) {
    throw badDestination();
  }
  const authority = /^(?:https:)?\/\/([^/?#]*)/i.exec(value);
  if ((!base && !/^https:\/\//i.test(value)) || (authority && (!authority[1] || authority[1].includes('@')))) {
    throw badDestination();
  }
  let url;
  try {
    // Validate escapes, but never use the decoded spelling as a path or query.
    if (value.includes('%') && decodeURI(value).includes('\0')) throw badDestination();
    url = new URL(value, base);
  } catch { throw badDestination(); }
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(host) ||
      host.length > 253 || !host.includes('.') ||
      host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      /(?:^|\.)(?:localhost|localdomain|local|internal|intranet|lan|home|arpa|onion|invalid|example|test|alt)$/i.test(host)) {
    throw badDestination();
  }
  url.hostname = host;
  url.hash = '';
  return url;
}

async function dnsRecords(resolver, hostname) {
  const answers = await Promise.all([4, 6].map(async family => {
    try {
      const addresses = family === 4 ? await resolver.resolve4(hostname) : await resolver.resolve6(hostname);
      return addresses.map(address => ({ address, family }));
    } catch (error) {
      if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
      throw error;
    }
  }));
  return answers.flat();
}

function header(response, name) {
  const value = response.headersDistinct?.[name] ?? response.headers[name];
  if (value === undefined || typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') return value[0];
  throw upstreamError();
}

// One closure per resolution, shared by redirects and the GitHub representation
// request. `open(URL, status, header)` returns a streaming {write?, end, limit?}
// sink. Both DNS and ClientRequest are injectable for socket-free policy tests.
export function createSourceTransport({ resolve, request = https.request, signal, timeoutMs = MAX_MS,
  now = () => performance.now() } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid source timeout.');
  const deadline = now() + Math.min(MAX_MS, timeoutMs);
  let remaining = MAX_WIRE_BYTES;
  let requests = 0;

  return async function get(input, open) {
    if (++requests > MAX_REQUESTS) throw sourceError('upstream_failed', 'Source retrieval required too many requests.');
    const url = parseSourceUrl(input);
    const timeLeft = Math.ceil(deadline - now());
    if (timeLeft <= 0) throw deadlineError();
    return new Promise((accept, reject) => {
      let resolver, req, res, done = false, sent = false;
      const onAbort = () => fail(sourceError('upstream_failed', 'Source retrieval was cancelled.'));
      const timer = setTimeout(() => fail(deadlineError()), timeLeft);
      function cleanup() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      function fail(error) {
        if (done) return;
        done = true;
        cleanup();
        resolver?.cancel();
        req?.destroy();
        res?.destroy();
        reject(error);
      }
      function stopped() {
        if (!done && signal?.aborted) onAbort();
        if (!done && now() >= deadline) fail(deadlineError());
        return done;
      }
      function receive(response) {
        response.on('error', () => fail(upstreamError()));
        if (done) { response.destroy(); return; }
        res = response;
        if (stopped()) return;
        try {
          if (!sent) throw upstreamError();
          const field = name => header(res, name);
          if ((field('content-encoding') ?? 'identity').trim().toLowerCase() !== 'identity' ||
              (field('transfer-encoding') ?? 'chunked').trim().toLowerCase() !== 'chunked') {
            throw sourceError('unsupported_source', 'Encoded source responses are not supported.');
          }
          const length = field('content-length');
          if (length !== undefined && (!/^\d+$/.test(length) || field('transfer-encoding') !== undefined)) throw upstreamError();
          const sink = open(url, res.statusCode, field);
          const limit = Math.min(remaining, sink.limit ?? remaining);
          if (length !== undefined && Number(length) > limit) throw wireLimit();
          let bytes = 0;
          res.once('aborted', () => fail(upstreamError()));
          res.once('close', () => fail(upstreamError()));
          res.on('data', chunk => {
            if (stopped()) return;
            try {
              bytes += chunk.length;
              remaining -= chunk.length;
              if (bytes > limit) throw wireLimit();
              sink.write?.(chunk);
            } catch (error) { fail(error); }
          });
          res.once('end', () => {
            if (stopped()) return;
            try {
              if (res.complete === false || (length !== undefined && Number(length) !== bytes)) throw upstreamError();
              const result = sink.end();
              if (stopped()) return;
              done = true;
              cleanup();
              accept(result);
            } catch (error) { fail(error); }
          });
        } catch (error) { fail(error); }
      }
      async function start() {
        if (stopped()) return;
        let records;
        try {
          if (resolve) records = await resolve(url.hostname);
          else {
            resolver = new Resolver({ timeout: timeLeft, tries: 1 });
            records = await dnsRecords(resolver, url.hostname);
          }
        } catch (error) {
          return fail(['ETIMEOUT', 'ETIMEDOUT'].includes(error?.code) ? deadlineError() : upstreamError());
        }
        resolver = undefined;
        if (stopped()) return;
        if (!Array.isArray(records) || !records.length) return fail(upstreamError());
        if (!records.every(r => r && isGlobalAddress(r.address) && isIP(r.address) === r.family)) {
          return fail(badDestination());
        }
        const { address, family } = records[0];
        const pin = ipaddr.parse(address).toString();
        const lookup = (host, options, callback) => {
          if (host !== url.hostname || stopped()) return callback(upstreamError());
          if (options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        };
        // A fresh agent, no proxy, no caller headers, no automatic redirects.
        req = request(url, {
          method: 'GET', agent: false, family, lookup, autoSelectFamily: false, maxHeaderSize: 16 * 1024,
          servername: url.hostname, rejectUnauthorized: true,
          headers: { 'User-Agent': 'Scryer/0.1', 'Accept-Encoding': 'identity', Connection: 'close' },
        }, receive);
        req.on('error', () => fail(upstreamError()));
        req.once('close', () => fail(upstreamError()));
        req.once('socket', socket => {
          const connected = () => {
            if (stopped() || sent) return;
            if (!socket.encrypted || socket.authorized !== true || !isGlobalAddress(socket.remoteAddress) ||
                ipaddr.parse(socket.remoteAddress).toString() !== pin) return fail(badDestination());
            // Do not write, flush headers, or end until the authenticated peer matches.
            sent = true;
            try { req.end(); } catch { fail(upstreamError()); }
          };
          if (socket.authorized === true && !socket.connecting) connected();
          else socket.once('secureConnect', connected);
        });
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      start().catch(() => fail(upstreamError()));
    });
  };
}
