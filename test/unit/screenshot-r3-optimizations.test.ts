import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BrowserControlPort,
  BrowserHostPort,
  SCREENSHOT_AUTO_JPEG_DEFAULT_QUALITY,
  SCREENSHOT_AUTO_JPEG_THRESHOLD_BYTES,
  SCREENSHOT_MAX_WIDTH_MAX,
  SCREENSHOT_MAX_WIDTH_MIN,
  clampScreenshotMaxWidth,
  optimizeScreenshotBuffer,
  type ScreenshotNativeImageApi,
  type ScreenshotNativeImageLike,
} from '../../src/main/tools/browser-control-port';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import { encodeNativeRasterImage, type CaptureNativeImageLike } from '../../src/main/browser/tab-devtools-host';
import { TabAutomationHost, type SequenceScreenshotArtifact } from '../../src/main/browser/tab-automation-host';
import { SemanticRefRegistry } from '../../src/main/browser/semantic-ref-registry';
import type { BrowserTarget } from '../../src/shared/control-plane-contracts';
import type { VerificationCaptureEnvelope } from '../../src/main/verification/visual-capture';

const TARGET: BrowserTarget = {
  tabId: 'tab-shot-1',
  projectId: 'proj-r3',
  workspaceId: 'ws-r3',
  runtimeId: 'rt-r3',
  browserEpoch: 1,
  documentGeneration: 1,
};

function makeFakePngBytes(size: number): Buffer {
  const buf = Buffer.alloc(Math.max(16, size), 0x41);
  // PNG magic header
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  return buf;
}

function makeFakeJpegBytes(size: number): Buffer {
  const buf = Buffer.alloc(Math.max(16, size), 0x42);
  // JPEG SOI marker
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  return buf;
}

interface MockNativeImageRecorder {
  api: ScreenshotNativeImageApi;
  resizeCalls: Array<{ width?: number; height?: number; quality?: string }>;
  jpegQualities: number[];
}

function createMockNativeImage(opts: {
  width: number;
  height: number;
  pngSizeForWidth?: (w: number) => number;
  jpegSizeForWidth?: (w: number, q: number) => number;
}): MockNativeImageRecorder {
  const resizeCalls: Array<{ width?: number; height?: number; quality?: string }> = [];
  const jpegQualities: number[] = [];

  const makeImg = (w: number, h: number): ScreenshotNativeImageLike => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    resize: (resizeOpts) => {
      resizeCalls.push(resizeOpts);
      const nextW = resizeOpts.width ?? w;
      const nextH = resizeOpts.height ?? Math.max(1, Math.round(h * (nextW / w)));
      return makeImg(nextW, nextH);
    },
    toPNG: () => makeFakePngBytes(opts.pngSizeForWidth ? opts.pngSizeForWidth(w) : 450 * 1024),
    toJPEG: (q) => {
      jpegQualities.push(q);
      return makeFakeJpegBytes(opts.jpegSizeForWidth ? opts.jpegSizeForWidth(w, q) : 120 * 1024);
    },
  });

  return {
    api: {
      createFromBuffer: () => makeImg(opts.width, opts.height),
    },
    resizeCalls,
    jpegQualities,
  };
}

function makeEnvelope(buf: Buffer, mode: 'viewport' | 'full-page' = 'viewport', format: 'png' | 'jpeg' = 'png', w = 1440, h = 900): VerificationCaptureEnvelope {
  return {
    data: buf.toString('base64'),
    backend: 'cdp',
    dpr: 1,
    zoom: 1,
    cssViewport: { width: w, height: h },
    cssCaptureSize: { width: w, height: h },
    rasterSize: { width: w, height: h },
    captureMode: mode,
    timestamp: Date.now(),
    format,
    ...(mode === 'full-page'
      ? {
          viewportTransaction: {
            before: { width: w, height: h, scrollX: 0, scrollY: 0 },
            after: { width: w, height: h, scrollX: 0, scrollY: 0 },
            restored: true,
            attempts: 1,
          },
        }
      : {}),
  };
}

