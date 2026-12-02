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
    harness.ctx.nativeRasterPoisonTtlMs = 40;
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
    };
    const first = await raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 25);
    assert.equal(first.timedOut, true);
    // While inside TTL, poisoned short-circuits without stacking another capturePage call.
    const duringTtl = await raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 25);
    assert.equal(duringTtl.timedOut, true);
    assert.equal(captureAttempts, 1);

    // Once the first promise resolves (or after TTL expires with no in-flight raster), recovery succeeds.
    releaseFirst();
    await new Promise((r) => setTimeout(r, 60));
    const recovered = await raw.captureNativeViewportRaster(harness.mockWc, 'png', 85, 200);
    assert.equal(recovered.timedOut, false);
    assert.ok(recovered.bytes && recovered.bytes.length > 0);
  });

  it('proactively clears cdpDrainingTargets via timer after drain expiry without waiting for another call', async () => {
    let detached = 0;
    const wc = {
      id: 77,
      isDestroyed: () => false,
      on: () => {},
      removeListener: () => {},
      debugger: {
        isAttached: () => true,
        attach: () => {},
        detach: () => { detached += 1; },
        once: () => {},
        on: () => {},
        removeListener: () => {},
        sendCommand: () => new Promise(() => {}), // never settles
      },
    };
    const harness = createCaptureHarness();
    harness.ctx.cdpDrainSelfCleanMs = 40;
    const host = new TabDevToolsHost(harness.ctx);
    await assert.rejects(() => host.sendCdpCommand(wc as never, 'Page.captureScreenshot', {}, 15), /timed out/);
    assert.equal(host.getStats().drainingTargetCount, 1);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(host.getStats().drainingTargetCount, 0, 'draining target must self-clean proactively');
    assert.equal(detached, 1, 'debugger must be detached when drain timer expires');
  });
});
