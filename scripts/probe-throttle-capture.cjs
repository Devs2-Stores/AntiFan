/**
 * Diagnostic probe & benchmark for background/covered surface throttling and capture:
 *
 * 1. Electron mode (default: Electron/Chrome defaults, no occlusion switches):
 *    - --disable-occlusion            append CalculateNativeWinOcclusion + disable-backgrounding-occluded-windows
 *    - --disable-native-occlusion-only append only disable-features=CalculateNativeWinOcclusion
 *    - --disable-bg-occluded-only      append only disable-backgrounding-occluded-windows
 *    Measures:
 *      H1..H6: hidden/detached background view rates, detach-order throttling, covered/captureHost/in-window lift & emulation
 *      C1..C8: covered window (fully occluded by an always-on-top BrowserWindow) rates, rAF liveness, capture, emulation, lifts
 *      M1..M4: minimized + restored window capture
 *
 * 2. Node benchmark mode (--sticky-bench):
 *    Runs compiled NativeTabHost + TabAutomationHost from ANTIFAN_COMPILED_ROOT (default .compiled-throttle)
 *    under simulated 20-agent background load over a 60s window using node:test mock timers.
 */
'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const args = new Set(process.argv.slice(2));
const STICKY_BENCH = args.has('--sticky-bench');

