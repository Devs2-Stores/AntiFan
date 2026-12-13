import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NativeTabHost,
  SAVED_TABS_SCHEMA_VERSION,
  isDefaultPlaceholderUrl,
} from '../../../src/main/browser/native-tab-host';
import { ownerKey } from '../../../src/main/browser/project-window-shell';

const OWNER = { kind: 'project', projectId: 'project-00000000-0000-4000-8000-000000000901' } as const;

describe('isDefaultPlaceholderUrl', () => {
  it('matches blank and bare Google landing URLs only', () => {
    assert.equal(isDefaultPlaceholderUrl('about:blank'), true);
    assert.equal(isDefaultPlaceholderUrl('https://www.google.com'), true);
    assert.equal(isDefaultPlaceholderUrl('https://www.google.com/'), true);
    assert.equal(isDefaultPlaceholderUrl('https://google.com/'), true);
    assert.equal(isDefaultPlaceholderUrl('https://www.google.com/search?q=theme'), false);
    assert.equal(isDefaultPlaceholderUrl('https://docs.google.com/'), false);
    assert.equal(isDefaultPlaceholderUrl('https://shop.example.com/'), false);
  });
});

describe('tab OS PID reporting and diagnostics memory snapshot', () => {
  it('exposes osPid and mobileOsPid on getTabList, getSessionTabRecords, and getDiagnosticsMemorySnapshot', () => {
    const host: any = Object.create(NativeTabHost.prototype);
    host.shell = {
      owner: OWNER,
      surface: { children: [] },
      window: { isDestroyed: () => false },
    };
    host.tabOrder = ['tab-desktop', 'tab-split', 'tab-sleep'];
    host.activeTabId = 'tab-desktop';
    host.automationTabId = 'tab-split';
    host.sessionTabPools = new Map([['tab-split', new Set(['tab-sleep'])]]);
    host.terminalAgentAffinity = new Map();
    host.networkTracker = {
      getNetworkLog: () => ({ getStats: () => ({ tabCount: 2, entryCount: 18 }) }),
      getStats: () => ({ attachedTargetCount: 2, listenerCount: 2, inflightRequestCount: 1 }),
    };

    host.tabs = new Map([
      [
        'tab-desktop',
        {
          state: {
            id: 'tab-desktop',
            url: 'https://shop.example.com/',
            title: 'Desktop',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
            zoomFactor: 1,
            partition: 'persist:profile-clean',
          },
          view: { webContents: { isDestroyed: () => false, getOSProcessId: () => 4101 } },
        },
      ],
      [
        'tab-split',
        {
          state: {
            id: 'tab-split',
            url: 'https://shop.example.com/pdp',
            title: 'Split PDP',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
            zoomFactor: 1,
            splitMode: true,
            partition: 'persist:jar-vip',
          },
          view: { webContents: { isDestroyed: () => false, getOSProcessId: () => 4102 } },
          mobileView: { webContents: { isDestroyed: () => false, getOSProcessId: () => 4103 } },
        },
      ],
      [
        'tab-sleep',
        {
          state: {
            id: 'tab-sleep',
            url: 'https://www.google.com/',
            title: 'Asleep',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
            zoomFactor: 1,
            hibernated: true,
            partition: 'persist:profile-clean',
          },
          view: undefined,
        },
      ],
    ]);

    const list = host.getTabList();
    assert.equal(list.find((t: any) => t.id === 'tab-desktop')?.osPid, 4101);
    assert.equal(list.find((t: any) => t.id === 'tab-desktop')?.mobileOsPid, undefined);
    assert.equal(list.find((t: any) => t.id === 'tab-split')?.osPid, 4102);
    assert.equal(list.find((t: any) => t.id === 'tab-split')?.mobileOsPid, 4103);
    assert.equal(list.find((t: any) => t.id === 'tab-sleep')?.osPid, null);

    const sessionList = host.getSessionTabRecords('tab-split');
    assert.equal(sessionList.find((t: any) => t.id === 'tab-split')?.osPid, 4102);
    assert.equal(sessionList.find((t: any) => t.id === 'tab-split')?.mobileOsPid, 4103);
    assert.equal(sessionList.find((t: any) => t.id === 'tab-sleep')?.osPid, null);

    const snap = host.getDiagnosticsMemorySnapshot();
    assert.deepEqual(snap.tabs, {
      total: 3,
      awake: 2,
      hibernated: 1,
      attached: 0,
      hidden: 2,
      ephemeral: 0,
      splitMode: 1,
      liveMobilePanes: 1,
      placeholderDefault: 0,
    });
    assert.deepEqual(snap.networkBuffer, {
      tabCount: 2,
      entryCount: 18,
      maxEntriesPerTab: 500,
      attachedTargetCount: 2,
      inflightRequestCount: 1,
      estimatedBytes: 0,
    });
    assert.equal(snap.tabProcesses.length, 3);
    assert.deepEqual(
      snap.tabProcesses.map((entry: any) => `${entry.tabId}:${entry.pane}:${entry.osPid}`),
      ['tab-desktop:desktop:4101', 'tab-split:desktop:4102', 'tab-split:mobile:4103'],
    );
    assert.deepEqual(snap.partitions.sort(), ['persist:jar-vip', 'persist:profile-clean']);
  });
});

