import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import {
  NativeTabHost,
  type NativeTabRecord,
} from '../../../src/main/browser/native-tab-host';
import {
  evaluateIdleTabDiscard,
  resolveLiveAgentIdleDiscardMs,
  DIRTY_FORM_PROBE_SCRIPT,
  DISCARD_SNAPSHOT_SCRIPT,
  LIVE_AGENT_IDLE_DISCARD_ENV_KEY,
} from '../../../src/main/browser/idle-tab-discard';
import { AttachmentRegistry } from '../../../src/main/run/attachment-registry';
import { CapabilityCatalogue } from '../../../src/main/tools/capability-catalogue';
import { CapabilityTransportAdapter } from '../../../src/main/tools/capability-transport';
import { BrowserControlPort } from '../../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../../src/main/tools/browser-capabilities';
import { TabDevToolsHost } from '../../../src/main/browser/tab-devtools-host';
import { TabAutomationHost } from '../../../src/main/browser/tab-automation-host';
import { SemanticRefRegistry } from '../../../src/main/browser/semantic-ref-registry';
import { ArtifactStore } from '../../../src/main/tools/artifact-store';
import { issueRuntimeLease, makeControlPlaneId } from '../../../src/shared/control-plane-contracts';

process.env.ANTIFAN_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-orphan-hib-'));

function makeNonUniformPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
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
  const raw = Buffer.alloc(height * stride, 240);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
  }
  // Distinct pixels so blank-screen uniformity guard treats the capture as real content.
  raw[1] = 20;
  raw[2] = 90;
  raw[3] = 200;
  raw[stride + 1] = 250;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const MOCK_VIEWPORT_PNG = makeNonUniformPng(1280, 800);
const MOCK_VIEWPORT_JPEG = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x20, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9,
]);

function makeMockWebContents(opts: {
  id: number;
  osPid?: number;
  url?: string;
  audible?: boolean;
  dirtyForm?: boolean;
  onCloseOrder?: Array<{ kind: string }>;
  kind?: string;
  vetoUnload?: boolean;
}) {
  const ee = new EventEmitter();
  let destroyed = false;
  let currentUrl = opts.url ?? 'https://shop.example.com/';
  const wc: any = Object.assign(ee, {
    id: opts.id,
    isDestroyed: () => destroyed,
    isCurrentlyAudible: () => Boolean(opts.audible),
    isDevToolsOpened: () => false,
    getOSProcessId: () => opts.osPid ?? opts.id * 100,
    getURL: () => currentUrl,
    getTitle: () => 'Shop',
    setAudioMuted: () => {},
    executeJavaScript: async (script: string) => {
      if (script === DISCARD_SNAPSHOT_SCRIPT) {
        return { x: 10, y: 20, dirtyForm: Boolean(opts.dirtyForm) };
      }
      if (script === DIRTY_FORM_PROBE_SCRIPT) {
        return Boolean(opts.dirtyForm);
      }
      if (script.includes('document.documentElement')) {
        return '<html><body><button id="buy">Buy</button></body></html>';
      }
      if (script.includes('eval')) {
        return { ok: true, href: currentUrl };
      }
      if (script.includes('innerWidth') && script.includes('innerHeight')) {
        return { vw: 1280, vh: 800, scrollX: 0, scrollY: 0, visible: true };
      }
      return true;
    },
    executeJavaScriptInIsolatedWorld: async (_world: number, scripts: Array<{ code: string }>) => {
      const code = scripts?.[0]?.code || '';
      if (code.includes('addEventListener') && !code.includes('removeEventListener')) {
        return true;
      }
      if (code.includes('removeEventListener')) {
        return 1;
      }
      return {
        ok: true,
        executed: true,
        x: 140,
        y: 116,
        rect: { x: 100, y: 100, width: 80, height: 32, centerX: 140, centerY: 116 },
        data: { matched: true },
      };
    },
    capturePage: async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 1280, height: 800 }),
      toPNG: () => MOCK_VIEWPORT_PNG,
      toJPEG: () => MOCK_VIEWPORT_JPEG,
      toBitmap: () => Buffer.from([1, 2, 3, 4, 250, 240, 230, 220]),
    }),
    loadURL: async (nextUrl: string) => {
      currentUrl = nextUrl;
      queueMicrotask(() => {
        if (!destroyed) {
          ee.emit('did-start-navigation', {}, nextUrl, false, true);
          ee.emit('did-stop-loading');
        }
      });
    },
    close: () => {
      if (opts.onCloseOrder && opts.kind) {
        opts.onCloseOrder.push({ kind: opts.kind });
      }
      if (opts.vetoUnload) {
        ee.emit('will-prevent-unload');
        return;
      }
      destroyed = true;
      ee.emit('destroyed');
    },
    getZoomFactor: () => 1,
    focus: () => {},
    sendInputEvent: () => {},
    invalidate: () => {},
    isCrashed: () => false,
    setBackgroundThrottling: () => {},
    getBackgroundThrottling: () => false,
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.captureScreenshot') {
          const buf = params?.format === 'jpeg' ? MOCK_VIEWPORT_JPEG : MOCK_VIEWPORT_PNG;
          return { data: buf.toString('base64') };
        }
        if (method === 'Page.getLayoutMetrics') {
          return {
            layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
            visualViewport: { offsetX: 0, offsetY: 0, pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800, scale: 1 },
            contentSize: { x: 0, y: 0, width: 1280, height: 1600 },
          };
        }
        if (method === 'Runtime.evaluate') {
          const expr = typeof params?.expression === 'string' ? params.expression : '';
          if (expr.includes('visualViewport') || expr.includes('layoutWidth')) {
            return {
              result: {
                value: {
                  vw: 1280,
                  vh: 800,
                  layoutWidth: 1280,
                  layoutHeight: 800,
                  windowWidth: 1280,
                  windowHeight: 800,
                  visualViewportWidth: 1280,
                  visualViewportHeight: 800,
                  screenWidth: 1280,
                  screenHeight: 800,
                  dpr: 1,
                  scrollX: 0,
                  scrollY: 0,
                  docH: 1600,
                  readyState: 'complete',
                  hidden: false,
                },
              },
            };
          }
          return { result: { value: currentUrl } };
        }
        return {};
      },
    }),
  });
  return {
    view: {
      webContents: wc,
      setBounds: () => {},
      getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    } as unknown as Electron.WebContentsView,
    wc,
    markDestroyed: () => {
      destroyed = true;
    },
  };
}

