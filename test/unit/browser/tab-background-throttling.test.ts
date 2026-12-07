import { after, afterEach, describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NativeTabHost, type NativeTabRecord } from '../../../src/main/browser/native-tab-host';
import { FrameUnthrottleTracker, shouldThrottleTabView } from '../../../src/main/browser/tab-background-throttling';
import { lifecycleLogDrained } from '../../../src/main/diagnostics/main-lifecycle-log';
import type { AntiFanTab } from '../../../src/shared/contracts';
import { createShellDouble, type ShellDouble, type ShellDoubleWindow } from '../../support/project-window-shell-double';

const RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-throttle-runtime-'));
process.env.ANTIFAN_RUNTIME_DIR = RUNTIME_DIR;

interface PaneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ThrottlingEvent {
  tabId: string;
  pane: 'desktop' | 'mobile';
  allowed: boolean;
  attached: 'main-window' | 'capture-host' | 'detached';
}

interface TestPane {
  view: {
    webContents: {
      id: number;
      isDestroyed: () => boolean;
      isCrashed: () => boolean;
      getURL: () => string;
      getBackgroundThrottling: () => boolean;
      setBackgroundThrottling: (allowed: boolean) => void;
      invalidate: () => void;
      setZoomFactor: (factor: number) => void;
    };
    setBounds: (rect: PaneBounds) => void;
    getBounds: () => PaneBounds;
    setBackgroundColor: (color: string) => void;
  };
  isThrottled: () => boolean;
  setThrottledSilently: (allowed: boolean) => void;
  history: ThrottlingEvent[];
}

interface TestTabHandle {
  tab: NativeTabRecord;
  desktop: TestPane;
  mobile?: TestPane;
}

let nextWcId = 7100;

function createPane(
  tabId: string,
  pane: 'desktop' | 'mobile',
  initialThrottled: boolean,
  isAttachedWhere: (view: unknown) => 'main-window' | 'capture-host' | 'detached',
  globalEvents: ThrottlingEvent[],
): TestPane {
  let throttled = initialThrottled;
  let bounds: PaneBounds = { x: 0, y: 0, width: 1280, height: 800 };
  const history: ThrottlingEvent[] = [];
  const wcId = nextWcId++;

  const view: TestPane['view'] = {
    webContents: {
      id: wcId,
      isDestroyed: () => false,
      isCrashed: () => false,
      getURL: () => 'https://example.test/',
      getBackgroundThrottling: () => throttled,
      setBackgroundThrottling: (allowed: boolean) => {
        const event: ThrottlingEvent = {
          tabId,
          pane,
          allowed,
          attached: isAttachedWhere(view),
        };
        throttled = allowed;
        history.push(event);
        globalEvents.push(event);
      },
      invalidate: () => {},
      setZoomFactor: () => {},
    },
    setBounds: (rect: PaneBounds) => {
      bounds = { ...rect };
    },
    getBounds: () => ({ ...bounds }),
    setBackgroundColor: () => {},
  };

  return {
    view,
    isThrottled: () => throttled,
    setThrottledSilently: (allowed: boolean) => {
      throttled = allowed;
    },
    history,
  };
}

