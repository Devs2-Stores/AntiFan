/**
 * AntiFan Browser Desktop — Full-Page Capture Scroll Pre-Warm
 *
 * A full-page capture of a lazily rendered storefront only sees what has
 * already mounted. Scrolling during the raster is not an option (the raster is
 * one compositor snapshot), so the page must be walked before capture: each
 * step materializes the next band of panels, and the capture then gets a
 * document that is as tall as it is ever going to be.
 *
 * The walk is deliberately bounded. Collection and search pages on storefront
 * themes mount forever, so an unbounded walk (or a capture that believes the
 * growing height) grows the renderer until the Skia capture buffer cannot be
 * allocated and the GPU process dies. Every loop here has a hard ceiling and an
 * anomaly detector that stops on runaway insertion instead of chasing it.
 */

export interface ScrollPrewarmOptions {
  /** Hard ceiling on scroll steps. */
  maxSteps?: number;
  /** Stop once the document claims this height (CSS px). */
  maxDocumentHeight?: number;
  /** Fraction of the viewport advanced per step. */
  stepRatio?: number;
  /** Settle time per step; long enough for an IntersectionObserver fetch to start. */
  settleMs?: number;
  /**
   * Bounded confirmation window at the bottom. A lazy loader that appends from a
   * fetch lands later than one settle, so reaching the bottom with a stable
   * height is not yet proof the document is finished; this window keeps watching
   * for an append before the walk may report `COMPLETE`, and exits as soon as
   * the height moves.
   */
  appendGraceMs?: number;
  /** Ceiling on the post-walk image decode wait. */
  imageDecodeBudgetMs?: number;
  /**
   * Ceiling on waiting for the page to process the return to the top. The page
   * reacts to a scroll in its `scroll` event, which Chrome dispatches only at the
   * next rendering step, and an agent tab can go hundreds of milliseconds
   * without one.
   */
  returnSettleBudgetMs?: number;
}

export interface ScrollPrewarmReceipt {
  performed: boolean;
  steps: number;
  startHeight: number;
  endHeight: number;
  stoppedReason: 'COMPLETE' | 'MAX_SCROLL_STEPS' | 'MAX_DOCUMENT_HEIGHT' | 'GROWTH_ANOMALY';
  infiniteScrollSuspected: boolean;
  totalImages: number;
  pendingImages: number;
  fontsReady: boolean;
  returnedToTop: boolean;
  elapsedMs: number;
}

export const SCROLL_PREWARM_DEFAULTS = {
  maxSteps: 20,
  maxDocumentHeight: 16_384,
  stepRatio: 0.85,
  settleMs: 40,
  appendGraceMs: 500,
  imageDecodeBudgetMs: 2_000,
  returnSettleBudgetMs: 1_500,
} as const;

/**
 * Builds the in-page pre-warm expression. Every wait is timer-backed: Chrome
 * suspends `requestAnimationFrame` in background tabs, and the tab under test
 * is usually not the visible one, so a frame-based wait would hang the whole
 * capture instead of warming it.
 */
