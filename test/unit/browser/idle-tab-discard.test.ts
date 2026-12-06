import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import {
  DEFAULT_IDLE_DISCARD_MINUTES,
  DEFAULT_IDLE_DISCARD_MS,
  DEFAULT_PASSWORD_GATE_GRACE_MS,
  DIRTY_FORM_PROBE_SCRIPT,
  DISCARD_SNAPSHOT_SCRIPT,
  IDLE_DISCARD_ENV_KEY,
  MAX_IDLE_DISCARD_MINUTES,
  MIN_IDLE_DISCARD_MINUTES,
  didExitPasswordGate,
  evaluateIdleTabDiscard,
  isPasswordGateUrl,
  parseIdleTabDiscardMinutes,
  resolveIdleTabDiscardConfig,
  sameUrlOrigin,
  selectIdleTabsToDiscard,
  type IdleTabDiscardCandidate,
  type IdleTabDiscardContext,
} from '../../../src/main/browser/idle-tab-discard';
import { NativeTabHost, type NativeTabRecord } from '../../../src/main/browser/native-tab-host';
import { getLifecycleLogPath, lifecycleLogDrained } from '../../../src/main/diagnostics/main-lifecycle-log';
import { TabDiagnosticsManager } from '../../../src/main/browser/tab-diagnostics';
import { SemanticRefRegistry } from '../../../src/main/browser/semantic-ref-registry';
import { migratePersistedTab, sanitizeTabForPersistence } from '../../../src/main/browser/split-review-coordinator';
import { createShellDouble, type ShellDoubleWindow } from '../../support/project-window-shell-double';
import type { AntiFanTab } from '../../../src/shared/contracts';

process.env.ANTIFAN_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-idle-discard-runtime-'));

const T0 = 1_700_000_000_000;

type JsdomInstance = {
  window: Window & typeof globalThis & { eval: (src: string) => unknown; close: () => void };
};
type JsdomCtor = new (html: string, options?: Record<string, unknown>) => JsdomInstance;

function loadJsdom(): JsdomCtor {
  const req = createRequire(__filename);
  const resolved = req.resolve('jsdom', { paths: [path.dirname(__filename)] });
  const mod = req(resolved) as { JSDOM: JsdomCtor };
  return mod.JSDOM;
}

function makeCandidate(overrides: Partial<IdleTabDiscardCandidate> = {}): IdleTabDiscardCandidate {
  return {
    id: 'tab-1',
    url: 'https://example.test/page',
    lastActiveAt: T0 - DEFAULT_IDLE_DISCARD_MS - 1,
    ...overrides,
  };
}

function makeCtx(overrides: Partial<IdleTabDiscardContext> = {}): IdleTabDiscardContext {
  return {
    now: T0,
    idleMs: DEFAULT_IDLE_DISCARD_MS,
    enabled: true,
    ...overrides,
  };
}

function makeTabState(overrides: Partial<AntiFanTab> = {}): AntiFanTab {
  return {
    id: 'tab-x',
    url: 'https://example.test/',
    title: 'Example Title',
    favicon: 'https://example.test/favicon.ico',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    ...overrides,
  };
}

interface FakeWebContents {
  id: number;
  destroyed: boolean;
  audible: boolean;
  devToolsOpened: boolean;
  dirtyForm: boolean;
  closeOutcome: 'destroyed' | 'will-prevent-unload';
  loadCalls: string[];
  execJs: string[];
  onceHandlers: Map<string, Array<() => void>>;
  isDestroyed(): boolean;
  isCurrentlyAudible(): boolean;
  isDevToolsOpened(): boolean;
  once(event: string, cb: () => void): void;
  emit(event: string): void;
  close(options?: { waitForBeforeUnload?: boolean }): void;
  executeJavaScript(code: string): Promise<unknown>;
  loadURL(url: string): Promise<void>;
  invalidate(): void;
  focus(): void;
}

let fakeWcId = 9000;

function makeFakeWebContents(opts: {
  audible?: boolean;
  devToolsOpened?: boolean;
  dirtyForm?: boolean;
  closeOutcome?: 'destroyed' | 'will-prevent-unload';
} = {}): FakeWebContents {
  const wc: FakeWebContents = {
    id: ++fakeWcId,
    destroyed: false,
    audible: Boolean(opts.audible),
    devToolsOpened: Boolean(opts.devToolsOpened),
    dirtyForm: Boolean(opts.dirtyForm),
    closeOutcome: opts.closeOutcome ?? 'destroyed',
    loadCalls: [],
    execJs: [],
    onceHandlers: new Map(),
    isDestroyed() {
      return wc.destroyed;
    },
    isCurrentlyAudible() {
      return wc.audible;
    },
    isDevToolsOpened() {
      return wc.devToolsOpened;
    },
    once(event, cb) {
      const list = wc.onceHandlers.get(event) || [];
      list.push(cb);
      wc.onceHandlers.set(event, list);
    },
    emit(event) {
      const list = wc.onceHandlers.get(event) || [];
      wc.onceHandlers.delete(event);
      for (const cb of list) cb();
    },
    close() {
      if (wc.closeOutcome === 'destroyed') {
        wc.destroyed = true;
        wc.emit('destroyed');
      } else {
        wc.emit('will-prevent-unload');
      }
    },
    executeJavaScript(code) {
      wc.execJs.push(code);
      if (code.includes('dirtyForm')) {
        return Promise.resolve({ x: 10, y: 120, dirtyForm: wc.dirtyForm });
      }
      if (code.includes('scrollX')) {
        return Promise.resolve({ x: 10, y: 120 });
      }
      return Promise.resolve(wc.dirtyForm);
    },
    loadURL(url) {
      wc.loadCalls.push(url);
      queueMicrotask(() => {
        wc.emit('did-finish-load');
        wc.emit('did-stop-loading');
      });
      return Promise.resolve();
    },
    invalidate() {},
    focus() {},
  };
  return wc;
}

