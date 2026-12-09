import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { appControls } from './capture-dom.mjs';
import { captureError } from './capture-errors.mjs';
import { FRAME_MS, VIEWPORT } from './capture-media.mjs';

// Distinct sites, not just subdomains. Both documents are fulfilled in memory.
const WRAPPER = 'https://scryer-wrapper.invalid/';
const APP_SITE = 'https://scryer-app.invalid';
const APP = `${APP_SITE}/index.html`;
const WRAPPER_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
html,body{width:100%;height:100%;margin:0;overflow:hidden;background:white}
iframe{position:absolute;inset:0;width:100%;height:100%;border:0;display:block}
#caption{position:absolute;inset:auto 0 0;height:84px;box-sizing:border-box;padding:6px 20px;
 display:flex;justify-content:center;align-items:center;overflow:hidden;background:#172234;color:white;
 font:600 24px/1.2 "DejaVu Sans",sans-serif;text-align:center;pointer-events:none}
#caption[hidden]{display:none}#words{white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%}
</style></head><body><iframe id="program" title="Scroll application" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
<div id="caption" hidden><span id="words" dir="auto"></span></div></body></html>`;

const DENY_PERMISSIONS = [
  'camera', 'microphone', 'geolocation', 'display-capture', 'speaker-selection', 'fullscreen',
  'clipboard-read', 'clipboard-write', 'local-fonts', 'midi', 'hid', 'usb', 'serial', 'payment',
  'accelerometer', 'gyroscope', 'magnetometer', 'publickey-credentials-get', 'screen-wake-lock',
].map(name => `${name}=()`).join(', ');
const DOC_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'permissions-policy': DENY_PERMISSIONS, 'x-dns-prefetch-control': 'off',
};
const COMMON_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'none'; connect-src 'none'";
const WRAPPER_HEADERS = { ...DOC_HEADERS, 'content-security-policy':
  `${COMMON_CSP}; frame-ancestors 'none'; frame-src ${APP}; style-src 'unsafe-inline'` };
const APP_HEADERS = { ...DOC_HEADERS, 'content-security-policy':
  `${COMMON_CSP}; sandbox allow-scripts; frame-ancestors ${WRAPPER}; frame-src 'none'; script-src 'unsafe-inline' ${APP_SITE}; style-src 'unsafe-inline' ${APP_SITE}; img-src data:; font-src data:` };

// Pinned Scroll external/ browser assets only. There are no font files in this
// Scroll revision. No request, including a query string, ever becomes a path.
const ASSET_NAMES = [
  '.codeMirror.css', '.dark.css', '.datatables.css', '.debug.css', '.gazette.css', '.katex.min.css',
  '.leaflet.css', '.prestige.css', '.prism.css', '.roboto.css', '.scroll.css', '.tufte.css',
  '.constants.js', '.d3.js', '.datatables.js', '.dayjs.min.js', '.helpfulNotFound.js',
  '.jquery-3.7.1.min.js', '.katex.min.js', '.leaflet.js', '.plot.js', '.prism.js', '.scrollLibs.js',
  '.slideshow.js', '.sparkline.js', '.tableSearch.js',
];
async function bundledAssets() {
  const assets = new Map();
  try {
    for (const name of ASSET_NAMES) {
      const css = name.endsWith('.css');
      assets.set(`${APP_SITE}/${name}`, {
        type: css ? 'stylesheet' : 'script', contentType: css ? 'text/css' : 'text/javascript',
        body: await readFile(`/opt/scryer/scroll-assets/${name}`),
      });
    }
  } catch {
    throw captureError('sandbox_unavailable', 'Packaged Scroll assets are unavailable.');
  }
  return assets;
}

async function sandboxedBrowser() {
  if (process.platform !== 'linux' || process.getuid() === 0) {
    throw captureError('sandbox_unavailable', 'A non-root Linux capture worker is required.');
  }
  let browser;
  try {
    // Playwright launches over its private pipe with a new temporary user profile.
    // Keep /dev/shm and Chromium's normal popup and IPC flood protections.
    browser = await chromium.launch({
      channel: 'chromium', headless: true, chromiumSandbox: true, timeout: 10000,
      ignoreDefaultArgs: ['--disable-dev-shm-usage', '--disable-popup-blocking', '--disable-ipc-flooding-protection'],
      args: ['--site-per-process', '--disable-gpu', '--no-pings', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
    // This trusted chrome:// page belongs to a throwaway context, closed before
    // the app context exists. Launch flags alone are not proof of a live sandbox.
    const probe = await browser.newContext();
    try {
      const page = await probe.newPage();
      await page.goto('chrome://sandbox/', { waitUntil: 'load', timeout: 5000 });
      const active = await page.evaluate(() => {
        const rows = new Map(Array.from(document.querySelectorAll('#sandbox-status tr'), row =>
          Array.from(row.cells, cell => cell.textContent.trim())));
        return rows.get('Layer 1 Sandbox') === 'Namespace' && rows.get('PID namespaces') === 'Yes' &&
          rows.get('Network namespaces') === 'Yes' && rows.get('Seccomp-BPF sandbox') === 'Yes';
      });
      if (!active) throw new Error('Missing renderer sandbox.');
    } finally {
      await probe.close();
    }
    return browser;
  } catch {
    await browser?.close().catch(() => {});
    throw captureError('sandbox_unavailable', 'The Chromium renderer sandbox is unavailable.');
  }
}

function setCaption(text) {
  const band = document.getElementById('caption');
  const words = document.getElementById('words');
  words.textContent = text;
  band.hidden = text === '';
  if (!band.hidden) {
    // Keep even a long CJK/unbroken caption inside the fixed band.
    for (let size = 24; size >= 12; size -= 2) {
      words.style.fontSize = `${size}px`;
      if (words.offsetHeight <= 72) break;
    }
  }
}

async function settle(controls) {
  // This deadline is Node wall time, independent of the app's paused clock.
  let timer;
  try {
    await Promise.race([controls.settle(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(captureError('invalid_program', 'Local fonts or images did not settle.')), 6500);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function replay(browser, { html, timeline }, format, assets, emit) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1,
    acceptDownloads: false, serviceWorkers: 'block', bypassCSP: false, permissions: [],
    locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light', reducedMotion: 'no-preference' });
  const page = await context.newPage();
  const main = page.mainFrame();
  let appFrame, servedWrapper = false, servedApp = false, committedApp = false;
  let violation, line;
  function deny(message) {
    violation ??= captureError('invalid_program', message, line);
  }
  function check() { if (violation) throw violation; }
  context.on('page', popup => { deny('Opening another window is not supported.'); void popup.close().catch(() => {}); });
  page.on('dialog', dialog => { void dialog.dismiss().catch(() => {}); });
  page.on('download', download => { deny('Downloads are not supported.'); void download.cancel().catch(() => {}); });
  page.on('filechooser', () => deny('File selection is not supported.'));
  page.on('frameattached', frame => { if (frame.parentFrame() !== main) deny('Nested app documents are not supported.'); });
  page.on('framedetached', frame => { if (frame === appFrame) deny('The app document was removed.'); });
  page.on('framenavigated', frame => {
    if (frame === appFrame) {
      if (!committedApp && frame.url() === APP) committedApp = true;
      else deny('The app cannot navigate during capture.');
    } else if (frame === main && frame.url() !== WRAPPER) deny('The wrapper cannot navigate during capture.');
  });

  try {
    // Native WebSockets are blocked by connect-src 'none'. Do not install
    // Playwright's WebSocket mocking/dispatch binding in hostile page code.
    await context.route('**/*', async route => {
      const req = route.request();
      let frame;
      // Unknown frame (e.g. a service worker or the first request from a
      // popup) has no grant. Both legitimate frames are created before use.
      try { frame = req.frame(); } catch { return route.abort('blockedbyclient'); }
      if (req.method() === 'GET' && req.isNavigationRequest() && req.resourceType() === 'document') {
        if (frame === main && req.url() === WRAPPER && !servedWrapper) {
          servedWrapper = true;
          return route.fulfill({ status: 200, headers: WRAPPER_HEADERS, body: WRAPPER_HTML });
        }
        if (frame === appFrame && req.url() === APP && !servedApp) {
          servedApp = true;
          return route.fulfill({ status: 200, headers: APP_HEADERS, body: html });
        }
      }
      if (req.isNavigationRequest()) deny('Additional document requests are not supported.');
      else if (frame === appFrame && servedApp && req.method() === 'GET') {
        const asset = assets.get(req.url());
        if (asset && req.resourceType() === asset.type) return route.fulfill({ status: 200, body: asset.body,
          contentType: asset.contentType, headers: { 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' } });
      }
      return route.abort('blockedbyclient');
    });

    const start = Date.UTC(2025, 0, 1);
    await page.clock.install({ time: new Date(start - 60000) });
    await page.clock.pauseAt(new Date(start));
    await page.goto(WRAPPER, { waitUntil: 'load', timeout: 6500 });
    const iframe = await page.$('#program');
    appFrame = await iframe?.contentFrame();
    await iframe?.dispose();
    if (!appFrame || !servedWrapper) throw new Error('The trusted wrapper did not load.');
    await Promise.all([
      appFrame.waitForURL(APP, { waitUntil: 'load', timeout: 6500 }),
      page.evaluate(url => { document.getElementById('program').src = url; }, APP),
    ]);
    check();
    if (!servedApp || !committedApp) throw new Error('The compiled document did not load.');
    const controls = await appControls(context, appFrame, APP);
    await settle(controls);

    let next = 0;
    const last = format === 'png' ? timeline.posterMs : timeline.durationMs - FRAME_MS;
    for (let t = 0; t <= last; t += FRAME_MS) {
      await page.clock.runFor(t === 0 ? 0 : FRAME_MS);
      check();
      const step = timeline.steps[next];
      if (step?.atMs === t) {
        next++;
        await controls.sampleAnimations(t);
        for (const action of step.actions) {
          line = action.line;
          if (action.op === 'caption') await page.evaluate(setCaption, action.text);
          else await controls.act(action);
          check();
        }
        line = undefined;
      }
      const sample = format !== 'png' || t === last;
      if (sample) await settle(controls);
      // Actions or timers can create animations and local assets at this tick.
      await controls.sampleAnimations(t);
      if (sample) {
        await controls.painted();
        const png = await page.screenshot({ type: 'png', fullPage: false, scale: 'css', animations: 'allow', timeout: 6500 });
        check();
        await emit(png);
      }
    }
    check();
  } catch (err) {
    throw violation ?? err;
  } finally {
    await context.close();
  }
}

export async function replayFrames(compiled, format, emit) {
  const assets = await bundledAssets();
  const browser = await sandboxedBrowser();
  try {
    await replay(browser, compiled, format, assets, emit);
  } finally {
    await browser.close();
  }
}
