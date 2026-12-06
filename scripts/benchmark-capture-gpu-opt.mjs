#!/usr/bin/env node
/**
 * Repeatable benchmark harness for AntiFan capture timeouts, full-page latency,
 * adaptive settle, GPU/visibility classification, and cookie log throttling.
 *
 * Runs strictly against `.compiled/` inside an isolated temp runtime dir without
 * touching any live AntiFan process, real user profile, or cookie secrets.
 *
 * Usage:
 *   node scripts/benchmark-capture-gpu-opt.mjs [--out <path.json>]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const COMPILED_ROOT = path.join(ROOT, '.compiled');

if (!fs.existsSync(path.join(COMPILED_ROOT, 'src', 'main', 'browser', 'tab-devtools-host.js'))) {
  console.error('Missing .compiled build. Run `npm run compile` first.');
  process.exit(2);
}

const SCRATCH_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bench-128-'));
process.env.ANTIFAN_RUNTIME_DIR = path.join(SCRATCH_ROOT, 'runtime');
process.env.ANTIFAN_DATA_ROOT = path.join(SCRATCH_ROOT, 'data');
process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH_ROOT, 'config');
delete process.env.ANTIFAN_USER_DATA;
delete process.env.ANTIFAN_USER_DATA_DIR;
fs.mkdirSync(process.env.ANTIFAN_RUNTIME_DIR, { recursive: true });
fs.mkdirSync(process.env.ANTIFAN_DATA_ROOT, { recursive: true });
fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Electron stub (strictly in-memory doubles, same boundary as unit suites)
// ---------------------------------------------------------------------------
let nextWcId = 9000;
const recordedSetTimeoutDelays = [];

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.id = nextWcId++;
    this.mainFrame = { url: 'about:blank', parent: null };
    this.sent = [];
    this.destroyed = false;
    this.zoomFactor = 1;
    this.backgroundThrottling = true;
    this.audioMuted = false;
    this.userAgent = '';
    this.loads = [];
    this.debugger = {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      once: () => {},
      on: () => {},
      removeListener: () => {},
      sendCommand: async () => ({}),
    };
  }
  isDestroyed() { return this.destroyed; }
  isCrashed() { return false; }
  isCurrentlyAudible() { return false; }
  isFocused() { return false; }
  getURL() { return this.mainFrame.url || 'about:blank'; }
  getTitle() { return ''; }
  send(channel, ...args) { this.sent.push({ channel, args }); }
  loadURL(url) { this.loads.push(url); this.mainFrame.url = url; return Promise.resolve(); }
  loadFile(fp) { this.mainFrame.url = pathToFileURL(fp).href; return Promise.resolve(); }
  setWindowOpenHandler() {}
  setBackgroundThrottling(v) { this.backgroundThrottling = v; }
  setZoomFactor(v) { this.zoomFactor = v; }
  getZoomFactor() { return this.zoomFactor; }
  setUserAgent(v) { this.userAgent = v; }
  setAudioMuted(v) { this.audioMuted = v; }
  isAudioMuted() { return this.audioMuted; }
  insertCSS() { return Promise.resolve('css-key'); }
  removeInsertedCSS() { return Promise.resolve(); }
  executeJavaScript() { return Promise.resolve(undefined); }
  invalidate() {}
  focus() {}
  reload() {}
  stop() {}
  isDevToolsOpened() { return false; }
  openDevTools() {}
  closeDevTools() {}
  destroy() { this.destroyed = true; this.emit('destroyed'); }
  close() { this.destroy(); }
}

class FakeWebContentsView {
  constructor() {
    this.webContents = new FakeWebContents();
    this.bounds = null;
  }
  setBounds(b) { this.bounds = { ...b }; }
  getBounds() { return this.bounds ?? { x: 0, y: 0, width: 1280, height: 800 }; }
  setBackgroundColor() {}
}

class FakeContentView {
  constructor() { this.children = []; this.bounds = null; }
  setBounds(b) { this.bounds = { ...b }; }
  getBounds() { return this.bounds ?? { x: 0, y: 0, width: 1440, height: 900 }; }
  addChildView(view, index) {
    const idx = this.children.indexOf(view);
    if (idx >= 0) this.children.splice(idx, 1);
    if (typeof index === 'number') this.children.splice(Math.max(0, Math.min(index, this.children.length)), 0, view);
    else this.children.push(view);
  }
  removeChildView(view) {
    const idx = this.children.indexOf(view);
    if (idx >= 0) this.children.splice(idx, 1);
  }
}

class FakeBrowserWindow extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.contentView = new FakeContentView();
    this.webContents = new FakeWebContents();
    this.contentBounds = {
      x: typeof opts.x === 'number' ? opts.x : 0,
      y: typeof opts.y === 'number' ? opts.y : 0,
      width: typeof opts.width === 'number' ? opts.width : 1440,
      height: typeof opts.height === 'number' ? opts.height : 900,
    };
    this.visible = opts.show ?? false;
    this.destroyed = false;
    this.minimized = false;
    this.maximized = false;
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return !this.destroyed && this.visible; }
  isMaximized() { return this.maximized; }
  isMinimized() { return this.minimized; }
  isFocused() { return false; }
  getBounds() { return { ...this.contentBounds }; }
  getContentBounds() { return { ...this.contentBounds }; }
  setBounds(b) { this.contentBounds = { ...this.contentBounds, ...b }; }
  setContentBounds(b) { this.setBounds(b); }
  show() { this.visible = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  focus() {}
  maximize() { this.maximized = true; }
  restore() { this.minimized = false; }
  minimize() { this.minimized = true; }
  setTitle() {}
  getTitle() { return ''; }
  setMenuBarVisibility() {}
  setMenu() {}
  destroy() { this.destroyed = true; this.emit('closed'); }
  static fromWebContents() { return null; }
  static getFocusedWindow() { return null; }
  static getAllWindows() { return []; }
  static fromId() { return null; }
}

const fakeSessions = new Map();
function fakeSession(partition) {
  if (!fakeSessions.has(partition)) {
    fakeSessions.set(partition, {
      getUserAgent: () => '',
      setUserAgent: () => {},
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      clearStorageData: () => Promise.resolve(),
      cookies: {
        on: () => {},
        get: () => Promise.resolve([]),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        flushStore: () => Promise.resolve(),
      },
      webRequest: {
        onBeforeRequest: () => {},
        onBeforeSendHeaders: () => {},
        onHeadersReceived: () => {},
        onCompleted: () => {},
        onErrorOccurred: () => {},
      },
    });
  }
  return fakeSessions.get(partition);
}

const fakeElectron = {
  app: {
    getPath: () => path.join(SCRATCH_ROOT, 'userdata'),
    getName: () => 'AntiFan',
    getVersion: () => '1.3.6-bench',
    getAppPath: () => ROOT,
    isPackaged: false,
    on: () => {},
    whenReady: () => Promise.resolve(),
    quit: () => {},
    setPath: () => {},
    requestSingleInstanceLock: () => true,
    commandLine: { appendSwitch: () => {}, hasSwitch: () => false },
  },
  BaseWindow: FakeBrowserWindow,
  BrowserWindow: FakeBrowserWindow,
  WebContentsView: FakeWebContentsView,
  View: FakeContentView,
  Menu: { buildFromTemplate: () => ({ popup: () => {} }), setApplicationMenu: () => {} },
  MenuItem: function MenuItem() {},
  clipboard: { writeText: () => {}, readText: () => '' },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  shell: { openExternal: () => Promise.resolve(), showItemInFolder: () => {} },
  dialog: { showMessageBox: () => Promise.resolve({ response: 0 }) },
  net: {},
  nativeImage: {
    createFromBitmap: (buf, { width, height }) => ({
      isEmpty: () => !buf || buf.length === 0 || width <= 0 || height <= 0,
      toJPEG: () => makeValidJpeg(width, height),
    }),
  },
  session: { fromPartition: fakeSession, defaultSession: fakeSession('default') },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.from(''), decryptString: () => '' },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }],
    getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    on: () => {},
    removeListener: () => {},
  },
};

const NodeModule = require('node:module');
const origLoad = NodeModule._load;
NodeModule._load = function patchedLoad(req, parent, isMain) {
  if (req === 'electron') return fakeElectron;
  if (req.endsWith('local-session-vault')) return { LocalSessionVault: { getInstance: () => ({ registerIpcHandlers: () => {} }) }, isTrustedSessionVaultSender: () => true };
  if (req.endsWith('local-credential-vault')) return { LocalCredentialVault: { DEFAULT_VAULT_FILENAME: 'credentials.vault', getInstance: () => ({ registerIpcHandlers: () => {} }) }, resolveSenderFrameOrigin: () => null };
  return origLoad.call(this, req, parent, isMain);
};

const { TabDevToolsHost } = require(path.join(COMPILED_ROOT, 'src/main/browser/tab-devtools-host.js'));
const { BrowserControlPort } = require(path.join(COMPILED_ROOT, 'src/main/tools/browser-control-port.js'));
const { evaluateIdleTabDiscard } = require(path.join(COMPILED_ROOT, 'src/main/browser/idle-tab-discard.js'));
const { ProjectWindowShell } = require(path.join(COMPILED_ROOT, 'src/main/browser/project-window-shell.js'));
const { NativeTabHost } = require(path.join(COMPILED_ROOT, 'src/main/browser/native-tab-host.js'));
const { armGoogleAuthCookieLog } = require(path.join(COMPILED_ROOT, 'src/main/browser/google-auth-cookie-log.js'));
const cookieGuardMod = require(path.join(COMPILED_ROOT, 'src/main/browser/google-auth-cookie-guard.js'));
const { armCookieJarPressureGuard } = cookieGuardMod;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const pngCache = new Map();
function makeSolidPng(width, height, grey = 0) {
  const key = `${width}x${height}:${grey}`;
  if (pngCache.has(key)) return pngCache.get(key);
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  if (grey !== 0) {
    for (let y = 0; y < height; y++) raw.fill(grey, y * stride + 1, (y + 1) * stride);
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  pngCache.set(key, png);
  return png;
}

function makeValidJpeg(width, height) {
  const sof0 = Buffer.alloc(19);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(Math.min(65535, Math.max(1, height)), 5);
  sof0.writeUInt16BE(Math.min(65535, Math.max(1, width)), 7);
  sof0[9] = 3;
  // 3 components minimal descriptor
  sof0[10] = 1; sof0[11] = 0x11; sof0[12] = 0;
  sof0[13] = 2; sof0[14] = 0x11; sof0[15] = 1;
  sof0[16] = 3; sof0[17] = 0x11; sof0[18] = 1;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function pct(values, p) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

function makeSample({
  readyState = 'complete',
  fontsSettled = true,
  pendingImages = 0,
  srclessImages = 0,
  docHeight = 2400,
  scrollWidth = 1200,
  hasRunningAnimations = false,
} = {}) {
  return {
    readyState,
    fontsSettled,
    fontsStatus: fontsSettled ? 'loaded' : 'loading',
    imageCount: 2,
    pendingImages,
    srclessImages,
    brokenImages: [],
    imageSetHash: 'h1',
    imageStructureHash: 's1',
    imageStructureCount: 2,
    imageParts: ['https://ex.test/a.png|100x100|0,0,100,100|c', 'https://ex.test/b.png|100x100|0,120,100,100|c'],
    imageContentParts: ['https://ex.test/a.png|100x100', 'https://ex.test/b.png|100x100'],
    imageStructureParts: ['100x100', '100x100'],
    docHeight,
    scrollWidth,
    hasRunningAnimations,
  };
}

/**
 * Build an isolated TabDevToolsHost backed by REAL TabDevToolsHost.sendCdpCommand
 * queueing/draining logic, simulating an occluded foreground compositor that stalls
 * on the main window (producing at most 1 rAF after invalidate, hanging Page.captureScreenshot)
 * while an off-screen painting host produces continuous frames and fast rasters.
 */