function fakeView(wc: FakeWebContents): Electron.WebContentsView {
  return { webContents: wc, setBackgroundColor: () => {} } as unknown as Electron.WebContentsView;
}

interface HostTabSpec {
  id: string;
  url: string;
  title?: string;
  favicon?: string;
  pinned?: boolean;
  lastActiveAt?: number;
  agentActivityAt?: number;
  passwordGateEnteredAt?: number;
  audible?: boolean;
  devToolsOpened?: boolean;
  dirtyForm?: boolean;
  closeOutcome?: 'destroyed' | 'will-prevent-unload';
  splitMode?: boolean;
  mobileDirtyForm?: boolean;
}

function createHostHarness(specs: HostTabSpec[], activeTabId: string) {
  const host = Object.create(NativeTabHost.prototype) as NativeTabHost & {
    broadcastCount: number;
    persistScheduled: number;
  };
  const tabMap = new Map<string, NativeTabRecord>();
  const fields = host as unknown as Record<string, unknown>;
  fields.isDisposed = false;
  fields.tabs = tabMap;
  fields.tabOrder = [] as string[];
  fields.activeTabId = activeTabId;
  fields.automationTabId = null;
  fields.hibernatingTabIds = new Set<string>();
  fields.unloadVetoedTabIds = new Set<string>();
  fields.mediaFrozenTabs = new Map<string, string[]>();
  fields.playingMediaPanes = new Set<string>();
  fields.tabReadyWaits = new Map<string, Promise<boolean>>();
  fields.pendingPageCloses = new Map<string, Promise<unknown>>();
  fields.attemptAuthorizedCloses = new Set<string>();
  fields.tabThemeQaStates = new Map<string, { status: string; issueCount: number | null; updatedAt: number }>();
  fields.targetOperationQueues = new Map<string, Promise<void>>();
  fields.targetOperationOwners = new Map<string, { label: string; startedAt: number }>();
  fields.tabByWebContents = new WeakMap<object, unknown>();
  fields.temporaryViewAttachCounts = new WeakMap<object, { count: number; attachedByHelper: boolean }>();
  fields.hibernationIdleMs = 5 * 60 * 1000;
  fields.idleTabDiscardMinutes = undefined;
  fields.mutedSites = new Set<string>();
  fields.bookmarks = [];
  fields.sharedDocumentPrefBaseline = undefined;
  host.broadcastCount = 0;
  host.persistScheduled = 0;

  const children: unknown[] = [];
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
  fields.shell = createShellDouble({ window: windowDouble, isSidebarOpen: false });
  fields.resolveTargetTabId = (id?: string) => id || '';
  fields.broadcastState = () => { host.broadcastCount += 1; };
  fields.schedulePersist = () => { host.persistScheduled += 1; };
  fields.persistTabs = () => {};
  fields.destroyOwnedWebContents = () => {};
  fields.setSafeUserAgent = () => {};
  fields.setupTabWebContentsEvents = () => {};
  fields.indexTabWebContents = () => {};
  fields.networkTracker = undefined;
  fields.controlPlane = undefined;
  fields.devToolsHost = undefined;
  fields.closeAdmission = undefined;
  fields.automationHost = {
    agentWorkingRefs: new Map<string, number>(),
    agentWorkingTimers: new Map<string, NodeJS.Timeout>(),
  };
  fields.sweepIdleMedia = async () => {};
  fields.attachTabView = (view: unknown) => {
    if (view && !children.includes(view)) children.push(view);
  };
  fields.isLensActive = false;
  fields.isFontFinderActive = false;
  fields.isRulerActive = false;
  fields.applyTabThrottling = () => {};
  fields.updateLayout = () => {};
  fields.reassertPresentedView = () => {};
  fields.syncFrameBackdrop = () => {};
  fields.userInputRecentlySeen = () => false;

  const wcs = new Map<string, FakeWebContents>();
  fields.recreateDesktopView = (targetId: string, target: NativeTabRecord) => {
    const wc = makeFakeWebContents();
    const view = fakeView(wc);
    target.view = view;
    wcs.set(targetId, wc);
    (fields.tabByWebContents as WeakMap<object, unknown>).set(wc, { tabId: targetId, tab: target });
    return view;
  };
  fields.recreateMobileView = () => null;

  for (const spec of specs) {
    const wc = makeFakeWebContents({
      audible: spec.audible,
      devToolsOpened: spec.devToolsOpened,
      dirtyForm: spec.dirtyForm,
      closeOutcome: spec.closeOutcome,
    });
    const mobileWc = spec.splitMode
      ? makeFakeWebContents({ dirtyForm: spec.mobileDirtyForm })
      : undefined;
    const record: NativeTabRecord = {
      state: makeTabState({
        id: spec.id,
        url: spec.url,
        title: spec.title ?? `Title ${spec.id}`,
        favicon: spec.favicon ?? `https://cdn.example.test/${spec.id}.ico`,
        pinned: spec.pinned,
        splitMode: spec.splitMode,
      }),
      view: fakeView(wc),
      ...(mobileWc ? { mobileView: fakeView(mobileWc) } : {}),
      lastActiveAt: spec.lastActiveAt,
      agentActivityAt: spec.agentActivityAt,
      passwordGateEnteredAt: spec.passwordGateEnteredAt,
    };
    tabMap.set(spec.id, record);
    (fields.tabOrder as string[]).push(spec.id);
    (fields.tabByWebContents as WeakMap<object, unknown>).set(wc, { tabId: spec.id, tab: record });
    children.push(record.view);
    wcs.set(spec.id, wc);
  }

  return { host, children, tabMap, wcs, fields };
}