function createHostWithShell(opts: {
  focused: boolean;
  shownToUser?: boolean;
  registry?: AttachmentRegistry;
}) {
  const attachedChildren: any[] = [];
  const host: any = Object.create(NativeTabHost.prototype);
  host.isDisposed = false;
  host.tabs = new Map<string, NativeTabRecord>();
  host.tabOrder = [] as string[];
  host.activeTabId = '';
  host.automationTabId = null;
  host.hibernationIdleMs = 2 * 60_000;
  host.hibernatingTabIds = new Set<string>();
  host.unloadVetoedTabIds = new Set<string>();
  host.mediaFrozenTabs = new Map<string, string[]>();
  host.playingMediaPanes = new Set<string>();
  host.urgentRefusedTabs = new Map<string, number>();
  host.documentGenerations = new Map<string, number>();
  host.semanticDocumentGenerations = new Map<string, number>();
  host.crossDocumentGenerations = new Map<string, number>();
  host.mutationRevisions = new Map<string, number>();
  host.tabReadyWaits = new Map<string, Promise<boolean>>();
  host.targetOperationOwners = new Map();
  host.targetOperationQueues = new Map();
  host.lastNavigationFailures = new Map();
  host.visualActivityAt = new Map();
  host.idleRefusalReasons = new Map();
  host.schedulePersist = () => {};
  host.broadcastState = () => {};
  host.updateLayout = () => {};
  host.splitCoordinator = { cleanupTab: () => {} };
  host.networkTracker = {
    getInflightCount: () => 0,
    resetInflight: () => {},
    detachTarget: () => {},
    getNetworkLog: () => ({ getInflightCount: () => 0, getStats: () => ({ tabCount: 0, entryCount: 0 }) }),
    getStats: () => ({ attachedTargetCount: 0, listenerCount: 0, inflightRequestCount: 0 }),
  };
  host.shell = {
    shownToUser: opts.shownToUser ?? true,
    surface: {
      children: attachedChildren,
      removeChildView: (v: unknown) => {
        const idx = attachedChildren.indexOf(v);
        if (idx >= 0) attachedChildren.splice(idx, 1);
      },
      addChildView: (v: unknown) => {
        if (!attachedChildren.includes(v)) attachedChildren.push(v);
      },
    },
    window: {
      isDestroyed: () => false,
      isVisible: () => opts.shownToUser ?? true,
      isMinimized: () => false,
      isMaximized: () => false,
      isFocused: () => opts.focused,
    },
  };
  host.controlPlane = opts.registry ? { runs: { attachments: opts.registry } } : undefined;
  return { host, attachedChildren };
}

async function mintActorAttachment(registry: AttachmentRegistry, tabId: string, ownerPid: number, url = 'https://shop.example.com/') {
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectId, workspaceId, 3_600_000, 1);
  return await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), projectId, workspaceId, {
    backendId: 'mcp-agent',
    lease,
    leaseToken: lease.token,
    tabId,
    grant: 'eval',
    browserTarget: {
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      tabId,
      browserEpoch: 1,
      documentGeneration: 1,
      url,
    },
    actor: { clientClass: 'agent', actorId: 'omp', ownerPid },
  });
}

