import { EVAL_ELEMENT_HTML_MAX_CHARS, EVAL_MAX_DEPTH_MARKER } from './eval-result-truncation';
/**
 * AntiFan Browser Desktop — Tab DevTools Host Sub-Controller
 * Encapsulates In-Page Developer Utilities: Font Finder, GPU Lens, Screen Ruler,
 * Element Inspector / Picker Polling, Auto JSON Viewer, Page Source Viewer, and DOM Utilities.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { app, net, clipboard, Rectangle, BrowserWindow } from 'electron';
import { AntiFanTab, SplitPaneId, AntiFanPickedElement } from '../../shared/contracts';
import { CapabilityError } from '../../shared/control-plane-contracts';
import { JsDialogTracker, describeJsDialog, dialogOpenError, type JsDialogAnswer, type JsDialogAnswered, type JsDialogDescription, type OpenJsDialog } from './js-dialog-tracker';
import { hwndOf, listOwnedMessageBoxes, postClose } from './native-dialog-boxes';
import { FONT_FINDER_SCRIPT, FONT_FINDER_CLEANUP_SCRIPT } from './font-finder';
import { GPU_LENS_SCRIPT, GPU_LENS_CLEANUP_SCRIPT } from './gpu-lens';
import { RULER_SCRIPT } from './ruler';
import { ELEMENT_PICKER_SCRIPT } from './element-picker';
import { dispatchAnnotationToTerminal, stripDeliveryMode } from './annotation-dispatch';
import { recordLifecycleEvent } from '../diagnostics/main-lifecycle-log';
import { AnnotationManager } from '../bridge/annotation-manager';
import { TerminalManager, selectAnnotationTargets, selectAnnotationPickerRows, type SessionSummary } from './terminal-manager';
import { canonicalFolderKey } from '../project/workspace-capsule';
import { DEFAULT_WORKSPACE_ROOTS, resolveWorkspaceFromUrl } from './workspace-resolver';
import { StorageLocations } from '../config/storage-locations';
import type { CaptureLiftLease, NativeTabRecord, SwitchTabOptions } from './native-tab-host';
import type { SemanticElementDescriptor } from './semantic-ref-types';
import {
  CAPTURE_MAX_DIMENSION,
  CaptureError,
  RENDER_SURFACE_PROBE_BOUND_MS,
  RENDER_SURFACE_PROBE_EXPRESSION,
  classifyRenderSurfaceCause,
  renderSurfaceRemedy,
  provenViewportCssSize,
  rasterMatchesCss,
  resolveCaptureMode,
  validateJpegBuffer,
  validatePngBuffer,
  type CapturePhaseTimings,
  type CaptureViewportTransaction,
  type CaptureMode,
  type RenderSurfaceSnapshot,
  type VerificationCaptureEnvelope,
} from '../verification/visual-capture';
import { buildStaircasePrewarmScript, normalizeScrollPrewarmResult } from '../verification/scroll-prewarm';
import type { ScrollPrewarmReceipt } from '../verification/scroll-prewarm';
import { evaluatePreCaptureQuiescence, type PreCaptureQuiescenceResult } from '../verification/capture-settle';
import { buildTrackerStubScript, buildTrackerStubTeardownScript, TRACKER_BLOCK_PATTERNS } from './tracker-isolation';
import type { TrackerIsolationReceipt } from './tracker-isolation';
import { withEvalCeiling } from './eval-ceiling';
import {
  FULL_PAGE_AUTO_JPEG_DEVICE_PX,
  FULL_PAGE_FALLBACK_JPEG_QUALITY,
  finalizeFullPageTiles,
  fullPageMaxCssHeight,
  planTiles,
  prewarmOptionsForDocument,
  shouldUseTiledFullPageCapture,
  type PrewarmWalkOptions,
} from '../verification/full-page-tiles';
import {
  buildIframeProbeExpression,
  normalizeFrameRef,
  readIframeProbe,
  selectChildFrame,
  type FrameRef,
  type IframeElementFacts,
} from './child-frame-resolution';
import { CDP_DRAIN_SELF_CLEAN_MS, buildDrainRefusalDetails, drainIsExpired } from './cdp-drain-admission';
import { interceptFileChooser, type FileChooserOpened } from './file-chooser-intercept';
import { buildScreenshotGuardInstallSnippet } from './screenshot-guard-css';

const delay = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

function isWebContentsDestroyed(wc: Electron.WebContents | null | undefined): boolean {
  if (!wc) return true;
  try {
    return typeof wc.isDestroyed === 'function' ? wc.isDestroyed() : false;
  } catch {
    return true;
  }
}

function safeWebContentsId(wc: Electron.WebContents | null | undefined): number | undefined {
  if (isWebContentsDestroyed(wc)) return undefined;
  try {
    const id = wc!.id;
    return typeof id === 'number' ? id : undefined;
  } catch {
    return undefined;
  }
}

function safeWebContentsUrl(wc: Electron.WebContents | null | undefined): string {
  if (isWebContentsDestroyed(wc)) return '';
  try {
    return typeof wc!.getURL === 'function' ? wc!.getURL() : '';
  } catch {
    return '';
  }
}

/**
 * Execution budget for the full-page pre-warm walk. The walk itself is bounded
 * to ~12 steps x 40ms plus a bounded image decode, so this ceiling only has to
 * absorb a slow renderer, never an unbounded lazy-loading loop.
 */
const PREWARM_EXEC_BUDGET_MS = 15_000;

/**
 * Bound for the native viewport raster. A view whose surface can answer at all
 * answers in tens of milliseconds (measured 27-47ms on an attached
 * viewport-sized view), so this ceiling only has to absorb a surface that has
 * to be rebuilt first (measured 1.1-2.4s for the first raster of a hidden
 * window). A view that never answers falls through to the CDP path instead of
 * stalling the capture at the caller's bound.
 */
const NATIVE_VIEWPORT_RASTER_BOUND_MS = 4_000;

/**
 * A viewport capture whose native tier handed back no frame has no compositor
 * surface to copy: the viewport raster is the view's own composited image, so an
 * empty native answer means the window is not presenting the view. The CDP tier
 * then has nothing to rasterize and waits out its whole bound instead of failing,
 * which also leaves the target's CDP transport draining for every later command.
 * The fallback therefore gets this short probe bound and reports the missing
 * surface by name when it cannot answer.
 */
const NO_SURFACE_CAPTURE_PROBE_BOUND_MS = 8_000;

/** Hosts where `tab-preload.ts` skips the DOM MutationObserver, so adaptive settle keeps a short dwell. */
export const GOOGLE_PROPERTY_HOST_RE = /(?:^|\.)(?:google\.(?:com?(?:\.[a-z]{2})?|[a-z]{2})|youtube\.com|youtu\.be|googleapis\.com|gstatic\.com|1e100\.net|gvt1\.com)$/i;

/**
 * Chromium rasterizes a capture into one GPU texture capped at 16384 device px per edge; a
 * taller full-page capture comes back with its lower part blank. Past this height (device px)
 * or past FULL_PAGE_MAX_STITCHED_DEVICE_PIXELS, the page is captured in slices of
 * FULL_PAGE_SLICE_DEVICE_PX each and stitched.
 */
export const FULL_PAGE_SINGLE_RASTER_MAX_DEVICE_PX = 16_384;

/**
 * Holds slider motion still for a capture whose images kept changing: stops a running Swiper
 * autoplay and pauses inline animation/transition, recording each element's prior inline values
 * so CAPTURE_SLIDER_RELEASE_SCRIPT can put the page back once the capture ends.
 */
export const CAPTURE_SLIDER_HOLD_SCRIPT = `(() => {
  const held = Array.isArray(window.__antifanCaptureSliderHold) ? window.__antifanCaptureSliderHold : [];
  const seen = new Set(held.map((entry) => entry.el));
  document.querySelectorAll('.swiper, .swiper-container, [class*="swiper"], .slick-slider, .flickity-enabled, [data-autoplay], [data-carousel], [data-slider], [class*="carousel"], [class*="slider"], [class*="marquee"]').forEach((el) => {
    if (seen.has(el) || !el.style) return;
    seen.add(el);
    const entry = { el, autoplay: false, styles: {} };
    ['animation-play-state', 'transition'].forEach((prop) => {
      entry.styles[prop] = { value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) };
    });
    try {
      const autoplay = el.swiper && el.swiper.autoplay;
      if (autoplay && autoplay.running !== false && typeof autoplay.stop === 'function') { autoplay.stop(); entry.autoplay = true; }
    } catch {}
    try { el.style.setProperty('animation-play-state', 'paused', 'important'); el.style.setProperty('transition', 'none', 'important'); } catch {}
    held.push(entry);
  });
  window.__antifanCaptureSliderHold = held;
  return held.length;
})()`;

/** Puts back what CAPTURE_SLIDER_HOLD_SCRIPT changed; a no-op when nothing was held. */
export const CAPTURE_SLIDER_RELEASE_SCRIPT = `(() => {
  const held = window.__antifanCaptureSliderHold;
  if (!Array.isArray(held)) return 0;
  delete window.__antifanCaptureSliderHold;
  held.forEach((entry) => {
    try {
      Object.keys(entry.styles).forEach((prop) => {
        const snap = entry.styles[prop];
        if (snap.value) entry.el.style.setProperty(prop, snap.value, snap.priority || '');
        else entry.el.style.removeProperty(prop);
      });
    } catch {}
    try {
      const autoplay = entry.autoplay && entry.el.swiper && entry.el.swiper.autoplay;
      if (autoplay && typeof autoplay.start === 'function') autoplay.start();
    } catch {}
  });
  return held.length;
})()`;
export const FULL_PAGE_SLICE_DEVICE_PX = 8_192;
export { FULL_PAGE_AUTO_JPEG_DEVICE_PX };

/** Bounded first-attempt raster ceilings so stalled foreground captures fail early and retry cleanly. */
export const VIEWPORT_FIRST_ATTEMPT_BOUND_MS = 2_500;
export const VIEWPORT_GATED_FIRST_ATTEMPT_BOUND_MS = 1_800;
export const FULL_PAGE_FIRST_ATTEMPT_BOUND_MS = 12_000;
export const FULL_PAGE_GATED_FIRST_ATTEMPT_BOUND_MS = 8_000;
export const FULL_PAGE_TILE_BOUND_MS = 10_000;
export const FULL_PAGE_RETRY_SLICE_DEVICE_PX = 4_096;

export interface RasterAttemptPlan {
  firstAttemptBoundMs: number;
  allowRecovery: boolean;
  recoveryStrategy: 'none' | 'in-window-lift' | 'painting-host' | 'tiled-retry';
}

/**
 * Split a CDP raster budget between a bounded initial attempt and one isolated recovery attempt
 * whenever a secondary recovery path exists (painting host, in-window lift, or smaller tiles).
 * Short test bounds (`< 500ms`) stay single-attempt so deterministic timeout tests never stretch.
 */
export function computeRasterAttemptPlan(params: {
  mode: CaptureMode;
  cdpBoundMs: number;
  isForeground: boolean;
  hasPaintingSurface: boolean;
  hasLiftUpgrade: boolean;
  gateRecovered: boolean;
  deviceHeight?: number;
}): RasterAttemptPlan {
  const { mode, cdpBoundMs, isForeground, hasPaintingSurface, hasLiftUpgrade, gateRecovered, deviceHeight } = params;
  if (!Number.isFinite(cdpBoundMs) || cdpBoundMs < 500) {
    return { firstAttemptBoundMs: cdpBoundMs, allowRecovery: false, recoveryStrategy: 'none' };
  }
  if (mode === 'viewport') {
    const targetFirst = gateRecovered ? VIEWPORT_GATED_FIRST_ATTEMPT_BOUND_MS : VIEWPORT_FIRST_ATTEMPT_BOUND_MS;
    const recoveryStrategy = !isForeground && hasLiftUpgrade
      ? 'in-window-lift'
      : hasPaintingSurface
      ? 'painting-host'
      : 'none';
    if (recoveryStrategy !== 'none' && cdpBoundMs > targetFirst + 600) {
      return { firstAttemptBoundMs: targetFirst, allowRecovery: true, recoveryStrategy };
    }
    return { firstAttemptBoundMs: cdpBoundMs, allowRecovery: false, recoveryStrategy: 'none' };
  }
  const targetFirst = gateRecovered ? FULL_PAGE_GATED_FIRST_ATTEMPT_BOUND_MS : FULL_PAGE_FIRST_ATTEMPT_BOUND_MS;
  const canTileRetry = mode === 'full-page' && (deviceHeight ?? 0) > FULL_PAGE_RETRY_SLICE_DEVICE_PX;
  const recoveryStrategy = !isForeground && hasLiftUpgrade
    ? 'in-window-lift'
    : hasPaintingSurface
    ? 'painting-host'
    : canTileRetry
    ? 'tiled-retry'
    : 'none';
  if (recoveryStrategy !== 'none' && cdpBoundMs > targetFirst + 2_000) {
    return { firstAttemptBoundMs: targetFirst, allowRecovery: true, recoveryStrategy };
  }
  return { firstAttemptBoundMs: cdpBoundMs, allowRecovery: false, recoveryStrategy: 'none' };
}

/**
 * Budget for one compositor-liveness probe: requestAnimationFrame fires within a
 * vsync (~16ms) on a window whose presenter produces frames, so this ceiling only
 * has to absorb a busy main thread. A starved window presenter (measured: the
 * window compositor stops committing frames after a raster timed out once, or
 * while parked on a workspace Windows does not drive) keeps
 * `document.visibilityState` at "visible" while issuing no BeginFrames at all,
 * so this probe — not the renderer's own flag — is the authoritative liveness
 * signal. The expression resolves true the moment one frame lands, so a healthy
 * target pays one vsync, not the ceiling.
 */
const FRAME_LIVENESS_PROBE_EXPRESSION = `(() => {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => resolve(false), 300);
  try {
    requestAnimationFrame(() => { clearTimeout(timer); resolve(true); });
  } catch { resolve(false); }
  return promise;
})()`;

/**
 * Strict post-repair compositor probe requiring two consecutive animation frames: a single
 * invalidate()/reassert call can fire one stale BeginFrame on an occluded Windows window before
 * stalling Page.captureScreenshot({ fromSurface: true }).
 */
const FRAME_LIVENESS_DOUBLE_RAF_PROBE_EXPRESSION = `(() => {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => resolve(false), 350);
  try {
    requestAnimationFrame(() => {
      try {
        requestAnimationFrame(() => { clearTimeout(timer); resolve(true); });
      } catch { clearTimeout(timer); resolve(false); }
    });
  } catch { clearTimeout(timer); resolve(false); }
  return promise;
})()`;

/**
 * evalJs budget for the liveness probe: the in-page expression settles within
 * 300ms by its own timer, so this ceiling only has to absorb the wrapper's
 * round-trip on a contended renderer.
 */
const FRAME_LIVENESS_PROBE_EVAL_BOUND_MS = 800;

/**
 * A render surface is measured only when the probe found a viewport: a view with no
 * compositor surface lays its document out against a zero-width box and reports 0x0,
 * which is the absence of a measurement, never a geometry of 0x0. Every decision that
 * consumes a surface — a capture's geometry, a restore baseline, a restore reading —
 * must refuse on one instead of treating it as a real size.
 */
function hasMeasuredSurface(snapshot: RenderSurfaceSnapshot | undefined): snapshot is RenderSurfaceSnapshot {
  if (!snapshot) return false;
  return Number.isFinite(snapshot.vw) && Number.isFinite(snapshot.vh) && snapshot.vw >= 1 && snapshot.vh >= 1;
}

/**
 * Params for every `Emulation.setDeviceMetricsOverride` this app sends. Without
 * `dontSetVisibleSize`, Chromium also resizes the tab's render widget to the emulated
 * size, remembers the size it found on the first override of an emulation session,
 * and `clearDeviceMetricsOverride` puts that remembered size back whenever the widget
 * is still at the last emulated one (WebContentsImpl::SetDeviceEmulationSize /
 * ClearDeviceEmulationSize). The pane view's bounds are the only size authority here,
 * and they reach the widget only when they change: measured on a background agent tab
 * after a [375, 1440] sweep, a queued 1440 override landed after the restore had put
 * the pane back to 1344x765, the clear then put back the 375x812 the session began at,
 * and every later layout re-applied the same 1344x765 bounds, so the page stayed laid
 * out at 375x812. Emulation changes how the page is laid out, never the surface size.
 */
export function deviceMetricsOverrideParams<T extends { width: number; height: number }>(metrics: T): T & { dontSetVisibleSize: true } {
  return { ...metrics, dontSetVisibleSize: true };
}

/**
 * A native raster whose every pixel is identical is the blank canvas a wedged
 * presenter hands back: the last composited content is gone and capturePage
 * snapshots the empty backing instead. Returns undefined when the image cannot
 * be sampled (no toBitmap, degenerate buffer) — an unverifiable raster is not
 * evidence of a blank one.
 */
function isUniformNativeRaster(image: Electron.NativeImage): boolean | undefined {
  if (typeof image.toBitmap !== 'function') return undefined;
  let bitmap: Buffer;
  try {
    bitmap = image.toBitmap();
  } catch {
    return undefined;
  }
  if (!Buffer.isBuffer(bitmap) || bitmap.length < 4 || bitmap.length % 4 !== 0) return undefined;
  for (let px = 4; px < bitmap.length; px += 4) {
    if (bitmap[px] !== bitmap[0] || bitmap[px + 1] !== bitmap[1] || bitmap[px + 2] !== bitmap[2] || bitmap[px + 3] !== bitmap[3]) {
      return false;
    }
  }
  return true;
}

const CAPTURE_MAX_WIDTH_MIN = 320;
const CAPTURE_MAX_WIDTH_MAX = 3840;
const CAPTURE_AUTO_JPEG_THRESHOLD_BYTES = 400 * 1024;
const CAPTURE_AUTO_JPEG_DEFAULT_QUALITY = 82;
const CAPTURE_AUTO_JPEG_MIN_SAVINGS_RATIO = 0.2;

function clampCaptureMaxWidth(maxWidth: unknown): number | undefined {
  if (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth) || maxWidth <= 0) return undefined;
  return Math.max(CAPTURE_MAX_WIDTH_MIN, Math.min(CAPTURE_MAX_WIDTH_MAX, Math.round(maxWidth)));
}

function normalizeCaptureQuality(quality: unknown, fallback: number): number {
  if (typeof quality !== 'number' || !Number.isFinite(quality) || quality <= 0) return fallback;
  const scaled = quality <= 1 ? quality * 100 : quality;
  return Math.max(1, Math.min(100, Math.round(scaled)));
}

export interface CaptureNativeImageLike {
  isEmpty?: () => boolean;
  getSize?: () => { width: number; height: number };
  resize?: (options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }) => CaptureNativeImageLike;
  toPNG?: () => Buffer;
  toJPEG?: (quality: number) => Buffer;
}

export function encodeNativeRasterImage(
  image: CaptureNativeImageLike,
  options: {
    format: 'png' | 'jpeg';
    quality?: number;
    maxWidth?: number;
    autoJpeg?: boolean;
    autoJpegThresholdBytes?: number;
  }
): { bytes: Buffer | null; format: 'png' | 'jpeg'; resized: boolean; autoJpegApplied: boolean } {
  let working: CaptureNativeImageLike = image;
  let resized = false;
  const targetWidth = clampCaptureMaxWidth(options.maxWidth);
  if (targetWidth !== undefined && typeof working.getSize === 'function' && typeof working.resize === 'function') {
    const size = working.getSize();
    if (size && size.width > targetWidth) {
      const scaled = working.resize({ width: targetWidth, quality: 'good' });
      if (scaled && (typeof scaled.isEmpty !== 'function' || !scaled.isEmpty())) {
        working = scaled;
        resized = true;
      }
    }
  }
  const effectiveQuality = normalizeCaptureQuality(
    options.quality,
    options.autoJpeg ? CAPTURE_AUTO_JPEG_DEFAULT_QUALITY : 85
  );
  if (options.format === 'jpeg' && typeof working.toJPEG === 'function') {
    const jpeg = working.toJPEG(effectiveQuality);
    if (jpeg.length > 0) return { bytes: jpeg, format: 'jpeg', resized, autoJpegApplied: false };
  }
  const png = typeof working.toPNG === 'function' ? working.toPNG() : Buffer.alloc(0);
  const threshold = options.autoJpegThresholdBytes ?? CAPTURE_AUTO_JPEG_THRESHOLD_BYTES;
  if (
    options.autoJpeg === true &&
    png.length > threshold &&
    typeof working.toJPEG === 'function'
  ) {
    const jpeg = working.toJPEG(effectiveQuality);
    const maxAllowedBytes = png.length * (1 - CAPTURE_AUTO_JPEG_MIN_SAVINGS_RATIO) + 1e-9;
    if (jpeg.length > 0 && jpeg.length <= maxAllowedBytes) {
      return { bytes: jpeg, format: 'jpeg', resized, autoJpegApplied: true };
    }
  }
  return { bytes: png.length > 0 ? png : null, format: 'png', resized, autoJpegApplied: false };
}

function optimizeCapturedBase64ForLegacyHost(
  base64: string,
  options: {
    format: 'png' | 'jpeg';
    quality?: number;
    maxWidth?: number;
    autoJpeg?: boolean;
  }
): string {
  const targetWidth = clampCaptureMaxWidth(options.maxWidth);
  const rawBuffer = Buffer.from(base64, 'base64');
  if (rawBuffer.length === 0) return base64;
  if (targetWidth === undefined && !(options.autoJpeg === true && options.format === 'png' && rawBuffer.length > CAPTURE_AUTO_JPEG_THRESHOLD_BYTES)) {
    return base64;
  }
  try {
    const electronMod = require('electron') as { nativeImage?: { createFromBuffer?: (buf: Buffer) => CaptureNativeImageLike } };
    const createFromBuffer = electronMod?.nativeImage?.createFromBuffer;
    if (typeof createFromBuffer !== 'function') return base64;
    const img = createFromBuffer(rawBuffer);
    if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return base64;
    const encoded = encodeNativeRasterImage(img, {
      format: options.format,
      quality: options.quality,
      maxWidth: targetWidth,
      autoJpeg: options.autoJpeg,
    });
    if (encoded.bytes && encoded.bytes.length > 0 && (encoded.resized || encoded.autoJpegApplied)) {
      return encoded.bytes.toString('base64');
    }
  } catch {
    // Non-Electron runtime or decode failure: preserve original base64.
  }
  return base64;
}

export interface TabDevToolsContext {
  getTabWebContents: (tabId?: string, paneId?: SplitPaneId) => Electron.WebContents | null;
  getTabRecord: (tabId: string) => NativeTabRecord | undefined;
  ensureTabReady?: (tabId: string, timeoutMs?: number) => Promise<boolean>;
  getActiveTabId: () => string;
  getAllTabs: () => IterableIterator<[string, NativeTabRecord]>;
  broadcastState: () => void;
  emitInspectToggled?: (active: boolean) => void;
  emitElementPicked?: (picked: AntiFanPickedElement) => void;
  sendToolbarElementPicked?: (picked: AntiFanPickedElement) => void;
  getTabTerminalSession: (tabId: string) => string | undefined;
  /** The stamped, owner-scoped session list (folder facts included) the annotation picker groups by. */
  visibleTerminalSessions: () => Parameters<typeof selectAnnotationTargets>[0];
  /**
   * The session this window presents as active, or '' when it presents none.
   * The manager's own active id is process-wide — whichever window switched
   * last — so annotation routing consults this instead. Optional: several
   * harnesses construct the context literal without a window.
   */
  windowActiveSessionId?: () => string;
  resolveTargetWorkspace: (targetSessionId?: string, tabUrl?: string) => string;
  resolveAnnotationWorkspace: (targetSessionId?: string, tabUrl?: string) => string;
  /** Fail-closed resolver (session + tab URL only, never ambient capsule/active terminal) used to scope annotation rows: an unclassifiable page must not inherit whichever workspace the user touched last. */
  resolveTabStrictWorkspace?: (targetSessionId?: string, tabUrl?: string) => string;
  getDiagnostics?: (tabId: string, level?: string) => { console?: Array<{ message: string; source?: string; line?: number; level?: number }>; failures?: Array<{ validatedURL?: string; errorDescription?: string; errorCode?: number }> } | null;
  createTab: (url?: string, activate?: boolean) => string;
  withTabAgentWorking: <T>(tabId: string, action: () => Promise<T>) => Promise<T>;
  runWithAttachedTabView?: <T>(view: Electron.WebContentsView | null | undefined, action: () => Promise<T>, isMobile?: boolean, options?: { lingerMs?: number }) => Promise<T>;
  getTabContentBounds?: (tabId: string, paneId?: SplitPaneId) => { width: number; height: number } | undefined;
  switchTab?: (tabId: string, opts?: SwitchTabOptions) => boolean;
  getSemanticDocumentGeneration?: (tabId: string, paneId?: SplitPaneId) => number;
  getLegacyDocumentGeneration?: (tabId: string) => number;
  getMutationRevision?: (tabId: string) => number;
  getLastVisualActivityAt?: (tabId?: string) => number | undefined;
  getTabUrl?: (tabId: string) => string;
  getRedirectChain?: (tabId: string) => string[];
  getLastNavigationFailure?: (tabId: string) => { cause: string; message: string; timedOut: boolean } | undefined;
  updateLayout?: () => void;
  applyTabDeviceEmulation?: (tabId: string) => void;
  isTabViewAttached?: (view: Electron.WebContentsView | null | undefined) => boolean;
  /**
   * Presentation facts of the host window (visible / minimized / maximized) for
   * capture diagnosis. isVisible() && !isMinimized() does not mean the window's
   * presenter is being driven: a compositor that stopped committing frames keeps
   * reporting a visible, restored window, and only the measured liveness of the
   * presenter distinguishes the two.
   */
  getWindowPresentationState?: () => { visible: boolean; minimized: boolean; maximized: boolean; focused?: boolean };
  /** True while the host window is on screen (visible, not minimized, not destroyed). */
  isWindowRenderable?: () => boolean;
  /**
   * Keep the tab's pages composited for the duration of one capture when its own window is not
   * the one presenting them (a dock-preferred project parked behind a manager terminal). The
   * returned release must run in the caller's finally; it is a no-op when nothing was needed.
   */
  holdCapturePresence?: () => Promise<() => void>;
  /**
   * Re-asserts the invariant that the presented tab's view sits inside the
   * window's contentView. A capture calls this instead of waiting on a surface
   * that a view outside the window can never produce.
   */
  reassertPresentedView?: () => void;
  /**
   * Borrow the window's one capture lift for a helper-attached background view:
   * the pane is parked on the off-screen capture host (or inside the window when
   * `inWindow` is set or the host cannot take it) so Windows keeps compositing
   * frames for the raster. The returned lease must be released in the caller's
   * finally; its watchdog lowers a raster that abandoned its dispatch, and a
   * queued acquire is refused `CAPTURE_LIFT_BUSY` rather than queuing a second
   * visible lift. Does not change the active tab.
   */
  acquireCaptureLift?: (view: Electron.WebContentsView, opts?: { inWindow?: boolean; budgetMs?: number }) => Promise<CaptureLiftLease>;
  /** The live lift for diagnostics, or null when no capture is borrowing a pane. */
  captureLiftState?: () => { view: unknown; origin: string; liftedAtMs: number } | null;
  /**
   * Run an action with the tab's pane on a painting surface when its host window
   * is hidden, minimized, or covered by other windows (zero idle GPU cost: host
   * is torn down in finally once the action ends).
   */
  withPaintingSurface?: <T>(tabId: string | undefined, paneId: SplitPaneId | undefined, action: () => Promise<T>, options?: { forcePaintingHost?: boolean }) => Promise<T>;
  /**
   * Overrides `EVAL_JS_DEFAULT_TIMEOUT_MS` for the bounded eval sites so a test can
   * prove the refusal without waiting the production budget; production leaves it unset.
   */
  evalSoftBudgetMs?: number;
  /** Test override for native viewport raster poison TTL (defaults to 15_000 ms). */
  nativeRasterPoisonTtlMs?: number;
  /** Test override for proactive CDP drain cleanup delay (defaults to CDP_DRAIN_SELF_CLEAN_MS). */
  cdpDrainSelfCleanMs?: number;
  /** Test override for painting-host sticky TTL on occluded foreground windows (defaults to 30_000 ms). */
  paintingHostStickyTtlMs?: number;
}
export interface TabDevToolsStats {
  attachedWebContentsCount: number;
  hostOwnedAttachmentCount: number;
  listenerTargetCount: number;
  queuedTargetCount: number;
  drainingTargetCount: number;
  stylesheetTargetCount: number;
  isolatedContextCount: number;
  trackerIsolationTargetCount: number;
}

/**
 * In-page execution guard for `evalJs`. Chrome pauses requestAnimationFrame in
 * background tabs, so a script that waits on a frame can hang forever; this is
 * the default ceiling. Callers whose script declares a longer budget (the
 * reference materialization walk) pass their own through `timeoutMs`.
 */
const EVAL_JS_DEFAULT_TIMEOUT_MS = 15_000;
/**
 * How long a background tab's view stays attached after a read-only command (render-surface probe,
 * evaluation, DOM dump), so the next command of a burst reuses the attach instead of paying the
 * attach, release and re-assert of the presented layer again. Short on purpose: the view is held
 * unthrottled for as long as it lingers.
 */
const READ_COMMAND_ATTACH_LINGER_MS = 750;
/** How long a CDP command frozen by a JavaScript dialog is watched for the dialog to close. */
const FROZEN_COMMAND_DIALOG_WAIT_MS = 10 * 60_000;
/** After its dialog closes, a frozen command that still has not settled within this is drained. */
const FROZEN_COMMAND_SETTLE_GRACE_MS = 1_000;
/**
 * How long after a page opens a JavaScript dialog its answer waits for Electron's native box to
 * show. Measured at ~300ms on an idle machine; an answer that beats the box leaves it on screen.
 */
const NATIVE_BOX_SHOW_WAIT_MS = 2_000;

/**
 * Where a dialog's native box can show, recorded as the dialog opened: the window the tab sat in
 * (undefined for a tab in no window), and the boxes already on screen, owned by that window and
 * unowned. The dialog's own box is one that appears afterwards.
 */
interface JsDialogBoxContext {
  owner: bigint | undefined;
  existingOwned: ReadonlySet<bigint>;
  existingUnowned: ReadonlySet<bigint>;
}

/** Every live host's dialog tracker: an unowned box can belong to a dialog of any window. */
const liveJsDialogTrackers = new Set<JsDialogTracker>();

/** Electron titles the native boxes of page dialogs with the app name. */
function jsDialogBoxTitle(): string {
  return typeof app?.getName === 'function' ? app.getName() : '';
}

