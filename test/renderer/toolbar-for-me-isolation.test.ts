/**
 * Toolbar "For Me" lock pill & approval notice isolation — real DOM proof.
 *
 * Ensures that even if For Me has active grants and pending requests, non-For-Me project
 * toolbars (e.g. Gác Studio) never render #forMeLockPill, #btnForMeLockNow, or
 * #forMeApprovalNotice, and never raise web overlay for For Me.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

interface ToolbarWindow extends Omit<Window, 'antifanToolbar'> {
  eval: (src: string) => unknown;
  antifanToolbar?: unknown;
}
interface JsdomLike { window: ToolbarWindow }
type JsdomCtor = new (html: string, options?: { runScripts?: string; url?: string }) => JsdomLike;

function loadJsdom(): { JSDOM: JsdomCtor } {
  const req = createRequire(__filename);
  const searchPaths = process.env.ANTIFAN_JSDOM
    ? [process.env.ANTIFAN_JSDOM, path.dirname(__filename)]
    : [path.dirname(__filename)];
  const resolved = req.resolve('jsdom', { paths: searchPaths });
  const jsdomModule: { JSDOM: JsdomCtor } = req(resolved);
  return { JSDOM: jsdomModule.JSDOM };
}

const RENDERER_MARKUP_DIR = (() => {
  let dir = __dirname;
  for (let i = 0; i < 8; i += 1) {
    for (const candidate of [path.join(dir, 'src', 'renderer'), path.join(dir, '.compiled', 'src', 'renderer')]) {
      if (fs.existsSync(path.join(candidate, 'toolbar.html'))) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', 'src', 'renderer');
})();

const RENDERER_SCRIPT_DIR = (() => {
  let dir = __dirname;
  for (let i = 0; i < 8; i += 1) {
    for (const candidate of [path.join(dir, '.compiled', 'src', 'renderer'), path.join(dir, 'src', 'renderer')]) {
      if (fs.existsSync(path.join(candidate, 'toolbar.js'))) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '.compiled', 'src', 'renderer');
})();

async function flush(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    queueMicrotask(resolve);
    await promise;
  }
}

function makeSampleLockState() {
  return {
    pendingRequests: [
      {
        id: 'for-me-req-toolbar-1',
        agentLabel: 'Agent Leak Probe',
        agentPid: 4321,
        capability: 'anti.browser.tabs.create',
        actionSummary: 'Mở tab mới',
        tabId: 'project-00000000-0000-4000-8000-000000000002',
        tabTitle: 'For Me',
      },
    ],
    activeGrants: [
      {
        id: 'for-me-grant-toolbar-1',
        agentLabel: 'Agent Leak Probe',
        capability: 'anti.browser.tabs.create',
        actionSummary: 'Mở tab mới',
        tabId: 'project-00000000-0000-4000-8000-000000000002',
        expiresAt: Date.now() + 20 * 60_000,
      },
    ],
  };
}

async function bootToolbar(
  projectWindow: Record<string, unknown>,
  initialLockState: unknown,
  profileOpts?: {
    activeChromeProfile?: Record<string, unknown>;
    chromeProfiles?: Array<Record<string, unknown>>;
  },
) {
  const { JSDOM } = loadJsdom();
  const html = fs.readFileSync(path.join(RENDERER_MARKUP_DIR, 'toolbar.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
  const win = dom.window;
  let frameSeq = 0;
  win.requestAnimationFrame = ((handler: (time: number) => void) => {
    frameSeq += 1;
    queueMicrotask(() => handler(0));
    return frameSeq;
  }) as unknown as typeof win.requestAnimationFrame;
  win.cancelAnimationFrame = (() => {}) as unknown as typeof win.cancelAnimationFrame;

  const lockListeners: Array<(state: unknown) => void> = [];
  const stateSubscribers: Array<(state: unknown) => void> = [];
  const overlayCalls: Array<{ active: boolean; height: number | undefined }> = [];
  const noop = () => () => undefined;
  const sampleProfiles = profileOpts?.chromeProfiles ?? [
    { id: 'Default', name: 'Personal', path: 'C:\\Chrome\\Default', active: true },
    { id: 'Profile 2', name: 'Work F1GENZ', path: 'C:\\Chrome\\Profile 2', active: false },
  ];
  const sampleActiveProfile = profileOpts?.activeChromeProfile ?? sampleProfiles[0];

  win.antifanToolbar = {
    getInitialState: () => Promise.resolve({
      tabs: [{ id: 'tab-1', title: 'Google', url: 'https://www.google.com/' }],
      activeTabId: 'tab-1',
      bookmarks: [],
      projectWindow,
      activeChromeProfile: sampleActiveProfile,
      chromeProfiles: sampleProfiles,
    }),
    getChromeProfiles: () => Promise.resolve(sampleProfiles),
    getWorkflowState: () => Promise.resolve({ workflows: [], tools: [] }),
    searchProjectTabs: () => Promise.resolve({ status: 'OK', rows: [] }),
    listProjects: () => Promise.resolve({ candidates: [], stored: [] }),
    onStateUpdated: (cb: (state: unknown) => void) => {
      stateSubscribers.push(cb);
      return () => undefined;
    },
    onThemeQaState: noop,
    onCloseRefused: noop,
    onFocusFind: noop,
    onOpenTabSearch: noop,
    onFocusOmnibox: noop,
    onShowShortcuts: noop,
    onFindResult: noop,
    onElementPicked: noop,
    onWorkflowEvent: noop,
    setOverlay: (active: boolean, height?: number) => {
      overlayCalls.push({ active, height });
      return Promise.resolve();
    },
    personalOwnerLock: {
      getState: () => Promise.resolve(initialLockState),
      approve: () => Promise.resolve({ ok: true }),
      deny: () => Promise.resolve({ ok: true }),
      lockNow: () => Promise.resolve({ ok: true, revokedCount: 1 }),
      onStateChanged: (cb: (state: unknown) => void) => {
        lockListeners.push(cb);
        return () => undefined;
      },
    },
  };

  win.eval(fs.readFileSync(path.join(RENDERER_MARKUP_DIR, 'exports-shim.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(RENDERER_SCRIPT_DIR, 'toolbar.js'), 'utf8'));
  await flush();

  return {
    dom,
    doc: win.document,
    overlayCalls,
    pushLockState: (next: unknown) => {
      for (const cb of [...lockListeners]) cb(next);
    },
    pushWindowState: (next: Record<string, unknown>) => {
      for (const cb of [...stateSubscribers]) cb(next);
    },
  };
}

describe('Toolbar For Me lock UI isolation across project windows', () => {
  it('hides #forMeLockPill, #btnForMeLockNow, and #forMeApprovalNotice on normal project toolbars even when grants and pending requests exist', async () => {
    const lockState = makeSampleLockState();
    const { dom, doc, overlayCalls, pushLockState, pushWindowState } = await bootToolbar(
      {
        owner: { kind: 'project', projectId: 'project-3fc0c140-ca93-4da0-a6eb-6099c6a61fbb' },
        title: 'Gác Studio',
        pathLabel: 'E:\\Work\\apps\\Gác Studio',
      },
      lockState,
    );

    try {
      const pill = doc.getElementById('forMeLockPill') as HTMLElement;
      const lockNowBtn = doc.getElementById('btnForMeLockNow') as HTMLElement;
      const notice = doc.getElementById('forMeApprovalNotice') as HTMLElement;

      assert.strictEqual(pill.style.display, 'none');
      assert.strictEqual(pill.classList.contains('is-unlocked'), false);
      assert.strictEqual(lockNowBtn.style.display, 'none');
      assert.strictEqual(notice.style.display, 'none');
      assert.strictEqual(overlayCalls.some((c) => c.active === true), false);

      // Even if a stray STATE_CHANGED push arrives, normal toolbar must stay completely clean.
      pushLockState(makeSampleLockState());
      pushWindowState({
        tabs: [{ id: 'tab-1', title: 'Google', url: 'https://www.google.com/' }],
        activeTabId: 'tab-1',
        projectWindow: {
          owner: { kind: 'project', projectId: 'project-3fc0c140-ca93-4da0-a6eb-6099c6a61fbb' },
          title: 'Gác Studio',
        },
      });
      await flush();

      assert.strictEqual(pill.style.display, 'none');
      assert.strictEqual(pill.classList.contains('is-unlocked'), false);
      assert.strictEqual(lockNowBtn.style.display, 'none');
      assert.strictEqual(notice.style.display, 'none');
      assert.strictEqual(overlayCalls.some((c) => c.active === true), false);
    } finally {
      dom.window.close();
    }
  });

  it('hides default #forMeLockPill on For Me when no grants exist, and shows it only while unlocked for an Agent', async () => {
    const { dom, doc, overlayCalls, pushLockState } = await bootToolbar(
      {
        owner: { kind: 'project', projectId: 'project-00000000-0000-4000-8000-000000000002' },
        title: 'For Me',
        personalOwnerOnly: true,
        pathLabel: 'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me',
      },
      { pendingRequests: [], activeGrants: [] },
    );

    try {
      const pill = doc.getElementById('forMeLockPill') as HTMLElement;
      const pillText = doc.getElementById('forMeLockPillText') as HTMLElement;
      const lockNowBtn = doc.getElementById('btnForMeLockNow') as HTMLElement;
      const notice = doc.getElementById('forMeApprovalNotice') as HTMLElement;

      assert.strictEqual(pill.style.display, 'none');
      assert.strictEqual(pill.classList.contains('is-unlocked'), false);
      assert.strictEqual(pillText.textContent, '');
      assert.strictEqual(lockNowBtn.style.display, 'none');
      assert.strictEqual(notice.style.display, 'none');
      assert.strictEqual(overlayCalls.some((c) => c.active === true), false);

      pushLockState(makeSampleLockState());
      await flush();

      assert.strictEqual(pill.style.display, 'inline-flex');
      assert.strictEqual(pill.classList.contains('is-unlocked'), true);
      assert.match(pillText.textContent || '', /Đang mở cho Agent/);
      assert.strictEqual(lockNowBtn.style.display, 'inline-flex');
      assert.strictEqual(notice.style.display, 'flex');
      assert.strictEqual(overlayCalls.some((c) => c.active === true), true);
    } finally {
      dom.window.close();
    }
  });

  it('keeps Chrome Profile list on For Me while hiding Session Vault backup/restore actions, and rebuilds when switching project windows', async () => {
    const { dom, doc, pushWindowState } = await bootToolbar(
      {
        owner: { kind: 'project', projectId: 'project-00000000-0000-4000-8000-000000000002' },
        title: 'For Me',
        personalOwnerOnly: true,
      },
      { pendingRequests: [], activeGrants: [] },
    );

    try {
      const profileBtn = doc.getElementById('btnChromeProfile') as HTMLElement;
      const dropdownList = doc.getElementById('profileDropdownList') as HTMLElement;
      assert.ok(profileBtn);
      assert.notStrictEqual(profileBtn.style.display, 'none');

      const forMeItemsText = dropdownList.textContent || '';
      assert.match(forMeItemsText, /Personal/);
      assert.match(forMeItemsText, /Work F1GENZ/);
      assert.doesNotMatch(forMeItemsText, /Sao lưu Session Vault/);
      assert.doesNotMatch(forMeItemsText, /Khôi phục Session Vault/);

      pushWindowState({
        tabs: [{ id: 'tab-1', title: 'Google', url: 'https://www.google.com/' }],
        activeTabId: 'tab-1',
        projectWindow: {
          owner: { kind: 'project', projectId: 'project-3fc0c140-ca93-4da0-a6eb-6099c6a61fbb' },
          title: 'Gác Studio',
        },
        activeChromeProfile: { id: 'Default', name: 'Personal' },
        chromeProfiles: [
          { id: 'Default', name: 'Personal' },
          { id: 'Profile 2', name: 'Work F1GENZ' },
        ],
      });
      await flush();

      const normalItemsText = dropdownList.textContent || '';
      assert.match(normalItemsText, /Personal/);
      assert.match(normalItemsText, /Work F1GENZ/);
      assert.match(normalItemsText, /Sao lưu Session Vault/);
      assert.match(normalItemsText, /Khôi phục Session Vault/);

      pushWindowState({
        tabs: [{ id: 'tab-1', title: 'New Tab', url: 'about:blank' }],
        activeTabId: 'tab-1',
        projectWindow: {
          owner: { kind: 'project', projectId: 'project-00000000-0000-4000-8000-000000000002' },
          title: 'For Me',
          personalOwnerOnly: true,
        },
        activeChromeProfile: { id: 'Profile 2', name: 'Work F1GENZ' },
        chromeProfiles: [
          { id: 'Default', name: 'Personal' },
          { id: 'Profile 2', name: 'Work F1GENZ' },
        ],
      });
      await flush();

      const switchedBackText = dropdownList.textContent || '';
      assert.match(switchedBackText, /Personal/);
      assert.match(switchedBackText, /Work F1GENZ/);
      assert.doesNotMatch(switchedBackText, /Sao lưu Session Vault/);
      assert.doesNotMatch(switchedBackText, /Khôi phục Session Vault/);
    } finally {
      dom.window.close();
    }
  });
});