describe('idle-tab-discard config parsing', () => {
  it('defaults to 2 minutes (120_000 ms)', () => {
    assert.strictEqual(DEFAULT_IDLE_DISCARD_MINUTES, 2);
    assert.strictEqual(DEFAULT_IDLE_DISCARD_MS, 2 * 60 * 1000);
    assert.deepStrictEqual(resolveIdleTabDiscardConfig(), {
      enabled: true,
      minutes: 2,
      idleMs: 2 * 60 * 1000,
    });
  });

  it('supports disabling via 0, off, false, disabled and clamps bounds', () => {
    for (const token of [0, '0', 'off', 'FALSE', ' disabled ']) {
      assert.strictEqual(parseIdleTabDiscardMinutes(token), 0);
      assert.deepStrictEqual(resolveIdleTabDiscardConfig({ settingMinutes: token }), {
        enabled: false,
        minutes: 0,
        idleMs: 0,
      });
    }
    assert.strictEqual(parseIdleTabDiscardMinutes(0.25), MIN_IDLE_DISCARD_MINUTES);
    assert.strictEqual(parseIdleTabDiscardMinutes(99999), MAX_IDLE_DISCARD_MINUTES);
    assert.strictEqual(parseIdleTabDiscardMinutes(-5), undefined);
    assert.strictEqual(parseIdleTabDiscardMinutes('not-a-number'), undefined);
    assert.strictEqual(parseIdleTabDiscardMinutes(Number.NaN), undefined);
  });

  it('gives env precedence over persisted setting and ignores invalid overrides', () => {
    assert.deepStrictEqual(
      resolveIdleTabDiscardConfig({ envValue: '30', settingMinutes: 10 }),
      { enabled: true, minutes: 30, idleMs: 30 * 60 * 1000 },
    );
    assert.deepStrictEqual(
      resolveIdleTabDiscardConfig({ envValue: 'garbage', settingMinutes: 25 }),
      { enabled: true, minutes: 25, idleMs: 25 * 60 * 1000 },
    );
    assert.deepStrictEqual(
      resolveIdleTabDiscardConfig({ envValue: 'off', settingMinutes: 25 }),
      { enabled: false, minutes: 0, idleMs: 0 },
    );
  });
});

describe('password gate URL detection', () => {
  it('identifies /password routes and same-origin gate exits', () => {
    assert.strictEqual(isPasswordGateUrl('https://shop.myharavan.com/password'), true);
    assert.strictEqual(isPasswordGateUrl('https://shop.myharavan.com/password?return_to=%2F'), true);
    assert.strictEqual(isPasswordGateUrl('https://shop.myharavan.com/collections/all'), false);
    assert.strictEqual(isPasswordGateUrl('not-a-url'), false);

    assert.strictEqual(sameUrlOrigin('https://shop.myharavan.com/password', 'https://shop.myharavan.com/'), true);
    assert.strictEqual(sameUrlOrigin('https://shop.myharavan.com/password', 'https://other.myharavan.com/'), false);

    assert.strictEqual(
      didExitPasswordGate('https://shop.myharavan.com/password', 'https://shop.myharavan.com/'),
      true,
    );
    assert.strictEqual(
      didExitPasswordGate('https://shop.myharavan.com/password', 'https://shop.myharavan.com/password?err=1'),
      false,
    );
    assert.strictEqual(
      didExitPasswordGate('https://shop.myharavan.com/password', 'https://other.example.com/'),
      false,
    );
    assert.strictEqual(
      didExitPasswordGate('https://shop.myharavan.com/collections', 'https://shop.myharavan.com/'),
      false,
    );
  });
});