function createOcclusionHost(scenario) {
  const {
    isFg,
    occludedFgStall = false,
    docHeight = 11964,
    vw = 1200,
    vh = 800,
    url = 'https://example.test/shop',
    quietAgeMs = 5000,
    rasterDelayMs = 45,
    fullPagePngDelayMs = 1400,
    fullPageJpegDelayMs = 220,
    prewarmSteps = 0,
  } = scenario;

  let onPaintingHost = false;
  let invalidatesAfterInitial = 0;
  let rafStuckAfterOneInvalidate = occludedFgStall;
  let singleRafGivenAfterInvalidate = false;
  let lastMutationTs = Date.now() - quietAgeMs;
  let drainingEvents = 0;
  let attached = false;
  const detachListeners = new Set();
  const messageListeners = new Set();

  const sampleStatic = makeSample({ docHeight, scrollWidth: vw });

  const mockWc = {
    id: nextWcId++,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    getURL: () => url,
    on: () => {},
    removeListener: () => {},
    invalidate: () => {
      invalidatesAfterInitial += 1;
      singleRafGivenAfterInvalidate = false;
    },
    capturePage: async () => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
      toBitmap: () => Buffer.alloc(0),
    }),
    executeJavaScript: async (script) => {
      // Frame-liveness probe (1-rAF or 2-rAF expression)
      if (script.includes('requestAnimationFrame') && script.includes('withResolvers')) {
        if (onPaintingHost || !occludedFgStall) return true;
        // Occluded window without invalidate gives 0 rAFs; after wc.invalidate() it leaks
        // at most 1 single rAF (so 1-rAF probe passes, 2-rAF probe detects starvation!)
        const isDoubleRafProbe = (script.match(/requestAnimationFrame/g) || []).length >= 2;
        if (invalidatesAfterInitial > 0 && !singleRafGivenAfterInvalidate && !isDoubleRafProbe) {
          singleRafGivenAfterInvalidate = true;
          return true;
        }
        return false;
      }
      // Pre-capture quiescence sample
      if (script.includes('imageStructureHash') && script.includes('fontsSettled')) {
        return sampleStatic;
      }
      // Prewarm script
      if (script.includes('MAX_STEPS') || script.includes('walkStartedAt') || script.includes('scrollY')) {
        return {
          performed: prewarmSteps > 0,
          steps: prewarmSteps,
          startHeight: docHeight,
          endHeight: docHeight,
          stoppedReason: 'COMPLETE',
          infiniteScrollSuspected: false,
          totalImages: 2,
          pendingImages: 0,
          fontsReady: true,
          returnedToTop: true,
          elapsedMs: 1,
        };
      }
      // Scroll / height checks
      if (script.includes('scrollHeight') && !script.includes('imageStructureHash')) {
        return docHeight;
      }
      if (script.includes('window.scrollTo')) return true;
      return true;
    },
    debugger: {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => {
        if (attached) {
          attached = false;
          for (const fn of [...detachListeners]) fn();
        }
      },
      once: (ev, fn) => { if (ev === 'detach') detachListeners.add(fn); },
      on: (ev, fn) => { if (ev === 'message') messageListeners.add(fn); },
      removeListener: (ev, fn) => {
        if (ev === 'detach') detachListeners.delete(fn);
        if (ev === 'message') messageListeners.delete(fn);
      },
      sendCommand: async (method, params = {}) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (expr.includes('devicePixelRatio')) {
            return { result: { value: { vw, vh, dpr: 1, scrollX: 0, scrollY: 0, docH: docHeight, readyState: 'complete', hidden: false } } };
          }
          if (expr.includes('scrollHeight')) {
            return { result: { value: docHeight } };
          }
          return { result: { value: true } };
        }
        if (method === 'Page.captureScreenshot') {
          if (isFg && occludedFgStall && !onPaintingHost) {
            // Simulate Chromium DWM occluded window hanging Page.captureScreenshot({ fromSurface: true })
            drainingEvents += 1;
            return new Promise(() => {});
          }
          const clip = params.clip;
          const w = Math.round(clip?.width ?? vw);
          const h = Math.round(clip?.height ?? vh);
          const fmt = params.format === 'jpeg' ? 'jpeg' : 'png';
          const isFullClip = h > vh * 1.5;
          const waitMs = isFullClip
            ? (fmt === 'jpeg' ? fullPageJpegDelayMs : fullPagePngDelayMs)
            : rasterDelayMs;
          await delay(waitMs);
          if (fmt === 'jpeg') {
            return { data: makeValidJpeg(w, h).toString('base64') };
          }
          return { data: makeSolidPng(w, h, 24).toString('base64') };
        }
        return {};
      },
    },
  };

  const makeTab = (id) => ({
    state: { id, url, title: id, isLoading: false, canGoBack: false, canGoForward: false, crashed: false, zoomFactor: 1, devicePresetId: 'responsive' },
    focusedPane: 'desktop',
    view: {
      webContents: mockWc,
      getBounds: () => ({ x: 0, y: 76, width: vw, height: vh }),
      setBounds: () => {},
    },
  });
  const tabs = new Map([['tab-fg', makeTab('tab-fg')], ['tab-bg', makeTab('tab-bg')]]);
  const targetId = isFg ? 'tab-fg' : 'tab-bg';

  const ctx = {
    getTabWebContents: () => mockWc,
    getTabRecord: (id) => tabs.get(id),
    getActiveTabId: () => 'tab-fg',
    getAllTabs: () => tabs.entries(),
    broadcastState: () => {},
    getTabTerminalSession: () => 'term-1',
    visibleTerminalSessions: () => [],
    resolveTargetWorkspace: () => SCRATCH_ROOT,
    resolveAnnotationWorkspace: () => SCRATCH_ROOT,
    getTabUrl: (id) => tabs.get(id)?.state?.url ?? url,
    createTab: () => 'tab-fg',
    withTabAgentWorking: async (_id, action) => action(),
    runWithAttachedTabView: async (_view, action) => action(),
    isTabViewAttached: () => true,
    isWindowRenderable: () => true,
    getWindowPresentationState: () => ({ visible: true, minimized: false, maximized: true }),
    getLastVisualActivityAt: () => lastMutationTs,
    acquireCaptureLift: async (view) => {
      let released = false;
      return {
        view,
        origin: 'capture-host',
        liftedAtMs: Date.now(),
        get released() { return released; },
        upgradeToInWindow: () => true,
        release: () => { released = true; },
      };
    },
    withPaintingSurface: async (_tId, _pane, action, opts) => {
      if (!opts?.forcePaintingHost && !occludedFgStall) return action();
      onPaintingHost = true;
      await delay(35);
      try {
        return await action();
      } finally {
        onPaintingHost = false;
      }
    },
  };

  const devTools = new TabDevToolsHost(ctx);
  return { devTools, ctx, targetId, tabs, mockWc, getDrainingEvents: () => drainingEvents };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// Bench 1: Mục 1 — Viewport & Full-page CAPTURE_TIMEOUT (production bounds 8s / 60s)
