import { captureError } from './capture-errors.mjs';

// These functions run in a private Chromium world in the single app frame. It
// shares DOM nodes, not JavaScript globals/prototypes, with the compiled page.
// No function or automation binding is installed in the app's script world.
async function settleLocalAssets() {
  // Force style resolution before asking FontFaceSet about pending layout fonts.
  document.documentElement.getBoundingClientRect();
  const seen = globalThis[Symbol.for('scryer.decodedImages')] ??= new WeakMap();
  const pending = [document.fonts.ready];
  for (const image of document.images) {
    if (!image.complete && image.loading === 'lazy') {
      const box = image.getBoundingClientRect();
      if (!box.width || !box.height || box.bottom <= 0 || box.top >= innerHeight ||
          box.right <= 0 || box.left >= innerWidth) continue;
    }
    const src = image.currentSrc || image.src;
    if (seen.get(image) === src) continue;
    // A denied optional image is settled too; retry only when its source changes.
    pending.push(image.decode().catch(() => {}).then(() => seen.set(image, src)));
  }
  await Promise.all(pending);
}

// The isolated world's native rAF is independent of Playwright's paused app
// clock. Wait across a paint after style/timeline updates: the parent viewport
// screenshot composites this cross-process frame's last submitted surface.
function waitForPaint() {
  return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
}

function interact({ op, id, text }) {
  // Attribute equality is case-sensitive even in an HTML quirks-mode document.
  const matches = document.querySelectorAll(`[id="${CSS.escape(id)}"]`);
  if (matches.length !== 1) return 'cardinality';
  const element = matches[0];
  if (element.matches(':disabled') || element.closest('[inert], [aria-disabled="true" i]')) return 'disabled';

  const input = element instanceof HTMLInputElement;
  if (op === 'fill') {
    if (!(element instanceof HTMLTextAreaElement) &&
        !(input && ['text', 'search', 'email', 'url', 'tel'].includes(element.type))) return 'kind';
    if (element.readOnly) return 'readonly';
    element.value = text;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (op === 'click') {
    if (!(element instanceof HTMLButtonElement) &&
        !(input && ['button', 'checkbox', 'radio'].includes(element.type))) return 'kind';
    element.click();
  } else {
    return 'kind';
  }
  return 'ok';
}

// Playwright's clock controls JS timers and rAF, not the compositor timeline.
// Keep an anchor for each Animation identity (not its selector or CSS name): a
// newly created transition starts at its own observed local time, not clip t=0.
function sampleAnimations(atMs) {
  const anchors = globalThis[Symbol.for('scryer.animationTimes')] ??= new WeakMap();
  for (const animation of document.getAnimations()) {
    // Scroll/view timelines use percentages, not milliseconds; leave those tied
    // to the actual document layout. Never start an author-paused animation.
    if (!(animation.timeline instanceof DocumentTimeline)) continue;
    let local = animation.currentTime ?? 0;
    if (!Number.isFinite(local)) continue;
    const last = anchors.get(animation);
    const frozenTimeline = animation.timeline === document.timeline;
    const heldByWorker = !frozenTimeline && last !== undefined && animation.playState === 'paused';
    if (animation.playState !== 'running' && !heldByWorker) {
      anchors.delete(animation);
      continue;
    }
    if (last !== undefined) {
      local += (atMs - last) * animation.playbackRate;
      const end = animation.effect?.getComputedTiming().endTime;
      if (animation.playbackRate > 0 && Number.isFinite(end)) local = Math.min(local, end);
      if (animation.playbackRate < 0) local = Math.max(local, 0);
    }
    if (!frozenTimeline) animation.pause();
    animation.currentTime = local;
    anchors.set(animation, atMs);
  }
}

const targetErrors = new Map([
  ['cardinality', 'The action needs exactly one matching ID in the app document.'],
  ['disabled', 'The action target is disabled.'],
  ['readonly', 'The fill target is read-only.'],
  ['kind', 'This action cannot use that kind of control.'],
]);

export async function appControls(context, appFrame, expectedUrl) {
  // --site-per-process and different sites give this frame its own CDP target.
  // Fail closed rather than attaching actions to the wrapper or a replacement.
  const session = await context.newCDPSession(appFrame);
  const { frameTree: { frame } } = await session.send('Page.getFrameTree');
  if (frame.url !== expectedUrl) throw new Error('Unexpected capture document.');
  // Freeze the document's compositor clock, rather than replacing individual
  // animations' play/pause intent. WAAPI timelines created by the author do
  // not share this clock and are held individually when first observed.
  await session.send('Animation.setPlaybackRate', { playbackRate: 0 });
  await session.send('Page.setFontFamilies', {
    fontFamilies: { standard: 'DejaVu Sans', sansSerif: 'DejaVu Sans' },
  });
  const { executionContextId } = await session.send('Page.createIsolatedWorld', {
    frameId: frame.id, worldName: 'scryer-capture',
  });
  async function call(fn, ...args) {
    const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
      executionContextId, functionDeclaration: fn.toString(),
      arguments: args.map(value => ({ value })), returnByValue: true, awaitPromise: true,
      silent: true, userGesture: false,
    });
    if (exceptionDetails) throw new Error('App frame operation failed.');
    return result.value;
  }
  return {
    settle: () => call(settleLocalAssets),
    painted: () => call(waitForPaint),
    sampleAnimations: atMs => call(sampleAnimations, atMs),
    async act(action) {
      const status = await call(interact, action);
      if (status === 'ok') return;
      if (!targetErrors.has(status)) throw new Error('Unexpected action result.');
      throw captureError('invalid_program', targetErrors.get(status), action.line);
    },
  };
}