describe('evaluateIdleTabDiscard & selectIdleTabsToDiscard pure policy', () => {
  it('discards at the 15-minute boundary when both user and agent are idle', () => {
    const exact = makeCandidate({
      lastActiveAt: T0 - DEFAULT_IDLE_DISCARD_MS,
      lastAgentActivityAt: T0 - DEFAULT_IDLE_DISCARD_MS - 5000,
    });
    assert.deepStrictEqual(evaluateIdleTabDiscard(exact, makeCtx()), {
      discard: true,
      idleForMs: DEFAULT_IDLE_DISCARD_MS,
    });
  });

  it('refuses when either user or agent activity is inside the idle window', () => {
    const recentUser = makeCandidate({ lastActiveAt: T0 - DEFAULT_IDLE_DISCARD_MS + 1 });
    assert.deepStrictEqual(evaluateIdleTabDiscard(recentUser, makeCtx()), {
      discard: false,
      reason: 'not-idle',
      idleForMs: DEFAULT_IDLE_DISCARD_MS - 1,
      effectiveIdleMs: DEFAULT_IDLE_DISCARD_MS,
    });

    const recentAgent = makeCandidate({
      lastActiveAt: T0 - 60 * 60 * 1000,
      lastAgentActivityAt: T0 - DEFAULT_IDLE_DISCARD_MS + 1,
    });
    assert.deepStrictEqual(evaluateIdleTabDiscard(recentAgent, makeCtx()), {
      discard: false,
      reason: 'not-idle',
      idleForMs: DEFAULT_IDLE_DISCARD_MS - 1,
      effectiveIdleMs: DEFAULT_IDLE_DISCARD_MS,
    });
  });

  it('honors every refusal reason in priority order', () => {
    const cases: Array<[string, Partial<IdleTabDiscardCandidate>, Partial<IdleTabDiscardContext>, string]> = [
      ['disabled via context', {}, { enabled: false }, 'disabled'],
      ['disabled via idleMs=0', {}, { idleMs: 0 }, 'disabled'],
      ['already discarded', { alreadyDiscarded: true }, {}, 'already-discarded'],
      ['visible', { isVisible: true }, {}, 'visible'],
      ['pinned', { isPinned: true }, {}, 'pinned'],
      ['loading', { isLoading: true }, {}, 'loading'],
      ['oauth popup', { isPopup: true }, {}, 'oauth-popup'],
      ['playing media', { isPlayingMedia: true }, {}, 'playing-media'],
      ['agent locked', { isAgentLocked: true }, {}, 'agent-locked'],
      ['dirty form', { hasDirtyForm: true }, {}, 'dirty-form'],
      ['recent password gate', { passwordGateEnteredAt: T0 - DEFAULT_PASSWORD_GATE_GRACE_MS + 1 }, {}, 'recent-password-gate'],
    ];
    for (const [label, cand, ctx, expectedReason] of cases) {
      assert.deepStrictEqual(
        evaluateIdleTabDiscard(makeCandidate(cand), makeCtx(ctx)),
        { discard: false, reason: expectedReason },
        label,
      );
    }

    // Expired password gate grace window allows discard once idle threshold elapsed
    const expiredGate = makeCandidate({
      lastActiveAt: T0 - 20 * 60 * 1000,
      passwordGateEnteredAt: T0 - DEFAULT_PASSWORD_GATE_GRACE_MS,
    });
    assert.strictEqual(evaluateIdleTabDiscard(expiredGate, makeCtx()).discard, true);
  });

  it('keeps the 20-minute floor for Google Docs and Sheets above the 2-minute base', () => {
    const docs = makeCandidate({
      url: 'https://docs.google.com/document/d/doc1/edit',
      lastActiveAt: T0 - 16 * 60 * 1000,
    });
    assert.deepStrictEqual(evaluateIdleTabDiscard(docs, makeCtx()), {
      discard: false,
      reason: 'not-idle',
      idleForMs: 16 * 60 * 1000,
      effectiveIdleMs: 20 * 60 * 1000,
    });
    const docsOld = makeCandidate({
      url: 'https://docs.google.com/spreadsheets/d/sheet1/edit',
      lastActiveAt: T0 - 20 * 60 * 1000,
    });
    assert.strictEqual(evaluateIdleTabDiscard(docsOld, makeCtx()).discard, true);
  });

  it('selects and sorts candidates longest-idle first while breaking ties stably', () => {
    const candidates: IdleTabDiscardCandidate[] = [
      makeCandidate({ id: 'skip-pinned', isPinned: true, lastActiveAt: T0 - 90 * 60 * 1000 }),
      makeCandidate({ id: 'tie-a', lastActiveAt: T0 - 20 * 60 * 1000 }),
      makeCandidate({ id: 'oldest', lastActiveAt: T0 - 60 * 60 * 1000 }),
      makeCandidate({ id: 'skip-fresh', lastActiveAt: T0 - 60 * 1000 }),
      makeCandidate({ id: 'tie-b', lastActiveAt: T0 - 20 * 60 * 1000 }),
      makeCandidate({ id: 'middle', lastActiveAt: T0 - 30 * 60 * 1000 }),
    ];
    assert.deepStrictEqual(
      selectIdleTabsToDiscard(candidates, makeCtx()),
      ['oldest', 'middle', 'tie-a', 'tie-b'],
    );
  });
});

