import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { CaptureError } from '../../src/main/verification/visual-capture';
import { TabDevToolsHost } from '../../src/main/browser/tab-devtools-host';
import { createCaptureHarness, makeSolidPng } from './capture-host-harness';

describe('capture frame starvation: activate the target, then dispatch', () => {
  it('recovers a background tab that only produces frames once it is the presented tab, then restores the user tab', async () => {
    const state = { activated: false };
    const harness = createCaptureHarness({ frameAlive: () => state.activated });
    const baseSwitch = harness.ctx.switchTab!;
    harness.ctx.switchTab = (tabId, opts) => {
      if (tabId === 'tab-2') state.activated = true;
      return baseSwitch(tabId, opts);
    };

    const envelope = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop');

    assert.equal(envelope.backend, 'cdp');
    assert.equal(envelope.captureMode, 'viewport');
    const methods = harness.calls.map((c) => c.method);
    assert.ok(methods.includes('Page.bringToFront'), 'the repair must ask the page to come to the front');
    assert.ok(methods.includes('Page.captureScreenshot'), 'the capture must be dispatched once frames exist');
    assert.ok(methods.indexOf('Page.bringToFront') < methods.indexOf('Page.captureScreenshot'));
    assert.deepEqual(harness.switched, ['tab-2', 'tab-1'], 'the target is activated for the raster and the user tab is put back afterwards');
  });

  it('names the activation attempt and the real remedy when the window still produces no frame, and puts the user tab back', async () => {
    const harness = createCaptureHarness({ frameAlive: () => false });

    await assert.rejects(
      () => harness.devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop'),
      (err: unknown) => {
        assert.ok(err instanceof CaptureError);
        assert.equal(err.code, 'CAPTURE_FRAME_STARVATION');
        assert.match(err.message, /activate-tab/, 'the message must report that the tab was activated');
        assert.match(err.message, /bring the AntiFan window to the front/);
        assert.doesNotMatch(err.message, /Remedy: .*restart the app/, 'restarting is no longer the first remedy');
        return true;
      }
    );
    assert.equal(harness.calls.some((c) => c.method === 'Page.captureScreenshot'), false, 'a starved presenter never receives the dispatch');
    assert.deepEqual(harness.switched, ['tab-2', 'tab-1']);
  });

  it('does not switch tabs for a target that is already the presented one', async () => {
    const harness = createCaptureHarness({ frameAlive: () => false });

    await assert.rejects(
      () => harness.devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_FRAME_STARVATION'
    );
    assert.deepEqual(harness.switched, []);
    assert.ok(harness.calls.some((c) => c.method === 'Page.bringToFront'));
  });

  it('drops the released capture lift lease when compositor-kick re-acquire fails (no double-release)', async () => {
    const harness = createCaptureHarness({ frameAlive: () => false });
    const releaseReasons: string[] = [];
    let acquireCount = 0;
    const fakeView = harness.ctx.getTabRecord('tab-2')!.view!;
    harness.ctx.acquireCaptureLift = async () => {
      acquireCount += 1;
      if (acquireCount === 1) {
        let released = false;
        return {
          view: fakeView,
          origin: 'capture-host',
          liftedAtMs: Date.now(),
          get released() { return released; },
          upgradeToInWindow: () => false,
          release: (reason?: string) => {
            released = true;
            releaseReasons.push(reason ?? 'unspecified');
          },
        };
      }
      throw new Error('CAPTURE_LIFT_BUSY');
    };

    await assert.rejects(
      () => harness.devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop'),
      (err: unknown) => err instanceof CaptureError && err.code === 'CAPTURE_FRAME_STARVATION'
    );
    assert.deepEqual(
      releaseReasons,
      ['compositor-kick'],
      `released lease must not be retained and released again; got ${JSON.stringify(releaseReasons)}`
    );
  });

  it('recovers occluded windows through withPaintingSurface when frame starvation persists', async () => {
    const state = { onPaintingHost: false, entered: 0, exited: 0 };
    const harness = createCaptureHarness({ frameAlive: () => state.onPaintingHost });
    harness.ctx.withPaintingSurface = async (_tabId, _paneId, action) => {
      state.entered += 1;
      state.onPaintingHost = true;
      try {
        return await action();
      } finally {
        state.onPaintingHost = false;
        state.exited += 1;
      }
    };

    const envelope = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-1', 'desktop');
    assert.equal(envelope.backend, 'cdp');
    assert.equal(state.entered, 1);
    assert.equal(state.exited, 1);
    assert.equal(state.onPaintingHost, false, 'painting host must be torn down after capture');
  });

  it('routes legacy captureScreenshot through the frame gate and native fallback when starved', async () => {
    const nonUniformPng = makeSolidPng(200, 600, 12);
    const harness = createCaptureHarness({ frameAlive: () => false });
    // Non-uniform bitmap so native fallback accepts it.
    const bitmap = Buffer.alloc(200 * 600 * 4, 10);
    bitmap[0] = 250;
    bitmap[1] = 200;
    bitmap[2] = 150;
    harness.mockWc.capturePage = (async () => ({
      isEmpty: () => false,
      toPNG: () => nonUniformPng,
      toBitmap: () => bitmap,
    })) as never;

    const data = await harness.devTools.captureScreenshot(undefined, 'tab-2', 'desktop');
    assert.equal(data, nonUniformPng.toString('base64'));
    assert.equal(
      harness.calls.some((c) => c.method === 'Page.captureScreenshot'),
      false,
      'legacy viewport capture must not dispatch Page.captureScreenshot to a starved presenter'
    );
  });

  it('expires nativeRasterPoisoned after its TTL so a transient capturePage timeout does not wedge forever', async () => {
    const harness = createCaptureHarness({ frameAlive: () => false });
    harness.ctx.nativeRasterPoisonTtlMs = 250;
    let captureAttempts = 0;
    let releaseFirst!: () => void;
    const firstPending = new Promise<null>((resolve) => { releaseFirst = () => resolve(null); });
    const okPng = makeSolidPng(200, 600, 30);
    const bitmap = Buffer.alloc(200 * 600 * 4, 20);
    bitmap[0] = 240;

    harness.mockWc.capturePage = (async () => {
      captureAttempts += 1;
      if (captureAttempts === 1) return firstPending as never;
      return { isEmpty: () => false, toPNG: () => okPng, toBitmap: () => bitmap };
    }) as never;

    const raw = harness.devTools as unknown as {
      captureNativeViewportRaster: (wc: unknown, fmt: 'png', q?: number, boundMs?: number) => Promise<{ bytes: Buffer | null; timedOut: boolean }>;
      nativeRasterPoisoned: Map<number, number>;
    };
    const first = await raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 25);
    assert.equal(first.timedOut, true);
    // While inside TTL, poisoned short-circuits without stacking another capturePage call.
    const duringTtl = await raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 25);
    assert.equal(duringTtl.timedOut, true);
    assert.equal(captureAttempts, 1);

    // Do NOT settle firstPending: even if the original capturePage() promise stays wedged forever,
    // once TTL expires the wedged in-flight entry is evicted and a fresh capturePage() probe succeeds.
    await new Promise((r) => setTimeout(r, 310));
    const recovered = await raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 200);
    assert.equal(recovered.timedOut, false);
    assert.equal(captureAttempts, 2, 'after TTL expiry, a fresh capturePage() call must be issued even while the first promise stays wedged');
    assert.ok(recovered.bytes && recovered.bytes.length > 0);

    // Start a third in-flight capture and settle the abandoned first promise while the third is active:
    // the identity check must keep the third capture intact and must not re-poison the WebContents.
    let releaseThird!: () => void;
    const thirdPending = new Promise((resolve) => {
      releaseThird = () => resolve({ isEmpty: () => false, toPNG: () => okPng, toBitmap: () => bitmap });
    });
    harness.mockWc.capturePage = (async () => {
      captureAttempts += 1;
      return thirdPending as never;
    }) as never;
    const thirdPromise = raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 300);
    releaseFirst();
    await firstPending;
    await Promise.resolve();
    assert.equal(raw.nativeRasterPoisoned.has(harness.mockWc.id), false, 'abandoned first promise settling must not poison active capture');
    releaseThird();
    const third = await thirdPromise;
    assert.equal(third.timedOut, false);
    assert.ok(third.bytes && third.bytes.length > 0);
    assert.equal(captureAttempts, 3);
  });

  it('proactively clears cdpDrainingTargets and attached bookkeeping via timer after drain expiry without waiting for another call', async () => {
    let detached = 0;
    let attachCalls = 0;
    let removeListenerCalls = 0;
    let attached = false;
    let sendCount = 0;
    const wc = {
      id: 77,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => attached,
        attach: () => { attachCalls += 1; attached = true; },
        detach: () => { detached += 1; attached = false; },
        once: () => {},
        on: () => {},
        removeListener: () => { removeListenerCalls += 1; },
        sendCommand: () => {
          sendCount += 1;
          if (sendCount === 1) return new Promise(() => {}); // never settles
          return Promise.resolve({ ok: true });
        },
      },
    };
    const harness = createCaptureHarness();
    harness.ctx.cdpDrainSelfCleanMs = 200;
    const host = new TabDevToolsHost(harness.ctx);
    try {
      await assert.rejects(() => host.sendCdpCommand(wc as never, 'Page.captureScreenshot', {}, 25), /timed out/);
      assert.equal(host.getStats().drainingTargetCount, 1);
      await new Promise((r) => setTimeout(r, 290));
      assert.equal(host.getStats().drainingTargetCount, 0, 'draining target must self-clean proactively');
      assert.equal(detached, 1, 'debugger must be detached when drain timer expires');
      assert.ok(removeListenerCalls >= 1, 'cleanup must detach the debugger detach listener');
      // Subsequent command must re-attach cleanly (proving cleanupCdpTarget cleared cdpAttachedWebContents).
      const second = await host.sendCdpCommand(wc as never, 'Runtime.evaluate', {}, 200);
      assert.deepEqual(second, { ok: true });
      assert.equal(attachCalls, 2, 'next CDP command after drain expiry must re-attach debugger');
    } finally {
      host.dispose();
    }
  });

  it('releases reacquired lift lease on starvation abort so withPaintingSurface can run and legacy captureScreenshot restores active tab', async () => {
    const releasedReasons: string[] = [];
    const switchedTabs: string[] = [];
    const issuedLeases: Array<{ released: boolean }> = [];
    let leaseCount = 0;
    let paintingSurfaceRan = false;
    let frameReady = false;
    const harness = createCaptureHarness({
      frameAlive: () => frameReady,
    });
    harness.setActiveTab('tab-foreground');
    harness.ctx.switchTab = (id: string) => {
      switchedTabs.push(id);
      harness.setActiveTab(id);
      return true;
    };
    harness.ctx.acquireCaptureLift = async (view: unknown) => {
      leaseCount += 1;
      const lease = {
        view,
        released: false,
        origin: 'capture-host' as const,
        liftedAtMs: Date.now(),
        upgradeToInWindow: () => false,
        release(reason: string) {
          this.released = true;
          releasedReasons.push(reason);
        },
      };
      issuedLeases.push(lease);
      return lease as never;
    };
    harness.ctx.withPaintingSurface = async (_tabId, _pane, action) => {
      assert.equal(
        issuedLeases.every((l) => l.released),
        true,
        'every previously acquired capture lift lease must be released before entering withPaintingSurface'
      );
      paintingSurfaceRan = true;
      frameReady = true;
      try {
        return await action();
      } finally {
        frameReady = false;
      }
    };

    const envelope = await harness.devTools.captureVerificationScreenshot(undefined, 'tab-2', 'desktop');
    assert.equal(paintingSurfaceRan, true);
    assert.equal(envelope.backend, 'cdp');
    assert.ok(envelope.data.length > 0);
    assert.ok(
      releasedReasons.includes('starvation-abort'),
      `reacquired lift lease must be released before throwing starvation (got: ${releasedReasons.join(', ')})`
    );
    assert.ok(leaseCount >= 2);
    assert.equal(switchedTabs.at(-1), 'tab-foreground', 'foreground tab must be the final restored active tab after starvation activation');

    // Legacy captureScreenshot activating a background tab via ensureFramesForRaster must also restore the previous active tab.
    switchedTabs.length = 0;
    let legacyActivated = false;
    const legacyHarness = createCaptureHarness({
      frameAlive: () => legacyActivated,
    });
    legacyHarness.setActiveTab('tab-user');
    legacyHarness.ctx.switchTab = (id: string) => {
      switchedTabs.push(id);
      legacyHarness.setActiveTab(id);
      if (id === 'tab-2') legacyActivated = true;
      return true;
    };
    const legacyB64 = await legacyHarness.devTools.captureScreenshot(undefined, 'tab-2', 'desktop');
    assert.ok(legacyB64.length > 0);
    assert.equal(switchedTabs.at(-1), 'tab-user', 'legacy captureScreenshot must restore previously active tab in finally');
  });
});
