/**
 * Idle-media policy: pausing has to be reversible and must never touch the tab the user is on, a tab
 * an agent is driving, audible playback, or a page that vetoed unloading. The sweep acts on
 * `pause: true`, so the refusals matter as much as the decision.
 */
import { after, before, describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MEDIA_IDLE_MS,
  MEDIA_FREEZE_CSS,
  MEDIA_PAUSE_SCRIPT,
  MEDIA_RESUME_SCRIPT,
  shouldPauseIdleMedia,
  type MediaIdleFacts,
} from '../../src/main/browser/tab-media-idle';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { URGENT_HIDDEN_MS } from '../../src/main/browser/memory-pressure-discard';
import { getLifecycleLogPath, lifecycleLogDrained } from '../../src/main/diagnostics/main-lifecycle-log';

let isolatedDataRoot = '';
const prevDataEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of ['ANTIFAN_DATA_ROOT', 'ANTIFAN_RUNTIME_DIR', 'ANTIFAN_CONFIG_DIR']) {
    prevDataEnv[key] = process.env[key];
  }
  isolatedDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-tab-media-idle-'));
  process.env.ANTIFAN_DATA_ROOT = isolatedDataRoot;
  process.env.ANTIFAN_RUNTIME_DIR = path.join(isolatedDataRoot, 'runtime');
  process.env.ANTIFAN_CONFIG_DIR = path.join(isolatedDataRoot, 'config');
  fs.mkdirSync(process.env.ANTIFAN_RUNTIME_DIR, { recursive: true });
  fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });
});

after(async () => {
  await lifecycleLogDrained();
  for (const [key, val] of Object.entries(prevDataEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  if (isolatedDataRoot) {
    fs.rmSync(isolatedDataRoot, { recursive: true, force: true });
  }
});

const idle: MediaIdleFacts = {
  presented: false,
  windowVisibleAndFocused: false,
  idleMs: MEDIA_IDLE_MS,
  playing: true,
  agentPlane: false,
  unloadVetoed: false,
};

describe('shouldPauseIdleMedia', () => {
  it('pauses a silent tab nobody is looking at once it is idle', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, playing: false, presented: true }), { pause: true });
  });

  it('never pauses audible playback, however long the window stays inactive', () => {
    assert.deepEqual(shouldPauseIdleMedia(idle), { pause: false, reason: 'audible-media' });
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, idleMs: MEDIA_IDLE_MS * 10 }), { pause: false, reason: 'audible-media' });
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, presented: true }), { pause: false, reason: 'audible-media' });
  });

  it('never touches a tab while its window is focused and visible', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, windowVisibleAndFocused: true }), { pause: false, reason: 'window-in-use' });
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, windowVisibleAndFocused: true, idleMs: MEDIA_IDLE_MS * 10 }), { pause: false, reason: 'window-in-use' });
  });

  it('waits out the idle floor exactly', () => {
    const silent: MediaIdleFacts = { ...idle, playing: false, presented: true };
    assert.deepEqual(shouldPauseIdleMedia({ ...silent, idleMs: MEDIA_IDLE_MS - 1 }), { pause: false, reason: 'not-idle' });
    assert.deepEqual(shouldPauseIdleMedia({ ...silent, idleMs: MEDIA_IDLE_MS }), { pause: true });
  });

  it('leaves an agent-driven tab alone', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, agentPlane: true }), { pause: false, reason: 'agent-plane' });
  });

  it('leaves a page that vetoed unloading alone', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, unloadVetoed: true }), { pause: false, reason: 'unload-veto' });
  });

  it('does not warm-freeze a silent background tab that is not presented', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, playing: false }), { pause: false, reason: 'not-playing' });
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, playing: false, presented: true }), { pause: true });
  });

  // Approved scope: an unfocused window counts as out of sight even when its page is presented and
  // still on screen, because that page can sit beside the focused window and keep a core busy. Only
  // silent pages are frozen — audible playback is refused above — and the host exempts
  // agent/MCP/CDP-bound tabs, so a theme QA capture never runs against a frozen page; activating the
  // tab thaws it immediately.
  it('freezes the presented page of an unfocused window, but never of a focused one', () => {
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, playing: false, presented: true }), { pause: true });
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, playing: false, presented: true, windowVisibleAndFocused: true }), { pause: false, reason: 'window-in-use' });
    assert.deepEqual(shouldPauseIdleMedia({ ...idle, playing: false, presented: true, agentPlane: true }), { pause: false, reason: 'agent-plane' });
  });
});

