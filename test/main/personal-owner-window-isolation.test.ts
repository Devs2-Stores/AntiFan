/**
 * Regression suite proving "For Me" runs in its own isolated Chromium shell/NativeTabHost
 * on persist:for-me-owner, updates the manager titlebar when docked via user-dock, never hijacks
 * bridgeAnchorShell or locks/re-affiliates other projects, and leaves ordinary project automation intact.
 */
import { describe, it, before, after, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { installElectronStub } from '../support/electron-stub';

installElectronStub();

const pinnedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-for-me-isolation-'));
process.env.ANTIFAN_DATA_ROOT = pinnedRoot;
process.env.ANTIFAN_CONFIG_DIR = path.join(pinnedRoot, 'config');
process.env.ANTIFAN_USER_DATA = path.join(pinnedRoot, 'Profile');
fs.mkdirSync(process.env.ANTIFAN_USER_DATA, { recursive: true });
fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });

import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { ChromeProfileSyncManager } from '../../src/main/browser/chrome-profile-sync';
import { ProjectWindowManager } from '../../src/main/browser/project-window-manager';
import { ownerKey, type ProjectWindowShell, type ShellDockRect, type WindowOwner } from '../../src/main/browser/project-window-shell';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { PersonalOwnerLockService, resolveEffectiveTabPartition } from '../../src/main/security/personal-owner-lock';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CockpitPort } from '../../src/main/tools/cockpit-port';
import {
  CapabilityError,
  PERSONAL_OWNER_CAPSULE_ID,
  PERSONAL_OWNER_LOCK_CODE,
  PERSONAL_OWNER_PARTITION,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_PROJECT_NAME,
  PERSONAL_OWNER_WORKSPACE_ID,
  makeControlPlaneId,
  type AuthenticatedCapabilityContext,
} from '../../src/shared/control-plane-contracts';
import type { AntiFanTab } from '../../src/shared/contracts';
import { PERSONAL_OWNER_CHANNELS } from '../../src/shared/contracts';
import {
  broadcastPersonalOwnerLockStateForTesting,
  ensurePersonalOwnerLockForTesting,
  getBridgeAnchorOwnerKeyForTesting,
  getPersonalOwnerLockUiStateForSenderForTesting,
  handleProjectWebForTesting,
  projectRegistry,
  projectWindowAuthority,
  resetProjectWebForTesting,
  setProjectWindowHostFactoryForTesting,
  setProjectWindowManagerForTesting,
} from '../../src/main/index';

const ALPHA_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000a01';
const ALPHA_WORKSPACE_ID = 'workspace-00000000-0000-4000-8000-000000000a01';
const BETA_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000b02';
const BETA_WORKSPACE_ID = 'workspace-00000000-0000-4000-8000-000000000b02';
const DOCK_RECT: ShellDockRect = { x: 0, y: 80, width: 1200, height: 800 };
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

class IsolationWindowDouble extends EventEmitter {
  public visible = false;
  public destroyed = false;
  public focused = false;
  public currentTitle: string;
  public readonly titleHistory: string[] = [];

  constructor(initialTitle: string) {
    super();
    this.currentTitle = initialTitle;
  }

  isDestroyed(): boolean { return this.destroyed; }
  isVisible(): boolean { return this.visible; }
  isMinimized(): boolean { return false; }
  isFocused(): boolean { return this.focused; }
  center(): void {}
  maximize(): void {}
  restore(): void {}
  focus(): void { this.focused = true; this.emit('focus'); }
  hide(): void { this.visible = false; }
  show(): void { if (!this.visible) { this.visible = true; this.emit('show'); } }
  showInactive(): void { if (!this.visible) { this.visible = true; this.emit('show'); } }
  setTitle(next: string): void {
    this.currentTitle = next;
    this.titleHistory.push(next);
  }
  close(): void {
    this.destroyed = true;
    this.emit('closed');
  }
}

interface IsolationShellDouble {
  owner: WindowOwner;
  window: Electron.BrowserWindow;
  presentingWindow: Electron.BrowserWindow;
  dockState: boolean;
  dockHostRef: ProjectWindowShell | null;
  titleState: string;
  readonly title: string;
  readonly docked: boolean;
  sidebarView: Electron.WebContentsView | null;
  toolbarView: Electron.WebContentsView | null;
  frameBackdropView: Electron.WebContentsView | null;
  setDockLender: () => void;
  setManagerOverlayActive: () => void;
  dockInto: (host: ProjectWindowShell) => boolean;
  undock: () => void;
  retitle: (next: string) => void;
  onShow: (listener: () => void) => void;
  onFocus: (listener: () => void) => void;
  onClosed: (listener: () => void) => () => void;
  onCloseRequest: () => void;
  ownsChromeWebContents: () => boolean;
  disposeChrome: () => void;
}