describe('DOM dirty-form probe scripts (jsdom)', () => {
  const JSDOM = loadJsdom();

  function runProbe(html: string, mutate?: (doc: Document) => void): { dirty: unknown; snap: { x: number; y: number; dirtyForm: boolean } } {
    const dom = new JSDOM(html, { runScripts: 'dangerously' });
    try {
      if (mutate) mutate(dom.window.document);
      const dirty = dom.window.eval(DIRTY_FORM_PROBE_SCRIPT);
      const snap = dom.window.eval(DISCARD_SNAPSHOT_SCRIPT) as { x: number; y: number; dirtyForm: boolean };
      return { dirty, snap };
    } finally {
      dom.window.close();
    }
  }

  it('returns false on clean forms, prefilled defaults, and hidden inputs', () => {
    const res = runProbe(`
      <form>
        <input type="hidden" name="token" value="abc">
        <input type="text" value="prefilled">
        <textarea>initial</textarea>
        <input type="checkbox" checked>
        <select><option value="1" selected>One</option><option value="2">Two</option></select>
      </form>
    `);
    assert.strictEqual(res.dirty, false);
    assert.strictEqual(res.snap.dirtyForm, false);
  });

  it('detects modified input, textarea, checkbox, select, and focused contenteditable', () => {
    assert.strictEqual(
      runProbe('<input id="i" type="text" value="a">', (d) => {
        (d.getElementById('i') as HTMLInputElement).value = 'ab';
      }).dirty,
      true,
    );
    assert.strictEqual(
      runProbe('<textarea id="t">a</textarea>', (d) => {
        (d.getElementById('t') as HTMLTextAreaElement).value = 'b';
      }).dirty,
      true,
    );
    assert.strictEqual(
      runProbe('<input id="c" type="checkbox">', (d) => {
        (d.getElementById('c') as HTMLInputElement).checked = true;
      }).dirty,
      true,
    );
    assert.strictEqual(
      runProbe('<select id="s"><option value="1" selected>1</option><option value="2">2</option></select>', (d) => {
        (d.getElementById('s') as HTMLSelectElement).selectedIndex = 1;
      }).dirty,
      true,
    );
    assert.strictEqual(
      runProbe('<div id="ed" contenteditable="true" tabindex="0">draft note</div>', (d) => {
        const el = d.getElementById('ed') as HTMLElement;
        el.focus();
      }).dirty,
      true,
    );
  });
});

describe('pinned persistence in split-review-coordinator', () => {
  it('preserves pinned=true through sanitizeTabForPersistence and migratePersistedTab', () => {
    const clean = sanitizeTabForPersistence(makeTabState({ pinned: true }));
    assert.strictEqual(clean.pinned, true);
    const unpinned = sanitizeTabForPersistence(makeTabState({ pinned: false }));
    assert.strictEqual('pinned' in unpinned, false);

    const migrated = migratePersistedTab(clean);
    assert.strictEqual(migrated.pinned, true);
  });
});

