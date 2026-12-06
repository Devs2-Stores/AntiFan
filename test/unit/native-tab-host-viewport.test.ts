import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { BrowserControlPort, BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CapabilityError, issueRuntimeLease, makeControlPlaneId, BrowserTarget } from '../../src/shared/control-plane-contracts';
import { NativeTabHost, NativeTabRecord } from '../../src/main/browser/native-tab-host';
import { DEVICE_PRESETS } from '../../src/main/browser/device-presets';
import { AntiFanTab } from '../../src/shared/contracts';
import { TabDevToolsHost } from '../../src/main/browser/tab-devtools-host';
import { SemanticElementDescriptor } from '../../src/main/browser/semantic-ref-types';
import { createShellDouble, ShellDouble, ShellDoubleWindow } from '../support/project-window-shell-double';

interface CdpCssProperty {
  name: string;
  value: string;
}

interface CdpMatchedRule {
  rule: {
    selectorList: { selectors: Array<{ text: string }> };
    style: { cssProperties: CdpCssProperty[] };
    styleSheetId: string;
  };
}

interface CdpMatchedStylesPayload {
  matchedCSSRules?: CdpMatchedRule[];
}

function isCdpMatchedStylesPayload(val: unknown): val is CdpMatchedStylesPayload {
  return typeof val === 'object' && val !== null && 'matchedCSSRules' in val;
}

interface CdpEmulationCall {
  method: string;
  params: Record<string, unknown>;
}

let nextWebContentsId = 1;

// CDP sends are queued behind a microtask hop inside applyCdpDeviceEmulationState;
// assertions on recorded wire params must let that hop run first.
const flushCdp = () => new Promise<void>((resolve) => { setImmediate(resolve); });

interface TestWindowShape {
  isDestroyed: () => boolean;
  getContentBounds: () => { x: number; y: number; width: number; height: number };
}

// Deliberately not the 1440x900 the background viewport path used to invent, so a box
// derived from this window can never be mistaken for the fabricated default.
const WINDOW_CONTENT_BOX = { x: 0, y: 0, width: 1280, height: 800 };

interface TestHostShape {
  tabs: Map<string, NativeTabRecord>;
  pendingEmulationDeferrals: WeakMap<object, unknown>;
  activeTabId: string;
  bookmarks: unknown[];
  defaultUserAgent: string;
  shell: ShellDouble;
  updateLayoutCallCount: number;
  updateLayout: () => void;
  getToolbarHeight: () => number;
  applyTabDeviceEmulation: (tab: NativeTabRecord, availableWidth: number, availableHeight: number, toolbarHeight: number) => void;
  setSafeUserAgent: (wc: unknown, ua: string) => void;
  touchEmulationPromise: Promise<void>;
  applyCdpTouchEmulation: (wc: unknown, enabled: boolean) => Promise<void>;
  applyDeviceCornerClipping: (wc: unknown, radius: number) => void;
  setViewportSize: (options: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number; tabId?: string; reload?: boolean; hideScrollbar?: boolean }) => Promise<boolean>;
  setDevicePreset: (tabId: string, presetId: string) => boolean;
  broadcastCount: number;
  broadcastState: () => void;
  isScrollbarsHidden: (tabId?: string) => boolean;
  applyCdpDeviceEmulationState: (wc: unknown, preset?: unknown, scale?: number) => Promise<void>;
}

function createTestTabRecord(id: string): NativeTabRecord & { backgroundColors: string[]; cdpCalls: CdpEmulationCall[] } {
  const state: AntiFanTab = {
    id,
    url: 'https://store.example.com',
    title: 'Store',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1.0,
  };

  const cdpCalls: CdpEmulationCall[] = [];
  const mockWebContents = {
    id: nextWebContentsId++,
    isDestroyed: () => false,
    getURL: () => 'https://example.test/page',
    setZoomFactor: (_factor: number) => {},
    insertCSS: async (_css: string) => '',
    on: () => {},
    // Device emulation rides the DevTools agent now; the stub records what the
    // host sends so tests assert the wire params instead of a native API spy.
    debugger: {
      isAttached: () => true,
      attach: () => {},
      once: () => {},
      on: () => {},
      sendCommand: async (method: string, params: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
      },
    },
  };

  const backgroundColors: string[] = [];

  const mockView = {
    webContents: mockWebContents,
    setBounds: (_rect: { x: number; y: number; width: number; height: number }) => {},
    setBackgroundColor: (color: string) => {
      backgroundColors.push(color);
    },
  };

  return {
    view: mockView as unknown as NativeTabRecord['view'],
    backgroundColors,
    cdpCalls,
    state,
  };
}

function createTestHost(): TestHostShape {
  const host = Object.create(NativeTabHost.prototype) as TestHostShape;
  host.tabs = new Map<string, NativeTabRecord>();
  host.pendingEmulationDeferrals = new WeakMap();
  host.activeTabId = 'tab-1';
  // getToolbarHeight() reads this.bookmarks.length; the prototype-created host
  // never ran the constructor, so the field has to exist.
  host.bookmarks = [];
  host.defaultUserAgent = 'MockDesktopUA';
  const shell = createShellDouble({
    contentBounds: WINDOW_CONTENT_BOX,
  }) as unknown as ShellDouble;
  // A window the host can measure, without a contentView: these cases exercise the
  // emulation path, so an attach-and-lay-out pass (owned by the capture describe) must
  // not run behind them.
  shell.window = {
    isDestroyed: () => false,
    getContentBounds: () => ({ ...WINDOW_CONTENT_BOX }),
  } as unknown as ShellDoubleWindow;
  host.shell = shell;
  host.updateLayoutCallCount = 0;
  host.broadcastCount = 0;
  // Real NativeTabHost.broadcastState needs toolbarView/tabOrder/persistence;
  // the fake host stubs the notification channel and counts invocations so the
  // tests can assert the Issue A contract (MCP resize must announce itself).
  host.broadcastState = () => {
    host.broadcastCount++;
  };

  host.setSafeUserAgent = (_wc: unknown, _ua: string) => {};
  host.touchEmulationPromise = Promise.resolve();
  host.applyCdpTouchEmulation = (_wc: unknown, _enabled: boolean) => host.touchEmulationPromise;
  host.applyDeviceCornerClipping = (_wc: unknown, _radius: number) => {};

  host.updateLayout = () => {
    host.updateLayoutCallCount++;
    const tab = host.tabs.get(host.activeTabId);
    if (tab) {
      const applyEmulation = (NativeTabHost.prototype as unknown as {
        applyTabDeviceEmulation: (tab: NativeTabRecord, availableWidth: number, availableHeight: number, toolbarHeight: number) => void;
      }).applyTabDeviceEmulation;
      applyEmulation.call(host, tab, 1440, 900, 40);
    }
  };

  return host;
}