export function buildStaircasePrewarmScript(options?: ScrollPrewarmOptions): string {
  const maxSteps = Math.max(1, Math.round(options?.maxSteps ?? SCROLL_PREWARM_DEFAULTS.maxSteps));
  const maxDocumentHeight = Math.max(1_000, Math.round(options?.maxDocumentHeight ?? SCROLL_PREWARM_DEFAULTS.maxDocumentHeight));
  const stepRatio = Math.min(0.95, Math.max(0.25, options?.stepRatio ?? SCROLL_PREWARM_DEFAULTS.stepRatio));
  const settleMs = Math.max(10, Math.round(options?.settleMs ?? SCROLL_PREWARM_DEFAULTS.settleMs));
  const appendGraceMs = Math.max(0, Math.round(options?.appendGraceMs ?? SCROLL_PREWARM_DEFAULTS.appendGraceMs));
  // Counted in settle ticks rather than wall-clock: the walk runs in a background
  // tab where timers are the only reliable clock, and a tick count keeps the
  // window deterministic for the virtual-clock tests.
  const graceTicks = Math.max(1, Math.ceil(appendGraceMs / settleMs));
  const imageDecodeBudgetMs = Math.max(100, Math.round(options?.imageDecodeBudgetMs ?? SCROLL_PREWARM_DEFAULTS.imageDecodeBudgetMs));
  const returnSettleBudgetMs = Math.max(120, Math.round(options?.returnSettleBudgetMs ?? SCROLL_PREWARM_DEFAULTS.returnSettleBudgetMs));
  const growthAnomalyRatio = 0.3;
  const strikesToStop = 2;

  return `(async () => {
    const startedAt = Date.now();
    const MAX_STEPS = ${maxSteps};
    const MAX_DOCUMENT_HEIGHT = ${maxDocumentHeight};
    const STEP_RATIO = ${stepRatio};
    const SETTLE_MS = ${settleMs};
    const GRACE_TICKS = ${appendGraceMs > 0 ? graceTicks : 0};
    const IMAGE_DECODE_BUDGET_MS = ${imageDecodeBudgetMs};
    const RETURN_SETTLE_BUDGET_MS = ${returnSettleBudgetMs};
    const GROWTH_ANOMALY_RATIO = ${growthAnomalyRatio};
    const STRIKES_TO_STOP = ${strikesToStop};

    const wait = (ms) => {
      const gate = Promise.withResolvers();
      setTimeout(() => gate.resolve(null), ms);
      return gate.promise;
    };
    const readHeight = () => {
      const doc = document.documentElement ? document.documentElement.scrollHeight : 0;
      const body = document.body ? document.body.scrollHeight : 0;
      return Math.max(doc, body);
    };
    const viewportHeight = window.innerHeight || 800;
    // "At the bottom" must be read from where the page ACTUALLY is, not from the
    // requested offset. \`scrollTo\` clamps at the current maximum, so a page that
    // appends a band the moment the bottom becomes visible is only at the bottom
    // of the height it had BEFORE that append. Testing the requested offset
    // instead reports COMPLETE on the first step while most of the document is
    // still unmaterialized — the exact failure this walk exists to prevent.
    const readScrollY = () => window.scrollY || window.pageYOffset || 0;
    const atBottom = () => readScrollY() + viewportHeight >= readHeight() - 2;
    // Every scroll here is instant. The positional form follows the page's CSS
    // \`scroll-behavior\`, and on a theme that sets \`smooth\` each call only starts an
    // animation that advances when the tab produces frames — an agent tab often
    // produces none during the walk. Measured on f1genz-an-vat: all 20 steps ran
    // from scrollY 0 (the walk never saw the bottom and stopped on MAX_SCROLL_STEPS),
    // then the leftover animation scrolled the page to 3201 inside the settle
    // gate's window, the sticky header compacted 16px, and the gate refused a
    // document the capture itself was moving. Reports whether the offset moved.
    const scrollToY = (top) => {
      const before = readScrollY();
      window.scrollTo({ left: 0, top: top, behavior: 'instant' });
      return readScrollY() !== before;
    };
    const startHeight = readHeight();
    let steps = 0;
    let stoppedReason = 'COMPLETE';
    let infiniteScrollSuspected = false;
    let growthStrikes = 0;

    // Fast DOM scan: skip the staircase walk immediately when every image is already
    // loaded, no lazy-loading candidate (loading="lazy", .lazyload, data-src, data-srcset,
    // data-bg/bgset/background/original/lazy-src, data-aos, iframe[loading="lazy"], or
    // !complete) is pending, and tall documents already have image content below 70% height.
    const hasPendingLazyCandidates = () => {
      try {
        const imgs = Array.prototype.slice.call(document.images || []);
        for (let i = 0; i < imgs.length; i++) {
          const img = imgs[i];
          if (!img) continue;
          if (!img.complete) return true;
          const getAttr = typeof img.getAttribute === 'function' ? (name) => img.getAttribute(name) : () => null;
          const loading = img.loading || getAttr('loading');
          if (loading === 'lazy' && (!img.complete || !(img.naturalWidth > 0))) return true;
          const isLazyClass =
            (img.classList && typeof img.classList.contains === 'function' && img.classList.contains('lazyload')) ||
            (typeof img.className === 'string' && /\\blazyload\\b/.test(img.className));
          if (isLazyClass) return true;
          const dataSrc = getAttr('data-src');
          if (dataSrc) {
            const rawSrc = getAttr('src') || '';
            const current = img.currentSrc || img.src || '';
            const isDataPlaceholder = rawSrc.indexOf('data:') === 0 || current.indexOf('data:') === 0;
            const matched =
              rawSrc === dataSrc ||
              current === dataSrc ||
              (current.length >= dataSrc.length && current.endsWith(dataSrc));
            if (!rawSrc || isDataPlaceholder || !matched || !(img.naturalWidth > 0)) return true;
          }
          const dataSrcset = getAttr('data-srcset');
          if (dataSrcset) {
            const rawSrcset = String(img.srcset || getAttr('srcset') || '').trim();
            const isDataPlaceholder = rawSrcset.toLowerCase().startsWith('data:');
            if (!rawSrcset || isDataPlaceholder || !(img.naturalWidth > 0)) return true;
          }
        }
        if (
          typeof document.querySelector === 'function' &&
          document.querySelector(
            'picture > source[data-srcset]:not([srcset]), .lazyload, [data-bg], [data-bgset], [data-background], [data-original], [data-lazy-src], [data-aos], iframe[loading="lazy"]'
          )
        ) {
          return true;
        }
        const docScrollHeight = readHeight();
        if (docScrollHeight > viewportHeight * 2) {
          const currentScrollY = readScrollY();
          const thresholdY = docScrollHeight * 0.7;
          let hasImagePastThreshold = false;
          for (let i = 0; i < imgs.length; i++) {
            const img = imgs[i];
            if (!img || typeof img.getBoundingClientRect !== 'function') continue;
            const rect = img.getBoundingClientRect();
            if (rect && typeof rect.bottom === 'number' && Number.isFinite(rect.bottom) && rect.bottom + currentScrollY > thresholdY) {
              hasImagePastThreshold = true;
              break;
            }
          }
          if (!hasImagePastThreshold) return true;
        }
        return false;
      } catch {
        return true;
      }
    };

    if (startHeight >= MAX_DOCUMENT_HEIGHT) {
      stoppedReason = 'MAX_DOCUMENT_HEIGHT';
    } else if (hasPendingLazyCandidates()) {
      for (let index = 0; index < MAX_STEPS; index++) {
        const heightBefore = readHeight();
        if (heightBefore >= MAX_DOCUMENT_HEIGHT) {
          stoppedReason = 'MAX_DOCUMENT_HEIGHT';
          break;
        }
        const stride = Math.max(200, Math.round(viewportHeight * STEP_RATIO));
        const scrollTarget = Math.min(heightBefore, (index + 1) * stride);
        scrollToY(scrollTarget);
        steps = index + 1;
        await wait(SETTLE_MS);

        const heightAfter = readHeight();
        if (heightAfter - heightBefore > heightAfter * GROWTH_ANOMALY_RATIO) {
          growthStrikes += 1;
          if (growthStrikes >= STRIKES_TO_STOP) {
            stoppedReason = 'GROWTH_ANOMALY';
            infiniteScrollSuspected = true;
            break;
          }
        }
        if (heightAfter >= MAX_DOCUMENT_HEIGHT) {
          stoppedReason = 'MAX_DOCUMENT_HEIGHT';
          break;
        }
        // The walk is finished only when it is at the bottom AND the step that got
        // there added nothing. Reaching the bottom is not enough: a page that loads
        // the next band when the bottom becomes visible grows on that very step,
        // and stopping there would rasterize a fraction of a document that is
        // still materializing — the exact failure this walk exists to prevent.
        //
        // A stable height for one settle is still not proof: a fetch-backed
        // "load more" appends after the response lands, which is routinely longer
        // than one settle. So the bottom gets a bounded grace that keeps watching
        // for an append and exits the moment the height moves, and a step that did
        // grow while reaching the bottom simply falls through to the next scroll —
        // which is a real movement from the clamped position and re-triggers the
        // loader.
        if (atBottom() && heightAfter === heightBefore) {
          let stableAtBottom = true;
          for (let tick = 0; tick < GRACE_TICKS; tick++) {
            await wait(SETTLE_MS);
            if (readHeight() !== heightAfter || !atBottom()) {
              stableAtBottom = false;
              break;
            }
          }
          if (stableAtBottom) {
            stoppedReason = 'COMPLETE';
            break;
          }
        }
        if (index === MAX_STEPS - 1) {
          stoppedReason = 'MAX_SCROLL_STEPS';
        }
      }
    }

    let fontsReady = true;
    try {
      if (document.fonts) {
        if (document.fonts.status === 'loaded') {
          fontsReady = true;
        } else if (document.fonts.ready) {
          const fontGate = Promise.withResolvers();
          document.fonts.ready.then(() => fontGate.resolve(true), () => fontGate.resolve(false));
          const fontSettle = setTimeout(() => fontGate.resolve(true), 1500);
          fontsReady = await fontGate.promise;
          clearTimeout(fontSettle);
        }
      }
    } catch {}

    let totalImages = 0;
    let pendingImages = 0;
    try {
      const images = Array.prototype.slice.call(document.images || []);
      totalImages = images.length;
      const undecoded = [];
      for (let i = 0; i < images.length; i++) {
        if (!images[i].complete) undecoded.push(images[i]);
      }
      pendingImages = undecoded.length;
      if (undecoded.length > 0) {
        const decodeGate = Promise.withResolvers();
        const budgetTimer = setTimeout(() => decodeGate.resolve(null), IMAGE_DECODE_BUDGET_MS);
        const decodes = undecoded.map((image) => {
          try {
            if (typeof image.decode === 'function') return image.decode().catch(() => null);
          } catch {}
          return Promise.resolve(null);
        });
        Promise.all(decodes).then(() => decodeGate.resolve(null), () => decodeGate.resolve(null));
        await decodeGate.promise;
        clearTimeout(budgetTimer);
        let stillPending = 0;
        for (let k = 0; k < undecoded.length; k++) {
          if (!undecoded[k].complete) stillPending += 1;
        }
        pendingImages = stillPending;
      }
    } catch {}

    let returnedToTop = false;
    try {
      if (steps === 0 && readScrollY() <= 2) {
        returnedToTop = true;
      } else {
        const returnMoved = scrollToY(0);
        const settleGate = Promise.withResolvers();
        let settled = false;
        const settle = () => {
          if (!settled) {
            settled = true;
            settleGate.resolve(null);
          }
        };
        const settleAfterFrame = () => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => requestAnimationFrame(settle));
          }
          setTimeout(settle, 120);
        };
        // The page reacts to the walk in its scroll handlers, and Chrome dispatches
        // the scroll event only at the next rendering step — which an agent tab can
        // put off past any fixed settle. Until that event runs, the page still shows
        // the state of a scroll it already left: measured on f1genz-an-vat, the
        // sticky header kept its compact scrolled height (16px shorter) for 173ms
        // after the return (715ms on another run), the walk had already handed over,
        // and the settle gate's first reading caught the header expanding back. So a
        // return that moved the offset is over only when its scroll event has run.
        if (returnMoved && typeof window.addEventListener === 'function') {
          const onScroll = () => {
            window.removeEventListener('scroll', onScroll);
            settleAfterFrame();
          };
          window.addEventListener('scroll', onScroll, { passive: true });
          setTimeout(() => {
            window.removeEventListener('scroll', onScroll);
            settle();
          }, RETURN_SETTLE_BUDGET_MS);
        } else {
          settleAfterFrame();
        }
        await settleGate.promise;
        returnedToTop = readScrollY() <= 2;
      }
    } catch {}

    return {
      performed: steps > 0,
      steps: steps,
      startHeight: startHeight,
      endHeight: readHeight(),
      stoppedReason: stoppedReason,
      infiniteScrollSuspected: infiniteScrollSuspected,
      totalImages: totalImages,
      pendingImages: pendingImages,
      fontsReady: fontsReady,
      returnedToTop: returnedToTop,
      elapsedMs: Date.now() - startedAt,
    };
  })()`;
}