describe('For Me isolated Chromium shell, titlebar sync, and non-interference with other projects', () => {
  const createdShells = new Map<string, IsolationShellDouble>();
  const createdHosts = new Map<string, {
    tabs: AntiFanTab[];
    isPersonal: boolean;
    restoreCalls: Array<{ fallbackUrl?: string; emptyWindowOk?: boolean }>;
  }>();
  const titleByProjectId = new Map<string, string>([
    [PERSONAL_OWNER_PROJECT_ID, PERSONAL_OWNER_PROJECT_NAME],
    [ALPHA_PROJECT_ID, 'Alpha'],
    [BETA_PROJECT_ID, 'Beta'],
  ]);
  let alphaDir = '';
  let betaDir = '';
  let forMeDir = '';
  let sidebarSender: { isDestroyed: () => boolean; focus: () => void; send: (c?: string, p?: unknown) => void };
  const sentByShellKey = new Map<string, { toolbar: Array<{ channel: string; payload: unknown }>; sidebar: Array<{ channel: string; payload: unknown }> }>();
  const webContentsByShellKey = new Map<string, {
    toolbar: Electron.WebContents;
    sidebar: Electron.WebContents;
  }>();

  function makeHostDouble(shell: ProjectWindowShell): NativeTabHost {
    const key = ownerKey(shell.owner);
    const isPersonal = shell.owner.kind === 'project' && shell.owner.projectId === PERSONAL_OWNER_PROJECT_ID;
    const projectId = shell.owner.kind === 'project' ? shell.owner.projectId : undefined;
    const state = {
      tabs: [] as AntiFanTab[],
      isPersonal,
      restoreCalls: [] as Array<{ fallbackUrl?: string; emptyWindowOk?: boolean }>,
    };
    createdHosts.set(key, state);

    const createTabInternal = (url?: string): string => {
      const id = `tab-${key}-${state.tabs.length + 1}`;
      const effectiveUrl = url || (isPersonal ? 'about:blank' : 'https://www.google.com');
      const partRes = resolveEffectiveTabPartition({
        isPersonalOwnerHost: isPersonal,
        defaultPartition: 'persist:profile-default',
      });
      state.tabs.push({
        id,
        url: effectiveUrl,
        title: isPersonal ? 'New Tab' : 'Alpha Tab',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        devicePresetId: 'responsive',
        crashed: false,
        partition: partRes.partition,
        ...(projectId ? { projectId } : {}),
      } as AntiFanTab);
      return id;
    };

    const methods: Record<string, unknown> = {
      windowOwnerKey: () => key,
      canHostTabs: () => shell.owner.kind === 'project',
      isPersonalOwnerHost: () => isPersonal,
      isPersonalOwnerTab: (tabId: string) => isPersonal && state.tabs.some((t) => t.id === tabId),
      getTabList: () => state.tabs.map((t) => ({ ...t })),
      hasTab: (tabId?: string | null) => typeof tabId === 'string' && state.tabs.some((t) => t.id === tabId),
      getActiveTabId: () => state.tabs[0]?.id,
      getTabWebContents: () => ({ focus: () => {}, isDestroyed: () => false }),
      createTab: (url?: string) => createTabInternal(url),
      restoreTabs: (fallbackUrl?: string, opts?: { emptyWindowOk?: boolean }) => {
        state.restoreCalls.push({ fallbackUrl, emptyWindowOk: opts?.emptyWindowOk });
        if (shell.owner.kind === 'project' && state.tabs.length === 0 && !opts?.emptyWindowOk) {
          createTabInternal(fallbackUrl);
        }
      },
      resolveTerminalCreationTarget: () => ({ cwd: '', source: 'test' }),
    };

    return new Proxy({}, {
      get: (_target, prop) => {
        if (typeof prop === 'string' && prop in methods) return methods[prop];
        return prop === 'then' ? undefined : () => undefined;
      },
    }) as unknown as NativeTabHost;
  }

  function installFreshManager(): void {
    createdShells.clear();
    createdHosts.clear();
    sentByShellKey.clear();
    webContentsByShellKey.clear();
    resetProjectWebForTesting();
    const unassignedSent = { toolbar: [] as Array<{ channel: string; payload: unknown }>, sidebar: [] as Array<{ channel: string; payload: unknown }> };
    sentByShellKey.set('unassigned', unassignedSent);
    sidebarSender = {
      isDestroyed: () => false,
      isCrashed: () => false,
      mainFrame: {},
      focus: () => {},
      send: (channel: string, payload: unknown) => { unassignedSent.sidebar.push({ channel, payload }); },
    } as unknown as { isDestroyed: () => boolean; focus: () => void; send: (c?: string, p?: unknown) => void };

    setProjectWindowHostFactoryForTesting((shell) => makeHostDouble(shell));
    setProjectWindowManagerForTesting(new ProjectWindowManager({
      createShell: (owner: WindowOwner): ProjectWindowShell => {
        const key = ownerKey(owner);
        const title = owner.kind === 'project' ? (titleByProjectId.get(owner.projectId) ?? owner.projectId) : 'Unassigned';
        const win = new IsolationWindowDouble(title);
        const sent = sentByShellKey.get(key) ?? { toolbar: [], sidebar: [] };
        sentByShellKey.set(key, sent);
        const toolbarWebContents = {
          id: Math.floor(Math.random() * 100000) + 1000,
          isDestroyed: () => win.destroyed,
          isCrashed: () => false,
          mainFrame: {},
          focus: () => {},
          send: (channel: string, payload: unknown) => { sent.toolbar.push({ channel, payload }); },
        } as unknown as Electron.WebContents;
        const sidebarWebContents = owner.kind === 'unassigned'
          ? (sidebarSender as unknown as Electron.WebContents)
          : ({
              id: Math.floor(Math.random() * 100000) + 2000,
              isDestroyed: () => win.destroyed,
              isCrashed: () => false,
              mainFrame: {},
              focus: () => {},
              send: (channel: string, payload: unknown) => { sent.sidebar.push({ channel, payload }); },
            } as unknown as Electron.WebContents);
        webContentsByShellKey.set(key, { toolbar: toolbarWebContents, sidebar: sidebarWebContents });
        const shellObj: IsolationShellDouble = {
          owner,
          window: win as unknown as Electron.BrowserWindow,
          presentingWindow: win as unknown as Electron.BrowserWindow,
          dockState: false,
          dockHostRef: null,
          titleState: title,
          get title() { return shellObj.titleState; },
          get docked() { return shellObj.dockState; },
          sidebarView: { webContents: sidebarWebContents } as unknown as Electron.WebContentsView,
          toolbarView: owner.kind === 'unassigned'
            ? null
            : ({ webContents: toolbarWebContents } as unknown as Electron.WebContentsView),
          frameBackdropView: null,
          setDockLender: () => {},
          setManagerOverlayActive: () => {},
          dockInto: (host: ProjectWindowShell) => {
            shellObj.dockState = true;
            shellObj.dockHostRef = host;
            return true;
          },
          undock: () => {
            shellObj.dockState = false;
            shellObj.dockHostRef = null;
          },
          retitle: (next: string) => {
            shellObj.titleState = next;
            win.setTitle(next);
          },
          onShow: (listener: () => void) => { win.on('show', listener); },
          onFocus: (listener: () => void) => { win.on('focus', listener); },
          onClosed: (listener: () => void) => {
            win.on('closed', listener);
            return () => { win.off('closed', listener); };
          },
          onCloseRequest: () => {},
          ownsChromeWebContents: () => false,
          disposeChrome: () => {},
        };
        createdShells.set(key, shellObj);
        return shellObj as unknown as ProjectWindowShell;
      },
      presentShell: (shell) => {
        (shell.window as unknown as IsolationWindowDouble).show();
      },
      presentShellInactive: (shell) => {
        (shell.window as unknown as IsolationWindowDouble).showInactive();
      },
    }));
  }

  before(() => {
    const nowTs = Date.now();
    alphaDir = path.join(pinnedRoot, 'workspaces', 'alpha');
    betaDir = path.join(pinnedRoot, 'workspaces', 'beta');
    forMeDir = path.join(pinnedRoot, 'owner-for-me');
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    fs.mkdirSync(forMeDir, { recursive: true });

    projectRegistry.registerProject({
      id: ALPHA_PROJECT_ID,
      name: 'Alpha',
      dataRoot: pinnedRoot,
      state: 'open',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    projectRegistry.ensureInitialWorkspace(ALPHA_PROJECT_ID, ALPHA_WORKSPACE_ID, alphaDir, pinnedRoot);

    projectRegistry.registerProject({
      id: BETA_PROJECT_ID,
      name: 'Beta',
      dataRoot: pinnedRoot,
      state: 'open',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    projectRegistry.ensureInitialWorkspace(BETA_PROJECT_ID, BETA_WORKSPACE_ID, betaDir, pinnedRoot);

    projectRegistry.ensurePersonalOwnerProject(forMeDir, pinnedRoot);
  });

  afterEach(() => {
    for (const shell of createdShells.values()) {
      const win = shell.window as unknown as IsolationWindowDouble;
      if (!win.destroyed) win.close();
    }
    resetProjectWebForTesting();
  });

  after(() => {
    setProjectWindowManagerForTesting(null);
    setProjectWindowHostFactoryForTesting(null);
    fs.rmSync(pinnedRoot, { recursive: true, force: true });
  });

  it('1. gives For Me its own Chromium shell/NativeTabHost via user-dock, opens a clean about:blank tab, and syncs manager titlebar', async () => {
    installFreshManager();
    await projectWindowAuthority.ensureProjectWindow({ kind: 'unassigned' }, 'user');
    await projectWindowAuthority.ensureProjectWindow({ kind: 'project', projectId: ALPHA_PROJECT_ID }, 'user-dock');

    for (const agentIntent of ['agent', 'agent-visible'] as const) {
      await assert.rejects(
        () => projectWindowAuthority.ensureProjectWindow({ kind: 'project', projectId: PERSONAL_OWNER_PROJECT_ID }, agentIntent),
        (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED' && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
      );
    }

    const alphaState = await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: ALPHA_PROJECT_ID, rect: DOCK_RECT },
    );
    const managerWin = createdShells.get('unassigned')!.window as unknown as IsolationWindowDouble;
    assert.equal(managerWin.currentTitle, 'Alpha');
    assert.equal(alphaState.projects[ALPHA_PROJECT_ID]?.docked, true);
    assert.equal(alphaState.projects[ALPHA_PROJECT_ID]?.tabCount, 1);

    const forMeState = await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: PERSONAL_OWNER_PROJECT_ID, rect: DOCK_RECT },
    );

    const forMeShell = createdShells.get(`project:${PERSONAL_OWNER_PROJECT_ID}`);
    const alphaShell = createdShells.get(`project:${ALPHA_PROJECT_ID}`);
    const forMeHost = createdHosts.get(`project:${PERSONAL_OWNER_PROJECT_ID}`);

    assert.ok(forMeShell, 'For Me must have its own ProjectWindowShell');
    assert.ok(alphaShell, 'Alpha shell must remain alive');
    assert.notEqual(forMeShell, alphaShell);
    assert.notEqual(forMeShell, createdShells.get('unassigned'));
    assert.equal((forMeShell!.window as unknown as IsolationWindowDouble).visible, false, 'user-dock must not pop a separate window');
    assert.equal(forMeShell!.docked, true);
    assert.equal(alphaShell!.docked, false, 'switching to For Me must undock the previous project');
    assert.equal(managerWin.currentTitle, PERSONAL_OWNER_PROJECT_NAME, 'manager titlebar must switch to For Me');

    assert.equal(forMeHost?.restoreCalls[0]?.emptyWindowOk, false, 'user-dock opens an initial tab for the owner');
    assert.equal(forMeHost?.tabs.length, 1);
    assert.equal(forMeHost?.tabs[0]?.url, 'about:blank');
    assert.equal(forMeHost?.tabs[0]?.partition, PERSONAL_OWNER_PARTITION);
    assert.equal(forMeHost?.tabs[0]?.projectId, PERSONAL_OWNER_PROJECT_ID);

    assert.equal(forMeState.projects[PERSONAL_OWNER_PROJECT_ID]?.docked, true);
    assert.equal(forMeState.projects[PERSONAL_OWNER_PROJECT_ID]?.live, true);
    assert.equal(forMeState.projects[PERSONAL_OWNER_PROJECT_ID]?.tabCount, 1);
    assert.equal(forMeState.projects[ALPHA_PROJECT_ID]?.tabCount, 1, 'Alpha retains its own tab');

    const backAlphaState = await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: ALPHA_PROJECT_ID, rect: DOCK_RECT },
    );
    assert.equal(forMeShell!.docked, false);
    assert.equal(alphaShell!.docked, true);
    assert.equal(managerWin.currentTitle, 'Alpha');
    assert.equal(backAlphaState.projects[PERSONAL_OWNER_PROJECT_ID]?.tabCount, 1);

    await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'hide', projectId: ALPHA_PROJECT_ID },
    );
    assert.equal(managerWin.currentTitle, 'Unassigned');

    const createdUrlsForMe: string[] = [];
    const personalHostProto = Object.create(NativeTabHost.prototype) as NativeTabHost & Record<string, unknown>;
    Object.assign(personalHostProto, {
      bookmarks: [],
      mutedSites: new Set<string>(),
      isPersonalOwnerHost: () => true,
      isTerminalOnlyWindow: () => false,
      loadSavedTabsDocument: () => null,
      serializeSharedDocumentPrefs: () => '{}',
      updateLayout: () => {},
      createTab: (u?: string) => { createdUrlsForMe.push(String(u)); return 'tab-1'; },
    });
    personalHostProto.restoreTabs(undefined, { emptyWindowOk: false });
    assert.deepEqual(createdUrlsForMe, ['about:blank']);
  });

  it('2. keeps bridgeAnchorShell off For Me and leaves other project tabs & agent tools unblocked while For Me is docked', async () => {
    installFreshManager();
    await projectWindowAuthority.ensureProjectWindow({ kind: 'unassigned' }, 'user');

    await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: PERSONAL_OWNER_PROJECT_ID, rect: DOCK_RECT },
    );
    assert.notEqual(
      getBridgeAnchorOwnerKeyForTesting(),
      `project:${PERSONAL_OWNER_PROJECT_ID}`,
      'For Me must never take over bridgeAnchorShell',
    );
    assert.equal(getBridgeAnchorOwnerKeyForTesting(), 'unassigned');

    await projectWindowAuthority.ensureProjectWindow({ kind: 'project', projectId: ALPHA_PROJECT_ID }, 'agent');
    assert.equal(getBridgeAnchorOwnerKeyForTesting(), `project:${ALPHA_PROJECT_ID}`);

    await projectWindowAuthority.ensureProjectWindow({ kind: 'project', projectId: BETA_PROJECT_ID }, 'agent');
    (createdShells.get(`project:${ALPHA_PROJECT_ID}`)!.window as unknown as IsolationWindowDouble).close();
    assert.equal(getBridgeAnchorOwnerKeyForTesting(), `project:${BETA_PROJECT_ID}`);

    const runtimeRoot = fs.mkdtempSync(path.join(pinnedRoot, 'cp-'));
    const lock = new PersonalOwnerLockService();
    const cp = new ControlPlaneRuntime({
      projectId: BETA_PROJECT_ID,
      workspaceId: BETA_WORKSPACE_ID,
      dataRoot: runtimeRoot,
      allowEval: true,
      projects: projectRegistry,
      personalOwnerLock: lock,
      resolveTabOwnership: (tabId: string) => {
        if (tabId.includes('for-me')) {
          return {
            canonicalTabId: tabId,
            projectId: PERSONAL_OWNER_PROJECT_ID,
            workspaceId: PERSONAL_OWNER_WORKSPACE_ID,
            capsuleId: PERSONAL_OWNER_CAPSULE_ID,
            partition: PERSONAL_OWNER_PARTITION,
            personalOwnerOnly: true,
          };
        }
        return {
          canonicalTabId: tabId,
          projectId: BETA_PROJECT_ID,
          workspaceId: BETA_WORKSPACE_ID,
          partition: 'persist:profile-default',
          personalOwnerOnly: false,
        };
      },
      isPersonalOwnerProject: (pid?: string | null) => pid === PERSONAL_OWNER_PROJECT_ID,
    });

    const betaTabs: AntiFanTab[] = [
      {
        id: 'tab-beta-1',
        url: 'https://beta.example.com/',
        title: 'Beta',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        devicePresetId: 'desktop',
        crashed: false,
        partition: 'persist:profile-default',
        projectId: BETA_PROJECT_ID,
      } as AntiFanTab,
    ];
    let betaNextId = 2;
    const betaHost = {
      hasTab: (id?: string | null) => typeof id === 'string' && betaTabs.some((t) => t.id === id),
      resolveTargetTabId: (id?: string | null) => (typeof id === 'string' && betaTabs.some((t) => t.id === id) ? id : undefined),
      getTabList: () => betaTabs.map((t) => ({ ...t })),
      getManagedTabIds: () => new Set(betaTabs.map((t) => t.id)),
      isTabAllowed: () => true,
      getActiveTabId: () => betaTabs[0]?.id ?? 'tab-beta-1',
      getAutomationTabId: () => betaTabs[0]?.id ?? 'tab-beta-1',
      getTabUrl: (id?: string) => betaTabs.find((t) => t.id === id)?.url ?? 'https://beta.example.com/',
      getBrowserEpoch: () => 1,
      getSemanticDocumentGeneration: () => 1,
      resolveTabAffiliation: () => ({ projectId: BETA_PROJECT_ID, workspaceId: BETA_WORKSPACE_ID }),
      createTab: (url?: string) => {
        const id = `tab-beta-${betaNextId++}`;
        betaTabs.push({
          id,
          url: url || 'about:blank',
          title: 'Opened',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1,
          devicePresetId: 'desktop',
          crashed: false,
          partition: 'persist:profile-default',
          projectId: BETA_PROJECT_ID,
        } as AntiFanTab);
        return id;
      },
      closeTab: () => true,
      switchTab: () => true,
      navigate: async () => true,
      reload: async () => true,
      getDom: async () => '<div>beta</div>',
      captureScreenshot: async () => TINY_PNG_B64,
      captureVerificationScreenshot: async () => ({
        data: TINY_PNG_B64,
        backend: 'cdp',
        dpr: 1,
        zoom: 1,
        cssViewport: { width: 1280, height: 800 },
        cssCaptureSize: { width: 1280, height: 800 },
        rasterSize: { width: 1280, height: 800 },
        captureMode: 'viewport',
        timestamp: Date.now(),
        format: 'png',
      }),
      evalJs: async () => 'ok',
      getDiagnostics: () => ({ console: [], failures: [] }),
      isPersonalOwnerHost: () => false,
      isPersonalOwnerTab: () => false,
    } as unknown as BrowserHostPort;

    const browserPort = new BrowserControlPort(betaHost);
    browserPort.setPersonalOwnerLock(lock);
    const cockpitPort = new CockpitPort({
      hasTab: (tabId: string) => betaTabs.some((t) => t.id === tabId),
      getTabUrl: (tabId: string) => betaTabs.find((t) => t.id === tabId)?.url ?? '',
      resolveTabWorkspaceRoot: () => betaDir,
      navigateAndWait: async () => ({ ok: true }),
      runThemeQa: async () => ({}),
      getThemeQaState: () => ({ status: 'idle', issueCount: null, updatedAt: Date.now() }),
      publishThemeQaState: () => {},
      checklistLoad: async () => ({ ok: true, scope: 'store', workspaceRoot: betaDir, items: [], updatedAt: Date.now() }),
      checklistMutate: async () => ({ ok: true, items: [], updatedAt: Date.now() }),
      checklistSave: async () => ({ ok: true, items: [], updatedAt: Date.now() }),
    } as never);
    cp.registerBrowser(browserPort, cockpitPort);

    const lease = cp.getLease();
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const betaCtx = (grant: 'write' | 'read'): AuthenticatedCapabilityContext => ({
      attachmentId: 'attachment-beta-nonreg',
      runId,
      attemptId,
      projectId: BETA_PROJECT_ID,
      workspaceId: BETA_WORKSPACE_ID,
      backendId: 'mcp',
      hostEpoch: 1,
      invocationId: makeControlPlaneId('run'),
      lease,
      leaseToken: lease.token,
      grant,
      browserTarget: {
        projectId: BETA_PROJECT_ID,
        workspaceId: BETA_WORKSPACE_ID,
        runtimeId: lease.runtimeId,
        tabId: 'tab-beta-1',
        browserEpoch: 1,
        documentGeneration: 1,
      },
    });

    await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: PERSONAL_OWNER_PROJECT_ID, rect: DOCK_RECT },
    );
    assert.equal(createdShells.get(`project:${PERSONAL_OWNER_PROJECT_ID}`)?.docked, true);

    const createdRes = await cp.capabilities.dispatchAuthenticated(
      'anti.browser.tabs.create',
      { url: 'https://example.com', projectId: BETA_PROJECT_ID },
      betaCtx('write'),
    ) as { tabId?: string; id?: string };
    assert.ok(createdRes.tabId || createdRes.id, 'Agent tabs.create on Beta must succeed while For Me is docked in UI');

    const shotRes = await cp.capabilities.dispatchAuthenticated(
      'anti.screenshot.viewport',
      { tabId: 'tab-beta-1' },
      betaCtx('read'),
    ) as { ok?: boolean; imageBase64?: string; artifactRef?: unknown; mimeType?: string };
    assert.ok(shotRes.ok || shotRes.imageBase64 || shotRes.artifactRef, 'Agent screenshot on Beta must succeed while For Me is docked in UI');

    await assert.rejects(
      () => cp.capabilities.dispatchAuthenticated(
        'anti.browser.tabs.create',
        { url: 'https://example.com', projectId: PERSONAL_OWNER_PROJECT_ID },
        betaCtx('write'),
      ),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );

    lock.dispose();
  });

  it('3. enforces persist:for-me-owner on For Me tabs and keeps tab counts isolated from other projects', async () => {
    installFreshManager();
    await projectWindowAuthority.ensureProjectWindow({ kind: 'unassigned' }, 'user');

    await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: ALPHA_PROJECT_ID, rect: DOCK_RECT },
    );
    const alphaHostState = createdHosts.get(`project:${ALPHA_PROJECT_ID}`)!;
    assert.equal(alphaHostState.tabs.length, 1);
    assert.equal(alphaHostState.tabs[0]?.partition, 'persist:profile-default');

    assert.throws(
      () =>
        resolveEffectiveTabPartition({
          isPersonalOwnerHost: false,
          requestedPartition: PERSONAL_OWNER_PARTITION,
          defaultPartition: 'persist:profile-default',
        }),
      (err: unknown) => err instanceof CapabilityError && err.details?.code === PERSONAL_OWNER_LOCK_CODE,
    );

    const state = await handleProjectWebForTesting(
      { sender: sidebarSender },
      { op: 'dock', projectId: PERSONAL_OWNER_PROJECT_ID, rect: DOCK_RECT },
    );
    const forMeHostState = createdHosts.get(`project:${PERSONAL_OWNER_PROJECT_ID}`)!;
    assert.equal(forMeHostState.tabs.length, 1);
    assert.equal(forMeHostState.tabs[0]?.partition, PERSONAL_OWNER_PARTITION);
    assert.equal(alphaHostState.tabs.length, 1);
    assert.equal(alphaHostState.tabs.some((t) => t.partition === PERSONAL_OWNER_PARTITION), false);
    assert.equal(state.projects[PERSONAL_OWNER_PROJECT_ID]?.tabCount, 1);
    assert.equal(state.projects[ALPHA_PROJECT_ID]?.tabCount, 1);
  });

  it('4. scopes PERSONAL_OWNER_CHANNELS broadcasts and GET_STATE reads away from normal project shells', async () => {
    installFreshManager();
    await projectWindowAuthority.ensureProjectWindow({ kind: 'unassigned' }, 'user');
    await projectWindowAuthority.ensureProjectWindow({ kind: 'project', projectId: ALPHA_PROJECT_ID }, 'user-dock');
    await projectWindowAuthority.ensureProjectWindow({ kind: 'project', projectId: PERSONAL_OWNER_PROJECT_ID }, 'user-dock');

    const lock = ensurePersonalOwnerLockForTesting();
    lock.revokeAllGrants();

    const firstReq = lock.requestApproval({
      capability: 'anti.browser.tabs.create',
      attachmentId: 'att-ipc-iso-1',
      agentLabel: 'Isolation Agent',
      agentPid: 7777,
      tabId: PERSONAL_OWNER_PROJECT_ID,
      tabTitle: 'For Me',
    });
    assert.ok(firstReq.request?.id, 'pending request should be created');
    const grantRes = lock.approveRequest(firstReq.request!.id, 20);
    assert.equal(grantRes.ok, true);

    const secondReq = lock.requestApproval({
      capability: 'anti.browser.tabs.create',
      attachmentId: 'att-ipc-iso-2',
      agentLabel: 'Second Agent',
      agentPid: 8888,
      tabId: PERSONAL_OWNER_PROJECT_ID,
      tabTitle: 'For Me',
    });
    assert.ok(secondReq.request?.id, 'second pending request should exist');

    sentByShellKey.get('unassigned')!.sidebar.length = 0;
    sentByShellKey.get(`project:${ALPHA_PROJECT_ID}`)!.toolbar.length = 0;
    sentByShellKey.get(`project:${ALPHA_PROJECT_ID}`)!.sidebar.length = 0;
    sentByShellKey.get(`project:${PERSONAL_OWNER_PROJECT_ID}`)!.toolbar.length = 0;
    sentByShellKey.get(`project:${PERSONAL_OWNER_PROJECT_ID}`)!.sidebar.length = 0;

    broadcastPersonalOwnerLockStateForTesting();

    const alphaSent = sentByShellKey.get(`project:${ALPHA_PROJECT_ID}`)!;
    const forMeSent = sentByShellKey.get(`project:${PERSONAL_OWNER_PROJECT_ID}`)!;
    const unassignedSent = sentByShellKey.get('unassigned')!;

    assert.equal(
      alphaSent.toolbar.filter((f) => f.channel === PERSONAL_OWNER_CHANNELS.STATE_CHANGED).length,
      0,
      'Alpha toolbar must never receive For Me lock broadcasts',
    );
    assert.equal(
      alphaSent.sidebar.filter((f) => f.channel === PERSONAL_OWNER_CHANNELS.STATE_CHANGED).length,
      0,
      'Alpha sidebar must never receive For Me lock broadcasts',
    );
    assert.equal(
      forMeSent.toolbar.filter((f) => f.channel === PERSONAL_OWNER_CHANNELS.STATE_CHANGED).length,
      1,
      'For Me toolbar should receive state broadcasts',
    );
    assert.equal(
      unassignedSent.sidebar.filter((f) => f.channel === PERSONAL_OWNER_CHANNELS.STATE_CHANGED).length,
      1,
      'Unassigned manager sidebar should receive state broadcasts',
    );

    const alphaToolbarState = getPersonalOwnerLockUiStateForSenderForTesting(
      webContentsByShellKey.get(`project:${ALPHA_PROJECT_ID}`)!.toolbar,
    );
    const alphaSidebarState = getPersonalOwnerLockUiStateForSenderForTesting(
      webContentsByShellKey.get(`project:${ALPHA_PROJECT_ID}`)!.sidebar,
    );
    assert.deepEqual(alphaToolbarState.activeGrants, []);
    assert.deepEqual(alphaToolbarState.pendingRequests, []);
    assert.deepEqual(alphaSidebarState.activeGrants, []);
    assert.deepEqual(alphaSidebarState.pendingRequests, []);

    const forMeToolbarState = getPersonalOwnerLockUiStateForSenderForTesting(
      webContentsByShellKey.get(`project:${PERSONAL_OWNER_PROJECT_ID}`)!.toolbar,
    );
    const unassignedSidebarState = getPersonalOwnerLockUiStateForSenderForTesting(
      webContentsByShellKey.get('unassigned')!.sidebar,
    );
    assert.equal(forMeToolbarState.activeGrants.length, 1);
    assert.equal(forMeToolbarState.pendingRequests.length, 1);
    assert.equal(unassignedSidebarState.activeGrants.length, 1);
    assert.equal(unassignedSidebarState.pendingRequests.length, 1);

    lock.revokeAllGrants();
    lock.dispose();
  });

  it('5. seeds cookies one-way into persist:for-me-owner* and isolates For Me profile switches from global profile & saved tabs', async () => {
    const syncManager = ChromeProfileSyncManager.getInstance();
    const prevChromePath = (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath;
    const prevActiveProfileId = syncManager.activeProfileId;
    const prevHydrate = (syncManager as unknown as { hydrateCookiesViaOwnedChrome: unknown }).hydrateCookiesViaOwnedChrome;
    const fakeChromeRoot = fs.mkdtempSync(path.join(pinnedRoot, 'chrome-oneway-'));
    fs.mkdirSync(path.join(fakeChromeRoot, 'Default'), { recursive: true });
    fs.mkdirSync(path.join(fakeChromeRoot, 'Profile 2'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeChromeRoot, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal' },
            'Profile 2': { name: 'Work F1GENZ' },
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fakeChromeRoot, 'Profile 2', 'Bookmarks'),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            children: [{ type: 'url', name: 'Owner Portal', url: 'https://owner.portal.example/' }],
          },
        },
      }),
      'utf8',
    );

    const makeMemoryCookieSession = (storageSubDir: string, initialCookies: Electron.Cookie[]) => {
      const store = new Map<string, Electron.Cookie>();
      for (const c of initialCookies) store.set(`${c.domain}|${c.name}|${c.path}`, { ...c });
      return {
        getStoragePath: () => path.join(pinnedRoot, 'Profile', 'Partitions', storageSubDir),
        cookies: {
          get: async (_filter?: Electron.CookiesGetFilter) => Array.from(store.values()),
          set: async (details: Electron.CookiesSetDetails) => {
            const parsedUrl = new URL(details.url);
            const domain = details.domain || parsedUrl.hostname;
            store.set(`${domain}|${details.name}|${details.path || '/'}`, {
              name: details.name || '',
              value: details.value || '',
              domain,
              hostOnly: !details.domain,
              path: details.path || '/',
              secure: Boolean(details.secure),
              httpOnly: Boolean(details.httpOnly),
              sameSite: (details.sameSite as Electron.Cookie['sameSite']) || 'unspecified',
              session: typeof details.expirationDate !== 'number',
              expirationDate: details.expirationDate,
            });
          },
          flushStore: async () => {},
        },
        _store: store,
      };
    };

    const sourceProfile2Session = makeMemoryCookieSession('profile-profile-2', [
      {
        name: 'SID',
        value: 'shared-auth-cookie',
        domain: '.example.com',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        session: false,
        expirationDate: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    const targetForMeProfile2Session = makeMemoryCookieSession('for-me-owner-profile-2', []);

    try {
      (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath = fakeChromeRoot;
      syncManager.activeProfileId = 'Default';
      syncManager.invalidateCache();
      (syncManager as unknown as { hydrateCookiesViaOwnedChrome: () => Promise<{ count: number; message: string }> }).hydrateCookiesViaOwnedChrome =
        async () => ({ count: 0, message: '' });

      const host = Object.create(NativeTabHost.prototype) as NativeTabHost & Record<string, unknown>;
      const liveTabs = new Map<string, {
        view: { webContents: { isDestroyed: () => boolean; reload: () => void } };
        state: AntiFanTab;
        focusedPane: 'desktop';
        lastActiveAt: number;
        projectId?: string;
      }>();
      const tabOrder: string[] = [];
      let nextTabSeq = 1;
      let activeTabId = 'tab-fm-init-1';
      liveTabs.set(activeTabId, {
        view: { webContents: { isDestroyed: () => false, reload: () => {} } },
        state: {
          id: activeTabId,
          url: 'https://mail.owner.example/inbox',
          title: 'Owner Mail',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1,
          devicePresetId: 'responsive',
          crashed: false,
          pinned: true,
          partition: PERSONAL_OWNER_PARTITION,
        } as AntiFanTab,
        focusedPane: 'desktop',
        lastActiveAt: Date.now(),
        projectId: PERSONAL_OWNER_PROJECT_ID,
      });
      tabOrder.push(activeTabId);

      Object.assign(host, {
        shell: { owner: { kind: 'project', projectId: PERSONAL_OWNER_PROJECT_ID } },
        tabs: liveTabs,
        tabOrder,
        get activeTabId() { return activeTabId; },
        set activeTabId(val: string) { activeTabId = val; },
        bookmarks: [{ id: 'https://alpha.existing.example/', title: 'Alpha Global', url: 'https://alpha.existing.example/', createdAt: 1 }],
        mutedSites: new Set<string>(),
        idleTabDiscardMinutes: 30,
        isDisposed: false,
        terminalTabLayout: 'horizontal',
        terminalSidebarWidth: 240,
        terminalCollapsedCategories: [],
        terminalCategories: [],
        terminalCategoryColors: {},
        terminalStarredCategories: [],
        terminalProjectOrder: [],
        touchedSharedTerminalPrefs: new Set<string>(),
        updateLayout: () => {},
        broadcastState: () => {},
        schedulePersist: () => {},
        switchTab: (tid: string) => {
          activeTabId = tid;
          return true;
        },
        closeTab: (tid: string) => {
          liveTabs.delete(tid);
          const idx = tabOrder.indexOf(tid);
          if (idx >= 0) tabOrder.splice(idx, 1);
          return true;
        },
        createTab: (url: string, _activate?: boolean, opts?: { partition?: string; userAgentMode?: string; devicePresetId?: string }) => {
          const newId = `tab-fm-recreated-${nextTabSeq++}`;
          const partRes = resolveEffectiveTabPartition({
            isPersonalOwnerHost: true,
            requestedPartition: opts?.partition,
            defaultPartition: host.getPersonalOwnerPartition(),
          });
          liveTabs.set(newId, {
            view: { webContents: { isDestroyed: () => false, reload: () => {} } },
            state: {
              id: newId,
              url,
              title: 'New Tab',
              isLoading: false,
              canGoBack: false,
              canGoForward: false,
              zoomFactor: 1,
              devicePresetId: opts?.devicePresetId || 'responsive',
              crashed: false,
              partition: partRes.partition,
            } as AntiFanTab,
            focusedPane: 'desktop',
            lastActiveAt: Date.now(),
            projectId: PERSONAL_OWNER_PROJECT_ID,
          });
          tabOrder.push(newId);
          return newId;
        },
      });

      const switchRes = await host.switchPersonalOwnerProfile('Profile 2', {
        syncFromChrome: true,
        sourceSessionOverride: sourceProfile2Session as unknown as Electron.Session,
        targetSessionOverride: targetForMeProfile2Session as unknown as Electron.Session,
      });

      assert.equal(switchRes.success, true);
      assert.equal(switchRes.cookiesCount, 1);
      assert.equal(switchRes.bookmarksCount, 1);
      assert.equal(switchRes.hasLiveCookies, true);
      assert.equal(syncManager.activeProfileId, 'Default', 'Global activeProfileId must stay Default for other projects');
      assert.equal(host.getPersonalActiveProfileId(), 'Profile 2');
      assert.equal(host.getPersonalOwnerPartition(), 'persist:for-me-owner-profile-2');
      assert.equal(host.getEffectiveActiveChromeProfile()?.id, 'Profile 2');
      assert.equal(host.getEffectiveChromeProfiles().find((p) => p.id === 'Profile 2')?.active, true);
      assert.equal(host.getEffectiveChromeProfiles().find((p) => p.id === 'Default')?.active, false);

      assert.equal(tabOrder.length, 1);
      const recreated = liveTabs.get(activeTabId)!;
      assert.equal(recreated.state.url, 'https://mail.owner.example/inbox');
      assert.equal(recreated.state.partition, 'persist:for-me-owner-profile-2');
      assert.equal(recreated.state.pinned, true);

      // Add a personal cookie directly in For Me: it must NEVER leak back to sourceProfile2Session.
      await targetForMeProfile2Session.cookies.set({
        url: 'https://private.bank.example/',
        name: 'FOR_ME_ONLY',
        value: 'owner-secret',
        secure: true,
        httpOnly: true,
        sameSite: 'strict',
      });
      const sourceCookiesAfter = await sourceProfile2Session.cookies.get({});
      assert.equal(sourceCookiesAfter.some((c) => c.name === 'FOR_ME_ONLY'), false);
      assert.equal((await targetForMeProfile2Session.cookies.get({})).some((c) => c.name === 'SID'), true);

      // SavedTabs document must store personalActiveProfileId only under For Me's owner record, leaving shared prefs untouched.
      const existingDoc = {
        version: 2,
        activeChromeProfileId: 'Default',
        bookmarks: [{ id: 'https://alpha.existing.example/', title: 'Alpha Global', url: 'https://alpha.existing.example/', createdAt: 1 }],
        owners: {},
      };
      const buildDoc = (host as unknown as {
        buildPersistData: () => Record<string, unknown>;
        buildSavedTabsDocument: (existing: unknown, data: Record<string, unknown>) => Record<string, unknown>;
      });
      const persistData = buildDoc.buildPersistData();
      const mergedDoc = buildDoc.buildSavedTabsDocument(existingDoc, persistData) as {
        activeChromeProfileId?: string;
        bookmarks?: Array<{ url: string }>;
        owners: Record<string, { personalActiveProfileId?: string }>;
      };
      assert.equal(mergedDoc.activeChromeProfileId, 'Default');
      assert.deepEqual(mergedDoc.bookmarks?.map((b) => b.url), ['https://alpha.existing.example/']);
      assert.equal(mergedDoc.owners[`project:${PERSONAL_OWNER_PROJECT_ID}`]?.personalActiveProfileId, 'Profile 2');
    } finally {
      (syncManager as unknown as { hydrateCookiesViaOwnedChrome: unknown }).hydrateCookiesViaOwnedChrome = prevHydrate;
      (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath = prevChromePath;
      syncManager.activeProfileId = prevActiveProfileId;
      syncManager.invalidateCache();
      fs.rmSync(fakeChromeRoot, { recursive: true, force: true });
    }
  });

  it('6. merges missing Facebook/Gmail/YouTube login cookies when partition already has cookies, without overwriting owner-only cookies or spawning Chrome unnecessarily', async () => {
    const syncManager = ChromeProfileSyncManager.getInstance();
    const prevChromePath = (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath;
    const prevActiveProfileId = syncManager.activeProfileId;
    const prevSyncProfile = syncManager.syncProfile.bind(syncManager);
    const fakeChromeRoot = fs.mkdtempSync(path.join(pinnedRoot, 'chrome-merge-'));
    fs.mkdirSync(path.join(fakeChromeRoot, 'Default'), { recursive: true });
    fs.mkdirSync(path.join(fakeChromeRoot, 'Profile 2'), { recursive: true });

    const makeMemoryCookieSession = (storageSubDir: string, initialCookies: Electron.Cookie[]) => {
      const store = new Map<string, Electron.Cookie>();
      for (const c of initialCookies) store.set(`${c.domain}|${c.name}|${c.path}`, { ...c });
      return {
        getStoragePath: () => path.join(pinnedRoot, 'Profile', 'Partitions', storageSubDir),
        cookies: {
          get: async (_filter?: Electron.CookiesGetFilter) => Array.from(store.values()),
          set: async (details: Electron.CookiesSetDetails) => {
            const parsedUrl = new URL(details.url);
            const domain = details.domain || parsedUrl.hostname;
            store.set(`${domain}|${details.name}|${details.path || '/'}`, {
              name: details.name || '',
              value: details.value || '',
              domain,
              hostOnly: !details.domain,
              path: details.path || '/',
              secure: Boolean(details.secure),
              httpOnly: Boolean(details.httpOnly),
              sameSite: (details.sameSite as Electron.Cookie['sameSite']) || 'unspecified',
              session: typeof details.expirationDate !== 'number',
              expirationDate: details.expirationDate,
            });
          },
          flushStore: async () => {},
        },
        _store: store,
      };
    };

    const futureExp = Math.floor(Date.now() / 1000) + 86_400;
    const sourceProfile2Session = makeMemoryCookieSession('profile-profile-2', [
      { name: 'c_user', value: 'fb-user-2', domain: '.facebook.com', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction', session: false, expirationDate: futureExp },
      { name: 'xs', value: 'fb-xs-2', domain: '.facebook.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', session: false, expirationDate: futureExp },
      { name: 'SID', value: 'google-sid-2', domain: '.google.com', hostOnly: false, path: '/', secure: false, httpOnly: false, sameSite: 'unspecified', session: false, expirationDate: futureExp },
      { name: '__Secure-1PSID', value: 'google-1psid-2', domain: '.google.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'unspecified', session: false, expirationDate: futureExp },
      { name: 'GMAIL_AT', value: 'gmail-at-session', domain: 'mail.google.com', hostOnly: true, path: '/mail', secure: true, httpOnly: true, sameSite: 'lax', session: true },
      { name: 'LOGIN_INFO', value: 'yt-login-2', domain: '.youtube.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', session: false, expirationDate: futureExp },
      { name: 'FOR_ME_OWN_ACCOUNT', value: 'shared-val', domain: '.example.org', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'lax', session: false, expirationDate: futureExp },
    ]);
    // For Me already had an anonymous NID cookie and its own FOR_ME_OWN_ACCOUNT cookie, but was missing FB/Gmail/YouTube logins.
    const targetForMeProfile2Session = makeMemoryCookieSession('for-me-owner-profile-2', [
      { name: 'NID', value: 'existing-nid', domain: '.google.com', hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', session: false, expirationDate: futureExp },
      { name: 'FOR_ME_OWN_ACCOUNT', value: 'owner-val', domain: '.example.org', hostOnly: false, path: '/', secure: true, httpOnly: false, sameSite: 'lax', session: false, expirationDate: futureExp },
    ]);

    let syncProfileCalls = 0;
    try {
      (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath = fakeChromeRoot;
      syncManager.activeProfileId = 'Default';
      syncManager.invalidateCache();
      (syncManager as unknown as { syncProfile: typeof syncManager.syncProfile }).syncProfile = async (...args) => {
        syncProfileCalls += 1;
        return prevSyncProfile(...args);
      };

      const host = Object.create(NativeTabHost.prototype) as NativeTabHost & Record<string, unknown>;
      Object.assign(host, {
        shell: { owner: { kind: 'project', projectId: PERSONAL_OWNER_PROJECT_ID } },
        tabs: new Map(),
        tabOrder: [],
        activeTabId: '',
        bookmarks: [],
        mutedSites: new Set<string>(),
        idleTabDiscardMinutes: 30,
        isDisposed: false,
        updateLayout: () => {},
        broadcastState: () => {},
        schedulePersist: () => {},
      });
      host.setPersonalActiveProfileId('Profile 2');

      const seedRes = await host.seedPersonalOwnerCookiesFromProfile('Profile 2', {
        sourceSessionOverride: sourceProfile2Session as unknown as Electron.Session,
        targetSessionOverride: targetForMeProfile2Session as unknown as Electron.Session,
      });

      assert.equal(seedRes.seededCount, 6, 'Must merge all 6 missing Facebook/Gmail/YouTube login cookies without skipping non-empty jar');
      assert.equal(seedRes.alreadyHadCookies, false);

      const mergedCookies = await targetForMeProfile2Session.cookies.get({});
      assert.equal(mergedCookies.find((c) => c.name === 'c_user')?.value, 'fb-user-2');
      assert.equal(mergedCookies.find((c) => c.name === 'xs')?.value, 'fb-xs-2');
      assert.equal(mergedCookies.find((c) => c.name === 'SID')?.value, 'google-sid-2');
      assert.equal(mergedCookies.find((c) => c.name === '__Secure-1PSID')?.value, 'google-1psid-2');
      assert.equal(mergedCookies.find((c) => c.name === 'LOGIN_INFO')?.value, 'yt-login-2');
      const gmailAt = mergedCookies.find((c) => c.name === 'GMAIL_AT');
      assert.ok(gmailAt && typeof gmailAt.expirationDate === 'number' && gmailAt.expirationDate > Math.floor(Date.now() / 1000) + 29 * 86_400);
      assert.equal(mergedCookies.find((c) => c.name === 'FOR_ME_OWN_ACCOUNT')?.value, 'owner-val', 'Merge mode must never overwrite owner cookie');

      const switchRes = await host.switchPersonalOwnerProfile('Profile 2', {
        syncFromChrome: true,
        sourceSessionOverride: sourceProfile2Session as unknown as Electron.Session,
        targetSessionOverride: targetForMeProfile2Session as unknown as Electron.Session,
      });
      assert.equal(switchRes.success, true);
      assert.equal(switchRes.hasLiveCookies, true);
      assert.equal(syncProfileCalls, 0, 'Must not spawn Chrome CDP when AntiFan profile already seeded live cookies');
      assert.equal(syncManager.activeProfileId, 'Default');
    } finally {
      (syncManager as unknown as { syncProfile: typeof syncManager.syncProfile }).syncProfile = prevSyncProfile;
      (syncManager as unknown as { chromeUserDataPath: string }).chromeUserDataPath = prevChromePath;
      syncManager.activeProfileId = prevActiveProfileId;
      syncManager.invalidateCache();
      fs.rmSync(fakeChromeRoot, { recursive: true, force: true });
    }
  });
});
