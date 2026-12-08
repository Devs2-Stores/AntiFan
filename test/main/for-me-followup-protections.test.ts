/**
 * Protections scoped strictly to the personal-owner ("For Me") workspace:
 * 1. Keep the presented/active tab awake across idle and urgent memory-pressure discard,
 *    while still discarding silent background tabs.
 * 2. Never attach `wc.debugger` or `FirstPartyNetworkTracker` on personal-owner tabs.
 * 3. Never emit personal-owner URLs, origins, hosts, paths, titles, frame names, or URL
 *    discard floors into lifecycle logs, console warnings, process metrics, or diagnostics.
 */
import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installElectronStub } from '../support/electron-stub';
import type { IdleTabDiscardCandidate } from '../../src/main/browser/idle-tab-discard';
import type { TabDevToolsHost } from '../../src/main/browser/tab-devtools-host';
import type { UrgentDiscardHost } from '../../src/main/browser/memory-pressure-discard';
import type { LiveTabSummary } from '../../src/main/diagnostics/child-process-gone';
import type { DiagnosticsMemoryProviders } from '../../src/main/tools/diagnostics-capabilities';

const isolatedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-forme-followup-test-'));
const isolatedRuntimeDir = path.join(isolatedDataRoot, 'runtime');
const isolatedConfigDir = path.join(isolatedDataRoot, 'config');
const isolatedUserDataDir = path.join(isolatedDataRoot, 'userData');
fs.mkdirSync(isolatedRuntimeDir, { recursive: true });
fs.mkdirSync(isolatedConfigDir, { recursive: true });
fs.mkdirSync(isolatedUserDataDir, { recursive: true });

const prevEnv: Record<string, string | undefined> = {};
for (const key of ['ANTIFAN_DATA_ROOT', 'ANTIFAN_RUNTIME_DIR', 'ANTIFAN_CONFIG_DIR', 'ANTIFAN_USER_DATA']) {
  prevEnv[key] = process.env[key];
}
process.env.ANTIFAN_DATA_ROOT = isolatedDataRoot;
process.env.ANTIFAN_RUNTIME_DIR = isolatedRuntimeDir;
process.env.ANTIFAN_CONFIG_DIR = isolatedConfigDir;
process.env.ANTIFAN_USER_DATA = isolatedUserDataDir;

installElectronStub();

interface FakeSessionHandle {
  setPermissionCheckHandler: (fn: ((wc: unknown, permission: string, origin: string) => boolean) | null) => void;
  setPermissionRequestHandler: (fn: ((wc: unknown, permission: string, cb: (allow: boolean) => void, details?: { requestingUrl?: string }) => void) | null) => void;
  getStoragePath: () => string;
  isPersistent: () => boolean;
  getUserAgent: () => string;
  setUserAgent: (ua: string) => void;
  webRequest: { onBeforeSendHeaders: (...args: unknown[]) => void };
  cookies: {
    get: () => Promise<unknown[]>;
    set: () => Promise<void>;
    flushStore: () => Promise<void>;
    on: () => void;
  };
  _checkHandler: ((wc: unknown, permission: string, origin: string) => boolean) | null;
  _requestHandler: ((wc: unknown, permission: string, cb: (allow: boolean) => void, details?: { requestingUrl?: string }) => void) | null;
}

function createFakeSession(partition: string): FakeSessionHandle {
  const folder = partition.startsWith('persist:') ? partition.slice('persist:'.length) : partition || 'default';
  const sess: FakeSessionHandle = {
    _checkHandler: null,
    _requestHandler: null,
    setPermissionCheckHandler: (fn) => {
      sess._checkHandler = fn;
    },
    setPermissionRequestHandler: (fn) => {
      sess._requestHandler = fn;
    },
    getStoragePath: () => path.join(isolatedUserDataDir, 'Partitions', folder),
    isPersistent: () => !partition || partition.startsWith('persist:'),
    getUserAgent: () => 'Mozilla/5.0 Chrome/134.0.0.0 Electron/43.0.0 Safari/537.36',
    setUserAgent: () => undefined,
    webRequest: { onBeforeSendHeaders: () => undefined },
    cookies: {
      get: async () => [],
      set: async () => undefined,
      flushStore: async () => undefined,
      on: () => undefined,
    },
  };
  return sess;
}

const electronMod = require('electron') as Record<string, unknown>;
const appEmitter = new EventEmitter();
const existingApp = electronMod.app as Record<string, unknown>;
electronMod.app = Object.assign(appEmitter, existingApp, {
  on: appEmitter.on.bind(appEmitter),
  once: appEmitter.once.bind(appEmitter),
  off: appEmitter.off.bind(appEmitter),
  emit: appEmitter.emit.bind(appEmitter),
  removeListener: appEmitter.removeListener.bind(appEmitter),
  removeAllListeners: appEmitter.removeAllListeners.bind(appEmitter),
  listenerCount: appEmitter.listenerCount.bind(appEmitter),
  getPath: () => isolatedUserDataDir,
});

const fakeSessions = new Map<string, FakeSessionHandle>();
const defaultFakeSession = createFakeSession('');
electronMod.session = {
  defaultSession: defaultFakeSession,
  fromPartition: (partition: string) => {
    let sess = fakeSessions.get(partition);
    if (!sess) {
      sess = createFakeSession(partition);
      fakeSessions.set(partition, sess);
    }
    return sess;
  },
};

let stubbedAllWebContents: unknown[] = [];
electronMod.webContents = {
  fromId: () => null,
  getAllWebContents: () => stubbedAllWebContents,
};