const STOPPED_REASONS: Record<string, ScrollPrewarmReceipt['stoppedReason']> = {
  COMPLETE: 'COMPLETE',
  MAX_SCROLL_STEPS: 'MAX_SCROLL_STEPS',
  MAX_DOCUMENT_HEIGHT: 'MAX_DOCUMENT_HEIGHT',
  GROWTH_ANOMALY: 'GROWTH_ANOMALY',
};

/**
 * Narrows the raw renderer result into a receipt. The walk runs inside the page,
 * so its result is external input: anything missing or mistyped is reported as a
 * best-effort receipt rather than trusted into capture geometry.
 */
export function normalizeScrollPrewarmResult(raw: unknown): ScrollPrewarmReceipt {
  const fallback: ScrollPrewarmReceipt = {
    performed: false,
    steps: 0,
    startHeight: 0,
    endHeight: 0,
    stoppedReason: 'COMPLETE',
    infiniteScrollSuspected: false,
    totalImages: 0,
    pendingImages: 0,
    fontsReady: false,
    returnedToTop: false,
    elapsedMs: 0,
  };
  if (!raw || typeof raw !== 'object') return fallback;

  const record = raw as Record<string, unknown>;
  const number = (value: unknown, or: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : or);
  const stoppedReason = typeof record.stoppedReason === 'string' ? STOPPED_REASONS[record.stoppedReason] : undefined;

  return {
    performed: record.performed === true,
    steps: number(record.steps, 0),
    startHeight: number(record.startHeight, 0),
    endHeight: number(record.endHeight, 0),
    stoppedReason: stoppedReason ?? 'COMPLETE',
    infiniteScrollSuspected: record.infiniteScrollSuspected === true,
    totalImages: number(record.totalImages, 0),
    pendingImages: number(record.pendingImages, 0),
    fontsReady: record.fontsReady === true,
    returnedToTop: record.returnedToTop === true,
    elapsedMs: number(record.elapsedMs, 0),
  };
}