// ---------------------------------------------------------------------------
async function runBench1() {
  // 100 viewport captures: 78 BG-LIFT, 12 healthy FG, 10 occluded FG
  const vpSpecs = [];
  for (let i = 0; i < 78; i++) vpSpecs.push({ isFg: false, occludedFgStall: false, rasterDelayMs: 65 });
  for (let i = 0; i < 12; i++) vpSpecs.push({ isFg: true, occludedFgStall: false, rasterDelayMs: 90 });
  for (let i = 0; i < 10; i++) vpSpecs.push({ isFg: true, occludedFgStall: true, rasterDelayMs: 90 });

  const vpResults = await runPool(vpSpecs, 25, async (spec) => {
    const h = createOcclusionHost({ ...spec, docHeight: 2400 });
    const t0 = Date.now();
    try {
      const env = await h.devTools.captureVerificationScreenshot(undefined, h.targetId, 'desktop', { timeoutMs: 8_000 });
      return { ok: true, ms: Date.now() - t0, rasterMs: env.timings?.rasterMs ?? 0, backend: env.backend, draining: h.getDrainingEvents() };
    } catch (err) {
      return { ok: false, ms: Date.now() - t0, code: err?.code || 'ERR', draining: h.getDrainingEvents() };
    } finally {
      h.devTools.dispose();
    }
  });

  // 20 full-page captures (11,964 px): 14 healthy + 6 occluded FG (production bound 60s)
  const fpSpecs = [];
  for (let i = 0; i < 14; i++) fpSpecs.push({ isFg: i % 3 === 0, occludedFgStall: false, docHeight: 11964, fullPagePngDelayMs: 650, fullPageJpegDelayMs: 140 });
  for (let i = 0; i < 6; i++) fpSpecs.push({ isFg: true, occludedFgStall: true, docHeight: 11964, fullPagePngDelayMs: 650, fullPageJpegDelayMs: 140 });

  const fpResults = await runPool(fpSpecs, 20, async (spec) => {
    const h = createOcclusionHost(spec);
    const t0 = Date.now();
    try {
      const env = await h.devTools.captureVerificationScreenshot(undefined, h.targetId, 'desktop', { fullPage: true, timeoutMs: 60_000 });
      return { ok: true, ms: Date.now() - t0, rasterMs: env.timings?.rasterMs ?? 0, format: env.format, tiles: env.tiles?.count ?? 1, draining: h.getDrainingEvents() };
    } catch (err) {
      return { ok: false, ms: Date.now() - t0, code: err?.code || 'ERR', draining: h.getDrainingEvents() };
    } finally {
      h.devTools.dispose();
    }
  });

  const vpTimeouts = vpResults.filter((r) => !r.ok).length;
  const fpTimeouts = fpResults.filter((r) => !r.ok).length;
  const vpDurations = vpResults.map((r) => r.ms);
  const fpDurations = fpResults.map((r) => r.ms);

  return {
    viewport: {
      total: vpResults.length,
      succeeded: vpResults.length - vpTimeouts,
      timeouts: vpTimeouts,
      timeoutRatePct: Number(((vpTimeouts / vpResults.length) * 100).toFixed(2)),
      p50Ms: pct(vpDurations, 0.5),
      p95Ms: pct(vpDurations, 0.95),
      sumDurationMs: vpDurations.reduce((a, b) => a + b, 0),
    },
    fullPage: {
      total: fpResults.length,
      succeeded: fpResults.length - fpTimeouts,
      timeouts: fpTimeouts,
      timeoutRatePct: Number(((fpTimeouts / fpResults.length) * 100).toFixed(2)),
      p50Ms: pct(fpDurations, 0.5),
      p95Ms: pct(fpDurations, 0.95),
      sumDurationMs: fpDurations.reduce((a, b) => a + b, 0),
    },
  };
}