describe('NativeTabHost idle discard integration', () => {
  it('discards idle background tabs keeping URL, title, favicon, and tabOrder; recreates and loads URL on wake', async () => {
    const old = Date.now() - 20 * 60 * 1000;
    const { host, tabMap, wcs } = createHostHarness(
      [
        { id: 'tab-1', url: 'https://a.example.test', title: 'Alpha', favicon: 'https://a.example.test/fav.ico', lastActiveAt: old },
        { id: 'tab-active', url: 'https://b.example.test', lastActiveAt: Date.now() },
        { id: 'tab-3', url: 'https://c.example.test', title: 'Gamma', favicon: 'https://c.example.test/fav.ico', lastActiveAt: old - 60_000 },
      ],
      'tab-active',
    );
    const fields = host as unknown as { tabOrder: string[] };
    const sweep = host['runHibernationSweep' as keyof NativeTabHost] as () => Promise<void>;
    await sweep.call(host);

    const rec1 = tabMap.get('tab-1')!;
    const rec3 = tabMap.get('tab-3')!;
    assert.strictEqual(rec1.state.hibernated, true);
    assert.strictEqual(rec1.view, undefined);
    assert.strictEqual(wcs.get('tab-1')!.destroyed, true);
    assert.strictEqual(rec1.state.url, 'https://a.example.test');
    assert.strictEqual(rec1.state.title, 'Alpha');
    assert.strictEqual(rec1.state.favicon, 'https://a.example.test/fav.ico');

    assert.strictEqual(rec3.state.hibernated, true);
    assert.strictEqual(tabMap.get('tab-active')!.state.hibernated !== true, true);
    assert.deepStrictEqual(fields.tabOrder, ['tab-1', 'tab-active', 'tab-3']);

    // Reactivate via switchTab -> recreates view, reloads URL, resets lastActiveAt, preserves order
    const oldWc3 = wcs.get('tab-3')!;
    const beforeSwitch = Date.now();
    const sw = host.switchTab('tab-3', { plane: 'user' });
    assert.strictEqual(sw, true);
    assert.strictEqual(rec3.state.hibernated, false);
    assert.ok(rec3.view);
    assert.notStrictEqual(wcs.get('tab-3'), oldWc3);
    assert.deepStrictEqual(wcs.get('tab-3')!.loadCalls, ['https://c.example.test']);
    assert.ok((rec3.lastActiveAt ?? 0) >= beforeSwitch);
    assert.ok((tabMap.get('tab-active')!.lastActiveAt ?? 0) >= beforeSwitch, 'leaving previous tab resets its idle start time');
    assert.deepStrictEqual(fields.tabOrder, ['tab-1', 'tab-active', 'tab-3']);
  });

  it('protects visible/held, pinned, media-playing (even muted), dirty-form, agent-locked, and password-gate tabs', async () => {
    const old = Date.now() - 30 * 60 * 1000;
    const { host, tabMap, fields } = createHostHarness(
      [
        { id: 'active', url: 'https://1.example.test', lastActiveAt: old },
        { id: 'held-capture', url: 'https://2.example.test', lastActiveAt: old },
        { id: 'pinned', url: 'https://3.example.test', pinned: true, lastActiveAt: old },
        { id: 'muted-media', url: 'https://4.example.test', lastActiveAt: old },
        { id: 'dirty-dom', url: 'https://5.example.test', dirtyForm: true, lastActiveAt: old },
        { id: 'agent-working', url: 'https://6.example.test', lastActiveAt: old },
        { id: 'op-locked', url: 'https://7.example.test', lastActiveAt: old },
        { id: 'qa-running', url: 'https://8.example.test', lastActiveAt: old },
        { id: 'recent-agent', url: 'https://9.example.test', lastActiveAt: old, agentActivityAt: Date.now() - 60_000 },
        { id: 'pw-gate', url: 'https://10.example.test/', lastActiveAt: old, passwordGateEnteredAt: Date.now() - 60_000 },
        { id: 'eligible', url: 'https://11.example.test/', lastActiveAt: old },
      ],
      'active',
    );

    // Hold 'held-capture' as temporarily attached (background capture invariant)
    const tempCounts = fields.temporaryViewAttachCounts as WeakMap<object, { count: number; attachedByHelper: boolean }>;
    tempCounts.set(tabMap.get('held-capture')!.view!, { count: 1, attachedByHelper: true });

    // Muted media playing via event tracking
    (fields.playingMediaPanes as Set<string>).add('muted-media:desktop');

    // Agent locks across automationHost, targetOperationOwners, tabThemeQaStates
    (fields.automationHost as { agentWorkingRefs: Map<string, number> }).agentWorkingRefs.set('agent-working', 1);
    (fields.targetOperationOwners as Map<string, { label: string; startedAt: number }>).set('op-locked:desktop', { label: 'click', startedAt: Date.now() });
    (fields.tabThemeQaStates as Map<string, { status: string; issueCount: number | null; updatedAt: number }>).set('qa-running', {
      status: 'running',
      issueCount: null,
      updatedAt: Date.now(),
    });

    const sweep = host['runHibernationSweep' as keyof NativeTabHost] as () => Promise<void>;
    await sweep.call(host);

    for (const protectedId of [
      'active',
      'held-capture',
      'pinned',
      'muted-media',
      'dirty-dom',
      'agent-working',
      'op-locked',
      'qa-running',
      'recent-agent',
      'pw-gate',
    ]) {
      assert.notStrictEqual(tabMap.get(protectedId)!.state.hibernated, true, `${protectedId} must not be discarded`);
      assert.ok(tabMap.get(protectedId)!.view, `${protectedId} must keep its view`);
    }
    assert.strictEqual(tabMap.get('eligible')!.state.hibernated, true, 'eligible idle tab must be discarded');
  });

  it('ignores expired/revoked attachment leases from 24h retention while still protecting live active ones', async () => {
    const old = Date.now() - 30 * 60 * 1000;
    const { host, tabMap, fields } = createHostHarness(
      [
        { id: 'tab-active', url: 'https://a.example.test', lastActiveAt: old },
        { id: 'tab-expired', url: 'https://b.example.test', lastActiveAt: old },
        { id: 'tab-revoked', url: 'https://c.example.test', lastActiveAt: old },
        { id: 'tab-live-bound', url: 'https://d.example.test', lastActiveAt: old },
      ],
      'tab-active',
    );
    const records: Record<string, { tabId: string; state: string; expiresAt: number }> = {
      a1: { tabId: 'tab-expired', state: 'active', expiresAt: Date.now() - 1000 },
      a2: { tabId: 'tab-revoked', state: 'revoked', expiresAt: Date.now() + 60_000 },
      a3: { tabId: 'tab-live-bound', state: 'active', expiresAt: Date.now() + 60_000 },
    };
    fields.controlPlane = {
      runs: {
        attachments: {
          getActiveRecordIds: () => new Set(Object.keys(records)),
          getRecord: (id: string) => records[id],
        },
      },
    };

    const sweep = host['runHibernationSweep' as keyof NativeTabHost] as () => Promise<void>;
    await sweep.call(host);

    assert.strictEqual(tabMap.get('tab-expired')!.state.hibernated, true);
    assert.strictEqual(tabMap.get('tab-revoked')!.state.hibernated, true);
    assert.notStrictEqual(tabMap.get('tab-live-bound')!.state.hibernated, true);
  });

  it('respects setting idleTabDiscardMinutes and ANTIFAN_IDLE_TAB_DISCARD_MINUTES (including 0 to disable)', async () => {
    const prevEnv = process.env[IDLE_DISCARD_ENV_KEY];
    delete process.env[IDLE_DISCARD_ENV_KEY];
    try {
      const old10m = Date.now() - 10 * 60 * 1000;
      const { host, tabMap } = createHostHarness(
        [
          { id: 'tab-active', url: 'https://a.example.test', lastActiveAt: Date.now() },
          { id: 'tab-10m', url: 'https://b.example.test', lastActiveAt: old10m },
        ],
        'tab-active',
      );
      const restorePrefs = host['restoreSharedDocumentPrefs' as keyof NativeTabHost] as (doc: unknown) => void;
      restorePrefs.call(host, { version: 2, owners: {}, idleTabDiscardMinutes: 0 });
      assert.strictEqual(host.getIdleTabDiscardConfig().enabled, false);

      const sweep = host['runHibernationSweep' as keyof NativeTabHost] as () => Promise<void>;
      await sweep.call(host);
      assert.notStrictEqual(tabMap.get('tab-10m')!.state.hibernated, true, 'setting=0 disables discard');

      assert.strictEqual(host.setIdleTabDiscardMinutes(5), true);
      assert.strictEqual(host.getIdleTabDiscardConfig().minutes, 5);
      await sweep.call(host);
      assert.strictEqual(tabMap.get('tab-10m')!.state.hibernated, true, '10m idle discards under 5m setting');
    } finally {
      if (prevEnv === undefined) delete process.env[IDLE_DISCARD_ENV_KEY];
      else process.env[IDLE_DISCARD_ENV_KEY] = prevEnv;
    }
  });

  it('suppresses normal not-idle refusal logs, logs real numeric idleForMs on URL-floor/guard refusals, and protects agent-locked tabs', async () => {
    const now = Date.now();
    const { host, tabMap, fields } = createHostHarness(
      [
        { id: 'tab-active', url: 'https://active.example.test', lastActiveAt: now },
        { id: 'tab-fresh-bg', url: 'https://fresh.example.test', lastActiveAt: now - 30_000 },
        { id: 'tab-docs-floor', url: 'https://docs.google.com/document/d/123/edit', lastActiveAt: now - 8 * 60_000 },
        { id: 'tab-agent-locked', url: 'https://locked.example.test', lastActiveAt: now - 12 * 60_000 },
      ],
      'tab-active',
    );
    fields.hibernationIdleMs = 2 * 60_000;
    fields.controlPlane = {
      runs: {
        attachments: {
          getActiveRecordIds: () => new Set(['att-1']),
          getRecord: (id: string) => (id === 'att-1' ? { tabId: 'tab-agent-locked', state: 'active', expiresAt: now + 60_000 } : undefined),
        },
      },
    };

    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    assert.ok(logPath, 'isolated lifecycle log path must exist');
    const beforeLen = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').length : 0;

    const sweep = host['runHibernationSweep' as keyof NativeTabHost] as () => Promise<void>;
    await sweep.call(host);
    await lifecycleLogDrained();

    const appended = fs.readFileSync(logPath, 'utf8').slice(beforeLen);
    const events: Array<Record<string, unknown>> = appended
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as Record<string, unknown>)
      .filter((rec: Record<string, unknown>) => rec.event === 'tabhost.idleDiscardRefused');

    const freshEvents = events.filter((e: Record<string, unknown>) => e.tabId === 'tab-fresh-bg');
    assert.strictEqual(freshEvents.length, 0, 'normal not-idle below base idleMs must not spam main.log');

    const docsEvents = events.filter((e: Record<string, unknown>) => e.tabId === 'tab-docs-floor');
    assert.strictEqual(docsEvents.length, 1, 'not-idle held only by extended URL floor must still log once');
    assert.strictEqual(docsEvents[0]!.reason, 'not-idle');
    assert.strictEqual(typeof docsEvents[0]!.idleForMs, 'number');
    assert.ok((docsEvents[0]!.idleForMs as number) >= 8 * 60_000);
    assert.strictEqual(docsEvents[0]!.effectiveIdleMs, 20 * 60_000);

    const lockedEvents = events.filter((e: Record<string, unknown>) => e.tabId === 'tab-agent-locked');
    assert.strictEqual(lockedEvents.length, 1);
    assert.strictEqual(lockedEvents[0]!.reason, 'agent-locked');
    assert.strictEqual(typeof lockedEvents[0]!.idleForMs, 'number');
    assert.ok((lockedEvents[0]!.idleForMs as number) >= 12 * 60_000);

    const visibleEvents = events.filter((e: Record<string, unknown>) => e.tabId === 'tab-active');
    assert.strictEqual(visibleEvents.length, 1);
    assert.strictEqual(visibleEvents[0]!.reason, 'visible');
    assert.strictEqual(typeof visibleEvents[0]!.idleForMs, 'number');

    assert.notStrictEqual(tabMap.get('tab-agent-locked')!.state.hibernated, true, 'agent-locked tab must remain protected');
  });

  it('logs extended URL-floor not-idle refusal once tab crosses base idleMs across consecutive sweeps', async () => {
    const startNow = Date.now();
    const { host, tabMap, fields } = createHostHarness(
      [
        { id: 'tab-active', url: 'https://active.example.test', lastActiveAt: startNow },
        { id: 'tab-docs-multi', url: 'https://docs.google.com/document/d/multi-sweep/edit', lastActiveAt: startNow - 30_000 },
      ],
      'tab-active',
    );
    fields.hibernationIdleMs = 2 * 60_000;

    await lifecycleLogDrained();
    const logPath = getLifecycleLogPath();
    assert.ok(logPath, 'isolated lifecycle log path must exist');
    const beforeLen = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').length : 0;

    const readDocsRefusals = (): Array<Record<string, unknown>> =>
      fs
        .readFileSync(logPath, 'utf8')
        .slice(beforeLen)
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line: string) => JSON.parse(line) as Record<string, unknown>)
        .filter((rec: Record<string, unknown>) => rec.event === 'tabhost.idleDiscardRefused' && rec.tabId === 'tab-docs-multi');

    const sweep = host['runHibernationSweep' as keyof NativeTabHost] as () => Promise<void>;

    // Sweep 1 (+30s): below base idleMs (2m), suppressed silently without blocking later URL-floor log
    await sweep.call(host);
    await lifecycleLogDrained();
    assert.strictEqual(readDocsRefusals().length, 0);

    // Sweep 2 (+8m): past base idleMs (2m) but below Google Docs floor (20m), logs once with real idleForMs
    tabMap.get('tab-docs-multi')!.lastActiveAt = Date.now() - 8 * 60_000;
    await sweep.call(host);
    await lifecycleLogDrained();
    const afterSweep2 = readDocsRefusals();
    assert.strictEqual(afterSweep2.length, 1);
    assert.strictEqual(afterSweep2[0]!.reason, 'not-idle');
    assert.strictEqual(typeof afterSweep2[0]!.idleForMs, 'number');
    assert.ok((afterSweep2[0]!.idleForMs as number) >= 480_000);
    assert.strictEqual(afterSweep2[0]!.effectiveIdleMs, 1_200_000);

    // Sweep 3 (+9m): still inside URL floor window, dedups cleanly without repeating log
    tabMap.get('tab-docs-multi')!.lastActiveAt = Date.now() - 9 * 60_000;
    await sweep.call(host);
    await lifecycleLogDrained();
    assert.strictEqual(readDocsRefusals().length, 1);
    assert.notStrictEqual(tabMap.get('tab-docs-multi')!.state.hibernated, true);
  });

  it('evicts per-tab diagnostics, semantic refs, navigation failures, and refusal cache on hibernateTab and closeTab', async () => {
    const old = Date.now() - 20 * 60_000;
    const { host, tabMap, fields } = createHostHarness(
      [
        { id: 'tab-active', url: 'https://active.example.test', lastActiveAt: Date.now() },
        { id: 'tab-hib', url: 'https://hib.example.test', lastActiveAt: old },
        { id: 'tab-close', url: 'https://close.example.test', lastActiveAt: Date.now() },
      ],
      'tab-active',
    );
    const diag = new TabDiagnosticsManager();
    const semanticRefs = new SemanticRefRegistry();
    const navFailures = new Map<string, { cause: string; message: string; timedOut: boolean }>();
    const idleReasons = new Map<string, string>();
    const popupOpenedAt = new Map<string, number>();

    fields.diagnosticsManager = diag;
    fields.semanticRefRegistry = semanticRefs;
    fields.lastNavigationFailures = navFailures;
    fields.idleRefusalReasons = idleReasons;
    fields.popupOpenedAt = popupOpenedAt;
    fields.tabPreviewUnsubscribers = new Map();
    fields.recentlyClosedTabs = [];
    fields.unindexTabWebContents = (tab: NativeTabRecord) => {
      if (tab.view?.webContents) (fields.tabByWebContents as WeakMap<object, unknown>).delete(tab.view.webContents);
    };
    fields.rememberClosedTab = () => {};
    fields.recordTabClosedTelemetry = () => {};
    fields.tombstoneTerminalAgentAffinity = () => {};
    fields.cancelAttachLinger = () => {};
    fields.clearTabAgentWorking = () => {};
    fields.isPageReservedForClose = () => false;

    for (const id of ['tab-hib', 'tab-close']) {
      diag.recordConsole(id, { level: 3, message: 'err', source: 'x', line: 1, timestamp: Date.now() });
      const { sequence, nonce } = semanticRefs.beginCollection({
        tabId: id,
        browserEpoch: 1,
        documentGeneration: 1,
        documentUrl: `https://${id}.example.test`,
      });
      semanticRefs.publishSnapshot({
        tabId: id,
        browserEpoch: 1,
        documentGeneration: 1,
        documentUrl: `https://${id}.example.test`,
        sequence,
        nonce,
        rawDescriptors: [{ path: [{ kind: 'dom', index: 0, tag: 'button' }], fingerprint: { tag: 'button', role: 'button' }, rect: { x: 0, y: 0, width: 10, height: 10, centerX: 5, centerY: 5 }, label: 'Buy', role: 'button' }],
      });
      navFailures.set(id, { cause: 'net', message: 'fail', timedOut: false });
      idleReasons.set(id, 'not-idle');
      popupOpenedAt.set(id, Date.now());
    }

    assert.strictEqual(semanticRefs.getStats().activeTargets, 2);
    const hibernateFn = host['hibernateTab' as keyof NativeTabHost] as (id: string) => Promise<boolean>;
    assert.strictEqual(await hibernateFn.call(host, 'tab-hib'), true);
    assert.strictEqual(tabMap.get('tab-hib')!.state.hibernated, true);
    assert.deepStrictEqual(diag.getDiagnostics('tab-hib'), { console: [], failures: [] });
    assert.strictEqual(navFailures.has('tab-hib'), false);
    assert.strictEqual(idleReasons.has('tab-hib'), false);
    assert.strictEqual(semanticRefs.getStats().activeTargets, 1);

    assert.strictEqual(host.closeTab('tab-close', 'user-close'), true);
    assert.deepStrictEqual(diag.getDiagnostics('tab-close'), { console: [], failures: [] });
    assert.strictEqual(navFailures.has('tab-close'), false);
    assert.strictEqual(idleReasons.has('tab-close'), false);
    assert.strictEqual(popupOpenedAt.has('tab-close'), false);
    assert.strictEqual(semanticRefs.getStats().activeTargets, 0);
  });
});