describe('Phase 1: Viewport Emulation & CDP Matched Styles Gateway', () => {
  it('applies a dynamic viewport and resolves only after touch emulation settles', async () => {
    const host = createTestHost();
    const tab = createTestTabRecord('tab-1');
    host.tabs.set('tab-1', tab);
    const deferred = Promise.withResolvers<void>();
    host.touchEmulationPromise = deferred.promise;

    let settled = false;
    const viewportPromise = host.setViewportSize({ width: 375, height: 667, mobile: true, deviceScaleFactor: 2 });
    viewportPromise.finally(() => { settled = true; });
    await Promise.resolve();
    assert.strictEqual(settled, false, 'Viewport setter must wait for touch emulation readiness');
    deferred.resolve();
    assert.strictEqual(await viewportPromise, true);

    // Verify customViewport state was recorded
    assert.deepStrictEqual(tab.customViewport, {
      width: 375,
      height: 667,
      mobile: true,
      deviceScaleFactor: 2,
    });
    assert.strictEqual(tab.state.devicePresetId, 'custom-375x667');
    assert.strictEqual(host.updateLayoutCallCount, 1);
    assert.strictEqual(host.broadcastCount, 1, 'MCP viewport change must broadcast so the toolbar Device cluster re-renders');

    await flushCdp();
    // The CDP metrics override carries the synthesized viewport (proves regression fix)
    const metricsCall = tab.cdpCalls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride');
    assert.ok(metricsCall, 'setViewportSize must route the viewport through the CDP metrics override');
    assert.strictEqual(metricsCall?.params.width, 375);
    assert.strictEqual(metricsCall?.params.height, 667);
    assert.strictEqual(metricsCall?.params.deviceScaleFactor, 2);
    assert.strictEqual(metricsCall?.params.mobile, true);
    assert.strictEqual(
      tab.cdpCalls.some((call) => call.method === 'Emulation.clearDeviceMetricsOverride'),
      false,
      'Must NOT fall back to clearing the device metrics override'
    );
  });

  describe('hideScrollbar', () => {
    const scrollbarCalls = (tab: { cdpCalls: CdpEmulationCall[] }) => tab.cdpCalls.filter((call) => call.method === 'Emulation.setScrollbarsHidden');

    it('hides the scrollbars through Emulation.setScrollbarsHidden and restores them on false', async () => {
      const host = createTestHost();
      const tab = createTestTabRecord('tab-1');
      host.tabs.set('tab-1', tab);

      assert.strictEqual(await host.setViewportSize({ width: 1440, height: 900, hideScrollbar: true }), true);
      assert.deepStrictEqual(scrollbarCalls(tab), [{ method: 'Emulation.setScrollbarsHidden', params: { hidden: true } }]);

      tab.cdpCalls.length = 0;
      assert.strictEqual(await host.setViewportSize({ width: 1440, height: 900, hideScrollbar: false }), true);
      assert.deepStrictEqual(scrollbarCalls(tab), [{ method: 'Emulation.setScrollbarsHidden', params: { hidden: false } }]);
    });

    it('leaves the scrollbar override alone when the caller did not ask', async () => {
      const host = createTestHost();
      const tab = createTestTabRecord('tab-1');
      host.tabs.set('tab-1', tab);

      await host.setViewportSize({ width: 1440, height: 900 });
      await flushCdp();
      assert.deepStrictEqual(scrollbarCalls(tab), []);
    });

    it('refuses with VIEWPORT_NOT_APPLIED instead of reporting an override the renderer rejected', async () => {
      const host = createTestHost();
      const tab = createTestTabRecord('tab-1');
      host.tabs.set('tab-1', tab);
      const wcDebugger = tab.view?.webContents.debugger;
      assert.ok(wcDebugger);
      wcDebugger.sendCommand = async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Emulation.setScrollbarsHidden') throw new Error('boom');
        tab.cdpCalls.push({ method, params: { ...params } });
        return {};
      };

      await assert.rejects(
        () => host.setViewportSize({ width: 1440, height: 900, hideScrollbar: true }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'VIEWPORT_NOT_APPLIED' && err.details?.hideScrollbar === true
      );
    });

    describe('restoring the override', () => {
      const hiddenCalls = (tab: { cdpCalls: CdpEmulationCall[] }) => scrollbarCalls(tab).map((call) => call.params.hidden);
      const hideOn = async () => {
        const host = createTestHost();
        const tab = createTestTabRecord('tab-1');
        host.tabs.set('tab-1', tab);
        await host.setViewportSize({ width: 1440, height: 900, hideScrollbar: true });
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), true);
        tab.cdpCalls.length = 0;
        return { host, tab };
      };

      it('releases the scrollbar override when the device metrics override is cleared', async () => {
        const { host, tab } = await hideOn();
        await host.applyCdpDeviceEmulationState(tab.view?.webContents, null);
        assert.deepStrictEqual(hiddenCalls(tab), [false]);
        const methods = tab.cdpCalls.map((call) => call.method);
        assert.ok(methods.indexOf('Emulation.clearDeviceMetricsOverride') < methods.indexOf('Emulation.setScrollbarsHidden'));
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), false);
      });

      it('releases the scrollbar override when a device preset replaces the custom viewport', async () => {
        const { host, tab } = await hideOn();
        assert.strictEqual(host.setDevicePreset('tab-1', 'desktop-laptop'), true);
        await flushCdp();
        await flushCdp();
        assert.deepStrictEqual(hiddenCalls(tab), [false]);
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), false);
      });

      it('keeps the override and reports it hidden when a later viewport does not mention scrollbars', async () => {
        const { host, tab } = await hideOn();
        await host.setViewportSize({ width: 768, height: 1024 });
        await flushCdp();
        assert.deepStrictEqual(hiddenCalls(tab), []);
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), true);
      });

      it('sends nothing when the scrollbars were never hidden', async () => {
        const host = createTestHost();
        const tab = createTestTabRecord('tab-1');
        host.tabs.set('tab-1', tab);
        await host.setViewportSize({ width: 1440, height: 900 });
        host.setDevicePreset('tab-1', 'desktop-laptop');
        await host.applyCdpDeviceEmulationState(tab.view?.webContents, null);
        await flushCdp();
        assert.deepStrictEqual(scrollbarCalls(tab), []);
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), false);
      });

      it('keeps the flag when the restore is rejected so a later reset retries', async () => {
        const { host, tab } = await hideOn();
        const wcDebugger = tab.view?.webContents.debugger;
        assert.ok(wcDebugger);
        const original = wcDebugger.sendCommand;
        wcDebugger.sendCommand = async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Emulation.setScrollbarsHidden') throw new Error('boom');
          return original(method, params as Record<string, unknown>);
        };
        await host.applyCdpDeviceEmulationState(tab.view?.webContents, null);
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), true);
        wcDebugger.sendCommand = original;
        await host.applyCdpDeviceEmulationState(tab.view?.webContents, null);
        assert.strictEqual(host.isScrollbarsHidden('tab-1'), false);
      });
    });
  });

  it('clears customViewport when switching to a standard device preset', async () => {
    const host = createTestHost();
    const tab = createTestTabRecord('tab-1');
    host.tabs.set('tab-1', tab);

    // First apply custom viewport
    await host.setViewportSize({ width: 320, height: 568 });
    assert.ok(tab.customViewport);

    // Now switch to standard preset
    const presetSuccess = host.setDevicePreset('tab-1', 'desktop-laptop');
    assert.strictEqual(presetSuccess, true);
    assert.strictEqual(tab.customViewport, undefined, 'customViewport must be cleared on preset selection');
    assert.strictEqual(tab.state.devicePresetId, 'desktop-laptop');
    // One broadcast from the custom viewport set + one from the preset switch.
    assert.strictEqual(host.broadcastCount, 2, 'Device preset switches must broadcast so the toolbar stays truthful');
  });

  it('rejects invalid viewport dimensions', async () => {
    const host = createTestHost();
    const tab = createTestTabRecord('tab-1');
    host.tabs.set('tab-1', tab);

    assert.strictEqual(await host.setViewportSize({ width: 0, height: 667 }), false);
    assert.strictEqual(await host.setViewportSize({ width: -100, height: -200 }), false);
    assert.strictEqual(host.broadcastCount, 0, 'Rejected dimensions must not announce a state change');
  });

  it('keeps the tab view background opaque white for every device preset', () => {
    const host = createTestHost();
    const tab = createTestTabRecord('tab-1');
    host.tabs.set('tab-1', tab);

    // Rounded presets used to clear the view (`#00000000`) so a device chassis
    // could show through the corners. That punch-through is gone: clipping only
    // removes leftover document CSS, and single-tab mode hides the chassis.
    // A transparent view then shows frameBackdropView `#060910` through any
    // page that leaves html/body unpainted. Guest canvas must stay UA white.
    host.setDevicePreset('tab-1', 'phone-iphone16promax');
    assert.strictEqual(tab.backgroundColors[tab.backgroundColors.length - 1], '#ffffff', 'A rounded preset must keep the opaque UA canvas');
    host.setDevicePreset('tab-1', 'laptop-macbook13');
    assert.strictEqual(tab.backgroundColors[tab.backgroundColors.length - 1], '#ffffff', 'A flat preset following a rounded one must keep the opaque view background');
    host.setDevicePreset('tab-1', 'xiaomi-14');
    assert.strictEqual(tab.backgroundColors[tab.backgroundColors.length - 1], '#ffffff', 'xiaomi-14 (the reported leak preset) must keep the opaque UA canvas');

    for (const preset of DEVICE_PRESETS) {
      host.setDevicePreset('tab-1', preset.id);
      assert.strictEqual(tab.backgroundColors[tab.backgroundColors.length - 1], '#ffffff', `Preset ${preset.id} left the guest canvas transparent`);
    }
  });
  it('applies device emulation to an explicit background tab without switching active tab', async () => {
    const host = createTestHost();
    const activeTab = createTestTabRecord('tab-active');
    const backgroundTab = createTestTabRecord('tab-bg');
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.activeTabId = 'tab-active';

    const success = await host.setViewportSize({ width: 375, height: 812, mobile: true, tabId: 'tab-bg' });
    assert.strictEqual(success, true);
    assert.strictEqual(host.activeTabId, 'tab-active', 'Active tab must not be altered');
    assert.deepStrictEqual(backgroundTab.customViewport, {
      width: 375,
      height: 812,
      mobile: true,
      deviceScaleFactor: 2,
    });
    assert.strictEqual(backgroundTab.state.devicePresetId, 'custom-375x812');
    await flushCdp();
    const metricsCall = backgroundTab.cdpCalls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride');
    assert.ok(metricsCall, 'The background tab must receive the CDP metrics override');
    assert.strictEqual(metricsCall?.params.mobile, true);
    assert.strictEqual(metricsCall?.params.width, 375);
    assert.strictEqual(metricsCall?.params.height, 812);
    assert.strictEqual(host.broadcastCount, 1, 'Background-tab viewport changes must broadcast too');
  });
  it('BrowserControlPort.setViewport delegates reload to host.setViewportSize without calling host.reloadAndWait twice', async () => {
    let reloadAndWaitCalls = 0;
    let reloadCalls = 0;
    let setViewportCalls = 0;
    let capturedOptions: unknown = null;
    const mockHost: BrowserHostPort = {
      navigate: () => true,
      reload: () => { reloadCalls++; return true; },
      reloadAndWait: async () => { reloadAndWaitCalls++; return true; },
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => ({ innerWidth: 390, innerHeight: 844 }),
      setViewportSize: async (opts) => {
        setViewportCalls++;
        capturedOptions = opts;
        return true;
      },
    };
    const port = new BrowserControlPort(mockHost);
    const res = await port.setViewport({ width: 390, height: 844, reload: true, tabId: 'tab-1' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.reloaded, true);
    assert.strictEqual(setViewportCalls, 1);
    assert.strictEqual((capturedOptions as any)?.reload, true);
    assert.strictEqual(reloadAndWaitCalls, 0, 'Must NOT trigger secondary redundant host.reloadAndWait');
    assert.strictEqual(reloadCalls, 0, 'Must NOT trigger secondary redundant host.reload');
  });

  it('BrowserControlPort.setViewport rejects when structured host reports reloaded: false', async () => {
    const mockHost: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => ({ innerWidth: 390, innerHeight: 844 }),
      setViewportSize: async () => ({ success: true, reloaded: false }),
    };
    const port = new BrowserControlPort(mockHost);
    await assert.rejects(
      () => port.setViewport({ width: 390, height: 844, reload: true, tabId: 'tab-1' }),
      /Failed to reload tab tab-1 after viewport resize/
    );
  });

  it('BrowserControlPort.setViewport rejects when structured host omits reloaded on reload: true', async () => {
    const mockHost: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => ({ innerWidth: 390, innerHeight: 844 }),
      setViewportSize: async () => ({ success: true }), // reloaded omitted!
    };
    const port = new BrowserControlPort(mockHost);
    await assert.rejects(
      () => port.setViewport({ width: 390, height: 844, reload: true, tabId: 'tab-1' }),
      /Failed to reload tab tab-1 after viewport resize/
    );
  });

  it('BrowserControlPort.setViewport accepts when structured host reports reloaded: true', async () => {
    const mockHost: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => ({ innerWidth: 390, innerHeight: 844 }),
      setViewportSize: async () => ({ success: true, reloaded: true }),
    };
    const port = new BrowserControlPort(mockHost);
    const res = await port.setViewport({ width: 390, height: 844, reload: true, tabId: 'tab-1' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.reloaded, true);
  });

  it('set_viewport confirms successfully on mobile emulation when page content horizontally overflows the viewport', async () => {
    const mockHost: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => null,
      readRenderSurface: async () => ({
        vw: 578,
        vh: 1251,
        layoutWidth: 390,
        layoutHeight: 844,
        visualViewportWidth: 390,
        visualViewportHeight: 844,
        screenWidth: 390,
        screenHeight: 844,
        dpr: 3,
        scrollX: 0,
        scrollY: 0,
        docH: 2500,
        readyState: 'complete',
        hidden: false,
      }),
      setViewportSize: async () => ({ success: true }),
    };
    const port = new BrowserControlPort(mockHost);
    const res = await port.setViewport({ width: 390, height: 844, mobile: true, tabId: 'tab-1' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.verified, true);
    assert.strictEqual(res.observedWidth, 390);
    assert.strictEqual(res.observedHeight, 844);
    assert.strictEqual(res.layoutOverflowWidth, 578);
    assert.strictEqual(res.layoutOverflowHeight, 1251);

    type PortWithGeometry = {
      verifiedTabGeometry: Map<string, { width: number; height: number; mobile?: boolean }>;
    };
    const portWithGeometry: PortWithGeometry = port as unknown as PortWithGeometry;
    const internalGeometry = portWithGeometry.verifiedTabGeometry;
    assert.deepStrictEqual(internalGeometry.get('tab-1'), { width: 390, height: 844, mobile: true });

    const mockHostScreenOnly: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => null,
      readRenderSurface: async () => ({
        vw: 578,
        vh: 1251,
        screenWidth: 390,
        screenHeight: 844,
        dpr: 3,
        scrollX: 0,
        scrollY: 0,
        docH: 2500,
        readyState: 'complete',
        hidden: false,
      }),
      setViewportSize: async () => ({ success: true }),
    };
    const portScreenOnly = new BrowserControlPort(mockHostScreenOnly);
    const resScreen = await portScreenOnly.setViewport({ width: 390, height: 844, mobile: true, tabId: 'tab-1' });
    assert.strictEqual(resScreen.success, true);
    assert.strictEqual(resScreen.verified, true);
    assert.strictEqual(resScreen.observedWidth, 390);
    assert.strictEqual(resScreen.observedHeight, 844);
  });

  it('set_viewport continues to reject with VIEWPORT_NOT_APPLIED when surface is unmeasurable or screen metrics do not match request', async () => {
    const mockMismatchedMobile: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => null,
      readRenderSurface: async () => ({
        vw: 578,
        vh: 1251,
        visualViewportWidth: 1024,
        visualViewportHeight: 768,
        screenWidth: 1024,
        screenHeight: 768,
        dpr: 1,
        scrollX: 0,
        scrollY: 0,
        docH: 2500,
        readyState: 'complete',
        hidden: false,
      }),
      setViewportSize: async () => ({ success: true }),
    };
    const portMismatched = new BrowserControlPort(mockMismatchedMobile);
    await assert.rejects(
      () => portMismatched.setViewport({ width: 390, height: 844, mobile: true, tabId: 'tab-1' }),
      (err: unknown) => {
        assert.ok(err instanceof CapabilityError);
        assert.strictEqual(err.code, 'VIEWPORT_NOT_APPLIED');
        assert.strictEqual(err.details?.cause, 'geometry-mismatch');
        return true;
      }
    );

    const mockZeroSurface: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => null,
      readRenderSurface: async () => ({
        vw: 0,
        vh: 0,
        visualViewportWidth: 390,
        visualViewportHeight: 844,
        screenWidth: 390,
        screenHeight: 844,
        dpr: 1,
        scrollX: 0,
        scrollY: 0,
        docH: 0,
        readyState: 'complete',
        hidden: false,
      }),
      setViewportSize: async () => ({ success: true }),
    };
    const portZero = new BrowserControlPort(mockZeroSurface);
    await assert.rejects(
      () => portZero.setViewport({ width: 390, height: 844, mobile: true, tabId: 'tab-1' }),
      (err: unknown) => {
        assert.ok(err instanceof CapabilityError);
        assert.strictEqual(err.code, 'VIEWPORT_NOT_APPLIED');
        assert.strictEqual(err.details?.cause, 'zero-viewport');
        return true;
      }
    );

    const mockDesktopMismatched: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => null,
      readRenderSurface: async () => ({
        vw: 1920,
        vh: 1080,
        visualViewportWidth: 1440,
        visualViewportHeight: 900,
        screenWidth: 1440,
        screenHeight: 900,
        dpr: 1,
        scrollX: 0,
        scrollY: 0,
        docH: 1080,
        readyState: 'complete',
        hidden: false,
      }),
      setViewportSize: async () => ({ success: true }),
    };
    const portDesktop = new BrowserControlPort(mockDesktopMismatched);
    await assert.rejects(
      () => portDesktop.setViewport({ width: 1440, height: 900, mobile: false, tabId: 'tab-1' }),
      (err: unknown) => {
        assert.ok(err instanceof CapabilityError);
        assert.strictEqual(err.code, 'VIEWPORT_NOT_APPLIED');
        assert.strictEqual(err.details?.cause, 'geometry-mismatch');
        return true;
      }
    );
  });

  it('rejects failed viewport reloads as stale targets and propagates reload exceptions', async () => {
    const host = createTestHost();
    const tab = createTestTabRecord('tab-1');
    host.tabs.set('tab-1', tab);

    let reloadAttempts = 0;
    (host as any).reloadAndWait = async () => {
      reloadAttempts++;
      return false;
    };

    await assert.rejects(
      () => host.setViewportSize({ width: 390, height: 844, reload: true, tabId: 'tab-1' }),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'TARGET_STALE'
    );
    assert.strictEqual(reloadAttempts, 1, 'Must make exactly 1 reload attempt');

    // Now test that exceptions from reloadAndWait propagate without being swallowed
    let throwingAttempts = 0;
    (host as any).reloadAndWait = async () => {
      throwingAttempts++;
      throw new Error('CDP target detached during reloadAndWait');
    };

    await assert.rejects(
      () => host.setViewportSize({ width: 390, height: 844, reload: true, tabId: 'tab-1' }),
      /CDP target detached during reloadAndWait/
    );
    assert.strictEqual(throwingAttempts, 1, 'Must make exactly 1 reload attempt on throw');
  });
  it('registers and dispatches browser.get-matched-styles by selector and ref', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      resolveTabId: (id) => (id === 'tab-1' ? 'tab-1' : undefined),
      isTabAllowed: () => true,
      getDocumentGeneration: () => 1,
    });

    const receivedCalls: Array<{ selector?: string; ref?: string; tabId?: string }> = [];

    const mockHost: BrowserHostPort = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => 'data:image/png;base64,mock',
      getTabList: () => [{ id: 'tab-1' }],
      evalJs: async () => null,
      getMatchedStylesForNode: async (params) => {
        receivedCalls.push(params);
        return {
          matchedCSSRules: [
            {
              rule: {
                selectorList: { selectors: [{ text: params.selector || '.product-card' }] },
                style: { cssProperties: [{ name: 'margin-top', value: '24px' }] },
                styleSheetId: 'mock-stylesheet-1',
              },
            },
          ],
        };
      },
    };

    const port = new BrowserControlPort(mockHost);
    registerBrowserCapabilities(catalogue, port);

    assert.ok(catalogue.get('browser.get-matched-styles'));
    assert.ok(catalogue.get('anti.inspect.cdp_matched_styles'));

    const target: BrowserTarget = {
      tabId: 'tab-1',
      browserEpoch: 1,
      documentGeneration: 1,
      runtimeId: lease.runtimeId,
      projectId,
      workspaceId,
    };

    // Test 1: Query by selector
    const selectorRes = await catalogue.dispatch(
      'browser.get-matched-styles',
      { selector: '.product-card', tabId: 'tab-1' },
      { lease, leaseToken: lease.token, projectId, workspaceId, browserTarget: target }
    );

    assert.ok(isCdpMatchedStylesPayload(selectorRes));
    const firstRule = selectorRes.matchedCSSRules?.[0];
    assert.ok(firstRule);
    assert.deepStrictEqual(firstRule.rule.style.cssProperties[0], {
      name: 'margin-top',
      value: '24px',
    });
    assert.strictEqual(receivedCalls[0]?.selector, '.product-card');

    // Test 2: Query by ref
    const refRes = await catalogue.dispatch(
      'browser.get-matched-styles',
      { ref: '@e42', tabId: 'tab-1' },
      { lease, leaseToken: lease.token, projectId, workspaceId, browserTarget: target }
    );

    assert.ok(isCdpMatchedStylesPayload(refRes));
    assert.strictEqual(receivedCalls[1]?.ref, '@e42');
  });

  it('exercises TabDevToolsHost.getMatchedStylesForNode with descriptor and CDP command trace', async () => {
    const sentCdpCommands: Array<{ method: string; params: Record<string, unknown> }> = [];

    const host = Object.create(TabDevToolsHost.prototype) as {
      sendCdpCommand: (wc: unknown, method: string, params?: Record<string, unknown>) => Promise<unknown>;
      getOrCreateIsolatedWorldContext: (wc: unknown) => Promise<number | undefined>;
      getMatchedStylesForNode: typeof TabDevToolsHost.prototype.getMatchedStylesForNode;
      stylesheetUrls: Map<number, Map<string, string>>;
    };

    host.getOrCreateIsolatedWorldContext = async () => 1004;
    host.stylesheetUrls = new Map();

    host.sendCdpCommand = async (_wc, method, params = {}) => {
      sentCdpCommands.push({ method, params });
      if (method === 'DOM.enable' || method === 'CSS.enable') {
        return {};
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            objectId: 'remote-object-element-101',
            subtype: 'node',
          },
        };
      }
      if (method === 'DOM.requestNode') {
        assert.strictEqual(params.objectId, 'remote-object-element-101');
        return { nodeId: 42 };
      }
      if (method === 'CSS.getMatchedStylesForNode') {
        assert.strictEqual(params.nodeId, 42);
        return {
          matchedCSSRules: [
            {
              rule: {
                selectorList: { selectors: [{ text: '.product-card' }] },
                style: { cssProperties: [{ name: 'margin-top', value: '24px' }] },
                styleSheetId: 'mock-sheet-1',
              },
            },
          ],
        };
      }
      return {};
    };

    const mockWc = {
      isDestroyed: () => false,
    };

    const testDescriptor: SemanticElementDescriptor = {
      ref: '@e1',
      refIndex: 1,
      documentUrl: 'https://store.example.com',
      nonce: 'nonce-1',
      sequence: 1,
      label: 'Product Card',
      role: 'article',
      rect: { x: 0, y: 0, width: 300, height: 400, centerX: 150, centerY: 200 },
      fingerprint: { tag: 'div', classHint: 'product-card' },
      path: [
        { kind: 'dom', index: 0, tag: 'body' },
        { kind: 'dom', index: 1, tag: 'div' },
      ],
    };

    const result = await host.getMatchedStylesForNode(mockWc as unknown as Electron.WebContents, { descriptor: testDescriptor });

    assert.ok(isCdpMatchedStylesPayload(result));
    const firstRule = result.matchedCSSRules?.[0];
    assert.ok(firstRule);
    assert.strictEqual(firstRule.rule.style.cssProperties[0]?.name, 'margin-top');

    // Verify complete CDP command trace
    const methods = sentCdpCommands.map((c) => c.method);
    assert.deepStrictEqual(methods, [
      'DOM.enable',
      'CSS.enable',
      'Runtime.evaluate',
      'DOM.requestNode',
      'CSS.getMatchedStylesForNode',
    ]);

    // Verify that Runtime.evaluate ran in isolated context 1004 and inspected desc.path
    const evalCall = sentCdpCommands.find((c) => c.method === 'Runtime.evaluate');
    assert.strictEqual(evalCall?.params.contextId, 1004);
    assert.strictEqual(evalCall?.params.returnByValue, false);
    assert.ok(typeof evalCall?.params.expression === 'string' && evalCall.params.expression.includes('resolveTraversalPath(desc.path)'));
  });

  it('refuses a background viewport when the window cannot name a content box, and applies it when the window can', async () => {
    const host = createTestHost();
    const shell = host.shell;
    host.activeTabId = 'tab-1';
    const backgroundTab = createTestTabRecord('tab-bg');
    host.tabs.set('tab-bg', backgroundTab);

    const TOOLBAR_HEIGHT = 68;
    host.getToolbarHeight = () => TOOLBAR_HEIGHT;

    // A refused request must leave no geometry behind, so the view records every box it is
    // given and the emulation records the box it is handed.
    const appliedBounds: Array<{ x: number; y: number; width: number; height: number }> = [];
    const backgroundCdpCalls: CdpEmulationCall[] = [];
    backgroundTab.view = {
      webContents: {
        id: nextWebContentsId++,
        isDestroyed: () => false,
        getURL: () => 'https://example.test/bg',
        setZoomFactor: (_factor: number) => {},
        insertCSS: async (_css: string) => '',
        on: () => {},
        debugger: {
          isAttached: () => true,
          attach: () => {},
          once: () => {},
          on: () => {},
          sendCommand: async (method: string, params: Record<string, unknown>) => {
            backgroundCdpCalls.push({ method, params });
          },
        },
      },
      setBounds: (rect: { x: number; y: number; width: number; height: number }) => {
        appliedBounds.push({ ...rect });
      },
      setBackgroundColor: (_color: string) => {},
    } as unknown as NativeTabRecord['view'];

    const emulationBoxes: Array<{ width: number; height: number; toolbarHeight: number }> = [];
    // applyTabDeviceEmulation is private, so the prototype is reached through a named
    // alias: the box it is handed is the only place the fabricated default ever showed.
    const prototypeWithEmulation = NativeTabHost.prototype as unknown as {
      applyTabDeviceEmulation: (tab: NativeTabRecord, availableWidth: number, availableHeight: number, toolbarHeight: number) => void;
    };
    host.applyTabDeviceEmulation = (tabRecord, availableWidth, availableHeight, toolbarHeight) => {
      emulationBoxes.push({ width: availableWidth, height: availableHeight, toolbarHeight });
      prototypeWithEmulation.applyTabDeviceEmulation.call(host, tabRecord, availableWidth, availableHeight, toolbarHeight);
    };

    const unusableWindows: Array<{ label: string; window: TestWindowShape | undefined }> = [
      { label: 'no window at all', window: undefined },
      { label: 'destroyed window', window: { isDestroyed: () => true, getContentBounds: () => ({ ...WINDOW_CONTENT_BOX }) } },
      { label: 'minimized window reporting 0x0', window: { isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }) } },
      { label: 'window shorter than its toolbar', window: { isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: WINDOW_CONTENT_BOX.width, height: TOOLBAR_HEIGHT - 10 }) } },
    ];

    for (const unusable of unusableWindows) {
      shell.window = unusable.window as unknown as ShellDoubleWindow;
      await assert.rejects(
        () => host.setViewportSize({ width: 390, height: 844, tabId: 'tab-bg' }),
        (error: unknown) => {
          assert.ok(error instanceof CapabilityError, `${unusable.label}: the refusal must be typed`);
          assert.strictEqual(error.code, 'VIEWPORT_NOT_APPLIED', `${unusable.label}: the requested viewport was not applied`);
          assert.deepStrictEqual(error.details, {
            tabId: 'tab-bg',
            expectedWidth: 390,
            expectedHeight: 844,
            operation: 'setViewport',
            cause: 'window-unmeasurable',
            // The refusal names the one call that presents the window, so a caller reading
            // details does not have to translate a prose hint into a request.
            remedy: { tool: 'anti.browser.tabs.activate', args: { tabId: 'tab-bg', restoreWindow: true }, then: 'retry anti.browser.set_viewport' },
          });
          return true;
        }
      );
    }
    assert.deepStrictEqual(emulationBoxes, [], 'No emulation may be laid out against a box the window never named');
    assert.deepStrictEqual(appliedBounds, [], 'A refused viewport must leave no geometry behind');
    assert.strictEqual(host.broadcastCount, 0, 'A refused viewport must not be announced as applied');

    // The same call with a window that can name its box applies the requested viewport,
    // laid out in that measured box instead of the 1440x900 default.
    shell.window = { isDestroyed: () => false, getContentBounds: () => ({ ...WINDOW_CONTENT_BOX }) } as unknown as ShellDoubleWindow;
    assert.strictEqual(await host.setViewportSize({ width: 411, height: 866, mobile: true, tabId: 'tab-bg' }), true);
    assert.deepStrictEqual(
      emulationBoxes,
      [{ width: WINDOW_CONTENT_BOX.width, height: WINDOW_CONTENT_BOX.height - TOOLBAR_HEIGHT, toolbarHeight: TOOLBAR_HEIGHT }],
      'The emulation box must be the box the window actually gives the tab'
    );
    assert.deepStrictEqual(backgroundTab.customViewport, { width: 411, height: 866, mobile: true, deviceScaleFactor: 2 });
    await flushCdp();
    const appliedMetrics = backgroundCdpCalls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride');
    assert.deepStrictEqual(
      { width: appliedMetrics?.params.width, height: appliedMetrics?.params.height },
      { width: 411, height: 866 },
      'The requested viewport is what the tab emulates'
    );
    assert.deepStrictEqual(
      appliedBounds,
      [{ x: Math.floor((WINDOW_CONTENT_BOX.width - 411) / 2), y: TOOLBAR_HEIGHT, width: 411, height: 866 }],
      'A background tab renders exactly at the requested viewport, inside the measured box'
    );
    assert.strictEqual(host.broadcastCount, 1, 'An applied background viewport must broadcast');
  });
});

