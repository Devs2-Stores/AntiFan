import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  FULL_PAGE_AUTO_JPEG_DEVICE_PX,
  FULL_PAGE_FIRST_ATTEMPT_BOUND_MS,
  FULL_PAGE_GATED_FIRST_ATTEMPT_BOUND_MS,
  FULL_PAGE_RETRY_SLICE_DEVICE_PX,
  TabDevToolsHost,
  VIEWPORT_FIRST_ATTEMPT_BOUND_MS,
  VIEWPORT_GATED_FIRST_ATTEMPT_BOUND_MS,
  computeRasterAttemptPlan,
} from '../../src/main/browser/tab-devtools-host';
import { CaptureError } from '../../src/main/verification/visual-capture';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { createCaptureHarness, makeSolidPng } from './capture-host-harness';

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
