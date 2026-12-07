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
});