function createHarness(specs: Array<{
  id: string;
  aiState?: AntiFanTab['aiState'];
  ephemeral?: boolean;
  splitMode?: boolean;
  initialThrottled?: boolean;
  attached?: boolean;
}>, activeTabId: string) {
  const children: unknown[] = [];
  const captureHostChildren: unknown[] = [];
  const captureHostBounds: PaneBounds[] = [];
  let captureHostVisible = false;
  const globalEvents: ThrottlingEvent[] = [];

  const fakeCaptureHost = {
    isDestroyed: () => false,
    isVisible: () => captureHostVisible,
    showInactive: () => {
      captureHostVisible = true;
    },
    setBounds: (rect: PaneBounds) => {
      captureHostBounds.push({ ...rect });
    },
    contentView: {
      children: captureHostChildren,
      addChildView: (view: unknown) => {
        if (!captureHostChildren.includes(view)) captureHostChildren.push(view);
      },
      removeChildView: (view: unknown) => {
        const idx = captureHostChildren.indexOf(view);
        if (idx >= 0) captureHostChildren.splice(idx, 1);
      },
    },
  };

  const whereAttached = (view: unknown): 'main-window' | 'capture-host' | 'detached' => {
    if (children.includes(view)) return 'main-window';
    if (captureHostChildren.includes(view)) return 'capture-host';
    return 'detached';
  };

  const handles = new Map<string, TestTabHandle>();
  const tabs = new Map<string, NativeTabRecord>();
  const tabByWebContents = new WeakMap<object, { tabId: string; tab: NativeTabRecord }>();

  for (const spec of specs) {
    const isActive = spec.id === activeTabId;
    const desktop = createPane(
      spec.id,
      'desktop',
      spec.initialThrottled ?? !isActive,
      whereAttached,
      globalEvents,
    );
    const mobile = spec.splitMode
      ? createPane(spec.id, 'mobile', spec.initialThrottled ?? !isActive, whereAttached, globalEvents)
      : undefined;

    if (spec.attached ?? isActive) {
      children.push(desktop.view);
      if (mobile) children.push(mobile.view);
    }

    const state: AntiFanTab = {
      id: spec.id,
      url: 'https://example.test/',
      title: spec.id,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      splitMode: Boolean(spec.splitMode),
      ephemeral: spec.ephemeral,
      aiState: spec.aiState ?? 'idle',
    };

    const record = {
      state,
      view: desktop.view,
      ...(mobile ? { mobileView: mobile.view } : {}),
    } as unknown as NativeTabRecord;

    tabs.set(spec.id, record);
    handles.set(spec.id, { tab: record, desktop, mobile });
    tabByWebContents.set(desktop.view.webContents, { tabId: spec.id, tab: record });
    if (mobile) {
      tabByWebContents.set(mobile.view.webContents, { tabId: spec.id, tab: record });
    }
  }

  const windowDouble: ShellDoubleWindow = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    contentView: {
      children,
      addChildView: (view: unknown, index?: number) => {
        const at = typeof index === 'number' ? Math.max(0, Math.min(index, children.length)) : children.length;
        children.splice(at, 0, view);
      },
      removeChildView: (view: unknown) => {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
      },
    },
    on: () => {},
    removeListener: () => {},
  };

  const shell = createShellDouble({
    window: windowDouble,
    isSidebarOpen: false,
    sidebarWidth: 360,
  }) as unknown as ShellDouble;

  const host: any = Object.create(NativeTabHost.prototype);
  host.isDisposed = false;
  host.agentInputInFlight = 0;
  host.lastUserInputAtMs = 0;
  host.captureLift = null;
  host.captureLiftQueue = [];
  host.captureLiftToken = 0;
  host.captureHostWindow = null;
  host.ensureCaptureHostWindow = () => fakeCaptureHost;
  host.tabOrder = specs.map((s) => s.id);
  host.tabs = tabs;
  host.activeTabId = activeTabId;
  host.defaultUserAgent = 'MockDesktopUA';
  host.temporaryViewAttachCounts = new WeakMap();
  host.tabByWebContents = tabByWebContents;
  host.automationHost = {
    agentWorkingRefs: new Map<string, number>(),
    clearTabAgentWorking: () => {},
  };
  host.shell = shell;
  host.getToolbarHeight = () => 74;
  host.applyTabDeviceEmulation = async () => true;
  host.updateLayout = () => {};
  host.broadcastState = () => {};
  host.setSafeUserAgent = () => {};
  host.setupTabWebContentsEvents = () => {};
  host.destroyOwnedWebContents = () => {};
  host.schedulePersist = () => {};
  host.recentlyClosedTabs = [];
  host.tabPreviewUnsubscribers = new Map();
  host.tombstoneTerminalAgentAffinity = () => {};
  host.rememberClosedTab = () => {};
  host.unindexTabWebContents = () => {};
  host.recordTabClosedTelemetry = () => {};
  host.clearTabAgentWorking = () => {};

  return {
    host,
    handles,
    children,
    captureHostChildren,
    captureHostBounds,
    globalEvents,
  };
}

