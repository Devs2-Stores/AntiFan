/**
 * Worker browser tab reaper tests: closing a worker terminal closes every browser tab
 * minted by that terminal (primary agent tabs, agent-spawned children, popups, ephemeral
 * tabs, split mobile views, and detached DevTools), while preserving user-opened tabs,
 * visible active tabs, user-pinned tabs, user-shared tabs, and tabs held by other terminals.
 */
import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AntiFanTab } from '../../../src/shared/contracts';
import {
  planWorkerTabClose,
  shouldCloseTabOnTerminalClose,
  type WorkerTabCloseCandidate,
} from '../../../src/main/browser/worker-tab-reaper';
import { NativeTabHost } from '../../../src/main/browser/native-tab-host';
import { TerminalManager } from '../../../src/main/browser/terminal-manager';
import { tabShareGrants } from '../../../src/main/browser/tab-share-grants';
import { BrowserControlPort, type BrowserHostPort } from '../../../src/main/tools/browser-control-port';

const RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-worker-tab-reaper-'));
process.env.ANTIFAN_RUNTIME_DIR = RUNTIME_DIR;

function makeTabState(id: string, overrides: Partial<AntiFanTab> = {}): AntiFanTab {
  return {
    id,
    url: `https://example.test/${id}`,
    title: `Tab ${id}`,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    ...overrides,
  };
}

interface FakeWc {
  id: number;
  destroyed: boolean;
  devToolsOpened: boolean;
  closeDevToolsCalls: number;
  destroyCalls: number;
  isDestroyed(): boolean;
  isDevToolsOpened(): boolean;
  closeDevTools(): void;
  destroy(): void;
  on(): void;
  once(): void;
  removeListener(): void;
  setBackgroundThrottling(): void;
  send(): void;
  invalidate(): void;
  getURL(): string;
}

let nextWcId = 1000;
function makeFakeWebContents(opts: { devToolsOpened?: boolean } = {}): FakeWc {
  const wc: FakeWc = {
    id: nextWcId++,
    destroyed: false,
    devToolsOpened: opts.devToolsOpened === true,
    closeDevToolsCalls: 0,
    destroyCalls: 0,
    isDestroyed: () => wc.destroyed,
    isDevToolsOpened: () => wc.devToolsOpened,
    closeDevTools: () => {
      wc.closeDevToolsCalls += 1;
      wc.devToolsOpened = false;
    },
    destroy: () => {
      wc.destroyed = true;
      wc.destroyCalls += 1;
    },
    on: () => {},
    once: () => {},
    removeListener: () => {},
    setBackgroundThrottling: () => {},
    send: () => {},
    invalidate: () => {},
    getURL: () => 'https://example.test/',
  };
  return wc;
}

interface HarnessTabSpec {
  id: string;
  url?: string;
  ephemeral?: boolean;
  pinned?: boolean;
  popupOf?: string;
  terminalSessionId?: string;
  createdByTerminalId?: string;
  withMobileView?: boolean;
  devToolsOpened?: boolean;
}