let viewWcQueue: unknown[] = [];
electronMod.WebContentsView = class StubWebContentsView {
  public webContents: unknown;
  constructor(opts?: { webContents?: unknown }) {
    this.webContents = opts?.webContents ?? viewWcQueue.shift() ?? {};
  }
  public setBackgroundColor(): void {}
  public setBounds(): void {}
  public getBounds() {
    return { x: 0, y: 0, width: 1200, height: 800 };
  }
};

// Load runtime modules strictly AFTER Electron stub and temp directories are wired.
const contracts = require('../../src/shared/control-plane-contracts') as typeof import('../../src/shared/control-plane-contracts');
const idleDiscardMod = require('../../src/main/browser/idle-tab-discard') as typeof import('../../src/main/browser/idle-tab-discard');
const memoryPressureMod = require('../../src/main/browser/memory-pressure-discard') as typeof import('../../src/main/browser/memory-pressure-discard');
const networkTrackerMod = require('../../src/main/browser/first-party-network-tracker') as typeof import('../../src/main/browser/first-party-network-tracker');
const nativeTabHostMod = require('../../src/main/browser/native-tab-host') as typeof import('../../src/main/browser/native-tab-host');
const browserPartitionMod = require('../../src/main/browser/browser-session-partition') as typeof import('../../src/main/browser/browser-session-partition');
const lifecycleLogMod = require('../../src/main/diagnostics/main-lifecycle-log') as typeof import('../../src/main/diagnostics/main-lifecycle-log');
const childProcessGoneMod = require('../../src/main/diagnostics/child-process-gone') as typeof import('../../src/main/diagnostics/child-process-gone');
const diagnosticsCapsMod = require('../../src/main/tools/diagnostics-capabilities') as typeof import('../../src/main/tools/diagnostics-capabilities');
const mainIndex = require('../../src/main/index') as typeof import('../../src/main/index');

const { PERSONAL_OWNER_PARTITION, PERSONAL_OWNER_PROJECT_ID } = contracts;
const { evaluateIdleTabDiscard } = idleDiscardMod;
const { createUrgentDiscard, URGENT_HIDDEN_MS } = memoryPressureMod;
const { FirstPartyNetworkTracker } = networkTrackerMod;
const { NativeTabHost } = nativeTabHostMod;
const { configureBrowserSessionPartition } = browserPartitionMod;
const { getLifecycleLogPath, lifecycleLogDrained, recordLifecycleEvent } = lifecycleLogMod;
const { describeChildProcessGone } = childProcessGoneMod;
const { buildDiagnosticsMemorySnapshot, FOR_ME_MEMORY_MASK_LABEL } = diagnosticsCapsMod;

const NORMAL_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000777';
const NORMAL_PARTITION = 'persist:profile-work-clean';

let nextWcNumericId = 1000;

interface MockWcHandle {
  wc: EventEmitter & Record<string, unknown>;
  debuggerAttachCalls: number;
  debuggerCommands: Array<{ method: string; params: unknown }>;
  getWindowOpenHandler: () => ((details: unknown) => unknown) | null;
}

function createMockWebContents(opts: {
  url: string;
  partition?: string;
  audible?: boolean;
  osPid?: number;
  loadUrlImpl?: (url: string) => Promise<void>;
  initiallyAttached?: boolean;
}): MockWcHandle {
  const wcEmitter = new EventEmitter();
  const dbgEmitter = new EventEmitter();
  let attached = Boolean(opts.initiallyAttached);
  let debuggerAttachCalls = 0;
  const debuggerCommands: Array<{ method: string; params: unknown }> = [];
  let windowOpenHandler: ((details: unknown) => unknown) | null = null;
  const wcId = nextWcNumericId++;
  const sessionObj = opts.partition ? (electronMod.session as { fromPartition: (p: string) => unknown }).fromPartition(opts.partition) : undefined;

  const wc = Object.assign(wcEmitter, {
    id: wcId,
    session: sessionObj,
    getURL: () => opts.url,
    getType: () => 'window',
    getOSProcessId: () => opts.osPid ?? wcId + 5000,
    isDestroyed: () => false,
    isCrashed: () => false,
    isCurrentlyAudible: () => Boolean(opts.audible),
    isDevToolsOpened: () => false,
    isFocused: () => false,
    invalidate: () => undefined,
    focus: () => undefined,
    getZoomFactor: () => 1,
    setZoomFactor: () => undefined,
    setUserAgent: () => undefined,
    setBackgroundThrottling: () => undefined,
    insertCSS: async () => 'css-key',
    removeInsertedCSS: () => undefined,
    executeJavaScript: async () => null,
    executeJavaScriptInIsolatedWorld: async () => [{ ok: true }],
    send: () => undefined,
    loadURL: opts.loadUrlImpl ?? (async () => undefined),
    stopFindInPage: () => undefined,
    setWindowOpenHandler: (fn: (details: unknown) => unknown) => {
      windowOpenHandler = fn;
    },
    close: () => {
      wcEmitter.emit('destroyed');
    },
    debugger: Object.assign(dbgEmitter, {
      isAttached: () => attached,
      attach: () => {
        debuggerAttachCalls += 1;
        attached = true;
      },
      detach: () => {
        attached = false;
        dbgEmitter.emit('detach', {}, 'target-closed');
      },
      sendCommand: async (method: string, params?: unknown) => {
        debuggerCommands.push({ method, params });
        return {};
      },
    }),
  });

  return {
    wc: wc as unknown as EventEmitter & Record<string, unknown>,
    get debuggerAttachCalls() {
      return debuggerAttachCalls;
    },
    debuggerCommands,
    getWindowOpenHandler: () => windowOpenHandler,
  };
}