describe('tab-background-throttling policy & tracker', () => {
  it('shouldThrottleTabView throttles every inactive view without frame hold', () => {
    assert.strictEqual(shouldThrottleTabView({ isActiveTab: true, hasFrameHold: false }), false);
    assert.strictEqual(shouldThrottleTabView({ isActiveTab: true, hasFrameHold: true }), false);
    assert.strictEqual(shouldThrottleTabView({ isActiveTab: false, hasFrameHold: true }), false);
    assert.strictEqual(shouldThrottleTabView({ isActiveTab: false, hasFrameHold: false }), true);
  });

  it('FrameUnthrottleTracker handles nested, out-of-order, idempotent, and cleared releases', () => {
    const tracker = new FrameUnthrottleTracker<{ id: string }>();
    const view = { id: 'v1' };

    assert.strictEqual(tracker.count(view), 0);
    assert.strictEqual(tracker.hasHold(view), false);

    const rel1 = tracker.acquire(view);
    const rel2 = tracker.acquire(view);
    assert.strictEqual(tracker.count(view), 2);
    assert.strictEqual(tracker.hasHold(view), true);

    // Out-of-order release of outer token still keeps inner hold active.
    assert.strictEqual(rel1(), true);
    assert.strictEqual(rel1(), false, 'duplicate release must be idempotent');
    assert.strictEqual(tracker.count(view), 1);
    assert.strictEqual(tracker.hasHold(view), true);

    assert.strictEqual(rel2(), true);
    assert.strictEqual(tracker.count(view), 0);
    assert.strictEqual(tracker.hasHold(view), false);

    // Clear removes all active holds and prevents stale releases from touching future holds.
    const stale = tracker.acquire(view);
    tracker.clear(view);
    assert.strictEqual(tracker.hasHold(view), false);
    const fresh = tracker.acquire(view);
    assert.strictEqual(stale(), false, 'stale release after clear must not affect new hold');
    assert.strictEqual(tracker.count(view), 1);
    assert.strictEqual(fresh(), true);
    assert.strictEqual(tracker.count(view), 0);
  });
});

