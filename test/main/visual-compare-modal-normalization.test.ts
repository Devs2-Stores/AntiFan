/**
 * K3e regression test: visual_compare({ baselineRef }) on pages with Bootstrap
 * `.modal` elements (e.g. `#shop-modal-contact.modal`, `#accountModal.modal`).
 *
 * Root cause reproduced end-to-end with the real compiled tab-preload
 * MutationObserver + 150ms debounce wired to BrowserControlPort.visualCompare:
 *  1. `applyReversibleNormalization` wrote inline `display: none !important`
 *     onto every `.modal` (even static CSS-hidden modals) and `restore` removed
 *     it again without telling the preload observer the write was AntiFan-owned.
 *  2. `tab-preload.ts` classified that `style` write as meaningful and armed a
 *     150ms debounce timer.
 *  3. `settleCapture` finished in ~50ms (< 150ms), so `openMutationWindow` read
 *     `mutationRevision = N` BEFORE the debounce flushed.
 *  4. During `captureVerificationScreenshot`, the 150ms timer fired
 *     `antifan:dom-mutation` for `#shop-modal-contact.modal @style`, bumping
 *     `N -> N+1` on both attempts and exhausting resamples into
 *     `INCONCLUSIVE` / `RESAMPLE_EXHAUSTED`.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
// @ts-ignore jsdom ships no type declarations (same as tab-preload-mutation-report.test.ts)
import { JSDOM } from 'jsdom';
import { BrowserControlPort, OWNED_DOM_WRITE_BEGIN_EVENT, OWNED_DOM_WRITE_END_EVENT } from '../../src/main/tools/browser-control-port';
import type { BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { ArtifactStore } from '../../src/main/tools/artifact-store';
import {
  BrowserTarget,
  CapabilityRequestContext,
  issueRuntimeLease,
  makeControlPlaneId,
} from '../../src/shared/control-plane-contracts';

const PRELOAD = path.join(__dirname, '..', '..', 'src', 'preload', 'tab-preload.js');
const ROUTE_URL = 'https://f1genz-hestia-wg7b0t6w.mysapo.net/';

function createTestPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  buf[26] = 0;
  buf[27] = 0;
  buf[28] = 0;
  buf.writeUInt32BE(0, 29);
  return buf;
}

interface HarnessOptions {
  html: string;
  captureDelayMs?: number;
  ipcLatencyMs?: number;
  onCaptureStart?: (dom: { window: any }, attemptIndex: number) => void;
  onScrollCascade?: (dom: { window: any }, arg?: { top?: number; left?: number }) => void;
  scrollHeight?: number;
}

function createPreloadCompareHarness(opts: HarnessOptions) {
  const dom = new JSDOM(opts.html, {
    url: ROUTE_URL,
    runScripts: 'outside-only',
  });
  const win = dom.window as any;
  const doc = win.document;

  // JSDOM defaults scrollHeight/innerWidth to 0; expose realistic storefront geometry.
  const scrollHeight = opts.scrollHeight ?? 900;
  Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(win, 'innerHeight', { configurable: true, value: 900 });
  Object.defineProperty(doc.documentElement, 'clientWidth', { configurable: true, value: 1440 });
  Object.defineProperty(doc.documentElement, 'clientHeight', { configurable: true, value: 900 });
  Object.defineProperty(doc.documentElement, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(doc.body, 'scrollHeight', { configurable: true, value: scrollHeight });
  win.scrollTo = (arg?: { top?: number; left?: number }) => {
    opts.onScrollCascade?.(dom, arg);
  };
  win.MessageChannel = MessageChannel;

  // Wire the real compiled tab-preload.js with live timers (150ms debounce)
  // so any unignored mutation from normalization naturally races settle + capture.
  let mutationRevision = 1;
  const mutationSamples: string[] = [];
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const realSetTimeout = win.setTimeout.bind(win);
  const realClearTimeout = win.clearTimeout.bind(win);
  win.setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const id = realSetTimeout(() => {
      activeTimers.delete(id);
      fn(...rest);
    }, ms);
    activeTimers.add(id);
    return id;
  };
  win.clearTimeout = (id: ReturnType<typeof setTimeout>) => {
    activeTimers.delete(id);
    realClearTimeout(id);
  };

  const ipcListeners = new Map<string, Array<(event: unknown, payload: unknown) => void>>();
  const pendingAcks = new Map<string, (payload: Record<string, unknown>) => void>();
  let ipcSeq = 0;
  // Serialize renderer -> main IPC delivery with optional latency to model real FIFO Electron IPC under CPU load.
  let rendererToMainChain = Promise.resolve();
  const deliverToMain = (fn: () => void) => {
    const delayMs = opts.ipcLatencyMs ?? 0;
    rendererToMainChain = rendererToMainChain.then(async () => {
      if (delayMs > 0) await new Promise((r) => realSetTimeout(r, delayMs));
      fn();
    });
  };
  const sendToPreloadAndAwaitAck = (channel: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const requestId = `req-${++ipcSeq}`;
    return new Promise((resolve) => {
      pendingAcks.set(requestId, resolve);
      const list = ipcListeners.get(channel) ?? [];
      for (const fn of list) fn({}, { ...body, requestId });
    });
  };

  const electron = {
    ipcRenderer: {
      send: (channel: string, payload?: any) => {
        deliverToMain(() => {
          if (channel === 'antifan:dom-mutation') {
            mutationRevision += 1;
            if (typeof payload?.sample === 'string') mutationSamples.push(payload.sample);
            return;
          }
          if (channel === 'antifan:owned-dom-write:ack' || channel === 'antifan:dom-mutation:flush-ack') {
            const reqId = typeof payload?.requestId === 'string' ? payload.requestId : '';
            const resolver = pendingAcks.get(reqId);
            if (resolver) {
              pendingAcks.delete(reqId);
              resolver(payload ?? {});
            }
          }
        });
      },
      invoke: async () => undefined,
      on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
        const list = ipcListeners.get(channel) ?? [];
        list.push(listener);
        ipcListeners.set(channel, list);
      },
    },
  };

  const wrapped = vm.runInContext(
    `(function (require, exports, module) {\n${fs.readFileSync(PRELOAD, 'utf8')}\n})`,
    dom.getInternalVMContext()
  );
  const mod = { exports: {} };
  wrapped(
    (name: string) => {
      if (name === 'electron') return electron;
      throw new Error(`unexpected require: ${name}`);
    },
    mod.exports,
    mod
  );

  const png = createTestPng(1440, 900);
  let captureCount = 0;

  const host: BrowserHostPort = {
    navigate: async () => true,
    reload: async () => true,
    getDom: async () => '',
    captureScreenshot: async () => png.toString('base64'),
    hasTab: () => true,
    getTabList: () => [{ id: 'tab-hestia' }],
    getTabUrl: () => ROUTE_URL,
    getBrowserEpoch: () => 1,
    getDocumentGeneration: () => 1,
    getMutationRevision: () => mutationRevision,
    getMutationSamples: () => [...mutationSamples],
    grantOwnedDomWriteTokens: async (_tabId: string, _paneId: 'desktop' | 'mobile' | undefined, tokens: string[]) => {
      const ack = await sendToPreloadAndAwaitAck('antifan:owned-dom-write:control', { action: 'grant', tokens });
      return ack.ok === true;
    },
    revokeOwnedDomWriteTokens: async (_tabId: string, _paneId: 'desktop' | 'mobile' | undefined, tokens: string[]) => {
      await sendToPreloadAndAwaitAck('antifan:owned-dom-write:control', { action: 'revoke', tokens });
    },
    flushDomMutations: async () => {
      const ack = await sendToPreloadAndAwaitAck('antifan:dom-mutation:flush', {});
      return { flushed: ack.flushed === true, acked: true };
    },
    getNetworkTracker: () => ({
      isAttached: () => true,
      awaitQuiescence: async () => ({ settled: true, timedOut: false, durationMs: 0 }),
    }),
    evalJs: async (script: string): Promise<unknown> => {
      if (script.includes('document.fonts.ready')) return true;
      if (script.includes('img.decode')) return { settled: true, brokenImages: [] };
      if (script.includes('requestAnimationFrame')) {
        // Real quietWindowMs is 50ms (< 150ms preload debounce).
        await new Promise((r) => setTimeout(r, 55));
        return true;
      }
      if (script.includes('root.children')) return [];
      if (script.includes('const selectors =')) return [];
      return await vm.runInContext(script, dom.getInternalVMContext());
    },
    captureVerificationScreenshot: async () => {
      captureCount += 1;
      opts.onCaptureStart?.(dom, captureCount);
      // Capture exceeds the 150ms preload debounce window, matching real CDP raster latency.
      await new Promise((r) => setTimeout(r, opts.captureDelayMs ?? 190));
      return {
        data: png.toString('base64'),
        format: 'png',
        backend: 'cdp-native',
        dpr: 1,
        zoom: 1,
        cssViewport: { width: 1440, height: 900 },
        rasterSize: { width: 1440, height: 900 },
        captureMode: 'viewport',
        cssCaptureSize: { width: 1440, height: 900 },
        timestamp: Date.now(),
        tabId: 'tab-hestia',
      };
    },
  };

  const cleanup = () => {
    for (const id of Array.from(activeTimers)) realClearTimeout(id);
    activeTimers.clear();
  };

  return {
    dom,
    host,
    getMutationRevision: () => mutationRevision,
    getMutationSamples: () => [...mutationSamples],
    getNetworkTracker: () => ({
      isAttached: () => true,
      awaitQuiescence: async () => ({ settled: true, timedOut: false, durationMs: 0 }),
    }),
    cleanup,
  };
}

describe('visual_compare modal normalization & mutation window (K3e)', () => {
  let tmpDir: string;
  let artifactStore: ArtifactStore;
  let originalElectronEntry: unknown;
  let activeCleanup: (() => void) | undefined;

  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
  const target: BrowserTarget = {
    tabId: 'tab-hestia',
    workspaceId,
    projectId,
    runtimeId: lease.runtimeId,
    browserEpoch: 1,
    documentGeneration: 1,
  };
  const ctx: CapabilityRequestContext = {
    lease,
    leaseToken: lease.token,
    projectId,
    workspaceId,
    runId: 'k3e-run',
    attemptId: 'k3e-att',
    browserTarget: target,
    grant: 'write',
  };

  before(() => {
    const electronPath = require.resolve('electron');
    originalElectronEntry = require.cache[electronPath];
    require.cache[electronPath] = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: {
        nativeImage: {
          createFromBuffer: (buf: Buffer) => {
            const width = buf.length >= 24 ? buf.readUInt32BE(16) : 1440;
            const height = buf.length >= 24 ? buf.readUInt32BE(20) : 900;
            return {
              getSize: () => ({ width, height }),
              isEmpty: () => false,
              getBitmap: () => Buffer.alloc(width * height * 4),
            };
          },
        },
      },
    } as any;
  });

  after(() => {
    const electronPath = require.resolve('electron');
    if (originalElectronEntry) {
      require.cache[electronPath] = originalElectronEntry as any;
    } else {
      delete require.cache[electronPath];
    }
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-k3e-'));
    artifactStore = new ArtifactStore({ root: path.join(tmpDir, 'artifacts') });
  });

  afterEach(() => {
    activeCleanup?.();
    activeCleanup = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('completes visual_compare(baselineRef) on a static page with hidden Bootstrap .modal elements without RESAMPLE_EXHAUSTED', async () => {
    const harness = createPreloadCompareHarness({
      html: `<!doctype html><html><head><style>.modal { display: none; }</style></head><body class="page">
        <main><h1>Hestia</h1></main>
        <div id="shop-modal-contact" class="modal fade"></div>
        <div id="accountModal" class="modal fade"></div>
      </body></html>`,
    });
    activeCleanup = harness.cleanup;
    const port = new BrowserControlPort(harness.host, artifactStore);

    const baseline = await port.promoteBaseline(ctx, { tabId: 'tab-hestia' });
    const revBeforeCompare = harness.getMutationRevision();

    const result = await port.visualCompare(target, 'k3e-run', 'k3e-att-1', {
      baselineRef: baseline.id,
      expectedTargetUrl: ROUTE_URL,
      useDefaultWidgetMasks: false,
    });

    assert.equal(result.status, 'PASS', `expected PASS, got ${JSON.stringify({ status: result.status, reason: result.reason, coherence: result.coherence })}`);
    assert.equal(result.match, true);
    assert.equal(harness.getMutationRevision(), revBeforeCompare, 'normalization must not advance mutationRevision');
    assert.deepEqual(harness.getMutationSamples(), []);
    assert.equal(harness.dom.window.document.getElementById('shop-modal-contact').getAttribute('style'), null);
    assert.equal(harness.dom.window.document.getElementById('accountModal').getAttribute('style'), null);
  });

  it('hides and restores a visible .modal + body.modal-open during compare without tripping RESAMPLE_EXHAUSTED', async () => {
    const harness = createPreloadCompareHarness({
      html: `<!doctype html><html><head><style>.modal { display: none; } .modal.show { display: block; }</style></head><body class="page modal-open" style="overflow: hidden;">
        <main><h1>Hestia</h1></main>
        <div id="shop-modal-contact" class="modal show"></div>
      </body></html>`,
    });
    activeCleanup = harness.cleanup;
    const port = new BrowserControlPort(harness.host, artifactStore);

    const baseline = await port.promoteBaseline(ctx, { tabId: 'tab-hestia' });
    const revBeforeCompare = harness.getMutationRevision();

    const result = await port.visualCompare(target, 'k3e-run', 'k3e-att-2', {
      baselineRef: baseline.id,
      expectedTargetUrl: ROUTE_URL,
      useDefaultWidgetMasks: false,
    });

    assert.equal(result.status, 'PASS', `expected PASS, got ${JSON.stringify({ status: result.status, reason: result.reason, coherence: result.coherence })}`);
    assert.equal(result.match, true);
    assert.equal(harness.getMutationRevision(), revBeforeCompare, 'owned hide+restore must not advance mutationRevision');
    assert.equal(harness.dom.window.document.body.classList.contains('modal-open'), true, 'modal-open class must be restored');
    assert.equal(harness.dom.window.document.getElementById('shop-modal-contact').getAttribute('style'), null, 'inline style must be restored');
  });

  it('still returns INCONCLUSIVE RESAMPLE_EXHAUSTED when the page genuinely mutates DOM during capture', async () => {
    const harness = createPreloadCompareHarness({
      html: `<!doctype html><html><head><style>.modal { display: none; }</style></head><body class="page">
        <main><section id="live-promo" class="promo">Initial</section></main>
        <div id="shop-modal-contact" class="modal fade"></div>
      </body></html>`,
      onCaptureStart: (dom, attemptIdx) => {
        // Skip the promoteBaseline capture (call #1); mutate during compare captures (#2, #3).
        if (attemptIdx >= 2) {
          setTimeout(() => {
            const promo = dom.window.document.getElementById('live-promo');
            promo?.classList.add(`tick-${attemptIdx}`);
          }, 10);
        }
      },
    });
    activeCleanup = harness.cleanup;
    const port = new BrowserControlPort(harness.host, artifactStore);

    const baseline = await port.promoteBaseline(ctx, { tabId: 'tab-hestia' });

    const result = await port.visualCompare(target, 'k3e-run', 'k3e-att-3', {
      baselineRef: baseline.id,
      expectedTargetUrl: ROUTE_URL,
      useDefaultWidgetMasks: false,
    });

    assert.equal(result.status, 'INCONCLUSIVE');
    assert.equal((result.maskResolution as { status?: string })?.status, 'RESAMPLE_EXHAUSTED');
    const trip = (result.coherence as { trip?: { samples?: string[]; revisionBefore?: number; revisionAfter?: number } })?.trip;
    assert.ok(trip, 'coherence.trip must describe the live page mutation');
    assert.ok((trip!.revisionAfter ?? 0) > (trip!.revisionBefore ?? 0));
    assert.ok(
      trip!.samples?.some((s) => s.includes('#live-promo')),
      `expected #live-promo in trip.samples, got ${JSON.stringify(trip!.samples)}`
    );
  });

  it('flushes a real pre-window scroll-cascade mutation via IPC ack even when IPC latency exceeds 20ms (no fixed sleep race)', async () => {
    let cascaded = false;
    const harness = createPreloadCompareHarness({
      scrollHeight: 1200,
      ipcLatencyMs: 60,
      html: `<!doctype html><html><head><style>.modal { display: none; }</style></head><body class="page">
        <main><img id="lazy-hero" class="lazyload" /></main>
        <div id="shop-modal-contact" class="modal fade"></div>
      </body></html>`,
      onScrollCascade: (dom, arg) => {
        // Mutate on the final return-to-origin step (right before apply returns),
        // with 60ms IPC latency (> old 20ms sleep): deterministic flush-ack must wait for it before openMutationWindow.
        if (!cascaded && arg && arg.top === 0) {
          cascaded = true;
          dom.window.document.getElementById('lazy-hero')?.classList.add('lazyloaded');
        }
      },
    });
    activeCleanup = harness.cleanup;
    const port = new BrowserControlPort(harness.host, artifactStore);

    const baseline = await port.promoteBaseline(ctx, { tabId: 'tab-hestia' });

    const result = await port.visualCompare(target, 'k3e-run', 'k3e-att-4', {
      baselineRef: baseline.id,
      expectedTargetUrl: ROUTE_URL,
      useDefaultWidgetMasks: false,
    });

    assert.equal(result.status, 'PASS', `expected PASS after deterministic IPC flush ack under 60ms latency, got ${JSON.stringify({ status: result.status, reason: result.reason, coherence: result.coherence })}`);
    assert.equal(result.match, true);
  });

  it('K3f: page script attempting to spoof OWNED_DOM_WRITE_BEGIN_EVENT during capture still trips INCONCLUSIVE RESAMPLE_EXHAUSTED', async () => {
    const harness = createPreloadCompareHarness({
      html: `<!doctype html><html><head><style>.modal { display: none; }</style></head><body class="page">
        <main><section id="spoof-target" class="promo">Initial</section></main>
      </body></html>`,
      onCaptureStart: (dom, attemptIdx) => {
        if (attemptIdx >= 2) {
          setTimeout(() => {
            const doc = dom.window.document;
            doc.dispatchEvent(new dom.window.Event(OWNED_DOM_WRITE_BEGIN_EVENT));
            doc.getElementById('spoof-target')?.classList.add(`spoof-${attemptIdx}`);
            doc.dispatchEvent(new dom.window.Event(OWNED_DOM_WRITE_END_EVENT));
          }, 10);
        }
      },
    });
    activeCleanup = harness.cleanup;
    const port = new BrowserControlPort(harness.host, artifactStore);

    const baseline = await port.promoteBaseline(ctx, { tabId: 'tab-hestia' });

    const result = await port.visualCompare(target, 'k3e-run', 'k3e-att-5', {
      baselineRef: baseline.id,
      expectedTargetUrl: ROUTE_URL,
      useDefaultWidgetMasks: false,
    });

    assert.equal(result.status, 'INCONCLUSIVE');
    assert.equal((result.maskResolution as { status?: string })?.status, 'RESAMPLE_EXHAUSTED');
    const trip = (result.coherence as { trip?: { samples?: string[] } })?.trip;
    assert.ok(trip?.samples?.some((s) => s.includes('#spoof-target')));
  });
});