describe('orphan tab hibernation with dead owner, focus, and live-agent wake guarantees', () => {
  it('revokes dead ownerPid attachment and hibernates active splitMode tab closing mobile pane before desktop', async () => {
    const alivePids = new Set<number>();
    const registry = new AttachmentRegistry({ isOwnerProcessAlive: (pid) => alivePids.has(pid) });
    const { host, attachedChildren } = createHostWithShell({ focused: false, shownToUser: true, registry });
    registry.setOnOwnerGoneRevoked((rec) => {
      const id = rec.tabId || rec.browserTarget?.tabId;
      if (id) host.noteTabAttachmentOwnerDead(id);
    });

    const closeOrder: Array<{ kind: string }> = [];
    const desktop = makeMockWebContents({ id: 10, osPid: 5001, kind: 'desktop', onCloseOrder: closeOrder });
    const mobile = makeMockWebContents({ id: 11, osPid: 5002, kind: 'mobile', onCloseOrder: closeOrder });
    attachedChildren.push(desktop.view, mobile.view);

    host.tabs.set('tab-orphan', {
      view: desktop.view,
      mobileView: mobile.view,
      focusedPane: 'desktop',
      mintedByAutomation: true,
      lastActiveAt: Date.now(),
      agentActivityAt: Date.now(),
      state: {
        id: 'tab-orphan',
        url: 'https://shop.example.com/',
        title: 'Storefront',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        splitMode: true,
      },
    });
    host.tabOrder = ['tab-orphan'];
    host.activeTabId = 'tab-orphan';
    host.automationTabId = 'tab-orphan';

    const issued = await mintActorAttachment(registry, 'tab-orphan', 99001);
    await host.runHibernationSweep();

    assert.equal(registry.getRecord(issued.launch.attachmentId)?.state, 'revoked');
    assert.deepEqual(closeOrder, [{ kind: 'mobile' }, { kind: 'desktop' }]);
    const tab = host.tabs.get('tab-orphan');
    assert.equal(tab.state.hibernated, true);
    assert.equal(tab.state.splitMode, false);
    assert.equal(tab.view, undefined);
    assert.equal(tab.mobileView, undefined);
    assert.equal(host.automationTabId, null);
  });

  it('hibernates an orphaned ephemeral tab once its owner process dies', async () => {
    const registry = new AttachmentRegistry({ isOwnerProcessAlive: () => false });
    const { host } = createHostWithShell({ focused: false, shownToUser: true, registry });
    registry.setOnOwnerGoneRevoked((rec) => {
      const id = rec.tabId || rec.browserTarget?.tabId;
      if (id) host.noteTabAttachmentOwnerDead(id);
    });
    const bg = makeMockWebContents({ id: 12, osPid: 5003, kind: 'desktop' });
    host.tabs.set('tab-eph', {
      view: bg.view,
      focusedPane: 'desktop',
      lastActiveAt: Date.now(),
      state: {
        id: 'tab-eph',
        url: 'https://shop.example.com/bg',
        title: 'Agent Bg',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        ephemeral: true,
      },
    });

    await mintActorAttachment(registry, 'tab-eph', 99002);
    await host.runHibernationSweep();
    assert.equal(host.tabs.get('tab-eph').state.hibernated, true);
  });

  it('never sleeps active tab in a focused window even when deadOwnerAt or live agent exists', async () => {
    const registry = new AttachmentRegistry({ isOwnerProcessAlive: () => true });
    const { host } = createHostWithShell({ focused: true, shownToUser: true, registry });
    const fg = makeMockWebContents({ id: 20, osPid: 6001 });
    host.tabs.set('tab-fg', {
      view: fg.view,
      focusedPane: 'desktop',
      mintedByAutomation: true,
      lastActiveAt: Date.now() - 60 * 60_000,
      deadOwnerAt: Date.now() - 60_000,
      state: {
        id: 'tab-fg',
        url: 'https://shop.example.com/',
        title: 'Focused',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
      },
    });
    host.tabOrder = ['tab-fg'];
    host.activeTabId = 'tab-fg';
    await mintActorAttachment(registry, 'tab-fg', 1111);

    await host.runHibernationSweep();
    assert.notEqual(host.tabs.get('tab-fg').state.hibernated, true);
  });

  it('keeps live-agent idle discard disabled by default and sleeps unfocused idle agent tabs after 10m when opted in', async () => {
    assert.equal(resolveLiveAgentIdleDiscardMs(undefined), 0);
    assert.equal(resolveLiveAgentIdleDiscardMs(process.env[LIVE_AGENT_IDLE_DISCARD_ENV_KEY]), 0);
    assert.equal(resolveLiveAgentIdleDiscardMs('10'), 10 * 60_000);

    const registry = new AttachmentRegistry({ isOwnerProcessAlive: () => true });
    const { host } = createHostWithShell({ focused: false, shownToUser: true, registry });
    const viewMock = makeMockWebContents({ id: 30, osPid: 7001 });
    const now = Date.now();
    host.tabs.set('tab-live-agent', {
      view: viewMock.view,
      focusedPane: 'desktop',
      lastActiveAt: now - 5 * 60_000,
      agentActivityAt: now - 5 * 60_000,
      state: {
        id: 'tab-live-agent',
        url: 'https://shop.example.com/',
        title: 'Live Agent',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
      },
    });
    host.tabOrder = ['tab-live-agent'];
    host.activeTabId = 'tab-live-agent';
    host.hostHiddenSince = now - 5 * 60_000;
    await mintActorAttachment(registry, 'tab-live-agent', 2222);

    host.setLiveAgentIdleMsForTesting(10 * 60_000);
    await host.runHibernationSweep();
    assert.notEqual(host.tabs.get('tab-live-agent').state.hibernated, true, 'under 10m stays awake');

    host.tabs.get('tab-live-agent').lastActiveAt = Date.now() - 11 * 60_000;
    host.tabs.get('tab-live-agent').agentActivityAt = Date.now() - 11 * 60_000;
    host.hostHiddenSince = Date.now() - 11 * 60_000;
    await host.runHibernationSweep();
    assert.equal(host.tabs.get('tab-live-agent').state.hibernated, true, 'past 10m in unfocused window sleeps');
  });

  it('wakes a hibernated live-agent tab cleanly on dom, screenshot, evaluate, selector click, and navigate without false errors', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 300_000, 1);
    const tabs = new Map<string, NativeTabRecord>();
    const docGens = new Map<string, number>([['tab-wake', 1]]);
    const tabReadyWaits = new Map<string, Promise<boolean>>();
    let nextWcId = 100;

    const host: any = Object.create(NativeTabHost.prototype);
    host.tabs = tabs;
    host.tabOrder = ['tab-wake'];
    host.activeTabId = 'tab-wake';
    host.automationTabId = 'tab-wake';
    host.documentGenerations = docGens;
    host.semanticDocumentGenerations = new Map<string, number>([['tab-wake:desktop', 1]]);
    host.crossDocumentGenerations = new Map<string, number>([['tab-wake:desktop', 1]]);
    host.mutationRevisions = new Map<string, number>([['tab-wake', 1]]);
    host.tabReadyWaits = tabReadyWaits;
    host.lastNavigationFailures = new Map();
    host.admittedLocalFileUrls = new Map();
    host.semanticRefRegistry = new SemanticRefRegistry();
    host.browserEpoch = 1;
    host.controlPlane = {
      getLease: () => lease,
      workspaces: { get: () => ({ projectId, workspaceId }) },
    };
    host.shell = {
      shownToUser: true,
      surface: { children: [], addChildView: () => {}, removeChildView: () => {} },
      window: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isMaximized: () => false, isFocused: () => false },
      capturePresentingWindow: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isMaximized: () => false, isFocused: () => false },
    };
    host.networkTracker = {
      resetInflight: () => {},
      detachTarget: () => {},
      ensureAttached: async () => {},
      awaitQuiescence: async () => ({ settled: true, durationMs: 0, timedOut: false }),
      getInflightCount: () => 0,
      getNetworkLog: () => ({ getInflightCount: () => 0, getStats: () => ({ tabCount: 0, entryCount: 0 }) }),
      getStats: () => ({ attachedTargetCount: 0, listenerCount: 0, inflightRequestCount: 0 }),
    };
    host.broadcastState = () => {};
    host.schedulePersist = () => {};
    host.updateLayout = () => {};
    host.reassertPresentedView = () => {};
    host.reassertEmulationOnCommit = async () => {};
    host.withTabAgentWorking = async (_id: string, fn: () => Promise<unknown>) => fn();
    host.withAgentInput = async (fn: () => Promise<unknown>) => fn();
    host.withPaintingSurface = async (_id: string, _p: string, fn: () => Promise<unknown>) => fn();
    host.runWithAttachedTabView = async (_v: unknown, fn: () => Promise<unknown>) => fn();
    host.runTargetOperation = async (_id: string, _p: string, fn: () => Promise<unknown>) => fn();
    host.getTabContentBounds = () => ({ width: 1280, height: 800 });
    host.isTabViewAttached = () => true;
    host.noteVisualActivity = () => {};
    host.getInputScale = () => 1;
    host.recreateDesktopView = (tabId: string, tab: NativeTabRecord) => {
      const mock = makeMockWebContents({ id: ++nextWcId, url: tab.state.url });
      mock.wc.on('did-start-navigation', () => {
        docGens.set(tabId, (docGens.get(tabId) || 1) + 1);
        const curSem = host.semanticDocumentGenerations.get(`${tabId}:desktop`) || 1;
        host.semanticDocumentGenerations.set(`${tabId}:desktop`, curSem + 1);
      });
      mock.wc.on('did-stop-loading', () => {
        tab.state.isLoading = false;
      });
      tab.view = mock.view;
      return mock.view;
    };
    host.createNavigationLifecycleWaiter = (wc: any) => ({
      promise: new Promise<boolean>((resolve) => {
        wc.once('did-stop-loading', () => resolve(true));
      }),
      cancel: () => {},
    });

    const devToolsHost = new TabDevToolsHost({
      getTabWebContents: (tabId, paneId) => host.getTabWebContents(tabId, paneId),
      getTabRecord: (tabId) => tabs.get(tabId),
      ensureTabReady: (tabId, timeoutMs) => host.ensureTabReady(tabId, timeoutMs),
      getActiveTabId: () => host.activeTabId,
      getAllTabs: () => tabs.entries(),
      broadcastState: () => {},
      getTabTerminalSession: () => undefined,
      visibleTerminalSessions: () => [],
      resolveTargetWorkspace: () => '',
      resolveAnnotationWorkspace: () => '',
      createTab: () => 'tab-wake',
      withTabAgentWorking: async (_id, fn) => fn(),
      runWithAttachedTabView: async (_v, fn) => fn(),
      getTabContentBounds: () => ({ width: 1280, height: 800 }),
      getSemanticDocumentGeneration: (id) => host.semanticDocumentGenerations.get(`${id}:desktop`) || 1,
      getLegacyDocumentGeneration: (id) => docGens.get(id) || 1,
      getMutationRevision: (id) => host.mutationRevisions.get(id) || 1,
      getTabUrl: (id) => tabs.get(id)?.state.url || '',
      isTabViewAttached: () => true,
      isWindowRenderable: () => true,
      getWindowPresentationState: () => ({ visible: true, minimized: false, maximized: false, focused: false }),
      applyTabDeviceEmulation: () => {},
    });
    const automationHost = new TabAutomationHost({
      getTabWebContents: (tabId, paneId) => host.getTabWebContents(tabId, paneId),
      getTabRecord: (tabId) => tabs.get(tabId),
      ensureTabReady: (tabId, timeoutMs) => host.ensureTabReady(tabId, timeoutMs),
      getAutomationTabId: () => 'tab-wake',
      getActiveTabId: () => 'tab-wake',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: (id) => host.semanticDocumentGenerations.get(`${id}:desktop`) || 1,
      getCrossDocumentGeneration: (id) => host.crossDocumentGenerations.get(`${id}:desktop`) || 1,
      getLegacyDocumentGeneration: (id) => docGens.get(id) || 1,
      semanticRefRegistry: host.semanticRefRegistry,
      runTargetOperation: async (_id, _p, fn) => fn(),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => tabs.entries(),
      tabDevToolsHost: devToolsHost,
      navigateAndWait: (id, url, wait) => host.navigateAndWait(id, url, wait),
    });
    host.devToolsHost = devToolsHost;
    host.automationHost = automationHost;

    tabs.set('tab-wake', {
      view: undefined,
      focusedPane: 'desktop',
      lastActiveAt: Date.now() - 15 * 60_000,
      state: {
        id: 'tab-wake',
        url: 'https://shop.example.com/',
        title: 'Sleeping Store',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        hibernated: true,
      },
    });

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      allowEval: true,
      resolveTabId: (id) => (tabs.has(id) ? id : undefined),
      isTabAllowed: () => true,
      getDocumentGeneration: (id) => (id ? docGens.get(id) || 1 : 1),
      wasWokenFromHibernation: (id) => host.isTabWokenFromHibernation(id),
      clearHibernationWakeFlag: (id) => host.clearTabHibernationWakeFlag(id),
    });
    const artifacts = new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wake-art-')) });
    const browserPort = new BrowserControlPort(host, artifacts);
    registerBrowserCapabilities(catalogue, browserPort, undefined, () => process.cwd());

    const registry = new AttachmentRegistry({
      isOwnerProcessAlive: () => true,
      getDocumentGeneration: (id) => (id ? docGens.get(id) || 1 : 1),
      getTabUrl: (id) => tabs.get(id)?.state.url,
    });
    const transport = new CapabilityTransportAdapter(catalogue, registry);
    const { launch } = await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), projectId, workspaceId, {
      lease,
      leaseToken: lease.token,
      hostEpoch: 1,
      grant: 'eval',
      tabId: 'tab-wake',
      backendId: 'omp',
      browserTarget: {
        projectId,
        workspaceId,
        runtimeId: lease.runtimeId,
        tabId: 'tab-wake',
        browserEpoch: 1,
        documentGeneration: 1,
        url: 'https://shop.example.com/',
      },
    });

    let rev = launch.authorityRevision;
    const callCapability = async (name: string, params: Record<string, unknown>) => {
      const resp = await transport.dispatchIntent({
        requestId: makeControlPlaneId('request'),
        idempotencyKey: makeControlPlaneId('idempotency'),
        attachmentId: launch.attachmentId,
        attachmentSecret: launch.secret,
        authorityRevision: rev,
        name,
        params,
      });
      if (resp.replacementAuthorityRevision) rev = resp.replacementAuthorityRevision;
      return resp;
    };

    const forceHibernate = () => {
      const rec = tabs.get('tab-wake')!;
      rec.view = undefined;
      rec.state.hibernated = true;
    };

    const domRes = await callCapability('anti.inspect.dom', {});
    assert.equal(domRes.ok, true, `inspect.dom should wake cleanly: ${JSON.stringify(domRes.error)}`);

    forceHibernate();
    const shotRes = await callCapability('anti.screenshot.viewport', { inline: true });
    assert.equal(shotRes.ok, true, `screenshot should wake cleanly: ${JSON.stringify(shotRes.error)}`);

    forceHibernate();
    const evalRes = await callCapability('anti.browser.evaluate', { expression: 'location.href', allowDegradedSurface: true });
    assert.equal(evalRes.ok, true, `evaluate should wake cleanly: ${JSON.stringify(evalRes.error)}`);

    forceHibernate();
    const clickRes = await callCapability('anti.agent.cursor.click', { selector: '#buy' });
    assert.equal(clickRes.ok, true, `selector click should wake cleanly: ${JSON.stringify(clickRes.error)}`);

    // Snapshot ref after wake must still fail closed on stale generation rather than guessing an element.
    forceHibernate();
    await host.ensureTabReady('tab-wake');
    const staleRefClick = await callCapability('anti.agent.cursor.click', { ref: '@e1' });
    assert.equal(staleRefClick.ok, false);
    assert.equal(staleRefClick.error?.code, 'TARGET_STALE');

    // Resync generation via DOM read, hibernate again, then navigate from hibernated state.
    const resyncDom = await callCapability('anti.inspect.dom', {});
    assert.equal(resyncDom.ok, true);
    forceHibernate();
    const navRes = await callCapability('anti.browser.navigate', { url: 'https://shop.example.com/cart' });
    assert.equal(navRes.ok, true, `navigate should wake cleanly: ${JSON.stringify(navRes.error)}`);
  });

  it('refuses discard when tab has in-flight RPC, active op, media playback, active request/upload, or dirty form', async () => {
    const registry = new AttachmentRegistry({ isOwnerProcessAlive: () => true });
    const { host } = createHostWithShell({ focused: false, shownToUser: false, registry });
    const wcMock = makeMockWebContents({ id: 40, osPid: 8001 });
    const oldTime = Date.now() - 20 * 60_000;
    const rec: NativeTabRecord = {
      view: wcMock.view,
      focusedPane: 'desktop',
      lastActiveAt: oldTime,
      state: {
        id: 'tab-busy',
        url: 'https://studio.example.com/upload',
        title: 'Studio',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
      },
    };
    host.tabs.set('tab-busy', rec);
    const issued = await mintActorAttachment(registry, 'tab-busy', 3333, 'https://studio.example.com/upload');
    const endRpc = registry.beginActiveRpc(issued.launch.attachmentId);

    const candRpc = host.buildIdleDiscardCandidate('tab-busy', rec, host.hibernationBoundTabIds(), new Set(), { now: Date.now() });
    assert.equal(evaluateIdleTabDiscard(candRpc, { now: Date.now(), idleMs: 60_000, liveAgentIdleMs: 60_000, enabled: true }).discard, false);
    endRpc();

    // Release attachment to isolate remaining guards.
    registry.getRecord(issued.launch.attachmentId)!.state = 'revoked';
    await registry.revokeForAttempt(registry.getRecord(issued.launch.attachmentId)!.attemptId);

    host.targetOperationOwners.set('tab-busy:desktop', { label: 'click', startedAt: Date.now() });
    const candOp = host.buildIdleDiscardCandidate('tab-busy', rec, new Set(), new Set(), { now: Date.now() });
    assert.equal(candOp.isAgentLocked, true);
    host.targetOperationOwners.clear();

    host.playingMediaPanes.add('tab-busy:desktop');
    const candMedia = host.buildIdleDiscardCandidate('tab-busy', rec, new Set(), new Set(), { now: Date.now() });
    assert.deepEqual(evaluateIdleTabDiscard(candMedia, { now: Date.now(), idleMs: 60_000, enabled: true }), {
      discard: false,
      reason: 'playing-media',
    });
    host.playingMediaPanes.clear();

    host.networkTracker.getInflightCount = () => 1;
    const candNet = host.buildIdleDiscardCandidate('tab-busy', rec, new Set(), new Set(), { now: Date.now() });
    assert.deepEqual(evaluateIdleTabDiscard(candNet, { now: Date.now(), idleMs: 60_000, enabled: true }), {
      discard: false,
      reason: 'active-request',
    });
    host.networkTracker.getInflightCount = () => 0;

    rec.lastUploadActivityAt = Date.now() - 10_000;
    const candUpload = host.buildIdleDiscardCandidate('tab-busy', rec, new Set(), new Set(), { now: Date.now() });
    assert.deepEqual(evaluateIdleTabDiscard(candUpload, { now: Date.now(), idleMs: 60_000, enabled: true }), {
      discard: false,
      reason: 'active-request',
    });
    rec.lastUploadActivityAt = undefined;

    host.unloadVetoedTabIds.add('tab-busy');
    const candDirty = host.buildIdleDiscardCandidate('tab-busy', rec, new Set(), new Set(), { now: Date.now() });
    assert.deepEqual(evaluateIdleTabDiscard(candDirty, { now: Date.now(), idleMs: 60_000, enabled: true }), {
      discard: false,
      reason: 'dirty-form',
    });
    host.unloadVetoedTabIds.clear();

    // Dirty form script detects active progress / video playback as dirty.
    assert.ok(DISCARD_SNAPSHOT_SCRIPT.includes('progressbar'));
    assert.ok(DISCARD_SNAPSHOT_SCRIPT.includes('video, audio'));
  });

  it('never closes owner tabs in sweeps and wakes active sleeping tab when owner focuses window', async () => {
    const { host } = createHostWithShell({ focused: false, shownToUser: true });
    let closedBySweep = false;
    host.closeTab = () => {
      closedBySweep = true;
      return true;
    };
    const ownerView = makeMockWebContents({ id: 50, osPid: 9001, url: 'https://owner.example.com/' });
    const ownerTab: NativeTabRecord = {
      view: ownerView.view,
      focusedPane: 'desktop',
      lastActiveAt: Date.now() - 2 * 60 * 60_000,
      state: {
        id: 'tab-owner',
        url: 'https://owner.example.com/',
        title: 'Owner Page',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
      },
    };
    host.tabs.set('tab-owner', ownerTab);
    host.tabOrder = ['tab-owner'];
    host.activeTabId = 'tab-owner';

    await host.runHibernationSweep();
    assert.equal(closedBySweep, false, 'owner tab is never closed');
    assert.notEqual(ownerTab.state.hibernated, true, 'owner active tab on shown window stays awake');

    // Simulate waking when owner returns focus to an asleep active tab.
    ownerTab.state.hibernated = true;
    ownerTab.view = undefined;
    ownerTab.deadOwnerAt = Date.now() - 5000;
    let wokenTabId = '';
    host.ensureTabAwake = (id: string) => {
      wokenTabId = id;
      ownerTab.state.hibernated = false;
      ownerTab.view = makeMockWebContents({ id: 51, osPid: 9002 }).view;
      return true;
    };
    host.setChromeQuietMode = () => {};
    host.noteWindowFocused();
    assert.equal(wokenTabId, 'tab-owner');
    assert.equal(ownerTab.deadOwnerAt, undefined);
    assert.equal(ownerTab.state.hibernated, false);
  });

  it('protects an owner-opened tab when its attached agent dies and preserves splitMode across later idle sleep', async () => {
    const registry = new AttachmentRegistry({ isOwnerProcessAlive: () => false });
    const { host } = createHostWithShell({ focused: false, shownToUser: true, registry });
    registry.setOnOwnerGoneRevoked((rec) => {
      const id = rec.tabId || rec.browserTarget?.tabId;
      if (id) host.noteTabAttachmentOwnerDead(id);
    });

    const desktop = makeMockWebContents({ id: 60, osPid: 9101, kind: 'desktop', url: 'https://docs.google.com/document/d/123/edit' });
    const mobile = makeMockWebContents({ id: 61, osPid: 9102, kind: 'mobile', url: 'https://docs.google.com/document/d/123/edit' });
    const ownerTab: NativeTabRecord = {
      view: desktop.view,
      mobileView: mobile.view,
      focusedPane: 'desktop',
      lastActiveAt: Date.now() - 5 * 60_000,
      agentActivityAt: Date.now() - 5 * 60_000,
      state: {
        id: 'tab-owner-attached',
        url: 'https://docs.google.com/document/d/123/edit',
        title: 'Owner Doc',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        splitMode: true,
      },
    };
    host.tabs.set('tab-owner-attached', ownerTab);
    host.tabOrder = ['tab-owner-attached'];
    host.activeTabId = 'tab-owner-attached';
    host.automationTabId = 'tab-owner-attached';

    const issued = await mintActorAttachment(registry, 'tab-owner-attached', 88001, ownerTab.state.url);
    await host.runHibernationSweep();

    assert.equal(registry.getRecord(issued.launch.attachmentId)?.state, 'revoked');
    assert.equal(host.automationTabId, null, 'stale automation latch is cleared');
    assert.equal(ownerTab.deadOwnerAt, undefined, 'owner-opened tab never gets deadOwnerAt');
    assert.notEqual(ownerTab.state.hibernated, true, 'Google Docs 20m floor still protects owner-opened tab');
    assert.equal(ownerTab.state.splitMode, true);
    assert.equal(desktop.wc.isDestroyed(), false);
    assert.equal(mobile.wc.isDestroyed(), false);

    // Even when the owner-opened tab later sleeps due to normal idle past 20m, its splitMode stays intact.
    ownerTab.lastActiveAt = Date.now() - 25 * 60_000;
    ownerTab.agentActivityAt = Date.now() - 25 * 60_000;
    host.hostHiddenSince = Date.now() - 25 * 60_000;
    host.shell.shownToUser = false;
    await host.runHibernationSweep();
    assert.equal(ownerTab.state.hibernated, true);
    assert.equal(ownerTab.state.splitMode, true, 'owner splitMode is preserved when hibernating without deadOwnerAt');
  });

  it('rebuilds mobileView with live mobileOsPid when splitMode hibernate aborts on desktop beforeunload veto or focus change', async () => {
    const wireMobileRebuild = (host: any) => {
      let nextMockId = 700;
      const loadedUrls: string[] = [];
      const layoutCalls = { count: 0 };
      const rebuiltViews: any[] = [];
      host.recreateMobileView = (_tabId: string, tab: NativeTabRecord) => {
        const mock = makeMockWebContents({
          id: ++nextMockId,
          osPid: 7000 + nextMockId,
          kind: 'mobile',
          url: 'about:blank',
        });
        const origLoad = mock.wc.loadURL.bind(mock.wc);
        mock.wc.loadURL = async (u: string) => {
          loadedUrls.push(u);
          return origLoad(u);
        };
        tab.mobileView = mock.view;
        rebuiltViews.push(mock.view);
        return mock.view;
      };
      host.attachTabView = (view: unknown) => {
        if (view && !host.shell.surface.children.includes(view)) {
          host.shell.surface.children.push(view);
        }
      };
      host.updateLayout = () => {
        layoutCalls.count += 1;
      };
      return { loadedUrls, layoutCalls, rebuiltViews };
    };

    // Case A: mobile closes cleanly, then desktop vetoes beforeunload.
    {
      const { host, attachedChildren } = createHostWithShell({ focused: false, shownToUser: false });
      const { loadedUrls, layoutCalls, rebuiltViews } = wireMobileRebuild(host);
      const desktop = makeMockWebContents({ id: 70, osPid: 7101, kind: 'desktop', vetoUnload: true, url: 'https://shop.example.com/a' });
      const mobile = makeMockWebContents({ id: 71, osPid: 7102, kind: 'mobile', url: 'https://shop.example.com/a' });
      attachedChildren.push(desktop.view, mobile.view);
      host.tabs.set('tab-veto', {
        view: desktop.view,
        mobileView: mobile.view,
        focusedPane: 'desktop',
        lastActiveAt: Date.now() - 15 * 60_000,
        state: {
          id: 'tab-veto',
          url: 'https://shop.example.com/a',
          title: 'Veto Tab',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1,
          splitMode: true,
        },
      });
      host.tabOrder = ['tab-veto'];
      host.activeTabId = 'tab-veto';
      host.hostHiddenSince = Date.now() - 15 * 60_000;

      const slept = await host.hibernateTab('tab-veto', { skipIdleCheck: true });
      assert.equal(slept, false);
      assert.equal(desktop.wc.isDestroyed(), false);
      assert.equal(mobile.wc.isDestroyed(), true);
      assert.equal(rebuiltViews.length, 1);
      assert.equal(loadedUrls.at(-1), 'https://shop.example.com/a');
      assert.equal(attachedChildren.includes(rebuiltViews[0]), true);
      assert.ok(layoutCalls.count >= 1);
      const row = host.getTabList().find((r: any) => r.id === 'tab-veto');
      assert.equal(typeof row.mobileOsPid, 'number');
      assert.ok(row.mobileOsPid > 0, 'mobileOsPid must not stay null after veto rollback');
    }

    // Case B: mobile closes cleanly, then window gains focus so canStillHibernate() turns false before desktop closes.
    {
      let focusedNow = false;
      const { host, attachedChildren } = createHostWithShell({ focused: false, shownToUser: true });
      host.shell.window.isFocused = () => focusedNow;
      const { loadedUrls, rebuiltViews } = wireMobileRebuild(host);
      const closeOrder: Array<{ kind: string }> = [];
      const desktop = makeMockWebContents({ id: 72, osPid: 7103, kind: 'desktop', onCloseOrder: closeOrder, url: 'https://shop.example.com/b' });
      const mobile = makeMockWebContents({ id: 73, osPid: 7104, kind: 'mobile', onCloseOrder: closeOrder, url: 'https://shop.example.com/b' });
      const origMobileClose = mobile.wc.close.bind(mobile.wc);
      mobile.wc.close = () => {
        origMobileClose();
        focusedNow = true;
      };
      attachedChildren.push(desktop.view, mobile.view);
      host.tabs.set('tab-focus-abort', {
        view: desktop.view,
        mobileView: mobile.view,
        focusedPane: 'desktop',
        mintedByAutomation: true,
        deadOwnerAt: Date.now() - 10_000,
        lastActiveAt: Date.now() - 10 * 60_000,
        state: {
          id: 'tab-focus-abort',
          url: 'https://shop.example.com/b',
          title: 'Abort Tab',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1,
          splitMode: true,
        },
      });
      host.tabOrder = ['tab-focus-abort'];
      host.activeTabId = 'tab-focus-abort';

      const slept = await host.hibernateTab('tab-focus-abort', { skipIdleCheck: true });
      assert.equal(slept, false);
      assert.deepEqual(closeOrder, [{ kind: 'mobile' }], 'desktop must not be closed once focus flipped');
      assert.equal(desktop.wc.isDestroyed(), false);
      assert.equal(rebuiltViews.length, 1);
      assert.equal(loadedUrls.at(-1), 'https://shop.example.com/b');
      const row = host.getTabList().find((r: any) => r.id === 'tab-focus-abort');
      assert.ok(typeof row.mobileOsPid === 'number' && row.mobileOsPid > 0);
    }

    // Case C: half-slept live-desktop record missing mobileView is repaired by ensureTabAwake and trySwitchTab without touching desktop view.
    {
      const { host, attachedChildren } = createHostWithShell({ focused: true, shownToUser: true });
      const { loadedUrls, layoutCalls, rebuiltViews } = wireMobileRebuild(host);
      host.reassertPresentedView = () => {};
      host.applyTabThrottling = () => {};
      host.setChromeQuietMode = () => {};
      host.resumeIdleMedia = () => {};
      host.userInputRecentlySeen = () => false;
      host.tabByWebContents = new WeakMap();
      host.setWebContentsThrottling = () => {};
      host.liveViewContents = (v: any) => v?.webContents;
      host.backgroundThrottlingFor = () => false;
      host.isTabViewAttached = (v: unknown) => attachedChildren.includes(v);

      const desktopHalf = makeMockWebContents({ id: 74, osPid: 7105, url: 'https://shop.example.com/half' });
      host.tabs.set('tab-half', {
        view: desktopHalf.view,
        mobileView: undefined,
        focusedPane: 'desktop',
        lastActiveAt: Date.now(),
        state: {
          id: 'tab-half',
          url: 'https://shop.example.com/half',
          title: 'Half Split',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1,
          splitMode: true,
        },
      });
      host.tabOrder = ['tab-half'];
      host.activeTabId = 'tab-half';

      assert.equal(host.ensureTabAwake('tab-half'), true);
      assert.equal(host.tabs.get('tab-half').view, desktopHalf.view, 'live desktop view is preserved');
      assert.equal(rebuiltViews.length, 1);
      assert.equal(loadedUrls.at(-1), 'https://shop.example.com/half');
      assert.equal(attachedChildren.includes(rebuiltViews[0]), true);

      // Now clear mobileView again and switch to it via trySwitchTab.
      host.tabs.get('tab-half').mobileView = undefined;
      host.activeTabId = '';
      const sw = host.trySwitchTab('tab-half', { plane: 'user' });
      assert.equal(sw.ok, true);
      assert.equal(host.tabs.get('tab-half').view, desktopHalf.view);
      assert.equal(rebuiltViews.length, 2);
      assert.equal(attachedChildren.includes(rebuiltViews[1]), true);
      assert.ok(layoutCalls.count >= 2);
    }
  });

  it('wakes a hibernated tab cleanly before measuring or acting on all 7 automation/devtools entry points', async () => {
    const tabs = new Map<string, NativeTabRecord>();
    const docGens = new Map<string, number>([['tab-wake7', 1]]);
    const tabReadyWaits = new Map<string, Promise<boolean>>();
    let nextWcId = 800;
    let wakeCalls = 0;

    const host: any = Object.create(NativeTabHost.prototype);
    host.tabs = tabs;
    host.tabOrder = ['tab-wake7'];
    host.activeTabId = 'tab-wake7';
    host.automationTabId = 'tab-wake7';
    host.documentGenerations = docGens;
    host.semanticDocumentGenerations = new Map<string, number>([['tab-wake7:desktop', 1]]);
    host.crossDocumentGenerations = new Map<string, number>([['tab-wake7:desktop', 1]]);
    host.mutationRevisions = new Map<string, number>([['tab-wake7', 1]]);
    host.tabReadyWaits = tabReadyWaits;
    host.lastNavigationFailures = new Map();
    host.admittedLocalFileUrls = new Map();
    host.semanticRefRegistry = new SemanticRefRegistry();
    host.shell = {
      shownToUser: true,
      surface: { children: [], addChildView: () => {}, removeChildView: () => {} },
      window: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isMaximized: () => false, isFocused: () => false },
    };
    host.broadcastState = () => {};
    host.schedulePersist = () => {};
    host.updateLayout = () => {};
    host.noteVisualActivity = () => {};
    host.withTabAgentWorking = async (_id: string, fn: () => Promise<unknown>) => fn();
    host.withAgentInput = async (fn: () => Promise<unknown>) => fn();
    host.withPaintingSurface = async (_id: string, _p: string, fn: () => Promise<unknown>) => fn();
    host.runWithAttachedTabView = async (_v: unknown, fn: () => Promise<unknown>) => fn();
    host.runTargetOperation = async (_id: string, _p: string, fn: () => Promise<unknown>) => fn();
    host.getInputScale = () => 1;
    host.recreateDesktopView = (tabId: string, tab: NativeTabRecord) => {
      wakeCalls += 1;
      const mock = makeMockWebContents({ id: ++nextWcId, url: tab.state.url });
      mock.wc.on('did-stop-loading', () => {
        tab.state.isLoading = false;
      });
      tab.view = mock.view;
      return mock.view;
    };

    const devToolsHost = new TabDevToolsHost({
      getTabWebContents: (tabId, paneId) => host.getTabWebContents(tabId, paneId),
      getTabRecord: (tabId) => tabs.get(tabId),
      ensureTabReady: (tabId, timeoutMs) => host.ensureTabReady(tabId, timeoutMs),
      getActiveTabId: () => host.activeTabId,
      getAllTabs: () => tabs.entries(),
      broadcastState: () => {},
      getTabTerminalSession: () => undefined,
      visibleTerminalSessions: () => [],
      resolveTargetWorkspace: () => '',
      resolveAnnotationWorkspace: () => '',
      createTab: () => 'tab-wake7',
      withTabAgentWorking: async (_id, fn) => fn(),
      runWithAttachedTabView: async (_v, fn) => fn(),
      getTabContentBounds: () => ({ width: 1280, height: 800 }),
      getSemanticDocumentGeneration: (id) => host.semanticDocumentGenerations.get(`${id}:desktop`) || 1,
      getLegacyDocumentGeneration: (id) => docGens.get(id) || 1,
      getMutationRevision: (id) => host.mutationRevisions.get(id) || 1,
      getTabUrl: (id) => tabs.get(id)?.state.url || '',
      isTabViewAttached: () => true,
      isWindowRenderable: () => true,
      getWindowPresentationState: () => ({ visible: true, minimized: false, maximized: false, focused: false }),
      applyTabDeviceEmulation: () => {},
    });
    const automationHost = new TabAutomationHost({
      getTabWebContents: (tabId, paneId) => host.getTabWebContents(tabId, paneId),
      getTabRecord: (tabId) => tabs.get(tabId),
      ensureTabReady: (tabId, timeoutMs) => host.ensureTabReady(tabId, timeoutMs),
      getAutomationTabId: () => 'tab-wake7',
      getActiveTabId: () => 'tab-wake7',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: (id) => host.semanticDocumentGenerations.get(`${id}:desktop`) || 1,
      getCrossDocumentGeneration: (id) => host.crossDocumentGenerations.get(`${id}:desktop`) || 1,
      getLegacyDocumentGeneration: (id) => docGens.get(id) || 1,
      semanticRefRegistry: host.semanticRefRegistry,
      runTargetOperation: async (_id, _p, fn) => fn(),
      broadcastState: () => {},
      syncFrameBackdrop: () => {},
      getAllTabs: () => tabs.entries(),
      tabDevToolsHost: devToolsHost,
      navigateAndWait: (id, url, wait) => host.navigateAndWait(id, url, wait),
    });

    tabs.set('tab-wake7', {
      view: undefined,
      focusedPane: 'desktop',
      lastActiveAt: Date.now() - 15 * 60_000,
      state: {
        id: 'tab-wake7',
        url: 'https://shop.example.com/pdp',
        title: 'Sleeping PDP',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        hibernated: true,
      },
    });

    const sleepAgain = () => {
      const rec = tabs.get('tab-wake7')!;
      rec.view = undefined;
      rec.state.hibernated = true;
    };

    const dragRes = await automationHost.agentDrag({ fromX: 10, fromY: 10, toX: 100, toY: 100, tabId: 'tab-wake7' });
    assert.equal(dragRes.success, true);
    assert.equal(wakeCalls, 1);

    sleepAgain();
    const styleRes = await automationHost.inspectStyles({ selector: '#buy', tabId: 'tab-wake7' });
    assert.deepEqual(styleRes, { matched: true });
    assert.equal(wakeCalls, 2);

    sleepAgain();
    const regionRes = await automationHost.inspectRegion({ selector: '#buy', tabId: 'tab-wake7' });
    assert.deepEqual(regionRes, { matched: true });
    assert.equal(wakeCalls, 3);

    sleepAgain();
    const fontRes = await automationHost.inspectFont({ selector: '#buy', tabId: 'tab-wake7' });
    assert.equal(typeof fontRes.summary, 'string');
    assert.ok(fontRes.rendered && typeof fontRes.rendered === 'object');
    assert.equal(wakeCalls, 4);

    sleepAgain();
    const globalRes = await automationHost.inspectPageGlobal({ propertyChain: 'location.href', tabId: 'tab-wake7' });
    assert.notEqual(globalRes, undefined);
    assert.equal(wakeCalls, 5);

    sleepAgain();
    const surface = await devToolsHost.readRenderSurface('tab-wake7');
    assert.equal(surface.vw, 1280);
    assert.equal(wakeCalls, 6);

    sleepAgain();
    const overrideRes = await devToolsHost.withDeviceMetricsOverride('tab-wake7', { width: 800, height: 600 }, async () => 'ok');
    assert.equal(overrideRes, 'ok');
    assert.equal(wakeCalls, 7);
    assert.equal(tabs.get('tab-wake7')!.state.hibernated, false);
  });

  it('stamps lastUploadActivityAt only for valid upload/drop calls that succeed', async () => {
    const { host } = createHostWithShell({ focused: true, shownToUser: true });
    host.admitAgentAction = () => () => {};
    const rec: NativeTabRecord = {
      view: makeMockWebContents({ id: 90, osPid: 9900 }).view,
      focusedPane: 'desktop',
      lastActiveAt: Date.now(),
      state: {
        id: 'tab-up',
        url: 'https://studio.example.com/',
        title: 'Studio',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
      },
    };
    host.tabs.set('tab-up', rec);
    host.activeTabId = 'tab-up';

    let nextSuccess = true;
    host.getAutomationHost = () => ({
      uploadFileInput: async () => ({ success: nextSuccess, uploadedCount: nextSuccess ? 1 : 0 }),
      dropFiles: async () => ({ success: nextSuccess, droppedCount: nextSuccess ? 1 : 0 }),
    });

    await host.uploadFileInput({ refOrSelector: '', filePaths: ['/tmp/a.mp4'], tabId: 'tab-up' });
    assert.equal(rec.lastUploadActivityAt, undefined, 'empty selector must not stamp lastUploadActivityAt');

    await host.dropFiles({ refOrSelector: '#drop', filePaths: [], tabId: 'tab-up' });
    assert.equal(rec.lastUploadActivityAt, undefined, 'empty filePaths must not stamp lastUploadActivityAt');

    nextSuccess = false;
    await host.uploadFileInput({ refOrSelector: '#file', filePaths: ['/tmp/a.mp4'], tabId: 'tab-up' });
    assert.equal(rec.lastUploadActivityAt, undefined, 'failed upload must not stamp lastUploadActivityAt');

    nextSuccess = true;
    await host.uploadFileInput({ refOrSelector: '#file', filePaths: ['/tmp/a.mp4'], tabId: 'tab-up' });
    assert.equal(typeof rec.lastUploadActivityAt, 'number');

    const beforeDrop = rec.lastUploadActivityAt!;
    nextSuccess = false;
    await host.dropFiles({ refOrSelector: '#drop', filePaths: ['/tmp/b.mp4'], tabId: 'tab-up' });
    assert.equal(rec.lastUploadActivityAt, beforeDrop, 'failed drop preserves prior timestamp without bumping');

    nextSuccess = true;
    await new Promise((r) => setTimeout(r, 5));
    await host.dropFiles({ refOrSelector: '#drop', filePaths: ['/tmp/b.mp4'], tabId: 'tab-up' });
    assert.ok(rec.lastUploadActivityAt! >= beforeDrop);
  });
});
