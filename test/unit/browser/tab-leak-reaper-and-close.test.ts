/**
 * Regression suite for orphan `about:blank` tab leaks, deterministic reaping,
 * non-hanging close/teardown (including Electron 43 WebContents.close fallback),
 * about:blank isLoading settle, idempotent alreadyGone closes, and cross-session isolation.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AUTOMATION_BLANK_TAB_CLOSE_IDLE_MS,
  shouldReapOrphanBlankTab,
  type OrphanBlankReapContext,
} from '../../../src/main/browser/tab-hibernation';
import { NativeTabHost, type NativeTabRecord } from '../../../src/main/browser/native-tab-host';
import { BrowserControlPort, type BrowserHostPort } from '../../../src/main/tools/browser-control-port';
import { CapabilityError, type BrowserTarget } from '../../../src/shared/control-plane-contracts';
import { createShellDouble, type ShellDoubleWindow } from '../../support/project-window-shell-double';
import type { AntiFanTab } from '../../../src/shared/contracts';

// Redirect lifecycle journal away from the live user runtime.
process.env.ANTIFAN_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-tab-leak-reaper-'));

type TestHost = any;

interface FakeWc {
  id: number;
  destroyed: boolean;
  closeCalls: Array<{ waitForBeforeUnload?: boolean } | undefined>;
  destroyCalls: number;
  debuggerDetached: boolean;
  hasDestroyMethod: boolean;
  isDestroyed(): boolean;
  isDevToolsOpened(): boolean;
  debugger: {
    isAttached(): boolean;
    detach(): void;
  };
  close(opts?: { waitForBeforeUnload?: boolean }): void;
  destroy?: () => void;
}

let wcCounter = 9000;

function makeFakeWc(opts: { hasDestroyMethod?: boolean; debuggerAttached?: boolean } = {}): FakeWc {
  const hasDestroyMethod = opts.hasDestroyMethod ?? true;
  let attached = opts.debuggerAttached ?? false;
  const wc: FakeWc = {
    id: ++wcCounter,
    destroyed: false,
    closeCalls: [],
    destroyCalls: 0,
    debuggerDetached: false,
    hasDestroyMethod,
    isDestroyed: () => wc.destroyed,
    isDevToolsOpened: () => false,
    debugger: {
      isAttached: () => attached,
      detach: () => {
        attached = false;
        wc.debuggerDetached = true;
      },
    },
    close(closeOpts) {
      wc.closeCalls.push(closeOpts);
      wc.destroyed = true;
    },
  };
  if (hasDestroyMethod) {
    wc.destroy = () => {
      wc.destroyCalls += 1;
      wc.destroyed = true;
    };
  }
  return wc;
}

interface TabSeed {
  id: string;
  url: string;
  lastActiveAt?: number;
  agentActivityAt?: number;
  mintedByAutomation?: boolean;
  createdByTerminalId?: string;
  terminalSessionId?: string;
  capsuleId?: string;
  projectId?: string;
  pinned?: boolean;
  ephemeral?: boolean;
  hibernated?: boolean;
  aiState?: AntiFanTab['aiState'];
  hasDestroyMethod?: boolean;
  debuggerAttached?: boolean;
}

function makeHostHarness(
  seeds: TabSeed[],
  opts: {
    activeTabId?: string;
    shownToUser?: boolean;
    boundTabIds?: Set<string>;
    cdpBoundTabIds?: Set<string>;
    automationTabId?: string | null;
    terminalOnly?: boolean;
  } = {},
) {
  const host = Object.create(NativeTabHost.prototype) as TestHost;
  const tabs = new Map<string, NativeTabRecord>();
  const wcs = new Map<string, FakeWc>();
  const tabOrder: string[] = [];
  const children: unknown[] = [];

  for (const s of seeds) {
    const wc = makeFakeWc({
      hasDestroyMethod: s.hasDestroyMethod,
      debuggerAttached: s.debuggerAttached,
    });
    wcs.set(s.id, wc);
    const view = s.hibernated ? undefined : ({ webContents: wc } as any);
    const state: AntiFanTab = {
      id: s.id,
      url: s.url,
      title: s.url === 'about:blank' ? 'New Tab' : s.id,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      pinned: s.pinned,
      ephemeral: s.ephemeral ?? false,
      hibernated: s.hibernated ?? false,
      terminalSessionId: s.terminalSessionId,
      capsuleId: s.capsuleId,
      aiState: s.aiState,
    };
    tabs.set(s.id, {
      view,
      state,
      focusedPane: 'desktop',
      lastActiveAt: s.lastActiveAt ?? Date.now(),
      agentActivityAt: s.agentActivityAt,
      mintedByAutomation: s.mintedByAutomation,
      createdByTerminalId: s.createdByTerminalId,
      projectId: s.projectId,
    });
    if (!s.ephemeral) tabOrder.push(s.id);
  }

  const fakeWindow = {
    isDestroyed: () => false,
    isVisible: () => opts.shownToUser !== false,
    isMinimized: () => false,
    isFocused: () => opts.shownToUser !== false,
    contentView: {
      children,
      addChildView: (v: unknown) => { if (!children.includes(v)) children.push(v); },
      removeChildView: (v: unknown) => {
        const idx = children.indexOf(v);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
    on: () => {},
    removeListener: () => {},
  };

  const shell = createShellDouble({
    window: fakeWindow as unknown as ShellDoubleWindow,
  });
  (shell as any).shownToUser = opts.shownToUser !== false;

  host.isDisposed = false;
  host.tabs = tabs;
  host.tabOrder = tabOrder;
  host.activeTabId = opts.activeTabId ?? tabOrder[0] ?? '';
  host.automationTabId = opts.automationTabId ?? null;
  host.shell = shell;
  host.hibernatingTabIds = new Set<string>();
  host.unloadVetoedTabIds = new Set<string>();
  host.urgentRefusedTabs = new Map<string, number>();
  host.mediaFrozenTabs = new Map<string, string[]>();
  host.playingMediaPanes = new Set<string>();
  host.recentlyClosedTabs = [];
  host.tabPreviewUnsubscribers = new Map();
  host.sessionTabPools = new Map();
  host.closedTabAnchors = new Map();
  host.terminalAgentAffinity = new Map();
  host.documentGenerations = new Map();
  host.semanticDocumentGenerations = new Map();
  host.crossDocumentGenerations = new Map();
  host.targetOperationQueues = new Map();
  host.targetOperationOwners = new Map();
  host.tabThemeQaStates = new Map();
  host.pendingPageCloses = new Map();
  host.attemptAuthorizedCloses = new Set();
  host.closeAdmission = null;
  host.isInspecting = false;
  host.isLensActive = false;
  host.isFontFinderActive = false;
  host.broadcastState = () => {};
  host.reassertPresentedView = () => {};
  host.switchTab = (nextId: string) => {
    host.activeTabId = nextId;
    return true;
  };
  host.isTerminalOnlyWindow = () => opts.terminalOnly === true;
  host.ensureTabAwake = (id: string) => {
    const rec = tabs.get(id);
    if (!rec) return false;
    rec.state.hibernated = false;
    if (!rec.view) rec.view = { webContents: makeFakeWc() } as any;
    return true;
  };
  host.hibernationBoundTabIds = () => opts.boundTabIds ?? new Set<string>();
  host.hibernationCdpBoundTabIds = () => opts.cdpBoundTabIds ?? new Set<string>();
  host.networkTracker = { detachTarget: () => {} };
  host.splitCoordinator = { cleanupTab: () => {} };
  host.clearTabAgentWorking = () => {};
  host.cancelAttachLinger = () => {};
  host.unindexTabWebContents = () => {};
  host.rememberClosedTab = () => {};
  host.resolveTargetTabId = (id: string) => id;

  return { host, tabs, wcs };
}

describe('tab leak fix — create/close registry return to 0 & Electron 43 teardown', () => {
  it('closes N tabs and leaves tabs + tabOrder completely empty, falling back to wc.close({ waitForBeforeUnload: false }) when destroy() is absent', () => {
    const ids = ['tab-1', 'tab-2', 'tab-3', 'tab-4'];
    const { host, tabs, wcs } = makeHostHarness(
      ids.map((id, i) => ({
        id,
        url: i % 2 === 0 ? 'about:blank' : `https://example.test/${id}`,
        mintedByAutomation: true,
        hasDestroyMethod: i % 2 === 0, // half Electron-43 style (no destroy())
        debuggerAttached: i === 1,
      })),
      { activeTabId: 'tab-1', terminalOnly: true },
    );

    assert.equal(tabs.size, 4);
    for (const id of ids) {
      assert.equal(host.closeTab(id, 'mcp-tool'), true, `tab ${id} should close`);
    }

    assert.equal(tabs.size, 0, 'tabs registry must return to 0');
    assert.deepEqual(host.tabOrder, [], 'tabOrder must return to empty');
    assert.equal(wcs.get('tab-1')!.destroyCalls, 1, 'uses destroy() when available');
    assert.deepEqual(
      wcs.get('tab-2')!.closeCalls,
      [{ waitForBeforeUnload: false }],
      'falls back to unconditional close() when destroy() is removed in Electron 43',
    );
    assert.equal(wcs.get('tab-2')!.debuggerDetached, true, 'detaches CDP debugger before teardown');
    assert.equal(wcs.get('tab-4')!.destroyed, true);
  });

  it('findReusableIdleBlankTab reuses an existing idle automation blank tab instead of minting duplicates, while never stealing user or bound tabs', () => {
    const { host } = makeHostHarness(
      [
        { id: 'user-blank', url: 'about:blank', mintedByAutomation: false },
        { id: 'bound-blank', url: 'about:blank', mintedByAutomation: true, createdByTerminalId: 'term-1', projectId: 'proj-a' },
        { id: 'idle-blank', url: 'about:blank', mintedByAutomation: true, createdByTerminalId: 'term-1', projectId: 'proj-a', hibernated: true },
      ],
      { activeTabId: 'user-blank', boundTabIds: new Set(['bound-blank']) },
    );

    const picked = host.findReusableIdleBlankTab({ terminalSessionId: 'term-1', projectId: 'proj-a' });
    assert.equal(picked, 'idle-blank', 'reuses the idle automation blank tab for the same terminal');
    assert.equal(host.tabs.get('idle-blank')?.state.hibernated, false, 'wakes hibernated blank tab on reuse');

    // Never reuses user-opened blank tab when no automation blank tab is free.
    const { host: userOnlyHost } = makeHostHarness(
      [{ id: 'user-blank', url: 'about:blank', mintedByAutomation: false, projectId: 'proj-a' }],
      { activeTabId: 'user-blank' },
    );
    assert.equal(
      userOnlyHost.findReusableIdleBlankTab({ terminalSessionId: 'term-1', projectId: 'proj-a' }),
      undefined,
      'must not steal user-opened New Tab',
    );
  });
});

describe('tab leak fix — close non-existent tab returns alreadyGone without hanging', () => {
  it('returns alreadyGone:true for missing tab IDs and when host.closeTab returns false after the tab disappeared', () => {
    const live = new Set(['tab-bound', 'tab-race']);
    const host = {
      hasTab: (id: string) => live.has(id),
      getTabList: () => [...live].map((id) => ({ id })),
      isTabAllowed: () => true,
      closeTab: (id: string) => {
        if (id === 'tab-race') {
          // Simulates a concurrent Chromium target vanish between pre-check and closeTab().
          live.delete(id);
          return false;
        }
        return live.delete(id);
      },
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(host);
    const target: BrowserTarget = {
      projectId: 'proj',
      workspaceId: 'ws',
      runtimeId: 'rt',
      tabId: 'tab-bound',
      browserEpoch: 1,
      documentGeneration: 1,
    };

    const missing = port.closeTab('tab-does-not-exist', { target });
    assert.deepEqual(missing, { closed: false, tabId: 'tab-does-not-exist', alreadyGone: true });

    const raced = port.closeTab('tab-race', { target });
    assert.deepEqual(raced, { closed: false, tabId: 'tab-race', alreadyGone: true });
  });

  it('purges dangling tabOrder/hibernation bookkeeping when NativeTabHost.closeTab is called on an already-gone tab', () => {
    const { host } = makeHostHarness([{ id: 'tab-live', url: 'https://example.test/' }], { activeTabId: 'tab-live' });
    host.tabOrder.push('tab-ghost');
    host.hibernatingTabIds.add('tab-ghost');

    assert.equal(host.closeTab('tab-ghost', 'user-toolbar'), false);
    assert.deepEqual(host.tabOrder, ['tab-live']);
    assert.equal(host.hibernatingTabIds.has('tab-ghost'), false);
  });
});

describe('tab leak fix — deterministic orphan blank tab reaper (live-session safe)', () => {
  const T0 = 1_800_000_000_000;

  it('shouldReapOrphanBlankTab reaps only proven-orphaned junk about:blank tabs and NEVER reaps live-terminal or protected tabs', () => {
    const baseCtx: OrphanBlankReapContext = {
      activeTabId: 'tab-active',
      hostShown: true,
      now: T0,
      boundTabIds: new Set(['tab-bound']),
      cdpBoundTabIds: new Set(['tab-cdp']),
      liveAffinityTabIds: new Set(['tab-affinity']),
      deadTerminalIds: new Set(['term-dead']),
      liveTerminalIds: new Set(['term-live']),
      deadCapsuleIds: new Set(['cap-dead']),
      orphanBlankIdleMs: AUTOMATION_BLANK_TAB_CLOSE_IDLE_MS,
    };

    const makeTab = (
      id: string,
      overrides: Partial<AntiFanTab> = {},
      extra: { lastActiveAt?: number; mintedByAutomation?: boolean; createdByTerminalId?: string } = {},
    ) => ({
      id,
      state: {
        id,
        url: 'about:blank',
        title: 'New Tab',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        ...overrides,
      },
      lastActiveAt: extra.lastActiveAt ?? T0 - 10_000,
      mintedByAutomation: extra.mintedByAutomation,
      createdByTerminalId: extra.createdByTerminalId,
    });

    // Proven-orphaned reap cases:
    assert.deepEqual(
      shouldReapOrphanBlankTab(makeTab('t1', { terminalSessionId: 'term-dead' }, { createdByTerminalId: 'term-dead' }), baseCtx),
      { reap: true, reason: 'dead-terminal-blank' },
    );
    assert.deepEqual(
      shouldReapOrphanBlankTab(makeTab('t2', { capsuleId: 'cap-dead' }), baseCtx),
      { reap: true, reason: 'dead-capsule-blank' },
    );
    assert.deepEqual(
      shouldReapOrphanBlankTab(
        makeTab('t3', {}, { mintedByAutomation: true, lastActiveAt: T0 - AUTOMATION_BLANK_TAB_CLOSE_IDLE_MS }),
        baseCtx,
      ),
      { reap: true, reason: 'idle-automation-blank' },
    );

    // Live-session & unproven-dead terminal MUST NEVER be reaped:
    assert.deepEqual(
      shouldReapOrphanBlankTab(
        makeTab('t-live-term', { terminalSessionId: 'term-live' }, { mintedByAutomation: true, createdByTerminalId: 'term-live', lastActiveAt: 0 }),
        baseCtx,
      ),
      { reap: false },
      'must never close blank tab of a live terminal',
    );
    assert.deepEqual(
      shouldReapOrphanBlankTab(
        makeTab('t-unknown-term', { terminalSessionId: 'term-unknown' }, { mintedByAutomation: true, createdByTerminalId: 'term-unknown', lastActiveAt: 0 }),
        baseCtx,
      ),
      { reap: false },
      'must fail closed when terminal liveness is unknown (not proven dead)',
    );

    // Other protected cases:
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('tab-active', {}, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('tab-bound', {}, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('tab-cdp', {}, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('tab-affinity', {}, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('t-pin', { pinned: true }, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('t-work', { aiState: 'agent_working' }, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('t-real', { url: 'https://shop.test/' }, { mintedByAutomation: true, lastActiveAt: 0 }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('t-user-blank', {}, { mintedByAutomation: false, lastActiveAt: T0 - AUTOMATION_BLANK_TAB_CLOSE_IDLE_MS }), baseCtx), { reap: false });
    assert.deepEqual(shouldReapOrphanBlankTab(makeTab('t-fresh-auto', {}, { mintedByAutomation: true, lastActiveAt: T0 - 30_000 }), baseCtx), { reap: false });
  });

  it('NativeTabHost.reapOrphanBlankTabs closes only proven-orphaned blank tabs and preserves bound, active, live-terminal, and real-URL tabs', () => {
    const now = T0;
    const old = now - AUTOMATION_BLANK_TAB_CLOSE_IDLE_MS - 1_000;
    const { host, tabs } = makeHostHarness(
      [
        { id: 'tab-active', url: 'https://app.example.test/', lastActiveAt: now },
        { id: 'tab-bound-blank', url: 'about:blank', mintedByAutomation: true, lastActiveAt: old },
        { id: 'tab-dead-term-blank', url: 'about:blank', terminalSessionId: 'term-gone', lastActiveAt: now },
        { id: 'tab-dead-cap-blank', url: 'about:blank', capsuleId: 'cap-gone', lastActiveAt: now },
        { id: 'tab-unattributed-auto-blank', url: 'about:blank', mintedByAutomation: true, lastActiveAt: old },
        { id: 'tab-live-term-blank', url: 'about:blank', mintedByAutomation: true, createdByTerminalId: 'term-live', lastActiveAt: old },
        { id: 'tab-real-dead-term', url: 'https://docs.google.com/spreadsheets/d/1', terminalSessionId: 'term-gone', lastActiveAt: old },
        { id: 'tab-user-new-tab', url: 'about:blank', mintedByAutomation: false, lastActiveAt: old },
      ],
      {
        activeTabId: 'tab-active',
        boundTabIds: new Set(['tab-bound-blank']),
      },
    );

    const result = host.reapOrphanBlankTabs({
      now,
      deadTerminalIds: new Set(['term-gone']),
      deadCapsuleIds: new Set(['cap-gone']),
    });

    assert.deepEqual(
      result.closed.sort(),
      ['tab-dead-cap-blank', 'tab-dead-term-blank', 'tab-unattributed-auto-blank'],
    );
    assert.equal(tabs.has('tab-active'), true, 'active tab preserved');
    assert.equal(tabs.has('tab-bound-blank'), true, 'bound blank tab preserved');
    assert.equal(tabs.has('tab-live-term-blank'), true, 'blank tab owned by unproven-dead/live terminal preserved');
    assert.equal(tabs.has('tab-real-dead-term'), true, 'real URL tab preserved');
    assert.equal(tabs.has('tab-user-new-tab'), true, 'user-opened New Tab preserved');
  });

  it('reapIdleBlankTabIfOrphan closes an unheld automation blank tab on session end, but preserves it if a live peer still holds it', () => {
    const { host, tabs } = makeHostHarness(
      [
        { id: 'tab-active', url: 'https://app.example.test/' },
        { id: 'tab-session-blank', url: 'about:blank', mintedByAutomation: true, createdByTerminalId: 'term-1' },
        { id: 'tab-peer-held', url: 'about:blank', mintedByAutomation: true, createdByTerminalId: 'term-2' },
      ],
      { activeTabId: 'tab-active' },
    );
    host.terminalAgentAffinity.set('term-2@1', {
      tabId: 'tab-peer-held',
      primaryTabId: 'tab-peer-held',
      managedTabIds: new Set(['tab-peer-held']),
      lastUrl: 'about:blank',
    });

    assert.equal(host.reapIdleBlankTabIfOrphan('tab-peer-held'), false, 'must keep tab held by live peer affinity');
    assert.equal(tabs.has('tab-peer-held'), true);

    assert.equal(host.reapIdleBlankTabIfOrphan('tab-session-blank'), true, 'closes orphan automation blank tab on session end');
    assert.equal(tabs.has('tab-session-blank'), false);
  });
});

describe('tab leak fix — session isolation preserved on closeTab', () => {
  it('closes any live tab by tabId alone (no per-session ownership gate), reports a closed tab as already gone, and leaves other tabs untouched', () => {
    const live = new Set(['sessionA-initial-blank', 'sessionA-rebound', 'sessionB-live']);
    const closed: string[] = [];
    const host = {
      hasTab: (id: string) => live.has(id),
      getTabList: () => [...live].map((id) => ({ id })),
      isTabAllowed: (boundId: string, requestedId: string) => boundId === requestedId,
      closeTab: (id: string) => {
        closed.push(id);
        return live.delete(id);
      },
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(host);
    const sessionATarget: BrowserTarget = {
      projectId: 'proj-a',
      workspaceId: 'ws-a',
      runtimeId: 'rt-1',
      tabId: 'sessionA-rebound',
      browserEpoch: 1,
      documentGeneration: 1,
    };

    // Authority is by tabId alone: another session's live tab is reachable and closes.
    const siblingClose = port.closeTab('sessionB-live', { target: sessionATarget });
    assert.equal(siblingClose.closed, true);
    assert.equal(live.has('sessionB-live'), false);
    assert.deepEqual(closed, ['sessionB-live']);

    // The bootstrap blank tab is closable even after rebinding to another tab.
    const ownClose = port.closeTab('sessionA-initial-blank', {
      target: sessionATarget,
      creatorTabId: 'sessionA-initial-blank',
    });
    assert.equal(ownClose.closed, true);
    assert.equal(live.has('sessionA-initial-blank'), false);
    assert.equal(live.has('sessionA-rebound'), true, 'the rebound tab is untouched');

    // Closing an already-closed tab is idempotent.
    const again = port.closeTab('sessionB-live', { target: sessionATarget });
    assert.equal(again.closed, false);
    assert.equal(again.alreadyGone, true);
  });
});