async function runStickyBench() {
  const { mock } = require('node:test');
  const tempRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sticky-bench-runtime-'));
  const prevRuntimeDir = process.env.ANTIFAN_RUNTIME_DIR;
  const prevDataRoot = process.env.ANTIFAN_DATA_ROOT;
  process.env.ANTIFAN_RUNTIME_DIR = tempRuntimeDir;
  process.env.ANTIFAN_DATA_ROOT = path.join(tempRuntimeDir, 'data');

  const compiledRoot = process.env.ANTIFAN_COMPILED_ROOT
    ? path.resolve(process.env.ANTIFAN_COMPILED_ROOT)
    : path.resolve(__dirname, '..', '.compiled-throttle');

  const { NativeTabHost } = require(path.join(compiledRoot, 'src', 'main', 'browser', 'native-tab-host.js'));
  const { lifecycleLogDrained } = require(path.join(compiledRoot, 'src', 'main', 'diagnostics', 'main-lifecycle-log.js'));

  const AGENT_COUNT = 20;
  const WINDOW_MS = 60_000;
  const TOOL_PERIOD_MS = 3_000;
  const TOOL_DURATION_MS = 50;
  const LINGER_MS = 750;
  const TICK_STEP_MS = 25;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  function createBenchHost() {
    const host = Object.create(NativeTabHost.prototype);
    const children = [];
    let detachedToggleCalls = 0;

    const makeTab = (id, initialThrottled) => {
      let throttled = initialThrottled;
      let lastChangedAt = 0;
      let inFlightOps = 0;
      let activeHold = false;
      let lingerPending = false;

      const metrics = {
        inFlightUnthrottledMs: 0,
        stickyTailUnthrottledMs: 0,
        lingerUnthrottledMs: 0,
        postLingerLeakMs: 0,
        totalUnthrottledMs: 0,
      };

      const viewRef = { webContents: null };
      const wc = {
        id: Math.floor(Math.random() * 1_000_000),
        isDestroyed: () => false,
        isCrashed: () => false,
        getURL: () => `https://example.test/${id}`,
        invalidate: () => {},
        focus: () => {},
        executeJavaScript: async () => undefined,
        getBackgroundThrottling: () => throttled,
        setBackgroundThrottling: (allowed) => {
          const now = Date.now();
          if (!children.includes(viewRef.view)) {
            detachedToggleCalls += 1;
          }
          if (!throttled && allowed) {
            lastChangedAt = now;
          } else if (throttled && !allowed) {
            lastChangedAt = now;
          }
          throttled = allowed;
        },
      };
      const view = {
        webContents: wc,
        setBounds: () => {},
        getBounds: () => ({ x: 0, y: 0, width: 1280, height: 710 }),
        setBackgroundColor: () => {},
      };
      viewRef.view = view;

      const state = {
        id,
        url: `https://example.test/${id}`,
        title: id,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1.0,
        aiState: 'idle',
      };

      const tab = { state, view, focusedPane: 'desktop' };
      return {
        id,
        tab,
        view,
        wc,
        metrics,
        isThrottled: () => throttled,
        getLastChangedAt: () => lastChangedAt,
        setInFlight: (delta) => { inFlightOps += delta; },
        getInFlight: () => inFlightOps,
        setActiveHold: (v) => { activeHold = v; },
        getActiveHold: () => activeHold,
        setLingerPending: (v) => { lingerPending = v; },
        getLingerPending: () => lingerPending,
        recordStep: (stepMs) => {
          if (throttled) return;
          metrics.totalUnthrottledMs += stepMs;
          if (inFlightOps > 0 || activeHold) {
            metrics.inFlightUnthrottledMs += stepMs;
          } else if (lingerPending) {
            metrics.lingerUnthrottledMs += stepMs;
          } else if (state.aiState === 'agent_working') {
            metrics.stickyTailUnthrottledMs += stepMs;
          } else {
            metrics.postLingerLeakMs += stepMs;
          }
        },
      };
    };

    const fg = makeTab('tab-fg', false);
    children.push(fg.view);
    const bgs = [];
    for (let i = 0; i < AGENT_COUNT; i += 1) {
      bgs.push(makeTab(`tab-bg-${i}`, true));
    }

    const allTabs = [fg, ...bgs];
    host.isDisposed = false;
    host.agentInputInFlight = 0;
    host.lastUserInputAtMs = 0;
    host.browserEpoch = 1;
    host.activeTabId = fg.id;
    host.automationTabId = null;
    host.captureLift = null;
    host.captureLiftQueue = [];
    host.captureLiftToken = 0;
    host.temporaryViewAttachCounts = new WeakMap();
    host.tabByWebContents = new WeakMap(allTabs.map((t) => [t.wc, { tabId: t.id, tab: t.tab }]));
    host.tabs = new Map(allTabs.map((t) => [t.id, t.tab]));
    host.tabOrder = allTabs.map((t) => t.id);
    host.appliedClipRadius = new WeakMap();
    host.touchEmulationStates = new WeakMap();
    host.pendingEmulationDeferrals = new WeakMap();
    host.shell = {
      window: {
        isDestroyed: () => false,
        getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
        getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
        contentView: {
          children,
          addChildView: (view, index) => {
            const existing = children.indexOf(view);
            if (existing >= 0) children.splice(existing, 1);
            const at = typeof index === 'number' ? Math.max(0, Math.min(index, children.length)) : children.length;
            children.splice(at, 0, view);
          },
          removeChildView: (view) => {
            const at = children.indexOf(view);
            if (at >= 0) children.splice(at, 1);
          },
        },
        on: () => {},
        removeListener: () => {},
      },
      frameBackdropView: null,
      sidebarView: null,
      toolbarView: null,
      isSidebarOpen: false,
      sidebarWidth: 380,
      getContentGeometry: () => ({ availableWidth: 1280, availableHeight: 710, yOffset: 90 }),
      applyChromeBounds: () => {},
    };
    host.getToolbarHeight = () => 90;
    host.layOutDetachedView = () => {};
    host.updateLayout = () => {};
    host.broadcastState = () => {};
    host.setSafeUserAgent = () => {};
    host.applyTabDeviceEmulation = () => {};

    return {
      host,
      bgs,
      getDetachedToggleCalls: () => detachedToggleCalls,
    };
  }

  async function runScenario(name, opts) {
    const withLingerAndAttach = Boolean(opts && opts.withLingerAndAttach);
    const withMark = Boolean(opts && opts.withMark);
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const { host, bgs, getDetachedToggleCalls } = createBenchHost();
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const triggerAgentOp = (bg) => {
      bg.setInFlight(1);
      if (withMark) {
        host.markTabAgentWorking(bg.id, 5000);
      }
      if (!withLingerAndAttach) {
        void host.withTabAgentWorking(bg.id, () => delay(TOOL_DURATION_MS)).finally(() => {
          bg.setInFlight(-1);
        });
        return;
      }
      void host.withTabAgentWorking(bg.id, async () => {
        bg.setActiveHold(true);
        try {
          await host.runWithAttachedTabView(bg.view, () => delay(TOOL_DURATION_MS), false, { lingerMs: LINGER_MS });
        } finally {
          bg.setActiveHold(false);
        }
      }).finally(() => {
        bg.setInFlight(-1);
      });
    };

    try {
      for (let t = 0; t < WINDOW_MS; t += TICK_STEP_MS) {
        for (let i = 0; i < bgs.length; i += 1) {
          const bg = bgs[i];
          const phase = i * 150;
          if (t >= phase && (t - phase) % TOOL_PERIOD_MS === 0) {
            triggerAgentOp(bg);
          }
        }
        await flushMicrotasks();
        for (const bg of bgs) {
          const attachState = host.temporaryViewAttachCounts.get(bg.view);
          bg.setLingerPending(Boolean(attachState && attachState.lingerTimer !== undefined));
          bg.recordStep(TICK_STEP_MS);
        }
        mock.timers.tick(TICK_STEP_MS);
        await flushMicrotasks();
      }
    } finally {
      host.clearAllAgentWorking();
      mock.timers.reset();
    }

    const totals = bgs.reduce(
      (acc, bg) => {
        acc.inFlightUnthrottledTabMs += bg.metrics.inFlightUnthrottledMs;
        acc.stickyTailUnthrottledTabMs += bg.metrics.stickyTailUnthrottledMs;
        acc.lingerUnthrottledTabMs += bg.metrics.lingerUnthrottledMs;
        acc.postLingerLeakTabMs += bg.metrics.postLingerLeakMs;
        acc.totalUnthrottledTabMs += bg.metrics.totalUnthrottledMs;
        return acc;
      },
      {
        inFlightUnthrottledTabMs: 0,
        stickyTailUnthrottledTabMs: 0,
        lingerUnthrottledTabMs: 0,
        postLingerLeakTabMs: 0,
        totalUnthrottledTabMs: 0,
      }
    );

    const maxPossibleTabMs = AGENT_COUNT * WINDOW_MS;
    return {
      scenario: name,
      agents: AGENT_COUNT,
      windowMs: WINDOW_MS,
      toolDurationMs: TOOL_DURATION_MS,
      toolPeriodMs: TOOL_PERIOD_MS,
      maxPossibleTabMs,
      ...totals,
      unthrottledPct: Number(((totals.totalUnthrottledTabMs / maxPossibleTabMs) * 100).toFixed(2)),
      detachedToggleCalls: getDetachedToggleCalls(),
    };
  }

  try {
    const markOnly = await runScenario('markTabAgentWorking_5s_plus_inFlight_50ms_every_3s', { withMark: true, withLingerAndAttach: false });
    const withLingerAndMark = await runScenario('withTabAgentWorking_plus_runWithAttachedTabView_linger750_and_mark5s', { withMark: true, withLingerAndAttach: true });
    const withLingerNoMark = await runScenario('withTabAgentWorking_plus_runWithAttachedTabView_linger750_no_mark', { withMark: false, withLingerAndAttach: true });
    console.log('=== STICKY BENCH RESULTS ===');
    console.log(JSON.stringify({ compiledRoot, scenarios: [markOnly, withLingerAndMark, withLingerNoMark] }, null, 2));
  } finally {
    await lifecycleLogDrained();
    if (prevRuntimeDir === undefined) delete process.env.ANTIFAN_RUNTIME_DIR;
    else process.env.ANTIFAN_RUNTIME_DIR = prevRuntimeDir;
    if (prevDataRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
    else process.env.ANTIFAN_DATA_ROOT = prevDataRoot;
    try { fs.rmSync(tempRuntimeDir, { recursive: true, force: true }); } catch {}
  }
}

if (STICKY_BENCH) {
  runStickyBench()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('STICKY BENCH FAILED:', err);
      process.exit(1);
    });
  return;
}