describe('Render-surface probe geometry', () => {
  // One tab, one reading: window 1440x900 with a 15px classic scrollbar, so the layout
  // content box is 1425 while the capture raster covers the full 1440 CSS viewport.
  const rasterAlignedRendererReading = {
    vw: 1440,
    vh: 900,
    layoutWidth: 1425,
    layoutHeight: 900,
    windowWidth: 1440,
    windowHeight: 900,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
    docH: 5422,
    readyState: 'complete',
    hidden: false,
  };

  const makeProbeHost = (
    rendererValue: Record<string, unknown>,
    options: { activeTabId?: string; view?: unknown; mobileView?: unknown; runWithAttachedTabView?: unknown } = {}
  ): { host: any; methods: string[]; attachCalls: Array<{ view: unknown; isMobile?: boolean }> } => {
    const methods: string[] = [];
    const attachCalls: Array<{ view: unknown; isMobile?: boolean }> = [];
    const host = Object.create(TabDevToolsHost.prototype) as any;
    host.ctx = {
      getActiveTabId: () => options.activeTabId ?? 'tab-emulated',
      getTabRecord: (id: string) =>
        id === 'tab-emulated'
          ? {
              id,
              focusedPane: 'desktop',
              view: options.view ?? { id: 'view-emulated' },
              mobileView: options.mobileView,
              state: { id },
            }
          : undefined,
      getTabWebContents: () => ({ isDestroyed: () => false }),
      ...(options.runWithAttachedTabView !== undefined ? { runWithAttachedTabView: options.runWithAttachedTabView } : {}),
    };
    host.sendCdpCommand = async (_wc: unknown, method: string) => {
      methods.push(method);
      return { result: { value: rendererValue } };
    };
    host.ctx.runWithAttachedTabView =
      options.runWithAttachedTabView ??
      (async (view: unknown, action: () => Promise<unknown>, isMobile?: boolean) => {
        attachCalls.push({ view, isMobile });
        return await action();
      });
    return { host, methods, attachCalls };
  };

  it('reports the viewport a capture rasterizes, with the scrollbar-excluded box as a diagnostic', async () => {
    const { host, methods } = makeProbeHost(rasterAlignedRendererReading);

    const surface = await host.readRenderSurface('tab-emulated');

    assert.strictEqual(surface.vw, 1440, 'The full CSS viewport is what the raster covers');
    assert.strictEqual(surface.vh, 900);
    assert.strictEqual(surface.layoutWidth, 1425, 'The content box stays available as a diagnostic');
    assert.strictEqual(surface.layoutHeight, 900);
    assert.strictEqual(surface.docH, 5422, 'Document height still comes from the renderer');
    assert.strictEqual(surface.readyState, 'complete');
    assert.deepStrictEqual(methods, ['Runtime.evaluate'], 'The probe reads the tab it is measuring, nothing else');
  });

  it('reports no viewport for a document that is not laid out instead of promoting its widget box', async () => {
    const { host, attachCalls } = makeProbeHost({ ...rasterAlignedRendererReading, vw: 0, vh: 0, layoutWidth: 0, layoutHeight: 0 });

    const surface = await host.readRenderSurface('tab-emulated');

    assert.strictEqual(surface.vw, 0, 'A view with no compositor surface must not report a viewport');
    assert.strictEqual(surface.vh, 0);
    assert.strictEqual(attachCalls.length, 0, 'The active target is read where it is, without an extra attach');
  });

  it('measures a background target inside a temporary in-place attach of its own view', async () => {
    const backgroundView = { id: 'view-background' };
    const { host, attachCalls } = makeProbeHost(rasterAlignedRendererReading, {
      activeTabId: 'tab-active',
      view: backgroundView,
    });

    const surface = await host.readRenderSurface('tab-emulated');

    assert.strictEqual(surface.vw, 1440);
    assert.strictEqual(attachCalls.length, 1);
    assert.strictEqual(attachCalls[0]?.view, backgroundView);
    assert.strictEqual(attachCalls[0]?.isMobile, false);
  });

});

