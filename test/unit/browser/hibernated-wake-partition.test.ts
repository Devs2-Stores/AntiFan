import { describe, it, before, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installElectronStub } from '../../support/electron-stub';
import type * as PartitionModule from '../../../src/main/browser/browser-session-partition';
import type * as NativeTabHostModule from '../../../src/main/browser/native-tab-host';

type PartitionApi = typeof PartitionModule;
type NativeTabHostApi = typeof NativeTabHostModule;

const ELECTRON_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) AntiFan/1.3.6 Electron/43.4.0 Chrome/140.0.0.0 Safari/537.36';

interface InstrumentedSessionRecord {
  partition: string;
  setUserAgentCalls: string[];
  hintInterceptorCount: number;
  permissionRequestHandlers: number;
  permissionCheckHandlers: number;
}

const timeline: string[] = [];
const sessionRecords = new Map<string, InstrumentedSessionRecord>();
const sessionsByPartition = new Map<string, any>();

function installInstrumentedElectronStub(): void {
  installElectronStub();
  const electronPath = require.resolve('electron');
  const baseExports = require.cache[electronPath]!.exports;

  const makeSession = (partition: string) => {
    let ua = ELECTRON_UA;
    const record: InstrumentedSessionRecord = {
      partition,
      setUserAgentCalls: [],
      hintInterceptorCount: 0,
      permissionRequestHandlers: 0,
      permissionCheckHandlers: 0,
    };
    sessionRecords.set(partition, record);
    return {
      getUserAgent: () => ua,
      setUserAgent: (next: string) => {
        record.setUserAgentCalls.push(next);
        ua = next;
      },
      webRequest: {
        onBeforeSendHeaders: () => {
          record.hintInterceptorCount += 1;
        },
        onHeadersReceived: () => {},
      },
      cookies: Object.assign(new EventEmitter(), {
        get: async () => [],
        set: async () => {},
        flushStore: async () => {},
      }),
      setPermissionRequestHandler: () => {
        record.permissionRequestHandlers += 1;
      },
      setPermissionCheckHandler: () => {
        record.permissionCheckHandlers += 1;
      },
      isPersistent: () => partition.startsWith('persist:'),
    };
  };

  let nextWcId = 200;
  class MockWebContentsView {
    public readonly webContents: any;
    constructor(options?: { webPreferences?: { partition?: string } }) {
      const part = options?.webPreferences?.partition || '';
      timeline.push(`view:${part}`);
      const ee = new EventEmitter();
      let currentUrl = 'about:blank';
      this.webContents = Object.assign(ee, {
        id: ++nextWcId,
        isDestroyed: () => false,
        isCrashed: () => false,
        getURL: () => currentUrl,
        getTitle: () => 'Tab',
        getUserAgent: () => '',
        setUserAgent: () => {},
        setZoomFactor: () => {},
        setWindowOpenHandler: () => {},
        setBackgroundThrottling: () => {},
        getBackgroundThrottling: () => false,
        setAudioMuted: () => {},
        getOSProcessId: () => 6000 + nextWcId,
        loadURL: async (u: string) => {
          currentUrl = u;
        },
        executeJavaScript: async () => undefined,
        debugger: Object.assign(new EventEmitter(), {
          isAttached: () => false,
          attach: () => {},
          detach: () => {},
          sendCommand: async () => ({}),
        }),
      });
    }
    setBackgroundColor(): void {}
    setBounds(): void {}
    getBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 0, y: 0, width: 1280, height: 800 };
    }
  }

  require.cache[electronPath]!.exports = {
    ...baseExports,
    WebContentsView: MockWebContentsView,
    session: {
      fromPartition: (partition: string) => {
        timeline.push(`configure:${partition}`);
        let sess = sessionsByPartition.get(partition);
        if (!sess) {
          sess = makeSession(partition);
          sessionsByPartition.set(partition, sess);
        }
        return sess;
      },
      defaultSession: makeSession('default'),
    },
  };
}

let partitions: PartitionApi;
let NativeTabHostClass: NativeTabHostApi['NativeTabHost'];

before(() => {
  installInstrumentedElectronStub();
  partitions = require('../../../src/main/browser/browser-session-partition') as PartitionApi;
  NativeTabHostClass = (require('../../../src/main/browser/native-tab-host') as NativeTabHostApi).NativeTabHost;
});

beforeEach(() => {
  partitions.clearBrowserSessionPartitionPolicies();
  timeline.length = 0;
  sessionRecords.clear();
  sessionsByPartition.clear();
});