const { app, BrowserWindow, WebContentsView, screen } = require('electron');

const DISABLE_ALL_OCCLUSION = args.has('--disable-occlusion');
const DISABLE_NATIVE_OCCLUSION_ONLY = args.has('--disable-native-occlusion-only');
const DISABLE_BG_OCCLUDED_ONLY = args.has('--disable-bg-occluded-only');

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-throttle-probe-'));
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('no-sandbox');

const activeSwitches = [];
if (DISABLE_ALL_OCCLUSION || DISABLE_NATIVE_OCCLUSION_ONLY) {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  activeSwitches.push('disable-features=CalculateNativeWinOcclusion');
}
if (DISABLE_ALL_OCCLUSION || DISABLE_BG_OCCLUDED_ONLY) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  activeSwitches.push('disable-backgrounding-occluded-windows');
}

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { margin: 0; font: 16px sans-serif; background: #123; color: #fff; --narrow: 0; }
  @media (max-width: 500px) { body { --narrow: 1; } }
  .spin { width: 120px; height: 120px; background: #e33; animation: spin 2s linear infinite; }
  @keyframes spin { from { transform: rotate(0) } to { transform: rotate(360deg) } }
  .tall { height: 3000px; }
</style>
</head>
<body>
  <h1>THROTTLE PROBE</h1>
  <div class="spin"></div>
  <div class="tall"></div>
  <script>
    window.__rafCount = 0;
    window.__timerCount = 0;
    (function tickRaf() {
      window.__rafCount += 1;
      requestAnimationFrame(tickRaf);
    })();
    setInterval(() => {
      window.__timerCount += 1;
    }, 50);
  </script>
</body>
</html>`)}`;

const COVER_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><body style="margin:0;background:#111;color:#aaa;font:20px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">OCCLUDING WINDOW</body></html>`)}`;

const FRAME_LIVENESS_PROBE_EXPRESSION = `(() => {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => resolve(false), 300);
  try {
    requestAnimationFrame(() => { clearTimeout(timer); resolve(true); });
  } catch { resolve(false); }
  return promise;
})()`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(p, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]);
}