describe('NativeTabHost hidden agent tab throttling & scoped frame unthrottling', () => {
  afterEach(() => mock.timers.reset());

  it('hidden + agent working tabs remain throttled (backgroundThrottlingFor === true)', () => {
    const { host, handles } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-hidden-agent-state', aiState: 'agent_working', ephemeral: true, initialThrottled: false },
        { id: 'tab-hidden-agent-refs', aiState: 'idle', ephemeral: true, initialThrottled: false },
        { id: 'tab-hidden-idle', aiState: 'idle', initialThrottled: false },
      ],
      'tab-active',
    );
    host.automationHost.agentWorkingRefs.set('tab-hidden-agent-refs', 2);

    assert.strictEqual(
      host.backgroundThrottlingFor('tab-active', handles.get('tab-active')!.tab),
      false,
      'active tab must stay unthrottled',
    );
    assert.strictEqual(
      host.backgroundThrottlingFor('tab-hidden-agent-state', handles.get('tab-hidden-agent-state')!.tab),
      true,
      'hidden tab with aiState=agent_working must be throttled outside frame operations',
    );
    assert.strictEqual(
      host.backgroundThrottlingFor('tab-hidden-agent-refs', handles.get('tab-hidden-agent-refs')!.tab),
      true,
      'hidden tab with agentWorkingRefs>0 must be throttled outside frame operations',
    );
    assert.strictEqual(
      host.backgroundThrottlingFor('tab-hidden-idle', handles.get('tab-hidden-idle')!.tab),
      true,
      'hidden idle tab must be throttled',
    );

    host.applyTabThrottling();

    assert.strictEqual(handles.get('tab-active')!.desktop.isThrottled(), false);
    assert.strictEqual(handles.get('tab-hidden-agent-state')!.desktop.isThrottled(), true);
    assert.strictEqual(handles.get('tab-hidden-agent-refs')!.desktop.isThrottled(), true);
    assert.strictEqual(handles.get('tab-hidden-idle')!.desktop.isThrottled(), true);
  });

  it('hidden agent tab unthrottles during runWithAttachedTabView and re-throttles before detach', async () => {
    const { host, handles, children } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, initialThrottled: true },
      ],
      'tab-active',
    );
    host.automationHost.agentWorkingRefs.set('tab-agent', 1);
    const agent = handles.get('tab-agent')!;

    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true);

    let policyInsideCapture: boolean | undefined;
    let throttledInsideCapture: boolean | undefined;
    let throttledAfterMidPass: boolean | undefined;

    await host.runWithAttachedTabView(agent.desktop.view, async () => {
      policyInsideCapture = host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view);
      throttledInsideCapture = agent.desktop.isThrottled();
      host.applyTabThrottling();
      throttledAfterMidPass = agent.desktop.isThrottled();
    });

    assert.strictEqual(policyInsideCapture, false, 'inside capture: backgroundThrottlingFor must be false');
    assert.strictEqual(throttledInsideCapture, false, 'inside capture: webContents must be unthrottled');
    assert.strictEqual(throttledAfterMidPass, false, 'mid-capture applyTabThrottling must keep held view unthrottled');
    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true, 'after capture: policy returns to throttled');
    assert.strictEqual(agent.desktop.isThrottled(), true, 'after capture: webContents must be throttled again');
    assert.deepStrictEqual(
      agent.desktop.history.map((e) => `${e.allowed}:${e.attached}`),
      ['false:main-window', 'true:main-window'],
      'throttling transitions must happen only while the view is attached',
    );
    assert.deepStrictEqual(children, [handles.get('tab-active')!.desktop.view]);
  });

  it('re-throttles hidden agent tab even when the capture action throws', async () => {
    const { host, handles } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const agent = handles.get('tab-agent')!;

    await assert.rejects(
      host.runWithAttachedTabView(agent.desktop.view, async () => {
        assert.strictEqual(agent.desktop.isThrottled(), false);
        throw new Error('capture exploded');
      }),
      /capture exploded/,
    );

    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true);
    assert.strictEqual(agent.desktop.isThrottled(), true);
  });

  it('nested runWithAttachedTabView keeps view unthrottled until the outermost scope exits', async () => {
    const { host, handles } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const agent = handles.get('tab-agent')!;

    let insideDepth1: boolean | undefined;
    let insideDepth2: boolean | undefined;
    let afterInnerExit: boolean | undefined;
    let afterInnerApplyPass: boolean | undefined;

    await host.runWithAttachedTabView(agent.desktop.view, async () => {
      insideDepth1 = agent.desktop.isThrottled();
      await host.runWithAttachedTabView(agent.desktop.view, async () => {
        insideDepth2 = agent.desktop.isThrottled();
        assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), false);
      });
      afterInnerExit = agent.desktop.isThrottled();
      host.applyTabThrottling();
      afterInnerApplyPass = agent.desktop.isThrottled();
      assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), false);
    });

    assert.strictEqual(insideDepth1, false);
    assert.strictEqual(insideDepth2, false);
    assert.strictEqual(afterInnerExit, false, 'inner exit must NOT re-throttle while outer hold is active');
    assert.strictEqual(afterInnerApplyPass, false, 'applyTabThrottling between nested exit and outer exit must keep unthrottled');
    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true);
    assert.strictEqual(agent.desktop.isThrottled(), true, 'outermost exit re-throttles the hidden agent tab');
    assert.strictEqual(
      agent.desktop.history.length,
      2,
      'nested acquisition and inner release must not emit redundant setBackgroundThrottling calls',
    );
    assert.deepStrictEqual(
      agent.desktop.history.map((e) => e.allowed),
      [false, true],
    );
  });

  it('nested runWithAttachedTabView + acquireCaptureLift (offscreenCaptureOrigin) holds refcount across both', async () => {
    const { host, handles, captureHostChildren, captureHostBounds } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const agent = handles.get('tab-agent')!;

    await host.runWithAttachedTabView(agent.desktop.view, async () => {
      assert.strictEqual(agent.desktop.isThrottled(), false);
      const lease = await host.acquireCaptureLift(agent.desktop.view);
      assert.strictEqual(lease.origin, 'capture-host');
      assert.ok(captureHostChildren.includes(agent.desktop.view), 'pane moved onto offscreen capture host');
      assert.ok(captureHostBounds.length >= 1 && captureHostBounds[0]!.x < 0 && captureHostBounds[0]!.y < 0, 'offscreenCaptureOrigin placed host off-screen');
      assert.strictEqual(agent.desktop.isThrottled(), false);
      assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), false);

      lease.release('raster-finished');
      assert.strictEqual(agent.desktop.isThrottled(), false, 'releasing inner capture lift must keep outer attach hold unthrottled');
      assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), false);
    });

    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true);
    assert.strictEqual(agent.desktop.isThrottled(), true, 'exiting outer runWithAttachedTabView re-throttles the tab');
    assert.deepStrictEqual(
      agent.desktop.history.map((e) => e.allowed),
      [false, true],
    );
  });

  it('nested inner error caught by outer runWithAttachedTabView still keeps outer scope unthrottled until outer exits', async () => {
    const { host, handles } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const agent = handles.get('tab-agent')!;

    await host.runWithAttachedTabView(agent.desktop.view, async () => {
      await assert.rejects(
        host.runWithAttachedTabView(agent.desktop.view, async () => {
          throw new Error('inner fail');
        }),
        /inner fail/,
      );
      assert.strictEqual(agent.desktop.isThrottled(), false, 'outer hold remains unthrottled after inner error');
      assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), false);
    });

    assert.strictEqual(agent.desktop.isThrottled(), true);
  });

  it('standalone acquireCaptureLift unthrottles during offscreen lift and re-throttles on release', async () => {
    const { host, handles } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, attached: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const agent = handles.get('tab-agent')!;

    const lease = await host.acquireCaptureLift(agent.desktop.view);
    assert.strictEqual(lease.origin, 'capture-host');
    assert.strictEqual(agent.desktop.isThrottled(), false);
    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), false);

    lease.release('raster-finished');
    assert.strictEqual(agent.desktop.isThrottled(), true);
    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true);
  });

  it('lingerMs keeps view attached between burst calls but immediately re-throttles while lingering', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { host, handles, children } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-agent', aiState: 'agent_working', ephemeral: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const agent = handles.get('tab-agent')!;

    await host.runWithAttachedTabView(
      agent.desktop.view,
      async () => {
        assert.strictEqual(agent.desktop.isThrottled(), false);
      },
      false,
      { lingerMs: 500 },
    );

    assert.strictEqual(children.includes(agent.desktop.view), true, 'view stays attached during linger window');
    assert.strictEqual(agent.desktop.isThrottled(), true, 'view must be throttled during idle linger window');
    assert.strictEqual(host.backgroundThrottlingFor('tab-agent', agent.tab, agent.desktop.view), true);

    host.applyTabThrottling();
    assert.strictEqual(agent.desktop.isThrottled(), true);

    // Burst follow-up takes over the linger and temporarily unthrottles again.
    await host.runWithAttachedTabView(
      agent.desktop.view,
      async () => {
        assert.strictEqual(agent.desktop.isThrottled(), false);
      },
      false,
      { lingerMs: 500 },
    );
    assert.strictEqual(agent.desktop.isThrottled(), true);

    mock.timers.tick(1_000);
    assert.strictEqual(children.includes(agent.desktop.view), false, 'linger timer detaches view after burst');
    assert.strictEqual(agent.desktop.isThrottled(), true);
  });

  it('split-mode hidden tab unthrottles only the captured pane and handles mid-capture tab activation changes', async () => {
    const { host, handles } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-split-bg', aiState: 'agent_working', splitMode: true, initialThrottled: true },
      ],
      'tab-active',
    );
    const splitBg = handles.get('tab-split-bg')!;

    await host.runWithAttachedTabView(splitBg.mobile!.view, async () => {
      assert.strictEqual(splitBg.mobile!.isThrottled(), false, 'captured mobile pane is unthrottled');
      assert.strictEqual(splitBg.desktop.isThrottled(), true, 'sibling desktop pane of same hidden tab stays throttled');
      assert.strictEqual(host.backgroundThrottlingFor('tab-split-bg', splitBg.tab, splitBg.mobile!.view), false);
      assert.strictEqual(host.backgroundThrottlingFor('tab-split-bg', splitBg.tab, splitBg.desktop.view), true);
    }, true);

    assert.strictEqual(splitBg.mobile!.isThrottled(), true);
    assert.strictEqual(splitBg.desktop.isThrottled(), true);

    // Case: background tab becomes active during capture -> stays unthrottled when capture ends.
    await host.runWithAttachedTabView(splitBg.desktop.view, async () => {
      host.activeTabId = 'tab-split-bg';
    });
    assert.strictEqual(splitBg.desktop.isThrottled(), false, 'newly active tab remains unthrottled after capture exits');

    // Case: active tab becomes background during capture -> gets throttled when capture exits.
    await host.runWithAttachedTabView(splitBg.desktop.view, async () => {
      host.activeTabId = 'tab-active';
    });
    assert.strictEqual(splitBg.desktop.isThrottled(), true, 'tab that became hidden during capture is throttled on exit');
  });

  it('throttles active views when host is hidden unless held, and detaches cleanly on hide/minimize', () => {
    assert.strictEqual(shouldThrottleTabView({ isActiveTab: true, hasFrameHold: false, isHostHidden: true }), true);
    assert.strictEqual(shouldThrottleTabView({ isActiveTab: true, hasFrameHold: true, isHostHidden: true }), false);

    const { host, handles, children } = createHarness(
      [
        { id: 'tab-active', aiState: 'idle', initialThrottled: false },
        { id: 'tab-held', aiState: 'agent_working', initialThrottled: false },
      ],
      'tab-active',
    );
    const active = handles.get('tab-active')!;
    const held = handles.get('tab-held')!;
    children.push(held.desktop.view);
    const releaseHold = (host as unknown as { getFrameUnthrottleTracker: () => FrameUnthrottleTracker<object> }).getFrameUnthrottleTracker().acquire(held.desktop.view);

    host.noteWindowHidden();
    assert.strictEqual(children.includes(active.desktop.view), false, 'active pane is detached while window is hidden');
    assert.strictEqual(active.desktop.isThrottled(), true);
    const lastEvent = active.desktop.history[active.desktop.history.length - 1];
    assert.strictEqual(lastEvent?.allowed, true);
    assert.strictEqual(lastEvent?.attached, 'main-window', 'throttling runs before detaching from contentView');
    assert.strictEqual(children.includes(held.desktop.view), true, 'held frame view stays attached while capture holds it');

    releaseHold();
    (host as unknown as { updateLayout: () => void }).updateLayout = () => {
      if (!children.includes(active.desktop.view)) children.push(active.desktop.view);
    };
    host.noteWindowFocused();
    assert.strictEqual(children.includes(active.desktop.view), true, 'active pane re-attaches cleanly when window regains focus');
    assert.strictEqual(active.desktop.isThrottled(), false);
  });
});

after(async () => {
  await lifecycleLogDrained();
  try {
    fs.rmSync(RUNTIME_DIR, { recursive: true, force: true });
  } catch {}
});