describe('NativeTabHost pauseIdleMedia / resumeIdleMedia', () => {
  const buildHost = (opts: {
    activeTabId: string;
    focused: boolean;
    onDuringProbe?: (tab: { lastActiveAt: number }, winState: { focused: boolean }) => void;
  }) => {
    const winState = { focused: opts.focused };
    const inserted: string[] = [];
    const removed: string[] = [];
    const scripts: string[] = [];
    const tab = {
      lastActiveAt: 1000,
      state: { hibernated: false },
      view: {
        webContents: {
          id: 42,
          isDestroyed: () => false,
          insertCSS: async (css: string) => {
            inserted.push(css);
            return 'css-key-1';
          },
          removeInsertedCSS: (key: string) => {
            removed.push(key);
          },
          executeJavaScript: async (script: string) => {
            scripts.push(script);
            opts.onDuringProbe?.(tab, winState);
            return 1;
          },
        },
      },
      mobileView: null,
    };
    const raw = Object.create(NativeTabHost.prototype) as Record<string, unknown>;
    raw.tabs = new Map([['tab-1', tab]]);
    raw.tabOrder = ['tab-1'];
    raw.activeTabId = opts.activeTabId;
    raw.mediaFrozenTabs = new Map<string, string[]>();
    raw.schedulePersist = () => {};
    raw.persistSync = () => {};
    raw.shell = {
      window: {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => winState.focused,
      },
    };
    return {
      host: raw as unknown as {
        pauseIdleMedia: (id: string) => Promise<void>;
        resumeIdleMedia: (id: string) => void;
        mediaFrozenTabs: Map<string, string[]>;
      },
      inserted,
      removed,
      scripts,
    };
  };

  it('keeps a background tab of an unfocused window frozen until it is resumed', async () => {
    const { host, inserted, removed, scripts } = buildHost({ activeTabId: 'other-tab', focused: false });
    await host.pauseIdleMedia('tab-1');
    assert.deepEqual(inserted, [MEDIA_FREEZE_CSS]);
    assert.deepEqual(removed, []);
    assert.deepEqual(scripts, [MEDIA_PAUSE_SCRIPT]);
    assert.deepEqual(host.mediaFrozenTabs.get('tab-1'), ['css-key-1']);

    host.resumeIdleMedia('tab-1');
    assert.deepEqual(removed, ['css-key-1']);
    assert.deepEqual(scripts, [MEDIA_PAUSE_SCRIPT, MEDIA_RESUME_SCRIPT]);
    assert.equal(host.mediaFrozenTabs.has('tab-1'), false);
  });

  it('undoes the freeze at once when the window regains focus while the pause probe is in flight', async () => {
    const { host, removed, scripts } = buildHost({
      activeTabId: 'other-tab',
      focused: false,
      onDuringProbe: (_tab, winState) => { winState.focused = true; },
    });
    await host.pauseIdleMedia('tab-1');
    assert.deepEqual(removed, ['css-key-1']);
    assert.deepEqual(scripts, [MEDIA_PAUSE_SCRIPT, MEDIA_RESUME_SCRIPT]);
    assert.equal(host.mediaFrozenTabs.has('tab-1'), false);
  });

  it('undoes the freeze at once when the tab gets input while the pause probe is in flight', async () => {
    const { host, removed, scripts } = buildHost({
      activeTabId: 'other-tab',
      focused: false,
      onDuringProbe: (tab) => { tab.lastActiveAt = 2000; },
    });
    await host.pauseIdleMedia('tab-1');
    assert.deepEqual(removed, ['css-key-1']);
    assert.deepEqual(scripts, [MEDIA_PAUSE_SCRIPT, MEDIA_RESUME_SCRIPT]);
    assert.equal(host.mediaFrozenTabs.has('tab-1'), false);
  });

  it('keeps active tab of an unfocused window frozen without self-resuming and allows CSS-only or stale frozen discard', async () => {
    const { host, removed } = buildHost({ activeTabId: 'tab-1', focused: false });
    await host.pauseIdleMedia('tab-1');
    assert.deepEqual(removed, []);
    assert.deepEqual(host.mediaFrozenTabs.get('tab-1'), ['css-key-1']);

    const fullHost = host as unknown as {
      sweepIdleMedia: () => Promise<void>;
      urgentDiscardCandidate: (now: number) => { tabId: string } | null;
      hibernateTab: (id: string, opts?: { skipIdleCheck?: boolean; idleMs?: number; allowFrozenDiscard?: boolean }) => Promise<boolean>;
      isTabPlayingMedia: (id: string, tab: unknown, opts?: { ignoreFrozenMedia?: boolean; now?: number }) => boolean;
      mediaFrozenMeta?: Map<string, { frozenAt: number; hadPlayingMedia: boolean }>;
      tabs: Map<string, { state: Record<string, unknown>; lastActiveAt: number; view: { webContents: Record<string, unknown> } }>;
      hibernatingTabIds: Set<string>;
      unloadVetoedTabIds: Set<string>;
      shell: { window: Record<string, unknown>; surface: { children: unknown[]; removeChildView: () => void }; shownToUser?: boolean };
      playingMediaPanes?: Set<string>;
      resolveEffectiveIdleDiscardConfig?: () => { enabled: boolean; idleMs: number };
      schedulePersist?: () => void;
      broadcastState?: () => void;
    };

    const tab = fullHost.tabs.get('tab-1')!;
    tab.state = { id: 'tab-1', url: 'https://example.test/video', title: 'Video', isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 };
    fullHost.shell.shownToUser = false;
    fullHost.shell.surface = { children: [], removeChildView: () => {} };
    fullHost.shell.window.isFocused = () => false;
    fullHost.hibernatingTabIds = new Set();
    fullHost.unloadVetoedTabIds = new Set();
    fullHost.playingMediaPanes = new Set(['tab-1:desktop']);
    fullHost.resolveEffectiveIdleDiscardConfig = () => ({ enabled: true, idleMs: 60_000 });
    fullHost.schedulePersist = () => {};
    fullHost.broadcastState = () => {};
    let closeCount = 0;
    const destroyedListeners: Array<() => void> = [];
    (tab.view.webContents as Record<string, unknown>).isCurrentlyAudible = () => false;
    (tab.view.webContents as Record<string, unknown>).isDevToolsOpened = () => false;
    (tab.view.webContents as Record<string, unknown>).debugger = { isAttached: () => false };
    (tab.view.webContents as Record<string, unknown>).close = () => {
      closeCount += 1;
      for (const fn of destroyedListeners.splice(0)) fn();
    };
    (tab.view.webContents as Record<string, unknown>).once = (ev: string, fn: () => void) => {
      if (ev === 'destroyed') destroyedListeners.push(fn);
    };

    await fullHost.sweepIdleMedia();
    assert.equal(host.mediaFrozenTabs.has('tab-1'), true);
    assert.deepEqual(removed, []);

    const baseNow = Date.now();
    const urgentNow = baseNow + URGENT_HIDDEN_MS + 1000;
    assert.equal(fullHost.urgentDiscardCandidate(baseNow), null);
    const candidate = fullHost.urgentDiscardCandidate(urgentNow);
    assert.equal(candidate?.tabId, 'tab-1');
    assert.equal(fullHost.isTabPlayingMedia('tab-1', tab, { ignoreFrozenMedia: true, now: urgentNow }), false);

    // CSS-only freeze (hadPlayingMedia: false) must allow immediate hibernateTab without 30m wait
    fullHost.mediaFrozenMeta!.set('tab-1', { frozenAt: baseNow, hadPlayingMedia: false });
    assert.equal(fullHost.isTabPlayingMedia('tab-1', tab, { now: baseNow }), false);

    // Frozen audio past 30m must allow regular hibernateTab and trigger wc.close()
    fullHost.mediaFrozenMeta!.set('tab-1', { frozenAt: baseNow - 31 * 60_000, hadPlayingMedia: true });
    const slept = await fullHost.hibernateTab('tab-1', { skipIdleCheck: true });
    assert.equal(slept, true);
    assert.equal(closeCount, 1);
    assert.equal(host.mediaFrozenTabs.has('tab-1'), false);
    assert.equal(fullHost.mediaFrozenMeta?.has('tab-1') ?? false, false);

    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    assert.ok(logPath && path.resolve(logPath).startsWith(path.resolve(isolatedDataRoot)), 'lifecycle journal must stay isolated in temp root');
    const logContent = fs.readFileSync(logPath, 'utf8');
    assert.match(logContent, /"event":"tabhost\.tabDiscarded"/);
    assert.doesNotMatch(logContent, /"event":"tabhost\.persistFailed"/);
  });

  it('undoes freeze if active tab switches to that tab during the pause probe', async () => {
    const rawHost = buildHost({
      activeTabId: 'other-tab',
      focused: false,
      onDuringProbe: () => {
        (rawHost.host as unknown as { activeTabId: string }).activeTabId = 'tab-1';
      },
    });
    await rawHost.host.pauseIdleMedia('tab-1');
    assert.deepEqual(rawHost.removed, ['css-key-1']);
    assert.equal(rawHost.host.mediaFrozenTabs.has('tab-1'), false);
  });

  it('detaches media focus listeners from host window on dispose after dock or lend', async () => {
    const { EventEmitter } = await import('node:events');
    const makeWindow = () => {
      const ee = new EventEmitter();
      return Object.assign(ee, {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => false,
      });
    };
    const hostWin = makeWindow();
    const shellWin = makeWindow();
    const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
    host.shell = {
      window: shellWin,
      presentingWindow: hostWin,
      lentForCapture: true,
      disposeChrome: () => {},
    };
    host.tabs = new Map([[
      'tab-1',
      {
        lastActiveAt: Date.now() - 10 * 60 * 1000,
        state: { hibernated: false, isLoading: false },
        view: {
          webContents: {
            id: 42,
            isDestroyed: () => false,
            insertCSS: async () => 'css-key-1',
            removeInsertedCSS: () => {},
            isCurrentlyAudible: () => false,
            isDevToolsOpened: () => false,
          },
        },
      },
    ]]);
    host.activeTabId = 'tab-1';
    host.tabOrder = ['tab-1'];
    host.automationTabId = null;
    host.mediaFrozenTabs = new Map([['tab-1', ['css-key-1']]]);
    host.mediaFrozenMeta = new Map();
    host.playingMediaPanes = new Set();
    host.unloadVetoedTabIds = new Set();
    host.hibernatingTabIds = new Set();
    host.hibernationBoundTabIds = () => new Set();
    host.hibernationCdpBoundTabIds = () => new Set();
    host.isTabPlayingMedia = () => false;
    host.broadcastState = () => {};
    host.schedulePersist = () => {};
    host.persistSync = () => {};
    host.disposeChildViewContents = () => {};
    host.releaseTerminalSubscriptions = () => {};
    host.clearCaptureHostIdleReap = () => {};
    host.cleanupWebContents = () => {};
    host.networkTracker = { dispose: () => {} };
    host.previewWatcherPool = new Map();
    host.terminalWindows = new Map();
    host.terminalWindowMeta = new Map();
    host.terminalDisplayedSessions = new Map();
    host.tabPreviewUnsubscribers = new Map();
    host.claimTerminalWindowsLeftBehind = () => {};
    host.windowOwnerKey = () => 'test';
    host.isDisposed = false;

    await (host as unknown as { sweepIdleMedia: () => Promise<void> }).sweepIdleMedia();
    assert.equal(hostWin.listenerCount('focus'), 1);
    assert.equal(hostWin.listenerCount('restore'), 1);
    assert.equal(hostWin.listenerCount('show'), 1);

    (host as unknown as NativeTabHost).dispose();
    assert.equal(hostWin.listenerCount('focus'), 0);
    assert.equal(hostWin.listenerCount('restore'), 0);
    assert.equal(hostWin.listenerCount('show'), 0);

    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    if (logPath && fs.existsSync(logPath)) {
      assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /"event":"tabhost\.persistFailed"/);
    }
  });

  it('re-attaches media focus listeners on shell.window after undock and thaws frozen media on focus', async () => {
    const { EventEmitter } = await import('node:events');
    const makeWindow = () => {
      const ee = new EventEmitter();
      return Object.assign(ee, {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => false,
      });
    };
    const hostWin = makeWindow();
    const shellWin = makeWindow();
    const removed: string[] = [];
    const shell = {
      window: shellWin,
      presentingWindow: hostWin,
      lentForCapture: true,
    };
    const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
    host.shell = shell;
    host.tabs = new Map([[
      'tab-1',
      {
        lastActiveAt: Date.now() - 10 * 60 * 1000,
        state: { hibernated: false, isLoading: false },
        view: {
          webContents: {
            id: 43,
            isDestroyed: () => false,
            insertCSS: async () => 'css-key-1',
            removeInsertedCSS: (key: string) => { removed.push(key); },
            isCurrentlyAudible: () => false,
            isDevToolsOpened: () => false,
          },
        },
      },
    ]]);
    host.activeTabId = 'tab-1';
    host.tabOrder = ['tab-1'];
    host.automationTabId = null;
    host.mediaFrozenTabs = new Map([['tab-1', ['css-key-1']]]);
    host.mediaFrozenMeta = new Map();
    host.playingMediaPanes = new Set();
    host.unloadVetoedTabIds = new Set();
    host.hibernatingTabIds = new Set();
    host.hibernationBoundTabIds = () => new Set();
    host.hibernationCdpBoundTabIds = () => new Set();
    host.isTabPlayingMedia = () => false;
    host.broadcastState = () => {};
    host.schedulePersist = () => {};
    host.persistSync = () => {};

    await (host as unknown as { sweepIdleMedia: () => Promise<void> }).sweepIdleMedia();
    assert.equal(hostWin.listenerCount('focus'), 1);
    assert.equal(shellWin.listenerCount('focus'), 0);

    // Focusing hostWin while lentForCapture is true must NOT thaw the tab prematurely.
    hostWin.emit('focus');
    await Promise.resolve();
    assert.deepEqual(removed, []);
    assert.equal((host.mediaFrozenTabs as Map<string, string[]>).has('tab-1'), true);

    // Simulate undock back to shell.window.
    shell.presentingWindow = shellWin;
    shell.lentForCapture = false;
    await (host as unknown as { sweepIdleMedia: () => Promise<void> }).sweepIdleMedia();

    assert.equal(hostWin.listenerCount('focus'), 0);
    assert.equal(hostWin.listenerCount('restore'), 0);
    assert.equal(hostWin.listenerCount('show'), 0);
    assert.equal(shellWin.listenerCount('focus'), 1);
    assert.equal(shellWin.listenerCount('restore'), 1);
    assert.equal(shellWin.listenerCount('show'), 1);

    shellWin.emit('focus');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(removed, ['css-key-1']);
    assert.equal((host.mediaFrozenTabs as Map<string, string[]>).has('tab-1'), false);
  });

  it('thaws frozen media immediately inside noteWindowFocused when not lentForCapture', async () => {
    const removed: string[] = [];
    const shell = { lentForCapture: true };
    const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
    host.shell = shell;
    host.tabs = new Map([[
      'tab-1',
      {
        state: { hibernated: false, isLoading: false },
        view: {
          webContents: {
            id: 44,
            isDestroyed: () => false,
            removeInsertedCSS: (key: string) => { removed.push(key); },
          },
        },
      },
    ]]);
    host.mediaFrozenTabs = new Map([['tab-1', ['css-key-focus']]]);
    host.mediaFrozenMeta = new Map();
    host.windowBlurredAtMs = null;

    (host as unknown as { noteWindowFocused: () => void }).noteWindowFocused();
    await Promise.resolve();
    assert.deepEqual(removed, []);
    assert.equal((host.mediaFrozenTabs as Map<string, string[]>).has('tab-1'), true);

    shell.lentForCapture = false;
    (host as unknown as { noteWindowFocused: () => void }).noteWindowFocused();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(removed, ['css-key-focus']);
    assert.equal((host.mediaFrozenTabs as Map<string, string[]>).has('tab-1'), false);
  });

  it('reseats the idle clock when the window loses attention instead of counting from the last switch', () => {
    const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
    const presented = {
      lastActiveAt: 1000,
      state: { hibernated: false, isLoading: false },
      view: { webContents: { id: 71, isDestroyed: () => false } },
    };
    const background = {
      lastActiveAt: 1000,
      state: { hibernated: false, isLoading: false },
      view: { webContents: { id: 72, isDestroyed: () => false } },
    };
    host.shell = { lentForCapture: true };
    host.tabs = new Map([['tab-1', presented], ['tab-2', background]]);
    host.activeTabId = 'tab-1';
    host.windowBlurredAtMs = null;
    const before = Date.now();
    (host as unknown as { noteWindowBlurred: () => void }).noteWindowBlurred();
    assert.ok(presented.lastActiveAt >= before, 'blur must reseat the presented tab clock');
    assert.equal(background.lastActiveAt, 1000, 'a background tab keeps its own clock');
    presented.lastActiveAt = 1000;
    (host as unknown as { noteWindowMinimized: () => void }).noteWindowMinimized();
    assert.ok(presented.lastActiveAt >= before, 'minimize must reseat it too');
    presented.lastActiveAt = 1000;
    (host as unknown as { noteWindowHidden: () => void }).noteWindowHidden();
    assert.ok(presented.lastActiveAt >= before, 'hide must reseat it too');
  });

  it('freezes only silent pages: an audible tab of an unfocused window keeps playing', async () => {
    const makeWindow = (focused: boolean) => Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => focused,
    });
    const hostWin = makeWindow(false);
    const shellWin = makeWindow(false);
    const inserted: string[] = [];
    let audible = true;
    const tab = {
      lastActiveAt: Date.now() - 60 * 60 * 1000,
      state: { hibernated: false, isLoading: false },
      view: {
        webContents: {
          id: 73,
          isDestroyed: () => false,
          insertCSS: async (css: string) => { inserted.push(css); return 'css-audible'; },
          removeInsertedCSS: () => {},
          executeJavaScript: async () => 1,
          isCurrentlyAudible: () => audible,
          isDevToolsOpened: () => false,
        },
      },
      mobileView: null,
    };
    const host = Object.create(NativeTabHost.prototype) as unknown as Record<string, unknown>;
    host.shell = { window: shellWin, presentingWindow: hostWin, lentForCapture: true };
    host.tabs = new Map([['tab-1', tab]]);
    host.activeTabId = 'tab-1';
    host.tabOrder = ['tab-1'];
    host.automationTabId = null;
    host.mediaFrozenTabs = new Map();
    host.mediaFrozenMeta = new Map();
    host.playingMediaPanes = new Set();
    host.unloadVetoedTabIds = new Set();
    host.hibernatingTabIds = new Set();
    host.hibernationBoundTabIds = () => new Set();
    host.hibernationCdpBoundTabIds = () => new Set();
    host.isTabPlayingMedia = () => false;
    host.broadcastState = () => {};
    host.schedulePersist = () => {};
    host.persistSync = () => {};
    host.disposeChildViewContents = () => {};
    host.releaseTerminalSubscriptions = () => {};
    host.clearCaptureHostIdleReap = () => {};
    host.cleanupWebContents = () => {};
    host.networkTracker = { dispose: () => {} };
    host.previewWatcherPool = new Map();
    host.terminalWindows = new Map();
    host.terminalWindowMeta = new Map();
    host.terminalDisplayedSessions = new Map();
    host.tabPreviewUnsubscribers = new Map();
    host.claimTerminalWindowsLeftBehind = () => {};
    host.windowOwnerKey = () => 'test';
    host.isDisposed = false;

    const sweep = () => (host as unknown as { sweepIdleMedia: () => Promise<void> }).sweepIdleMedia();
    await sweep();
    assert.deepEqual(inserted, [], 'audible playback must never be frozen');
    assert.equal((host.mediaFrozenTabs as Map<string, string[]>).size, 0);

    audible = false;
    await sweep();
    assert.deepEqual(inserted, [MEDIA_FREEZE_CSS], 'a silent page is still frozen once it is out of sight');
    assert.equal((host.mediaFrozenTabs as Map<string, string[]>).has('tab-1'), true);
  });
});