/** HWND of the window `wc` sits in; undefined for a WebContents in no window (a background tab). */
function jsDialogBoxOwner(wc: Electron.WebContents): bigint | undefined {
  try {
    const win = BrowserWindow.fromWebContents(wc);
    return win && !win.isDestroyed() ? hwndOf(win.getNativeWindowHandle()) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How long a script may keep running after its tab starts a cross-document navigation. A script
 * that started the navigation itself normally returns first; one still pending after this is
 * running in a context that is being torn down, so its result is refused instead of awaited.
 */
export const EVAL_NAVIGATION_GRACE_MS = 1_500;

/**
 * Soft budget for capturing the active view's raster for the GPU lens.
 * A raster capture normally settles in milliseconds (typically 10-50ms),
 * so 2,000ms gives ample margin for a contended GPU or desktop window
 * compositor before emitting a soft warning.
 */
const LENS_CAPTURE_SOFT_BUDGET_MS = 2_000;

/**
 * Source of the circular-safe value serializer injected into every evaluated
 * expression. One definition, so the page-context and frame-context paths cannot
 * drift in how they marshal a result back across the Electron boundary.
 */
const SERIALIZE_CIRCULAR_SAFE_SOURCE = `function serializeCircularSafe(val, seen = new WeakSet(), depth = 0) {
  if (val === null || typeof val !== 'object') {
    if (typeof val === 'bigint') return val.toString() + 'n';
    if (typeof val === 'function') return '[Function: ' + (val.name || 'anonymous') + ']';
    if (typeof val === 'symbol') return val.toString();
    return val;
  }
  if (depth > 10) return '${EVAL_MAX_DEPTH_MARKER}';
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  if (Array.isArray(val)) {
    return val.map((item) => serializeCircularSafe(item, seen, depth + 1));
  }
  if (typeof Element !== 'undefined' && val instanceof Element) {
    return {
      tagName: val.tagName,
      id: val.id || undefined,
      className: val.className || undefined,
      outerHTML: val.outerHTML ? val.outerHTML.slice(0, ${EVAL_ELEMENT_HTML_MAX_CHARS}) : undefined,
    };
  }
  const out = {};
  for (const key of Object.keys(val)) {
    try {
      out[key] = serializeCircularSafe(val[key], seen, depth + 1);
    } catch {
      out[key] = '[Unserializable]';
    }
  }
  return out;
}`;

/**
 * Source of the in-page rejection normalizer both evaluation wrappers throw through.
 * Electron's `executeJavaScript` rejection keeps only what a native Error or a plain
 * object carries as its own data: a DOMException crosses as `{}` (its `name` and
 * `message` are prototype getters), an Error subclass loses its name, and `throw null`
 * resolves `undefined`. Rebuilding every thrown value as an Error inside the page, with
 * the name folded into the message, is what lets the caller read the real failure.
 * A frame's `executeJavaScript` reports the rejection's `stack` rather than its message,
 * so the rebuilt stack carries the thrown value's own call frames, never this function's.
 */
const NORMALIZE_THROWN_SOURCE = `function normalizeThrown(err) {
  try {
    const isObj = err !== null && (typeof err === 'object' || typeof err === 'function');
    const name = isObj && typeof err.name === 'string' ? err.name : '';
    let message;
    if (isObj && typeof err.message === 'string') {
      message = err.message;
    } else if (isObj) {
      try { message = JSON.stringify(err); } catch { message = undefined; }
      if (typeof message !== 'string') message = String(err);
    } else {
      message = String(err);
    }
    if (isObj && ((typeof Event !== 'undefined' && err instanceof Event) || message === '{}' || message === '[]' || message === '')) {
      if (typeof Event !== 'undefined' && err instanceof Event && typeof err.type === 'string' && err.type.length > 0) {
        const target = err.target;
        const tag = target && typeof target.tagName === 'string' && target.tagName.length > 0
          ? String(target.tagName).toLowerCase()
          : '';
        const ref = target && (typeof target.src === 'string' && target.src.length > 0
          ? target.src
          : (typeof target.href === 'string' && target.href.length > 0 ? target.href : ''));
        const targetDesc = tag ? ' on <' + tag + (ref ? ' ' + ref : '') + '>' : '';
        const eventLabel = 'Event(' + err.type + ')' + targetDesc;
        message = typeof err.message === 'string' && err.message.length > 0
          ? eventLabel + ': ' + err.message
          : eventLabel;
      } else if (!name && (message === '{}' || message === '[]' || message === '')) {
        const ctorName = err.constructor && typeof err.constructor.name === 'string' &&
          err.constructor.name !== 'Object' && err.constructor.name !== 'Error'
          ? err.constructor.name
          : '';
        const str = String(err);
        message = ctorName ? ctorName + ': ' + str : str;
      }
    }
    const text = name && name !== 'Error' ? (message ? name + ': ' + message : name) : message;
    const rebuilt = new Error(text);
    const frames = isObj && typeof err.stack === 'string'
      ? err.stack.split('\\n').filter((line) => /^\\s+at /.test(line)).join('\\n')
      : '';
    rebuilt.stack = frames ? text + '\\n' + frames : text;
    return rebuilt;
  } catch {
    return new Error(Object.prototype.toString.call(err));
  }
}`;

/**
 * Key under which the evaluation wrapper reports an exception thrown by the caller's
 * expression. The wrapper resolves `{ [EVAL_THROWN_KEY]: { name, message, stack } }` instead of
 * rejecting, so the structured failure survives the Electron boundary intact.
 */
const EVAL_THROWN_KEY = '__antifanEvalThrown__';

interface EvalThrown { name: string; message: string; stack: string }

function readEvalThrown(value: unknown): EvalThrown | undefined {
  if (typeof value !== 'object' || value === null || !(EVAL_THROWN_KEY in value)) return undefined;
  const payload = (value as Record<string, unknown>)[EVAL_THROWN_KEY];
  if (typeof payload !== 'object' || payload === null) return undefined;
  const fields = payload as Record<string, unknown>;
  return {
    name: typeof fields.name === 'string' && fields.name ? fields.name : 'Error',
    message: typeof fields.message === 'string' ? fields.message : '',
    stack: typeof fields.stack === 'string' ? fields.stack : '',
  };
}

/** A page-side exception as a typed refusal: the thrown name and message, plus the first call frame. */
function evalExceptionError(thrown: EvalThrown, tabId: string): CapabilityError {
  const prefix = `${thrown.name}: `;
  const message = thrown.message.startsWith(prefix) ? thrown.message.slice(prefix.length) : thrown.message;
  const stackFirstLine = thrown.stack.split('\n').map((line) => line.trim()).find((line) => line.startsWith('at '));
  return new CapabilityError('EVAL_EXCEPTION', thrown.message, {
    name: thrown.name,
    message,
    ...(stackFirstLine ? { stackFirstLine } : {}),
    tabId,
  });
}

/**
 * Resolve the child frame of `wc` a frame reference names: a URL substring, a frame-tree
 * node id, a position among the child frames, or the CSS selector of the `<iframe>`
 * element in the top document.
 *
 * Identity comes from `WebFrameMain.framesInSubtree`, deliberately not from
 * `Page.getFrameTree`: the CDP frame tree reports a cross-origin child without its
 * committed URL, so URL matching there can never resolve an embedded app frame.
 * The tab's own top frame is never a candidate — running a caller's script in the
 * top frame when it asked for a child frame would execute it in the wrong context.
 */
async function resolveChildFrame(wc: Electron.WebContents, frameRef: FrameRef, tabId: string): Promise<Electron.WebFrameMain> {
  const ref = normalizeFrameRef(frameRef);
  const root = wc.mainFrame;
  let frames: Electron.WebFrameMain[] = [];
  try {
    frames = root ? root.framesInSubtree : [];
  } catch {
    frames = [];
  }
  let facts: IframeElementFacts | undefined;
  if (ref.kind === 'selector') {
    let raw: unknown;
    try {
      raw = await wc.executeJavaScript(buildIframeProbeExpression(ref.selector));
    } catch (err: unknown) {
      throw new CapabilityError('EXECUTION_ERROR', `Frame selector "${ref.selector}" could not be evaluated in tab ${tabId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    facts = readIframeProbe(ref.selector, tabId, raw);
  }
  return selectChildFrame(root, frames, ref, tabId, facts);
}

export interface CdpCommandBatchOptions {
  /** Invoked before pre-enqueue guards so callers know this transport reports exact per-command dispatch progress. */
  onBatchStart?: () => void;
  /** Invoked immediately before `wc.debugger.sendCommand` for `commands[index]`. */
  onCommandDispatched?: (index: number, cmd: { method: string; params?: Record<string, unknown> }) => void;
  /** Invoked when `commands[index]`'s CDP promise resolves. */
  onCommandResolved?: (index: number, cmd: { method: string; params?: Record<string, unknown> }) => void;
}

export class TabDevToolsHost {
  private readonly ctx: TabDevToolsContext;
  private isFontFinderActive: boolean = false;
  private isLensActive: boolean = false;
  private isRulerActive: boolean = false;
  private isInspecting: boolean = false;
  private isProcessingInspectPick: boolean = false;
  public inspectGeneration: number = 0;
  public lensGeneration: number = 0;
  public inspectedTabId: string | null = null;
  private cdpQueues = new Map<number, Promise<unknown>>();
  private cdpDrainingTargets = new Map<number, { method: string; token: symbol; startedAt?: number }>();
  private cdpDrainTimers = new Map<number, NodeJS.Timeout>();
  /** Tab that was visible before a starvation repair activated the capture target; put back when the capture ends. */
  private starvationActivationRestore = new Map<string, string>();
  private cdpAttachedWebContents = new Set<number>();
  private cdpAttachedByHost = new Set<number>();
  private cdpPageEnabledWebContents = new Set<number>();
  private cdpWebContentsRefs = new Map<number, Electron.WebContents>();
  private cdpListeners = new Map<number, { onDetach: () => void; onNavigate?: () => void; onMessage?: (_event: Electron.Event, method: string, params: Record<string, unknown>) => void }>();
  private stylesheetUrls = new Map<number, Map<string, string>>();
  private isolatedContextIds = new Map<number, number>();
  /**
   * One in-flight native viewport raster per WebContents. A raster that never
   * answers leaves its promise pending forever; without sharing, every later
   * capture would stack another capturePage on the same wedged compositor.
   */
  private nativeRasterInFlight = new Map<number, Promise<Electron.NativeImage | null>>();
  /**
   * WebContents whose in-flight capturePage already outlived a caller bound,
   * mapped to the timestamp when poison started. Expires after TTL or on
   * navigation so a transient compositor stall does not wedge forever.
   */
  private static readonly PAINTING_HOST_STICKY_TTL_MS = 30_000;
  private nativeRasterPoisoned = new Map<number, number>();
  /**
   * WebContents whose foreground window recently needed the off-screen painting host
   * (e.g. occluded by another app), mapped to expiry timestamp so consecutive captures
   * route straight to withPaintingSurface instead of burning the 1.8s first-attempt timeout.
   */
  private paintingHostStickyUntil = new Map<number, number>();
  /**
   * Per-target tracker-isolation state, keyed by WebContents id. Presence means
   * the target may still have a pre-document stub script registered and/or a
   * `Network.setBlockedURLs` blocklist applied, so `endTrackerIsolation` knows
   * exactly what to undo.
   *
   * `releasePending` records that a release was attempted and came back
   * incomplete. The two halves fail independently, so neither the identifier
   * being null nor being set can express "this entry is a release that stopped
   * halfway" — the flag is what keeps a later `beginTrackerIsolation` from
   * reporting a half-undone window as installed.
   */
  private trackerIsolation = new Map<number, { stubIdentifier: string | null; blockedPatterns: string[]; stubsInstalled: string[]; releasePending: boolean }>();
  /** Open JavaScript dialog per WebContents, fed by the Page domain {@link armJsDialogs} enables. */
  public readonly jsDialogs = new JsDialogTracker();
  /** WebContents whose dialog listeners are registered; they live until the WebContents is destroyed. */
  private jsDialogArmed = new Set<number>();
  /** Where each open dialog's native box can show, recorded when the dialog opened. */
  private readonly jsDialogBoxContexts = new WeakMap<OpenJsDialog, JsDialogBoxContext>();
  private jsDialogsDisposed = false;
  constructor(ctx: TabDevToolsContext) {
    this.ctx = ctx;
    liveJsDialogTrackers.add(this.jsDialogs);
  }
  private isUninspectableWebContents(wc: Electron.WebContents | null | undefined): boolean {
    // Fail-closed when the WebContents is already destroyed (including mid-teardown races
    // where `isDestroyed()` still returns false while `wc.session` throws): a closing/closed
    // tab must never raise an uncaught exception or pass through to attach CDP/DevTools.
    if (!wc || isWebContentsDestroyed(wc)) return true;
    try {
      void wc.session;
    } catch {
      return true;
    }
    return false;
  }
  public getIsFontFinderActive(): boolean { return this.isFontFinderActive; }
  public setIsFontFinderActive(val: boolean): void { this.isFontFinderActive = val; }
  public getIsLensActive(): boolean { return this.isLensActive; }
  public setIsLensActive(val: boolean): void { this.isLensActive = val; }
  public getIsRulerActive(): boolean { return this.isRulerActive; }
  public setIsRulerActive(val: boolean): void { this.isRulerActive = val; }
  public getIsInspecting(): boolean { return this.isInspecting; }
  public setIsInspecting(val: boolean): void { this.isInspecting = val; }
  public getInspectedTabId(): string | null { return this.inspectedTabId; }
  public setInspectedTabId(val: string | null): void { this.inspectedTabId = val; }
  public getStats(): TabDevToolsStats {
    return {
      attachedWebContentsCount: this.cdpAttachedWebContents.size,
      hostOwnedAttachmentCount: this.cdpAttachedByHost.size,
      listenerTargetCount: this.cdpListeners.size,
      queuedTargetCount: this.cdpQueues.size,
      drainingTargetCount: this.cdpDrainingTargets.size,
      stylesheetTargetCount: this.stylesheetUrls.size,
      isolatedContextCount: this.isolatedContextIds.size,
      trackerIsolationTargetCount: this.trackerIsolation.size,
    };
  }

  // ─── Font Finder ───
  public toggleFontFinder(): boolean {
    if (this.isFontFinderActive) {
      this.stopFontFinder();
    } else {
      this.startFontFinder();
    }
    return this.isFontFinderActive;
  }

  public startFontFinder(): void {
    const active = this.ctx.getTabRecord(this.ctx.getActiveTabId());
    if (!active) return;
    this.isFontFinderActive = true;
    const targetWcs: Electron.WebContents[] = [];
    if (active.view && !active.view.webContents.isDestroyed()) {
      targetWcs.push(active.view.webContents);
    }
    if (active.state.splitMode && active.mobileView && !active.mobileView.webContents.isDestroyed()) {
      targetWcs.push(active.mobileView.webContents);
    }
    for (const wc of targetWcs) {
      wc.executeJavaScript(FONT_FINDER_SCRIPT).catch(() => {});
    }
    this.ctx.broadcastState();
  }

  public stopFontFinder(): void {
    this.isFontFinderActive = false;
    const cleanWc = (wc: Electron.WebContents | null | undefined) => {
      if (wc && !wc.isDestroyed()) {
        wc.executeJavaScript(FONT_FINDER_CLEANUP_SCRIPT).catch(() => {});
      }
    };
    for (const [, tab] of this.ctx.getAllTabs()) {
      cleanWc(tab.view?.webContents);
      if (tab.mobileView) {
        cleanWc(tab.mobileView.webContents);
      }
    }
    this.ctx.broadcastState();
  }

  // ─── GPU Lens ───
  public toggleLens(): boolean {
    if (this.isLensActive) {
      this.stopLens();
    } else {
      this.startLens();
    }
    return this.isLensActive;
  }

  public async startLens(): Promise<void> {
    const currentGeneration = ++this.lensGeneration;
    const active = this.ctx.getTabRecord(this.ctx.getActiveTabId());
    if (!active) return;
    // The active tab is never hibernated (sweep excludes it), but `view` is
    // optional on the record — guard rather than assume.
    const lensWc = active.view?.webContents;
    if (!lensWc || lensWc.isDestroyed()) return;
    this.isLensActive = true;
    let captureOk = false;
    try {
      await withEvalCeiling({
        wc: lensWc,
        label: 'lens capture',
        softBudgetMs: this.ctx.evalSoftBudgetMs ?? LENS_CAPTURE_SOFT_BUDGET_MS,
        work: async () => {
          const img = await lensWc.capturePage();
          if (this.lensGeneration !== currentGeneration || !this.isLensActive || lensWc.isDestroyed()) {
            return;
          }
          const dataUrl = img.toDataURL();
          await lensWc.executeJavaScript(`(() => {
            window.__antifanLensScreenshot = ${JSON.stringify(dataUrl)};
            if (window.__antifanLensUpdateSnapshot) {
              window.__antifanLensUpdateSnapshot(${JSON.stringify(dataUrl)});
            }
          })()`);
          captureOk = true;
        },
        terminate: (target) => this.sendCdpCommand(target, 'Runtime.terminateExecution', {}).catch(() => undefined),
      });
    } catch (err) {
      console.error('[tab-devtools-host] Failed to capture page for lens:', err);
    }
    if (this.lensGeneration !== currentGeneration || !this.isLensActive || lensWc.isDestroyed()) {
      return;
    }
    if (!captureOk) {
      this.isLensActive = false;
      this.ctx.broadcastState();
      return;
    }
    lensWc.executeJavaScript(GPU_LENS_SCRIPT).catch(() => {});
    this.ctx.broadcastState();
  }

  public stopLens(): void {
    this.lensGeneration++;
    this.isLensActive = false;
    for (const [, tab] of this.ctx.getAllTabs()) {
      const cleanWc = (wc: Electron.WebContents | null | undefined) => {
        if (!wc || wc.isDestroyed()) return;
        wc.executeJavaScript(GPU_LENS_CLEANUP_SCRIPT).catch(() => {});
      };
      cleanWc(tab.view?.webContents);
      if (tab.state.splitMode && tab.mobileView) {
        cleanWc(tab.mobileView.webContents);
      }
    }
    this.ctx.broadcastState();
  }

  // ─── Ruler ───
  public toggleRuler(): boolean {
    if (this.isRulerActive) {
      this.stopRuler();
    } else {
      this.startRuler();
    }
    return this.isRulerActive;
  }

  public startRuler(): void {
    const active = this.ctx.getTabRecord(this.ctx.getActiveTabId());
    const rulerWc = active?.view?.webContents;
    if (!rulerWc || rulerWc.isDestroyed()) return;
    this.isRulerActive = true;
    rulerWc.executeJavaScript(RULER_SCRIPT).catch(() => {});
    this.ctx.broadcastState();
  }

  public stopRuler(): void {
    this.isRulerActive = false;
    for (const [, tab] of this.ctx.getAllTabs()) {
      const rulerCleanupWc = tab.view?.webContents;
      if (!rulerCleanupWc || rulerCleanupWc.isDestroyed()) continue;
      rulerCleanupWc.executeJavaScript(`(() => {
        if (window.__antifanRulerCleanup) window.__antifanRulerCleanup();
        const grid = document.getElementById('__antifan_ruler_grid');
        if (grid) grid.remove();
        window.__antifanRulerActive = false;
      })()`).catch(() => {});
    }
    this.ctx.broadcastState();
  }

  // ─── Element Inspector ───
  public toggleInspect(): boolean {
    if (this.isInspecting) {
      this.stopInspect();
    } else {
      this.startInspect();
    }
    return this.isInspecting;
  }

  public isInspectActive(): boolean {
    return this.isInspecting;
  }

  public startInspect(): void {
    const activeTabId = this.ctx.getActiveTabId();
    if (this.isInspecting && this.inspectedTabId === activeTabId) {
      return;
    }
    const active = this.ctx.getTabRecord(activeTabId);
    if (!active) return;
    this.inspectedTabId = activeTabId;
    this.inspectGeneration++;
    const currentGeneration = this.inspectGeneration;
    // The id the picker's context reports is this window's own presented
    // session, not the process-global one: a second window's switch must not
    // re-point the route a pick here resolves against.
    const activeSessionId = this.ctx.windowActiveSessionId?.() ?? '';
    const tabSessionId = this.ctx.getTabTerminalSession(activeTabId);
    const termContextData: Record<string, unknown> = {
      tabId: activeTabId,
      sessions: selectAnnotationPickerRows(this.ctx.visibleTerminalSessions()),
      selectedSessionId: activeSessionId,
    };
    if (tabSessionId !== undefined) {
      termContextData.annotationSessionId = tabSessionId;
    }
    const termContextScript = `(() => {
      window.__antifanTerminalContext = Object.assign(window.__antifanTerminalContext || {}, ${JSON.stringify(termContextData)});
      ${tabSessionId === undefined ? 'delete window.__antifanTerminalContext.annotationSessionId;' : `window.__antifanTerminalContext.annotationSessionId = ${JSON.stringify(tabSessionId)};`}
    })();`;
    this.isInspecting = true;
    this.isProcessingInspectPick = false;

    const targetWcs: Array<{ wc: Electron.WebContents; paneId: SplitPaneId }> = [];
    if (active.view && !active.view.webContents.isDestroyed()) {
      targetWcs.push({ wc: active.view.webContents, paneId: 'desktop' });
    }
    if (active.state.splitMode && active.mobileView && !active.mobileView.webContents.isDestroyed()) {
      targetWcs.push({ wc: active.mobileView.webContents, paneId: 'mobile' });
    }
    for (const { wc, paneId } of targetWcs) {
      wc.executeJavaScript(`${termContextScript}\n${ELEMENT_PICKER_SCRIPT}`).catch(() => {});
      this.attachInspectPickListener(activeTabId, wc, paneId, currentGeneration);
    }
    this.ctx.broadcastState();
  }

  private async attachInspectPickListener(
    targetTabId: string,
    wc: Electron.WebContents,
    paneId: SplitPaneId,
    currentGeneration: number
  ): Promise<void> {
    try {
      const waitScript = `(() => {
        try {
          if (typeof window.__antifanPickWaiterCleanup === 'function') {
            window.__antifanPickWaiterCleanup();
          }
        } catch {}

        return new Promise((resolve) => {
          if (window.__antifanPick) {
            const r = window.__antifanPick;
            window.__antifanPick = null;
            resolve(r);
            return;
          }
          const cleanupWaiter = () => {
            window.removeEventListener('antifan-pick-event', onPick);
            try {
              delete window.__antifanPickWaiterCleanup;
            } catch {}
          };
          const onPick = (e) => {
            cleanupWaiter();
            const r = e.detail || window.__antifanPick || null;
            window.__antifanPick = null;
            resolve(r);
          };
          window.__antifanPickWaiterCleanup = () => {
            cleanupWaiter();
            resolve(null);
          };
          window.addEventListener('antifan-pick-event', onPick, { once: true });
        });
      })()`;
      const rawResult = await wc.executeJavaScript(waitScript).catch(() => null);
      if (this.inspectGeneration !== currentGeneration || !this.isInspecting) {
        return;
      }
      if (rawResult && !this.isProcessingInspectPick) {
        await this.handleInspectPickResult(targetTabId, wc, paneId, currentGeneration, rawResult);
      }
    } catch (err) {
      console.error('[tab-devtools-host] attachInspectPickListener error:', err);
    }
  }

  private async handleInspectPickResult(
    targetTabId: string,
    wc: Electron.WebContents,
    paneId: SplitPaneId,
    currentGeneration: number,
    rawResult: any
  ): Promise<void> {
    if (this.isProcessingInspectPick) return;
    this.isProcessingInspectPick = true;
    this.stopInspect(targetTabId, true);
    if (rawResult.canceled) {
      this.isProcessingInspectPick = false;
      return;
    }

    try {
      const targetTab = this.ctx.getTabRecord(targetTabId);
      if (!targetTab) return;
      // The dispatch scope is the same list this window's picker offered —
      // its owner-scoped, running, non-split rows — never the process-global
      // session list, which would let a pick here name another window's
      // terminal.
      const scope = selectAnnotationTargets(this.ctx.visibleTerminalSessions());

      if (targetTab.state.splitMode) {
        targetTab.focusedPane = paneId;
        targetTab.state.splitFocusedPane = paneId;
        this.ctx.broadcastState();
      }

      // Per-tab routing memory (Flow 26): 'auto' is a persisted arm of its
      // own; a concrete id persists only when the picker's own scope offered
      // it. An explicit foreign-window id is refused here and again at
      // dispatch below.
      const pickedTargetId = typeof rawResult.targetSessionId === 'string' ? rawResult.targetSessionId : '';
      const pickedRefused = pickedTargetId !== '' && pickedTargetId !== 'auto' && !scope.some((s) => s.id === pickedTargetId);
      if (pickedTargetId === 'auto' || (pickedTargetId !== '' && !pickedRefused)) {
        targetTab.state.terminalSessionId = rawResult.targetSessionId;
      }

      let targetImageBase64: string | undefined = rawResult.targetImageBase64 || rawResult.screenshotBase64;
      let viewportImageBase64: string | undefined = rawResult.viewportImageBase64;

      try {
        if (!wc.isDestroyed()) {
          const fullImage = await wc.capturePage();
          if (!fullImage.isEmpty()) {
            viewportImageBase64 = fullImage.toPNG().toString('base64');
            const imgSize = fullImage.getSize();
            if (rawResult.clientRect && rawResult.clientRect.width > 0 && rawResult.clientRect.height > 0 && imgSize.width > 0 && imgSize.height > 0) {
              const domSize = await wc.executeJavaScript('({ w: window.innerWidth, h: window.innerHeight })').catch(() => null);
              const scaleX = (domSize && typeof domSize.w === 'number' && domSize.w > 0) ? (imgSize.width / domSize.w) : 1.0;
              const scaleY = (domSize && typeof domSize.h === 'number' && domSize.h > 0) ? (imgSize.height / domSize.h) : 1.0;

              const cropX = Math.max(0, Math.min(imgSize.width - 1, Math.floor(rawResult.clientRect.x * scaleX)));
              const cropY = Math.max(0, Math.min(imgSize.height - 1, Math.floor(rawResult.clientRect.y * scaleY)));
              const cropW = Math.max(1, Math.min(imgSize.width - cropX, Math.ceil(rawResult.clientRect.width * scaleX)));
              const cropH = Math.max(1, Math.min(imgSize.height - cropY, Math.ceil(rawResult.clientRect.height * scaleY)));

              const cropped = fullImage.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
              if (!cropped.isEmpty()) {
                targetImageBase64 = cropped.toPNG().toString('base64');
              }
            }
          }
        }
      } catch (err) {
        console.error('[tab-devtools-host] capture and crop error:', err);
      }

      // The annotated page's own workspace, by URL classification alone. This
      // is also the artifact workspace on a dispatch skip: a pick that delivers
      // nothing must never leak its markdown/screenshots into the active
      // capsule's or a foreign window's session folder.
      // The annotated page's own workspace, by URL classification alone. The URL
      // is read from the webContents that produced the pick — in split mode the
      // mobile pane can show a different project than state.url (desktop-only
      // writes), and classifying by the desktop URL would misroute the dispatch.
      // This is also the artifact workspace on a dispatch skip: a pick that
      // delivers nothing must never leak its markdown/screenshots into the
      // active capsule's or a foreign window's session folder.
      let paneUrl = '';
      try {
        if (!wc.isDestroyed()) paneUrl = wc.getURL();
      } catch {}
      const tabUrl = paneUrl || targetTab.state.url;
      const urlWorkspace = resolveWorkspaceFromUrl(tabUrl, DEFAULT_WORKSPACE_ROOTS);

      // Resolve the receiving session inside this window's scope before any
      // workspace is computed, so formatPath and the session arm of the
      // workspace resolvers below agree on the same target. A refused pick
      // (a concrete id outside this window's scope) never resolves at all —
      // dispatch is skipped rather than re-routed onto an id the picker did
      // not offer.
      let targetSessionId: string | undefined;
      let dispatchSkip: { reason: 'foreign-target-refused' | 'workspace-unresolved' | 'workspace-ambiguous'; requestedSessionId?: string } | null = null;
      if (pickedRefused) {
        dispatchSkip = { reason: 'foreign-target-refused', requestedSessionId: pickedTargetId };
      } else if (pickedTargetId !== '' && pickedTargetId !== 'auto') {
        targetSessionId = pickedTargetId;
      } else {
        // The match key is URL-classification only: resolveAnnotationWorkspace
        // would consult the process-global active capsule/session arms, letting a
        // foreign workspace steer this window's 'auto' pick for unclassifiable URLs.
        const matchKey = urlWorkspace ? canonicalFolderKey(urlWorkspace) : '';
        const matched = matchKey ? scope.filter((s) => typeof s.folderPath === 'string' && s.folderPath !== '' && canonicalFolderKey(s.folderPath) === matchKey) : [];
        if (matched.length === 1) {
          targetSessionId = matched[0]!.id;
        } else {
          // The window's own presented session is the only tie-breaker, and it
          // breaks the tie only inside the workspace-matched set — a
          // window-active session in a different folder is exactly the
          // cross-project write this removes, so it is never a fallback.
          const windowActive = this.ctx.windowActiveSessionId?.() ?? '';
          const activeMatch = windowActive ? matched.find((s) => s.id === windowActive) : undefined;
          if (activeMatch) {
            targetSessionId = activeMatch.id;
          } else {
            dispatchSkip = { reason: matched.length === 0 ? 'workspace-unresolved' : 'workspace-ambiguous' };
          }
        }
      }

      if (dispatchSkip) {
        // A skipped write is still reported — silently dropping the dispatch
        // is indistinguishable from a delivered one. The picker channel carries
        // the same scope it was offered and a cleared selectedSessionId; the
        // lifecycle journal records why.
        const warning = `[tab-devtools-host] annotation dispatch skipped (${dispatchSkip.reason}) for tab ${targetTabId}${dispatchSkip.requestedSessionId ? ` — refused target ${dispatchSkip.requestedSessionId}` : ''}`;
        console.warn(warning);
        recordLifecycleEvent('annotation.dispatchSkipped', {
          tabId: targetTabId,
          reason: dispatchSkip.reason,
          requestedSessionId: dispatchSkip.requestedSessionId,
          scopeSessionIds: scope.map((s) => s.id),
        });
        if (!wc.isDestroyed()) {
          wc.executeJavaScript(`(() => {
            window.__antifanTerminalContext = Object.assign(window.__antifanTerminalContext || {}, ${JSON.stringify({ sessions: selectAnnotationPickerRows(this.ctx.visibleTerminalSessions()), selectedSessionId: '' })});
          })();`).catch(() => {});
        }
      }

      // Workspace arms run only after the session is resolved: a delivered
      // pick anchors formatPath and the artifact directory to the receiving
      // session's folder; a skipped pick resolves its workspace from the URL
      // alone (neutral runtime dir when the URL classifies to nothing) so the
      // artifacts never land beside a session that is not receiving them.
      const tm = TerminalManager.getInstance();
      let targetWorkspace: string;
      let annotationWorkspace: string;
      if (dispatchSkip) {
        if (urlWorkspace) {
          annotationWorkspace = urlWorkspace;
        } else {
          const neutralDir = path.join(StorageLocations.getRuntimeDir(), 'annotations');
          try {
            fs.mkdirSync(neutralDir, { recursive: true });
          } catch {}
          annotationWorkspace = neutralDir;
        }
        targetWorkspace = annotationWorkspace;
      } else {
        targetWorkspace = this.ctx.resolveTargetWorkspace(targetSessionId, tabUrl);
        annotationWorkspace = this.ctx.resolveAnnotationWorkspace(targetSessionId, tabUrl);
      }
      const tabDiag = (this.ctx.getDiagnostics && typeof this.ctx.getDiagnostics === 'function')
        ? this.ctx.getDiagnostics(targetTabId, 'error')
        : { console: [], failures: [] };
      const recentErrors = (tabDiag?.console || []).slice(-10).map((c) => ({
        message: c.message,
        source: c.source ? `${c.source}:${c.line}` : undefined,
        level: c.level === 3 ? 'error' : 'warning',
      }));
      const recentFailures = (tabDiag?.failures || []).slice(-10).map((f) => ({
        url: f.validatedURL,
        error: f.errorDescription,
        code: f.errorCode,
      }));

      const annotationResult = await AnnotationManager.getInstance().processAnnotationPayload({
        ...rawResult,
        url: targetTab.state.url,
        tabId: targetTabId,
        title: targetTab.state.title,
        targetImageBase64,
        viewportImageBase64,
        workspaceDir: annotationWorkspace,
        runtimeErrors: rawResult.runtimeErrors || (recentErrors.length > 0 ? recentErrors : undefined),
        resourceFailures: rawResult.resourceFailures || (recentFailures.length > 0 ? recentFailures : undefined),
      });
      const annotationPayload = stripDeliveryMode(rawResult);
      const pickedData: AntiFanPickedElement = {
        ...annotationPayload,
        screenshotBase64: targetImageBase64,
        markdownPath: annotationResult.markdownPath,
        markdownContent: annotationResult.markdownContent,
        targetImagePath: annotationResult.targetImagePath,
        viewportImagePath: annotationResult.viewportImagePath,
        userComment: rawResult.userComment,
        timestamp: Date.now(),
        tabId: targetTabId,
      };

      if (this.ctx.emitElementPicked) {
        this.ctx.emitElementPicked(pickedData);
      }
      if (this.ctx.sendToolbarElementPicked) {
        this.ctx.sendToolbarElementPicked(pickedData);
      }

      const formatPath = (p?: string) => {
        if (!p) return '';
        if (targetWorkspace) {
          try {
            const rel = path.relative(targetWorkspace, p).replace(/\\/g, '/');
            if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
              return rel.startsWith('.') ? rel : `./${rel}`;
            }
          } catch {}
        }
        return p.replace(/\\/g, '/');
      };

      const rawComment = rawResult.userComment?.trim() || 'Inspect the attached browser annotation, report observed evidence, and ask for the intended outcome before editing.';
      const promptText = rawComment.replace(/^(\s*\/queue\b\s*)+/gi, '/queue ');
      let fullPrompt = promptText;
      if (annotationResult.markdownPath) {
        fullPrompt += ` @${formatPath(annotationResult.markdownPath)}`;
      }
      if (annotationResult.targetImagePath) {
        fullPrompt += ` @${formatPath(annotationResult.targetImagePath)}`;
      }

      // Copy Prompt publishes the same artifacts but leaves the terminal untouched:
      // the prompt lands on the clipboard for a manual paste instead.
      if (!rawResult.copyOnly) {
        dispatchAnnotationToTerminal(tm, targetSessionId, fullPrompt);
      }

      try {
        clipboard.writeText(fullPrompt);
      } catch {}
    } finally {
      this.isProcessingInspectPick = false;
    }
  }

  public stopInspect(targetTabId?: string, preserveProcessingLock: boolean = false): void {
    this.inspectGeneration++;
    this.isInspecting = false;
    if (!preserveProcessingLock) {
      this.isProcessingInspectPick = false;
    }
    const tabIdToClean = targetTabId || this.inspectedTabId || this.ctx.getActiveTabId();
    this.inspectedTabId = null;
    const target = this.ctx.getTabRecord(tabIdToClean);
    if (target) {
      const cleanScript = `(() => {
        try { if (typeof window.__antifanPickerCleanup === 'function') window.__antifanPickerCleanup(); } catch {}
        try { if (typeof window.__antifanPickWaiterCleanup === 'function') window.__antifanPickWaiterCleanup(); } catch {}
        document.querySelectorAll('#antifan-inspect-overlay, #antifan-inspect-badge, #antifan-comment-modal, #antifan-multi-dock, .antifan-element-pin').forEach(el => {
          try { el.remove(); } catch {}
        });
        if (document.documentElement) document.documentElement.style.cursor = '';
        window.__antifanPickerActive = false;
      })()`;
      if (target.view?.webContents && !target.view.webContents.isDestroyed()) {
        target.view.webContents.executeJavaScript(cleanScript).catch(() => {});
      }
      if (target.state?.splitMode && target.mobileView?.webContents && !target.mobileView.webContents.isDestroyed()) {
        target.mobileView.webContents.executeJavaScript(cleanScript).catch(() => {});
      }
    }
    if (this.ctx.emitInspectToggled) {
      this.ctx.emitInspectToggled(false);
    }
    this.ctx.broadcastState();
  }

  // ─── Find in Page ───
  public findInPage(text: string, forward = true, findNext = false): void {
    const active = this.ctx.getTabRecord(this.ctx.getActiveTabId());
    const findWc = active?.view?.webContents;
    if (!findWc || findWc.isDestroyed() || !text) return;
    findWc.findInPage(text, { forward, findNext });
  }

  public stopFindInPage(): void {
    const active = this.ctx.getTabRecord(this.ctx.getActiveTabId());
    const stopWc = active?.view?.webContents;
    if (stopWc && !stopWc.isDestroyed()) {
      stopWc.stopFindInPage('clearSelection');
    }
  }

  // ─── CDP Low-Level Command Queue & Transport ───
  private async waitForShortDrain(wc: Electron.WebContents, wcId: number, budgetMs: number): Promise<number> {
    const entry = this.cdpDrainingTargets.get(wcId);
    if (!entry) return 0;
    const now = Date.now();
    const { retryAfterMs } = buildDrainRefusalDetails(entry, now, { wcId });
    if (retryAfterMs > 3000 || retryAfterMs >= budgetMs) return 0;
    const tail = this.cdpQueues.get(wcId);
    if (tail && retryAfterMs > 0) await this.raceWithDeadline(tail, now + retryAfterMs);
    if (isWebContentsDestroyed(wc)) throw new CapabilityError('TARGET_STALE', 'Target closed while draining CDP');
    const dialog = this.jsDialogs.get(wcId);
    if (dialog) throw dialogOpenError(dialog);
    if (this.cdpDrainingTargets.get(wcId)?.token === entry.token && drainIsExpired(entry, Date.now())) {
      this.cleanupCdpTarget(wcId);
      if (wc.debugger.isAttached()) wc.debugger.detach();
    }
    return Date.now() - now;
  }

  public async sendCdpCommand<T = unknown>(
    wc: Electron.WebContents,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000
  ): Promise<T> {
    if (isWebContentsDestroyed(wc)) {
      throw new Error(`WebContents is destroyed or unavailable for CDP method ${method}`);
    }
    if (this.isUninspectableWebContents(wc)) {
      throw new Error(`WebContents is destroyed or unavailable for CDP method ${method}`);
    }
    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) {
      throw new Error(`WebContents is destroyed or unavailable for CDP method ${method}`);
    }

    // A page parked in a JavaScript dialog answers nothing until the dialog is answered, so new
    // work is refused with the dialog itself rather than queued behind it to time out.
    const openDialog = this.jsDialogs.get(wcId);
    if (openDialog) throw dialogOpenError(openDialog);

    if (this.cdpDrainingTargets.has(wcId)) {
      timeoutMs -= await this.waitForShortDrain(wc, wcId, timeoutMs);
      if (timeoutMs <= 0) throw new CaptureError('CAPTURE_TIMEOUT', `Timed out waiting for CDP admission: ${method}`);
    }
    const draining = this.cdpDrainingTargets.get(wcId);
    if (draining) {
      const admittedAt = Date.now();
      const drainTtl = this.ctx.cdpDrainSelfCleanMs ?? CDP_DRAIN_SELF_CLEAN_MS;
      const expired = drainIsExpired(draining, admittedAt) || (draining.startedAt !== undefined && admittedAt - draining.startedAt >= drainTtl);
      if (expired) {
        this.cleanupCdpTarget(wcId);
        try { if (!isWebContentsDestroyed(wc) && wc.debugger.isAttached()) wc.debugger.detach(); } catch {}
      } else {
        const details = buildDrainRefusalDetails(draining, admittedAt, { wcId, refusedMethod: method });
        throw new CaptureError(
          'TARGET_BUSY_DRAINING',
          `TARGET_BUSY_DRAINING: Cannot admit CDP command ${method}; target ${wcId} is draining timed-out command ${draining.method} (retry in ${details.retryAfterMs} ms)`,
          { ...details }
        );
      }
    }

    if (!this.cdpAttachedWebContents.has(wcId)) {
      if (!wc.debugger.isAttached()) {
        try {
          wc.debugger.attach('1.3');
          this.cdpAttachedByHost.add(wcId);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('Already attached')) {
            throw err;
          }
        }
      }
      this.cdpAttachedWebContents.add(wcId);
      this.cdpWebContentsRefs.set(wcId, wc);

      const onDetach = () => {
        this.cleanupCdpTarget(wcId);
      };

      const onNavigate = () => {
        // Liveness gate only: CDP events carry their own target, so `wc` is not a
        // precondition here (a frame-less or pre-commit WebContents still needs its
        // per-tab provenance cleared on navigation).
        if (isWebContentsDestroyed(wc)) return;
        this.isolatedContextIds.delete(wcId);
        this.stylesheetUrls.delete(wcId);
        this.nativeRasterPoisoned.delete(wcId);
        this.nativeRasterInFlight.delete(wcId);
      };

      const onMessage = (_event: Electron.Event, method: string, params: Record<string, unknown>) => {
        if (isWebContentsDestroyed(wc)) return;
        if (method !== 'CSS.styleSheetAdded') return;
        const header = params?.header;
        if (!header || typeof header !== 'object') return;
        const typedHeader = header as { styleSheetId?: unknown; sourceURL?: unknown };
        if (typeof typedHeader.styleSheetId !== 'string' || typeof typedHeader.sourceURL !== 'string' || !typedHeader.sourceURL) return;
        const urls = this.stylesheetUrls.get(wcId) || new Map<string, string>();
        urls.set(typedHeader.styleSheetId, typedHeader.sourceURL);
        this.stylesheetUrls.set(wcId, urls);
      };

      wc.debugger.once('detach', onDetach);
      if (typeof wc.debugger.on === 'function') {
        wc.debugger.on('message', onMessage);
      }
      if (typeof wc.on === 'function') {
        wc.on('did-navigate', onNavigate);
      }
      this.cdpListeners.set(wcId, { onDetach, onNavigate, onMessage });
    }
    const maxCap = method === 'Page.captureScreenshot' ? 60_000 : 30_000;
    const boundedTimeoutMs = Math.min(maxCap, Math.max(1, timeoutMs));
    let isCallerTimedOut = false;
    let isCallerInterrupted = false;
    let isCommandDispatched = false;
    let isCommandSettled = false;
    const commandToken = Symbol(method);

    const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      isCallerTimedOut = true;
      if (isCommandDispatched && !isCommandSettled) {
        this.markCdpDraining(wc, wcId, method, commandToken);
      }
      rejectTimeout(new Error(`CDP command ${method} timed out after ${boundedTimeoutMs}ms`));
    }, boundedTimeoutMs);
    // A dialog that opens while this command waits (a click whose mouseReleased opens `confirm()`,
    // a script that calls `alert`) freezes the command until the dialog is answered. The caller
    // gets the dialog now; the command keeps its queue slot until the page resumes and it settles.
    const { promise: interruptPromise, reject: rejectInterrupt } = Promise.withResolvers<never>();
    interruptPromise.catch(() => {});
    const stopDialogWatch = this.jsDialogs.onOpened(wcId, (dialog) => {
      isCallerInterrupted = true;
      rejectInterrupt(dialogOpenError(dialog));
      if (!isCommandDispatched) return;
      // The frozen command normally settles right after the answer. One that still has not, a
      // second after the dialog closed, is drained like a timed-out command, so the queue it holds
      // cannot wedge every later command on this target.
      void this.jsDialogs.waitClosed(wcId, FROZEN_COMMAND_DIALOG_WAIT_MS).then((closed) => {
        if (!closed) return;
        setTimeout(() => {
          if (!isCommandSettled && !isWebContentsDestroyed(wc) && !this.cdpDrainingTargets.has(wcId)) {
            this.markCdpDraining(wc, wcId, method, commandToken);
          }
        }, FROZEN_COMMAND_SETTLE_GRACE_MS).unref?.();
      });
    });
    const currentQueue = this.cdpQueues.get(wcId) || Promise.resolve();
    const { promise: queueDrainPromise, resolve: resolveQueueDrain } = Promise.withResolvers<void>();

    queueDrainPromise.finally(() => {
      if (this.cdpQueues.get(wcId) === queueDrainPromise) {
        this.cdpQueues.delete(wcId);
      }
    });

    this.cdpQueues.set(wcId, queueDrainPromise);

    const nextPromise = currentQueue.catch(() => {}).then(async () => {
      if (isCallerTimedOut || isCallerInterrupted || isWebContentsDestroyed(wc)) {
        resolveQueueDrain();
        if (isWebContentsDestroyed(wc)) {
          throw new Error(`WebContents destroyed before executing CDP method ${method}`);
        }
        return;
      }

      let command: Promise<unknown>;
      try {
        isCommandDispatched = true;
        command = wc.debugger.sendCommand(method, params);
      } catch (err) {
        resolveQueueDrain();
        throw err;
      }
      command.finally(() => {
        isCommandSettled = true;
        if (this.cdpDrainingTargets.get(wcId)?.token === commandToken) {
          this.clearCdpDrainTimer(wcId);
          this.cdpDrainingTargets.delete(wcId);
        }
        resolveQueueDrain();
      }).catch(() => {});
      return command;
    });

    return Promise.race([
      nextPromise,
      timeoutPromise,
      interruptPromise,
    ]).finally(() => {
      clearTimeout(timer);
      stopDialogWatch();
    }) as Promise<T>;
  }

  /**
   * Dispatches an ordered batch of CDP commands in one FIFO queue slot without awaiting
   * each intermediate ack before enqueueing the next into Chromium's debugger pipe.
   * Used by trusted click to pipeline `mouseMoved` + `mousePressed` so Blink's
   * MainThreadEventQueue flushes rAF-aligned `mouseMoved` immediately on hidden tabs
   * instead of stalling on a 1 Hz BeginMainFrame.
   */
  public async sendCdpCommandBatch(
    wc: Electron.WebContents,
    commands: ReadonlyArray<{ method: string; params?: Record<string, unknown> }>,
    timeoutMs = 10_000,
    options?: CdpCommandBatchOptions
  ): Promise<unknown[]> {
    if (commands.length === 0) return [];
    if (commands.length === 1) {
      const only = commands[0]!;
      return [await this.sendCdpCommand(wc, only.method, only.params ?? {}, timeoutMs)];
    }
    try { options?.onBatchStart?.(); } catch {}
    const batchLabel = commands.map((c) => c.method).join('+');
    if (isWebContentsDestroyed(wc) || this.isUninspectableWebContents(wc)) {
      throw new Error(`WebContents is destroyed or unavailable for CDP batch ${batchLabel}`);
    }
    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) {
      throw new Error(`WebContents is destroyed or unavailable for CDP batch ${batchLabel}`);
    }
    const openDialog = this.jsDialogs.get(wcId);
    if (openDialog) throw dialogOpenError(openDialog);
    if (this.cdpDrainingTargets.has(wcId)) {
      timeoutMs -= await this.waitForShortDrain(wc, wcId, timeoutMs);
      if (timeoutMs <= 0) throw new CaptureError('CAPTURE_TIMEOUT', `Timed out waiting for CDP admission: ${batchLabel}`);
    }
    const draining = this.cdpDrainingTargets.get(wcId);
    if (draining) {
      const admittedAt = Date.now();
      const drainTtl = this.ctx.cdpDrainSelfCleanMs ?? CDP_DRAIN_SELF_CLEAN_MS;
      const expired = drainIsExpired(draining, admittedAt) || (draining.startedAt !== undefined && admittedAt - draining.startedAt >= drainTtl);
      if (expired) {
        this.cleanupCdpTarget(wcId);
        try { if (!isWebContentsDestroyed(wc) && wc.debugger.isAttached()) wc.debugger.detach(); } catch {}
      } else {
        const details = buildDrainRefusalDetails(draining, admittedAt, { wcId, refusedMethod: batchLabel });
        throw new CaptureError(
          'TARGET_BUSY_DRAINING',
          `TARGET_BUSY_DRAINING: Cannot admit CDP command ${batchLabel}; target ${wcId} is draining timed-out command ${draining.method} (retry in ${details.retryAfterMs} ms)`,
          { ...details }
        );
      }
    }
    if (!this.cdpAttachedWebContents.has(wcId)) {
      if (!wc.debugger.isAttached()) {
        try {
          wc.debugger.attach('1.3');
          this.cdpAttachedByHost.add(wcId);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('Already attached')) throw err;
        }
      }
      this.cdpAttachedWebContents.add(wcId);
      this.cdpWebContentsRefs.set(wcId, wc);
      const onDetach = () => { this.cleanupCdpTarget(wcId); };
      const onNavigate = () => {
        if (isWebContentsDestroyed(wc)) return;
        this.isolatedContextIds.delete(wcId);
        this.stylesheetUrls.delete(wcId);
        this.nativeRasterPoisoned.delete(wcId);
        this.nativeRasterInFlight.delete(wcId);
      };
      const onMessage = (_event: Electron.Event, method: string, params: Record<string, unknown>) => {
        if (isWebContentsDestroyed(wc) || method !== 'CSS.styleSheetAdded') return;
        const header = params?.header;
        if (!header || typeof header !== 'object') return;
        const typedHeader = header as { styleSheetId?: unknown; sourceURL?: unknown };
        if (typeof typedHeader.styleSheetId !== 'string' || typeof typedHeader.sourceURL !== 'string' || !typedHeader.sourceURL) return;
        const urls = this.stylesheetUrls.get(wcId) || new Map<string, string>();
        urls.set(typedHeader.styleSheetId, typedHeader.sourceURL);
        this.stylesheetUrls.set(wcId, urls);
      };
      wc.debugger.once('detach', onDetach);
      if (typeof wc.debugger.on === 'function') wc.debugger.on('message', onMessage);
      if (typeof wc.on === 'function') wc.on('did-navigate', onNavigate);
      this.cdpListeners.set(wcId, { onDetach, onNavigate, onMessage });
    }
    const boundedTimeoutMs = Math.min(30_000, Math.max(1, timeoutMs));
    let isCallerTimedOut = false;
    let isCallerInterrupted = false;
    let isCommandDispatched = false;
    let isCommandSettled = false;
    const commandToken = Symbol(batchLabel);
    const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      isCallerTimedOut = true;
      if (isCommandDispatched && !isCommandSettled) {
        this.markCdpDraining(wc, wcId, batchLabel, commandToken);
      }
      rejectTimeout(new Error(`CDP command ${batchLabel} timed out after ${boundedTimeoutMs}ms`));
    }, boundedTimeoutMs);
    const { promise: interruptPromise, reject: rejectInterrupt } = Promise.withResolvers<never>();
    interruptPromise.catch(() => {});
    const stopDialogWatch = this.jsDialogs.onOpened(wcId, (dialog) => {
      isCallerInterrupted = true;
      rejectInterrupt(dialogOpenError(dialog));
      if (!isCommandDispatched) return;
      void this.jsDialogs.waitClosed(wcId, FROZEN_COMMAND_DIALOG_WAIT_MS).then((closed) => {
        if (!closed) return;
        setTimeout(() => {
          if (!isCommandSettled && !isWebContentsDestroyed(wc) && !this.cdpDrainingTargets.has(wcId)) {
            this.markCdpDraining(wc, wcId, batchLabel, commandToken);
          }
        }, FROZEN_COMMAND_SETTLE_GRACE_MS).unref?.();
      });
    });
    const currentQueue = this.cdpQueues.get(wcId) || Promise.resolve();
    const { promise: queueDrainPromise, resolve: resolveQueueDrain } = Promise.withResolvers<void>();
    queueDrainPromise.finally(() => {
      if (this.cdpQueues.get(wcId) === queueDrainPromise) this.cdpQueues.delete(wcId);
    });
    this.cdpQueues.set(wcId, queueDrainPromise);

    const nextPromise = currentQueue.catch(() => {}).then(async () => {
      if (isCallerTimedOut || isCallerInterrupted || isWebContentsDestroyed(wc)) {
        resolveQueueDrain();
        if (isWebContentsDestroyed(wc)) {
          throw new Error(`WebContents destroyed before executing CDP batch ${batchLabel}`);
        }
        return [];
      }
      const pending: Array<Promise<unknown>> = [];
      try {
        isCommandDispatched = true;
        for (let i = 0; i < commands.length; i++) {
          const cmd = commands[i]!;
          try { options?.onCommandDispatched?.(i, cmd); } catch {}
          const p = wc.debugger.sendCommand(cmd.method, cmd.params ?? {});
          p.then(
            () => { try { options?.onCommandResolved?.(i, cmd); } catch {} },
            () => {}
          );
          pending.push(p);
        }
      } catch (err) {
        if (pending.length === 0) {
          resolveQueueDrain();
        } else {
          void Promise.allSettled(pending).finally(() => {
            isCommandSettled = true;
            if (this.cdpDrainingTargets.get(wcId)?.token === commandToken) {
              this.clearCdpDrainTimer(wcId);
              this.cdpDrainingTargets.delete(wcId);
            }
            resolveQueueDrain();
          });
        }
        throw err;
      }
      void Promise.allSettled(pending).finally(() => {
        isCommandSettled = true;
        if (this.cdpDrainingTargets.get(wcId)?.token === commandToken) {
          this.clearCdpDrainTimer(wcId);
          this.cdpDrainingTargets.delete(wcId);
        }
        resolveQueueDrain();
      });
      return Promise.all(pending);
    });

    return Promise.race([
      nextPromise,
      timeoutPromise,
      interruptPromise,
    ]).finally(() => {
      clearTimeout(timer);
      stopDialogWatch();
    }) as Promise<unknown[]>;
  }

  /**
   * Drops every per-WebContents transport registration: attachment bookkeeping,
   * CDP queue/draining state, cached stylesheet + isolated-world maps, and the
   * debugger/did-navigate listeners. Idempotent; the next sendCdpCommand
   * re-attaches lazily.
   */
  private clearCdpDrainTimer(wcId: number): void {
    const existing = this.cdpDrainTimers.get(wcId);
    if (existing) {
      clearTimeout(existing);
      this.cdpDrainTimers.delete(wcId);
    }
  }

  private markCdpDraining(wc: Electron.WebContents, wcId: number, method: string, token: symbol): void {
    this.clearCdpDrainTimer(wcId);
    this.cdpDrainingTargets.set(wcId, { method, token, startedAt: Date.now() });
    const delayMs = Math.max(10, (this.ctx.cdpDrainSelfCleanMs ?? CDP_DRAIN_SELF_CLEAN_MS) + 10);
    const cleanupTimer = setTimeout(() => {
      if (this.cdpDrainTimers.get(wcId) === cleanupTimer) {
        this.cdpDrainTimers.delete(wcId);
      }
      if (this.cdpDrainingTargets.get(wcId)?.token !== token) return;
      this.cleanupCdpTarget(wcId);
      try {
        if (!isWebContentsDestroyed(wc) && wc.debugger.isAttached()) {
          wc.debugger.detach();
        }
      } catch {}
    }, delayMs);
    cleanupTimer.unref?.();
    this.cdpDrainTimers.set(wcId, cleanupTimer);
  }

  private cleanupCdpTarget(wcId: number): void {
    const wc = this.cdpWebContentsRefs.get(wcId);
    this.clearCdpDrainTimer(wcId);
    this.cdpAttachedWebContents.delete(wcId);
    this.cdpAttachedByHost.delete(wcId);
    this.cdpPageEnabledWebContents.delete(wcId);
    this.cdpWebContentsRefs.delete(wcId);
    this.cdpQueues.delete(wcId);
    this.cdpDrainingTargets.delete(wcId);
    this.stylesheetUrls.delete(wcId);
    this.isolatedContextIds.delete(wcId);
    this.nativeRasterPoisoned.delete(wcId);
    this.nativeRasterInFlight.delete(wcId);
    this.paintingHostStickyUntil.delete(wcId);
    // The stub registration and URL blocklist live in the CDP session, so a
    // detached target loses them with the session; keeping the bookkeeping would
    // make a later isolation look active while nothing is applied.
    this.trackerIsolation.delete(wcId);
    const listeners = this.cdpListeners.get(wcId);
    if (listeners && wc && !isWebContentsDestroyed(wc)) {
      if (listeners.onNavigate && typeof wc.removeListener === 'function') {
        try { wc.removeListener('did-navigate', listeners.onNavigate); } catch {}
      }
      try {
        const dbg = wc.debugger;
        if (listeners.onDetach && dbg && typeof dbg.removeListener === 'function') {
          dbg.removeListener('detach', listeners.onDetach);
        }
        if (listeners.onMessage && dbg && typeof dbg.removeListener === 'function') {
          dbg.removeListener('message', listeners.onMessage);
        }
      } catch {}
    }
    this.cdpListeners.delete(wcId);
  }

  private isTimeoutCaptureError(err: unknown): boolean {
    if (err instanceof CaptureError) return err.code === 'CAPTURE_TIMEOUT';
    const message = err instanceof Error ? err.message : String(err);
    return /timed out after \d+ms/i.test(message);
  }

  /**
   * Immediately tear down a wedged CDP transport after an early first-attempt timeout so a bounded
   * recovery attempt can re-attach cleanly without sitting behind a 5s draining quarantine.
   */
  private resetHungCdpTransport(wc: Electron.WebContents): void {
    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) return;
    this.cleanupCdpTarget(wcId);
    try {
      if (!isWebContentsDestroyed(wc) && wc.debugger && typeof wc.debugger.isAttached === 'function' && wc.debugger.isAttached() && typeof wc.debugger.detach === 'function') {
        wc.debugger.detach();
      }
    } catch {}
  }

  /**
   * Enable the CDP `Page` domain once per active debugger attachment; detach and hung-transport
   * resets clear `cdpPageEnabledWebContents` so re-attaching re-enables cleanly.
   */
  private async ensureCdpPageEnabled(wc: Electron.WebContents, timeoutMs?: number): Promise<void> {
    if (isWebContentsDestroyed(wc)) return;
    const wcId = safeWebContentsId(wc);
    if (wcId !== undefined) {
      let debuggerDetached = false;
      try {
        debuggerDetached = Boolean(
          this.cdpAttachedWebContents.has(wcId) &&
          wc.debugger &&
          typeof wc.debugger.isAttached === 'function' &&
          !wc.debugger.isAttached()
        );
      } catch {
        debuggerDetached = true;
      }
      if (debuggerDetached) {
        this.cleanupCdpTarget(wcId);
      }
      if (this.cdpPageEnabledWebContents.has(wcId)) return;
    }
    await this.sendCdpCommand(wc, 'Page.enable', {}, timeoutMs);
    if (wcId !== undefined && !isWebContentsDestroyed(wc) && !this.cdpDrainingTargets.has(wcId)) {
      this.cdpPageEnabledWebContents.add(wcId);
    }
  }

  /**
   * Attach the debugger and enable the Page domain on a tab's WebContents as soon as it exists, so
   * a JavaScript dialog the page opens later is reported (`Page.javascriptDialogOpening`) and can be
   * answered over CDP. Page has to be on BEFORE the dialog appears: enabling it while one shows
   * hangs, and `Page.handleJavaScriptDialog` then answers "No dialog is showing". Every detach
   * re-arms. `Page.enable` goes straight to the debugger, never through the per-target queue, which
   * an input command frozen by a dialog may be holding.
   */
  public armJsDialogs(wc: Electron.WebContents): void {
    if (this.jsDialogsDisposed || isWebContentsDestroyed(wc)) return;
    if (this.isUninspectableWebContents(wc)) return;
    let dbg: Electron.Debugger | undefined;
    let wcId: number | undefined;
    try {
      dbg = wc.debugger;
      wcId = safeWebContentsId(wc);
    } catch {
      return;
    }
    if (
      wcId === undefined ||
      !dbg ||
      typeof dbg.on !== 'function' ||
      typeof dbg.sendCommand !== 'function' ||
      typeof dbg.isAttached !== 'function' ||
      typeof dbg.attach !== 'function'
    ) {
      return;
    }
    const armedWcId = wcId;
    if (!this.jsDialogArmed.has(armedWcId)) {
      this.jsDialogArmed.add(armedWcId);
      dbg.on('message', (_event: Electron.Event, method: string, params: Record<string, unknown>) => {
        this.jsDialogs.handleCdpMessage(armedWcId, method, params);
        if (method === 'Page.javascriptDialogOpening' && !this.jsDialogsDisposed && !isWebContentsDestroyed(wc)) {
          this.recordJsDialogBoxContext(wc);
        }
      });
      // A detach ends the debugger session, never the page's dialog: the page stays parked in it, and
      // re-enabling Page under a dialog cannot report it, so forgetting the record here left a parked
      // tab with nothing able to answer it — every later command waited out its own bound and the
      // dialog capability reported none. The record is kept and the answer path asks the page itself.
      // A committed navigation and a gone renderer clear it below.
      dbg.on('detach', () => {
        setImmediate(() => {
          if (this.jsDialogsDisposed) return;
          if (isWebContentsDestroyed(wc)) {
            this.jsDialogArmed.delete(armedWcId);
            this.jsDialogs.forget(armedWcId);
            return;
          }
          try {
            if (!this.isUninspectableWebContents(wc)) this.armJsDialogs(wc);
          } catch {}
        });
      });
      if (typeof wc.on === 'function') {
        // A committed main-frame document is one the dialog no longer belongs to: a page parked in a
        // dialog cannot navigate, so this is proof the dialog was answered.
        wc.on('did-navigate', () => this.jsDialogs.markClosed(armedWcId));
        wc.on('render-process-gone', () => this.jsDialogs.markClosed(armedWcId));
        wc.once('destroyed', () => {
          this.jsDialogArmed.delete(armedWcId);
          this.jsDialogs.forget(armedWcId);
        });
      }
    }
    let attached = false;
    try {
      if (isWebContentsDestroyed(wc)) return;
      attached = dbg.isAttached();
    } catch {
      return;
    }
    if (!attached) {
      try {
        dbg.attach('1.3');
        this.cdpAttachedByHost.add(armedWcId);
        this.cdpWebContentsRefs.set(armedWcId, wc);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('Already attached')) {
          console.warn(`[TabDevToolsHost] dialog tracking could not attach to WebContents ${armedWcId}: ${msg}`);
          return;
        }
      }
    }
    try {
      if (!isWebContentsDestroyed(wc)) {
        Promise.resolve(dbg.sendCommand('Page.enable')).catch(() => {});
      }
    } catch {}
  }

  /**
   * The WebContents of one tab a dialog can park, the pane the caller asked for first, and each with
   * the pane it belongs to. `getTabWebContents` answers the tab's current pane views; a pane view the
   * record still holds while the host no longer answers it for that pane (a split pane switched off
   * with its page live) is still a WebContents of this tab that a dialog parks, so the record is
   * consulted as well. Every caller that asks about a dialog resolves its target here, so a refusal
   * and an answer can never look at different WebContents.
   */
  private jsDialogTargets(tabId: string, preferredPane?: SplitPaneId): Array<{ wc: Electron.WebContents; paneId: SplitPaneId }> {
    const targets: Array<{ wc: Electron.WebContents; paneId: SplitPaneId }> = [];
    const push = (wc: Electron.WebContents | null | undefined, pane: SplitPaneId): void => {
      if (!wc || wc.isDestroyed() || targets.some((target) => target.wc === wc)) return;
      targets.push({ wc, paneId: pane });
    };
    const record = this.ctx.getTabRecord(tabId);
    if (record?.state.hibernated === true) return targets;
    const first: SplitPaneId = preferredPane ?? (record?.focusedPane === 'mobile' ? 'mobile' : 'desktop');
    push(this.ctx.getTabWebContents(tabId, first), first);
    push(this.ctx.getTabWebContents(tabId, first === 'mobile' ? 'desktop' : 'mobile'), first === 'mobile' ? 'desktop' : 'mobile');
    push(record?.view?.webContents, 'desktop');
    push(record?.mobileView?.webContents, 'mobile');
    return targets;
  }

  /**
   * The open JavaScript dialog of a tab: the pane the caller named or the focused one first, then the
   * tab's other WebContents (see {@link jsDialogTargets}). The tracker is the one record both the
   * refusal paths and the answer path read.
   */
  public findOpenJsDialog(tabId: string, paneId?: SplitPaneId): { wc: Electron.WebContents; paneId: SplitPaneId; dialog: OpenJsDialog } | undefined {
    for (const target of this.jsDialogTargets(tabId, paneId)) {
      const targetWcId = safeWebContentsId(target.wc);
      if (targetWcId === undefined) continue;
      const dialog = this.jsDialogs.get(targetWcId);
      if (dialog) return { wc: target.wc, paneId: target.paneId, dialog };
    }
    return undefined;
  }

  /**
   * Record, as a dialog opens, the window that will own its native box and the boxes already on
   * screen. Electron draws the box a few hundred ms after this event, so the box this dialog gets
   * is one that appears afterwards; boxes already on screen belong to other dialogs. Only Electron
   * on Windows draws such boxes; elsewhere nothing is recorded and no box is ever closed.
   */
  private recordJsDialogBoxContext(wc: Electron.WebContents): void {
    if (process.platform !== 'win32' || !process.versions.electron) return;
    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) return;
    const dialog = this.jsDialogs.get(wcId);
    if (!dialog) return;
    const title = jsDialogBoxTitle();
    const owner = jsDialogBoxOwner(wc);
    this.jsDialogBoxContexts.set(dialog, {
      owner,
      existingOwned: new Set(owner === undefined ? [] : listOwnedMessageBoxes(owner, title)),
      existingUnowned: new Set(listOwnedMessageBoxes(0n, title)),
    });
  }

  /**
   * Answer the tab's open JavaScript dialog over CDP, then close the native box Electron leaves on
   * screen when it is provably this dialog's. `Page.handleJavaScriptDialog` goes straight to the
   * debugger: the per-target queue is held by whatever command the dialog froze, and that command
   * settles only once this answer lands.
   *
   * Electron shows its box a few hundred ms after the page opens the dialog, and an answer that lands
   * before the box shows leaves it on screen for good. So the answer waits, at most
   * NATIVE_BOX_SHOW_WAIT_MS from the dialog's opening, for a box to show first.
   *
   * A box is closed only when all hold: the tab reported `Page.javascriptDialogClosed`; the box
   * appeared after the dialog opened and is the only such box; and no other dialog that could own
   * it is open. A box owned by the tab's window is checked against the other dialogs of that
   * window. An unowned box (Electron draws one for a tab in no window, and for a second box over a
   * window that already shows one) is checked against the open dialogs of every window. Closing
   * another dialog's box would answer that dialog natively.
   *
   * The page, not the record, decides whether a dialog is still there: `Page.handleJavaScriptDialog`
   * answers one or reports that none is showing. A page that answers "none" holds no dialog, so the
   * record was stale; it is cleared and the result says the tab is free again, instead of a refusal
   * that no later answer could ever satisfy.
   */
  public async answerJsDialog(tabId: string, paneId: SplitPaneId | undefined, accept: boolean): Promise<JsDialogAnswer> {
    const open = this.findOpenJsDialog(tabId, paneId);
    if (!open) {
      const unreported = await this.answerUnreportedJsDialog(tabId, paneId, accept);
      if (unreported) return unreported;
      // A refusal is raised against the tab a session is bound to, which is not always the tab the
      // call names; the tabs that really are parked are named so the caller answers one of those
      // instead of retrying a tab that has nothing. Read from the records, never through
      // `getTabWebContents`, which wakes a hibernated tab as a side effect of asking.
      const parked: Array<{ tabId: string; paneId: SplitPaneId; dialog: JsDialogDescription }> = [];
      for (const [id, record] of this.ctx.getAllTabs()) {
        if (id === tabId) continue;
        const panes: Array<[SplitPaneId, Electron.WebContents | undefined]> = [['desktop', record.view?.webContents], ['mobile', record.mobileView?.webContents]];
        for (const [pane, wc] of panes) {
          const parkedWcId = safeWebContentsId(wc);
          const dialog = parkedWcId !== undefined ? this.jsDialogs.get(parkedWcId) : undefined;
          if (!dialog) continue;
          parked.push({ tabId: id, paneId: pane, dialog: describeJsDialog(dialog) });
          break;
        }
      }
      throw new CapabilityError(
        'NO_DIALOG_OPEN',
        `Tab ${tabId} has no open JavaScript dialog to answer.` + (parked.length > 0 ? ` Open dialogs are on: ${parked.map((entry) => entry.tabId).join(', ')}.` : ''),
        { tabId, ...(paneId ? { paneId } : {}), ...(parked.length > 0 ? { openDialogs: parked } : {}) }
      );
    }
    const { wc, dialog } = open;
    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) {
      throw new CapabilityError('NO_DIALOG_OPEN', `Tab ${tabId} no longer shows the dialog; its WebContents was destroyed.`, { tabId, dialog: describeJsDialog(dialog) });
    }
    const boxContext = this.jsDialogBoxContexts.get(dialog);
    const boxTitle = jsDialogBoxTitle();
    const freshOwned = (): bigint[] => (boxContext?.owner === undefined
      ? []
      : listOwnedMessageBoxes(boxContext.owner, boxTitle).filter((hwnd) => !boxContext.existingOwned.has(hwnd)));
    const freshUnowned = (): bigint[] => (boxContext
      ? listOwnedMessageBoxes(0n, boxTitle).filter((hwnd) => !boxContext.existingUnowned.has(hwnd))
      : []);
    let ownedBefore = freshOwned();
    let unownedBefore = freshUnowned();
    if (boxContext) {
      const showDeadline = dialog.openedAt + NATIVE_BOX_SHOW_WAIT_MS;
      while (ownedBefore.length === 0 && unownedBefore.length === 0 && Date.now() < showDeadline && !isWebContentsDestroyed(wc) && this.jsDialogs.get(wcId) === dialog) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        ownedBefore = freshOwned();
        unownedBefore = freshUnowned();
      }
    }
    if (isWebContentsDestroyed(wc) || this.jsDialogs.get(wcId) !== dialog) {
      throw new CapabilityError('NO_DIALOG_OPEN', `Tab ${tabId} no longer shows the dialog; it was answered elsewhere.`, { tabId, dialog: describeJsDialog(dialog) });
    }
    // The other open dialogs that could own one of the fresh boxes.
    const windowRivals = boxContext?.owner === undefined
      ? 0
      : this.jsDialogs.entries().filter(([id, other]) => id !== wcId && this.jsDialogBoxContexts.get(other)?.owner === boxContext.owner).length;
    let appRivals = -1;
    for (const tracker of liveJsDialogTrackers) appRivals += tracker.entries().length;
    const params: Record<string, unknown> = { accept };

    const { promise: deadline, reject: expire } = Promise.withResolvers<never>();
    const deadlineTimer = setTimeout(() => expire(new CapabilityError('EXECUTION_ERROR', 'Page.handleJavaScriptDialog did not answer within 5000ms', { tabId })), 5_000);
    try {
      await Promise.race([wc.debugger.sendCommand('Page.handleJavaScriptDialog', params), deadline]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/No dialog is showing/i.test(msg)) {
        // The page holds no dialog: the record outlived it (answered natively, or by the page going
        // away) and is the only thing keeping the tab refused. Clearing it is what frees the tab.
        if (!this.jsDialogs.markClosedIf(wcId, dialog)) {
          throw new CapabilityError('NO_DIALOG_OPEN', `Tab ${tabId} no longer shows the dialog; it was answered elsewhere.`, { tabId, dialog: describeJsDialog(dialog) });
        }
        return { tabId, open: false, paneId: open.paneId, dialog: describeJsDialog(dialog), stale: true };
      }
      throw err;
    } finally {
      clearTimeout(deadlineTimer);
    }

    const closedEventSeen = await this.jsDialogs.waitClosed(wcId, 1_000);
    // The CDP answer succeeded, so the page holds its answer whether or not the event arrived.
    if (!closedEventSeen) this.jsDialogs.markClosed(wcId);

    let nativeBox: JsDialogAnswered['nativeBox'];
    if (!boxContext) {
      nativeBox = { closed: false, reason: 'UNSUPPORTED_PLATFORM' };
    } else if (!closedEventSeen) {
      nativeBox = { closed: false, reason: 'CLOSE_EVENT_MISSING' };
    } else {
      const owned = ownedBefore.length > 0 && boxContext.owner !== undefined;
      const candidates = owned ? ownedBefore : unownedBefore;
      const rivals = owned ? windowRivals : appRivals;
      const boxesAfter = new Set(listOwnedMessageBoxes(owned ? boxContext.owner! : 0n, boxTitle));
      const stale = candidates.filter((hwnd) => boxesAfter.has(hwnd));
      if (stale.length === 0) {
        nativeBox = { closed: false, reason: 'NONE_LEFT', candidates: 0 };
      } else if (stale.length === 1 && rivals === 0) {
        nativeBox = postClose(stale[0]!) ? { closed: true } : { closed: false, reason: 'CLOSE_FAILED' };
      } else {
        nativeBox = { closed: false, reason: 'AMBIGUOUS', candidates: Math.max(stale.length, rivals + 1) };
      }
    }
    return { tabId, open: true, paneId: open.paneId, action: accept ? 'accept' : 'dismiss', dialog: describeJsDialog(dialog), closedEventSeen, nativeBox };
  }

  /**
   * Answer a dialog no record knows. A page can hold one the Page domain never saw open (it appeared
   * before enabling succeeded) or one whose record a lost session never reported, and it parks the
   * page just the same. `Page.handleJavaScriptDialog` is the only authority on whether a dialog
   * shows, and asking it answers the dialog — the answer carries no description because the page
   * never reported one.
   *
   * A WebContents whose debugger is not attached is skipped: without a session there is nothing to
   * ask, and attaching now cannot report a dialog that opened earlier.
   */
  private async answerUnreportedJsDialog(tabId: string, paneId: SplitPaneId | undefined, accept: boolean): Promise<JsDialogAnswered | undefined> {
    for (const target of this.jsDialogTargets(tabId, paneId)) {
      const targetWcId = safeWebContentsId(target.wc);
      if (targetWcId === undefined) continue;
      let dbg: Electron.Debugger | undefined;
      try {
        dbg = target.wc.debugger;
      } catch {
        continue;
      }
      if (this.jsDialogs.get(targetWcId) || !dbg || typeof dbg.sendCommand !== 'function') continue;
      try {
        if (typeof dbg.isAttached === 'function' && !dbg.isAttached()) continue;
      } catch {
        continue;
      }
      const { promise: deadline, reject: expire } = Promise.withResolvers<never>();
      const deadlineTimer = setTimeout(() => expire(new CapabilityError('EXECUTION_ERROR', 'Page.handleJavaScriptDialog did not answer within 5000ms', { tabId })), 5_000);
      try {
        await Promise.race([dbg.sendCommand('Page.handleJavaScriptDialog', { accept }), deadline]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/No dialog is showing/i.test(msg)) continue;
        throw err;
      } finally {
        clearTimeout(deadlineTimer);
      }
      return { tabId, open: true, paneId: target.paneId, action: accept ? 'accept' : 'dismiss', untracked: true, closedEventSeen: false, nativeBox: { closed: false, reason: 'CLOSE_EVENT_MISSING' } };
    }
    return undefined;
  }

  /**
   * Apply ephemeral tracker isolation to a target: install the vendor stubs so
   * a blocked script does not leave a `ReferenceError` behind, register the same
   * stubs for every future document in this target, and block third-party
   * measurement endpoints.
   *
   * The stub script is registered BEFORE navigation on purpose. Registering it
   * after the document loads only helps the next page, and the page currently
   * throwing `fbq is not defined` is the one under test.
   *
   * Everything here is per-target state with an explicit teardown; nothing is
   * applied browser-wide, because blocking these origins breaks Google OAuth,
   * Cloudflare Turnstile and the platform admin bar for every other tab.
   */
  public async beginTrackerIsolation(
    tabId?: string,
    paneId?: SplitPaneId
  ): Promise<TrackerIsolationReceipt> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    const wc = this.ctx.getTabWebContents(targetId, paneId || target?.focusedPane);
    if (!wc || wc.isDestroyed()) {
      return {
        active: false,
        stubsInstalled: [],
        blockedPatterns: [],
        preDocumentScriptIdentifier: null,
        degradedReason: `WebContents unavailable for tab '${targetId}'`,
      };
    }

    const wcId = wc.id;
    const existing = this.trackerIsolation.get(wcId);
    if (existing && existing.stubIdentifier && !existing.releasePending) {
      return {
        active: true,
        stubsInstalled: [...existing.stubsInstalled],
        blockedPatterns: [...existing.blockedPatterns],
        preDocumentScriptIdentifier: existing.stubIdentifier,
      };
    }
    if (existing) {
      // Either half of the previous release may be outstanding: no registration
      // (the stub half came off, the blocklist did not) or a registration with
      // the blocklist already lifted. Both are entry states that must not be
      // reported as an installed window — the first would send QA into a reload
      // that blocks vendor tags with no stub, the second would claim blocking
      // that is no longer applied — so the outstanding half is retried here and
      // a failure refuses to build a window on top of it.
      const retry = await this.rollbackTrackerIsolation(wc, existing.stubIdentifier);
      if (retry.stubRemoved) existing.stubIdentifier = null;
      if (retry.reason) {
        existing.releasePending = true;
        return {
          active: false,
          stubsInstalled: [...existing.stubsInstalled],
          blockedPatterns: [...existing.blockedPatterns],
          preDocumentScriptIdentifier: existing.stubIdentifier,
          degradedReason: `Previous window was not fully released (${retry.reason}); refusing to report it as installed`,
        };
      }
      this.trackerIsolation.delete(wcId);
    }

    const receipt: TrackerIsolationReceipt = {
      active: false,
      stubsInstalled: [],
      blockedPatterns: [...TRACKER_BLOCK_PATTERNS],
      preDocumentScriptIdentifier: null,
    };

    try {
      await this.sendCdpCommand(wc, 'Page.enable', {});
      await this.sendCdpCommand(wc, 'Network.enable', {
        maxTotalBufferSize: 0,
        maxResourceBufferSize: 0,
        maxPostDataSize: 0,
      });
    } catch (err: unknown) {
      receipt.degradedReason = `CDP domain enable failed: ${err instanceof Error ? err.message : String(err)}`;
      return receipt;
    }

    try {
      const registered = await this.sendCdpCommand<{ identifier?: string }>(wc, 'Page.addScriptToEvaluateOnNewDocument', {
        source: buildTrackerStubScript(),
      });
      receipt.preDocumentScriptIdentifier = typeof registered?.identifier === 'string' && registered.identifier.length > 0
        ? registered.identifier
        : null;
    } catch (err: unknown) {
      receipt.degradedReason = `Pre-document stub registration failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    if (!receipt.preDocumentScriptIdentifier) {
      // Fail closed. The live-document injection below covers only the page that
      // is already loaded, so blocking vendor origins without a pre-document
      // registration would leave the *next* document — the reload QA is about to
      // perform — with blocked tag scripts and no stubs, turning a benign
      // `fbq()` no-op into a ReferenceError on the page under test. That is
      // strictly worse than the condition isolation exists to relieve, so
      // nothing is blocked unless both halves can be installed.
      await wc.executeJavaScript(buildTrackerStubTeardownScript()).catch(() => undefined);
      receipt.degradedReason = receipt.degradedReason || 'Pre-document stub registration returned no identifier';
      return receipt;
    }

    // Existing document: the pre-document script cannot reach a page that is
    // already loaded, and that is exactly the document a QA probe inspects.
    try {
      const installed: unknown = await wc.executeJavaScript(buildTrackerStubScript());
      if (installed && typeof installed === 'object' && 'installed' in installed && Array.isArray(installed.installed)) {
        const names: unknown[] = installed.installed;
        receipt.stubsInstalled = names.filter((name): name is string => typeof name === 'string');
      }
    } catch (err: unknown) {
      receipt.degradedReason = receipt.degradedReason
        ? `${receipt.degradedReason}; live-document stub injection failed: ${err instanceof Error ? err.message : String(err)}`
        : `Live-document stub injection failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    try {
      await this.sendCdpCommand(wc, 'Network.setBlockedURLs', { urls: [...TRACKER_BLOCK_PATTERNS] });
    } catch (err: unknown) {
      // Nothing was recorded in the map yet, so this rollback is the only undo
      // that will ever run for the registration installed above.
      await this.rollbackTrackerIsolation(wc, receipt.preDocumentScriptIdentifier);
      receipt.preDocumentScriptIdentifier = null;
      receipt.blockedPatterns = [];
      receipt.degradedReason = `Network.setBlockedURLs failed: ${err instanceof Error ? err.message : String(err)}`;
      return receipt;
    }

    this.trackerIsolation.set(wcId, {
      stubIdentifier: receipt.preDocumentScriptIdentifier,
      blockedPatterns: [...TRACKER_BLOCK_PATTERNS],
      stubsInstalled: [...receipt.stubsInstalled],
      releasePending: false,
    });
    receipt.active = true;
    return receipt;
  }

  /**
   * Release tracker isolation: remove the pre-document stub registration and
   * lift the URL blocklist so the next navigation loads the real vendors.
   *
   * The stubs already installed in a live document are deliberately left in
   * place. That document loaded while its vendor script was blocked, so those
   * stubs are the only implementations of `fbq`/`gtag` it will ever see —
   * deleting them would turn the benign no-op into the very `ReferenceError`
   * this feature exists to prevent, at the moment QA ends. Dropping the
   * registration is what stops the stubs reaching any later document.
   */
  public async endTrackerIsolation(tabId?: string, paneId?: SplitPaneId): Promise<{ released: boolean; reason?: string }> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    const wc = this.ctx.getTabWebContents(targetId, paneId || target?.focusedPane);
    if (!wc || wc.isDestroyed()) {
      return { released: false, reason: `WebContents unavailable for tab '${targetId}'` };
    }

    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) {
      return { released: false, reason: `WebContents unavailable for tab '${targetId}'` };
    }

    const state = this.trackerIsolation.get(wcId);
    if (!state) {
      return { released: false, reason: `Tracker isolation was not active for tab '${targetId}'` };
    }

    const outcome = await this.rollbackTrackerIsolation(wc, state.stubIdentifier);
    if (outcome.stubRemoved) {
      // The registration is gone; a retry must not try to remove it again, or
      // Chromium's "Script not found" would make the release permanently
      // unreleasable over an id that no longer exists.
      state.stubIdentifier = null;
    }
    if (outcome.reason) {
      // The entry is the only record of what still needs undoing. Dropping it on
      // a failed rollback would leave the blocklist applied to the user's tab
      // with no way to retry, detect or even describe the leak, so it survives
      // until the release actually succeeds — flagged, because the halves fail
      // independently and the surviving fields alone cannot say that a release
      // is outstanding.
      state.releasePending = true;
      return { released: false, reason: outcome.reason };
    }
    this.trackerIsolation.delete(wcId);
    return { released: true };
  }

  /** True while the target still has a stub registration or URL block applied. */
  public isTrackerIsolationActive(tabId?: string, paneId?: SplitPaneId): boolean {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (target?.state?.hibernated === true) return false;
    const wc = this.ctx.getTabWebContents(targetId, paneId || target?.focusedPane);
    if (!wc || wc.isDestroyed()) return false;
    return this.trackerIsolation.has(wc.id);
  }

  /**
   * Undo what the window applied, and report which half completed.
   *
   * The two halves fail independently, so the caller has to know which one is
   * already done: re-removing a registration that is already gone fails with
   * "Script not found" in Chromium, which would leave a retried release stuck
   * forever on an error that describes no real leak. `stubRemoved` is what lets
   * the retained entry describe only the work that is still outstanding.
   */
  private async rollbackTrackerIsolation(
    wc: Electron.WebContents,
    stubIdentifier: string | null
  ): Promise<{ stubRemoved: boolean; reason?: string }> {
    const failures: string[] = [];
    let stubRemoved = false;
    if (stubIdentifier) {
      try {
        await this.sendCdpCommand(wc, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: stubIdentifier });
        stubRemoved = true;
      } catch (err: unknown) {
        failures.push(`removeScriptToEvaluateOnNewDocument failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      await this.sendCdpCommand(wc, 'Network.setBlockedURLs', { urls: [] });
    } catch (err: unknown) {
      failures.push(`clearing Network.setBlockedURLs failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return failures.length > 0 ? { stubRemoved, reason: failures.join('; ') } : { stubRemoved };
  }

  private isWebContentsDraining(wc: Electron.WebContents | null | undefined): boolean {
    const wcId = safeWebContentsId(wc);
    if (wcId === undefined) return false;
    return this.cdpDrainingTargets.has(wcId);
  }

  /** True while the target holds a timed-out in-flight CDP command. */
  public isTargetDraining(tabId: string, paneId?: SplitPaneId): boolean {
    const target = this.ctx.getTabRecord(tabId);
    const wc = this.ctx.getTabWebContents(tabId, paneId || target?.focusedPane);
    return this.isWebContentsDraining(wc);
  }

  private async raceWithDeadline(p: Promise<unknown>, deadlineMs: number): Promise<void> {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return;
    const { promise: expired, resolve: resolveExpired } = Promise.withResolvers<void>();
    const timer = setTimeout(resolveExpired, remainingMs);
    const settled = p.then(() => undefined, () => undefined);
    try {
      await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Bounded recovery for a target whose CDP queue is blocked. Waits for the
   * per-WebContents queue tail to settle; if it is still pending at the bound,
   * performs a bounded debugger detach (which settles the in-flight command)
   * and clears the transport state so the next command re-attaches lazily.
   * Draining state is cleared only after the tail settles or the reset completes.
   */
  public async drainTarget(
    tabId: string,
    paneId?: SplitPaneId,
    timeoutMs = 5_000
  ): Promise<{ ok: boolean; drained: boolean; resetPerformed: boolean; elapsedMs: number }> {
    const startedAt = Date.now();
    const target = this.ctx.getTabRecord(tabId);
    const wc = this.ctx.getTabWebContents(tabId, paneId || target?.focusedPane);
    if (!wc || wc.isDestroyed()) {
      return { ok: true, drained: true, resetPerformed: false, elapsedMs: Date.now() - startedAt };
    }
    const wcId = wc.id;
    const deadline = startedAt + Math.min(60_000, Math.max(1, timeoutMs));

    const tail = this.cdpQueues.get(wcId);
    if (tail) {
      await this.raceWithDeadline(tail.catch(() => {}), deadline);
    }
    while (this.cdpDrainingTargets.has(wcId) && Date.now() < deadline) {
      await delay(25);
    }
    if (!this.cdpQueues.has(wcId) && !this.cdpDrainingTargets.has(wcId)) {
      return { ok: true, drained: true, resetPerformed: false, elapsedMs: Date.now() - startedAt };
    }

    let resetPerformed = false;
    try {
      if (!isWebContentsDestroyed(wc) && wc.debugger.isAttached()) {
        wc.debugger.detach();
        resetPerformed = true;
      }
    } catch {
      resetPerformed = false;
    }
    if (!resetPerformed) {
      return { ok: false, drained: false, resetPerformed: false, elapsedMs: Date.now() - startedAt };
    }

    const pendingTail = this.cdpQueues.get(wcId);
    if (pendingTail) {
      await this.raceWithDeadline(pendingTail.catch(() => {}), Date.now() + 250);
    }
    this.cleanupCdpTarget(wcId);
    const drained = !this.cdpQueues.has(wcId) && !this.cdpDrainingTargets.has(wcId);
    return { ok: true, drained, resetPerformed: true, elapsedMs: Date.now() - startedAt };
  }

  /**
   * Run `trigger` (a click that makes the page open its native file chooser) and return the
   * chooser the page opened, with the `<input type=file>` node it belongs to. The chooser never
   * shows: interception is on for exactly the duration of this call.
   */
  public async captureFileChooser(
    wc: Electron.WebContents,
    trigger: () => Promise<void>,
    waitMs?: number
  ): Promise<FileChooserOpened> {
    return await interceptFileChooser(
      {
        send: (method, params) => this.sendCdpCommand(wc, method, params ?? {}),
        onEvent: (handler) => {
          const listener = (_event: Electron.Event, method: string, params: Record<string, unknown>): void => handler(method, params ?? {});
          if (!isWebContentsDestroyed(wc)) {
            wc.debugger.on('message', listener);
          }
          return () => {
            try {
              if (!isWebContentsDestroyed(wc)) {
                wc.debugger.removeListener('message', listener);
              }
            } catch {}
          };
        },
      },
      trigger,
      waitMs
    );
  }

  private toCaptureError(err: unknown, context: string): Error {
    if (err instanceof CaptureError) return err;
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('TARGET_BUSY_DRAINING')) {
      return new CaptureError('TARGET_BUSY_DRAINING', `${context}: ${message}`);
    }
    if (/timed out after \d+ms/i.test(message)) {
      return new CaptureError('CAPTURE_TIMEOUT', `${context}: ${message}`);
    }
    return err instanceof Error ? err : new Error(`${context}: ${message}`);
  }

  /**
   * A capture rasterizes the pane view it runs through, so a view with no size is a
   * surface the tab never had: give it the box the window gives that pane. A host that
   * cannot name real geometry leaves the view untouched — the capture path then reports
   * the unmeasurable surface instead of rasterizing an invented one.
   */
  private ensurePaneViewBounds(view: Electron.WebContentsView | null | undefined, tabId: string, paneId?: SplitPaneId): void {
    if (!view || typeof view.getBounds !== 'function' || typeof view.setBounds !== 'function') return;
    const bounds = view.getBounds();
    if (bounds && bounds.width > 0 && bounds.height > 0) return;
    // The authoritative layout knows the pane's real box (toolbar offset, split
    // frames, device presets). A {x:0,y:0} fallback lands the pane over the
    // toolbar and, in split review, over the sibling pane.
    if (this.ctx.applyTabDeviceEmulation) {
      try { this.ctx.applyTabDeviceEmulation(tabId); return; } catch {}
    }
    const content = this.ctx.getTabContentBounds ? this.ctx.getTabContentBounds(tabId, paneId) : undefined;
    if (!content || content.width < 1 || content.height < 1) return;
    const y = bounds && bounds.y > 0 ? bounds.y : 0;
    view.setBounds({ x: bounds?.x || 0, y, width: content.width, height: content.height });
  }

  /**
   * Document scroll height in CSS pixels for full-page capture. Fails closed:
   * an unavailable height must never degrade into a viewport-only capture
   * mislabeled as full-page evidence.
   */
  private async readDocumentScrollHeight(wc: Electron.WebContents): Promise<number> {
    const res = await this.sendCdpCommand<{ result?: { value?: unknown } }>(wc, 'Runtime.evaluate', {
      expression: 'Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0, document.scrollingElement ? document.scrollingElement.scrollHeight : 0)',
      returnByValue: true,
    });
    const height = Number(res?.result?.value);
    if (!Number.isFinite(height) || height < 1) {
      throw new CaptureError(
        'FULLPAGE_CAPTURE_UNSUPPORTED_GEOMETRY',
        `Document scroll height is unavailable (${String(res?.result?.value)}); full-page capture cannot be bounded`
      );
    }
    return height;
  }

  /**
   * Bounded render-surface probe: one CDP round-trip that reads the tab's live
   * viewport, scroll offset and readiness. Read-only — it never writes geometry and
   * never clamps a degenerate surface into a usable one, so a caller can refuse
   * before starting bounded render work.
   *
   * A target that is not the active tab and not an agent-plane tab has no compositor
   * surface while it sits in the background, and a view with no widget lays its
   * document out against a zero-width box. Such a tab is measured inside a temporary
   * in-place attach (below the active tab's view, released as soon as the reading is
   * taken) so the reading describes the surface the tab really has, instead of
   * refusing work the tab can do or trusting a widget-sized number.
   */
  public async readRenderSurface(
    tabId?: string,
    paneId?: SplitPaneId,
    timeoutMs = RENDER_SURFACE_PROBE_BOUND_MS
  ): Promise<RenderSurfaceSnapshot> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new Error(`Target tab '${targetId}' not found for render-surface probe`);
    }
    await this.ensureTargetTabReady(targetId, target);
    const effectivePane = paneId || target.focusedPane;
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) {
      throw new CapabilityError('TAB_NOT_ATTACHED', `Tab '${targetId}' has no attached WebContents to measure`, { tabId: targetId, paneId: effectivePane });
    }
    const measure = async (): Promise<RenderSurfaceSnapshot> => {
      try {
        return await this.probeRenderSurface(wc, timeoutMs);
      } catch (err) {
        // A probe that outlived its bound is a timeout, not a surface that is absent.
        throw this.toCaptureError(err, `Render-surface probe on tab '${targetId}'`);
      }
    };
    const paneView = effectivePane === 'mobile' ? (target.mobileView || target.view) : target.view;
    const isActiveTarget = targetId === this.ctx.getActiveTabId();
    const paneDetached = Boolean(paneView && this.ctx.isTabViewAttached && !this.ctx.isTabViewAttached(paneView));
    const windowOccluded = this.ctx.isWindowRenderable ? !this.ctx.isWindowRenderable() : false;
    if ((!isActiveTarget || paneDetached || windowOccluded) && paneView && this.ctx.runWithAttachedTabView) {
      const isMobilePane = effectivePane === 'mobile' && Boolean(target.mobileView);
      return await this.ctx.runWithAttachedTabView(paneView, measure, isMobilePane, { lingerMs: READ_COMMAND_ATTACH_LINGER_MS });
    }
    return await measure();
  }

  /**
   * Raw surface metrics; no fallback geometry is invented.
   *
   * `vw`/`vh` are the CSS viewport a capture rasterizes, read from the tab's own
   * renderer: `window.innerWidth/innerHeight` include the scrollbar gutter, which the
   * capture raster covers (measured on one tab: innerWidth 1440 / clientWidth 1425 with
   * a 1440-wide raster), while the document element's client box is the
   * scrollbar-excluded content box and stays a diagnostic. The content box is also the
   * degenerate signal: a view with no compositor surface lays out against a
   * zero-width box, so a zero content box reports 0 rather than promoting whatever
   * widget size the tab happens to have.
   */
  private async probeRenderSurface(wc: Electron.WebContents, timeoutMs: number): Promise<RenderSurfaceSnapshot> {
    const bound = Math.max(1, Math.round(timeoutMs));
    const res = await this.sendCdpCommand<{ result?: { value?: Partial<RenderSurfaceSnapshot> } }>(
      wc,
      'Runtime.evaluate',
      { expression: RENDER_SURFACE_PROBE_EXPRESSION, returnByValue: true },
      bound
    );
    const value = res?.result?.value;
    if (!value || typeof value !== 'object') {
      throw new CaptureError(
        'NO_RENDER_SURFACE',
        `Render-surface probe returned no geometry (${String(value)}); the tab's layout surface cannot be measured`
      );
    }
    const renderer = value as Partial<RenderSurfaceSnapshot> & { windowWidth?: number; windowHeight?: number };
    const finite = (v: unknown): number => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
    return {
      vw: Math.max(0, finite(renderer.vw)),
      vh: Math.max(0, finite(renderer.vh)),
      ...(renderer.layoutWidth !== undefined ? { layoutWidth: Math.max(0, finite(renderer.layoutWidth)) } : {}),
      ...(renderer.layoutHeight !== undefined ? { layoutHeight: Math.max(0, finite(renderer.layoutHeight)) } : {}),
      ...(renderer.visualViewportWidth !== undefined ? { visualViewportWidth: Math.max(0, finite(renderer.visualViewportWidth)) } : {}),
      ...(renderer.visualViewportHeight !== undefined ? { visualViewportHeight: Math.max(0, finite(renderer.visualViewportHeight)) } : {}),
      ...(renderer.screenWidth !== undefined ? { screenWidth: Math.max(0, finite(renderer.screenWidth)) } : {}),
      ...(renderer.screenHeight !== undefined ? { screenHeight: Math.max(0, finite(renderer.screenHeight)) } : {}),
      dpr: Number(renderer.dpr) || 1,
      scrollX: Number(renderer.scrollX) || 0,
      scrollY: Number(renderer.scrollY) || 0,
      docH: Number(renderer.docH) || 0,
      readyState: typeof renderer.readyState === 'string' ? renderer.readyState : 'unknown',
      hidden: renderer.hidden === true,
    };
  }

  public async describeNodeByObjectId(
    wc: Electron.WebContents,
    objectId: string
  ): Promise<number | undefined> {
    try {
      const res = await this.sendCdpCommand<{ node?: { backendNodeId?: number } }>(
        wc,
        'DOM.describeNode',
        { objectId }
      );
      return res?.node?.backendNodeId;
    } catch {
      return undefined;
    }
  }

  public async getPlatformFontsForNode(
    wc: Electron.WebContents,
    options: { selector?: string; objectId?: string } = {}
  ): Promise<Array<{ familyName: string; isCustomFont: boolean; glyphCount: number }>> {
    if (!wc || wc.isDestroyed()) return [];
    try {
      await this.sendCdpCommand(wc, 'DOM.enable');
      await this.sendCdpCommand(wc, 'CSS.enable');

      let targetNodeId: number | undefined;

      // 1. Try resolving via objectId if provided
      if (options.objectId) {
        try {
          const reqRes = await this.sendCdpCommand<{ nodeId?: number }>(wc, 'DOM.requestNode', {
            objectId: options.objectId,
          });
          targetNodeId = reqRes?.nodeId;
        } catch {}
      }

      // 2. Try resolving via window.__antifan_last_inspected_font_element if no targetNodeId yet
      if (!targetNodeId) {
        try {
          const evalRes = await this.sendCdpCommand<{ result?: { objectId?: string } }>(wc, 'Runtime.evaluate', {
            expression: 'window.__antifan_last_inspected_font_element',
            returnByValue: false,
          });
          if (evalRes?.result?.objectId) {
            const reqRes = await this.sendCdpCommand<{ nodeId?: number }>(wc, 'DOM.requestNode', {
              objectId: evalRes.result.objectId,
            });
            targetNodeId = reqRes?.nodeId;
          }
        } catch {}
      }

      // 3. Try resolving via querySelector from DOM document root
      if (!targetNodeId && options.selector) {
        try {
          const doc = await this.sendCdpCommand<{ root?: { nodeId?: number } }>(wc, 'DOM.getDocument', { depth: 0 });
          const rootId = doc?.root?.nodeId;
          if (rootId) {
            const query = await this.sendCdpCommand<{ nodeId?: number }>(wc, 'DOM.querySelector', {
              nodeId: rootId,
              selector: options.selector,
            });
            targetNodeId = query?.nodeId;
          }
        } catch {}
      }

      // Cleanup window.__antifan_last_inspected_font_element
      try {
        await this.sendCdpCommand(wc, 'Runtime.evaluate', {
          expression: 'delete window.__antifan_last_inspected_font_element',
          returnByValue: true,
        }).catch(() => {});
      } catch {}

      if (!targetNodeId) {
        return [];
      }

      const res = await this.sendCdpCommand<{
        fonts?: Array<{ familyName: string; isCustomFont: boolean; glyphCount: number }>;
      }>(wc, 'CSS.getPlatformFontsForNode', { nodeId: targetNodeId });

      if (Array.isArray(res?.fonts)) {
        return res.fonts.map((f) => ({
          familyName: String(f.familyName || ''),
          isCustomFont: Boolean(f.isCustomFont),
          glyphCount: Number(f.glyphCount || 0),
        }));
      }
      return [];
    } catch {
      return [];
    }
  }

  public async getMatchedStylesForNode(
    wc: Electron.WebContents,
    options: { nodeId?: number; selector?: string; objectId?: string; descriptor?: SemanticElementDescriptor } = {}
  ): Promise<Record<string, unknown> | null> {
    if (isWebContentsDestroyed(wc)) return null;
    const wcId = safeWebContentsId(wc);
    try {
      await this.sendCdpCommand(wc, 'DOM.enable');
      await this.sendCdpCommand(wc, 'CSS.enable');

      let targetNodeId = options.nodeId;

      if (!targetNodeId && options.objectId) {
        try {
          const reqRes = await this.sendCdpCommand<{ nodeId?: number }>(wc, 'DOM.requestNode', {
            objectId: options.objectId,
          });
          targetNodeId = reqRes?.nodeId;
        } catch {}
      }

      if (!targetNodeId && options.descriptor) {
        try {
          const contextId = await this.getOrCreateIsolatedWorldContext(wc);
          const descJson = JSON.stringify(options.descriptor);
          const evalExpr = `(() => {
            const desc = ${descJson};
            function matchesFingerprint(el, fp) {
              if (!el || !(el instanceof Element) || !fp || typeof fp !== 'object') return false;
              if (fp.tag && el.tagName.toLowerCase() !== String(fp.tag).toLowerCase()) return false;
              if (fp.id && el.id !== fp.id) return false;
              if (fp.role && el.getAttribute('role') !== fp.role) return false;
              if (fp.type && el.getAttribute('type') !== fp.type && el.type !== fp.type) return false;
              if (fp.name && el.getAttribute('name') !== fp.name) return false;
              if (fp.classHint) {
                const cls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
                if (!cls.includes(fp.classHint)) return false;
              }
              return true;
            }
            function resolveTraversalPath(path) {
              if (!Array.isArray(path) || path.length === 0) return null;
              let current = document;
              for (let i = 0; i < path.length; i++) {
                const step = path[i];
                if (!step || typeof step !== 'object') return null;
                if (step.kind === 'dom') {
                  const children = Array.from(current.children || []);
                  let candidate = children[step.index] || null;
                  if (!candidate && step.id) {
                    if (typeof current.getElementById === 'function') {
                      candidate = current.getElementById(step.id);
                    }
                  }
                  if (!candidate) return null;
                  current = candidate;
                } else if (step.kind === 'shadow') {
                  if (!current.shadowRoot) return null;
                  current = current.shadowRoot;
                } else if (step.kind === 'iframe') {
                  try {
                    if (!current.contentDocument) return null;
                    current = current.contentDocument;
                  } catch {
                    return null;
                  }
                } else {
                  return null;
                }
              }
              return current instanceof Element ? current : null;
            }
            let el = resolveTraversalPath(desc.path);
            if (!el && desc.id) el = document.getElementById(desc.id);
            if (!el && desc.fingerprint && desc.fingerprint.id) el = document.getElementById(desc.fingerprint.id);
            return (el && matchesFingerprint(el, desc.fingerprint)) ? el : null;
          })()`;

          const evalRes = await this.sendCdpCommand<{ result?: { objectId?: string; subtype?: string } }>(
            wc,
            'Runtime.evaluate',
            {
              expression: evalExpr,
              contextId,
              returnByValue: false,
            }
          );

          if (evalRes?.result?.objectId && evalRes.result.subtype !== 'null') {
            const reqRes = await this.sendCdpCommand<{ nodeId?: number }>(wc, 'DOM.requestNode', {
              objectId: evalRes.result.objectId,
            });
            targetNodeId = reqRes?.nodeId;
          }
        } catch {}
      }

      if (!targetNodeId && options.selector) {
        try {
          const doc = await this.sendCdpCommand<{ root?: { nodeId?: number } }>(wc, 'DOM.getDocument', { depth: 0 });
          const rootId = doc?.root?.nodeId;
          if (rootId) {
            const query = await this.sendCdpCommand<{ nodeId?: number }>(wc, 'DOM.querySelector', {
              nodeId: rootId,
              selector: options.selector,
            });
            targetNodeId = query?.nodeId;
          }
        } catch {}
      }

      if (!targetNodeId) {
        return null;
      }

      const res = await this.sendCdpCommand<Record<string, unknown>>(wc, 'CSS.getMatchedStylesForNode', {
        nodeId: targetNodeId,
      });
      if (!res) return null;

      const urls = wcId !== undefined ? this.stylesheetUrls.get(wcId) : undefined;
      if (!urls || urls.size === 0 || !Array.isArray(res.matchedCSSRules)) return res;
      return {
        ...res,
        matchedCSSRules: res.matchedCSSRules.map((item: unknown) => {
          if (!item || typeof item !== 'object') return item;
          const typedItem = item as { rule?: Record<string, unknown> };
          const rule = typedItem.rule;
          if (!rule || typeof rule !== 'object' || typeof rule.sourceUrl === 'string') return item;
          const style = rule.style && typeof rule.style === 'object' ? rule.style as Record<string, unknown> : undefined;
          const styleSheetId = typeof rule.styleSheetId === 'string'
            ? rule.styleSheetId
            : typeof style?.styleSheetId === 'string' ? style.styleSheetId : undefined;
          const sourceUrl = styleSheetId ? urls.get(styleSheetId) : undefined;
          return sourceUrl ? { ...typedItem, rule: { ...rule, sourceUrl } } : item;
        }),
      };
    } catch {
      return null;
    }
  }

  public async getOrCreateIsolatedWorldContext(wc: Electron.WebContents): Promise<number | undefined> {
    if (!wc || wc.isDestroyed()) return undefined;
    const wcId = wc.id;
    if (this.isolatedContextIds.has(wcId)) {
      return this.isolatedContextIds.get(wcId);
    }
    try {
      await this.sendCdpCommand(wc, 'Page.enable');
      const frameTree = await this.sendCdpCommand<{ frameTree?: { frame?: { id?: string } } }>(wc, 'Page.getFrameTree');
      const frameId = frameTree?.frameTree?.frame?.id;
      if (frameId) {
        const res = await this.sendCdpCommand<{ executionContextId?: number }>(wc, 'Page.createIsolatedWorld', {
          frameId,
          worldName: 'AntifanAgentWorld1004',
          grantUniveralAccess: true,
        });
        if (res?.executionContextId) {
          this.isolatedContextIds.set(wcId, res.executionContextId);
          return res.executionContextId;
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  // ─── DOM / Screenshot / Eval Utilities ───
  public async withDeviceMetricsOverride<T>(
    tabId: string,
    metrics: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
    action: () => Promise<T>,
    paneId?: SplitPaneId
  ): Promise<T> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) throw new Error(`Tab not found: ${targetId}`);
    await this.ensureTargetTabReady(targetId, target);
    const wc = this.ctx.getTabWebContents(targetId, paneId || target.focusedPane);
    if (!wc || wc.isDestroyed()) throw new Error(`WebContents unavailable for tab: ${targetId}`);

    await this.sendCdpCommand(wc, 'Emulation.setDeviceMetricsOverride', deviceMetricsOverrideParams({
      width: Math.max(1, Math.round(metrics.width)),
      height: Math.max(1, Math.round(metrics.height)),
      deviceScaleFactor: metrics.deviceScaleFactor || 1,
      mobile: Boolean(metrics.mobile),
    }));

    try {
      return await action();
    } finally {
      if (!wc.isDestroyed()) {
        await this.sendCdpCommand(wc, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
        try {
          this.ctx.applyTabDeviceEmulation?.(targetId);
        } catch {}
      }
    }
  }

  /**
   * Legacy viewport screenshot helper (native capturePage + CDP viewport tiers).
   * It can never produce full-page bytes: `fullPage` delegates to the canonical
   * verification capture, so a caller can never receive viewport pixels labeled
   * as full-page evidence.
   */
  public async captureScreenshot(rect?: Rectangle, tabId?: string, paneId?: SplitPaneId, options?: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; maskSelectors?: string[]; maxWidth?: number; saveTo?: string }): Promise<string> {
    const release = this.ctx.holdCapturePresence ? await this.ctx.holdCapturePresence() : undefined;
    try {
      return await this.captureScreenshotHeld(rect, tabId, paneId, options);
    } finally {
      release?.();
    }
  }

  private async ensureTargetTabReady(targetId: string, target: NativeTabRecord): Promise<void> {
    const mobileMissing =
      target.state?.splitMode === true &&
      (!target.mobileView || target.mobileView.webContents?.isDestroyed?.() === true);
    if (target.state?.hibernated === true || !target.view || target.view.webContents?.isDestroyed?.() || mobileMissing) {
      await this.ctx.ensureTabReady?.(targetId);
    }
  }

  private async captureScreenshotHeld(rect?: Rectangle, tabId?: string, paneId?: SplitPaneId, options?: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; maskSelectors?: string[]; maxWidth?: number; saveTo?: string }): Promise<string> {
    if (options?.fullPage) {
      const envelope = await this.captureVerificationScreenshot(rect, tabId, paneId, {
        format: options.format,
        quality: options.quality,
        fullPage: true,
      });
      return optimizeCapturedBase64ForLegacyHost(envelope.data, {
        format: envelope.format === 'jpeg' ? 'jpeg' : (options.format === 'jpeg' ? 'jpeg' : 'png'),
        quality: options.quality,
        maxWidth: options.maxWidth,
        autoJpeg: options.format === undefined && !(typeof options.saveTo === 'string' && /\.png$/i.test(options.saveTo.trim())),
      });
    }
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) return '';
    await this.ensureTargetTabReady(targetId, target);
    const effectivePane = paneId || target.focusedPane;
    const isMobile = effectivePane === 'mobile';
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    const targetPaneView = isMobile ? (target.mobileView || target.view) : target.view;
    if (!wc || wc.isDestroyed()) return '';
    if (target.customViewport && target.customViewport.width > 0 && target.customViewport.height > 0) {
      if (targetPaneView && typeof targetPaneView.setBounds === 'function') {
        // Keep the pane's origin: a {x:0,y:0} clobber slides it over the toolbar
        // and, in split review, over the sibling pane.
        const origin = typeof targetPaneView.getBounds === 'function' ? targetPaneView.getBounds() : undefined;
        targetPaneView.setBounds({ x: origin?.x || 0, y: origin?.y || 0, width: target.customViewport.width, height: target.customViewport.height });
      }
    } else {
      this.ensurePaneViewBounds(targetPaneView, targetId, effectivePane);
    }
    const explicitFormat: 'png' | 'jpeg' | undefined = options?.format === 'jpeg' ? 'jpeg' : options?.format === 'png' ? 'png' : undefined;
    const saveToForcesPng = explicitFormat === undefined && typeof options?.saveTo === 'string' && /\.png$/i.test(options.saveTo.trim());
    const autoJpeg = explicitFormat === undefined && !saveToForcesPng;
    const format = explicitFormat === 'jpeg' ? 'jpeg' : 'png';
    const rawQuality = typeof options?.quality === 'number' ? options.quality : (autoJpeg ? CAPTURE_AUTO_JPEG_DEFAULT_QUALITY : 80);
    const quality = Math.max(1, Math.min(100, Math.round(rawQuality <= 1 && rawQuality > 0 ? rawQuality * 100 : rawQuality)));
    const maxWidth = clampCaptureMaxWidth(options?.maxWidth);
    // A capture never foregrounds the target: the visible tab belongs to the user.
    // Detached WebContentsViews have no composited surface on Windows, so a
    // background target is attached in place for the raster (below) and the user's
    // active view stays on top. No path here switches the visible tab.
    const isForeground = targetId === this.ctx.getActiveTabId();
    return this.ctx.withTabAgentWorking(targetId, async () => {
      let maskStyleInjected = false;
      const maskStyleId = '__antifan_screenshot_mask_style';
      if (options?.maskSelectors && Array.isArray(options.maskSelectors) && options.maskSelectors.length > 0) {
        try {
          const selectorList = options.maskSelectors.map((s: string) => String(s).replace(/'/g, "\\'")).join(', ');
          await this.evalJs(
            `(() => {
              let el = document.getElementById('${maskStyleId}');
              if (!el) {
                el = document.createElement('style');
                el.id = '${maskStyleId}';
                el.textContent = '${selectorList} { visibility: hidden !important; opacity: 0 !important; }';
                document.head.appendChild(el);
              }
            })()`,
            targetId,
            effectivePane
          );
          maskStyleInjected = true;
        } catch {}
      }

      // Screenshot Guard: Temporarily suppress agent overlay & visual cursor during capture
      try {
        await this.evalJs(
          `(() => {
            const ov = document.getElementById('__antifan_agent_overlay__');
            if (ov) ov.classList.add('suppressed');
            ${buildScreenshotGuardInstallSnippet()}
          })()`,
          targetId,
          effectivePane
        );
      } catch {}
      try {
        const captureAction = async (): Promise<string> => {
          this.assertCaptureSurfacePresent(targetId, effectivePane, targetPaneView, rect ? 'clip' : 'viewport');

          // Never Promise.race-abandon `capturePage()`. Chromium will not cancel that
          // raster: the renderer stays alive (eval/DOM) while the guest canvas paints
          // only the view's `#ffffff` background until the next navigation. Measured
          // on the Levents MCP tab: switchTab's DirectComposition recycle does not
          // restart BeginFrame once capturePage is wedged; F5 does. Share one in-flight
          // raster and otherwise use CDP.
          if (!rect && isForeground) {
            const raster = await this.captureNativeViewportRaster(wc, format, quality, 600, { maxWidth, autoJpeg });
            if (raster.bytes && raster.bytes.length > 0) {
              return raster.bytes.toString('base64');
            }
          }

          // A helper-attached background view is still occluded by the user's tab.
          // Borrow the window's capture lift for exactly this raster so fromSurface
          // sees a compositor frame without changing the visible active tab; the
          // lease is released on every path and its watchdog covers a raster that
          // abandons its dispatch.
          const shouldRaiseForRaster = !isForeground;
          let liftLease: CaptureLiftLease | null = null;
          if (shouldRaiseForRaster && targetPaneView && this.ctx.acquireCaptureLift) {
            liftLease = await this.ctx.acquireCaptureLift(targetPaneView, { budgetMs: 4_000 });
            try {
              await this.evalJs(
                'new Promise(r => { const t = setTimeout(r, 60); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); } })',
                targetId,
                effectivePane
              );
            } catch {}
          }

          // `fromSurface` is always true: Chromium's native-window snapshot path
          // (fromSurface:false) dereferences the target's native window and kills the
          // browser process (measured: exception 0xC0000005 at address 0x0, dumps stop
          // in WindowSnapshotReachedScreen -> GrabNativeWindowSnapshot) when no native
          // window exists.
          try {
            ({ liftLease } = await this.ensureFramesForRaster(wc, targetId, effectivePane, rect ? 'clip' : 'viewport', liftLease, 4_000));
            await this.sendCdpCommand(wc, 'Page.enable', {}, 4_000);
            const cdpRes = await this.sendCdpCommand<{ data?: string }>(wc, 'Page.captureScreenshot', {
              format,
              quality: format === 'jpeg' ? quality : undefined,
              fromSurface: true,
              captureBeyondViewport: !isForeground,
              clip: rect
                ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
                : undefined,
            }, 4_000);
            if (cdpRes && typeof cdpRes.data === 'string' && cdpRes.data.length > 0) {
              return optimizeCapturedBase64ForLegacyHost(cdpRes.data, {
                format,
                quality,
                maxWidth,
                autoJpeg,
              });
            }
          } catch (err) {
            if (err instanceof CaptureError && err.code === 'CAPTURE_FRAME_STARVATION' && !rect) {
              const raster = await this.captureNativeViewportRaster(wc, format, quality, undefined, { maxWidth, autoJpeg });
              if (raster.bytes && raster.bytes.length > 0 && raster.uniform !== true) {
                return raster.bytes.toString('base64');
              }
            }
            if (!liftLease) {
              try { this.ctx.reassertPresentedView?.(); } catch {}
            }
            throw this.toCaptureError(err, `Page.captureScreenshot (viewport) on tab '${targetId}'`);
          } finally {
            if (liftLease && !liftLease.released) {
              liftLease.release('raster-finished');
            }
            if (liftLease) {
              try { this.ctx.reassertPresentedView?.(); } catch {}
            }
          }

          if (!shouldRaiseForRaster) {
            try { this.ctx.reassertPresentedView?.(); } catch {}
          }
          return '';
        };

      const paneDetached = Boolean(targetPaneView && this.ctx.isTabViewAttached && !this.ctx.isTabViewAttached(targetPaneView));
      if ((!isForeground || paneDetached) && this.ctx.runWithAttachedTabView && targetPaneView) {
        return await this.ctx.runWithAttachedTabView(
          targetPaneView,
          async () => {
            if (target.customViewport && target.customViewport.width > 0 && target.customViewport.height > 0) {
              if (targetPaneView && typeof targetPaneView.setBounds === 'function') {
                const origin = typeof targetPaneView.getBounds === 'function' ? targetPaneView.getBounds() : undefined;
                targetPaneView.setBounds({ x: origin?.x || 0, y: origin?.y || 0, width: target.customViewport.width, height: target.customViewport.height });
              }
            }
            try {
              await this.evalJs('new Promise(r => { const t = setTimeout(r, 60); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); } })', targetId, effectivePane);
              await delay(120);
            } catch {}
            return await captureAction();
          },
          isMobile
        );
      }
      return await captureAction();
    } finally {
      try {
        await this.evalJs(
          `(() => {
            const ov = document.getElementById('__antifan_agent_overlay__');
            if (ov) ov.classList.remove('suppressed');
            const st = document.getElementById('__antifan_screenshot_guard__');
            if (st) st.remove();
          })()`,
          targetId,
          effectivePane
        );
      } catch {}
      if (maskStyleInjected) {
        try {
          await this.evalJs(
            `(() => { const el = document.getElementById('${maskStyleId}'); if (el) el.remove(); })()`,
            targetId,
            effectivePane
          );
        } catch {}
      }
      // Restore the previously visible tab if ensureFramesForRaster activated a background tab.
      this.restoreAfterStarvationActivation(targetId);
      // The capture may have resized the pane (custom viewport, zero-size repair).
      // The verification path restores layout in its own finally; this legacy path
      // must too, or the clobbered bounds stay until the next manual resize.
      try { this.ctx.updateLayout?.(); } catch {}
    }
  });
  }

  /**
   * Assert the surface a capture copies actually exists before any compositor wait.
   *
   * A capture copies the compositor surface of the window's own contentView child.
   * A view outside `contentView` receives no BeginFrame, so it has no surface to
   * copy: `capturePage()` never settles and `Page.captureScreenshot` waits out its
   * bound — measured as the 4s native-raster bound plus the 8s no-surface CDP probe,
   * surfacing as a CAPTURE_TIMEOUT that names the wrong cause while the pane paints
   * nothing. Attachment is local ground truth, so it is read here instead of being
   * inferred from the active-tab bookkeeping: `getActiveTabId()` says which tab the
   * window should present, not which view is inside it. The active tab's view belongs
   * in the window, so a missing one is re-asserted once through the host's own repair
   * before the capture refuses.
   */
  private assertCaptureSurfacePresent(
    targetId: string,
    effectivePane: SplitPaneId | undefined,
    targetPaneView: Electron.WebContentsView | null | undefined,
    mode: CaptureMode
  ): void {
    if (!targetPaneView || !this.ctx.isTabViewAttached) return;
    if (this.ctx.isTabViewAttached(targetPaneView)) return;
    if (targetId === this.ctx.getActiveTabId()) {
      this.ctx.reassertPresentedView?.();
      if (this.ctx.isTabViewAttached(targetPaneView)) return;
    }
    throw new CaptureError(
      'NO_RENDER_SURFACE',
      `Tab '${targetId}' pane '${effectivePane}' cannot rasterize a ${mode} capture: its view is outside the window's contentView, so no compositor surface exists to copy (a view nobody presents receives no frames). Present the tab before capturing, or capture a target the window can show.`
    );
  }

  /**
   * One compositor-liveness reading. `true` means a frame landed inside the
   * probe window, `false` means the page answered but no frame arrived, and
   * `null` means the probe itself could not run (renderer busy or draining) —
   * null is deliberately fail-open: an unreadable probe must not refuse a
   * capture that might succeed, it only loses the measurement.
   */
  private async probeFrameLiveness(tabId: string, paneId: SplitPaneId | undefined, requireDoubleRaf = false): Promise<boolean | null> {
    try {
      const res = await this.evalJs(
        requireDoubleRaf ? FRAME_LIVENESS_DOUBLE_RAF_PROBE_EXPRESSION : FRAME_LIVENESS_PROBE_EXPRESSION,
        tabId,
        paneId,
        false,
        FRAME_LIVENESS_PROBE_EVAL_BOUND_MS
      );
      return res === true ? true : res === false ? false : null;
    } catch {
      return null;
    }
  }

  /**
   * Frame-liveness gate for the CDP raster. Page.captureScreenshot with
   * fromSurface:true waits for a compositor frame; on a window whose presenter
   * stopped issuing BeginFrames it waits out the whole bound, times out as
   * CAPTURE_TIMEOUT, and then wedges the target's CDP transport behind a
   * 5s draining quarantine (both measured on this app). The renderer keeps
   * answering while this happens, so the probe is the only signal that
   * separates "raster is slow" from "raster can never produce a frame".
   *
   * A starved windowed target gets one bounded repair ladder — invalidate the
   * compositor state, then re-present the view — each verified by a re-probe
   * before the capture proceeds. A pane that was raised onto the capture host
   * skips the re-present step: reassertPresentedView buries a lifted pane back
   * under the presented tab (its first act is buryCaptureLift), so for
   * a lifted pane that step is a dismantle, not a repair — the lift itself
   * already invalidated a fresh surface. A lifted pane that stays starved
   * after the invalidate is instead re-raised into the real window: the
   * off-screen capture host is not a surface the Windows compositor drives
   * either (measured live — the main window maximized and visible, the raised
   * pane still starved), while the presented window is.
   *
   * One more rung follows: the compositor kick toggles the view's presentation
   * — a lifted pane's lease is released and reacquired in-window (a full
   * lower-and-raise cycle, distinct from the host-to-window upgrade above),
   * while a presented pane gets a second reassertPresentedView, whose
   * DirectComposition layer recycle is separate enough from the first reassert
   * to matter against an occlusion that outlived it. A target that still
   * reads starved after the kick is refused with CAPTURE_FRAME_STARVATION
   * before the CDP command is dispatched, so the CDP queue stays clean and
   * the next tool call is answered immediately instead of hitting
   * TARGET_BUSY_DRAINING. The caller's native raster tier runs after this
   * refusal: it answers from the view's last committed surface, which needs no
   * new BeginFrame.
   */
  private async ensureFramesForRaster(
    wc: Electron.WebContents,
    targetId: string,
    effectivePane: SplitPaneId | undefined,
    mode: CaptureMode,
    liftLease: CaptureLiftLease | null,
    rasterBoundMs?: number,
    fastBailToPaintingHost = false,
  ): Promise<{ liftLease: CaptureLiftLease | null; gateRecovered: boolean }> {
    const readLiftTelemetry = () => ({ liftedMs: liftLease ? Date.now() - liftLease.liftedAtMs : undefined, lowered: liftLease?.released ?? false });
    const initial = await this.probeFrameLiveness(targetId, effectivePane, false);
    if (initial !== false) return { liftLease, gateRecovered: false };

    const windowState = this.ctx.getWindowPresentationState?.();
    const steps: string[] = [];
    try {
      if (typeof wc.invalidate === 'function' && !(typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
        wc.invalidate();
        steps.push('invalidate');
      }
    } catch {}
    if ((await this.probeFrameLiveness(targetId, effectivePane, true)) === true) {
      recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, recovered: 'invalidate', window: windowState, ...readLiftTelemetry() });
      return { liftLease, gateRecovered: true };
    }
    if (
      fastBailToPaintingHost &&
      !liftLease &&
      targetId === this.ctx.getActiveTabId() &&
      Boolean(this.ctx.withPaintingSurface)
    ) {
      recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, recovered: false, fastBailToPaintingHost: true, steps, window: windowState, ...readLiftTelemetry() });
      const window = windowState
        ? `window is ${windowState.minimized ? 'minimized' : windowState.maximized ? 'maximized' : 'restored'} and ${windowState.visible ? 'visible' : 'not visible'}`
        : 'window presentation unknown';
      throw new CaptureError(
        'CAPTURE_FRAME_STARVATION',
        `Page.captureScreenshot (${mode}) on tab '${targetId}' would hang: no compositor frame reached its renderer (requestAnimationFrame stalled while the renderer still answered), so no raster can complete. Observed: ${window}; repair steps tried: ${steps.join(', ') || 'none'}. Remedy: the window is not presenting frames: bring the AntiFan window to the front (restore it if minimized, or move it once), then repeat the same call. A restart is needed only if frames do not resume after that.`
      );
    }
    if (!liftLease) {
      try { this.ctx.reassertPresentedView?.(); steps.push('reassert'); } catch {}
      if ((await this.probeFrameLiveness(targetId, effectivePane, true)) === true) {
        recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, recovered: 'reassert', window: windowState, ...readLiftTelemetry() });
        return { liftLease, gateRecovered: true };
      }
    } else {
      // The capture host parks the pane on a fully off-screen window, and that
      // is not a surface the Windows compositor drives either (measured live:
      // the raised pane starves while the main window is maximized and
      // visible). Upgrade the held lease to an in-window lift for this one
      // raster — the user's pane returns when the lease ends or buries. The
      // re-armed bound is the raster budget that remains, never wider than the
      // in-window hard cap.
      try { if (liftLease.upgradeToInWindow({ budgetMs: rasterBoundMs })) steps.push('in-window-lift'); } catch {}
      if ((await this.probeFrameLiveness(targetId, effectivePane, true)) === true) {
        recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, recovered: 'in-window-lift', window: windowState, ...readLiftTelemetry() });
        return { liftLease, gateRecovered: true };
      }
    }

    // The compositor kick: a starved pane's repair so far only nudged state
    // (invalidate) or moved the pane's parking spot (in-window lift). A wedged
    // BeginFrame source outlives both — the renderer keeps answering while the
    // presenter produces nothing — so toggle the view's presentation itself.
    // For a lifted pane that toggle is a full lease cycle: release lowers the
    // pane back under the user's tab, and reacquiring raises it in-window
    // again through the same raiseViewInWindow seam (the upgrade can no longer
    // move it once it reported 'in-window', and the capture host already
    // starved it). For the presented pane it is a second reassert — its
    // DirectComposition layer recycle plus layout nudge — followed by another
    // invalidate. The returned lease may differ from the one passed in: the
    // kick reacquires, and the caller owns whichever lease comes back.
    if (liftLease) {
      const liftedView = liftLease.view;
      try { liftLease.release('compositor-kick'); } catch {}
      liftLease = null;
      try {
        if (liftedView && this.ctx.acquireCaptureLift) {
          liftLease = await this.ctx.acquireCaptureLift(liftedView, { inWindow: true, budgetMs: rasterBoundMs });
          steps.push('lift-recycle');
        }
      } catch {}
    } else {
      try { if (this.ctx.updateLayout) { this.ctx.updateLayout(); steps.push('updateLayout'); } } catch {}
      try { if (this.ctx.reassertPresentedView) { this.ctx.reassertPresentedView(); steps.push('reassert-recycle'); } } catch {}
      try {
        if (typeof wc.invalidate === 'function' && !(typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
          wc.invalidate();
          steps.push('invalidate-2');
        }
      } catch {}
    }
    if ((await this.probeFrameLiveness(targetId, effectivePane, true)) === true) {
      recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, recovered: 'compositor-kick', steps, window: windowState, ...readLiftTelemetry() });
      return { liftLease, gateRecovered: true };
    }

    // Last rung: activate the target itself. A target the window is not presenting produces no
    // frames however its presentation is nudged; Page.bringToFront plus an agent-plane tab switch
    // makes it the presented tab, one frame is awaited, and the liveness probe decides whether the
    // capture dispatches (that dispatch is the retry). The previously visible tab returns when the
    // capture ends, or right here if the rung did not help.
    const activationSteps = await this.activateTargetForRaster(wc, targetId, effectivePane);
    steps.push(...activationSteps);
    if ((await this.probeFrameLiveness(targetId, effectivePane, true)) === true) {
      recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, recovered: 'activate', steps, window: windowState, ...readLiftTelemetry() });
      return { liftLease, gateRecovered: true };
    }
    this.restoreAfterStarvationActivation(targetId);
    // Release any newly acquired lift lease before throwing so downstream painting-host
    // retries see the view unheld and captureLiftQueue is never leaked.
    if (liftLease && !liftLease.released) {
      try { liftLease.release('starvation-abort'); } catch {}
      liftLease = null;
    }

    recordLifecycleEvent('capture.frameGate', { tabId: targetId, paneId: effectivePane, mode, probe: initial, steps, window: windowState, ...readLiftTelemetry() });
    const window = windowState
      ? `window is ${windowState.minimized ? 'minimized' : windowState.maximized ? 'maximized' : 'restored'} and ${windowState.visible ? 'visible' : 'not visible'}`
      : 'window presentation unknown';
    throw new CaptureError(
      'CAPTURE_FRAME_STARVATION',
      `Page.captureScreenshot (${mode}) on tab '${targetId}' would hang: no compositor frame reached its renderer (requestAnimationFrame stalled while the renderer still answered), so no raster can complete. Observed: ${window}; repair steps tried: ${steps.join(', ') || 'none'}${activationSteps.includes('activate-tab') ? '; the tab was activated, one frame awaited and re-probed without effect' : ''}. Remedy: the window is not presenting frames: bring the AntiFan window to the front (restore it if minimized, or move it once), then repeat the same call. A restart is needed only if frames do not resume after that.`
    );
  }

  private async activateTargetForRaster(wc: Electron.WebContents, targetId: string, effectivePane: SplitPaneId | undefined): Promise<string[]> {
    const done: string[] = [];
    try {
      await this.sendCdpCommand(wc, 'Page.bringToFront');
      done.push('bring-to-front');
    } catch {}
    const previous = this.ctx.getActiveTabId();
    if (previous !== targetId && this.ctx.switchTab) {
      try {
        if (this.ctx.switchTab(targetId)) {
          this.starvationActivationRestore.set(targetId, previous);
          done.push('activate-tab');
        }
      } catch {}
    }
    try {
      await this.evalJs(
        'new Promise(r => { const t = setTimeout(r, 120); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => { clearTimeout(t); r(); }); } })',
        targetId,
        effectivePane
      );
    } catch {}
    return done;
  }

  private restoreAfterStarvationActivation(targetId: string): void {
    const previous = this.starvationActivationRestore.get(targetId);
    if (previous === undefined) return;
    this.starvationActivationRestore.delete(targetId);
    try { this.ctx.switchTab?.(previous); } catch {}
  }

  /**
   * Raster of the view's own composited surface, bounded so a view that cannot
   * produce one falls through to the CDP path instead of stalling the capture at
   * the caller's bound. Returns the encoded bytes plus whether the raster
   * outlived the bound: a timeout is a hung compositor (CAPTURE_TIMEOUT class),
   * not a missing surface, and the caller must not relabel it NO_RENDER_SURFACE.
   *
   * The underlying capturePage promise is shared per WebContents: a raster that
   * never answers leaves its promise pending forever, and issuing a fresh
   * capturePage per request would stack unbounded pending captures on the same
   * wedged compositor. A later call therefore waits on the same in-flight
   * raster under its own bound instead of starting another one.
   *
   * Only ever used for a viewport raster: the native surface holds nothing
   * beyond the visible region, so a clip or a document snapshot has to come from
   * the CDP path that can rasterize past the viewport.
   */
  private async captureNativeViewportRaster(
    wc: Electron.WebContents,
    format: 'png' | 'jpeg',
    quality?: number,
    boundMs: number = NATIVE_VIEWPORT_RASTER_BOUND_MS,
    encodeOptions?: { maxWidth?: number; autoJpeg?: boolean; autoJpegThresholdBytes?: number }
  ): Promise<{ bytes: Buffer | null; timedOut: boolean; uniform?: boolean; format?: 'png' | 'jpeg' }> {
    if (isWebContentsDestroyed(wc)) return { bytes: null, timedOut: false };
    if (typeof wc.capturePage !== 'function') return { bytes: null, timedOut: false };
    const wcId = safeWebContentsId(wc);
    const poisonTtlMs = this.ctx.nativeRasterPoisonTtlMs ?? 15_000;
    if (wcId !== undefined) {
      const poisonedAt = this.nativeRasterPoisoned.get(wcId);
      if (poisonedAt !== undefined) {
        if (Date.now() - poisonedAt < poisonTtlMs) {
          return { bytes: null, timedOut: true };
        }
        // Evict both poison and the wedged in-flight promise once TTL expires so a fresh capturePage() probe can run.
        this.nativeRasterPoisoned.delete(wcId);
        this.nativeRasterInFlight.delete(wcId);
      }
    }
    let pending = wcId !== undefined ? this.nativeRasterInFlight.get(wcId) : undefined;
    if (!pending) {
      pending = wc.capturePage().catch(() => null);
      if (wcId !== undefined) {
        this.nativeRasterInFlight.set(wcId, pending);
        const tracked = pending;
        tracked.then(() => {
          if (this.nativeRasterInFlight.get(wcId) === tracked) {
            this.nativeRasterInFlight.delete(wcId);
            this.nativeRasterPoisoned.delete(wcId);
          }
        }).catch(() => {});
      }
    }
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      const bound = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, Math.max(1, Math.round(boundMs)));
      });
      const image = await Promise.race([pending, bound]);
      if (!image) {
        if (timedOut && wcId !== undefined && this.nativeRasterInFlight.get(wcId) === pending) {
          this.nativeRasterPoisoned.set(wcId, Date.now());
        }
        return { bytes: null, timedOut };
      }
      if (typeof image.isEmpty === 'function' && image.isEmpty()) return { bytes: null, timedOut: false };
      // Sample before encoding: a wedged BeginFrame source can hand back the
      // blank canvas as a well-formed image, and pixels that are one solid
      // color are that failure, not content.
      const uniform = isUniformNativeRaster(image);
      const encoded = encodeNativeRasterImage(image, {
        format,
        quality,
        maxWidth: encodeOptions?.maxWidth,
        autoJpeg: encodeOptions?.autoJpeg,
        autoJpegThresholdBytes: encodeOptions?.autoJpegThresholdBytes,
      });
      return { bytes: encoded.bytes, timedOut: false, uniform, format: encoded.format };
    } catch {
      return { bytes: null, timedOut };
    } finally {
      clearTimeout(timer);
    }
  }
  public async captureVerificationScreenshot(
    rect?: Rectangle,
    tabId?: string,
    paneId?: SplitPaneId,
    options?: {
      format?: 'png' | 'jpeg';
      quality?: number;
      fullPage?: boolean;
      timeoutMs?: number;
      skipQuiescence?: boolean;
      /** Per-artifact byte ceiling of the caller; a full-page PNG above it is delivered as JPEG with a fallbackReason. */
      maxBytes?: number;
      /** Full-page captures taller than this device-pixel height switch to JPEG automatically when caller did not force PNG. */
      autoJpegAboveDevicePx?: number;
    }
  ): Promise<VerificationCaptureEnvelope> {
    const release = this.ctx.holdCapturePresence ? await this.ctx.holdCapturePresence() : undefined;
    try {
      return await this.captureVerificationScreenshotHeld(rect, tabId, paneId, options);
    } finally {
      release?.();
    }
  }

  private async captureVerificationScreenshotHeld(
    rect?: Rectangle,
    tabId?: string,
    paneId?: SplitPaneId,
    options?: {
      format?: 'png' | 'jpeg';
      quality?: number;
      fullPage?: boolean;
      timeoutMs?: number;
      skipQuiescence?: boolean;
      maxBytes?: number;
      autoJpegAboveDevicePx?: number;
    }
  ): Promise<VerificationCaptureEnvelope> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new Error(`Target tab '${targetId}' not found for verification capture`);
    }
    await this.ensureTargetTabReady(targetId, target);
    const effectivePane = paneId || target.focusedPane;
    const isMobile = effectivePane === 'mobile';
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    const targetPaneView = isMobile ? (target.mobileView || target.view) : target.view;
    if (!wc || isWebContentsDestroyed(wc)) {
      throw new Error(`WebContents not available for tab '${targetId}'`);
    }
    const wcId = safeWebContentsId(wc);
    const mode = resolveCaptureMode(rect, options?.fullPage);
    const imageFormat: 'png' | 'jpeg' = options?.format === 'jpeg' ? 'jpeg' : 'png';
    const drainMs = wcId !== undefined && this.cdpDrainingTargets.has(wcId)
      ? await this.waitForShortDrain(wc, wcId, options?.timeoutMs ?? 60_000) : 0;
    const drainingEntry = wcId !== undefined ? this.cdpDrainingTargets.get(wcId) : undefined;
    if (drainingEntry && wcId !== undefined) {
      throw new CaptureError(
        'TARGET_BUSY_DRAINING',
        `Target '${targetId}' is draining a timed-out CDP command; drain the target before capturing`,
        { tabId: targetId, ...buildDrainRefusalDetails(drainingEntry, Date.now(), { wcId }) }
      );
    }
    const boundMs = Math.min(60_000, Math.max(1, options?.timeoutMs ?? 60_000)) - drainMs;
    if (boundMs <= 0) throw new CaptureError('CAPTURE_TIMEOUT', 'Timed out waiting for capture admission');
    // Baseline for the geometry transaction below: a capture that rasterizes beyond
    // the viewport moves the tab's layout viewport, and the caller is entitled to find
    // the tab where it left it. It is the capture's own pre-raster reading, taken
    // inside the temporary attach for a background target because a reading taken
    // while the view is detached reports 0x0 there — and a 0x0 baseline both restores
    // into a fabricated 1x1 viewport and certifies a restore against any later
    // unmeasured reading.
    let surfaceBefore: RenderSurfaceSnapshot | undefined;
    const geometryTouched = mode !== 'viewport';
    if (target.customViewport && target.customViewport.width > 0 && target.customViewport.height > 0) {
      if (targetPaneView && typeof targetPaneView.setBounds === 'function') {
        const origin = typeof targetPaneView.getBounds === 'function' ? targetPaneView.getBounds() : undefined;
        targetPaneView.setBounds({ x: origin?.x || 0, y: origin?.y || 0, width: target.customViewport.width, height: target.customViewport.height });
      }
    } else {
      this.ensurePaneViewBounds(targetPaneView, targetId, effectivePane);
    }

    // A verification capture never foregrounds the target: the visible tab belongs to
    // the user. A background target is attached in place for the raster (below) so the
    // user's active view stays on top. No path switches the visible tab, so nothing has
    // to be restored afterwards.
    const isForeground = targetId === this.ctx.getActiveTabId();

    let captureEnvelope: VerificationCaptureEnvelope | undefined;
    let captureError: Error | undefined;
    let viewportTransaction: CaptureViewportTransaction | undefined;
    let lastPrewarmReceipt: ScrollPrewarmReceipt | undefined;
    let prewarmFailure: string | undefined;
    let lastQuiescence: PreCaptureQuiescenceResult | undefined;
    let sliderHeld = false;
    // Phase clocks: plain Date.now() reads around work that already runs. They ride the
    // envelope and a `capture.timings` lifecycle event so a slow capture names its phase.
    const captureStartedAt = Date.now();
    const phase: CapturePhaseTimings = {
      probeMs: 0, prewarmMs: 0, settleMs: 0, fontsRetryMs: 0, activationMs: 0, rasterMs: 0, encodeMs: 0, restoreMs: 0, totalMs: 0,
    };
    const restoreTimed = async (): Promise<CaptureViewportTransaction | undefined> => {
      const restoreStartedAt = Date.now();
      try {
        return await this.restoreCapturedGeometry(wc, targetId, effectivePane, surfaceBefore);
      } finally {
        phase.restoreMs += Date.now() - restoreStartedAt;
      }
    };
    try {
      captureEnvelope = await this.ctx.withTabAgentWorking(targetId, async () => {
        // Opt-in entry-only frame-liveness telemetry (`ANTIFAN_CAPTURE_ENTRY_PROBE=1`).
        // By default, skip this extra renderer rAF round-trip because `ensureFramesForRaster`
        // performs the authoritative frame-liveness gate right before CDP rasterization.
        if (isForeground && process.env.ANTIFAN_CAPTURE_ENTRY_PROBE === '1') {
          recordLifecycleEvent('capture.frameProbe', {
            at: 'entry',
            tabId: targetId,
            paneId: effectivePane,
            mode,
            probe: await this.probeFrameLiveness(targetId, effectivePane),
          });
        }
        // Screenshot Guard: Temporarily suppress agent overlay & visual cursor during capture
        const preCaptureVisualActivityAt = this.ctx.getLastVisualActivityAt?.(targetId);
        try {
          await this.evalJs(
            `(() => {
              const ov = document.getElementById('__antifan_agent_overlay__');
              if (ov) ov.classList.add('suppressed');
              ${buildScreenshotGuardInstallSnippet()}
            })()`,
            targetId,
            effectivePane
          );
        } catch {}
        const captureAction = async (): Promise<VerificationCaptureEnvelope> => {
          this.assertCaptureSurfacePresent(targetId, effectivePane, targetPaneView, mode);
          // Derive zoom and DPR directly from browser/CDP state inside agent working block (atomic with capture, non-nesting)
          const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : 1.0;
          // The tab's live surface is the only source of capture geometry. A
          // fabricated viewport would rasterize a surface that does not exist and
          // then consume the whole bound instead of reporting why it cannot run.
          let surface: RenderSurfaceSnapshot;
          const probeStartedAt = Date.now();
          try {
            surface = await this.probeRenderSurface(wc, RENDER_SURFACE_PROBE_BOUND_MS);
          } catch (err) {
            if (err instanceof CaptureError && err.code === 'NO_RENDER_SURFACE') throw err;
            // A probe that outlived its bound (or hit a draining target) is a hung compositor,
            // not a missing surface: it keeps its own code so the caller retries instead of
            // concluding the tab cannot render.
            const classified = this.toCaptureError(err, `Render-surface probe on tab '${targetId}' pane '${effectivePane}'`);
            if (classified instanceof CaptureError) throw classified;
            throw new CaptureError(
              'NO_RENDER_SURFACE',
              `Render-surface probe on tab '${targetId}' pane '${effectivePane}' failed: ${err instanceof Error ? err.message : String(err)}`
            );
          } finally {
            phase.probeMs += Date.now() - probeStartedAt;
          }
          // Kept as an explicit comparison rather than the shared predicate: a type
          // predicate narrows the degenerate branch to `never`, and the refusal needs
          // the measured values to name why the surface cannot be captured.
          if (!Number.isFinite(surface.vw) || !Number.isFinite(surface.vh) || surface.vw < 1 || surface.vh < 1) {
            throw new CaptureError(
              'NO_RENDER_SURFACE',
              `Tab '${targetId}' pane '${effectivePane}' has no renderable surface: it reports ${surface.vw}x${surface.vh} CSS px (readyState '${surface.readyState}', hidden ${surface.hidden}, cause ${classifyRenderSurfaceCause(surface)}). ${renderSurfaceRemedy({ cause: classifyRenderSurfaceCause(surface), hostWindowHidden: this.ctx.isWindowRenderable ? !this.ctx.isWindowRenderable() : false }).text}`
            );
          }
          // The geometry baseline is this reading: it is the surface the capture is
          // about to rasterize, measured where the view is presented, so the restore
          // compares against a viewport that really existed.
          surfaceBefore = surface;
          // A window that is not on screen keeps a measurable layout viewport but
          // its compositor never produces a beyond-viewport raster:
          // Page.captureScreenshot with captureBeyondViewport then waits out the
          // whole bound instead of failing (measured: 60s CAPTURE_TIMEOUT after
          // win.hide(), both GPU modes). document.hidden does NOT observe
          // win.hide() here — the renderer still reports visible — so the owning
          // window's presented state is the authoritative signal, with the
          // renderer's own hidden flag kept as a second witness. Viewport capture
          // still rasterizes the existing surface, so the refusal is scoped to
          // clip/full-page.
          if (mode !== 'viewport') {
            const windowPresented = this.ctx.isWindowRenderable ? this.ctx.isWindowRenderable() : true;
            if (!windowPresented) {
              throw new CaptureError(
                'NO_RENDER_SURFACE',
                `Tab '${targetId}' pane '${effectivePane}' cannot rasterize a ${mode} capture: the window is hidden or minimized, so the compositor produces no beyond-viewport surface (${surface.vw}x${surface.vh} CSS px, readyState '${surface.readyState}', cause window-not-presented). ${renderSurfaceRemedy({ cause: 'window-not-presented', hostWindowHidden: true }).text} A viewport capture still works.`
              );
            }
            // Occluded background panes report document.hidden until the capture lift.
            // That flag is only a compositor-gone signal on the already-presented tab.
            if (isForeground && surface.hidden === true) {
              throw new CaptureError(
                'NO_RENDER_SURFACE',
                `Tab '${targetId}' pane '${effectivePane}' cannot rasterize a ${mode} capture: the window is hidden or minimized, so the compositor produces no beyond-viewport surface (${surface.vw}x${surface.vh} CSS px, readyState '${surface.readyState}', cause ${classifyRenderSurfaceCause(surface)}). ${renderSurfaceRemedy({ cause: 'window-not-presented', hostWindowHidden: true }).text} A viewport capture still works.`
              );
            }
          }
          const dpr = surface.dpr;
          let cssViewport = { width: surface.vw, height: surface.vh };
          // Refuse an impossible full-page request before spending the walk and the
          // settle gate on it. The document is measured again after the walk — lazily
          // mounted content can push a legal page past the ceiling, and that later
          // check stays authoritative — but a page that is already over the ceiling
          // cannot become legal by walking it, so the walk would only add ~2 s of
          // staircase scrolling before the same refusal.
          let prewarmOptions: PrewarmWalkOptions | undefined;
          if (mode === 'full-page') {
            const preflightStartedAt = Date.now();
            const preflightHeight = await this.readDocumentScrollHeight(wc);
            phase.probeMs += Date.now() - preflightStartedAt;
            const maxFullPageHeight = fullPageMaxCssHeight(cssViewport.width, dpr * zoom);
            if (
              !Number.isFinite(preflightHeight) ||
              preflightHeight < 1 ||
              preflightHeight > maxFullPageHeight ||
              cssViewport.width > CAPTURE_MAX_DIMENSION
            ) {
              throw new CaptureError(
                'FULLPAGE_CAPTURE_UNSUPPORTED_GEOMETRY',
                `Requested ${mode} capture region ${cssViewport.width}x${preflightHeight} CSS px is outside the supported range on tab '${targetId}': width 1..${CAPTURE_MAX_DIMENSION}, height 1..${maxFullPageHeight} at ${dpr * zoom}x device scale (taller documents are captured in tiles up to that height)`
              );
            }
            prewarmOptions = prewarmOptionsForDocument(preflightHeight, cssViewport.height, maxFullPageHeight);
          }
          // A full-page raster is one compositor snapshot, so lazily mounted
          // content must already be in the document. Walk the page once before
          // the quiescence gate measures it, otherwise the gate certifies a
          // document that then grows during the raster and the capture either
          // misses the tail or allocates a buffer the GPU cannot honour.
          if (mode === 'full-page' && !options?.skipQuiescence) {
            const prewarmStartedAt = Date.now();
            try {
              const prewarmRaw = await this.evalJs(
                buildStaircasePrewarmScript(prewarmOptions),
                targetId,
                effectivePane,
                false,
                PREWARM_EXEC_BUDGET_MS
              );
              lastPrewarmReceipt = normalizeScrollPrewarmResult(prewarmRaw);
            } catch (err: unknown) {
              lastPrewarmReceipt = undefined;
              prewarmFailure = err instanceof Error ? err.message : String(err);
            }
            phase.prewarmMs = Date.now() - prewarmStartedAt;
          }

          if (!options?.skipQuiescence) {
            const settleStartedAt = Date.now();
            const rawTabUrl = this.ctx.getTabUrl?.(targetId) ?? target.state.url ?? safeWebContentsUrl(wc);
            let mutationObserverActive = true;
            if (rawTabUrl) {
              try {
                const host = new URL(rawTabUrl).hostname;
                if (GOOGLE_PROPERTY_HOST_RE.test(host)) mutationObserverActive = false;
              } catch {}
            }
            const latestVisualActivityAt = this.ctx.getLastVisualActivityAt?.(targetId);
            const observedVisualActivityAt =
              preCaptureVisualActivityAt !== undefined && latestVisualActivityAt !== undefined
                ? Math.max(preCaptureVisualActivityAt, latestVisualActivityAt)
                : (latestVisualActivityAt ?? preCaptureVisualActivityAt);
            const effectiveVisualActivityAt =
              lastPrewarmReceipt && lastPrewarmReceipt.steps > 0
                ? Date.now()
                : observedVisualActivityAt;
            let quiescence = await evaluatePreCaptureQuiescence(
              {
                evalJs: (script: string, tId?: string, pId?: 'desktop' | 'mobile') =>
                  this.evalJs(script, tId || targetId, pId || effectivePane),
              },
              targetId,
              effectivePane,
              {
                fullPage: mode === 'full-page',
                surface: mode === 'full-page' ? 'fullPage' : 'viewport',
                adaptive: true,
                lastVisualActivityAt: effectiveVisualActivityAt,
                mutationObserverActive,
              }
            );
            let fontsRetryMs = quiescence.measurements.fontsRetryMs ?? 0;
            if (!quiescence.ready && quiescence.failingPredicate === 'imageIdentityStable') {
              try {
                sliderHeld = true;
                await this.evalJs(
                  CAPTURE_SLIDER_HOLD_SCRIPT,
                  targetId,
                  effectivePane
                );
                quiescence = await evaluatePreCaptureQuiescence(
                  {
                    evalJs: (script: string, tId?: string, pId?: 'desktop' | 'mobile') =>
                      this.evalJs(script, tId || targetId, pId || effectivePane),
                  },
                  targetId,
                  effectivePane,
                  { fullPage: mode === 'full-page', surface: mode === 'full-page' ? 'fullPage' : 'viewport', adaptive: false }
                );
                fontsRetryMs += quiescence.measurements.fontsRetryMs ?? 0;
              } catch {}
            }
            lastQuiescence = quiescence;
            phase.settleMs = Date.now() - settleStartedAt;
            phase.fontsRetryMs = fontsRetryMs;
            if (!quiescence.ready) {
              // `evaluatePreCaptureQuiescence` reports the failing predicate as one of
              // 'documentGenerationSettled' | 'viewportStable' | 'fontsSettled' | 'imagesSettled' |
              // 'imageIdentityStable' | 'layoutStable'; map the two with dedicated capture codes so
              // they stay distinguishable from a generic readiness failure.
              const code = quiescence.failingPredicate === 'imageIdentityStable'
                ? 'IMAGE_IDENTITY_UNSTABLE'
                : quiescence.failingPredicate === 'documentGenerationSettled'
                ? 'DOCUMENT_GENERATION_UNSETTLED'
                : 'CAPTURE_NOT_READY';
              throw new CaptureError(
                code,
                `Pre-capture quiescence predicate '${quiescence.failingPredicate}' failed on tab '${targetId}' pane '${effectivePane}': ${quiescence.reason || 'quiescence not reached'}`
              );
            }
          }

          await this.ensureCdpPageEnabled(wc);
          await this.sendCdpCommand(wc, 'Emulation.setDefaultBackgroundColorOverride', {
            color: { r: 255, g: 255, b: 255, a: 1 },
          }).catch(() => {});

          // cssCaptureSize describes the region Chromium is asked to rasterize:
          // viewport (no clip), clip rect (rect wins over fullPage), or document.
          let cssCaptureSize: { width: number; height: number };
          let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
          if (mode === 'clip' && rect) {
            cssCaptureSize = { width: rect.width, height: rect.height };
            clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
          } else if (mode === 'full-page') {
            const documentScrollHeight = await this.readDocumentScrollHeight(wc);
            cssCaptureSize = { width: cssViewport.width, height: documentScrollHeight };
            clip = { x: 0, y: 0, width: cssViewport.width, height: documentScrollHeight, scale: 1 };
          } else if (mode === 'clip') {
            throw new CaptureError('FULLPAGE_CAPTURE_UNSUPPORTED_GEOMETRY', `Clip capture requires a rectangle on tab '${targetId}'`);
          } else {
            cssCaptureSize = { width: cssViewport.width, height: cssViewport.height };
          }

          const rasterScale = dpr * zoom;
          const autoJpegThreshold = options?.autoJpegAboveDevicePx;
          let effectiveFormat: 'png' | 'jpeg' = imageFormat;
          let effectiveQuality = imageFormat === 'jpeg' ? Math.max(1, Math.min(100, Math.round(options?.quality ?? FULL_PAGE_FALLBACK_JPEG_QUALITY))) : undefined;
          let autoJpegReason: string | undefined;
          if (
            mode === 'full-page' &&
            options?.format === undefined &&
            typeof autoJpegThreshold === 'number' &&
            Number.isFinite(autoJpegThreshold) &&
            autoJpegThreshold > 0 &&
            cssCaptureSize.height * rasterScale > autoJpegThreshold
          ) {
            effectiveFormat = 'jpeg';
            effectiveQuality = Math.max(1, Math.min(100, Math.round(options?.quality ?? FULL_PAGE_FALLBACK_JPEG_QUALITY)));
            autoJpegReason = `Tall full-page (${Math.round(cssCaptureSize.height * rasterScale)}px > ${autoJpegThreshold}px threshold): encoded directly as JPEG ${effectiveQuality}`;
          }

          // Reject unsupported geometry instead of clamping: a clamped capture
          // would silently misrepresent the document region it claims to show.
          if (mode !== 'viewport') {
            const { width, height } = cssCaptureSize;
            const heightLimit = mode === 'full-page' ? fullPageMaxCssHeight(width, dpr * zoom) : CAPTURE_MAX_DIMENSION;
            if (
              !Number.isFinite(width) || !Number.isFinite(height) ||
              width < 1 || height < 1 ||
              width > CAPTURE_MAX_DIMENSION || height > heightLimit
            ) {
              throw new CaptureError(
                'FULLPAGE_CAPTURE_UNSUPPORTED_GEOMETRY',
                `Requested ${mode} capture region ${width}x${height} CSS px is outside the supported range on tab '${targetId}': width 1..${CAPTURE_MAX_DIMENSION}, height 1..${heightLimit}`
              );
            }
          }

          // A viewport raster is exactly what the native view already composites,
          // so ask the view for it before reaching for a fresh copy of the
          // compositor surface. A background target is attached in place for the
          // raster — the window is not presenting it — and Page.captureScreenshot
          // on a surface nobody presents can wait out the whole bound instead of
          // failing; that same hang leaves the target's CDP transport draining,
          // which blocks every later command on it. The native raster is
          // geometry-checked against the measured render surface, so a view that
          // answers with a different size (emulated viewport, scaled pane) falls
          // through to CDP instead of returning mislabeled evidence.
          //
          // ONE bounded Page.captureScreenshot below. No retry tier: a second
          // attempt on a poisoned CDP queue is what wedged the target before.
          //
          // clip/full-page must rasterize from the compositor surface: with
          // fromSurface:false Chromium captures the renderer view, which is
          // bounded by the widget height, so a clip taller than the viewport
          // comes back silently truncated to the viewport (measured: clip
          // 1440x2200 -> raster 1440x900) while the receipt still declares the
          // requested CSS size. The target is activated (or attached via
          // runWithAttachedTabView) before this call, so the surface belongs to
          // the requested tab.
          //
          // `fromSurface` is true for every mode, not only clip/full-page. It is the
          // compositor-surface flag. A target without a surface yields a typed capture
          // error rather than a crash.
          // Re-check right before the dispatch: the refusal above runs before the
          // walk + settle gate (seconds of work), so a window hidden mid-capture
          // would otherwise still reach captureBeyondViewport and wait out the
          // bound — the same 60s hang this guard exists to prevent.
          // Verification capture uses CDP Page.captureScreenshot({ fromSurface: true })
          // as the only raster engine. Native capturePage is uncancelable Mojo: a hung
          // raster used to throw at 4s and poison the WebContents so later calls never
          // reached CDP. Background paths already succeed on this engine;
          // foreground viewport joins them. captureNativeViewportRaster remains for the
          // legacy helper, which still shares in-flight rasters and poisons on timeout.
          //
          // A viewport with no compositor frame to copy must not wait the full outer
          // bound: the probe bound names a missing surface instead of draining CDP.
          const captureHasNoSurface = mode === 'viewport';
          const cdpBoundMs = captureHasNoSurface ? Math.min(boundMs, NO_SURFACE_CAPTURE_PROBE_BOUND_MS) : boundMs;

          if (!isForeground && this.ctx.isTabViewAttached && targetPaneView && !this.ctx.isTabViewAttached(targetPaneView)) {
            throw new CaptureError(
              'NO_RENDER_SURFACE',
              `Tab '${targetId}' pane '${effectivePane}' cannot rasterize a ${mode} capture: its view is not attached to a window, so the compositor produces no surface. Present the view (attach-for-capture) before capturing.`
            );
          }

          if (mode !== 'viewport' && this.ctx.isWindowRenderable && !this.ctx.isWindowRenderable()) {
            throw new CaptureError(
              'NO_RENDER_SURFACE',
              `Tab '${targetId}' pane '${effectivePane}' cannot rasterize a ${mode} capture: the window was hidden or minimized during capture setup, so the compositor produces no beyond-viewport surface. ${renderSurfaceRemedy({ cause: 'window-not-presented', hostWindowHidden: true }).text} A viewport capture still works.`
            );
          }

          const activationStartedAt = Date.now();
          const shouldRaiseForRaster = !isForeground;
          let liftLease: CaptureLiftLease | null = null;
          if (shouldRaiseForRaster && targetPaneView && this.ctx.acquireCaptureLift) {
            liftLease = await this.ctx.acquireCaptureLift(targetPaneView, { budgetMs: cdpBoundMs });
            try {
              await this.evalJs(
                'new Promise(r => { const t = setTimeout(r, 60); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); } })',
                targetId,
                effectivePane
              );
            } catch {}
          }
          let captureRes: { data?: string } | undefined;
          // Set when the page is captured in slices; stitched once the lift lease is released.
          let fullPageSlices: Buffer[] | null = null;
          let deliveredFormat: 'png' | 'jpeg' = effectiveFormat;
          let formatFallbackReason: string | undefined = autoJpegReason;
          let tileCount = 1;

          // Frame-liveness gate: refuse the dispatch when the presenter cannot
          // produce the frame Page.captureScreenshot waits for. Timed-out here
          // (before the command is sent) the target's CDP queue stays clean;
          // timed-out inside the command it is quarantined as draining and
          // every later command waits out the drain window (both measured).
          const rasterStartedAt = Date.now();
          const rasterDeadlineAt = rasterStartedAt + cdpBoundMs;
          let rasterDispatchedAt: number | undefined;
          const dispatchVerificationRaster = async (dispatchOpts?: { boundMs?: number; forceTiledSliceDevicePx?: number }): Promise<{ res?: { data?: string }; slices?: Buffer[] }> => {
            rasterDispatchedAt = Date.now();
            const attemptBoundMs = Math.max(1, dispatchOpts?.boundMs ?? cdpBoundMs);
            const tiledSliceDevicePx = dispatchOpts?.forceTiledSliceDevicePx ?? FULL_PAGE_SLICE_DEVICE_PX;
            const shouldTile = mode === 'full-page' && clip && (
              dispatchOpts?.forceTiledSliceDevicePx !== undefined ||
              shouldUseTiledFullPageCapture(cssCaptureSize.width, cssCaptureSize.height, rasterScale, FULL_PAGE_SINGLE_RASTER_MAX_DEVICE_PX)
            );
            if (shouldTile && clip) {
              // Every tile shares the one raster bound the attempt was granted for.
              const tilePlan = planTiles(cssCaptureSize.height, Math.max(1, Math.floor(tiledSliceDevicePx / rasterScale)));
              const attemptDeadline = Date.now() + attemptBoundMs;
              const slices: Buffer[] = [];
              for (const tile of tilePlan) {
                const remainingMs = attemptDeadline - Date.now();
                if (remainingMs <= 0) {
                  throw new CaptureError(
                    'CAPTURE_TIMEOUT',
                    `Full-page capture on tab '${targetId}' used its ${attemptBoundMs}ms raster bound after ${slices.length} of ${tilePlan.length} tiles`
                  );
                }
                const sliceBoundMs = Math.min(FULL_PAGE_TILE_BOUND_MS, remainingMs);
                const sliceRes = await this.sendCdpCommand<{ data?: string }>(
                  wc,
                  'Page.captureScreenshot',
                  {
                    format: 'png',
                    fromSurface: true,
                    captureBeyondViewport: true,
                    clip: { x: clip.x, y: clip.y + tile.offsetCssY, width: clip.width, height: tile.cssHeight, scale: 1 },
                  },
                  sliceBoundMs
                );
                // One missing tile leaves a hole in the page: the whole capture is empty, never a
                // shorter image under the full-page geometry.
                if (typeof sliceRes?.data !== 'string' || sliceRes.data.length === 0) {
                  slices.length = 0;
                  break;
                }
                slices.push(Buffer.from(sliceRes.data, 'base64'));
              }
              return { slices };
            }
            const res = await this.sendCdpCommand<{ data?: string }>(
              wc,
              'Page.captureScreenshot',
              {
                format: effectiveFormat,
                quality: effectiveFormat === 'jpeg' ? effectiveQuality : undefined,
                fromSurface: true,
                captureBeyondViewport: mode !== 'viewport',
                clip,
              },
              attemptBoundMs
            );
            return { res };
          };

          const reportUnrecoveredTimeout = async (finalErr: unknown): Promise<never> => {
            // Measure compositor liveness BEFORE reassertPresentedView/invalidate mutates the presenter state.
            const postTimeoutProbe =
              isForeground ? await this.probeFrameLiveness(targetId, effectivePane) : 'skipped-background';
            // A timed-out raster can leave the presented pane blank even though the
            // view is still attached: the compositor stopped committing frames.
            // Re-assert restores z-order and invalidates so the user sees the page
            // again instead of a white content box (measured: dienmaycholan.com).
            if (!liftLease) {
              this.ctx.reassertPresentedView?.();
            }
            recordLifecycleEvent('capture.raster', {
              tabId: targetId,
              paneId: effectivePane,
              mode,
              engine: 'surface',
              boundMs: cdpBoundMs,
              outcome: 'timeout',
              postTimeoutProbe,
              window: this.ctx.getWindowPresentationState?.(),
            });
            try {
              if (typeof wc.invalidate === 'function' && !(typeof wc.isDestroyed === 'function' && wc.isDestroyed())) wc.invalidate();
            } catch {}
            throw this.toCaptureError(finalErr, `Page.captureScreenshot (${mode}) on tab '${targetId}'`);
          };

          const tryNativeViewportFallback = async (): Promise<VerificationCaptureEnvelope | null> => {
            if (mode !== 'viewport') return null;
            const native = await this.captureNativeViewportRaster(wc, effectiveFormat, options?.quality);
            recordLifecycleEvent('capture.raster', {
              tabId: targetId,
              paneId: effectivePane,
              mode,
              engine: 'native-fallback',
              outcome: native.timedOut ? 'timeout' : !native.bytes ? 'empty' : native.uniform === true ? 'blank-canvas' : 'fallback-pixels',
              uniform: native.uniform,
              window: this.ctx.getWindowPresentationState?.(),
            });
            if (native.bytes && native.uniform !== true) {
              const nativeFormat = native.format ?? effectiveFormat;
              const fallbackImage = nativeFormat === 'jpeg' ? validateJpegBuffer(native.bytes) : validatePngBuffer(native.bytes);
              const fallbackRaster = { width: fallbackImage.width, height: fallbackImage.height };
              const fallbackCss = fallbackImage.ok ? provenViewportCssSize(fallbackRaster, surface, dpr, zoom) : null;
              if (fallbackCss) {
                cssViewport = fallbackCss;
                cssCaptureSize = fallbackCss;
                return {
                  data: native.bytes.toString('base64'),
                  backend: 'native-fallback',
                  dpr,
                  zoom,
                  cssViewport,
                  cssCaptureSize,
                  rasterSize: fallbackRaster,
                  captureMode: mode,
                  timestamp: Date.now(),
                  format: nativeFormat,
                  prewarm: lastPrewarmReceipt,
                  prewarmError: prewarmFailure,
                  settle: lastQuiescence?.warnings,
                };
              }
            }
            return null;
          };

          let gateRecovered = false;
          let attemptPlan: RasterAttemptPlan | undefined;
          const nowMs = Date.now();
          const winState = this.ctx.getWindowPresentationState?.();
          if (winState?.focused === true && wcId !== undefined) {
            this.paintingHostStickyUntil.delete(wcId);
          }
          const stickyUntil = wcId !== undefined ? (this.paintingHostStickyUntil.get(wcId) ?? 0) : 0;
          let stickyHandled = false;
          if (
            isForeground &&
            !liftLease &&
            Boolean(this.ctx.withPaintingSurface) &&
            winState?.focused !== true &&
            stickyUntil > nowMs
          ) {
            try {
              const painted = await this.ctx.withPaintingSurface!(
                targetId,
                effectivePane,
                async () => await dispatchVerificationRaster({ boundMs: cdpBoundMs }),
                { forcePaintingHost: true }
              );
              phase.activationMs = Date.now() - activationStartedAt;
              if (
                painted &&
                ((painted.res && typeof painted.res.data === 'string' && painted.res.data.length > 0) ||
                  (painted.slices && painted.slices.length > 0))
              ) {
                captureRes = painted.res;
                fullPageSlices = painted.slices ?? null;
                stickyHandled = true;
                if (wcId !== undefined) {
                  this.paintingHostStickyUntil.set(
                    wcId,
                    Date.now() + (this.ctx.paintingHostStickyTtlMs ?? TabDevToolsHost.PAINTING_HOST_STICKY_TTL_MS)
                  );
                }
              } else if (wcId !== undefined) {
                this.paintingHostStickyUntil.delete(wcId);
              }
            } catch (stickyErr: unknown) {
              phase.activationMs = Date.now() - activationStartedAt;
              if (wcId !== undefined) {
                this.paintingHostStickyUntil.delete(wcId);
              }
              if (
                (stickyErr instanceof CaptureError && stickyErr.code === 'TARGET_BUSY_DRAINING') ||
                (stickyErr instanceof Error && 'code' in stickyErr && (stickyErr as { code?: unknown }).code === 'TARGET_STALE')
              ) {
                throw stickyErr;
              }
              if (this.isTimeoutCaptureError(stickyErr)) {
                this.resetHungCdpTransport(wc);
                const nativeEnvelope = await tryNativeViewportFallback();
                if (nativeEnvelope) return nativeEnvelope;
                await reportUnrecoveredTimeout(stickyErr);
              }
            } finally {
              if (rasterDispatchedAt !== undefined) phase.rasterMs = Date.now() - rasterDispatchedAt;
            }
          }
          if (!stickyHandled) {
            try {
              try {
                const gateResult = await this.ensureFramesForRaster(wc, targetId, effectivePane, mode, liftLease, cdpBoundMs, true);
                liftLease = gateResult.liftLease;
                gateRecovered = gateResult.gateRecovered;
              } finally {
                phase.activationMs = Date.now() - activationStartedAt;
              }
              attemptPlan = computeRasterAttemptPlan({
                mode,
                cdpBoundMs,
                isForeground,
                hasPaintingSurface: Boolean(this.ctx.withPaintingSurface),
                hasLiftUpgrade: Boolean(liftLease && !liftLease.released && liftLease.origin === 'capture-host'),
                gateRecovered,
                deviceHeight: cssCaptureSize.height * rasterScale,
              });
              const rasterOut = await dispatchVerificationRaster({ boundMs: attemptPlan.firstAttemptBoundMs });
              captureRes = rasterOut.res;
              fullPageSlices = rasterOut.slices ?? null;
              if (isForeground && wcId !== undefined) {
                this.paintingHostStickyUntil.delete(wcId);
              }
            } catch (err) {
            // Frame refusal occurs before dispatch: do not classify it as a
            // raster timeout or probe again. First, if the host provides a scoped
            // painting surface (e.g., an off-screen painting host for an occluded
            // or docked window, torn down immediately in finally so idle GPU stays
            // unchanged), retry once on that surface. Otherwise fall through to the
            // bounded native viewport raster tier.
            if (err instanceof CaptureError && err.code === 'CAPTURE_FRAME_STARVATION') {
              let recoveredViaPaintingHost = false;
              if (this.ctx.withPaintingSurface) {
                if (liftLease && !liftLease.released) {
                  try { liftLease.release('painting-surface-retry'); } catch {}
                }
                liftLease = null;
                try {
                  const painted = await this.ctx.withPaintingSurface(targetId, effectivePane, async () => {
                    if ((await this.probeFrameLiveness(targetId, effectivePane, true)) === true) {
                      return await dispatchVerificationRaster();
                    }
                    return null;
                  }, { forcePaintingHost: true });
                  if (painted) {
                    captureRes = painted.res;
                    fullPageSlices = painted.slices ?? null;
                    recoveredViaPaintingHost = true;
                    if (isForeground && wcId !== undefined) {
                      this.paintingHostStickyUntil.set(
                        wcId,
                        Date.now() + (this.ctx.paintingHostStickyTtlMs ?? TabDevToolsHost.PAINTING_HOST_STICKY_TTL_MS)
                      );
                    }
                  }
                } catch (paintErr: unknown) {
                  if (
                    (paintErr instanceof CaptureError && paintErr.code === 'TARGET_BUSY_DRAINING') ||
                    (paintErr instanceof Error && 'code' in paintErr && (paintErr as { code?: unknown }).code === 'TARGET_STALE')
                  ) {
                    throw paintErr;
                  }
                }
              }
              if (!recoveredViaPaintingHost) {
                const nativeEnvelope = await tryNativeViewportFallback();
                if (nativeEnvelope) return nativeEnvelope;
                throw err;
              }
            } else {
              const remainingMs = rasterDeadlineAt - Date.now();
              if (attemptPlan?.allowRecovery && this.isTimeoutCaptureError(err) && remainingMs >= 500) {
                this.resetHungCdpTransport(wc);
                recordLifecycleEvent('capture.raster', {
                  tabId: targetId,
                  paneId: effectivePane,
                  mode,
                  engine: 'surface',
                  boundMs: attemptPlan.firstAttemptBoundMs,
                  outcome: 'early-timeout-recovery',
                  strategy: attemptPlan.recoveryStrategy,
                  remainingMs,
                  window: this.ctx.getWindowPresentationState?.(),
                });
                const reEnableCdpDomain = async (cmdBoundMs: number) => {
                  const bounded = Math.max(250, Math.min(2_000, cmdBoundMs));
                  await this.ensureCdpPageEnabled(wc, bounded);
                  await this.sendCdpCommand(
                    wc,
                    'Emulation.setDefaultBackgroundColorOverride',
                    { color: { r: 255, g: 255, b: 255, a: 1 } },
                    bounded
                  ).catch(() => {});
                };
                const retrySlicePx =
                  mode === 'full-page' && cssCaptureSize.height * rasterScale > FULL_PAGE_RETRY_SLICE_DEVICE_PX
                    ? FULL_PAGE_RETRY_SLICE_DEVICE_PX
                    : undefined;
                let recoveryOut: { res?: { data?: string }; slices?: Buffer[] } | undefined;
                let recoveryError: unknown;
                try {
                  if (attemptPlan.recoveryStrategy === 'painting-host' && this.ctx.withPaintingSurface) {
                    if (liftLease && !liftLease.released) {
                      try { liftLease.release('early-timeout-painting-host'); } catch {}
                    }
                    liftLease = null;
                    recoveryOut = await this.ctx.withPaintingSurface(targetId, effectivePane, async () => {
                      const rem = Math.max(500, rasterDeadlineAt - Date.now());
                      await reEnableCdpDomain(rem);
                      return await dispatchVerificationRaster({ boundMs: rem, forceTiledSliceDevicePx: retrySlicePx });
                    }, { forcePaintingHost: true });
                  } else if (attemptPlan.recoveryStrategy === 'in-window-lift' && liftLease && !liftLease.released) {
                    const rem = Math.max(500, rasterDeadlineAt - Date.now());
                    liftLease.upgradeToInWindow({ budgetMs: rem });
                    await this.evalJs(
                      'new Promise(r => { const t = setTimeout(r, 60); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); } })',
                      targetId,
                      effectivePane
                    ).catch(() => {});
                    await reEnableCdpDomain(rem);
                    recoveryOut = await dispatchVerificationRaster({ boundMs: Math.max(500, rasterDeadlineAt - Date.now()), forceTiledSliceDevicePx: retrySlicePx });
                  } else if (attemptPlan.recoveryStrategy === 'tiled-retry') {
                    const rem = Math.max(500, rasterDeadlineAt - Date.now());
                    await reEnableCdpDomain(rem);
                    recoveryOut = await dispatchVerificationRaster({ boundMs: rem, forceTiledSliceDevicePx: FULL_PAGE_RETRY_SLICE_DEVICE_PX });
                  }
                } catch (recErr: unknown) {
                  recoveryError = recErr;
                }
                const hasRecoveryData = Boolean(
                  (recoveryOut?.res && typeof recoveryOut.res.data === 'string' && recoveryOut.res.data.length > 0) ||
                  (recoveryOut?.slices && recoveryOut.slices.length > 0)
                );
                if (hasRecoveryData && recoveryOut) {
                  captureRes = recoveryOut.res;
                  fullPageSlices = recoveryOut.slices ?? null;
                  if (isForeground && attemptPlan.recoveryStrategy === 'painting-host' && wcId !== undefined) {
                    this.paintingHostStickyUntil.set(
                      wcId,
                      Date.now() + (this.ctx.paintingHostStickyTtlMs ?? TabDevToolsHost.PAINTING_HOST_STICKY_TTL_MS)
                    );
                  }
                } else {
                  const nativeEnvelope = await tryNativeViewportFallback();
                  if (nativeEnvelope) return nativeEnvelope;
                  await reportUnrecoveredTimeout(recoveryError ?? err);
                }
              } else {
                await reportUnrecoveredTimeout(err);
              }
            }
            } finally {
              if (rasterDispatchedAt !== undefined) phase.rasterMs = Date.now() - rasterDispatchedAt;
              if (liftLease && !liftLease.released) {
                liftLease.release('raster-finished');
              }
              if (liftLease) {
                try { this.ctx.reassertPresentedView?.(); } catch {}
              }
            }
          }
          recordLifecycleEvent('capture.raster', {
            tabId: targetId,
            paneId: effectivePane,
            mode,
            engine: 'surface',
            boundMs: cdpBoundMs,
            ms: Date.now() - rasterStartedAt,
          });

          const encodeStartedAt = Date.now();
          if (fullPageSlices && fullPageSlices.length > 0) {
            const finalized = await finalizeFullPageTiles(fullPageSlices, { format: effectiveFormat, quality: effectiveQuality, maxBytes: options?.maxBytes });
            if (!finalized) {
              throw new CaptureError('CAPTURE_PNG_UNDECODABLE', `Full-page tiles on tab '${targetId}' could not be stitched: a tile is not a supported PNG, the widths differ, or the composed image exceeds the pixel budget`);
            }
            captureRes = { data: finalized.data.toString('base64') };
            deliveredFormat = finalized.format;
            formatFallbackReason = finalized.fallbackReason ?? autoJpegReason;
            tileCount = finalized.tileCount;
          } else if (mode === 'full-page' && effectiveFormat === 'png' && options?.maxBytes !== undefined && typeof captureRes?.data === 'string' && Buffer.byteLength(captureRes.data, 'base64') > options.maxBytes) {
            const finalized = await finalizeFullPageTiles([Buffer.from(captureRes.data, 'base64')], { format: 'png', maxBytes: options.maxBytes });
            if (finalized) {
              captureRes = { data: finalized.data.toString('base64') };
              deliveredFormat = finalized.format;
              formatFallbackReason = finalized.fallbackReason ?? autoJpegReason;
            }
          }
          if (!captureRes || typeof captureRes.data !== 'string' || captureRes.data.length === 0) {
            throw new CaptureError('CAPTURE_EMPTY_PAYLOAD', `CDP Page.captureScreenshot returned an empty payload on tab '${targetId}'`);
          }
          const bytes = Buffer.from(captureRes.data, 'base64');
          const image = deliveredFormat === 'jpeg' ? validateJpegBuffer(bytes) : validatePngBuffer(bytes);
          if (!image.ok) {
            const fallback = deliveredFormat === 'jpeg' ? 'CAPTURE_JPEG_UNDECODABLE' : 'CAPTURE_PNG_UNDECODABLE';
            throw new CaptureError(
              image.code ?? fallback,
              `CDP Page.captureScreenshot payload on tab '${targetId}' failed ${deliveredFormat.toUpperCase()} validation (${image.code ?? fallback}, ${bytes.length} bytes)`
            );
          }
          const rasterSize = { width: image.width, height: image.height };
          // A viewport raster proves which reading of the surface it covers: an overflowing
          // mobile-emulated page lays out wider than the device it rasterizes.
          if (mode === 'viewport') {
            const provenCss = provenViewportCssSize(rasterSize, surface, dpr, zoom);
            if (provenCss) {
              cssViewport = provenCss;
              cssCaptureSize = provenCss;
            }
          }
          if (!rasterMatchesCss(rasterSize, cssCaptureSize, dpr, zoom)) {
            throw new CaptureError(
              'CAPTURE_SCALE_MISMATCH',
              `Raster ${rasterSize.width}x${rasterSize.height} does not match CSS capture ${cssCaptureSize.width}x${cssCaptureSize.height} at dpr ${dpr} x zoom ${zoom} on tab '${targetId}'`
            );
          }

          phase.encodeMs = Date.now() - encodeStartedAt;
          return {
            data: captureRes.data,
            backend: 'cdp',
            dpr,
            zoom,
            cssViewport,
            cssCaptureSize,
            rasterSize,
            captureMode: mode,
            timestamp: Date.now(),
            format: deliveredFormat,
            ...(formatFallbackReason ? { fallbackReason: formatFallbackReason } : {}),
            ...(tileCount > 1 ? { tiles: { count: tileCount, stitched: true as const } } : {}),
            // The walk's receipt travels with the evidence: a caller reading a
            // full-page capture needs to know whether the document was fully
            // materialized or whether a growth ceiling stopped the walk early.
            prewarm: lastPrewarmReceipt,
            prewarmError: prewarmFailure,
            // What the settle gate had to tolerate: a page with a rotating banner, a
            // permanently broken ad image, or a late-settling layout is capturable, but
            // the receipt has to say so rather than report a clean document.
            settle: lastQuiescence?.warnings,
          };
        };

        const paneDetached = Boolean(targetPaneView && this.ctx.isTabViewAttached && !this.ctx.isTabViewAttached(targetPaneView));
        if ((!isForeground || paneDetached) && this.ctx.runWithAttachedTabView && targetPaneView) {
          return await this.ctx.runWithAttachedTabView(
            targetPaneView,
            async () => {
              if (target.customViewport && target.customViewport.width > 0 && target.customViewport.height > 0) {
                if (targetPaneView && typeof targetPaneView.setBounds === 'function') {
                  const origin = typeof targetPaneView.getBounds === 'function' ? targetPaneView.getBounds() : undefined;
                  targetPaneView.setBounds({ x: origin?.x || 0, y: origin?.y || 0, width: target.customViewport.width, height: target.customViewport.height });
                }
              }
              try {
                await this.evalJs('new Promise(r => { const t = setTimeout(r, 60); if (typeof requestAnimationFrame === "function") { requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); } })', targetId, effectivePane);
                // Hidden mutations now flush on visibilitychange. The double-frame barrier,
                // quiescence samples and raster frame gate cover the attach without a blind sleep.
                if (options?.skipQuiescence) await delay(120);
              } catch {}
              try {
                return await captureAction();
              } finally {
                // The pane presents a measurable surface only while it is attached
                // (`layOutDetachedView` sized it above), so the restore runs — and
                // proves itself by re-measuring — on the same presented surface the
                // baseline was read from. After the release the reading would be a
                // detached view's 0x0, which proves nothing about the restore.
                if (geometryTouched) viewportTransaction = await restoreTimed();
              }
            },
            isMobile
          );
        }
        return await captureAction();
      });
    } catch (err) {
      captureError = this.toCaptureError(err, `Verification capture on tab '${targetId}'`);
    } finally {
      try {
        await this.evalJs(
          `(() => {
            ${sliderHeld ? `try { ${CAPTURE_SLIDER_RELEASE_SCRIPT}; } catch {}` : ''}
            const ov = document.getElementById('__antifan_agent_overlay__');
            if (ov) ov.classList.remove('suppressed');
            const st = document.getElementById('__antifan_screenshot_guard__');
            if (st) st.remove();
          })()`,
          targetId,
          effectivePane
        );
      } catch {}
      this.restoreAfterStarvationActivation(targetId);
      // Guaranteed white background override clear with drain bypass
      try {
        const sendDirectBgClear = async () => {
          if (!isWebContentsDestroyed(wc) && wc.debugger && wc.debugger.isAttached()) {
            await wc.debugger.sendCommand('Emulation.setDefaultBackgroundColorOverride', {}).catch(() => {});
          }
        };
        if (this.isWebContentsDraining(wc)) {
          await sendDirectBgClear();
        } else {
          await this.sendCdpCommand(wc, 'Emulation.setDefaultBackgroundColorOverride').catch(async () => {
            await sendDirectBgClear();
          });
        }
      } catch {}
      // Unconditionally restore real layout for the active tab view
      try {
        this.ctx.updateLayout?.();
      } catch (err) {
        console.warn('[tab-devtools-host] Layout restore failed in captureVerificationScreenshot finally:', err);
      }
    }
    // The restore and its verification run where the surface is real: inside the
    // temporary attach for a background target (above), directly for a foreground
    // one. A geometry-touching capture that measured no baseline has
    // nothing to restore against, so it reports no transaction at all instead of
    // clamping an invented 1x1 viewport or certifying two unmeasured readings as
    // restored.
    if (geometryTouched && !viewportTransaction) {
      viewportTransaction = await restoreTimed();
    }
    phase.totalMs = Date.now() - captureStartedAt;
    recordLifecycleEvent('capture.timings', {
      tabId: targetId,
      paneId: effectivePane,
      mode,
      outcome: captureError ? (captureError instanceof CaptureError ? captureError.code : 'error') : 'ok',
      ...phase,
      prewarmSteps: lastPrewarmReceipt?.steps,
      prewarmInPageMs: lastPrewarmReceipt?.elapsedMs,
      prewarmStopped: lastPrewarmReceipt?.stoppedReason,
      prewarmEndHeight: lastPrewarmReceipt?.endHeight,
    });
    if (viewportTransaction && !viewportTransaction.restored && !viewportTransaction.deferred) {
      // Restore failure is the measured white-pane path: the layout viewport
      // stayed at the capture size and the compositor stopped committing
      // (Google Sheets, 3000x1420 left vs 2400x1136). Re-assert before the
      // throw so the user is not left staring at a blank content box.
      try { this.ctx.reassertPresentedView?.(); } catch {}
      throw new CaptureError(
        'CAPTURE_VIEWPORT_NOT_RESTORED',
        `Capture on tab '${targetId}' left the layout viewport at ${viewportTransaction.after ? `${viewportTransaction.after.width}x${viewportTransaction.after.height}` : 'an unmeasurable size'} after ${viewportTransaction.attempts} restore attempts (expected ${viewportTransaction.before ? `${viewportTransaction.before.width}x${viewportTransaction.before.height}` : 'unknown'})`,
        {
          tabId: targetId,
          paneId: effectivePane,
          expectedWidth: viewportTransaction.before?.width,
          expectedHeight: viewportTransaction.before?.height,
          observedWidth: viewportTransaction.after?.width,
          observedHeight: viewportTransaction.after?.height,
          attempts: viewportTransaction.attempts,
          causeCapture: captureError
            ? { code: captureError instanceof CaptureError ? captureError.code : undefined, message: captureError.message }
            : undefined,
        }
      );
    }
    if (captureError) throw captureError;
    if (!captureEnvelope) {
      throw new Error(`Verification capture on tab '${targetId}' produced no envelope and no error`);
    }
    if (viewportTransaction) captureEnvelope.viewportTransaction = viewportTransaction;
    captureEnvelope.timings = { ...phase };
    return captureEnvelope;
  }

  /**
   * Restores a tab's layout viewport and scroll offset after the target has been
   * drained. The transport rejects CDP commands while a timed-out command is
   * still draining, so the post-capture restore runs here — on the fresh
   * attachment — instead of inside the capture that timed out.
   */
  public async reapplyTabGeometry(
    tabId: string,
    paneId: SplitPaneId | undefined,
    before: { width: number; height: number; scrollX: number; scrollY: number }
  ): Promise<CaptureViewportTransaction> {
    const target = this.ctx.getTabRecord(tabId);
    if (!target) {
      throw new Error(`Target tab '${tabId}' not found for geometry restore`);
    }
    const effectivePane = paneId || target.focusedPane;
    const wc = this.ctx.getTabWebContents(tabId, effectivePane);
    if (!wc || wc.isDestroyed()) {
      throw new Error(`WebContents not available for tab '${tabId}'`);
    }
    const targetPaneView = effectivePane === 'mobile' ? target.mobileView || target.view : target.view;
    return this.applyGeometryRestore({
      wc,
      targetId: tabId,
      effectivePane,
      targetPaneView,
      customViewport: target.customViewport,
      before: { vw: before.width, vh: before.height, dpr: 1, scrollX: before.scrollX, scrollY: before.scrollY, docH: 0, readyState: 'complete', hidden: false },
    });
  }

  /**
   * Restores the layout geometry a clip/full-page capture moved, on the surface that
   * capture measured its baseline on: the caller runs this while that surface is
   * presented (inside the temporary attach for a background target), so the
   * re-measure that proves the restore reads the same surface the baseline described.
   *
   * A capture that never measured a baseline has nothing to restore against, so the
   * restore is skipped deliberately and no transaction is reported — the alternative
   * would be restoring to an invented 1x1 viewport. `undefined` therefore means "no
   * transaction to report", never "restored".
   *
   * A draining transport cannot carry the restore commands, so the transaction is
   * reported as deferred for the caller to reapply after the drain.
   *
   * A restore whose own command drove the transport into draining is the one case
   * this caller finishes itself: the capture is still holding the surface the
   * baseline was read from, so it drains the target and re-applies once there. Every
   * capture consumer then gets a proven restore or a plain failure (which throws
   * CAPTURE_VIEWPORT_NOT_RESTORED and sends the port through its drain-and-reapply
   * recovery), never a deferred transaction that consumers which only read the bytes
   * would accept with the geometry still unproven.
   */
  private async restoreCapturedGeometry(
    wc: Electron.WebContents,
    tabId: string,
    pane: SplitPaneId | undefined,
    before: RenderSurfaceSnapshot | undefined
  ): Promise<CaptureViewportTransaction | undefined> {
    if (!hasMeasuredSurface(before)) return undefined;
    if (this.isWebContentsDraining(wc)) {
      return {
        before: { width: before.vw, height: before.vh, scrollX: before.scrollX, scrollY: before.scrollY },
        after: null,
        restored: false,
        attempts: 0,
        deferred: true,
      };
    }
    const target = this.ctx.getTabRecord(tabId);
    if (!target) return undefined;
    const restore = (): Promise<CaptureViewportTransaction> =>
      this.applyGeometryRestore({
        wc,
        targetId: tabId,
        effectivePane: pane,
        targetPaneView: pane === 'mobile' ? target.mobileView || target.view : target.view,
        customViewport: target.customViewport,
        before,
      });
    const first = await restore();
    if (!first.deferred) return first;
    // Default bound: the transport's own draining quarantine, after which it resets
    // the debugger session for the next command anyway.
    const drain = await this.drainTarget(tabId, pane);
    const second = drain.ok ? await restore() : undefined;
    const attempts = first.attempts + (second?.attempts ?? 0);
    if (second?.restored) return { ...second, attempts };
    return {
      before: first.before,
      after: second?.after ?? first.after,
      restored: false,
      attempts,
    };
  }

  /**
   * Puts the tab's layout viewport and scroll offset back where the capture found
   * them, then proves it by re-measuring. Two bounded attempts: the first restores
   * the tab's own emulation state, the second forces the measured geometry back.
   * A failed verification is reported, never assumed away.
   */
  private async applyGeometryRestore(args: {
    wc: Electron.WebContents;
    targetId: string;
    effectivePane: SplitPaneId | undefined;
    targetPaneView: Electron.WebContentsView | null | undefined;
    customViewport: { width: number; height: number } | undefined;
    before: RenderSurfaceSnapshot;
  }): Promise<CaptureViewportTransaction> {
    // A baseline that was never measured cannot be restored to: the forced second
    // attempt would clamp it into a fabricated 1x1 override, and the comparison would
    // then pass against any degenerate reading. Refuse instead, claiming no
    // expectation and no restoration, so the caller treats the geometry as unproven
    // rather than restored.
    if (!hasMeasuredSurface(args.before)) {
      return { before: null, after: null, restored: false, attempts: 0 };
    }
    const before = {
      width: args.before.vw,
      height: args.before.vh,
      scrollX: args.before.scrollX,
      scrollY: args.before.scrollY,
    };
    const bound = RENDER_SURFACE_PROBE_BOUND_MS;
    let after: RenderSurfaceSnapshot | undefined;
    let attempts = 0;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      attempts = attempt;
      try {
        if (attempt === 1) {
          if (args.customViewport && args.customViewport.width > 0 && args.customViewport.height > 0) {
            await this.sendCdpCommand(args.wc, 'Emulation.setDeviceMetricsOverride', deviceMetricsOverrideParams({
              width: Math.max(1, Math.round(args.customViewport.width)),
              height: Math.max(1, Math.round(args.customViewport.height)),
              deviceScaleFactor: args.before.dpr || 1,
              mobile: false,
            }));
          } else {
            await this.sendCdpCommand(args.wc, 'Emulation.clearDeviceMetricsOverride');
          }
        } else {
          await this.sendCdpCommand(args.wc, 'Emulation.setDeviceMetricsOverride', deviceMetricsOverrideParams({
            width: Math.max(1, Math.round(before.width)),
            height: Math.max(1, Math.round(before.height)),
            deviceScaleFactor: args.before.dpr || 1,
            mobile: false,
          }));
        }
        const isAttached = (this.ctx.isTabViewAttached && this.ctx.isTabViewAttached(args.targetPaneView)) || args.targetId === this.ctx.getActiveTabId();
        if (args.customViewport && args.customViewport.width > 0 && args.customViewport.height > 0) {
          if (isAttached) {
            if (args.targetId === this.ctx.getActiveTabId()) {
              this.ctx.updateLayout?.();
            } else {
              this.ctx.applyTabDeviceEmulation?.(args.targetId);
            }
          }
        } else if (isAttached) {
          this.ctx.updateLayout?.();
        }
        await this.sendCdpCommand(
          args.wc,
          'Runtime.evaluate',
          {
            expression: `window.scrollTo({ left: ${before.scrollX}, top: ${before.scrollY}, behavior: 'instant' })`,
            returnByValue: true,
          },
          bound
        ).catch(() => {});
        const reading = await this.probeRenderSurface(args.wc, bound);
        // Only a reading taken on a presented surface describes the viewport: a
        // detached view reports 0x0, which is no measurement at all and can neither
        // prove nor disprove the restore, so it is never compared. `after` keeps the
        // last reading that was actually taken.
        if (hasMeasuredSurface(reading)) {
          after = reading;
          if (Math.abs(reading.vw - before.width) <= 1 && Math.abs(reading.vh - before.height) <= 1) {
            return {
              before,
              after: { width: reading.vw, height: reading.vh, scrollX: reading.scrollX, scrollY: reading.scrollY },
              restored: true,
              attempts,
            };
          }
        }
      } catch {
        // A failed restore attempt is retried once with the measured geometry;
        // the verification below decides the outcome.
      }
      // A restore command that outlives its bound leaves the transport draining, and
      // the transport then refuses every later command - this attempt's re-measure and
      // the whole forced attempt - with TARGET_BUSY_DRAINING until the stuck command
      // settles. Measured after a ~13000 CSS px full-page raster on a background agent
      // tab: the scrollTo outlived its 3s bound while the renderer was still busy, the
      // re-measure was refused, and the forced attempt failed the same way, so the
      // capture reported a viewport it never got to read. That geometry is unproven,
      // not unrestorable: the transaction is deferred for the caller to drain and
      // re-apply, and nothing here counts as restored.
      if (this.isWebContentsDraining(args.wc)) {
        return {
          before,
          after: after ? { width: after.vw, height: after.vh, scrollX: after.scrollX, scrollY: after.scrollY } : null,
          restored: false,
          attempts,
          deferred: true,
        };
      }
    }
    return {
      before,
      after: after ? { width: after.vw, height: after.vh, scrollX: after.scrollX, scrollY: after.scrollY } : null,
      restored: false,
      attempts,
    };
  }

  public async getDom(selector?: string, tabId?: string, paneId?: SplitPaneId): Promise<string> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) throw new CapabilityError('TARGET_STALE', `No such tab: ${targetId}`, { cause: 'tab-gone', tabId: targetId });
    await this.ensureTargetTabReady(targetId, target);
    const effectivePane = paneId || target.focusedPane;
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) {
      throw new CapabilityError('TARGET_STALE', `Tab ${targetId} has no live web contents in pane ${effectivePane}`, { cause: 'tab-gone', tabId: targetId });
    }
    const openDialog = this.jsDialogs.get(wc.id);
    if (openDialog) throw dialogOpenError(openDialog, targetId);
    return this.ctx.withTabAgentWorking(targetId, async () => {
      const script = selector
        ? `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            return el ? el.outerHTML : '';
          })()`
        : `(() => document.documentElement ? document.documentElement.outerHTML : '')()`;
      const execute = (): Promise<string> =>
        withEvalCeiling({
          wc,
          label: 'dom dump',
          softBudgetMs: this.ctx.evalSoftBudgetMs ?? EVAL_JS_DEFAULT_TIMEOUT_MS,
          work: () => wc.executeJavaScript(script),
          terminate: (target) => this.sendCdpCommand(target, 'Runtime.terminateExecution', {}).catch(() => undefined),
        });
      // A dump of a tab that is not the one on screen runs against an attached view, the way
      // `evalJs` and the render-surface probe already do: with its view detached the page has
      // no live surface, and the dump then waits out the whole eval ceiling instead of
      // answering - an agent bound to a background tab could not read it at all.
      const paneView = effectivePane === 'mobile' ? (target.mobileView || target.view) : target.view;
      const isActiveTarget = targetId === this.ctx.getActiveTabId();
      const paneDetached = Boolean(paneView && this.ctx.isTabViewAttached && !this.ctx.isTabViewAttached(paneView));
      const windowOccluded = this.ctx.isWindowRenderable ? !this.ctx.isWindowRenderable() : false;
      if ((!isActiveTarget || paneDetached || windowOccluded) && paneView && this.ctx.runWithAttachedTabView) {
        const isMobilePane = effectivePane === 'mobile' && Boolean(target.mobileView);
        return await this.ctx.runWithAttachedTabView(paneView, execute, isMobilePane, { lingerMs: READ_COMMAND_ATTACH_LINGER_MS });
      }
      return await execute();
    });
  }

  public async evalJs(
    expression: string,
    tabId?: string,
    paneId?: SplitPaneId,
    userGesture = false,
    timeoutMs = EVAL_JS_DEFAULT_TIMEOUT_MS
  ): Promise<unknown> {
    const softBudgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : EVAL_JS_DEFAULT_TIMEOUT_MS;
    const hardBudgetMs = Math.max(softBudgetMs + 3000, Math.round(softBudgetMs * 2.5));
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) throw new CapabilityError('TARGET_STALE', `No such tab: ${targetId}`, { cause: 'tab-gone', tabId: targetId });
    await this.ensureTargetTabReady(targetId, target);
    const effectivePane = paneId || target.focusedPane;
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || isWebContentsDestroyed(wc)) {
      throw new CapabilityError('TARGET_STALE', `Tab ${targetId} has no live web contents in pane ${effectivePane}`, { cause: 'tab-gone', tabId: targetId });
    }
    const wcId = safeWebContentsId(wc);
    const openDialog = wcId !== undefined ? this.jsDialogs.get(wcId) : undefined;
    if (openDialog) throw dialogOpenError(openDialog, targetId);
    return this.ctx.withTabAgentWorking(targetId, async () => {
      const execute = async (): Promise<unknown> => {
        const wrapped = `(async () => {
        ${SERIALIZE_CIRCULAR_SAFE_SOURCE}
        ${NORMALIZE_THROWN_SOURCE}
        try {
          // In-page execution budget guard
          const execBudgetMs = ${JSON.stringify(softBudgetMs)};
          const exprPreview = ${JSON.stringify(expression.replace(/\s+/g, ' ').trim().slice(0, 80))};
          const execPromise = (async () => (0, eval)(${JSON.stringify(expression)}))();
          let timer;
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Evaluation timed out after ' + execBudgetMs + 'ms (tab visibility: ' + (typeof document !== 'undefined' && document.hidden ? 'hidden' : 'visible') + ')' + (exprPreview ? ' [' + exprPreview + ']' : ''))), execBudgetMs);
          });
          const result = await Promise.race([execPromise, timeoutPromise]).finally(() => clearTimeout(timer));
          return serializeCircularSafe(result);
        } catch (err) {
          const thrown = normalizeThrown(err);
          // Timeouts keep their own identity: a hung page is not a page exception.
          if (/^Evaluation timed out after \\d+ms/.test(thrown.message)) throw thrown;
          return {
            ${JSON.stringify(EVAL_THROWN_KEY)}: {
              name: err !== null && (typeof err === 'object' || typeof err === 'function') && typeof err.name === 'string' && err.name ? err.name : 'Error',
              message: thrown.message,
              stack: typeof thrown.stack === 'string' ? thrown.stack : ''
            }
          };
        }
      })()`;
        // The wrapper answers a page exception as data, not as a rejection: Electron's
        // rejection keeps only a bare message, so the name and the first stack frame the
        // caller needs would be lost on the way out.
        const failFromThrown = (value: unknown): void => {
          const thrown = readEvalThrown(value);
          if (thrown) throw evalExceptionError(thrown, targetId);
        };
        const runViaCdp = async (): Promise<unknown> => {
          const cdpRes = await this.sendCdpCommand<{
            result?: { value?: unknown };
            exceptionDetails?: { text?: string; exception?: { description?: string } };
          }>(wc, 'Runtime.evaluate', {
            expression: `(${wrapped})`,
            returnByValue: true,
            awaitPromise: true,
            userGesture,
            // The default 10s CDP bound would cut a 15s eval before its own in-page guard answers.
          }, hardBudgetMs);
          if (cdpRes?.exceptionDetails) {
            const detail = cdpRes.exceptionDetails.exception?.description || cdpRes.exceptionDetails.text || 'CDP evaluation exception';
            throw new Error(detail);
          }
          failFromThrown(cdpRes?.result?.value);
          return cdpRes?.result?.value;
        };
        const isPolicyRefusal = (msg: string): boolean =>
          msg.includes('Trusted Type') ||
          msg.includes('CSP') ||
          msg.includes('Content Security Policy') ||
          msg.includes('violates this document');
        let raw: unknown;
        try {
          raw = await wc.executeJavaScript(wrapped, userGesture);
        } catch (err: unknown) {
          if (sawMainFrameNavUrl !== undefined) {
            throw navigatedError(sawMainFrameNavUrl);
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (isPolicyRefusal(msg)) return await runViaCdp();
          throw err;
        }
        const thrown = readEvalThrown(raw);
        if (!thrown) return raw;
        if (sawMainFrameNavUrl !== undefined) {
          throw navigatedError(sawMainFrameNavUrl);
        }
        if (isPolicyRefusal(thrown.message)) return await runViaCdp();
        throw evalExceptionError(thrown, targetId);
      };

      let sawMainFrameNavUrl: string | undefined;
      let navGraceTimer: ReturnType<typeof setTimeout> | undefined;
      // A typed refusal, never a result-shaped object: callers parse eval results as their own
      // measurements and would read a stand-in object as data.
      const navigatedError = (url: string): CapabilityError =>
        new CapabilityError('TARGET_STALE', `Tab ${targetId} navigated to ${url || 'a new document'} while the script ran; its result belonged to the document that was replaced`, { cause: 'navigated-away', tabId: targetId, newUrl: url });
      const { promise: navPromise, reject: navReject } = Promise.withResolvers<never>();
      const onDidStartNav = (_event: unknown, url?: string, isInPlace?: boolean, isMainFrame?: boolean): void => {
        // Sub-frame loads and same-document moves (pushState, hash) keep the script's context.
        if (isMainFrame === false || isInPlace === true) return;
        const nextUrl = typeof url === 'string' && url ? url : safeWebContentsUrl(wc);
        sawMainFrameNavUrl = nextUrl;
        if (navGraceTimer === undefined) {
          navGraceTimer = setTimeout(() => navReject(navigatedError(nextUrl)), EVAL_NAVIGATION_GRACE_MS);
        }
      };
      if (typeof wc.on === 'function') {
        wc.on('did-start-navigation', onDidStartNav);
      }

      // Out-of-Band 2-Tier Watchdog Timers (Node.js level)
      const softTimer = setTimeout(() => {
        recordLifecycleEvent('evalJs.softBudget', { tabId: targetId, softBudgetMs, hardBudgetMs });
      }, softBudgetMs);

      const { promise: hardWatchdogPromise, reject: hardReject } = Promise.withResolvers<never>();
      const hardTimer = setTimeout(async () => {
        try {
          if (!isWebContentsDestroyed(wc)) {
            await this.sendCdpCommand(wc, 'Runtime.terminateExecution', {}).catch(() => {});
          }
        } catch {}
        hardReject(new CapabilityError('EVAL_HARD_TIMEOUT', `Script execution hung and exceeded hard ceiling of ${hardBudgetMs}ms`));
      }, hardBudgetMs);
      // `executeJavaScript` stays pending while the page shows a dialog (the script itself may have
      // opened it); the caller gets the dialog instead of waiting out the hard ceiling.
      const { promise: dialogPromise, reject: dialogReject } = Promise.withResolvers<never>();
      const stopDialogWatch = wcId !== undefined
        ? this.jsDialogs.onOpened(wcId, (dialog) => dialogReject(dialogOpenError(dialog, targetId)))
        : () => {};
      try {
        const runner = async (): Promise<unknown> => {
          const paneView = effectivePane === 'mobile' ? (target.mobileView || target.view) : target.view;
          const isActiveTarget = targetId === this.ctx.getActiveTabId();
          const windowOccluded = this.ctx.isWindowRenderable ? !this.ctx.isWindowRenderable() : false;
          if ((!isActiveTarget || windowOccluded) && paneView && this.ctx.runWithAttachedTabView) {
            const isMobilePane = effectivePane === 'mobile' && Boolean(target.mobileView);
            return await this.ctx.runWithAttachedTabView(paneView, execute, isMobilePane, { lingerMs: READ_COMMAND_ATTACH_LINGER_MS });
          }
          return await execute();
        };

        return await Promise.race([runner(), navPromise, hardWatchdogPromise, dialogPromise]);
      } finally {
        stopDialogWatch();
        if (!isWebContentsDestroyed(wc) && typeof wc.removeListener === 'function') {
          try { wc.removeListener('did-start-navigation', onDidStartNav); } catch {}
        }
        if (navGraceTimer !== undefined) clearTimeout(navGraceTimer);
        clearTimeout(softTimer);
        clearTimeout(hardTimer);
      }
    });
  }

  /**
   * Evaluate an expression inside a child frame (cross-origin iframe) selected by
   * URL substring, frame-tree node id, child-frame index, or the CSS selector of its
   * `<iframe>` element.
   *
   * Frame identity comes from `WebFrameMain.framesInSubtree`, deliberately not from
   * `Page.getFrameTree`: the CDP frame tree reports a cross-origin child without its
   * committed URL, so URL matching there can never resolve an embedded app frame.
   * The expression is embedded in the wrapper rather than passed through `eval`, so a
   * page CSP that forbids `unsafe-eval` cannot reject the injected frame's own script.
   * A miss is a typed `SELECTOR_NOT_FOUND` carrying the real frame census, never a
   * silent `undefined`.
   */
  public async evalJsInFrame(
    expression: string,
    frameRef: FrameRef,
    tabId?: string,
    paneId?: SplitPaneId,
    userGesture = false,
    timeoutMs = EVAL_JS_DEFAULT_TIMEOUT_MS
  ): Promise<unknown> {
    const softBudgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : EVAL_JS_DEFAULT_TIMEOUT_MS;
    const hardBudgetMs = Math.max(softBudgetMs + 3000, Math.round(softBudgetMs * 2.5));
    const targetId = tabId || this.ctx.getActiveTabId();
    const target = this.ctx.getTabRecord(targetId);
    if (!target) throw new CapabilityError('TARGET_STALE', `No such tab: ${targetId}`, { cause: 'tab-gone', tabId: targetId });
    await this.ensureTargetTabReady(targetId, target);
    const effectivePane = paneId || target.focusedPane;
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || isWebContentsDestroyed(wc)) {
      throw new CapabilityError('TARGET_STALE', `Tab ${targetId} has no live web contents in pane ${effectivePane}`, { cause: 'tab-gone', tabId: targetId });
    }
    const wcId = safeWebContentsId(wc);
    const openDialog = wcId !== undefined ? this.jsDialogs.get(wcId) : undefined;
    if (openDialog) throw dialogOpenError(openDialog, targetId);
    const frame = await resolveChildFrame(wc, frameRef, targetId);

    return this.ctx.withTabAgentWorking(targetId, async () => {
      const execute = async (): Promise<unknown> => {
        const wrapped = `(async () => {
  ${SERIALIZE_CIRCULAR_SAFE_SOURCE}
  ${NORMALIZE_THROWN_SOURCE}
  try {
    const execBudgetMs = ${JSON.stringify(softBudgetMs)};
    const exprPreview = ${JSON.stringify(expression.replace(/\s+/g, ' ').trim().slice(0, 80))};
    const execPromise = (async () => (
${expression}
))();
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Evaluation timed out after ' + execBudgetMs + 'ms (tab visibility: ' + (typeof document !== 'undefined' && document.hidden ? 'hidden' : 'visible') + ')' + (exprPreview ? ' [' + exprPreview + ']' : ''))), execBudgetMs);
    });
    const result = await Promise.race([execPromise, timeoutPromise]).finally(() => clearTimeout(timer));
    return serializeCircularSafe(result);
  } catch (err) {
    throw normalizeThrown(err);
  }
})()`;
        try {
          return await frame.executeJavaScript(wrapped, userGesture);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new CapabilityError('EXECUTION_ERROR', `Frame ${frame.frameTreeNodeId} (${frame.url || 'no url'}) evaluation failed: ${msg}`);
        }
      };

      const { promise: hardWatchdogPromise, reject: hardReject } = Promise.withResolvers<never>();
      const hardTimer = setTimeout(() => {
        hardReject(new CapabilityError('EVAL_HARD_TIMEOUT', `Frame evaluation on tab ${targetId} exceeded hard ceiling of ${hardBudgetMs}ms`));
      }, hardBudgetMs);
      // A dialog the framed script opens parks the page the same way a page script's does; the caller
      // gets the dialog instead of waiting out the hard ceiling for it.
      const { promise: dialogPromise, reject: dialogReject } = Promise.withResolvers<never>();
      const stopDialogWatch = wcId !== undefined
        ? this.jsDialogs.onOpened(wcId, (dialog) => dialogReject(dialogOpenError(dialog, targetId)))
        : () => {};
      try {
        const runner = async (): Promise<unknown> => {
          const paneView = effectivePane === 'mobile' ? (target.mobileView || target.view) : target.view;
          const isActiveTarget = targetId === this.ctx.getActiveTabId();
          const windowOccluded = this.ctx.isWindowRenderable ? !this.ctx.isWindowRenderable() : false;
          if ((!isActiveTarget || windowOccluded) && paneView && this.ctx.runWithAttachedTabView) {
            const isMobilePane = effectivePane === 'mobile' && Boolean(target.mobileView);
            return await this.ctx.runWithAttachedTabView(paneView, execute, isMobilePane, { lingerMs: READ_COMMAND_ATTACH_LINGER_MS });
          }
          return await execute();
        };
        return await Promise.race([runner(), hardWatchdogPromise, dialogPromise]);
      } finally {
        stopDialogWatch();
        clearTimeout(hardTimer);
      }
    });
  }
  // ─── Auto JSON Viewer & View Page Source ───
  public injectAutoJsonViewer(wc: Electron.WebContents): void {
    if (!wc || wc.isDestroyed()) return;
    const script = `
(function autoJsonView() {
  if (window.__masterJsonInjected) return;
  // Only raw JSON responses: a JSON content type, or Chromium's text rendering
  // of a raw response (body holds exactly one <pre>). Never read an HTML page's
  // textContent: it includes inline <script> bodies such as Next.js __NEXT_DATA__,
  // which would replace a still-hydrating app with its bootstrap JSON.
  const body = document.body;
  if (!body) return;
  const ct = String(document.contentType || '').toLowerCase();
  const isJsonType = ct === 'application/json' || ct === 'text/json' || ct.endsWith('+json');
  const onlyPre = body.children.length === 1 && body.children[0].tagName === 'PRE' ? body.children[0] : null;
  if (!isJsonType && !onlyPre) return;
  const raw = (onlyPre ? onlyPre.textContent : body.textContent) || '';
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.length < 2) return;
  
  let parsed = null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { parsed = JSON.parse(trimmed); } catch {}
  }
  if (!parsed && /(?:=\\s*)?([{\[][\\s\\S]*[}\]])\\s*;?\\s*$/.test(trimmed)) {
    const m = trimmed.match(/(?:=\\s*)?([{\[][\\s\\S]*[}\]])\\s*;?\\s*$/);
    if (m) { try { parsed = JSON.parse(m[1]); } catch {} }
  }
  if (parsed === null || typeof parsed !== 'object') return;
  window.__masterJsonInjected = true;

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  
  const renderValue = (v) => {
    if (v === null) return '<span class="jv-null">null</span>';
    if (typeof v === 'string') return '<span class="jv-str">"' + esc(v) + '"</span>';
    if (typeof v === 'number') return '<span class="jv-num">' + v + '</span>';
    if (typeof v === 'boolean') return '<span class="jv-bool">' + v + '</span>';
    return '';
  };
  
  const renderNode = (key, v, depth) => {
    const keyHtml = key === null ? '' : '<span class="jv-key">"' + esc(key) + '"</span><span class="jv-br">: </span>';
    if (Array.isArray(v)) {
      if (v.length === 0) return '<div class="jv-node">' + keyHtml + '<span class="jv-br">[</span><span class="jv-br">]</span></div>';
      const children = v.map((item) => renderNode(null, item, depth + 1)).join('');
      return '<div class="jv-node"><span class="jv-toggle">▾</span>' + keyHtml + '<span class="jv-br">[</span> <span class="jv-badge">' + v.length + ' items</span></div><div class="jv-children">' + children + '</div><div class="jv-close"><span class="jv-br">]</span></div>';
    }
    if (v && typeof v === 'object') {
      const entries = Object.entries(v);
      if (entries.length === 0) return '<div class="jv-node">' + keyHtml + '<span class="jv-br">{</span><span class="jv-br">}</span></div>';
      const children = entries.map(([k, item]) => renderNode(k, item, depth + 1)).join('');
      return '<div class="jv-node"><span class="jv-toggle">▾</span>' + keyHtml + '<span class="jv-br">{</span> <span class="jv-badge">' + entries.length + ' keys</span></div><div class="jv-children">' + children + '</div><div class="jv-close"><span class="jv-br">}</span></div>';
    }
    return '<div class="jv-node">' + keyHtml + renderValue(v) + '</div>';
  };

  const style = document.createElement('style');
  style.textContent = [
    ':root { --jv-bg:#121216; --jv-panel:#1a1a22; --jv-border:#2a2a36; --jv-muted:#94a3b8; --jv-text:#f1f5f9; --jv-str:#86efac; --jv-num:#fdba74; --jv-bool:#93c5fd; --jv-null:#94a3b8; --jv-key:#c084fc; --jv-br:#64748b; }',
    '* { box-sizing: border-box; }',
    'body { margin: 0; padding: 0; background: var(--jv-bg) !important; color: var(--jv-text) !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }',
    '.jv-header { position: sticky; top: 0; z-index: 1000; display: flex; align-items: center; justify-content: space-between; padding: 8px 16px; background: var(--jv-panel); border-bottom: 1px solid var(--jv-border); font-size: 12px; }',
    '.jv-header-left { display: flex; align-items: center; gap: 10px; }',
    '.jv-header-title { font-weight: 600; color: #38bdf8; display: flex; align-items: center; gap: 6px; }',
    '.jv-header-actions { display: flex; align-items: center; gap: 6px; }',
    '.jv-btn { background: #272732; color: #cbd5e1; border: 1px solid var(--jv-border); border-radius: 4px; padding: 4px 10px; font-size: 11px; cursor: pointer; transition: all 0.12s ease; }',
    '.jv-btn:hover { background: #0284c7; color: #ffffff; border-color: #0284c7; }',
    '.jv-tree { padding: 16px 20px; font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: 12.5px; line-height: 1.6; white-space: normal; overflow-wrap: break-word; }',
    '.jv-node { padding: 1px 6px; border-radius: 4px; transition: background 0.1s ease; }',
    '.jv-node:hover { background: rgba(255, 255, 255, 0.05); }',
    '.jv-toggle { cursor: pointer; color: var(--jv-muted); user-select: none; display: inline-block; width: 16px; font-size: 11px; }',
    '.jv-toggle:hover { color: #ffffff; }',
    '.jv-key { color: var(--jv-key); font-weight: 500; }',
    '.jv-str { color: var(--jv-str); overflow-wrap: anywhere; }',
    '.jv-num { color: var(--jv-num); }',
    '.jv-bool { color: var(--jv-bool); font-weight: 600; }',
    '.jv-null { color: var(--jv-null); font-style: italic; opacity: 0.8; }',
    '.jv-br { color: var(--jv-br); }',
    '.jv-badge { font-size: 10px; color: #64748b; font-style: italic; margin-left: 6px; }',
    '.jv-children { padding-left: 20px; border-left: 1px solid rgba(100, 116, 139, 0.25); margin-left: 6px; }',
    '.jv-close { color: var(--jv-br); padding-left: 6px; }',
    '.jv-hidden { display: none; }',
    '.jv-raw-view { padding: 16px 20px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word; display: none; }'
  ].join('\\n');
  document.head.appendChild(style);

  const rawJsonFormatted = JSON.stringify(parsed, null, 2);
  document.body.innerHTML = [
    '<div class="jv-header">',
    '  <div class="jv-header-left">',
    '    <span class="jv-header-title">⚡ Haravan JSON View</span>',
    '    <span style="color:#64748b;font-size:11px;">(Auto Unicode Decoded)</span>',
    '  </div>',
    '  <div class="jv-header-actions">',
    '    <button class="jv-btn" id="jvBtnCopy">📋 Copy JSON</button>',
    '    <button class="jv-btn" id="jvBtnExpand">⇲ Expand All</button>',
    '    <button class="jv-btn" id="jvBtnCollapse">⇱ Collapse All</button>',
    '    <button class="jv-btn" id="jvBtnToggleRaw">{} Raw View</button>',
    '  </div>',
    '</div>',
    '<div class="jv-tree" id="jvTree">' + renderNode(null, parsed, 0) + '</div>',
    '<div class="jv-raw-view" id="jvRaw">' + esc(rawJsonFormatted) + '</div>'
  ].join('');

  const tree = document.getElementById('jvTree');
  const rawView = document.getElementById('jvRaw');
  
  tree.addEventListener('click', (e) => {
    const t = e.target?.closest?.('.jv-toggle');
    if (!t) return;
    const n = t.closest('.jv-node');
    if (!n) return;
    const c = n.nextElementSibling;
    if (!c || !c.classList.contains('jv-children')) return;
    const hidden = c.classList.toggle('jv-hidden');
    t.textContent = hidden ? '▸' : '▾';
  });

  document.getElementById('jvBtnCopy')?.addEventListener('click', () => {
    navigator.clipboard.writeText(rawJsonFormatted);
    const btn = document.getElementById('jvBtnCopy');
    if (btn) {
      btn.textContent = '✓ Copied!';
      setTimeout(() => { btn.textContent = '📋 Copy JSON'; }, 1500);
    }
  });

  document.getElementById('jvBtnExpand')?.addEventListener('click', () => {
    tree.querySelectorAll('.jv-children').forEach(el => el.classList.remove('jv-hidden'));
    tree.querySelectorAll('.jv-toggle').forEach(el => el.textContent = '▾');
  });

  document.getElementById('jvBtnCollapse')?.addEventListener('click', () => {
    tree.querySelectorAll('.jv-children').forEach(el => el.classList.add('jv-hidden'));
    tree.querySelectorAll('.jv-toggle').forEach(el => el.textContent = '▸');
  });

  document.getElementById('jvBtnToggleRaw')?.addEventListener('click', () => {
    const isRaw = rawView.style.display === 'block';
    rawView.style.display = isRaw ? 'none' : 'block';
    tree.style.display = isRaw ? 'block' : 'none';
    const toggleBtn = document.getElementById('jvBtnToggleRaw');
    if (toggleBtn) {
      toggleBtn.textContent = isRaw ? '{} Raw View' : '🌲 Tree View';
    }
  });
})();
`;
    wc.executeJavaScript(script).catch(() => {});
  }

  public renderPageSourceSkeletonHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>View Source</title>
  <style>
    :root {
      --bg-main: #0d1117;
      --bg-header: #161b22;
      --border-color: #30363d;
      --gutter-text: #6e7681;
      --gutter-border: #21262d;
      --text-main: #e6edf3;
      --tag-color: #7ee787;
      --attr-color: #79c0ff;
      --val-color: #a5d6ff;
      --punct-color: #8b949e;
      --comment-color: #8b949e;
      --doctype-color: #ff7b72;
      --link-color: #58a6ff;
      --line-hover: rgba(110, 118, 129, 0.1);
      --line-active: rgba(56, 189, 248, 0.18);
      --match-bg: #9e6a03;
      --match-active-bg: #d29922;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg-main);
      color: var(--text-main);
      font-family: ui-monospace, "Cascadia Code", "Fira Code", Menlo, Consolas, monospace;
      font-size: 12.5px;
      line-height: 1.6;
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .src-header {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 16px;
      background: var(--bg-header);
      border-bottom: 1px solid var(--border-color);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
      z-index: 100;
    }
    .src-title-wrap { display: flex; align-items: center; gap: 10px; overflow: hidden; }
    .src-badge {
      background: #1f6feb;
      color: #ffffff;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 4px;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      flex-shrink: 0;
    }
    .src-url {
      color: var(--link-color);
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 480px;
    }
    .src-url:hover { text-decoration: underline; }
    .src-meta { color: #8b949e; font-size: 11px; white-space: nowrap; }
    .src-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .src-search-box {
      display: flex;
      align-items: center;
      background: #0d1117;
      border: 1px solid var(--border-color);
      border-radius: 6px;
      padding: 2px 6px;
      gap: 4px;
      transition: border-color 0.15s ease;
    }
    .src-search-box:focus-within {
      border-color: #58a6ff;
      box-shadow: 0 0 0 1px #58a6ff;
    }
    .src-search-box input {
      background: transparent;
      border: none;
      outline: none;
      color: #e6edf3;
      font-size: 11.5px;
      width: 140px;
      font-family: inherit;
    }
    .src-search-box input::placeholder { color: #6e7681; }
    .src-search-count { color: #8b949e; font-size: 10px; min-width: 32px; text-align: center; }
    .src-btn-icon {
      background: transparent;
      border: none;
      color: #8b949e;
      cursor: pointer;
      font-size: 10px;
      padding: 2px 4px;
      border-radius: 3px;
    }
    .src-btn-icon:hover { background: #21262d; color: #ffffff; }
    .src-btn {
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid var(--border-color);
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 11.5px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 5px;
      user-select: none;
      transition: all 0.15s ease;
    }
    .src-btn:hover { background: #30363d; color: #ffffff; border-color: #8b949e; }
    .src-btn.active { background: #1f6feb; color: #ffffff; border-color: #388bfd; font-weight: 600; }
    .src-container { flex: 1; overflow: auto; background: var(--bg-main); position: relative; }
    .src-table { width: 100%; border-collapse: collapse; font-family: inherit; font-size: 12px; line-height: 1.6; tab-size: 2; }
    .src-line { transition: background 0.08s ease; }
    .src-line:hover { background: var(--line-hover); }
    .src-line.active-target, .src-line:target { background: var(--line-active) !important; }
    .src-line.matched-active { background: rgba(210, 153, 34, 0.25) !important; }
    .src-gutter {
      width: 1%;
      white-space: nowrap;
      text-align: right;
      padding: 0 16px 0 12px;
      color: var(--gutter-text);
      user-select: none;
      border-right: 1px solid var(--gutter-border);
      vertical-align: top;
      font-size: 11.5px;
      background: var(--bg-main);
      position: sticky;
      left: 0;
      z-index: 1;
    }
    .src-gutter a { color: inherit; text-decoration: none; display: block; }
    .src-gutter a:hover { color: #c9d1d9; }
    .src-code { padding: 0 16px; white-space: pre; word-break: normal; vertical-align: top; color: var(--text-main); }
    body.src-wrap-active .src-code { white-space: pre-wrap !important; word-break: break-all !important; }
    .html-doctype { color: var(--doctype-color); font-weight: 600; }
    .html-comment { color: var(--comment-color); font-style: italic; }
    .html-tag { color: var(--tag-color); }
    .html-attr { color: var(--attr-color); }
    .html-punct { color: var(--punct-color); }
    .html-val { color: var(--val-color); }
    .html-link { color: inherit; text-decoration: none; }
    .html-link .html-val { text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
    .html-link:hover .html-val { color: #58a6ff; }
    .src-loading { padding: 40px; text-align: center; color: #8b949e; font-size: 14px; }
    .toast {
      position: fixed;
      bottom: 24px;
      right: 24px;
      background: #238636;
      color: #ffffff;
      padding: 8px 16px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 600;
      opacity: 0;
      transform: translateY(8px);
      transition: all 0.2s ease;
      pointer-events: none;
      z-index: 1000;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
  </style>
</head>
<body>
  <div class="src-header">
    <div class="src-title-wrap">
      <span class="src-badge">VIEW SOURCE</span>
      <a class="src-url" id="srcUrl" href="#" target="_blank">Loading source...</a>
      <span class="src-meta" id="srcMeta"></span>
    </div>
    <div class="src-actions">
      <div class="src-search-box" id="srcSearchBox">
        <input type="text" id="srcSearchInput" placeholder="Find in source (Ctrl+F)..." spellcheck="false" autocomplete="off" />
        <span class="src-search-count" id="srcSearchCount"></span>
        <button type="button" class="src-btn-icon" id="srcSearchPrev" title="Previous (Shift+Enter)">▲</button>
        <button type="button" class="src-btn-icon" id="srcSearchNext" title="Next (Enter)">▼</button>
        <button type="button" class="src-btn-icon" id="srcSearchClose" title="Clear (Escape)">✕</button>
      </div>
      <button type="button" class="src-btn active" id="btnFormat">✨ Formatted</button>
      <button type="button" class="src-btn" id="btnWrap">↩ Wrap</button>
      <button type="button" class="src-btn" id="btnCopy">📋 Copy</button>
      <button type="button" class="src-btn" id="btnDownload">💾 Save HTML</button>
    </div>
  </div>
  <div class="src-container" id="srcContainer">
    <table class="src-table" id="srcTable">
      <tbody id="srcTbody">
        <tr><td class="src-loading">⏳ Loading and formatting page source...</td></tr>
      </tbody>
    </table>
  </div>
  <div class="toast" id="toast">Copied to clipboard!</div>
  <script>
    let rawStore = '';
    let targetUrl = '';
    let isFormatted = true;
    let isWrapped = false;
    let cachedFormattedRows = '';
    let cachedRawRows = '';
    let formattedLinesCount = 0;
    let rawLinesCount = 0;
    let sizeKb = '0.0';

    let searchMatches = [];
    let currentMatchIndex = -1;

    const VOID_TAGS = new Set([
      'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
      'link', 'meta', 'param', 'source', 'track', 'wbr', '!doctype'
    ]);

    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    function highlightTag(tagStr, base) {
      if (tagStr.startsWith('<!--')) return '<span class="html-comment">' + esc(tagStr) + '</span>';
      if (/^<!DOCTYPE/i.test(tagStr)) return '<span class="html-doctype">' + esc(tagStr) + '</span>';
      if (tagStr.startsWith('</')) {
        const m = tagStr.match(/^<\\/\\s*([a-zA-Z0-9:-]+)\\s*>$/);
        return '<span class="html-tag">&lt;/' + (m ? m[1] : esc(tagStr.slice(2, -1))) + '&gt;</span>';
      }
      const tagMatch = tagStr.match(/^<([a-zA-Z0-9:-]+)([\\s\\S]*?)(\\/?>)$/);
      if (!tagMatch) return esc(tagStr);
      const [, tagName, rawAttrs, closing] = tagMatch;
      let out = '<span class="html-tag">&lt;' + tagName + '</span>';
      if (rawAttrs) {
        const attrRegex = /([a-zA-Z0-9_:-]+)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+)))?/g;
        let aMatch;
        while ((aMatch = attrRegex.exec(rawAttrs)) !== null) {
          const name = aMatch[1];
          const val = aMatch[2] !== undefined ? aMatch[2] : (aMatch[3] !== undefined ? aMatch[3] : aMatch[4]);
          const quote = aMatch[2] !== undefined ? '"' : (aMatch[3] !== undefined ? "'" : '');
          out += ' ';
          out += '<span class="html-attr">' + esc(name) + '</span>';
          if (val !== undefined) {
            out += '<span class="html-punct">=</span>';
            const isLink = /^(href|src|action|poster|data-src)$/i.test(name) && val.trim().length > 0;
            let resolvedUrl = val;
            if (isLink && base) {
              try { resolvedUrl = new URL(val, base).href; } catch {}
            }
            if (isLink) {
              out += '<a class="html-link" href="' + esc(resolvedUrl) + '" target="_blank" rel="noopener noreferrer">' + quote + '<span class="html-val">' + esc(val) + '</span>' + quote + '</a>';
            } else {
              out += '<span class="html-val">' + quote + esc(val) + quote + '</span>';
            }
          }
        }
      }
      out += '<span class="html-tag">' + esc(closing) + '</span>';
      return out;
    }

    function tokenizeHtml(raw) {
      const tokens = [];
      let pos = 0;
      const len = raw.length;

      while (pos < len) {
        if (raw.startsWith('<!--', pos)) {
          const end = raw.indexOf('-->', pos + 4);
          const closeIdx = end === -1 ? len : end + 3;
          tokens.push({ type: 'comment', value: raw.slice(pos, closeIdx) });
          pos = closeIdx;
          continue;
        }

        if (raw.startsWith('<![CDATA[', pos)) {
          const end = raw.indexOf(']]>', pos + 9);
          const closeIdx = end === -1 ? len : end + 3;
          tokens.push({ type: 'cdata', value: raw.slice(pos, closeIdx) });
          pos = closeIdx;
          continue;
        }

        if (raw.slice(pos, pos + 9).toUpperCase() === '<!DOCTYPE') {
          const end = raw.indexOf('>', pos + 9);
          const closeIdx = end === -1 ? len : end + 1;
          tokens.push({ type: 'doctype', value: raw.slice(pos, closeIdx) });
          pos = closeIdx;
          continue;
        }

        const scriptMatch = raw.slice(pos).match(/^<script\\b([^>]*)>/i);
        if (scriptMatch) {
          const tagEnd = pos + scriptMatch[0].length;
          const closeMatch = raw.slice(tagEnd).match(/<\\/script\\s*>/i);
          if (closeMatch) {
            const body = raw.slice(tagEnd, tagEnd + closeMatch.index);
            tokens.push({ type: 'script_start', value: scriptMatch[0] });
            if (body) tokens.push({ type: 'script_body', value: body });
            tokens.push({ type: 'script_end', value: closeMatch[0] });
            pos = tagEnd + closeMatch.index + closeMatch[0].length;
            continue;
          }
        }

        const styleMatch = raw.slice(pos).match(/^<style\\b([^>]*)>/i);
        if (styleMatch) {
          const tagEnd = pos + styleMatch[0].length;
          const closeMatch = raw.slice(tagEnd).match(/<\\/style\\s*>/i);
          if (closeMatch) {
            const body = raw.slice(tagEnd, tagEnd + closeMatch.index);
            tokens.push({ type: 'style_start', value: styleMatch[0] });
            if (body) tokens.push({ type: 'style_body', value: body });
            tokens.push({ type: 'style_end', value: closeMatch[0] });
            pos = tagEnd + closeMatch.index + closeMatch[0].length;
            continue;
          }
        }

        if (raw[pos] === '<') {
          const end = raw.indexOf('>', pos + 1);
          const closeIdx = end === -1 ? len : end + 1;
          const tagStr = raw.slice(pos, closeIdx);
          if (tagStr.startsWith('</')) {
            tokens.push({ type: 'tag_close', value: tagStr });
          } else {
            tokens.push({ type: 'tag_open', value: tagStr });
          }
          pos = closeIdx;
          continue;
        }

        const nextTag = raw.indexOf('<', pos);
        const textEnd = nextTag === -1 ? len : nextTag;
        const text = raw.slice(pos, textEnd);
        if (text) {
          tokens.push({ type: 'text', value: text });
        }
        pos = textEnd;
      }
      return tokens;
    }

    function buildFormattedLines(raw, base) {
      const tokens = tokenizeHtml(raw);
      let indent = 0;
      const indentStr = '  ';
      const lines = [];
      let currentLine = '';

      function flushLine() {
        if (currentLine !== '') {
          lines.push(currentLine);
          currentLine = '';
        }
      }

      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.type === 'doctype') {
          flushLine();
          lines.push(highlightTag(t.value, base));
        } else if (t.type === 'comment') {
          flushLine();
          const commentLines = t.value.split('\\n');
          for (const cl of commentLines) {
            lines.push(indentStr.repeat(indent) + highlightTag(cl, base));
          }
        } else if (t.type === 'tag_open') {
          const tagNameMatch = t.value.match(/^<([a-zA-Z0-9:-]+)/);
          const tagName = tagNameMatch ? tagNameMatch[1].toLowerCase() : '';
          const isSelfClosing = t.value.endsWith('/>') || VOID_TAGS.has(tagName);

          flushLine();
          currentLine = indentStr.repeat(indent) + highlightTag(t.value, base);

          const next1 = tokens[i + 1];
          const next2 = tokens[i + 2];
          if (
            next1 && next1.type === 'text' && !next1.value.includes('\\n') && next1.value.trim().length < 80 &&
            next2 && next2.type === 'tag_close' && next2.value.toLowerCase() === ('</' + tagName + '>')
          ) {
            currentLine += esc(next1.value) + highlightTag(next2.value, base);
            flushLine();
            i += 2;
            continue;
          }

          flushLine();
          if (!isSelfClosing) {
            indent++;
          }
        } else if (t.type === 'tag_close') {
          indent = Math.max(0, indent - 1);
          flushLine();
          lines.push(indentStr.repeat(indent) + highlightTag(t.value, base));
        } else if (t.type === 'script_start' || t.type === 'style_start') {
          flushLine();
          lines.push(indentStr.repeat(indent) + highlightTag(t.value, base));
          indent++;
        } else if (t.type === 'script_end' || t.type === 'style_end') {
          indent = Math.max(0, indent - 1);
          flushLine();
          lines.push(indentStr.repeat(indent) + highlightTag(t.value, base));
        } else if (t.type === 'script_body' || t.type === 'style_body') {
          flushLine();
          const rawLines = t.value.trim().split('\\n');
          for (const rl of rawLines) {
            if (rl.trim()) {
              lines.push(indentStr.repeat(indent) + esc(rl));
            }
          }
        } else if (t.type === 'text') {
          const trimmed = t.value.trim();
          if (trimmed) {
            flushLine();
            lines.push(indentStr.repeat(indent) + esc(trimmed));
          }
        }
      }
      flushLine();
      return lines;
    }

    function buildRawLines(raw) {
      const lines = raw.split('\\n');
      return lines.map((l) => {
        return esc(l)
          .replace(/(&lt;!--[\\s\\S]*?--&gt;)/g, '<span class="html-comment">$1</span>')
          .replace(/(&lt;!DOCTYPE[\\s\\S]*?&gt;)/gi, '<span class="html-doctype">$1</span>')
          .replace(/(&lt;\\/?[a-zA-Z0-9:-]+(?:\\s+[^&]*?)?\\/?&gt;)/g, '<span class="html-tag">$1</span>');
      });
    }

    function renderLinesToTable(lines) {
      const rows = [];
      for (let idx = 0; idx < lines.length; idx++) {
        const lineNum = idx + 1;
        rows.push(
          '<tr class="src-line" id="L' + lineNum + '">' +
            '<td class="src-gutter"><a href="#L' + lineNum + '" data-line="' + lineNum + '">' + lineNum + '</a></td>' +
            '<td class="src-code">' + lines[idx] + '</td>' +
          '</tr>'
        );
      }
      return rows.join('');
    }

    function updateMeta() {
      const metaEl = document.getElementById('srcMeta');
      if (!metaEl) return;
      if (isFormatted) {
        metaEl.textContent = formattedLinesCount.toLocaleString() + ' lines (Formatted) · ' + sizeKb + ' KB';
      } else {
        metaEl.textContent = rawLinesCount.toLocaleString() + ' lines (Raw) · ' + sizeKb + ' KB';
      }
    }

    function checkHashTarget() {
      if (window.location.hash) {
        const targetId = window.location.hash.slice(1);
        const el = document.getElementById(targetId);
        if (el) {
          document.querySelectorAll('.src-line.active-target').forEach(e => e.classList.remove('active-target'));
          el.classList.add('active-target');
          el.scrollIntoView({ block: 'center' });
        }
      }
    }
    window.addEventListener('hashchange', checkHashTarget);

    function doSearch(query) {
      searchMatches = [];
      currentMatchIndex = -1;
      const countEl = document.getElementById('srcSearchCount');
      document.querySelectorAll('.src-line.matched-active').forEach(e => e.classList.remove('matched-active'));

      if (!query || query.trim() === '') {
        if (countEl) countEl.textContent = '';
        return;
      }

      const qLower = query.toLowerCase();
      const rows = document.querySelectorAll('#srcTbody .src-line');
      rows.forEach((row) => {
        const codeCell = row.querySelector('.src-code');
        if (!codeCell) return;
        const text = codeCell.textContent || '';
        if (text.toLowerCase().includes(qLower)) {
          searchMatches.push(row);
        }
      });

      if (searchMatches.length > 0) {
        currentMatchIndex = 0;
        updateActiveMatch();
      } else {
        if (countEl) countEl.textContent = '0/0';
      }
    }

    function updateActiveMatch() {
      const countEl = document.getElementById('srcSearchCount');
      if (searchMatches.length === 0) {
        if (countEl) countEl.textContent = '0/0';
        return;
      }
      if (countEl) {
        countEl.textContent = (currentMatchIndex + 1) + '/' + searchMatches.length;
      }
      document.querySelectorAll('.src-line.matched-active').forEach(e => e.classList.remove('matched-active'));
      const target = searchMatches[currentMatchIndex];
      if (target) {
        target.classList.add('matched-active');
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }

    function nextMatch() {
      if (searchMatches.length === 0) return;
      currentMatchIndex = (currentMatchIndex + 1) % searchMatches.length;
      updateActiveMatch();
    }

    function prevMatch() {
      if (searchMatches.length === 0) return;
      currentMatchIndex = (currentMatchIndex - 1 + searchMatches.length) % searchMatches.length;
      updateActiveMatch();
    }

    function clearSearch() {
      const searchInput = document.getElementById('srcSearchInput');
      if (searchInput) searchInput.value = '';
      doSearch('');
    }

    window.__antifanRenderSource = (url, content) => {
      rawStore = content || '';
      targetUrl = url || '';
      document.title = 'view-source:' + targetUrl;

      const urlEl = document.getElementById('srcUrl');
      if (urlEl) {
        urlEl.textContent = targetUrl;
        urlEl.href = targetUrl;
        urlEl.title = targetUrl;
      }

      sizeKb = (new Blob([rawStore]).size / 1024).toFixed(1);
      rawLinesCount = rawStore.split('\\n').length;

      try {
        const fLines = buildFormattedLines(rawStore, targetUrl);
        formattedLinesCount = fLines.length;
        cachedFormattedRows = renderLinesToTable(fLines);
      } catch (err) {
        console.warn('[view-source] Format error, fallback to raw:', err);
        isFormatted = false;
      }

      try {
        const rLines = buildRawLines(rawStore);
        cachedRawRows = renderLinesToTable(rLines);
      } catch (err) {
        cachedRawRows = '<tr><td class="src-gutter">1</td><td class="src-code">' + esc(rawStore) + '</td></tr>';
      }

      const tbody = document.getElementById('srcTbody');
      if (tbody) {
        tbody.innerHTML = isFormatted && cachedFormattedRows ? cachedFormattedRows : cachedRawRows;
      }

      const btnFormat = document.getElementById('btnFormat');
      if (btnFormat) {
        btnFormat.classList.toggle('active', isFormatted);
      }

      updateMeta();
      checkHashTarget();
    };

    document.getElementById('btnFormat').onclick = () => {
      isFormatted = !isFormatted;
      const btn = document.getElementById('btnFormat');
      if (btn) btn.classList.toggle('active', isFormatted);

      const tbody = document.getElementById('srcTbody');
      if (tbody) {
        tbody.innerHTML = isFormatted ? cachedFormattedRows : cachedRawRows;
      }
      updateMeta();
      clearSearch();
      checkHashTarget();
    };

    document.getElementById('btnWrap').onclick = () => {
      isWrapped = !isWrapped;
      document.body.classList.toggle('src-wrap-active', isWrapped);
      const btn = document.getElementById('btnWrap');
      if (btn) btn.classList.toggle('active', isWrapped);
    };

    document.getElementById('btnCopy').onclick = () => {
      let copyText = rawStore;
      if (isFormatted) {
        const rows = document.querySelectorAll('#srcTbody .src-code');
        const textLines = [];
        rows.forEach(r => textLines.push(r.textContent || ''));
        copyText = textLines.join('\\n');
      }
      navigator.clipboard.writeText(copyText).then(() => {
        const t = document.getElementById('toast');
        if (t) {
          t.classList.add('show');
          setTimeout(() => t.classList.remove('show'), 2000);
        }
      });
    };

    document.getElementById('btnDownload').onclick = () => {
      const blob = new Blob([rawStore], { type: 'text/html;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (targetUrl.replace(/[^a-zA-Z0-9]/g, '_') || 'page-source') + '.html';
      a.click();
    };

    let searchDebounce = null;
    const searchInput = document.getElementById('srcSearchInput');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => doSearch(e.target.value), 150);
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (e.shiftKey) prevMatch(); else nextMatch();
        } else if (e.key === 'Escape') {
          clearSearch();
          searchInput.blur();
        }
      });
    }

    document.getElementById('srcSearchPrev').onclick = prevMatch;
    document.getElementById('srcSearchNext').onclick = nextMatch;
    document.getElementById('srcSearchClose').onclick = () => {
      clearSearch();
      const input = document.getElementById('srcSearchInput');
      if (input) input.focus();
    };

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        const input = document.getElementById('srcSearchInput');
        if (input) {
          input.focus();
          input.select();
        }
      } else if (e.key === 'Escape') {
        clearSearch();
      } else if ((e.altKey && e.key.toLowerCase() === 'z') || ((e.ctrlKey || e.metaKey) && e.altKey && e.key.toLowerCase() === 'w')) {
        e.preventDefault();
        document.getElementById('btnWrap').click();
      }
    });
  </script>
</body>
</html>`;
  }

  public async fetchAndLoadPageSource(
    wc: Electron.WebContents,
    targetUrl: string,
    tabState?: AntiFanTab,
    preloadedHtml?: string
  ): Promise<void> {
    let rawHtml = preloadedHtml || '';

    if (!rawHtml) {
      for (const [, t] of this.ctx.getAllTabs()) {
        const tWc = t.view?.webContents;
        if (t.state.url === targetUrl && tWc && !tWc.isDestroyed()) {
          try {
            rawHtml = await tWc.executeJavaScript(
              'document.documentElement.outerHTML || document.body.outerHTML',
              true
            );
            if (rawHtml) break;
          } catch {}
        }
      }
    }

    if (!rawHtml && (targetUrl.startsWith('http://') || targetUrl.startsWith('https://'))) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const res = await net.fetch(targetUrl, { signal: controller.signal });
        clearTimeout(timeoutId);
        rawHtml = await res.text();
      } catch (err) {
        rawHtml = `<!-- Failed to fetch page source: ${String(err)} -->`;
      }
    }

    if (!rawHtml) {
      rawHtml = '<!-- No source HTML available for this URL -->';
    }

    if (tabState) {
      tabState.isLoading = false;
      tabState.title = `view-source:${targetUrl}`;
      this.ctx.broadcastState();
    }

    const skeletonHtml = this.renderPageSourceSkeletonHtml();
    const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(skeletonHtml);

    try {
      if (!wc.isDestroyed()) {
        await wc.loadURL(dataUrl);
        if (!wc.isDestroyed()) {
          await wc.executeJavaScript(
            `if (typeof window.__antifanRenderSource === 'function') { window.__antifanRenderSource(${JSON.stringify(targetUrl)}, ${JSON.stringify(rawHtml)}); }`
          );
        }
      }
    } catch (err) {
      console.error('[tab-devtools-host] Failed to load source viewer:', err);
    }
  }

  public async viewPageSource(tabId?: string): Promise<string> {
    const targetId = tabId || this.ctx.getActiveTabId();
    const targetTab = this.ctx.getTabRecord(targetId);
    if (!targetTab) return '';

    const sourceUrl = targetTab.state.url || 'https://www.google.com';
    let initialHtml = '';
    const srcWc = targetTab.view?.webContents;
    if (srcWc && !srcWc.isDestroyed()) {
      try {
        initialHtml = await srcWc.executeJavaScript(
          'document.documentElement.outerHTML || document.body.outerHTML',
          true
        );
      } catch {}
    }

    const newTabId = this.ctx.createTab('about:blank');
    if (newTabId) {
      const newTab = this.ctx.getTabRecord(newTabId);
      const newWc = newTab?.view?.webContents;
      if (newTab && newWc && !newWc.isDestroyed()) {
        newTab.state.url = `view-source:${sourceUrl}`;
        newTab.state.title = `view-source:${sourceUrl}`;
        newTab.state.isLoading = true;
        this.ctx.broadcastState();
        await this.fetchAndLoadPageSource(newWc, sourceUrl, newTab.state, initialHtml);
      }
    }
    return newTabId;
  }

  public dispose(): void {
    this.jsDialogsDisposed = true;
    liveJsDialogTrackers.delete(this.jsDialogs);
    if (this.inspectedTabId) {
      this.stopInspect(this.inspectedTabId);
    }
    this.isProcessingInspectPick = false;
    this.isFontFinderActive = false;
    this.stopLens();
    this.isRulerActive = false;

    // 1. Snapshot listeners and remove registered event listeners first
    const listenersSnapshot = Array.from(this.cdpListeners.entries());
    for (const [wcId, listeners] of listenersSnapshot) {
      const wc = this.cdpWebContentsRefs.get(wcId);
      if (wc && !isWebContentsDestroyed(wc)) {
        try {
          if (listeners.onNavigate && typeof wc.removeListener === 'function') {
            wc.removeListener('did-navigate', listeners.onNavigate);
          }
          if (listeners.onDetach && wc.debugger && typeof wc.debugger.removeListener === 'function') {
            wc.debugger.removeListener('detach', listeners.onDetach);
          }
          if (listeners.onMessage && wc.debugger && typeof wc.debugger.removeListener === 'function') {
            wc.debugger.removeListener('message', listeners.onMessage);
          }
        } catch {}
      }
    }

    // 2. Snapshot attached IDs and detach only debugger sessions attached by this host instance
    const attachedByHostSnapshot = Array.from(this.cdpAttachedByHost);
    for (const wcId of attachedByHostSnapshot) {
      const wc = this.cdpWebContentsRefs.get(wcId);
      if (wc && !isWebContentsDestroyed(wc)) {
        try {
          if (wc.debugger && wc.debugger.isAttached()) {
            wc.debugger.detach();
          }
        } catch {}
      }
    }

    for (const timer of this.cdpDrainTimers.values()) {
      clearTimeout(timer);
    }
    this.cdpDrainTimers.clear();
    this.cdpAttachedByHost.clear();
    this.cdpAttachedWebContents.clear();
    this.cdpPageEnabledWebContents.clear();
    this.cdpWebContentsRefs.clear();
    this.cdpListeners.clear();
    this.cdpQueues.clear();
    this.cdpDrainingTargets.clear();
    this.nativeRasterPoisoned.clear();
    this.nativeRasterInFlight.clear();
    this.paintingHostStickyUntil.clear();
    this.stylesheetUrls.clear();
    this.isolatedContextIds.clear();
    this.trackerIsolation.clear();
  }
}