// ---------------------------------------------------------------------------
// Bench 2: Mục 2 — BrowserControlPort.screenshotFullPage latency & format
// ---------------------------------------------------------------------------
async function runBench2() {
  // 12 full-page captures matching main.log mix: 8 healthy (11,964px) + 4 occluded FG stalls
  const specs = [
    ...Array.from({ length: 8 }, () => ({ isFg: true, occludedFgStall: false, docHeight: 11964, fullPagePngDelayMs: 1200, fullPageJpegDelayMs: 180 })),
    ...Array.from({ length: 4 }, () => ({ isFg: true, occludedFgStall: true, docHeight: 11964, fullPagePngDelayMs: 1200, fullPageJpegDelayMs: 180 })),
  ];

  const results = await runPool(specs, 12, async (spec, idx) => {
    const h = createOcclusionHost(spec);
    const hostPort = {
      hasTab: () => true,
      isTabAllowed: () => true,
      getTabList: () => [{ id: h.targetId }],
      getManagedTabIds: () => new Set([h.targetId]),
      getDocumentGeneration: () => 1,
      getTabUrl: () => 'https://example.test/shop',
      getRedirectChain: () => [],
      isCurrentTarget: () => true,
      readRenderSurface: async () => ({ vw: 1200, vh: 800, dpr: 1, scrollX: 0, scrollY: 0, docH: 11964, readyState: 'complete', hidden: false }),
      captureVerificationScreenshot: (rect, tabId, paneId, options) => h.devTools.captureVerificationScreenshot(rect, tabId, paneId, options),
      reapplyTabGeometry: async () => ({ before: { width: 1200, height: 800, scrollX: 0, scrollY: 0 }, after: { width: 1200, height: 800, scrollX: 0, scrollY: 0 }, restored: true, attempts: 1 }),
      drainTarget: async (tabId, paneId, timeoutMs) => h.devTools.drainTarget(tabId, paneId, timeoutMs),
      isTargetDraining: (tabId, paneId) => h.devTools.isTargetDraining(tabId, paneId),
      evalJs: (expr, tabId, paneId, ug, to) => h.devTools.evalJs(expr, tabId, paneId, ug, to),
      setViewportSize: async () => true,
      closeTab: () => true,
      createTab: () => h.targetId,
      navigate: async () => true,
    };
    const port = new BrowserControlPort(hostPort);
    const target = {
      tabId: h.targetId,
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runtimeId: 'rt-1',
      browserEpoch: 1,
      documentGeneration: 1,
    };
    const t0 = Date.now();
    try {
      const res = await port.screenshotFullPage(target, `run-b2-${idx}`, `att-${idx}`, h.targetId, 'desktop');
      return { ok: true, ms: Date.now() - t0, format: res?.receipt?.format ?? 'unknown', bytes: res?.byteLength ?? 0 };
    } catch (err) {
      return { ok: false, ms: Date.now() - t0, code: err?.code || 'ERR' };
    } finally {
      h.devTools.dispose();
    }
  });

  const ok = results.filter((r) => r.ok);
  const allMs = results.map((r) => r.ms);
  const okMs = ok.map((r) => r.ms);
  return {
    total: results.length,
    succeeded: ok.length,
    timeouts: results.length - ok.length,
    allP50Ms: pct(allMs, 0.5),
    allP95Ms: pct(allMs, 0.95),
    okP50Ms: pct(okMs, 0.5),
    okP95Ms: pct(okMs, 0.95),
    deliveredJpegCount: ok.filter((r) => r.format === 'jpeg').length,
    deliveredPngCount: ok.filter((r) => r.format === 'png').length,
    avgBytes: ok.length ? Math.round(ok.reduce((s, r) => s + r.bytes, 0) / ok.length) : 0,
  };
}