function createHostHarness(specs: HarnessTabSpec[], activeTabId = '') {
  const host = Object.create(NativeTabHost.prototype) as any;
  const tabs = new Map<string, any>();
  const webContents = new Map<string, { desktop: FakeWc; mobile?: FakeWc }>();
  const tabOrder: string[] = [];

  for (const spec of specs) {
    const desktop = makeFakeWebContents({ devToolsOpened: spec.devToolsOpened });
    const mobile = spec.withMobileView ? makeFakeWebContents() : undefined;
    webContents.set(spec.id, { desktop, ...(mobile ? { mobile } : {}) });
    tabs.set(spec.id, {
      view: { webContents: desktop },
      ...(mobile ? { mobileView: { webContents: mobile } } : {}),
      state: makeTabState(spec.id, {
        url: spec.url ?? `https://example.test/${spec.id}`,
        ephemeral: spec.ephemeral,
        pinned: spec.pinned,
        popupOf: spec.popupOf,
        terminalSessionId: spec.terminalSessionId,
      }),
      lastActiveAt: Date.now(),
      ...(spec.createdByTerminalId ? { createdByTerminalId: spec.createdByTerminalId } : {}),
    });
    if (!spec.ephemeral) tabOrder.push(spec.id);
  }

  host.tabs = tabs;
  host.tabOrder = tabOrder;
  host.activeTabId = activeTabId;
  host.isDisposed = false;
  host.automationTabId = null;
  host.isInspecting = false;
  host.isLensActive = false;
  host.isFontFinderActive = false;
  host.recentlyClosedTabs = [];
  host.tabPreviewUnsubscribers = new Map();
  host.documentGenerations = new Map();
  host.semanticDocumentGenerations = new Map();
  host.crossDocumentGenerations = new Map();
  host.targetOperationQueues = new Map();
  host.targetOperationOwners = new Map();
  host.ownedReloadTokens = new Map();
  host.admittedLocalFileUrls = new Map();
  host.tabThemeQaStates = new Map();
  host.sessionTabPools = new Map();
  host.closedTabAnchors = new Map();
  host.terminalAgentAffinity = new Map();
  host.terminalWindows = new Map();
  host.terminalWindowMeta = new Map();
  host.terminalDisplayedSessions = new Map();
  host.terminalDataBatches = new Map();
  host.terminalSubscriptionReleases = [];
  host.mediaFrozenTabs = new Set();
  host.hibernatingTabIds = new Set();
  host.attemptAuthorizedCloses = new Set();
  host.pendingPageCloses = new Map();
  host.mutationSamples = new Map();
  host.networkTracker = { detachTarget: () => {} };
  host.semanticRefRegistry = { invalidateTab: () => {} };
  host.viewportGate = { cleanupTab: () => {} };
  host.tabDiagnostics = { deleteTab: () => {} };
  host.splitCoordinator = { cleanupTab: () => {} };
  host.shell = {
    window: {
      isDestroyed: () => false,
      contentView: {
        children: [],
        removeChildView: () => {},
      },
    },
    sidebarView: null,
  };
  host.broadcastState = () => {};
  host.reassertPresentedView = () => {};
  host.updateLayout = () => {};
  host.cancelAttachLinger = () => {};
  host.unindexTabWebContents = () => {};
  host.rememberClosedTab = () => {};
  host.isPageReservedForClose = () => false;
  host.isTerminalOnlyWindow = () => false;
  host.isSharedTerminalManagerSender = () => false;
  host.placeLeaderTerminal = () => ({ ok: false });
  host.pruneLeaderRegistry = () => {};
  host.flushAllTerminalDataBatches = () => {};
  host.flushTerminalDataBatch = () => {};
  host.sendTerminalProjections = () => {};
  host.schedulePersist = () => {};
  host.switchTab = (id: string) => {
    host.activeTabId = id;
    return true;
  };
  host.createTab = (url?: string) => {
    throw new Error(`unexpected fallback createTab(${String(url)})`);
  };

  return { host, tabs, webContents };
}

after(() => {
  try { fs.rmSync(RUNTIME_DIR, { recursive: true, force: true }); } catch {}
});