function readThrottling(wc) {
  try {
    if (typeof wc.getBackgroundThrottling === 'function') return wc.getBackgroundThrottling();
    if (typeof wc.backgroundThrottling === 'boolean') return wc.backgroundThrottling;
  } catch {}
  return undefined;
}

async function safeEval(wc, expr, bound = 6000) {
  const res = await withTimeout(wc.executeJavaScript(expr).catch((e) => ({ __err: e.message })), bound);
  if (res === null) return { __err: `TIMEOUT(${bound}ms)` };
  return res;
}

async function measureRates(wc, durationMs = 1000) {
  const before = await safeEval(wc, '({ visibilityState: document.visibilityState, raf: window.__rafCount, timer: window.__timerCount })');
  if (before && before.__err) return { ok: false, err: before.__err, backgroundThrottling: readThrottling(wc) };
  await delay(durationMs);
  const after = await safeEval(wc, '({ visibilityState: document.visibilityState, raf: window.__rafCount, timer: window.__timerCount })');
  if (after && after.__err) return { ok: false, err: after.__err, backgroundThrottling: readThrottling(wc) };
  return {
    ok: true,
    visibilityState: after.visibilityState,
    backgroundThrottling: readThrottling(wc),
    rafDelta: after.raf - before.raf,
    timerDelta: after.timer - before.timer,
  };
}

async function probeRafLiveness(wc, bound = 800) {
  const res = await safeEval(wc, FRAME_LIVENESS_PROBE_EXPRESSION, bound);
  if (res && res.__err) return { ok: false, alive: null, err: res.__err };
  return { ok: true, alive: res === true };
}

async function cdpShot(wc, captureBeyondViewport = false, bound = 8000) {
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Page.enable');
  } catch (e) {
    return { ok: false, ms: 0, err: `attach: ${e.message}` };
  }
  const t0 = Date.now();
  const res = await withTimeout(
    wc.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport,
    }).catch((e) => ({ __err: e.message })),
    bound
  );
  const ms = Date.now() - t0;
  if (res === null) return { ok: false, ms, err: `TIMEOUT(${bound}ms)` };
  if (res.__err) return { ok: false, ms, err: String(res.__err).slice(0, 120) };
  return { ok: true, ms, bytes: res.data ? res.data.length : 0 };
}

async function pageShot(wc, bound = 8000) {
  const t0 = Date.now();
  const img = await withTimeout(wc.capturePage().catch((e) => ({ __err: e.message })), bound);
  const ms = Date.now() - t0;
  if (!img) return { ok: false, ms, err: `TIMEOUT(${bound}ms)` };
  if (img.__err) return { ok: false, ms, err: String(img.__err).slice(0, 120) };
  const size = img.getSize();
  return { ok: !img.isEmpty(), ms, bytes: img.toPNG().length, size: `${size.width}x${size.height}` };
}

async function probeVisualQaResize(wc, expectedRestoredWidth) {
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
      dontSetVisibleSize: true,
    });
    await delay(250);
    const narrow = await safeEval(wc, `({
      innerWidth: window.innerWidth,
      clientWidth: document.documentElement.clientWidth,
      scrollHeight: document.body.scrollHeight,
      narrowVar: getComputedStyle(document.body).getPropertyValue('--narrow').trim(),
      matchNarrow: window.matchMedia('(max-width: 500px)').matches
    })`);
    await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    await delay(250);
    const restored = await safeEval(wc, `({
      innerWidth: window.innerWidth,
      clientWidth: document.documentElement.clientWidth,
      matchNarrow: window.matchMedia('(max-width: 500px)').matches
    })`);
    const ok = Boolean(
      narrow && !narrow.__err &&
      restored && !restored.__err &&
      narrow.innerWidth === 390 &&
      narrow.matchNarrow === true &&
      restored.innerWidth === expectedRestoredWidth &&
      restored.matchNarrow === false
    );
    return { ok, expectedRestoredWidth, narrow, restored };
  } catch (e) {
    return { ok: false, err: e.message };
  }
}