// ---------------------------------------------------------------------------
// Bench 3: Mục 3 — Adaptive settle (100 captures: 80 quiet, 10 Google, 10 active)
// ---------------------------------------------------------------------------
async function runBench3() {
  const specs = [
    ...Array.from({ length: 80 }, () => ({ url: 'https://shop.example.test/products', quietAgeMs: 5000 })),
    ...Array.from({ length: 10 }, () => ({ url: 'https://www.google.com/search?q=haravan', quietAgeMs: 5000 })),
    ...Array.from({ length: 10 }, () => ({ url: 'https://shop.example.test/cart', quietAgeMs: 50 })),
  ];

  const results = await runPool(specs, 25, async (spec) => {
    const h = createOcclusionHost({
      isFg: false,
      occludedFgStall: false,
      docHeight: 2400,
      rasterDelayMs: 5,
      url: spec.url,
      quietAgeMs: spec.quietAgeMs,
    });
    try {
      const env = await h.devTools.captureVerificationScreenshot(undefined, h.targetId, 'desktop', { timeoutMs: 8_000 });
      return { url: spec.url, quietAgeMs: spec.quietAgeMs, settleMs: env.timings?.settleMs ?? 0 };
    } finally {
      h.devTools.dispose();
    }
  });

  const allSettle = results.map((r) => r.settleMs);
  const quietSettle = results.slice(0, 80).map((r) => r.settleMs);
  const googleSettle = results.slice(80, 90).map((r) => r.settleMs);
  const activeSettle = results.slice(90, 100).map((r) => r.settleMs);

  return {
    total: results.length,
    allP50Ms: pct(allSettle, 0.5),
    allP95Ms: pct(allSettle, 0.95),
    allTotalSettleMs: allSettle.reduce((a, b) => a + b, 0),
    quietP50Ms: pct(quietSettle, 0.5),
    googleP50Ms: pct(googleSettle, 0.5),
    activeP50Ms: pct(activeSettle, 0.5),
  };
}