describe('worker-tab-reaper pure policy', () => {
  it('closes tabs created by the closing terminal and orders popups/ephemeral tabs first', () => {
    const candidates: WorkerTabCloseCandidate[] = [
      { id: 'tab-worker-main', state: makeTabState('tab-worker-main'), createdByTerminalId: 'term-1' },
      { id: 'tab-worker-popup', state: makeTabState('tab-worker-popup', { popupOf: 'tab-worker-main' }), createdByTerminalId: 'term-1' },
      { id: 'tab-worker-ephemeral', state: makeTabState('tab-worker-ephemeral', { ephemeral: true }), createdByTerminalId: 'term-1' },
      {
        id: 'tab-lineage-child',
        state: makeTabState('tab-lineage-child'),
        lineageSource: 'agent_spawned',
      },
    ];

    const plan = planWorkerTabClose(candidates, {
      closingTerminalId: 'term-1',
      activeTabId: 'tab-user-active',
      affiliatedTabIds: new Set(['tab-lineage-child']),
    });

    assert.deepStrictEqual(plan.closeIds, [
      'tab-worker-popup',
      'tab-worker-ephemeral',
      'tab-worker-main',
      'tab-lineage-child',
    ]);
    assert.deepStrictEqual(plan.kept, []);
  });

  it('preserves user-opened, user-attached, pinned, active, shared, and cross-terminal tabs', () => {
    const cases: Array<{ candidate: WorkerTabCloseCandidate; expectedReason: string }> = [
      {
        candidate: { id: 'tab-manual', state: makeTabState('tab-manual', { terminalSessionId: 'term-1' }) },
        expectedReason: 'not-created-by-terminal',
      },
      {
        candidate: { id: 'tab-user-attached', state: makeTabState('tab-user-attached'), lineageSource: 'user_attached' },
        expectedReason: 'user-attached',
      },
      {
        candidate: { id: 'tab-user-popup', state: makeTabState('tab-user-popup', { popupOf: 'tab-user-attached' }), lineageSource: 'native_window_open', lineageParentCreatedByTerminal: false },
        expectedReason: 'not-created-by-terminal',
      },
      {
        candidate: { id: 'tab-pinned', state: makeTabState('tab-pinned', { pinned: true }), createdByTerminalId: 'term-1' },
        expectedReason: 'user-pinned',
      },
      {
        candidate: { id: 'tab-active', state: makeTabState('tab-active'), createdByTerminalId: 'term-1' },
        expectedReason: 'active-tab',
      },
      {
        candidate: { id: 'tab-shared', state: makeTabState('tab-shared'), createdByTerminalId: 'term-1' },
        expectedReason: 'user-shared',
      },
      {
        candidate: { id: 'tab-other-owner', state: makeTabState('tab-other-owner'), createdByTerminalId: 'term-1' },
        expectedReason: 'owned-by-other-terminal',
      },
      {
        candidate: { id: 'tab-reserved', state: makeTabState('tab-reserved'), createdByTerminalId: 'term-1' },
        expectedReason: 'reserved-for-close',
      },
    ];

    const ctx = {
      closingTerminalId: 'term-1',
      activeTabId: 'tab-active',
      affiliatedTabIds: new Set(['tab-user-attached', 'tab-user-popup']),
      sharedByUserTabIds: new Set(['tab-shared']),
      heldByOtherSessionTabIds: new Set(['tab-other-owner']),
      reservedForCloseTabIds: new Set(['tab-reserved']),
    };

    for (const item of cases) {
      const decision = shouldCloseTabOnTerminalClose(item.candidate, ctx);
      assert.deepStrictEqual(decision, { close: false, reason: item.expectedReason });
    }
  });
});

describe('NativeTabHost worker tab close integration', () => {
  it('still closes worker-created tabs on reap even if releaseSessionTabPool and clearTerminalAgentAffinity ran earlier', () => {
    const { host, tabs, webContents } = createHostHarness([
      { id: 'tab-user-home', url: 'https://user.test/home' },
      { id: 'tab-worker-a', url: 'https://worker.test/a', createdByTerminalId: 'worker-reap' },
      { id: 'tab-worker-b', url: 'https://worker.test/b', ephemeral: true, createdByTerminalId: 'worker-reap' },
    ], 'tab-user-home');

    // Simulate AttachmentRegistry.notifyDispose or terminal close button clearing pool/affinity first
    host.sessionTabPools.set('worker-reap', new Set(['tab-worker-a', 'tab-worker-b']));
    host.releaseSessionTabPool('worker-reap');
    host.clearTerminalAgentAffinity('worker-reap');

    const result = host.reapWorkerTabsForClosedTerminal('worker-reap');
    assert.deepStrictEqual(result.closed.sort(), ['tab-worker-a', 'tab-worker-b']);
    assert.strictEqual(tabs.has('tab-worker-a'), false);
    assert.strictEqual(tabs.has('tab-worker-b'), false);
    assert.strictEqual(tabs.has('tab-user-home'), true);
    assert.strictEqual(webContents.get('tab-worker-a')!.desktop.destroyCalls, 1);
    assert.strictEqual(webContents.get('tab-worker-b')!.desktop.destroyCalls, 1);
  });
});