async function probeSurfaceBundle(wc, label, expectedWidth) {
  const raf = await probeRafLiveness(wc);
  const cdpViewport = await cdpShot(wc, false);
  const cdpBeyond = await cdpShot(wc, true);
  const capPage = await pageShot(wc);
  const visualQaResize = expectedWidth ? await probeVisualQaResize(wc, expectedWidth) : undefined;
  return {
    label,
    rafLiveness: raf,
    cdpViewport,
    cdpBeyond,
    capturePage: capPage,
    ...(visualQaResize ? { visualQaResize } : {}),
  };
}

function attachInOrder(parentWin, views) {
  for (const v of views) {
    try {
      if (parentWin.contentView.children.includes(v)) {
        parentWin.contentView.removeChildView(v);
      }
      parentWin.contentView.addChildView(v);
    } catch {}
  }
}

app.whenReady().then(async () => {
  let win = null;
  let coverWin = null;
  let captureHost = null;
  let coverBounds = null;
  const results = {};

  try {
    const workArea = screen.getPrimaryDisplay().workArea;
    const targetW = Math.min(960, Math.max(640, workArea.width - 240));
    const targetH = Math.min(600, Math.max(480, workArea.height - 200));
    win = new BrowserWindow({
      x: workArea.x + 120,
      y: workArea.y + 100,
      width: targetW,
      height: targetH,
      useContentSize: true,
      show: true,
      backgroundColor: '#000000',
    });
    const contentBounds = win.getContentBounds();
    const viewBounds = { x: 0, y: 0, width: contentBounds.width, height: contentBounds.height };

    const top = new WebContentsView();
    const bg = new WebContentsView();

    win.contentView.addChildView(top);
    top.setBounds(viewBounds);
    // Keep backgroundThrottling default (true) on bg and never attach yet.

    await Promise.all([
      top.webContents.loadURL(PAGE),
      bg.webContents.loadURL(PAGE),
    ]);
    await delay(1000);

    // 1. Hidden / detached background tab checks
    results.H1_detached_fresh = await measureRates(bg.webContents, 1000);

    bg.webContents.setBackgroundThrottling(false);
    await delay(200);
    bg.webContents.setBackgroundThrottling(true);
    await delay(200);
    results.H2a_detached_toggle_false_true = await measureRates(bg.webContents, 1000);

    win.contentView.addChildView(bg, 0);
    bg.setBounds(viewBounds);
    bg.webContents.setBackgroundThrottling(false);
    await delay(200);
    win.contentView.removeChildView(bg);
    bg.webContents.setBackgroundThrottling(true);
    await delay(200);
    results.H2b_attach_unthrottle_detach_then_throttle = await measureRates(bg.webContents, 1000);

    // H3: covered view attached below top, unthrottled
    attachInOrder(win, [bg, top]);
    bg.setBounds(viewBounds);
    top.setBounds(viewBounds);
    bg.webContents.setBackgroundThrottling(false);
    bg.webContents.invalidate();
    await delay(200);
    results.H3_covered_view_attached_unthrottled = await probeSurfaceBundle(bg.webContents, 'H3_covered_view_attached_unthrottled', contentBounds.width);

    // H4: offscreen captureHost lift
    captureHost = new BrowserWindow({
      show: false,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      minimizable: false,
      closable: false,
      resizable: false,
      width: contentBounds.width,
      height: contentBounds.height,
      x: -16000,
      y: -16000,
      backgroundColor: '#000000',
    });
    captureHost.showInactive();
    win.contentView.removeChildView(bg);
    captureHost.contentView.addChildView(bg);
    bg.setBounds(viewBounds);
    bg.webContents.invalidate();
    await delay(200);
    results.H4_offscreen_capture_host = await probeSurfaceBundle(bg.webContents, 'H4_offscreen_capture_host');

    // H5: in-window lift above top
    captureHost.contentView.removeChildView(bg);
    attachInOrder(win, [top, bg]);
    bg.setBounds(viewBounds);
    bg.webContents.invalidate();
    await delay(200);
    results.H5_in_window_lift = await probeSurfaceBundle(bg.webContents, 'H5_in_window_lift');

    // H6: throttle BEFORE detach
    bg.webContents.setBackgroundThrottling(true);
    win.contentView.removeChildView(bg);
    await delay(300);
    results.H6_throttle_before_detach = await measureRates(bg.webContents, 1000);

    // Ensure top is unthrottled & clean before covering window
    top.webContents.setBackgroundThrottling(false);
    await delay(200);

    // 2. Covered window checks (coverWin completely occludes win on all 4 edges)
    const wb = win.getBounds();
    const desiredCover = {
      x: Math.max(workArea.x, wb.x - 50),
      y: Math.max(workArea.y, wb.y - 50),
      width: Math.min(workArea.width, wb.width + 100),
      height: Math.min(workArea.height, wb.height + 100),
    };
    coverWin = new BrowserWindow({
      ...desiredCover,
      frame: false,
      show: true,
      alwaysOnTop: true,
      backgroundColor: '#111111',
    });
    await coverWin.loadURL(COVER_PAGE);
    coverWin.setBounds(desiredCover);
    coverWin.show();
    coverWin.focus();
    coverBounds = coverWin.getBounds();
    await delay(2500);

    results.C1_covered_win_top_idle_rates = await measureRates(top.webContents, 1000);
    const topBundle = await probeSurfaceBundle(top.webContents, 'C2_C6_covered_win_top', contentBounds.width);
    results.C2_covered_win_top_raf_liveness = topBundle.rafLiveness;
    results.C3_covered_win_top_cdp_viewport = topBundle.cdpViewport;
    results.C4_covered_win_top_cdp_beyond = topBundle.cdpBeyond;
    results.C5_covered_win_top_capturePage = topBundle.capturePage;
    results.C6_covered_win_top_visual_qa_resize = topBundle.visualQaResize;

    // Background tab lift checks while main window is occluded
    attachInOrder(win, [bg, top]);
    bg.setBounds(viewBounds);
    bg.webContents.setBackgroundThrottling(false);
    await delay(200);

    win.contentView.removeChildView(bg);
    captureHost.contentView.addChildView(bg);
    bg.setBounds(viewBounds);
    bg.webContents.invalidate();
    await delay(200);
    results.C7_covered_win_bg_captureHost = await probeSurfaceBundle(bg.webContents, 'C7_covered_win_bg_captureHost');

    captureHost.contentView.removeChildView(bg);
    attachInOrder(win, [top, bg]);
    bg.setBounds(viewBounds);
    bg.webContents.invalidate();
    await delay(200);
    results.C8_covered_win_bg_inWindowLift = await probeSurfaceBundle(bg.webContents, 'C8_covered_win_bg_inWindowLift');

    // Re-throttle bg before detaching
    bg.webContents.setBackgroundThrottling(true);
    win.contentView.removeChildView(bg);
    attachInOrder(win, [top]);
    coverWin.destroy();
    coverWin = null;
    await delay(500);

    // 3. Minimized window checks
    win.minimize();
    await delay(700);
    results.M1_minimized_top_raf_liveness = await probeRafLiveness(top.webContents);
    results.M2_minimized_top_cdp_viewport = await cdpShot(top.webContents, false, 6000);
    results.M3_minimized_top_capturePage = await pageShot(top.webContents, 6000);

    win.restore();
    await delay(700);
    results.M4_restored_top_cdp_viewport = await cdpShot(top.webContents, false, 6000);

    console.log('=== THROTTLE PROBE RESULTS ===');
    console.log(JSON.stringify({
      electronVersion: process.versions.electron,
      switches: activeSwitches,
      winBounds: win.getBounds(),
      coverBounds,
      contentBounds,
      results,
    }, null, 2));
  } finally {
    try { if (coverWin && !coverWin.isDestroyed()) coverWin.destroy(); } catch {}
    try { if (captureHost && !captureHost.isDestroyed()) captureHost.destroy(); } catch {}
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
    try { fs.rmSync(tempUserData, { recursive: true, force: true }); } catch {}
  }
  app.exit(0);
}).catch((err) => {
  console.error('PROBE FAILED:', err);
  try { fs.rmSync(tempUserData, { recursive: true, force: true }); } catch {}
  app.exit(1);
});