describe('Attach-for-capture pane layout', () => {
  interface PaneBounds {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface RecordingPaneView {
    webContents: {
      isDestroyed: () => boolean;
      setZoomFactor: (factor: number) => void;
    };
    setBounds: (rect: PaneBounds) => void;
    getBounds: () => PaneBounds;
    setBackgroundColor: (color: string) => void;
  }

  interface AttachHostShape {
    tabs: Map<string, NativeTabRecord>;
    activeTabId: string;
    defaultUserAgent: string;
    shell: ShellDouble;
    tabByWebContents: WeakMap<object, { tabId: string; tab: NativeTabRecord }>;
    getToolbarHeight: () => number;
    applyDeviceCornerClipping: (wc: unknown, radius: number) => void;
    applyCdpTouchEmulation: (wc: unknown, enabled: boolean) => Promise<void>;
    setSafeUserAgent: (wc: unknown, ua: string) => void;
    runWithAttachedTabView: <T>(view: unknown, action: () => Promise<T>, isMobile?: boolean) => Promise<T>;
    isTabViewAttached: (view: unknown) => boolean;
  }

  // Deliberately not the 1200x800 the capture path used to invent, so a pane box
  // derived from the real window can never be mistaken for the fabricated one.
  const WINDOW_BOUNDS: PaneBounds = { x: 0, y: 0, width: 1366, height: 768 };
  const TOOLBAR_HEIGHT = 90;
  const SIDEBAR_WIDTH = 380;

  function createRecordingPaneView(initialBounds: PaneBounds): {
    view: RecordingPaneView;
    setBoundsCalls: PaneBounds[];
    currentBounds: () => PaneBounds;
  } {
    const state = { bounds: { ...initialBounds } };
    const setBoundsCalls: PaneBounds[] = [];
    const view: RecordingPaneView = {
      webContents: {
        isDestroyed: () => false,
        setZoomFactor: (_factor: number) => {},
      },
      setBounds: (rect: PaneBounds) => {
        setBoundsCalls.push({ ...rect });
        state.bounds = { ...rect };
      },
      getBounds: () => ({ ...state.bounds }),
      setBackgroundColor: (_color: string) => {},
    };
    return { view, setBoundsCalls, currentBounds: () => view.getBounds() };
  }

  function createAttachHost(params: {
    tab: NativeTabRecord;
    view: RecordingPaneView;
    preAttached: boolean;
    sidebarOpen: boolean;
  }): AttachHostShape {
    const host = Object.create(NativeTabHost.prototype) as AttachHostShape;
    const children: unknown[] = params.preAttached ? [params.view] : [];
    host.tabs = new Map([[params.tab.state.id, params.tab]]);
    // Only the tab the user is looking at keeps its view in the window, so the
    // pre-attached case is the visible tab and the capture target is background.
    host.activeTabId = params.preAttached ? params.tab.state.id : 'tab-other';
    host.defaultUserAgent = 'MockDesktopUA';
    const shell = createShellDouble({
      isSidebarOpen: params.sidebarOpen,
      sidebarWidth: SIDEBAR_WIDTH,
      contentBounds: WINDOW_BOUNDS,
      window: {
        isDestroyed: () => false,
        getBounds: () => ({ ...WINDOW_BOUNDS }),
        getContentBounds: () => ({ ...WINDOW_BOUNDS }),
        contentView: {
          children,
          addChildView: (view: unknown, index?: number) => {
            children.splice(typeof index === 'number' ? index : children.length, 0, view);
          },
          removeChildView: (view: unknown) => {
            const at = children.indexOf(view);
            if (at >= 0) children.splice(at, 1);
          },
        },
        on: () => {},
        removeListener: () => {},
      },
    }) as unknown as ShellDouble;
    host.shell = shell;
    host.tabByWebContents = new WeakMap<object, { tabId: string; tab: NativeTabRecord }>([
      [params.view.webContents, { tabId: params.tab.state.id, tab: params.tab }],
    ]);
    host.getToolbarHeight = () => TOOLBAR_HEIGHT;
    host.applyDeviceCornerClipping = (_wc: unknown, _radius: number) => {};
    host.applyCdpTouchEmulation = (_wc: unknown, _enabled: boolean) => Promise.resolve();
    host.setSafeUserAgent = (_wc: unknown, _ua: string) => {};
    return host;
  }

  it('lays a helper-attached pane out with the window geometry and leaves an already-presented view untouched', async () => {
    const layoutCases = [
      { label: 'sidebar closed', sidebarOpen: false, paneWidth: WINDOW_BOUNDS.width },
      { label: 'sidebar open', sidebarOpen: true, paneWidth: WINDOW_BOUNDS.width - SIDEBAR_WIDTH },
    ];

    for (const layoutCase of layoutCases) {
      const tab = createTestTabRecord('tab-bg');
      // A view that was never presented has no size at all — the case the helper exists for.
      const pane = createRecordingPaneView({ x: 0, y: 0, width: 0, height: 0 });
      tab.view = pane.view as unknown as NativeTabRecord['view'];
      const host = createAttachHost({ tab, view: pane.view, preAttached: false, sidebarOpen: layoutCase.sidebarOpen });
      const expectedBox: PaneBounds = {
        x: 0,
        y: TOOLBAR_HEIGHT,
        width: layoutCase.paneWidth,
        height: WINDOW_BOUNDS.height - TOOLBAR_HEIGHT,
      };

      let attachedDuringAction = false;
      let boundsDuringAction: PaneBounds | undefined;
      const result = await host.runWithAttachedTabView(pane.view, async () => {
        attachedDuringAction = host.isTabViewAttached(pane.view);
        boundsDuringAction = pane.currentBounds();
        return 'ok';
      });

      assert.strictEqual(result, 'ok');
      assert.strictEqual(attachedDuringAction, true, `${layoutCase.label}: the action must run with the pane on screen`);
      assert.deepStrictEqual(boundsDuringAction, expectedBox, `${layoutCase.label}: the pane must be measurable before the action runs`);
      assert.deepStrictEqual(pane.setBoundsCalls, [expectedBox], `${layoutCase.label}: the pane box must be the window's own geometry`);
    }

    // The visible tab's own view is already presenting; a capture of it must not relayout it.
    const presentedTab = createTestTabRecord('tab-visible');
    const presentedBox: PaneBounds = {
      x: 0,
      y: TOOLBAR_HEIGHT,
      width: WINDOW_BOUNDS.width - SIDEBAR_WIDTH,
      height: WINDOW_BOUNDS.height - TOOLBAR_HEIGHT,
    };
    const presentedPane = createRecordingPaneView(presentedBox);
    presentedTab.view = presentedPane.view as unknown as NativeTabRecord['view'];
    const attachedHost = createAttachHost({ tab: presentedTab, view: presentedPane.view, preAttached: true, sidebarOpen: true });
    const childrenBefore = [...attachedHost.shell.window.contentView.children];

    const attachedResult = await attachedHost.runWithAttachedTabView(presentedPane.view, async () => 'ok');

    assert.strictEqual(attachedResult, 'ok');
    assert.deepStrictEqual(presentedPane.setBoundsCalls, [], 'An already-presented view must not be laid out again');
    assert.deepStrictEqual(presentedPane.currentBounds(), presentedBox, 'The presented box must survive the capture unchanged');
    assert.deepStrictEqual(attachedHost.shell.window.contentView.children, childrenBefore, 'A view the helper did not attach must not be detached either');
  });
});

describe('Responsive sweep surface', () => {
  interface BreakpointReading {
    name: string;
    width: number;
    height: number;
    mobile: boolean;
    clientWidth?: number;
    scrollWidth?: number;
    documentOverflowX?: boolean;
    hasHorizontalOverflow?: boolean;
  }

  interface EmulatedBox {
    width: number;
    height: number;
  }

  interface EmulationCall {
    width: number;
    height: number;
    attached: boolean;
  }

  interface SweepWebContents {
    id: number;
    isDestroyed: () => boolean;
    getURL: () => string;
    setZoomFactor: (factor: number) => void;
    insertCSS: (css: string) => Promise<string>;
    invalidate: () => void;
    on: () => void;
    debugger: {
      isAttached: () => boolean;
      attach: () => void;
      once: () => void;
      on: () => void;
      sendCommand: (method: string, params: Record<string, unknown>) => Promise<void>;
    };
    executeJavaScript: (script: string) => Promise<Record<string, unknown> | unknown[]>;
  }

  interface SweepView {
    webContents: SweepWebContents;
    setBounds: (rect: { x: number; y: number; width: number; height: number }) => void;
    setBackgroundColor: (color: string) => void;
  }

  interface SweepHost {
    tabs: Map<string, NativeTabRecord>;
    activeTabId: string;
    pendingEmulationDeferrals: WeakMap<object, unknown>;
    defaultUserAgent: string;
    shell: ShellDouble;
    tabByWebContents: WeakMap<object, { tabId: string; tab: NativeTabRecord }>;
    getToolbarHeight: () => number;
    applyDeviceCornerClipping: (wc: unknown, radius: number) => void;
    applyCdpTouchEmulation: (wc: unknown, enabled: boolean) => Promise<void>;
    setSafeUserAgent: (wc: unknown, ua: string) => void;
    updateLayout: () => void;
    broadcastState: () => void;
    runResponsiveCheck: (params?: { tabId?: string; selector?: string; perWidthScript?: string }) => Promise<Record<string, unknown>>;
  }

  interface SweepHarness {
    host: SweepHost;
    view: SweepView;
    activeView: SweepView;
    emulationCalls: EmulationCall[];
    attachedDuringReadings: boolean[];
    children: () => unknown[];
    childrenDuringFirstReading: () => unknown[];
    liveEmulation: () => EmulatedBox | null;
    disableCount: () => number;
    updateLayoutCount: () => number;
    perWidthReads: number[];
    timeline: string[];
    culpritProbes: () => number;
  }

  // Deliberately not the 1440x900 the background viewport path once invented, so a box
  // derived from this window can never be mistaken for a fabricated default.
  const WINDOW_BOX = { x: 0, y: 0, width: 1280, height: 800 };
  const TOOLBAR_HEIGHT = 68;
  // A page a little wider than the narrowest breakpoint: it overflows 320 and fits every
  // viewport above it. A reading taken against a detached zero-width box reports overflow
  // at every width, so this page is what tells a real measurement from a refused one.
  const PAGE_CONTENT_WIDTH = 330;
  const BREAKPOINT_IDS = ['mobile-small', 'mobile-standard', 'tablet-portrait', 'tablet-landscape', 'desktop-laptop', 'desktop-fhd', 'desktop-qhd'];
  const BREAKPOINT_WIDTHS = [320, 375, 768, 1024, 1440, 1920, 2560];
  const PER_WIDTH_SCRIPT = 'per-width-probe';

  function createSweepHarness(options: { staleReadsPerEmulation?: number; ignoreFirstOverrideAt?: number[]; growthContentWidth?: number } = {}): SweepHarness {
    const growthContentWidth = options.growthContentWidth;
    const staleReadsPerEmulation = options.staleReadsPerEmulation ?? 0;
    const ignoreOnce = new Set(options.ignoreFirstOverrideAt ?? []);
    const children: unknown[] = [];
    const emulationCalls: EmulationCall[] = [];
    const attachedDuringReadings: boolean[] = [];
    let liveEmulation: EmulatedBox | null = null;
    // The box the document last laid out at: a reading taken before the override's
    // relayout lands still describes this one, which is what a real tab does.
    let laidOut: EmulatedBox = { width: WINDOW_BOX.width, height: WINDOW_BOX.height - TOOLBAR_HEIGHT };
    let staleReadsLeft = 0;
    let liveMobile = false;
    let culpritProbes = 0;
    let disableCount = 0;
    let updateLayoutCount = 0;
    let childrenDuringFirstReading: unknown[] = [];
    // The width the document had when each per-width script ran.
    const perWidthReads: number[] = [];
    const timeline: string[] = [];

    // The reading is the document's own answer, so the stub computes it the way the page
    // script does: against whatever emulation the tab actually carries at that moment.
    const view: SweepView = {
      webContents: {
        id: nextWebContentsId++,
        isDestroyed: () => false,
        getURL: () => 'https://example.test/sweep',
        setZoomFactor: (_factor: number) => {},
        insertCSS: async (_css: string) => '',
        invalidate: () => {},
        on: () => {},
        // The emulation the sweep applies now travels the DevTools agent: the stub
        // records the wire params and mirrors them into the layout the page probe
        // reads back, the same way the real override resizes the document's box.
        debugger: {
          isAttached: () => true,
          attach: () => {},
          once: () => {},
          on: () => {},
          sendCommand: async (method: string, params: Record<string, unknown>) => {
            if (method === 'Emulation.setDeviceMetricsOverride') {
              const box = { width: Number(params.width) || 0, height: Number(params.height) || 0 };
              emulationCalls.push({ width: box.width, height: box.height, attached: children.includes(view) });
              if (ignoreOnce.delete(box.width)) return;
              liveEmulation = box;
              liveMobile = params.mobile === true;
              staleReadsLeft = staleReadsPerEmulation;
            } else if (method === 'Runtime.evaluate') {
              timeline.push('settle');
            } else if (method === 'Emulation.clearDeviceMetricsOverride') {
              disableCount += 1;
              liveEmulation = null;
            }
          },
        },
        executeJavaScript: async (script: string) => {
          if (script.includes('getComputedStyle') && script.includes('hits')) {
            culpritProbes += 1;
            return [{ selector: 'div.col > h3.label', neededPx: 186, availablePx: 160 }];
          }
          if (script === PER_WIDTH_SCRIPT) {
            const widthSeen = liveEmulation?.width ?? 0;
            perWidthReads.push(widthSeen);
            timeline.push(`script:${widthSeen}`);
            return { measured: true, widthSeen, findings: [] };
          }
          const current = liveEmulation ?? { width: 0, height: 0 };
          const box = staleReadsLeft > 0 ? laidOut : current;
          if (staleReadsLeft > 0) staleReadsLeft -= 1;
          else laidOut = current;
          const clientWidth = box.width;
          const clientHeight = box.height;
          // Touch emulation grows the layout viewport to the widest content; the screen keeps
          // the emulated size and the document's client width stays at the asked-for width.
          const grown = growthContentWidth !== undefined && liveMobile && growthContentWidth > clientWidth + 1;
          const scrollWidth = grown ? growthContentWidth : Math.max(PAGE_CONTENT_WIDTH, clientWidth);
          const documentOverflowX = scrollWidth > clientWidth + 1;
          attachedDuringReadings.push(children.includes(view));
          timeline.push(`read:${box.width}`);
          if (attachedDuringReadings.length === 1) {
            childrenDuringFirstReading = [...children];
          }
          return {
            scrollWidth,
            clientWidth,
            scrollHeight: clientHeight,
            clientHeight,
            innerWidth: grown ? scrollWidth : clientWidth,
            screenWidth: clientWidth,
            documentOverflowX,
            hasHorizontalOverflow: documentOverflowX,
            targetOverflowX: false,
            target: null,
            hasViewportMeta: growthContentWidth !== undefined,
            viewportContent: growthContentWidth !== undefined ? 'width=device-width, initial-scale=1' : null,
          };
        },
      },
      setBounds: (_rect: { x: number; y: number; width: number; height: number }) => {},
      setBackgroundColor: (_color: string) => {},
    };

    const activeView: SweepView = {
      webContents: {
        id: nextWebContentsId++,
        isDestroyed: () => false,
        getURL: () => 'https://example.test/active',
        setZoomFactor: (_factor: number) => {},
        insertCSS: async (_css: string) => '',
        invalidate: () => {},
        on: () => {},
        debugger: {
          isAttached: () => true,
          attach: () => {},
          once: () => {},
          on: () => {},
          sendCommand: async () => {},
        },
        executeJavaScript: async (_script: string) => ({}),
      },
      setBounds: (_rect: { x: number; y: number; width: number; height: number }) => {},
      setBackgroundColor: (_color: string) => {},
    };

    // Only the tab the user is looking at keeps its view in the window; the sweep target
    // is a background tab and starts outside it.
    children.push(activeView);

    const host = Object.create(NativeTabHost.prototype) as unknown as SweepHost;
    host.tabs = new Map<string, NativeTabRecord>();
    host.pendingEmulationDeferrals = new WeakMap();
    host.activeTabId = 'tab-active';
    host.defaultUserAgent = 'MockDesktopUA';
    const shell = createShellDouble({
      isSidebarOpen: false,
      sidebarWidth: 0,
      contentBounds: WINDOW_BOX,
      window: {
        isDestroyed: () => false,
        getBounds: () => ({ ...WINDOW_BOX }),
        getContentBounds: () => ({ ...WINDOW_BOX }),
        contentView: {
          children,
          addChildView: (child: unknown, index?: number) => {
            children.splice(typeof index === 'number' ? index : children.length, 0, child);
          },
          removeChildView: (child: unknown) => {
            const at = children.indexOf(child);
            if (at >= 0) children.splice(at, 1);
          },
        },
        on: () => {},
        removeListener: () => {},
      },
    }) as unknown as ShellDouble;
    host.shell = shell;
    host.tabByWebContents = new WeakMap<object, { tabId: string; tab: NativeTabRecord }>();
    host.getToolbarHeight = () => TOOLBAR_HEIGHT;
    host.applyDeviceCornerClipping = (_wc: unknown, _radius: number) => {};
    host.applyCdpTouchEmulation = (_wc: unknown, _enabled: boolean) => Promise.resolve();
    host.setSafeUserAgent = (_wc: unknown, _ua: string) => {};
    host.updateLayout = () => {
      updateLayoutCount += 1;
    };
    host.broadcastState = () => {};

    return {
      host,
      view,
      activeView,
      emulationCalls,
      attachedDuringReadings,
      children: () => children,
      childrenDuringFirstReading: () => childrenDuringFirstReading,
      liveEmulation: () => liveEmulation,
      disableCount: () => disableCount,
      updateLayoutCount: () => updateLayoutCount,
      perWidthReads,
      timeline,
      culpritProbes: () => culpritProbes,
    };
  }

  it('measures every breakpoint of a background tab against the emulated width instead of a detached zero-width box', async () => {
    const harness = createSweepHarness();
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    const payload = await host.runResponsiveCheck({ tabId: 'tab-bg' });
    const readings = payload.breakpoints as Record<string, BreakpointReading>;

    assert.strictEqual(payload.ok, true);
    assert.deepStrictEqual(
      harness.emulationCalls.map((call) => call.width),
      BREAKPOINT_WIDTHS,
      'Every standard breakpoint must be emulated, in order'
    );
    assert.deepStrictEqual(
      harness.emulationCalls.map((call) => call.attached),
      BREAKPOINT_IDS.map(() => true),
      'An emulation applied to a view with no surface measures nothing but the refusal'
    );

    for (let index = 0; index < BREAKPOINT_IDS.length; index += 1) {
      const id = BREAKPOINT_IDS[index]!;
      const width = BREAKPOINT_WIDTHS[index]!;
      const reading = readings[id];
      assert.ok(reading, `${id} must report a reading`);
      assert.strictEqual(reading.clientWidth, width, `${id}: the document must lay out at the emulated width`);
      assert.strictEqual(
        reading.scrollWidth,
        Math.max(PAGE_CONTENT_WIDTH, width),
        `${id}: the document must be measured against the emulated viewport`
      );
      assert.strictEqual(reading.width, width, `${id}: the reported breakpoint is the one that was probed`);
    }

    // The page overflows the narrowest breakpoint alone; a detached zero-width box would
    // report this document as overflowing every width.
    assert.strictEqual(readings['mobile-small']?.hasHorizontalOverflow, true, 'A page wider than 320px must overflow it');
    for (const id of BREAKPOINT_IDS.slice(1)) {
      assert.strictEqual(readings[id]?.hasHorizontalOverflow, false, `${id}: a page that fits must not be reported as overflowing`);
    }
    assert.strictEqual(readings['mobile-small']?.documentOverflowX, true, 'documentOverflowX stays the document-level signal it always was');

    // The sweep borrows the window for a real surface, never for the user's attention.
    assert.deepStrictEqual(harness.attachedDuringReadings, BREAKPOINT_IDS.map(() => true), 'Every reading must be taken with the tab view on screen');
    assert.strictEqual(host.activeTabId, 'tab-active', 'The sweep must not activate the background tab');
    const childrenDuringReading = harness.childrenDuringFirstReading();
    const sweepIndex = childrenDuringReading.indexOf(harness.view);
    const activeIndex = childrenDuringReading.indexOf(harness.activeView);
    assert.ok(sweepIndex >= 0 && activeIndex > sweepIndex, 'The temporary attach must sit behind the visible tab, not in its place');
    assert.deepStrictEqual(harness.children(), [harness.activeView], 'The window keeps the visible tab once the sweep returns');

    // The tab's own state comes back: the emulation is undone where it landed, and the
    // prior layout is restored through the path the visible-tab case always used.
    assert.strictEqual(harness.liveEmulation(), null, 'No breakpoint emulation may survive the sweep');
    // Two clears reach the tab, and both are required: the attach lays the background tab
    // out at its own baseline (responsive = no override), then the sweep removes the last
    // breakpoint override it applied. Asserting one clear pinned the baseline as a bug.
    assert.strictEqual(harness.disableCount(), 2, 'The attach baseline and the sweep teardown must both reach the tab instead of being refused by a detached view');
    // Two restores, both deliberate: the sweep hands the tab back through the visible-tab
    // path, and releasing the temporary attach re-asserts the presented view — that second
    // layout is what puts the user's active tab back in the window.
    assert.strictEqual(harness.updateLayoutCount(), 2, 'The sweep teardown and the attach release must each restore the layout');
  });

  it('waits for the emulated relayout instead of reading the previous viewport size', async () => {
    const harness = createSweepHarness({ staleReadsPerEmulation: 2 });
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    const payload = await host.runResponsiveCheck({ tabId: 'tab-bg' });
    const readings = payload.breakpoints as Record<string, BreakpointReading & { emulationApplied?: boolean }>;

    for (let index = 0; index < BREAKPOINT_IDS.length; index += 1) {
      const id = BREAKPOINT_IDS[index]!;
      const width = BREAKPOINT_WIDTHS[index]!;
      assert.strictEqual(readings[id]?.clientWidth, width, `${id}: a reading taken before the relayout describes the previous size`);
      assert.strictEqual(readings[id]?.emulationApplied, true, `${id}: the emulation landed`);
    }
    assert.strictEqual(readings['mobile-small']?.hasHorizontalOverflow, true, 'The 330px page overflows 320 once the relayout lands');
  });

  it('sends an override that never took effect once more instead of reporting the window size', async () => {
    const harness = createSweepHarness({ ignoreFirstOverrideAt: [320] });
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    const payload = await host.runResponsiveCheck({ tabId: 'tab-bg' });
    const readings = payload.breakpoints as Record<string, BreakpointReading & { emulationApplied?: boolean }>;

    assert.deepStrictEqual(harness.emulationCalls.map((call) => call.width), [320, 320, 375, 768, 1024, 1440, 1920, 2560], 'Only the dropped width is sent again');
    assert.strictEqual(readings['mobile-small']?.emulationApplied, true);
    assert.strictEqual(readings['mobile-small']?.clientWidth, 320);
    assert.strictEqual(readings['mobile-small']?.hasHorizontalOverflow, true, 'The 330px page overflows 320 once the re-sent override lands');
  });

  it('runs the per-width script at each confirmed width and returns its reading on that breakpoint only', async () => {
    const harness = createSweepHarness({ staleReadsPerEmulation: 1 });
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    const withScript = await host.runResponsiveCheck({ tabId: 'tab-bg', perWidthScript: PER_WIDTH_SCRIPT });
    const readings = withScript.breakpoints as Record<string, { width: number; integrity?: { widthSeen: number } }>;

    assert.deepStrictEqual(harness.perWidthReads, BREAKPOINT_WIDTHS, 'The script must run once per width, after the emulated layout landed');
    for (let index = 0; index < BREAKPOINT_IDS.length; index += 1) {
      assert.strictEqual(readings[BREAKPOINT_IDS[index]!]?.integrity?.widthSeen, BREAKPOINT_WIDTHS[index], `${BREAKPOINT_IDS[index]}: the reading belongs to its own width`);
    }

    const plain = await host.runResponsiveCheck({ tabId: 'tab-bg' });
    const plainReadings = plain.breakpoints as Record<string, Record<string, unknown>>;
    assert.strictEqual(harness.perWidthReads.length, BREAKPOINT_WIDTHS.length, 'A sweep without the option must not evaluate anything extra');
    for (const id of BREAKPOINT_IDS) {
      assert.ok(!('integrity' in plainReadings[id]!), `${id}: no integrity key without the option`);
    }
  });

  it('measures a width where touch emulation grew the layout viewport and names the overflowing element', async () => {
    const harness = createSweepHarness({ growthContentWidth: 346 });
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    const payload = await host.runResponsiveCheck({ tabId: 'tab-bg', perWidthScript: PER_WIDTH_SCRIPT });
    const readings = payload.breakpoints as Record<string, BreakpointReading & Record<string, unknown>>;

    const narrow = readings['mobile-small']!;
    assert.strictEqual(narrow.emulationApplied, true, 'the override took effect: the wider window is the page, not a failed emulation');
    assert.strictEqual(narrow.hasHorizontalOverflow, true);
    assert.strictEqual(narrow.layoutExceedsViewport, true);
    assert.strictEqual(narrow.layoutWidth, 346);
    assert.strictEqual(narrow.clientWidth, 320, 'overflow is graded against the width asked for');
    assert.deepStrictEqual(narrow.overflowCulprits, [{ selector: 'div.col > h3.label', neededPx: 186, availablePx: 160 }]);
    assert.ok(narrow.integrity, 'the per-width integrity scan still runs at this width');
    // A width the content fits stays clean and is not probed.
    assert.strictEqual(readings['tablet-portrait']?.hasHorizontalOverflow, false);
    assert.strictEqual(readings['tablet-portrait']?.overflowCulprits, undefined);
  });

  it('still reports an emulation that never took effect as unmeasured', async () => {
    const harness = createSweepHarness({ ignoreFirstOverrideAt: [320] });
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });
    const payload = await host.runResponsiveCheck({ tabId: 'tab-bg' });
    const readings = payload.breakpoints as Record<string, BreakpointReading & Record<string, unknown>>;
    assert.notStrictEqual(readings['mobile-small']?.layoutExceedsViewport, true);
  });

  it('lets the page run its resize handlers before every reading of a width', async () => {
    const harness = createSweepHarness({ staleReadsPerEmulation: 1 });
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    await host.runResponsiveCheck({ tabId: 'tab-bg', perWidthScript: PER_WIDTH_SCRIPT });

    const timeline = harness.timeline;
    const reads = timeline.map((event, index) => ({ event, index })).filter(({ event }) => event.startsWith('read:'));
    assert.ok(reads.length >= BREAKPOINT_WIDTHS.length, 'every width is read');
    for (const { event, index } of reads) {
      assert.strictEqual(timeline[index - 1], 'settle', `${event} must follow a post-resize settle, got ${timeline[index - 1]}`);
    }
    const scripts = timeline.filter((event) => event.startsWith('script:'));
    assert.deepStrictEqual(scripts, BREAKPOINT_WIDTHS.map((width) => `script:${width}`), 'the per-width script runs once per width');
    for (let index = 0; index < timeline.length; index += 1) {
      if (!timeline[index]!.startsWith('script:')) continue;
      assert.ok(timeline.slice(0, index).includes('settle'), 'a settle precedes the first per-width script');
      assert.ok(timeline[index - 1]!.startsWith('read:'), 'the script follows the confirmed reading of its own width');
    }
  });

  it('restores customViewport emulation on a background tab after runResponsiveCheck completes', async () => {
    const harness = createSweepHarness();
    const host = harness.host;
    const backgroundTab = createTestTabRecord('tab-bg');
    backgroundTab.view = harness.view as unknown as NativeTabRecord['view'];
    backgroundTab.customViewport = { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false };
    backgroundTab.state.devicePresetId = 'custom-1024x768';
    const activeTab = createTestTabRecord('tab-active');
    activeTab.view = harness.activeView as unknown as NativeTabRecord['view'];
    host.tabs.set('tab-active', activeTab);
    host.tabs.set('tab-bg', backgroundTab);
    host.tabByWebContents.set(harness.view.webContents, { tabId: 'tab-bg', tab: backgroundTab });

    await host.runResponsiveCheck({ tabId: 'tab-bg' });

    assert.deepStrictEqual(
      harness.liveEmulation(),
      { width: 1024, height: 768 },
      'Background tab customViewport must be re-applied via applyTabDeviceEmulationForTab after responsive sweep'
    );
    assert.deepStrictEqual(
      backgroundTab.customViewport,
      { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false }
    );
  });

  it('skips redundant noteVisualActivity when applyTabDeviceEmulation runs with unchanged layout and preset, but stamps when geometry/preset/zoom changes', async () => {
    const host = createTestHost() as TestHostShape & {
      noteVisualActivity: (tabId?: string, at?: number) => void;
      getLastVisualActivityAt: (tabId?: string) => number | undefined;
    };
    const tab = createTestTabRecord('tab-1');
    tab.customViewport = { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 };
    tab.state.devicePresetId = 'custom-1440x900';
    host.tabs.set('tab-1', tab);

    let activityCalls = 0;
    const protoNote = NativeTabHost.prototype.noteVisualActivity;
    host.noteVisualActivity = function (tabId?: string, at?: number) {
      activityCalls++;
      return protoNote.call(this, tabId, at);
    };

    const applyEmulation = (NativeTabHost.prototype as unknown as {
      applyTabDeviceEmulation: (t: NativeTabRecord, w: number, h: number, th: number) => Promise<boolean>;
    }).applyTabDeviceEmulation;

    assert.strictEqual(await applyEmulation.call(host, tab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 1, 'First emulation application must stamp visual activity');
    const firstTs = host.getLastVisualActivityAt('tab-1');
    assert.strictEqual(typeof firstTs, 'number');

    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(await applyEmulation.call(host, tab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 1, 'Identical repeat layout pass (e.g. post-capture updateLayout) must NOT stamp visual activity');
    assert.strictEqual(host.getLastVisualActivityAt('tab-1'), firstTs);

    // Changing available width, preset, or zoom must stamp again
    assert.strictEqual(await applyEmulation.call(host, tab, 1280, 860, 40), true);
    assert.strictEqual(activityCalls, 2, 'Viewport bounds change must stamp visual activity');

    tab.customViewport = { width: 390, height: 844, mobile: true, deviceScaleFactor: 3 };
    tab.state.devicePresetId = 'custom-390x844';
    assert.strictEqual(await applyEmulation.call(host, tab, 1280, 860, 40), true);
    assert.strictEqual(activityCalls, 3, 'Preset/customViewport change must stamp visual activity');

    tab.state.zoomFactor = 1.25;
    assert.strictEqual(await applyEmulation.call(host, tab, 1280, 860, 40), true);
    assert.strictEqual(activityCalls, 4, 'Zoom change must stamp visual activity');
  });

  it('deduplicates Emulation.setUserAgentOverride across consecutive same-UA steps, updates on mobile<->desktop switch, and invalidates on debugger detach', async () => {
    const host = createTestHost();
    const tab = createTestTabRecord('tab-1');
    host.tabs.set('tab-1', tab);

    let attached = true;
    let detachListener: (() => void) | undefined;
    const uaCalls: Array<Record<string, unknown>> = [];
    (tab.view!.webContents as unknown as { debugger: unknown }).debugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      once: (event: string, listener: () => void) => {
        if (event === 'detach') detachListener = listener;
      },
      on: () => {},
      sendCommand: async (method: string, params: Record<string, unknown>) => {
        if (method === 'Emulation.setUserAgentOverride') {
          uaCalls.push(params);
        }
        tab.cdpCalls.push({ method, params });
      },
    };

    const applyCdpNow = (NativeTabHost.prototype as unknown as {
      applyCdpDeviceEmulationStateNow: (wc: unknown, preset?: { id: string; name: string; width: number; height: number; deviceScaleFactor: number; mobile: boolean; category: string } | null, scale?: number) => Promise<boolean>;
    }).applyCdpDeviceEmulationStateNow;

    const desktopA = { id: 'custom-1024x900', name: '1024', width: 1024, height: 900, deviceScaleFactor: 1, mobile: false, category: 'desktop' };
    const desktopB = { id: 'custom-1440x900', name: '1440', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, category: 'desktop' };
    const mobileA = { id: 'custom-320x720', name: '320', width: 320, height: 720, deviceScaleFactor: 2, mobile: true, category: 'mobile' };
    const mobileB = { id: 'custom-375x812', name: '375', width: 375, height: 812, deviceScaleFactor: 2, mobile: true, category: 'mobile' };

    // Multiple desktop widths -> only 1 UA override sent
    assert.strictEqual(await applyCdpNow.call(host, tab.view!.webContents, desktopA, 1), true);
    assert.strictEqual(await applyCdpNow.call(host, tab.view!.webContents, desktopB, 1), true);
    assert.strictEqual(uaCalls.length, 1);

    // Switching to mobile sends mobile UA once, second mobile width reuses it
    assert.strictEqual(await applyCdpNow.call(host, tab.view!.webContents, mobileA, 1), true);
    assert.strictEqual(await applyCdpNow.call(host, tab.view!.webContents, mobileB, 1), true);
    assert.strictEqual(uaCalls.length, 2);

    // Switching back to desktop clears metrics and updates UA once (locale/platform matches reset)
    assert.strictEqual(await applyCdpNow.call(host, tab.view!.webContents, desktopA, 1), true);
    assert.strictEqual(uaCalls.length, 3);

    // Debugger detach clears cached UA so next apply re-sends it cleanly
    attached = false;
    detachListener?.();
    assert.strictEqual(await applyCdpNow.call(host, tab.view!.webContents, desktopA, 1), true);
    assert.strictEqual(uaCalls.length, 4);
  });

  it('evicts visual activity signature when Split Mode emulation returns false (!applied) and aligns omitted mobile flag with width < 768', async () => {
    const host = createTestHost() as TestHostShape & {
      noteVisualActivity: (tabId?: string, at?: number) => void;
    };
    const desktopTab = createTestTabRecord('tab-split');
    const mobileTab = createTestTabRecord('tab-mobile-pane');
    desktopTab.state.splitMode = true;
    desktopTab.mobileView = mobileTab.view;
    host.tabs.set('tab-split', desktopTab);

    let activityCalls = 0;
    const protoNote = NativeTabHost.prototype.noteVisualActivity;
    host.noteVisualActivity = function (tabId?: string, at?: number) {
      activityCalls++;
      return protoNote.call(this, tabId, at);
    };

    let mobileShouldSucceed = false;
    (host as unknown as Record<string, unknown>).applyCdpDeviceEmulationState = async (wc: unknown) => {
      if (wc === mobileTab.view?.webContents) return mobileShouldSucceed;
      return true;
    };

    const applyEmulation = (NativeTabHost.prototype as unknown as {
      applyTabDeviceEmulation: (t: NativeTabRecord, w: number, h: number, th: number) => Promise<boolean>;
    }).applyTabDeviceEmulation;

    // One pane failed -> returns false, cache must be deleted so next identical call still stamps activity
    assert.strictEqual(await applyEmulation.call(host, desktopTab, 1440, 860, 40), false);
    assert.strictEqual(activityCalls, 1);

    mobileShouldSucceed = true;
    assert.strictEqual(await applyEmulation.call(host, desktopTab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 2, 'Failed Split Mode apply must evict signature so retry still stamps activity');

    // Now repeated identical Split Mode apply skips noteVisualActivity
    assert.strictEqual(await applyEmulation.call(host, desktopTab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 2);

    // Custom viewport normalized mobile fallback (omitted mobile on width < 768 === mobile: true)
    const vpTab = createTestTabRecord('tab-vp');
    vpTab.state.devicePresetId = 'custom-390x844';
    vpTab.customViewport = { width: 390, height: 844 } as NativeTabRecord['customViewport'];
    host.tabs.set('tab-vp', vpTab);
    assert.strictEqual(await applyEmulation.call(host, vpTab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 3);

    // Explicit mobile: true matches inferred mobile: true (390 < 768) -> signature unchanged
    vpTab.customViewport = { width: 390, height: 844, mobile: true };
    assert.strictEqual(await applyEmulation.call(host, vpTab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 3);

    // Explicit mobile: false differs -> signature changes
    vpTab.customViewport = { width: 390, height: 844, mobile: false };
    assert.strictEqual(await applyEmulation.call(host, vpTab, 1440, 860, 40), true);
    assert.strictEqual(activityCalls, 4);
  });
});