describe('placeholder google.com avoidance in unused project windows', () => {
  function runRestore(
    rows: Array<Record<string, unknown>> | undefined,
    options?: { emptyWindowOk?: boolean; safeStart?: boolean; hibernateDefaultPlaceholder?: boolean },
    activeTabId?: string,
  ) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-placeholder-'));
    const tabsPath = path.join(tempRoot, 'saved-tabs.json');
    fs.writeFileSync(
      tabsPath,
      JSON.stringify({
        version: SAVED_TABS_SCHEMA_VERSION,
        owners: rows ? { [ownerKey(OWNER)]: { tabs: rows, activeTabId, updatedAt: Date.now() } } : {},
        updatedAt: Date.now(),
      }),
      'utf8',
    );

    const host: any = Object.create(NativeTabHost.prototype);
    host.shell = {
      owner: OWNER,
      isSidebarOpen: false,
      sidebarWidth: 380,
      surface: { children: [] },
      window: { isDestroyed: () => false, isFocused: () => false, isVisible: () => true, isMinimized: () => false },
    };
    host.mutedSites = new Set<string>();
    host.bookmarks = [];
    host.tabOrder = [] as string[];
    host.tabs = new Map<string, any>();
    host.capsuleManager = { getActive: () => null, list: () => [] };
    const created: Array<{ url: string; hibernated: boolean }> = [];
    const switched: string[] = [];
    host.createTab = (url: string, activate = true, opts?: { hibernated?: boolean }) => {
      const id = `tab-${created.length + 1}`;
      const hibernated = Boolean(opts?.hibernated);
      created.push({ url, hibernated });
      host.tabOrder.push(id);
      host.tabs.set(id, { state: { id, url, hibernated, isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 } });
      if (activate && !hibernated) switched.push(id);
      return id;
    };
    host.getTabsStoragePath = () => tabsPath;
    host.applyTerminalTabPrefs = () => {};
    host.restoreMutedSites = () => {};
    host.updateLayout = () => {};
    host.getToolbarHeight = () => 0;
    host.broadcastState = () => {};
    host.switchTab = (id: string) => {
      switched.push(id);
      return true;
    };
    try {
      host.restoreTabs(undefined, options);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    return { created, switched, activeTabId: host.activeTabId };
  }

  it('creates background-restored empty windows with a hibernated placeholder and avoids waking saved google.com tabs', () => {
    const emptyRestore = runRestore(undefined, { emptyWindowOk: false, hibernateDefaultPlaceholder: true });
    assert.deepEqual(emptyRestore.created, [{ url: 'https://www.google.com', hibernated: true }]);
    assert.deepEqual(emptyRestore.switched, []);

    const savedGoogleRestore = runRestore(
      [{ id: 'g1', url: 'https://www.google.com/', title: 'Google' }],
      { emptyWindowOk: false, safeStart: true, hibernateDefaultPlaceholder: true },
      'g1',
    );
    assert.deepEqual(savedGoogleRestore.created, [{ url: 'https://www.google.com/', hibernated: true }]);
    assert.deepEqual(savedGoogleRestore.switched, []);
    assert.equal(savedGoogleRestore.activeTabId, 'tab-1');
  });

  it('keeps user-opened windows creating a live tab as before', () => {
    const userRestore = runRestore(undefined);
    assert.deepEqual(userRestore.created, [{ url: 'https://www.google.com', hibernated: false }]);
  });

  it('does not spawn a live google.com renderer when closing the last tab in an unfocused window', () => {
    const createCalls: Array<{ url: string; hibernated: boolean }> = [];
    const buildHost = (focused: boolean) => {
      const h: any = Object.create(NativeTabHost.prototype);
      h.isDisposed = false;
      h.tabs = new Map([
        [
          't1',
          {
            state: { id: 't1', url: 'https://shop.example.com/', title: 'T1', isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 },
            view: { webContents: { isDestroyed: () => true } },
          },
        ],
      ]);
      h.tabOrder = ['t1'];
      h.activeTabId = 't1';
      h.shell = {
        owner: OWNER,
        shownToUser: true,
        surface: { children: [], removeChildView: () => {} },
        window: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => focused },
      };
      h.broadcastState = () => {};
      h.reassertPresentedView = () => {};
      h.unindexTabWebContents = () => {};
      h.recordTabClosedTelemetry = () => {};
      h.isPageReservedForClose = () => false;
      h.countAttachedViews = () => 0;
      h.recentlyClosedTabs = [];
      h.tabPreviewUnsubscribers = new Map();
      h.clearTabAgentWorking = () => {};
      h.tombstoneTerminalAgentAffinity = () => {};
      h.rememberClosedTab = () => {};
      h.cancelAttachLinger = () => {};
      h.destroyOwnedWebContents = () => {};
      h.isTerminalOnlyWindow = () => false;
      h.createTab = (url: string, _act = true, opts?: { hibernated?: boolean }) => {
        createCalls.push({ url, hibernated: Boolean(opts?.hibernated) });
        return 't-new';
      };
      return h;
    };

    const mcpHost = buildHost(false);
    mcpHost.closeTab('t1', 'mcp');
    assert.deepEqual(createCalls, [], 'background mcp close creates no placeholder tab');

    const mcpToolFocusedHost = buildHost(true);
    mcpToolFocusedHost.closeTab('t1', 'mcp-tool');
    assert.deepEqual(createCalls, [], 'focused mcp-tool close creates no placeholder tab and steals no focus');

    const bridgeRpcFocusedHost = buildHost(true);
    bridgeRpcFocusedHost.closeTab('t1', 'bridge-rpc');
    assert.deepEqual(createCalls, [], 'focused bridge-rpc close creates no placeholder tab');

    const reaperFocusedHost = buildHost(true);
    reaperFocusedHost.closeTab('t1', 'orphan-blank-reaper');
    assert.deepEqual(createCalls, [], 'focused reaper close creates no placeholder tab');

    const userUnfocusedHost = buildHost(false);
    userUnfocusedHost.closeTab('t1', 'user');
    assert.deepEqual(createCalls, [{ url: 'https://www.google.com', hibernated: true }]);

    createCalls.length = 0;
    const focusedHost = buildHost(true);
    focusedHost.closeTab('t1', 'user');
    assert.deepEqual(createCalls, [{ url: 'https://www.google.com', hibernated: false }]);
  });

  it('peekTabWebContents never wakes hibernated tabs, and wakePresentedTabIfAsleep skips unfocused or lent placeholders', () => {
    const awakeCalls: string[] = [];
    const buildHost = (opts: { focused: boolean; lentForCapture: boolean }) => {
      const h: any = Object.create(NativeTabHost.prototype);
      const wc = { id: 91, isDestroyed: () => false };
      h.tabs = new Map([
        ['tab-sleep-placeholder', { state: { id: 'tab-sleep-placeholder', url: 'https://www.google.com', title: 'Google', hibernated: true, isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 } }],
        ['tab-awake', { state: { id: 'tab-awake', url: 'https://shop.example.com/', title: 'Shop', hibernated: false, isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 }, view: { webContents: wc } }],
      ]);
      h.activeTabId = 'tab-sleep-placeholder';
      h.isDisposed = false;
      h.shell = {
        owner: OWNER,
        shownToUser: true,
        lentForCapture: opts.lentForCapture,
        window: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => opts.focused },
      };
      h.ensureTabAwake = (tabId: string) => {
        awakeCalls.push(tabId);
      };
      return h;
    };

    const lentHost = buildHost({ focused: true, lentForCapture: true });
    assert.equal(lentHost.peekTabWebContents('tab-sleep-placeholder'), null);
    assert.ok(lentHost.peekTabWebContents('tab-awake'));
    assert.deepEqual(awakeCalls, [], 'peekTabWebContents must never call ensureTabAwake');

    lentHost.wakePresentedTabIfAsleep({ fromFocus: true });
    assert.deepEqual(awakeCalls, [], 'lentForCapture must not wake hibernated presented tab');

    const unfocusedHost = buildHost({ focused: false, lentForCapture: false });
    unfocusedHost.wakePresentedTabIfAsleep({ fromFocus: false });
    unfocusedHost.wakePresentedTabIfAsleep({ fromFocus: true });
    assert.deepEqual(awakeCalls, [], 'unfocused placeholder google.com stays hibernated');

    const focusedHost = buildHost({ focused: true, lentForCapture: false });
    focusedHost.wakePresentedTabIfAsleep({ fromFocus: false });
    assert.deepEqual(awakeCalls, [], 'non-focus show must not wake placeholder google.com');
    focusedHost.wakePresentedTabIfAsleep({ fromFocus: true });
    assert.deepEqual(awakeCalls, ['tab-sleep-placeholder'], 'explicit focus on focused window wakes placeholder');
  });
});