// ---------------------------------------------------------------------------
// Bench 4: Mục 4 — Visibility classification & idle surface timers
// ---------------------------------------------------------------------------
function runBench4() {
  const manager = new ProjectWindowShell({ owner: { kind: 'unassigned' }, title: 'Manager', bounds: { x: 0, y: 0, width: 1440, height: 900 }, show: true });
  const parked = new ProjectWindowShell({ owner: { kind: 'project', projectId: 'proj-parked' }, title: 'Parked', bounds: { x: 0, y: 0, width: 1440, height: 900 }, show: false });
  parked.setDockLender(() => manager);
  const host = new NativeTabHost(parked);
  const fgTabId = host.createTab('https://example.test/fg', true);
  const bgTabId = host.createTab('https://example.test/bg', false);
  const bgTab = host.tabs.get(bgTabId);
  const fgTab = host.tabs.get(fgTabId);
  fgTab.state.isLoading = false;
  bgTab.state.isLoading = false;

  const origSetTimeout = globalThis.setTimeout;
  const capturedAgentLingers = [];
  const capturedHostReapDelays = [];
  const origHoldForAgent = parked.holdForAgent.bind(parked);
  parked.holdForAgent = function spyHoldForAgent(lingerMs) {
    capturedAgentLingers.push(lingerMs);
    return origHoldForAgent(lingerMs);
  };
  globalThis.setTimeout = function spyTimeout(fn, ms, ...rest) {
    recordedSetTimeoutDelays.push(ms);
    return origSetTimeout.call(this, fn, ms, ...rest);
  };

  let lentFalseVisibleCount = 0;
  let tempAttachFalseVisibleCount = 0;
  let tempAttachProtectedCount = 0;
  let lentEligibleAfterLinger = 0;

  try {
    const now = Date.now();
    // Simulate 100 sweep evaluations while agent is lending parked shell & temporarily attaching bg tab
    recordedSetTimeoutDelays.length = 0;
    host.noteAgentTabActivity(fgTabId);

    host.temporaryViewAttachCounts ??= new WeakMap();
    host.temporaryViewAttachCounts.set(bgTab.view, { count: 1, attachedByHelper: true });

    const bound = new Set();
    const cdpBound = new Set();
    fgTab.lastActiveAt = now - 10 * 60_000;
    fgTab.agentActivityAt = now - 10 * 60_000;
    bgTab.lastActiveAt = now - 10 * 60_000;
    bgTab.agentActivityAt = now - 10 * 60_000;

    for (let i = 0; i < 100; i++) {
      const fgCand = host.buildIdleDiscardCandidate(fgTabId, fgTab, bound, cdpBound, { now });
      const fgDec = evaluateIdleTabDiscard(fgCand, { now, idleMs: 120_000, enabled: true });
      if (!fgDec.discard && fgDec.reason === 'visible') lentFalseVisibleCount++;

      const bgCand = host.buildIdleDiscardCandidate(bgTabId, bgTab, bound, cdpBound, { now });
      const bgDec = evaluateIdleTabDiscard(bgCand, { now, idleMs: 120_000, enabled: true });
      if (!bgDec.discard && bgDec.reason === 'visible') tempAttachFalseVisibleCount++;
      if (!bgDec.discard && bgDec.reason === 'agent-locked') tempAttachProtectedCount++;
    }

    // Check captureHostWindow idle reap timer duration
    recordedSetTimeoutDelays.length = 0;
    host.ensureCaptureHostWindow?.();
    host.scheduleCaptureHostIdleReap?.();
    capturedHostReapDelays.push(...recordedSetTimeoutDelays);

    // Check parked shell active tab eligibility once agent linger expires (lend dropped)
    parked.dropAgentPresence?.();
    const later = now + 10 * 60_000;
    host.hostHiddenSince = now;
    const fgAfterCand = host.buildIdleDiscardCandidate(fgTabId, fgTab, bound, cdpBound, { now: later });
    const fgAfterDec = evaluateIdleTabDiscard(fgAfterCand, { now: later, idleMs: 120_000, enabled: true });
    if (fgAfterDec.discard) lentEligibleAfterLinger = 1;
  } finally {
    globalThis.setTimeout = origSetTimeout;
    try { host.dispose(); } catch {}
    try { parked.dispose(); } catch {}
    try { manager.dispose(); } catch {}
  }

  return {
    sweeps: 100,
    lentFalseVisibleCount,
    tempAttachFalseVisibleCount,
    tempAttachProtectedCount,
    lentEligibleAfterLinger,
    agentPresenceLingerMs: capturedAgentLingers[0] ?? null,
    captureHostIdleReapMs: capturedHostReapDelays.filter((d) => d >= 1000)[0] ?? null,
  };
}