describe('R3 Smart Screenshot Compression & Downscale', () => {
  it('clamps maxWidth safely into 320..3840 and ignores invalid inputs', () => {
    assert.equal(clampScreenshotMaxWidth(undefined), undefined);
    assert.equal(clampScreenshotMaxWidth(0), undefined);
    assert.equal(clampScreenshotMaxWidth(-100), undefined);
    assert.equal(clampScreenshotMaxWidth(Number.NaN), undefined);
    assert.equal(clampScreenshotMaxWidth(100), SCREENSHOT_MAX_WIDTH_MIN);
    assert.equal(clampScreenshotMaxWidth(1280.4), 1280);
    assert.equal(clampScreenshotMaxWidth(8000), SCREENSHOT_MAX_WIDTH_MAX);
  });

  it('(a) activates Auto-JPEG when PNG > 400 KB, format omitted, and JPEG saves >= 20%', () => {
    const pngBuf = makeFakePngBytes(600 * 1024);
    const mockNi = createMockNativeImage({
      width: 1440,
      height: 900,
      jpegSizeForWidth: () => 180 * 1024, // 70% smaller
    });

    const out = optimizeScreenshotBuffer(pngBuf, {
      requestedFormat: undefined,
      currentFormat: 'png',
      nativeImage: mockNi.api,
    });

    assert.equal(out.format, 'jpeg');
    assert.equal(out.mimeType, 'image/jpeg');
    assert.equal(out.autoJpegApplied, true);
    assert.equal(out.resized, false);
    assert.equal(out.outputBytes, 180 * 1024);
    assert.deepEqual(mockNi.jpegQualities, [SCREENSHOT_AUTO_JPEG_DEFAULT_QUALITY]);
    assert.ok(out.fallbackReason?.includes('Auto-JPEG'));
  });

  it('(a2) keeps PNG when PNG <= 400 KB or when JPEG saves < 20%', () => {
    const smallPng = makeFakePngBytes(SCREENSHOT_AUTO_JPEG_THRESHOLD_BYTES);
    const mockSmall = createMockNativeImage({ width: 1440, height: 900 });
    const smallOut = optimizeScreenshotBuffer(smallPng, {
      requestedFormat: undefined,
      currentFormat: 'png',
      nativeImage: mockSmall.api,
    });
    assert.equal(smallOut.format, 'png');
    assert.equal(smallOut.mimeType, 'image/png');
    assert.equal(smallOut.autoJpegApplied, false);
    assert.equal(mockSmall.jpegQualities.length, 0);

    const largePng = makeFakePngBytes(500 * 1024);
    const mockLowSavings = createMockNativeImage({
      width: 1440,
      height: 900,
      jpegSizeForWidth: () => 450 * 1024, // only 10% smaller (< 20%)
    });
    const lowSavingsOut = optimizeScreenshotBuffer(largePng, {
      requestedFormat: undefined,
      currentFormat: 'png',
      quality: 75,
      nativeImage: mockLowSavings.api,
    });
    assert.equal(lowSavingsOut.format, 'png');
    assert.equal(lowSavingsOut.mimeType, 'image/png');
    assert.equal(lowSavingsOut.autoJpegApplied, false);
    assert.equal(lowSavingsOut.buffer, largePng);
    assert.deepEqual(mockLowSavings.jpegQualities, [75]);
  });

  it('(b) preserves PNG 100% when format is explicitly "png" or saveTo ends with .png', () => {
    const largePng = makeFakePngBytes(750 * 1024);
    const mockExplicit = createMockNativeImage({
      width: 1440,
      height: 900,
      jpegSizeForWidth: () => 90 * 1024,
    });

    const explicitPng = optimizeScreenshotBuffer(largePng, {
      requestedFormat: 'png',
      currentFormat: 'png',
      nativeImage: mockExplicit.api,
    });
    assert.equal(explicitPng.format, 'png');
    assert.equal(explicitPng.mimeType, 'image/png');
    assert.equal(explicitPng.autoJpegApplied, false);
    assert.equal(mockExplicit.jpegQualities.length, 0);

    const saveToPng = optimizeScreenshotBuffer(largePng, {
      requestedFormat: undefined,
      currentFormat: 'png',
      saveTo: 'captures/homepage-hero.PNG',
      nativeImage: mockExplicit.api,
    });
    assert.equal(saveToPng.format, 'png');
    assert.equal(saveToPng.mimeType, 'image/png');
    assert.equal(saveToPng.autoJpegApplied, false);
    assert.equal(mockExplicit.jpegQualities.length, 0);
  });

  it('(c) downscales via nativeImage.resize({ width, quality: "good" }) preserving aspect ratio without upscaling', () => {
    const largePng = makeFakePngBytes(550 * 1024);
    const mockResize = createMockNativeImage({
      width: 2400,
      height: 1200,
      pngSizeForWidth: (w) => (w <= 1200 ? 320 * 1024 : 550 * 1024),
      jpegSizeForWidth: () => 90 * 1024,
    });

    const downscaled = optimizeScreenshotBuffer(largePng, {
      requestedFormat: 'png',
      currentFormat: 'png',
      maxWidth: 1200,
      nativeImage: mockResize.api,
    });
    assert.equal(downscaled.resized, true);
    assert.equal(downscaled.width, 1200);
    assert.equal(downscaled.height, 600);
    assert.equal(downscaled.format, 'png');
    assert.deepEqual(mockResize.resizeCalls, [{ width: 1200, quality: 'good' }]);

    // Clamp below 320 -> 320
    const clampedResize = createMockNativeImage({ width: 1000, height: 500 });
    const clampedOut = optimizeScreenshotBuffer(largePng, {
      requestedFormat: 'png',
      currentFormat: 'png',
      maxWidth: 120,
      nativeImage: clampedResize.api,
    });
    assert.equal(clampedOut.resized, true);
    assert.equal(clampedOut.width, 320);
    assert.equal(clampedOut.height, 160);
    assert.deepEqual(clampedResize.resizeCalls, [{ width: 320, quality: 'good' }]);

    // No upscale when already narrower than maxWidth
    const narrowMock = createMockNativeImage({ width: 800, height: 600 });
    const narrowOut = optimizeScreenshotBuffer(makeFakePngBytes(100 * 1024), {
      requestedFormat: 'png',
      currentFormat: 'png',
      maxWidth: 1280,
      nativeImage: narrowMock.api,
    });
    assert.equal(narrowOut.resized, false);
    assert.equal(narrowMock.resizeCalls.length, 0);
  });

  it('(c2) encodeNativeRasterImage applies maxWidth downscale and Auto-JPEG on native rasters', () => {
    let resizedWidth: number | undefined;
    const makeNativeImg = (w: number, h: number): CaptureNativeImageLike => ({
      isEmpty: () => false,
      getSize: () => ({ width: w, height: h }),
      resize: (o) => {
        resizedWidth = o.width;
        return makeNativeImg(o.width ?? w, Math.round(h * ((o.width ?? w) / w)));
      },
      toPNG: () => makeFakePngBytes(520 * 1024),
      toJPEG: () => makeFakeJpegBytes(140 * 1024),
    });

    const out = encodeNativeRasterImage(makeNativeImg(2560, 1440), {
      format: 'png',
      maxWidth: 1280,
      autoJpeg: true,
    });
    assert.equal(resizedWidth, 1280);
    assert.equal(out.resized, true);
    assert.equal(out.autoJpegApplied, true);
    assert.equal(out.format, 'jpeg');
    assert.equal(out.bytes?.length, 140 * 1024);
  });

  it('integrates Auto-JPEG + maxWidth inside BrowserControlPort.screenshot and screenshotFullPage with ArtifactStore', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'antifan-r3-shot-'));
    try {
      const store = new ArtifactStore({ root: tmpDir, enableRetentionCleaner: false });
      const bigPng = makeFakePngBytes(640 * 1024);
      const mockNi = createMockNativeImage({
        width: 2000,
        height: 1000,
        pngSizeForWidth: () => 500 * 1024,
        jpegSizeForWidth: () => 150 * 1024,
      });

      const host = {
        getTabList: () => [{ id: 'tab-shot-1', url: 'https://shop.test/' }],
        getTabUrl: () => 'https://shop.test/',
        hasTab: (id: string) => id === 'tab-shot-1',
        isTabAllowed: () => true,
        getDocumentGeneration: () => 1,
        readRenderSurface: async () => ({ vw: 1440, vh: 900, dpr: 1, scrollX: 0, scrollY: 0, hidden: false, readyState: 'complete' }),
        captureVerificationScreenshot: async (_rect: unknown, _tabId?: string, _pane?: 'desktop' | 'mobile', opts?: { fullPage?: boolean }) =>
          makeEnvelope(bigPng, opts?.fullPage ? 'full-page' : 'viewport', 'png', 2000, 1000),
      } as unknown as BrowserHostPort;

      const port = new BrowserControlPort(host, store);

      // 1. Auto-JPEG + maxWidth on viewport screenshot when format omitted
      const vpRes = await port.screenshot(TARGET, 'run-r3', 'attempt-1', 'tab-shot-1', 'desktop', {
        maxWidth: 1000,
        nativeImage: mockNi.api,
      });
      assert.equal(vpRes.receipt.format, 'jpeg');
      assert.deepEqual(vpRes.receipt.rasterSize, { width: 1000, height: 500 });
      assert.equal(vpRes.byteLength, 150 * 1024);
      assert.equal((vpRes.artifactRef as { mime: string }).mime, 'image/jpeg');

      // 2. Explicit saveTo ending in .png forces PNG even on > 400 KB capture
      const pngRes = await port.screenshot(TARGET, 'run-r3', 'attempt-2', 'tab-shot-1', 'desktop', {
        saveTo: 'evidence/hero.png',
        nativeImage: mockNi.api,
      });
      assert.equal(pngRes.receipt.format, 'png');
      assert.equal(pngRes.byteLength, 640 * 1024);
      assert.equal((pngRes.artifactRef as { mime: string }).mime, 'image/png');

      // 3. Full-page screenshot honors maxWidth + Auto-JPEG
      const fpRes = await port.screenshotFullPage(TARGET, 'run-r3', 'attempt-3', 'tab-shot-1', 'desktop', {
        maxWidth: 1000,
        nativeImage: mockNi.api,
      }) as { ok: boolean; receipt: { format?: string; rasterSize?: { width: number; height: number } }; artifactRef: { mime: string }; byteLength: number };
      assert.equal(fpRes.ok, true);
      assert.equal(fpRes.receipt.format, 'jpeg');
      assert.deepEqual(fpRes.receipt.rasterSize, { width: 1000, height: 500 });
      assert.equal(fpRes.artifactRef.mime, 'image/jpeg');
      assert.equal(fpRes.byteLength, 150 * 1024);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('R3 Sequence finalScreenshot Artifact Staging', () => {
  function makeAutomationHost(capturedBase64: string, extraCtx: Record<string, unknown> = {}): TabAutomationHost {
    const wc = {
      id: 9,
      isDestroyed: () => false,
      getURL: () => 'https://shop.test/checkout',
      executeJavaScript: async () => undefined,
    } as unknown as Electron.WebContents;
    const tabRecord = { state: { id: 'tab-shot-1', url: 'https://shop.test/checkout' } };
    return new TabAutomationHost({
      getTabWebContents: () => wc,
      getTabRecord: () => tabRecord,
      getAutomationTabId: () => 'tab-shot-1',
      getActiveTabId: () => 'tab-shot-1',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      semanticRefRegistry: new SemanticRefRegistry(),
      runTargetOperation: async (_t: unknown, _p: unknown, op: () => Promise<unknown>) => op(),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => [][Symbol.iterator](),
      tabDevToolsHost: {
        captureScreenshot: async () => capturedBase64,
      },
      ...extraCtx,
    } as unknown as ConstructorParameters<typeof TabAutomationHost>[0]);
  }

  it('(d1) stages sequence.finalScreenshot to ArtifactStore as compact ArtifactRef instead of raw base64', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'antifan-r3-seq-'));
    try {
      const store = new ArtifactStore({ root: tmpDir, enableRetentionCleaner: false });
      const bigJpeg = makeFakeJpegBytes(320 * 1024);
      const bigBase64 = bigJpeg.toString('base64');
      const automationHost = makeAutomationHost(bigBase64, { artifactStore: store });

      const res = await automationHost.executeActionSequence({
        actions: [{ type: 'screenshot', format: 'jpeg', quality: 82 }],
        tabId: 'tab-shot-1',
      });

      assert.equal(res.success, true);
      assert.equal(typeof res.finalScreenshot, 'object');
      const ref = res.finalScreenshot as SequenceScreenshotArtifact;
      assert.equal(ref._type, 'ArtifactRef');
      assert.ok(ref.artifactId.length > 0);
      assert.equal(ref.id, ref.artifactId);
      assert.equal(ref.mimeType, 'image/jpeg');
      assert.equal(ref.byteLength, bigJpeg.length);
      assert.ok(ref.sha256.length === 64);

      const serialized = JSON.stringify(res);
      assert.ok(serialized.length < 2048, `Expected compact sequence JSON (<2KB), got ${serialized.length} B`);
      assert.equal(serialized.includes(bigBase64.slice(0, 64)), false, 'Raw base64 must not be embedded in sequence JSON');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('(d2) BrowserControlPort.sequence stages finalScreenshot through its ArtifactStore callback', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'antifan-r3-port-seq-'));
    try {
      const store = new ArtifactStore({ root: tmpDir, enableRetentionCleaner: false });
      const bigPng = makeFakePngBytes(260 * 1024);
      const automationHost = makeAutomationHost(bigPng.toString('base64'));
      const host = {
        getTabList: () => [{ id: 'tab-shot-1', url: 'https://shop.test/checkout' }],
        hasTab: (id: string) => id === 'tab-shot-1',
        isTabAllowed: () => true,
        getDocumentGeneration: () => 1,
        executeActionSequence: (params: Parameters<TabAutomationHost['executeActionSequence']>[0]) =>
          automationHost.executeActionSequence(params),
      } as unknown as BrowserHostPort;

      const port = new BrowserControlPort(host, store);
      const res = (await port.sequence(
        { actions: [{ type: 'screenshot', format: 'png' }], tabId: 'tab-shot-1' },
        TARGET
      )) as { success: boolean; finalScreenshot?: SequenceScreenshotArtifact };

      assert.equal(res.success, true);
      assert.equal(res.finalScreenshot?._type, 'ArtifactRef');
      assert.equal(res.finalScreenshot?.mimeType, 'image/png');
      assert.equal(res.finalScreenshot?.byteLength, bigPng.length);
      assert.ok(JSON.stringify(res).length < 2048);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('(d3) falls back safely to raw base64 string when no ArtifactStore or stager is configured', async () => {
    const tinyJpeg = makeFakeJpegBytes(128);
    const tinyBase64 = tinyJpeg.toString('base64');
    const automationHost = makeAutomationHost(tinyBase64);

    const res = await automationHost.executeActionSequence({
      actions: [{ type: 'screenshot', format: 'jpeg' }],
      tabId: 'tab-shot-1',
    });

    assert.equal(res.success, true);
    assert.equal(res.finalScreenshot, tinyBase64);
  });
});
