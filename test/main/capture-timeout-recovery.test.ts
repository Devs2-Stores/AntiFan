import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  FULL_PAGE_AUTO_JPEG_DEVICE_PX,
  FULL_PAGE_FIRST_ATTEMPT_BOUND_MS,
  FULL_PAGE_GATED_FIRST_ATTEMPT_BOUND_MS,
  FULL_PAGE_RETRY_SLICE_DEVICE_PX,
  GOOGLE_PROPERTY_HOST_RE,
  TabDevToolsHost,
  VIEWPORT_FIRST_ATTEMPT_BOUND_MS,
  VIEWPORT_GATED_FIRST_ATTEMPT_BOUND_MS,
  computeRasterAttemptPlan,
} from '../../src/main/browser/tab-devtools-host';
import { TabAutomationHost, type TabAutomationContext } from '../../src/main/browser/tab-automation-host';
import { CaptureError } from '../../src/main/verification/visual-capture';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import type { CapabilityRequestContext, RuntimeLease } from '../../src/shared/control-plane-contracts';
import { createCaptureHarness, makeSolidPng } from './capture-host-harness';
import { getLifecycleLogPath, lifecycleLogDrained } from '../../src/main/diagnostics/main-lifecycle-log';

function makeValidJpeg(width: number, height: number): Buffer {
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  ]);
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0,
    sof0,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9]),
  ]);
}

describe('computeRasterAttemptPlan', () => {
  it('keeps very short bounds single-attempt so deterministic timeout tests never stretch', () => {
    const plan = computeRasterAttemptPlan({
      mode: 'viewport',
      cdpBoundMs: 20,
      isForeground: true,
      hasPaintingSurface: true,
      hasLiftUpgrade: false,
      gateRecovered: false,
    });
    assert.deepEqual(plan, { firstAttemptBoundMs: 20, allowRecovery: false, recoveryStrategy: 'none' });
  });

  it('bounds initial viewport raster early when painting host or lift upgrade is available', () => {
    const fgFresh = computeRasterAttemptPlan({
      mode: 'viewport',
      cdpBoundMs: 8_000,
      isForeground: true,
      hasPaintingSurface: true,
      hasLiftUpgrade: false,
      gateRecovered: false,
    });
    assert.deepEqual(fgFresh, {
      firstAttemptBoundMs: VIEWPORT_FIRST_ATTEMPT_BOUND_MS,
      allowRecovery: true,
      recoveryStrategy: 'painting-host',
    });

    const fgGated = computeRasterAttemptPlan({
      mode: 'viewport',
      cdpBoundMs: 8_000,
      isForeground: true,
      hasPaintingSurface: true,
      hasLiftUpgrade: false,
      gateRecovered: true,
    });
    assert.deepEqual(fgGated, {
      firstAttemptBoundMs: VIEWPORT_GATED_FIRST_ATTEMPT_BOUND_MS,
      allowRecovery: true,
      recoveryStrategy: 'painting-host',
    });

    const bgLift = computeRasterAttemptPlan({
      mode: 'viewport',
      cdpBoundMs: 8_000,
      isForeground: false,
      hasPaintingSurface: true,
      hasLiftUpgrade: true,
      gateRecovered: false,
    });
    assert.deepEqual(bgLift, {
      firstAttemptBoundMs: VIEWPORT_FIRST_ATTEMPT_BOUND_MS,
      allowRecovery: true,
      recoveryStrategy: 'in-window-lift',
    });
  });

  it('bounds full-page first attempt and selects tiled-retry when no painting host exists', () => {
    const gated = computeRasterAttemptPlan({
      mode: 'full-page',
      cdpBoundMs: 60_000,
      isForeground: true,
      hasPaintingSurface: false,
      hasLiftUpgrade: false,
      gateRecovered: true,
      deviceHeight: 9_600,
    });
    assert.deepEqual(gated, {
      firstAttemptBoundMs: FULL_PAGE_GATED_FIRST_ATTEMPT_BOUND_MS,
      allowRecovery: true,
      recoveryStrategy: 'tiled-retry',
    });

    const unrecovered = computeRasterAttemptPlan({
      mode: 'full-page',
      cdpBoundMs: 60_000,
      isForeground: true,
      hasPaintingSurface: true,
      hasLiftUpgrade: false,
      gateRecovered: false,
      deviceHeight: 9_600,
    });
    assert.deepEqual(unrecovered, {
      firstAttemptBoundMs: FULL_PAGE_FIRST_ATTEMPT_BOUND_MS,
      allowRecovery: true,
      recoveryStrategy: 'painting-host',
    });
  });
});