function createPartitionTestHost() {
  const attached: any[] = [];
  const host: any = Object.create(NativeTabHostClass.prototype);
  host.isDisposed = false;
  host.defaultUserAgent = ELECTRON_UA;
  host.tabs = new Map();
  host.tabOrder = [];
  host.activeTabId = '';
  host.sessionTabPools = new Map();
  host.tabPreviewUnsubscribers = new Map();
  host.documentGenerations = new Map();
  host.tabByWebContents = new WeakMap();
  host.capsuleManager = {
    getActive: () => undefined,
    list: () => [],
  };
  host.shell = {
    shownToUser: true,
    surface: {
      children: attached,
      addChildView: (v: unknown) => {
        if (!attached.includes(v)) attached.push(v);
      },
      removeChildView: (v: unknown) => {
        const idx = attached.indexOf(v);
        if (idx >= 0) attached.splice(idx, 1);
      },
    },
    window: {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => false,
    },
  };
  host.canHostTabs = () => true;
  host.windowOwnerKey = () => 'project:test';
  host.stampProjectIdForMint = () => undefined;
  host.indexTabWebContents = () => {};
  host.broadcastState = () => {};
  host.schedulePersist = () => {};
  host.updateLayout = () => {};
  host.setSafeUserAgent = () => {};
  host.setupTabWebContentsEvents = () => {};
  host.destroyOwnedWebContents = () => {};
  host.isAdmittedLocalDocument = () => false;
  host.attachTabView = (v: unknown) => {
    if (v && !attached.includes(v)) attached.push(v);
  };
  return host;
}

describe('partition configuration on waking hibernated tabs', () => {
  it('skips session configuration on hibernated createTab and configures clean partition before constructing desktop view on wake', () => {
    const host = createPartitionTestHost();
    const partition = partitions.deriveCapsulePartition('wake-clean', 'clean');
    const tabId = host.createTab('https://shop.example.com/', false, {
      hibernated: true,
      isolateSession: true,
      capsuleId: 'wake-clean',
      userAgentMode: 'clean',
    });

    assert.equal(timeline.length, 0, 'hibernated tab creation must not touch Electron session or WebContentsView');
    assert.equal(partitions.getConfiguredPartitionNames().includes(partition), false);

    assert.equal(host.ensureTabAwake(tabId), true);
    const configIdx = timeline.indexOf(`configure:${partition}`);
    const viewIdx = timeline.indexOf(`view:${partition}`);
    assert.ok(configIdx >= 0, 'partition must be configured on wake');
    assert.ok(viewIdx > configIdx, 'partition configuration must precede WebContentsView construction');
    assert.equal(partitions.getConfiguredPartitionNames().includes(partition), true);

    const rec = sessionRecords.get(partition)!;
    assert.ok(rec.setUserAgentCalls.length > 0, 'clean mode strips Electron tokens from UA');
    assert.equal(rec.setUserAgentCalls.at(-1)?.includes('Electron'), false);
    assert.ok(rec.hintInterceptorCount >= 1);
    assert.ok(rec.permissionRequestHandlers >= 1);
    assert.ok(rec.permissionCheckHandlers >= 1);
  });

  it('preserves native userAgentMode when waking a hibernated native-mode tab', () => {
    const host = createPartitionTestHost();
    const partition = partitions.deriveCapsulePartition('wake-native', 'native');
    const tabId = host.createTab('https://shop.example.com/', false, {
      hibernated: true,
      isolateSession: true,
      capsuleId: 'wake-native',
      userAgentMode: 'native',
    });

    assert.equal(host.ensureTabAwake(tabId), true);
    const configIdx = timeline.indexOf(`configure:${partition}`);
    const viewIdx = timeline.indexOf(`view:${partition}`);
    assert.ok(configIdx >= 0 && viewIdx > configIdx);
    const sess = sessionsByPartition.get(partition);
    assert.equal(partitions.getBrowserSessionUserAgentMode(sess), 'native');
    assert.equal(sessionRecords.get(partition)?.setUserAgentCalls.length, 0);
  });

  it('configures partition before constructing mobile WebContentsView on splitMode wake and recreateMobileView', () => {
    const host = createPartitionTestHost();
    const partition = partitions.deriveCapsulePartition('wake-split', 'clean');
    const tabId = host.createTab('https://shop.example.com/', true, {
      hibernated: true,
      isolateSession: true,
      capsuleId: 'wake-split',
      userAgentMode: 'clean',
    });
    const tab = host.tabs.get(tabId)!;
    tab.state.splitMode = true;

    assert.equal(host.ensureTabAwake(tabId), true);
    const firstConfig = timeline.indexOf(`configure:${partition}`);
    const viewIndices = timeline
      .map((entry, idx) => (entry === `view:${partition}` ? idx : -1))
      .filter((idx) => idx >= 0);
    assert.equal(viewIndices.length, 2, 'desktop and mobile WebContentsViews are both constructed');
    assert.ok(firstConfig >= 0 && viewIndices[0]! > firstConfig && viewIndices[1]! > firstConfig);

    // Also verify direct recreateMobileView on an unconfigured partition configures it before building view.
    partitions.clearBrowserSessionPartitionPolicies(partition);
    timeline.length = 0;
    tab.mobileView = undefined;
    host.recreateMobileView(tabId, tab);
    assert.equal(timeline[0], `configure:${partition}`);
    assert.equal(timeline[1], `view:${partition}`);
  });
});