// ---------------------------------------------------------------------------
// Bench 5: Mục 6 — Replay real main.log + main.log.1 metadata (no secret values)
// ---------------------------------------------------------------------------
async function runBench5Async() {
  const logFiles = [
    'E:/Work/.antifan-data/runtime/logs/main.log.1',
    'E:/Work/.antifan-data/runtime/logs/main.log',
  ];
  const googleEvents = [];
  const pressureEvents = [];
  for (const f of logFiles) {
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.event === 'cookies.googleAuth' && obj.kind === 'changed' && Array.isArray(obj.changes)) {
        googleEvents.push({
          ts: obj.ts,
          partition: obj.partition,
          changes: obj.changes.map((c) => ({ domain: c.domain, name: c.name, cause: c.cause, removed: c.removed === true })),
        });
      } else if (obj.event === 'cookie-jar.pressure') {
        pressureEvents.push({
          ts: obj.ts,
          partition: obj.partition,
          action: obj.action,
          totalCookies: Number(obj.totalCookies) || 0,
          count: Number(obj.count) || 0,
          topDomains: Array.isArray(obj.topDomains) ? obj.topDomains : [],
        });
      }
    }
  }
  googleEvents.sort((a, b) => a.ts - b.ts);
  pressureEvents.sort((a, b) => a.ts - b.ts);

  const flushImmediate = () => new Promise((r) => setImmediate(r));
  const gaT0 = googleEvents[0]?.ts || Date.now();
  let googleAuth;
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: gaT0 });
  try {
    let gaListener = null;
    const gaJar = {
      cookies: {
        on: (_ev, fn) => { gaListener = fn; },
        get: async () => [{ name: 'SID', domain: '.google.com' }],
      },
    };
    const gaRecords = [];
    armGoogleAuthCookieLog(gaJar, 'persist:profile-profile-2', (r) => gaRecords.push(r));
    await flushImmediate();
    let cur = gaT0;
    for (const ev of googleEvents) {
      if (ev.ts > cur) {
        mock.timers.tick(ev.ts - cur);
        cur = ev.ts;
      }
      for (const ch of ev.changes) {
        gaListener?.({}, { domain: ch.domain, name: ch.name, value: 'redacted' }, ch.cause, ch.removed);
      }
    }
    mock.timers.tick(500);

    const gaChangedEmitted = gaRecords.filter((r) => r.kind === 'changed');
    const gaSuppressedSum = gaChangedEmitted.reduce((s, r) => s + (r.suppressedRotations || 0), 0);
    const isCriticalGa = (ch) =>
      ch.cause === 'evicted' || ch.cause === 'explicit' || ch.cause === 'expired' || ch.cause === 'expired-overwrite' ||
      !/^(SIDCC|SIDTS|SIDRTS|__Secure-[13]P(SIDCC|SIDTS|SIDRTS))$/.test(ch.name);
    const inputCriticalBatches = googleEvents.filter((e) => e.changes.some(isCriticalGa)).length;
    const emittedCriticalBatches = gaChangedEmitted.filter((e) => e.changes.some(isCriticalGa)).length;
    googleAuth = {
      inputChangedEvents: googleEvents.length,
      emittedChangedEvents: gaChangedEmitted.length,
      suppressedRotationsRecorded: gaSuppressedSum,
      inputCriticalBatches,
      emittedCriticalBatches,
    };
  } finally {
    mock.timers.reset();
  }

  let cookieJarPressure = { inputEvents: pressureEvents.length, emittedEvents: pressureEvents.length, note: 'guard absent on this commit' };
  if (typeof armCookieJarPressureGuard === 'function') {
    const sweeps = [];
    for (const ev of pressureEvents) {
      const last = sweeps[sweeps.length - 1];
      if (last && Math.abs(ev.ts - last.ts) <= 500) {
        if (ev.action === 'pressure') { last.totalCookies = ev.totalCookies; last.topDomains = ev.topDomains; }
        if (ev.action === 'garbage-pruned') last.garbageCount += ev.count;
        if (ev.action === 'storefront-ui-pruned') last.uiCount += ev.count;
      } else {
        sweeps.push({
          ts: ev.ts,
          totalCookies: ev.totalCookies,
          topDomains: ev.topDomains,
          garbageCount: ev.action === 'garbage-pruned' ? ev.count : 0,
          uiCount: ev.action === 'storefront-ui-pruned' ? ev.count : 0,
        });
      }
    }

    const buildCookiesForSweep = (s, nowMs) => {
      const list = [];
      const doms = s.topDomains.length ? s.topDomains : [{ domain: 'example.com', count: s.totalCookies }];
      for (let i = 0; i < s.garbageCount; i++) {
        list.push({ name: '_fbp', value: 'x', domain: 'shop.myharavan.com', path: '/', expirationDate: Math.floor(nowMs / 1000) + 3600 });
      }
      for (let i = 0; i < s.uiCount; i++) {
        list.push({ name: 'cart_currency', value: 'x', domain: 'shop.myharavan.com', path: '/', expirationDate: Math.floor(nowMs / 1000) + 3600 });
      }
      let remaining = Math.max(0, s.totalCookies - list.length);
      for (const d of doms) {
        const take = Math.min(remaining, d.count);
        for (let i = 0; i < take; i++) {
          list.push({ name: `k_${i}`, value: 'x', domain: d.domain, path: '/' });
        }
        remaining -= take;
      }
      for (let i = 0; i < remaining; i++) {
        list.push({ name: `f_${i}`, value: 'x', domain: `misc-${i % 20}.example.com`, path: '/' });
      }
      return list;
    };

    const t0 = sweeps[0]?.ts || Date.now();
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: t0 });
    try {
      let cjListener = null;
      let currentCookies = [];
      const cjStore = {
        cookies: {
          on: (_ev, fn) => { cjListener = fn; },
          get: async () => currentCookies,
          remove: async () => {},
        },
      };
      const cjRecords = [];
      armCookieJarPressureGuard(cjStore, 'persist:profile-profile-2', (r) => cjRecords.push(r), { debounceMs: 10, periodMs: 15_000 });

      let cur = t0;
      for (const s of sweeps) {
        if (s.ts > cur) { mock.timers.tick(s.ts - cur); cur = s.ts; }
        currentCookies = buildCookiesForSweep(s, cur);
        cjListener?.({}, { name: 'x', domain: 'shop.myharavan.com' }, 'inserted', false);
        mock.timers.tick(20);
        cur += 20;
        await flushImmediate();
      }
      cookieJarPressure = {
        inputSweeps: sweeps.length,
        inputLogEvents: pressureEvents.length,
        emittedEvents: cjRecords.length,
        emittedByAction: cjRecords.reduce((m, r) => { m[r.action] = (m[r.action] || 0) + 1; return m; }, {}),
        suppressedEventsRecorded: cjRecords.reduce((s, r) => s + (r.suppressedEvents || 0), 0),
        suppressedCountRecorded: cjRecords.reduce((s, r) => s + (r.suppressedCount || 0), 0),
        firstPressurePreserved: cjRecords[0]?.action === 'pressure',
      };
    } finally {
      mock.timers.reset();
    }
  }
  return { googleAuth, cookieJarPressure };
}

async function main() {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
  const startedAt = new Date().toISOString();

  const bench4 = runBench4();
  const bench5 = await runBench5Async();
  const bench3 = await runBench3();
  const bench1 = await runBench1();
  const bench2 = await runBench2();

  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    host: { cpus: os.cpus().length, totalMemMB: Math.round(os.totalmem() / 1024 / 1024) },
    bench1_captureTimeouts: bench1,
    bench2_fullPagePort: bench2,
    bench3_adaptiveSettle: bench3,
    bench4_visibilityAndGpuReap: bench4,
    bench5_logReplay: bench5,
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));
}

try {
  await main();
} finally {
  try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }); } catch {}
}