describe('capture timeout early recovery and double-rAF frame gate', () => {
  it('rejects single-rAF false recovery with double-rAF re-probe and recovers via forcePaintingHost', async () => {
    const state = { invalidated: false, onPaintingHost: false, doubleRafSeen: false };
    const paintingOptionsSeen: Array<{ forcePaintingHost?: boolean } | undefined> = [];
    const harness = createCaptureHarness({ frameAlive: () => false });
    const origInvalidate = harness.mockWc.invalidate;
    harness.mockWc.invalidate = () => {
      state.invalidated = true;
      origInvalidate.call(harness.mockWc);
    };
    const origExecJs = harness.mockWc.executeJavaScript.bind(harness.mockWc);
    harness.mockWc.executeJavaScript = (async (script: string) => {
      if (typeof script === 'string' && script.includes('requestAnimationFrame')) {
        const rafMatches = script.match(/requestAnimationFrame/g) ?? [];
        if (rafMatches.length >= 2) {
          state.doubleRafSeen = true;
          return state.onPaintingHost;
        }
        // Occluded window produces one stale rAF right after invalidate() before stalling.
        return state.onPaintingHost || state.invalidated;
      }
      return origExecJs(script);
    }) as never;

    harness.ctx.withPaintingSurface = async (_tabId, _paneId, action, options) => {
      paintingOptionsSeen.push(options);
      state.onPaintingHost = true;
      try {
        return await action();
      } finally {
        state.onPaintingHost = false;
      }
    };

    const envelope = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
    assert.equal(envelope.backend, 'cdp');
    assert.equal(state.doubleRafSeen, true, 'post-repair re-probe must demand two animation frames');
    assert.deepEqual(paintingOptionsSeen, [{ forcePaintingHost: true }]);
  });

  it('recovers a first-attempt viewport timeout by resetting hung CDP transport and retrying on forcePaintingHost', async () => {
    const state = { onPaintingHost: false, detached: 0 };
    const harness = createCaptureHarness({ frameAlive: () => true });
    const pngData = makeSolidPng(200, 600, 33).toString('base64');
    let attached = false;
    (harness.mockWc as unknown as Record<string, unknown>).debugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { state.detached += 1; attached = false; },
      once: () => {},
      on: () => {},
      removeListener: () => {},
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: { vw: 200, vh: 600, dpr: 1, scrollX: 0, scrollY: 0, docH: 600, readyState: 'complete', hidden: false },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          harness.calls.push({ method, params });
          if (!state.onPaintingHost) {
            throw new Error('CDP command Page.captureScreenshot timed out after 2500ms');
          }
          return { data: pngData };
        }
        return {};
      },
    };
    harness.ctx.withPaintingSurface = async (_tabId, _paneId, action, options) => {
      assert.equal(options?.forcePaintingHost, true);
      state.onPaintingHost = true;
      try {
        return await action();
      } finally {
        state.onPaintingHost = false;
      }
    };

    const host = new TabDevToolsHost(harness.ctx);
    try {
      const envelope = await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000 });
      assert.equal(envelope.backend, 'cdp');
      assert.equal(state.detached >= 1, true, 'wedged CDP debugger session must be reset before recovery');
      assert.equal(host.getStats().drainingTargetCount, 0, 'transport reset must leave target clean and undrained');
      assert.equal(harness.calls.filter((c) => c.method === 'Page.captureScreenshot').length, 2);
    } finally {
      host.dispose();
    }
  });

  it('auto-selects JPEG for tall full-page when format is omitted and preserves explicit PNG', async () => {
    const tallHeight = 9_600;
    const width = 200;
    const jpegData = makeValidJpeg(width, tallHeight).toString('base64');
    const pngData = makeSolidPng(width, tallHeight, 44).toString('base64');
    const seenFormats: Array<string | undefined> = [];
    const harness = createCaptureHarness({ frameAlive: () => true });
    const rawHost = harness.devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
    };
    const origSendCdp = rawHost.sendCdpCommand.bind(harness.devTools);
    rawHost.sendCdpCommand = async (wc, method, params, timeoutMs) => {
      if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('scrollHeight') && !params.expression.includes('innerWidth')) {
        return { result: { value: tallHeight } };
      }
      if (method === 'Page.captureScreenshot') {
        const fmt = typeof params?.format === 'string' ? params.format : undefined;
        seenFormats.push(fmt);
        return { data: fmt === 'jpeg' ? jpegData : pngData };
      }
      return origSendCdp(wc, method, params, timeoutMs);
    };

    const autoJpegEnv = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', {
      fullPage: true,
      skipQuiescence: true,
      autoJpegAboveDevicePx: FULL_PAGE_AUTO_JPEG_DEVICE_PX,
    });
    assert.equal(seenFormats[0], 'jpeg');
    assert.equal(autoJpegEnv.format, 'jpeg');
    assert.match(autoJpegEnv.fallbackReason ?? '', /Tall full-page/);

    const explicitPngEnv = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', {
      fullPage: true,
      format: 'png',
      skipQuiescence: true,
      autoJpegAboveDevicePx: FULL_PAGE_AUTO_JPEG_DEVICE_PX,
    });
    assert.equal(seenFormats[1], 'png');
    assert.equal(explicitPngEnv.format, 'png');
    assert.equal(explicitPngEnv.fallbackReason, undefined);
  });

  it('recovers a tall full-page timeout using 4096px tiled slices when no painting host exists', async () => {
    const tallHeight = 9_600;
    const width = 200;
    const clipHeights: number[] = [];
    const harness = createCaptureHarness({ frameAlive: () => true });
    const rawHost = harness.devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
    };
    const origSendCdp = rawHost.sendCdpCommand.bind(harness.devTools);
    rawHost.sendCdpCommand = async (wc, method, params, timeoutMs) => {
      if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('scrollHeight') && !params.expression.includes('innerWidth')) {
        return { result: { value: tallHeight } };
      }
      if (method === 'Page.captureScreenshot') {
        const clip = params?.clip as { height?: number } | undefined;
        clipHeights.push(clip?.height ?? -1);
        if ((clip?.height ?? 0) === tallHeight) {
          throw new Error('CDP command Page.captureScreenshot timed out after 12000ms');
        }
        return { data: makeSolidPng(width, clip?.height ?? 1, 55).toString('base64') };
      }
      return origSendCdp(wc, method, params, timeoutMs);
    };

    const envelope = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', {
      fullPage: true,
      skipQuiescence: true,
      timeoutMs: 60_000,
    });
    assert.equal(clipHeights[0], tallHeight);
    assert.deepEqual(clipHeights.slice(1), [
      FULL_PAGE_RETRY_SLICE_DEVICE_PX,
      FULL_PAGE_RETRY_SLICE_DEVICE_PX,
      tallHeight - FULL_PAGE_RETRY_SLICE_DEVICE_PX * 2,
    ]);
    assert.deepEqual(envelope.tiles, { count: 3, stitched: true });
    assert.deepEqual(envelope.rasterSize, { width, height: tallHeight });
  });

  it('keeps tight test bounds single-attempt and probes post-timeout liveness before reassertPresentedView', async () => {
    const order: string[] = [];
    const harness = createCaptureHarness({ frameAlive: () => true });
    harness.ctx.withPaintingSurface = async (_t, _p, action) => action();
    harness.ctx.reassertPresentedView = () => {
      order.push('reassert');
    };
    let attached = false;
    let captureTimedOut = false;
    (harness.mockWc as unknown as Record<string, unknown>).debugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      once: () => {},
      on: () => {},
      removeListener: () => {},
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: { vw: 200, vh: 600, dpr: 1, scrollX: 0, scrollY: 0, docH: 600, readyState: 'complete', hidden: false },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          harness.calls.push({ method, params });
          captureTimedOut = true;
          return new Promise(() => {});
        }
        return {};
      },
    };
    const origExecJs = harness.mockWc.executeJavaScript.bind(harness.mockWc);
    harness.mockWc.executeJavaScript = (async (script: string) => {
      if (captureTimedOut && typeof script === 'string' && script.includes('requestAnimationFrame')) {
        order.push('postTimeoutProbe');
        return false;
      }
      return origExecJs(script);
    }) as never;

    const host = new TabDevToolsHost(harness.ctx);
    try {
      await assert.rejects(
        () => host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 25 }),
        (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
      );
      assert.equal(harness.calls.filter((c) => c.method === 'Page.captureScreenshot').length, 1);
      const probeIdx = order.indexOf('postTimeoutProbe');
      const reassertIdx = order.indexOf('reassert');
      assert.ok(probeIdx >= 0 && reassertIdx > probeIdx, `expected postTimeoutProbe before reassert, got ${JSON.stringify(order)}`);
    } finally {
      host.dispose();
    }
  });

  it('forwards omitted format through BrowserControlPort.screenshotFullPage so tall pages deliver JPEG while explicit png stays PNG', async () => {
    const tallHeight = 9_600;
    const width = 200;
    const jpegData = makeValidJpeg(width, tallHeight).toString('base64');
    const pngData = makeSolidPng(width, tallHeight, 66).toString('base64');
    const harness = createCaptureHarness({ frameAlive: () => true });
    const rawHost = harness.devTools as unknown as {
      sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
    };
    const origSendCdp = rawHost.sendCdpCommand.bind(harness.devTools);
    rawHost.sendCdpCommand = async (wc, method, params, timeoutMs) => {
      if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('scrollHeight') && !params.expression.includes('innerWidth')) {
        return { result: { value: tallHeight } };
      }
      if (method === 'Page.captureScreenshot') {
        const fmt = typeof params?.format === 'string' ? params.format : 'png';
        return { data: fmt === 'jpeg' ? jpegData : pngData };
      }
      return origSendCdp(wc, method, params, timeoutMs);
    };

    const port = new BrowserControlPort({
      hasTab: () => true,
      isTabAllowed: () => true,
      getTabList: () => [{ id: 'tab-1' }],
      getManagedTabIds: () => new Set(['tab-1']),
      getDocumentGeneration: () => 1,
      getTabUrl: () => 'https://example.test/shop',
      getRedirectChain: () => [],
      isCurrentTarget: () => true,
      readRenderSurface: async () => ({ vw: width, vh: 600, dpr: 1, scrollX: 0, scrollY: 0, docH: tallHeight, readyState: 'complete', hidden: false }),
      captureVerificationScreenshot: (
        rect: unknown,
        tabId?: string,
        paneId?: 'desktop' | 'mobile',
        options?: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; timeoutMs?: number; maxBytes?: number; autoJpegAboveDevicePx?: number }
      ) =>
        harness.devTools.captureVerificationScreenshot(rect as Electron.Rectangle | undefined, tabId, paneId, {
          ...options,
          skipQuiescence: true,
        }),
      reapplyTabGeometry: async () => ({ before: { width, height: 600, scrollX: 0, scrollY: 0 }, after: { width, height: 600, scrollX: 0, scrollY: 0 }, restored: true, attempts: 1 }),
      drainTarget: async (tabId: string, paneId?: 'desktop' | 'mobile', timeoutMs?: number) => harness.devTools.drainTarget(tabId, paneId, timeoutMs),
      isTargetDraining: (tabId: string, paneId?: 'desktop' | 'mobile') => harness.devTools.isTargetDraining(tabId, paneId),
      evalJs: (expr: string, tabId?: string, paneId?: 'desktop' | 'mobile', ug?: boolean, to?: number) => harness.devTools.evalJs(expr, tabId, paneId, ug, to),
      setViewportSize: async () => true,
      closeTab: () => true,
      createTab: () => 'tab-1',
      navigate: async () => true,
    } as never);
    const target = {
      tabId: 'tab-1',
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runtimeId: 'rt-1',
      browserEpoch: 1,
      documentGeneration: 1,
    };

    const autoRes = await port.screenshotFullPage(target, 'run-fp', 'att-1', 'tab-1', 'desktop');
    assert.equal((autoRes.receipt as { format?: string } | undefined)?.format, 'jpeg');

    const pngRes = await port.screenshotFullPage(target, 'run-fp', 'att-2', 'tab-1', 'desktop', { format: 'png' });
    assert.equal((pngRes.receipt as { format?: string } | undefined)?.format, 'png');
  });
});