interface HostTabSpec {
  id: string;
  url: string;
  title?: string;
  idleMs: number;
  audible?: boolean;
  partition?: string;
  tabProjectId?: string | null;
  popupOf?: string;
  splitMode?: boolean;
  osPid?: number;
  initiallyAttached?: boolean;
}

function buildTestHost(opts: {
  projectId: string;
  activeTabId: string;
  windowFocused?: boolean;
  windowVisible?: boolean;
  windowMinimized?: boolean;
  shownToUser?: boolean;
  tabs: HostTabSpec[];
}) {
  const winEmitter = new EventEmitter();
  const win = Object.assign(winEmitter, {
    isDestroyed: () => false,
    isVisible: () => opts.windowVisible ?? false,
    isMinimized: () => opts.windowMinimized ?? false,
    isFocused: () => opts.windowFocused ?? false,
    isMaximized: () => false,
  });

  const children: unknown[] = [];
  const wcHandles = new Map<string, MockWcHandle>();
  const mobileWcHandles = new Map<string, MockWcHandle>();
  const tabs = new Map<string, Record<string, unknown>>();
  const tabByWebContents = new WeakMap<object, unknown>();
  const ensureAttachedSpies: Array<{ tabId: string; paneId: string }> = [];

  for (const spec of opts.tabs) {
    const partition = spec.partition ?? (opts.projectId === PERSONAL_OWNER_PROJECT_ID ? PERSONAL_OWNER_PARTITION : NORMAL_PARTITION);
    const desktopHandle = createMockWebContents({
      url: spec.url,
      partition,
      audible: spec.audible,
      osPid: spec.osPid,
      initiallyAttached: spec.initiallyAttached,
    });
    wcHandles.set(spec.id, desktopHandle);
    const view = {
      webContents: desktopHandle.wc,
      setBounds: () => undefined,
      setBackgroundColor: () => undefined,
      getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    };

    let mobileView: { webContents: EventEmitter & Record<string, unknown>; setBounds: () => void; getBounds: () => { x: number; y: number; width: number; height: number } } | null = null;
    if (spec.splitMode) {
      const mHandle = createMockWebContents({ url: spec.url, partition, audible: spec.audible });
      mobileWcHandles.set(spec.id, mHandle);
      mobileView = {
        webContents: mHandle.wc,
        setBounds: () => undefined,
        getBounds: () => ({ x: 0, y: 0, width: 390, height: 844 }),
      };
    }

    const tabRecord: Record<string, unknown> = {
      ...(spec.tabProjectId !== undefined ? { projectId: spec.tabProjectId } : {}),
      lastActiveAt: Date.now() - spec.idleMs,
      agentActivityAt: 0,
      focusedPane: 'desktop',
      state: {
        id: spec.id,
        url: spec.url,
        title: spec.title ?? `Title-${spec.id}`,
        hibernated: false,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        isAudible: Boolean(spec.audible),
        partition,
        ...(spec.popupOf ? { popupOf: spec.popupOf } : {}),
        ...(spec.splitMode ? { splitMode: true } : {}),
      },
      view,
      mobileView,
    };
    tabs.set(spec.id, tabRecord);
    tabByWebContents.set(desktopHandle.wc, { tabId: spec.id, tab: tabRecord });
    if (mobileView) tabByWebContents.set(mobileView.webContents, { tabId: spec.id, tab: tabRecord });
  }

  const networkTracker = new FirstPartyNetworkTracker();
  const origEnsureAttached = networkTracker.ensureAttached.bind(networkTracker);
  networkTracker.ensureAttached = async (tabId: string, paneId: string, wc: Electron.WebContents, getUrl: () => string) => {
    ensureAttachedSpies.push({ tabId, paneId });
    return origEnsureAttached(tabId, paneId, wc, getUrl);
  };

  const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
  host.isDisposed = false;
  host.shell = {
    owner: { kind: 'project', projectId: opts.projectId },
    window: win,
    presentingWindow: win,
    capturePresentingWindow: win,
    surface: {
      children,
      addChildView: (v: unknown) => {
        if (!children.includes(v)) children.push(v);
      },
      removeChildView: (v: unknown) => {
        const idx = children.indexOf(v);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
    lentForCapture: false,
    shownToUser: opts.shownToUser ?? false,
  };
  host.tabs = tabs;
  host.tabOrder = opts.tabs.map((t) => t.id);
  host.activeTabId = opts.activeTabId;
  host.automationTabId = null;
  host.tabByWebContents = tabByWebContents;
  host.hibernatingTabIds = new Set<string>();
  host.unloadVetoedTabIds = new Set<string>();
  host.mediaFrozenTabs = new Map<string, string[]>();
  host.mediaFrozenMeta = new Map<string, { frozenAt: number; hadPlayingMedia: boolean }>();
  host.playingMediaPanes = new Set<string>();
  host.idleRefusalReasons = new Map<string, string>();
  host.urgentRefusedTabs = new Map<string, number>();
  host.popupOpenedAt = new Map<string, number>();
  host.lastNavigationFailures = new Map<string, unknown>();
  host.documentGenerations = new Map<string, number>();
  host.sessionTabPools = new Map<string, Set<string>>();
  host.tabPreviewUnsubscribers = new Map<string, () => void>();
  host.pendingEmulationDeferrals = new WeakMap();
  host.touchEmulationStates = new WeakMap();
  host.lastResurfaceAtMs = 0;
  host.hostWindowExplicitlyHidden = false;
  host.defaultUserAgent = 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36';
  host.networkTracker = networkTracker;
  host.controlPlane = undefined;
  host.devToolsHost = undefined;
  host.automationHost = undefined;
  host.resolveEffectiveIdleDiscardConfig = () => ({ enabled: true, idleMs: 60_000 });
  host.resolveLiveAgentIdleDiscardMs = () => 60_000;
  host.schedulePersist = () => undefined;
  host.broadcastState = () => undefined;
  host.hibernationBoundTabIds = () => new Set<string>();
  host.hibernationCdpBoundTabIds = () => new Set<string>();
  host.applyTabThrottling = () => undefined;
  host.detachIdleNetworkTrackers = () => undefined;
  host.reapOrphanBlankTabs = () => undefined;
  host.updateLayout = () => undefined;
  host.enforceZOrder = () => undefined;
  host.detachUnpresentedTabViews = () => undefined;
  host.layOutDetachedView = () => undefined;
  host.setWebContentsThrottling = () => undefined;
  host.getCapsuleId = () => undefined;
  host.getTabCapsuleId = () => undefined;
  host.capsuleManager = { getActive: () => undefined, list: () => [] };
  host.hasExactTab = (id: string) => tabs.has(id);
  host.adoptChildTab = () => true;
  host.switchTab = () => true;
  host.getPersonalActiveProfileId = () => 'Default';
  host.seedPersonalOwnerCookiesFromProfile = async () => ({
    seededCount: 0,
    alreadyHadCookies: true,
    sourcePartition: 'persist:profile-Default-clean',
    targetPartition: PERSONAL_OWNER_PARTITION,
  });
  host.clearInitialNavigationHistory = () => undefined;
  host.applySiteMute = () => undefined;
  host.setupGlobalShortcutsOnView = () => undefined;
  host.setupContextMenu = () => undefined;
  host.trackUserActivityOnView = () => undefined;
  host.createLoadCompletionWaiter = () => ({ promise: Promise.resolve(true), cancel: () => undefined });
  host.reload = () => true;
  host.reassertEmulationOnCommit = async () => undefined;

  return {
    host: host as unknown as Record<string, any> & {
      tabs: Map<string, any>;
      urgentDiscardCandidate: (now: number) => { tabId: string } | null;
      reloadAndWait: (tabId: string, timeoutMs?: number) => Promise<boolean>;
      getNetworkLog: (tabId: string) => Promise<unknown>;
      createTab: (url?: string, activate?: boolean, options?: Record<string, unknown>) => string;
    },
    win,
    children,
    wcHandles,
    mobileWcHandles,
    networkTracker,
    ensureAttachedSpies,
  };
}

async function readNewLifecycleLogSince(offsetBytes: number): Promise<string> {
  await lifecycleLogDrained();
  const logPath = getLifecycleLogPath();
  if (!logPath || !fs.existsSync(logPath)) return '';
  const content = fs.readFileSync(logPath, 'utf8');
  return Buffer.from(content, 'utf8').subarray(offsetBytes).toString('utf8');
}

function currentLifecycleLogByteSize(): number {
  const logPath = getLifecycleLogPath();
  if (!logPath || !fs.existsSync(logPath)) return 0;
  return fs.statSync(logPath).size;
}

before(async () => {
  recordLifecycleEvent('test.suiteBoot', { suite: 'for-me-followup-protections' });
  await lifecycleLogDrained();
});

after(async () => {
  await lifecycleLogDrained();
  for (const [key, val] of Object.entries(prevEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  fs.rmSync(isolatedDataRoot, { recursive: true, force: true });
});

describe('For Me active tab discard and urgent discard protections', () => {
  it('evaluateIdleTabDiscard refuses active personal-owner tabs with personal-owner-active', () => {
    const decision = evaluateIdleTabDiscard(
      {
        id: 'forme-active',
        url: 'https://for-me-secret-bank.example/dashboard',
        isVisible: false,
        isPersonalOwnerActive: true,
        lastActiveAt: 1_000,
      } as unknown as IdleTabDiscardCandidate,
      { now: 600_000, idleMs: 60_000, enabled: true },
    );
    assert.deepEqual(decision, { discard: false, reason: 'personal-owner-active' });
  });

  it('never discards For Me active tab during idle sweep or urgent discard when unfocused, hidden, minimized, or about:blank', async () => {
    const idleMs = 15 * 60_000;
    const { host } = buildTestHost({
      projectId: PERSONAL_OWNER_PROJECT_ID,
      activeTabId: 'forme-active-blank',
      windowFocused: false,
      windowVisible: false,
      windowMinimized: true,
      shownToUser: false,
      tabs: [
        { id: 'forme-active-blank', url: 'about:blank', idleMs, audible: false },
        { id: 'forme-bg-audible', url: 'https://for-me-audio.example/stream', idleMs, audible: true },
        { id: 'forme-bg-silent', url: 'https://for-me-bg-sleep.example/page', idleMs, audible: false },
      ],
    });

    const baseNow = Date.now();
    // Window has already been hidden past idleMs so active/background eligibility matches real timing.
    host.hostHiddenSince = baseNow - idleMs;

    // Background silent tab may be selected by urgentDiscardCandidate, NEVER the active tab.
    const candidate1 = host.urgentDiscardCandidate(baseNow);
    assert.equal(candidate1?.tabId, 'forme-bg-silent');

    // Run urgent discard via createUrgentDiscard -> background silent tab discards; active tab must remain excluded.
    const urgent = createUrgentDiscard({
      now: () => baseNow,
      memoryLevel: () => 'critical',
      commitAlarmed: () => false,
      hosts: () => [host as unknown as UrgentDiscardHost],
    });
    await urgent.sample();

    const tabsMap = host.tabs as Map<string, { state: { hibernated?: boolean } }>;
    assert.equal(tabsMap.get('forme-bg-silent')?.state.hibernated, true);
    assert.equal(tabsMap.get('forme-active-blank')?.state.hibernated, false);
    assert.equal(tabsMap.get('forme-bg-audible')?.state.hibernated, false);

    // Even after the background tab is hibernated and time advances well past URGENT_HIDDEN_MS, urgentDiscardCandidate must return null.
    assert.equal(host.urgentDiscardCandidate(baseNow + URGENT_HIDDEN_MS + 30_000), null);

    // Force-probing hibernateTab or running idle sweep must still leave the active For Me tab awake.
    assert.equal(await (host as any).hibernateTab('forme-active-blank', { skipIdleCheck: true }), false);
    assert.equal(tabsMap.get('forme-active-blank')?.state.hibernated, false);

    await (host as any).runHibernationSweep();
    assert.equal(tabsMap.get('forme-active-blank')?.state.hibernated, false);
    assert.equal(tabsMap.get('forme-bg-audible')?.state.hibernated, false);
  });

  it('control: ordinary project active tab on hidden unfocused window still discards under sweep and urgent discard', async () => {
    const idleMs = 15 * 60_000;
    const { host } = buildTestHost({
      projectId: NORMAL_PROJECT_ID,
      activeTabId: 'normal-active',
      windowFocused: false,
      windowVisible: false,
      windowMinimized: false,
      shownToUser: false,
      tabs: [{ id: 'normal-active', url: 'https://shop.example/product', idleMs, audible: false }],
    });

    const baseNow = Date.now();
    host.hostHiddenSince = baseNow - idleMs;
    const candidate = host.urgentDiscardCandidate(baseNow);
    assert.equal(candidate?.tabId, 'normal-active');

    await (host as any).runHibernationSweep();
    const tabsMap = host.tabs as Map<string, { state: { hibernated?: boolean } }>;
    assert.equal(tabsMap.get('normal-active')?.state.hibernated, true);
  });
});

describe('For Me debugger.attach and network tracker suppression', () => {
  it('blocks debugger.attach and networkTracker.ensureAttached across all For Me entry points', async () => {
    const { host, wcHandles, mobileWcHandles, networkTracker, ensureAttachedSpies } = buildTestHost({
      projectId: PERSONAL_OWNER_PROJECT_ID,
      activeTabId: 'forme-main',
      tabs: [
        {
          id: 'forme-main',
          url: 'https://for-me-secret-bank.example/account',
          idleMs: 0,
          splitMode: true,
        },
      ],
    });
    const tabRecord = (host.tabs as Map<string, any>).get('forme-main');
    const desktopHandle = wcHandles.get('forme-main')!;
    const mobileHandle = mobileWcHandles.get('forme-main')!;
    const wc = desktopHandle.wc as unknown as Electron.WebContents;
    const mobileWc = mobileHandle.wc as unknown as Electron.WebContents;

    // 1. setupTabWebContentsEvents (must neither armJsDialogs nor attach networkTracker)
    (host as any).setupTabWebContentsEvents('forme-main', tabRecord.view, tabRecord.state, 'desktop');

    // 2. Direct TabDevToolsHost.armJsDialogs + simulated detach event re-arm check
    const devToolsHost = (host as any).getDevToolsHost() as TabDevToolsHost;
    devToolsHost.armJsDialogs(wc);
    (desktopHandle.wc.debugger as EventEmitter).emit('detach', {}, 'target-closed');
    await new Promise((r) => setImmediate(r));

    // 3. Direct TabDevToolsHost.sendCdpCommand must refuse without attaching
    await assert.rejects(
      () => devToolsHost.sendCdpCommand(wc, 'Runtime.evaluate', { expression: '1+1' }),
      /For Me/i,
    );

    // 4. reloadAndWait (both desktop & mobile split panes) must not call networkTracker.ensureAttached or attach debugger
    const reloadOk = await host.reloadAndWait('forme-main', 5000);
    assert.equal(reloadOk, true);

    // 5. getNetworkLog must reject with For Me lock error without attaching
    await assert.rejects(() => host.getNetworkLog('forme-main'), /For Me/i);
    assert.equal(ensureAttachedSpies.length, 0, 'NativeTabHost must never invoke networkTracker.ensureAttached for For Me');

    // 6. FirstPartyNetworkTracker.ensureAttached direct guard (even if invoked directly, must bail without attaching)
    await networkTracker.ensureAttached('forme-main', 'desktop', wc, () => 'https://for-me-secret-bank.example/');
    await networkTracker.ensureAttached('forme-main', 'mobile', mobileWc, () => 'https://for-me-secret-bank.example/');
    assert.equal(networkTracker.isAttached('forme-main', 'desktop'), false);
    assert.equal(networkTracker.isAttached('forme-main', 'mobile'), false);

    // 7. CDP emulation & viewport helpers
    assert.equal(await (host as any).applyCdpDeviceEmulationStateNow(wc, null, 1), true);
    assert.equal(
      await (host as any).applyCdpDeviceEmulationStateNow(wc, { id: 'iphone-15', width: 390, height: 844, category: 'mobile', mobile: true }, 1),
      false,
    );
    await (host as any).applyCdpTouchEmulationState(wc, true);
    await (host as any).settleAfterViewportChange(wc, 390);
    await assert.rejects(() => (host as any).applyCdpScrollbarsHidden(wc, true, 'forme-main'), /VIEWPORT_NOT_APPLIED|For Me/i);

    // 8. TabAutomationHost trusted pointer/typing helpers must refuse without debugger.attach
    const automationHost = (host as any).getAutomationHost() as unknown as Record<string, (...args: unknown[]) => Promise<{ success: boolean }>>;
    const clickRes = await automationHost.executeTrustedClick!(wc, undefined, 10, 20);
    const hoverRes = await automationHost.executeTrustedHover!(wc, undefined, 10, 20);
    const typeRes = await automationHost.executeTrustedType!(wc, 'focus()', 'secret-value');
    assert.equal(clickRes.success, false);
    assert.equal(hoverRes.success, false);
    assert.equal(typeRes.success, false);

    assert.equal(desktopHandle.debuggerAttachCalls, 0, 'For Me desktop WebContents must never call debugger.attach');
    assert.equal(mobileHandle.debuggerAttachCalls, 0, 'For Me mobile WebContents must never call debugger.attach');
    assert.equal(desktopHandle.debuggerCommands.length, 0);
    assert.equal(mobileHandle.debuggerCommands.length, 0);
  });

  it('control: ordinary project tab still attaches debugger in armJsDialogs, reloadAndWait, and networkTracker', async () => {
    const { host, wcHandles, ensureAttachedSpies } = buildTestHost({
      projectId: NORMAL_PROJECT_ID,
      activeTabId: 'normal-tab',
      tabs: [{ id: 'normal-tab', url: 'https://storefront.example/', idleMs: 0 }],
    });
    const tabRecord = (host.tabs as Map<string, any>).get('normal-tab');
    const handle = wcHandles.get('normal-tab')!;
    const wc = handle.wc as unknown as Electron.WebContents;

    (host as any).setupTabWebContentsEvents('normal-tab', tabRecord.view, tabRecord.state, 'desktop');
    assert.equal(handle.debuggerAttachCalls, 1);

    // setupTabWebContentsEvents attaches async ensureAttached; flush microtask queue
    await new Promise((r) => setImmediate(r));
    assert.ok(ensureAttachedSpies.some((s) => s.tabId === 'normal-tab'));

    const devToolsHost = (host as any).getDevToolsHost() as TabDevToolsHost;
    (handle.wc.debugger as { detach: () => void }).detach();
    await new Promise((r) => setImmediate(r));
    assert.equal(handle.debuggerAttachCalls >= 2, true, 'ordinary project re-arms dialog debugger on detach');

    // Also confirm direct sendCdpCommand succeeds on ordinary project WebContents
    await devToolsHost.sendCdpCommand(wc, 'Runtime.evaluate', { expression: '1+1' });
    assert.ok(handle.debuggerCommands.some((c) => c.method === 'Runtime.evaluate'));
  });
});

describe('For Me log and diagnostics redaction across all reachable sinks', () => {
  it('never writes URL, host, origin, path, frameName, title, or effectiveIdleMs for For Me into main.log or console warnings', async () => {
    const CANARY_HOST = 'for-me-canary-vault.example';
    const CANARY_URL = `https://${CANARY_HOST}/private/account-secret?token=xyz`;
    const CANARY_OAUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=for-me-oauth-canary';
    const CANARY_DOCS_URL = 'https://docs.google.com/document/d/for-me-canary-doc-id/edit';
    const CANARY_TITLE = 'For Me Secret Bank Vault Title';
    const CANARY_FRAME = 'ForMeSecretPopupFrame';
    const CANARY_LOAD_ERR_URL = `https://${CANARY_HOST}/broken-initial-route`;

    const logStartOffset = currentLifecycleLogByteSize();
    const capturedWarns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      capturedWarns.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' '));
    };

    try {
      const { host, wcHandles, children } = buildTestHost({
        projectId: PERSONAL_OWNER_PROJECT_ID,
        activeTabId: 'forme-active-resurface',
        windowFocused: false,
        windowVisible: true,
        windowMinimized: false,
        shownToUser: false,
        tabs: [
          {
            id: 'forme-active-resurface',
            url: CANARY_URL,
            title: CANARY_TITLE,
            idleMs: 0,
            osPid: 41001,
          },
          {
            id: 'forme-bg-discard',
            url: CANARY_URL,
            title: CANARY_TITLE,
            idleMs: 10 * 60_000,
            osPid: 41002,
          },
          {
            id: 'forme-bg-docs',
            url: CANARY_DOCS_URL,
            title: 'Canary Private Doc',
            idleMs: 90_000, // > 60s default, < 20m Google Docs floor -> would emit effectiveIdleMs if not redacted
            osPid: 41003,
          },
          {
            id: 'forme-oauth-popup',
            url: CANARY_OAUTH_URL,
            title: 'OAuth Canary',
            idleMs: 0,
            popupOf: 'forme-active-resurface',
            osPid: 41004,
          },
        ],
      });

      const activeTab = (host.tabs as Map<string, any>).get('forme-active-resurface');
      const bgDiscardTab = (host.tabs as Map<string, any>).get('forme-bg-discard');
      const popupTab = (host.tabs as Map<string, any>).get('forme-oauth-popup');
      const activeWc = wcHandles.get('forme-active-resurface')!.wc;

      // 1. presentedViewResurfaced + presentedViewReattached + deduped skip
      assert.equal((host as any).resurfacePresentedView('focus', 250), true);
      assert.equal(children.includes(activeTab.view), true);
      assert.equal((host as any).resurfacePresentedView('focus', 50), false);

      // 2. setupTabWebContentsEvents -> window.open decisions (new-tab & oauth popup)
      (host as any).setupTabWebContentsEvents('forme-active-resurface', activeTab.view, activeTab.state, 'desktop');
      const openHandler = wcHandles.get('forme-active-resurface')!.getWindowOpenHandler();
      assert.equal(typeof openHandler, 'function');
      viewWcQueue.push(createMockWebContents({ url: CANARY_URL, partition: PERSONAL_OWNER_PARTITION }).wc);
      openHandler!({
        url: CANARY_URL,
        frameName: CANARY_FRAME,
        disposition: 'foreground-tab',
        features: '',
      });

      const popupWcHandle = createMockWebContents({ url: CANARY_OAUTH_URL, partition: PERSONAL_OWNER_PARTITION });
      const oauthRes = openHandler!({
        url: CANARY_OAUTH_URL,
        frameName: CANARY_FRAME,
        disposition: 'new-window',
        features: 'width=500,height=600',
      }) as { createWindow?: (opts: Record<string, unknown>) => unknown };
      if (typeof oauthRes?.createWindow === 'function') {
        oauthRes.createWindow({ webContents: popupWcHandle.wc, webPreferences: {} });
      }
      await new Promise((r) => setImmediate(r));

      // 3. idleDiscardRefused (Docs URL >60s <20m) & tabDiscarded (bg-discard)
      await (host as any).runHibernationSweep();
      assert.equal(bgDiscardTab.state.hibernated, true);

      // 4. tabClosed & oauth.popup.closed telemetry
      (host as any).recordTabClosedTelemetry('forme-bg-discard', bgDiscardTab, 'user');
      (host as any).recordTabClosedTelemetry('forme-oauth-popup', popupTab, 'user');

      // 5. createTab initial load rejection warning
      const failingLoadWc = createMockWebContents({
        url: CANARY_LOAD_ERR_URL,
        partition: PERSONAL_OWNER_PARTITION,
        loadUrlImpl: async () => {
          throw new Error(`ERR_NAME_NOT_RESOLVED loading ${CANARY_LOAD_ERR_URL}`);
        },
      });
      viewWcQueue.push(failingLoadWc.wc);
      host.createTab(CANARY_LOAD_ERR_URL, false, { partition: PERSONAL_OWNER_PARTITION });
      await new Promise((r) => setTimeout(r, 20));

      // 6. permission.denied in For Me partition
      const permSess = configureBrowserSessionPartition(PERSONAL_OWNER_PARTITION) as unknown as FakeSessionHandle;
      permSess._checkHandler?.(activeWc, 'usb', CANARY_URL);
      permSess._requestHandler?.(activeWc, 'midi', () => undefined, { requestingUrl: CANARY_URL });

      // 7. Live render-process-gone listener on app
      (electronMod.app as unknown as EventEmitter).emit('render-process-gone', {}, activeWc, {
        reason: 'crashed',
        exitCode: 9,
      });

      // 8. Exported main/index helpers for render-process-gone, child-process-gone, WebContents roles, hotProcess
      const mainObj = mainIndex as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
      assert.equal(typeof mainObj.buildRenderProcessGoneLogRecord, 'function', 'buildRenderProcessGoneLogRecord must be exported');
      assert.equal(typeof mainObj.collectLiveTabsForChildProcessGone, 'function', 'collectLiveTabsForChildProcessGone must be exported');
      assert.equal(typeof mainObj.collectLiveWebContentsRoles, 'function', 'collectLiveWebContentsRoles must be exported');
      assert.equal(typeof mainObj.buildHotProcessLogRecord, 'function', 'buildHotProcessLogRecord must be exported');

      const liveTabsForGone = mainObj.collectLiveTabsForChildProcessGone!([host]) as LiveTabSummary[];
      const goneRecord = describeChildProcessGone(
        { type: 'GPU', reason: 'crashed', exitCode: 1 },
        liveTabsForGone,
      );
      recordLifecycleEvent('child-process-gone', { ...goneRecord });

      const prevAllWc = stubbedAllWebContents;
      try {
        const unrelatedNormalHandle = createMockWebContents({
          url: 'https://public-normal-site.example/catalog',
          partition: NORMAL_PARTITION,
          osPid: 42009,
        });
        stubbedAllWebContents = [activeWc, unrelatedNormalHandle.wc];
        const roles = mainObj.collectLiveWebContentsRoles!([host], []) as Map<number, { role: string; url: string; personalOwner?: boolean }>;
        const forMeRole = roles.get(41001);
        assert.equal(forMeRole?.role, 'personal-owner');
        assert.equal(forMeRole?.url, '');
        assert.equal(forMeRole?.personalOwner, true);
        assert.equal(roles.get(42009)?.url, 'https://public-normal-site.example/catalog');

        const hotRecord = mainObj.buildHotProcessLogRecord!(
          { pid: 41001, type: 'Tab', cpu: { percentCPUUsage: 42 }, memory: { privateBytes: 204800 } },
          roles,
          42.0,
          200,
        ) as Record<string, unknown>;
        assert.equal(hotRecord.url, undefined);
        assert.equal(hotRecord.personalOwner, true);
        recordLifecycleEvent('perf.hotProcess', hotRecord);
      } finally {
        stubbedAllWebContents = prevAllWc;
      }

      // 9. Assert zero canary leakage across console warnings and main.log
      const combinedWarns = capturedWarns.join('\n');
      for (const secret of [CANARY_HOST, 'account-secret', 'for-me-oauth-canary', 'for-me-canary-doc-id', CANARY_TITLE, CANARY_FRAME, 'broken-initial-route']) {
        assert.equal(combinedWarns.includes(secret), false, `console.warn leaked For Me secret fragment: ${secret}`);
      }

      const logSlice = await readNewLifecycleLogSince(logStartOffset);
      assert.ok(logSlice.length > 0, 'Expected sanitized lifecycle log lines to be written');
      for (const secret of [CANARY_HOST, 'account-secret', 'for-me-oauth-canary', 'for-me-canary-doc-id', CANARY_TITLE, CANARY_FRAME, 'broken-initial-route', 'effectiveIdleMs']) {
        assert.equal(logSlice.includes(secret), false, `main.log leaked For Me fragment: ${secret}\nLog:\n${logSlice}`);
      }
      assert.ok(logSlice.includes('"personalOwner":true'), 'Sanitized lifecycle log records must retain personalOwner: true');
      assert.ok(logSlice.includes('"event":"tabhost.tabDiscarded"'));
      assert.ok(logSlice.includes('"event":"tabhost.tabClosed"'));
      assert.ok(logSlice.includes('"event":"permission.denied"'));
      assert.ok(logSlice.includes('"event":"render-process-gone"'));
      assert.ok(logSlice.includes('"event":"child-process-gone"'));
    } finally {
      console.warn = origWarn;
    }
  });

  it('anti.diagnostics.memory still masks For Me processes and titles as [locked: For Me]', async () => {
    const snap = await buildDiagnosticsMemorySnapshot({ topN: 5 }, undefined, {
      cpuSampleMs: 0,
      readCpuTimes: () => [{ model: 'CPU', speed: 2400, times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }],
      totalMemBytes: () => 8 * 1024 * 1024 * 1024,
      freeMemBytes: () => 4 * 1024 * 1024 * 1024,
      loadAvg: () => [0, 0, 0],
      getSystemMemoryInfo: () => null,
      readDaemonLiveRecord: () => null,
      getDaemonVersionStatus: () => ({ outdated: false }),
      snapshotOsProcesses: async () => null,
      sampleProcessStats: () => new Map(),
      getAppMetrics: () => [
        { pid: 55001, type: 'Tab', cpu: { percentCPUUsage: 2 }, memory: { workingSetSize: 102400 } },
      ],
      getBrowserDiagnostics: (): ReturnType<NonNullable<DiagnosticsMemoryProviders['getBrowserDiagnostics']>> => ({
        windowCount: 1,
        tabs: { total: 1, awake: 1, hibernated: 0, attached: 1, hidden: 0, splitMode: 0, ephemeral: 0, liveMobilePanes: 0, placeholderDefault: 0 },
        networkBuffer: {
          tabCount: 0,
          entryCount: 0,
          maxEntriesPerTab: 500,
          attachedTargetCount: 0,
          inflightRequestCount: 0,
          estimatedBytes: 0,
        },
        partitions: { activeTabCount: 0, activeTabNames: [], configuredCount: 1 },
        tabProcesses: [
          {
            tabId: 'forme-diag-secret',
            pane: 'desktop',
            osPid: 55001,
            url: 'https://for-me-diag-canary.example/vault',
            title: 'For Me Secret Diagnostics Title',
            projectId: PERSONAL_OWNER_PROJECT_ID,
            windowOwnerKey: 'project:for-me',
          },
        ],
      }),
    });

    const proc = snap.electron.processes.find((p) => p.pid === 55001);
    assert.equal(proc?.name, FOR_ME_MEMORY_MASK_LABEL);
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('for-me-diag-canary.example'), false);
    assert.equal(serialized.includes('For Me Secret Diagnostics Title'), false);
    assert.equal(serialized.includes('forme-diag-secret'), false);
  });

  it('control: ordinary project logs still record origin/url/host as before', async () => {
    const logStartOffset = currentLifecycleLogByteSize();
    const NORMAL_HOST = 'normal-public-control.example';
    const NORMAL_URL = `https://${NORMAL_HOST}/store`;
    const { host } = buildTestHost({
      projectId: NORMAL_PROJECT_ID,
      activeTabId: 'normal-ctl-1',
      tabs: [{ id: 'normal-ctl-1', url: NORMAL_URL, title: 'Normal Store', idleMs: 120_000 }],
    });
    const normalTab = (host.tabs as Map<string, any>).get('normal-ctl-1');

    await (host as any).hibernateTab('normal-ctl-1', { skipIdleCheck: true });
    (host as any).recordTabClosedTelemetry('normal-ctl-1', normalTab, 'user');

    const logSlice = await readNewLifecycleLogSince(logStartOffset);
    assert.ok(logSlice.includes(`"url":"${NORMAL_URL}"`), 'Ordinary project tabDiscarded must still log URL');
    assert.ok(logSlice.includes(`"urlOrigin":"https://${NORMAL_HOST}"`), 'Ordinary project tabClosed must still log urlOrigin');
  });
});