describe('QA Round 1 hardening: settle probes, activity stamps, and full_page saveTo format', () => {
  const makeTestJpeg = (width: number, height: number): Buffer =>
    Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ]);

  it('syncs GOOGLE_PROPERTY_HOST_RE with tab-preload hosts including TLDs and googleapis/1e100/gvt1', () => {
    for (const host of [
      'www.googleapis.com',
      'accounts.google.com',
      'google.co.uk',
      'google.com.vn',
      '1e100.net',
      'redirector.gvt1.com',
      'www.youtube.com',
      'youtu.be',
      'ssl.gstatic.com',
    ]) {
      assert.equal(GOOGLE_PROPERTY_HOST_RE.test(host), true, `expected ${host} to match`);
    }
    for (const host of ['example.com', 'mygoogle.com', 'evil-googleapis.com']) {
      assert.equal(GOOGLE_PROPERTY_HOST_RE.test(host), false, `expected ${host} not to match`);
    }
  });

  it('re-reads visual activity after runWithAttachedTabView attach so flushed mutations disable fast-skip', async () => {
    let visualActivityAt = Date.now() - 15_000;
    let sampleScriptsSeen = 0;
    const harness = createCaptureHarness({
      frameAlive: () => true,
      surface: { dpr: 1, vw: 200, vh: 600 },
      onScript: (script) => {
        if (script.includes('scrollWidth')) {
          sampleScriptsSeen += 1;
          return {
            readyState: 'complete',
            fontsStatus: 'loaded',
            fontsSettled: true,
            totalImages: 0,
            loadedImages: 0,
            pendingImages: 0,
            brokenImages: 0,
            imagesSettled: true,
            imageUrls: [],
            finiteRunningAnimations: 0,
            scrollHeight: 600,
            clientHeight: 600,
            docHeight: 600,
            scrollWidth: 200,
            srclessImages: 0,
          };
        }
        if (script.includes('document.fonts')) return true;
        return undefined;
      },
    });
    harness.setActiveTab('tab-2');
    harness.ctx.getLastVisualActivityAt = () => visualActivityAt;
    harness.ctx.runWithAttachedTabView = async (_view, action) => {
      // Simulate tab-preload flushing a hidden DOM mutation on visibilitychange when attached.
      visualActivityAt = Date.now();
      return await action();
    };
    const devTools = new TabDevToolsHost(harness.ctx);
    (devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>) => Promise<unknown> }).sendCdpCommand =
      (harness.devTools as unknown as { sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>) => Promise<unknown> }).sendCdpCommand;
    try {
      const envelope = await devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
      assert.equal(envelope.backend, 'cdp');
      assert.ok(sampleScriptsSeen >= 2, `expected full settle (>=2 samples, no fast-skip) after attach update, saw ${sampleScriptsSeen}`);
    } finally {
      devTools.dispose();
    }
  });

  it('stamps noteVisualActivity after BrowserControlPort.eval and evalInFrame even when evaluation throws', async () => {
    const noted: Array<string | undefined> = [];
    const target = { tabId: 'tab-1', projectId: 'p1', workspaceId: 'w1', runtimeId: 'r1', browserEpoch: 1, documentGeneration: 1 };
    const host: BrowserHostPort = {
      getTabList: () => [{ id: 'tab-1' }],
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'png',
      evalJs: async (expr) => {
        if (expr.includes('boom')) throw new Error('eval failed');
        return 42;
      },
      evalJsInFrame: async (expr) => {
        if (expr.includes('boom')) throw new Error('frame failed');
        return 'ok';
      },
      noteVisualActivity: (tabId) => { noted.push(tabId); },
    };
    const port = new BrowserControlPort(host);
    assert.equal(await port.eval(target, '21 * 2', 'tab-1'), 42);
    await assert.rejects(() => port.eval(target, 'boom()', 'tab-1'));
    assert.equal(await port.evalInFrame(target, '1 + 1', { frameUrl: 'child' }, 'tab-1'), 'ok');
    await assert.rejects(() => port.evalInFrame(target, 'boom()', { frameUrl: 'child' }, 'tab-1'));
    assert.deepEqual(noted, ['tab-1', 'tab-1', 'tab-1', 'tab-1']);
  });

  it('stamps noteVisualActivity again in finally after an awaited slow TabAutomationHost.dispatchAgentAction', async () => {
    const trace: string[] = [];
    const wc = {
      id: 99,
      isDestroyed: () => false,
      getURL: () => 'https://example.com',
      executeJavaScript: async () => ({ ok: true, executed: true }),
      executeJavaScriptInIsolatedWorld: async () => ({ ok: true, executed: true }),
    } as unknown as Electron.WebContents;
    const tabRecord = {
      state: { id: 'tab-1', url: 'https://example.com', splitMode: false, aiState: 'idle' },
      focusedPane: 'desktop',
      view: { webContents: wc },
    };
    const ctx = {
      getTabWebContents: () => wc,
      getTabRecord: (id: string) => (id === 'tab-1' ? tabRecord : undefined),
      getAutomationTabId: () => 'tab-1',
      getActiveTabId: () => 'tab-1',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      semanticRefRegistry: {} as TabAutomationContext['semanticRefRegistry'],
      runTargetOperation: async <T>(_tabId: string, _pane: unknown, op: () => Promise<T>) => {
        await new Promise((r) => setTimeout(r, 25));
        try {
          return await op();
        } finally {
          trace.push('op-finished');
        }
      },
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: function* () { yield ['tab-1', tabRecord] as unknown as [string, never]; },
      noteVisualActivity: () => {
        trace.push('noteVisualActivity');
      },
    } as unknown as TabAutomationContext;

    const automation = new TabAutomationHost(ctx);
    try {
      const res = await automation.dispatchAgentAction('clear', { tabId: 'tab-1' });
      assert.equal(res.success, true);
      assert.deepEqual(trace, ['noteVisualActivity', 'op-finished', 'noteVisualActivity']);
    } finally {
      automation.dispose();
    }
  });

  it('anti.screenshot.full_page documents auto-JPEG threshold and preserves PNG bytes when saveTo ends in .png', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-fp-saveto-')));
    const workspaceDir = path.join(tmpRoot, 'ws');
    const artifactsDir = path.join(tmpRoot, 'artifacts');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(artifactsDir, { recursive: true });
    const harness = createCaptureHarness({
      frameAlive: () => true,
      surface: { dpr: 1, vw: 100, vh: 500 },
      documentHeight: 9000,
      onCapture: (params) => {
        if (params.format === 'jpeg') {
          return { data: makeTestJpeg(100, 9000).toString('base64') };
        }
        return { data: makeSolidPng(100, 9000, 77).toString('base64') };
      },
    });
    const host: BrowserHostPort = {
      getTabList: () => [{ id: 'tab-1' }],
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => '',
      evalJs: async (script) => harness.mockWc.executeJavaScript(script),
      readRenderSurface: async () => ({ vw: 100, vh: 500, dpr: 1, scrollX: 0, scrollY: 0, docH: 9000, readyState: 'complete', hidden: false }),
      reapplyTabGeometry: async (_t, _p, before) => ({ restored: true, attempts: 1, before, after: before }),
      captureVerificationScreenshot: (rect, tabId, paneId, opts) =>
        harness.devTools.captureVerificationScreenshot(rect as never, tabId, paneId, opts),
    };
    const port = new BrowserControlPort(host, new ArtifactStore({ root: artifactsDir }));
    const projectId = 'proj-saveto';
    const workspaceId = 'ws-saveto';
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: 'run-1',
      hostEpoch: 1,
      workspaceRegistry: {
        get: () => ({ id: workspaceId, projectId, rootPath: workspaceDir, state: 'attached', createdAt: 0, updatedAt: 0 }),
      },
    } as unknown as ConstructorParameters<typeof CapabilityCatalogue>[0]);
    registerBrowserCapabilities(catalogue, port);

    const lease: RuntimeLease = {
      token: 'lease-tok',
      expiresAt: Date.now() + 60_000,
      runtimeId: 'run-1',
      projectId,
      workspaceId,
      protocolVersion: 1,
      hostEpoch: 1,
      ownerPid: process.pid,
      issuedAt: Date.now(),
    };
    const context: CapabilityRequestContext = {
      lease,
      leaseToken: 'lease-tok',
      projectId,
      workspaceId,
      runId: 'run-1',
      attemptId: 'att-saveto',
      browserTarget: { projectId, workspaceId, runtimeId: 'run-1', tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1 },
      grant: 'write',
    };

    try {
      const cap = catalogue.get('anti.screenshot.full_page')!;
      const formatDesc = ((cap.inputSchema.properties as Record<string, { description?: string }>).format?.description) ?? '';
      assert.ok(formatDesc.includes('8000') && formatDesc.includes('.png') && formatDesc.includes('saveTo'), `unexpected format schema description: ${formatDesc}`);

      const pngSave = await cap.execute({ saveTo: 'tall.PNG' }, context) as { savedTo?: string; receipt?: { format?: string } };
      assert.equal(pngSave.receipt?.format, 'png');
      assert.ok(pngSave.savedTo);
      const pngBytes = fs.readFileSync(pngSave.savedTo!);
      assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

      const jpgSave = await cap.execute({ saveTo: 'tall.jpg' }, context) as { savedTo?: string; receipt?: { format?: string } };
      assert.equal(jpgSave.receipt?.format, 'jpeg');
      assert.ok(jpgSave.savedTo);
      const jpgBytes = fs.readFileSync(jpgSave.savedTo!);
      assert.deepEqual([...jpgBytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    } finally {
      harness.devTools.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('short-circuits repeated occluded foreground captures to withPaintingSurface (0 extra timeouts), resets on focused: true and TTL expiry, and clears sticky state on dispose', async () => {
    const state = {
      onPaintingHost: false,
      focused: false,
      directAttempts: 0,
      paintingHostCalls: 0,
    };
    const harness = createCaptureHarness({ frameAlive: () => true });
    const pngData = makeSolidPng(200, 600, 88).toString('base64');
    harness.ctx.getWindowPresentationState = () => ({
      visible: true,
      minimized: false,
      maximized: false,
      focused: state.focused,
    });
    harness.ctx.paintingHostStickyTtlMs = 80;
    let attached = false;
    (harness.mockWc as unknown as Record<string, unknown>).debugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      once: () => {},
      on: () => {},
      removeListener: () => {},
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: { vw: 200, vh: 600, dpr: 1, scrollX: 0, scrollY: 0, docH: 600, readyState: 'complete', hidden: false },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          harness.calls.push({ method, params });
          if (!state.onPaintingHost && !state.focused) {
            state.directAttempts += 1;
            throw new Error('CDP command Page.captureScreenshot timed out after 1800ms');
          }
          return { data: pngData };
        }
        return {};
      },
    };
    harness.ctx.withPaintingSurface = async (_tabId, _paneId, action, options) => {
      assert.equal(options?.forcePaintingHost, true);
      state.paintingHostCalls += 1;
      state.onPaintingHost = true;
      try {
        return await action();
      } finally {
        state.onPaintingHost = false;
      }
    };

    const host = new TabDevToolsHost(harness.ctx);
    try {
      // 5 consecutive captures while window is occluded (focused: false):
      // only capture 1 suffers a direct attempt + early-timeout-recovery; captures 2-5 go straight to painting-host.
      for (let i = 0; i < 5; i += 1) {
        const env = await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000 });
        assert.equal(env.backend, 'cdp');
      }
      assert.equal(state.directAttempts, 1, 'only first occluded capture may spend a direct timeout attempt');
      assert.equal(state.paintingHostCalls, 5, 'captures 1-5 must execute on painting-host');

      // Once user focuses AntiFan again, sticky shortcut clears and direct capture succeeds with no painting-host call.
      state.focused = true;
      const focusedEnv = await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000 });
      assert.equal(focusedEnv.backend, 'cdp');
      assert.equal(state.paintingHostCalls, 5, 'focused capture must bypass painting-host');

      // Re-occlude -> sticky entry is still absent, so one fresh recovery re-arms it, then expires after TTL.
      state.focused = false;
      await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000 });
      assert.equal(state.directAttempts, 2);
      assert.equal(state.paintingHostCalls, 6);

      await new Promise((r) => setTimeout(r, 110));
      await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000 });
      assert.equal(state.directAttempts, 3, 'after TTL expiry, capture must probe direct surface again');
      assert.equal(state.paintingHostCalls, 7);

      // dispose() clears sticky bookkeeping
      host.dispose();
      const raw = host as unknown as { paintingHostStickyUntil: Map<number, number> };
      assert.equal(raw.paintingHostStickyUntil.size, 0);
    } finally {
      host.dispose();
    }
  });

  const countLifecycleEventsSince = async (fromIndex: number) => {
    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    if (!logPath || !fs.existsSync(logPath)) return [] as Array<Record<string, unknown>>;
    const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
    return lines.slice(fromIndex).map((line) => JSON.parse(line) as Record<string, unknown>);
  };

  const getLifecycleLineCount = async (): Promise<number> => {
    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    if (!logPath || !fs.existsSync(logPath)) return 0;
    return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length;
  };

  it('sticky painting-host viewport timeout rescues via native-fallback (0 CAPTURE_TIMEOUT) while full-page timeout emits outcome:timeout exactly once', async () => {
    const state = {
      onPaintingHost: false,
      stickyShouldTimeout: false,
      reassertCalls: 0,
      postTimeoutProbes: 0,
    };
    const harness = createCaptureHarness({ frameAlive: () => true, documentHeight: 900 });
    const pngData = makeSolidPng(200, 600, 77).toString('base64');
    const nonUniformBitmap = Buffer.alloc(200 * 600 * 4, 25);
    nonUniformBitmap[0] = 240;
    nonUniformBitmap[1] = 180;
    nonUniformBitmap[2] = 90;
    harness.mockWc.capturePage = (async () => ({
      isEmpty: () => false,
      toPNG: () => makeSolidPng(200, 600, 77),
      toBitmap: () => nonUniformBitmap,
    })) as never;
    harness.ctx.getWindowPresentationState = () => ({
      visible: true,
      minimized: false,
      maximized: false,
      focused: false,
    });
    harness.ctx.reassertPresentedView = () => {
      state.reassertCalls += 1;
    };
    const origExecJs = harness.mockWc.executeJavaScript.bind(harness.mockWc);
    harness.mockWc.executeJavaScript = (async (script: string) => {
      if (state.stickyShouldTimeout && typeof script === 'string' && script.includes('requestAnimationFrame')) {
        state.postTimeoutProbes += 1;
      }
      return origExecJs(script);
    }) as never;

    let attached = false;
    (harness.mockWc as unknown as Record<string, unknown>).debugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      once: () => {},
      on: () => {},
      removeListener: () => {},
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          if (typeof params?.expression === 'string' && params.expression.includes('scrollHeight') && !params.expression.includes('innerWidth')) {
            return { result: { value: 900 } };
          }
          return {
            result: {
              value: { vw: 200, vh: 600, dpr: 1, scrollX: 0, scrollY: 0, docH: 900, readyState: 'complete', hidden: false },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          if (!state.onPaintingHost || state.stickyShouldTimeout) {
            throw new Error('CDP command Page.captureScreenshot timed out after 1800ms');
          }
          return { data: pngData };
        }
        return {};
      },
    };
    harness.ctx.withPaintingSurface = async (_tabId, _paneId, action) => {
      state.onPaintingHost = true;
      try {
        return await action();
      } finally {
        state.onPaintingHost = false;
      }
    };

    const host = new TabDevToolsHost(harness.ctx);
    try {
      // Arm sticky painting-host via first viewport recovery
      const armed = await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000, skipQuiescence: true });
      assert.equal(armed.backend, 'cdp');

      // Case (a1): sticky viewport timeout -> native-fallback rescues, 0 CAPTURE_TIMEOUT, 0 outcome:timeout events
      state.stickyShouldTimeout = true;
      state.reassertCalls = 0;
      const beforeA1 = await getLifecycleLineCount();
      const rescued = await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000, skipQuiescence: true });
      assert.equal(rescued.backend, 'native-fallback');
      assert.equal(state.reassertCalls, 0);
      const eventsA1 = await countLifecycleEventsSince(beforeA1);
      assert.equal(
        eventsA1.filter((e) => e.event === 'capture.raster' && e.outcome === 'timeout').length,
        0,
        'rescued sticky viewport timeout must not emit capture.raster timeout event'
      );

      // Re-arm sticky, then Case (a2): sticky full-page timeout -> cannot native-fallback, must emit outcome:timeout ONCE (never double)
      state.stickyShouldTimeout = false;
      await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000, skipQuiescence: true });
      state.stickyShouldTimeout = true;
      state.reassertCalls = 0;
      state.postTimeoutProbes = 0;
      const beforeA2 = await getLifecycleLineCount();
      await assert.rejects(
        () => host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { fullPage: true, timeoutMs: 8_000, skipQuiescence: true }),
        (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_TIMEOUT'
      );
      assert.equal(state.reassertCalls, 1, 'unrecovered sticky full-page timeout must reassert exactly once');
      assert.equal(state.postTimeoutProbes, 1, 'unrecovered sticky full-page timeout must probe postTimeoutProbe once');
      const eventsA2 = await countLifecycleEventsSince(beforeA2);
      assert.equal(
        eventsA2.filter((e) => e.event === 'capture.raster' && e.outcome === 'timeout').length,
        1,
        'unrecovered sticky full-page timeout must emit capture.raster { outcome: "timeout" } exactly once'
      );
    } finally {
      host.dispose();
    }
  });

  it('sticky painting-host rethrows TARGET_STALE and TARGET_BUSY_DRAINING without postTimeoutProbe, reassert, or timeout telemetry', async () => {
    const state = {
      onPaintingHost: false,
      injectedError: null as Error | null,
      reassertCalls: 0,
      rafProbes: 0,
    };
    const harness = createCaptureHarness({ frameAlive: () => true });
    const pngData = makeSolidPng(200, 600, 55).toString('base64');
    harness.ctx.getWindowPresentationState = () => ({
      visible: true,
      minimized: false,
      maximized: false,
      focused: false,
    });
    harness.ctx.reassertPresentedView = () => {
      state.reassertCalls += 1;
    };
    const origExecJs = harness.mockWc.executeJavaScript.bind(harness.mockWc);
    harness.mockWc.executeJavaScript = (async (script: string) => {
      if (state.injectedError && typeof script === 'string' && script.includes('requestAnimationFrame')) {
        state.rafProbes += 1;
      }
      return origExecJs(script);
    }) as never;

    let attached = false;
    (harness.mockWc as unknown as Record<string, unknown>).debugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      once: () => {},
      on: () => {},
      removeListener: () => {},
      sendCommand: async (method: string) => {
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: { vw: 200, vh: 600, dpr: 1, scrollX: 0, scrollY: 0, docH: 600, readyState: 'complete', hidden: false },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          if (!state.onPaintingHost) {
            throw new Error('CDP command Page.captureScreenshot timed out after 1800ms');
          }
          return { data: pngData };
        }
        return {};
      },
    };
    harness.ctx.withPaintingSurface = async (_tabId, _paneId, action) => {
      if (state.injectedError) throw state.injectedError;
      state.onPaintingHost = true;
      try {
        return await action();
      } finally {
        state.onPaintingHost = false;
      }
    };

    const host = new TabDevToolsHost(harness.ctx);
    try {
      for (const expectedCode of ['TARGET_STALE', 'TARGET_BUSY_DRAINING'] as const) {
        // Re-arm sticky
        state.injectedError = null;
        await host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000, skipQuiescence: true });

        state.reassertCalls = 0;
        state.rafProbes = 0;
        state.injectedError =
          expectedCode === 'TARGET_BUSY_DRAINING'
            ? new CaptureError('TARGET_BUSY_DRAINING', 'Target draining')
            : Object.assign(new Error('Target went stale'), { code: 'TARGET_STALE' });
        const beforeCount = await getLifecycleLineCount();

        await assert.rejects(
          () => host.captureVerificationScreenshot(undefined, 'tab-1', 'desktop', { timeoutMs: 8_000, skipQuiescence: true }),
          (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: unknown }).code === expectedCode
        );
        assert.equal(state.rafProbes, 0, `${expectedCode} must not run postTimeoutProbe`);
        assert.equal(state.reassertCalls, 0, `${expectedCode} must not call reassertPresentedView`);
        const events = await countLifecycleEventsSince(beforeCount);
        assert.equal(
          events.filter((e) => e.event === 'capture.raster' && e.outcome === 'timeout').length,
          0,
          `${expectedCode} must not emit capture.raster timeout event`
        );
      }
    } finally {
      host.dispose();
    }
  });
});
