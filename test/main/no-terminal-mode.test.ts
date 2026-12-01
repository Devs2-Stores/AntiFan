import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrowserWindow, Input, WebContents, WebContentsView } from 'electron';
import type { TerminalManager as TerminalManagerType } from '../../src/main/browser/terminal-manager';
import { installElectronStub } from '../support/electron-stub';

installElectronStub();

const savedEnv: Record<string, string | undefined> = {
  ANTIFAN_DATA_ROOT: process.env.ANTIFAN_DATA_ROOT,
  ANTIFAN_CONFIG_DIR: process.env.ANTIFAN_CONFIG_DIR,
  ANTIFAN_USER_DATA: process.env.ANTIFAN_USER_DATA,
  ANTIFAN_USER_DATA_DIR: process.env.ANTIFAN_USER_DATA_DIR,
  ANTIFAN_NO_TERMINAL: process.env.ANTIFAN_NO_TERMINAL,
};

const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-no-terminal-mode-'));
process.env.ANTIFAN_DATA_ROOT = SCRATCH_DIR;
process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH_DIR, 'config');
process.env.ANTIFAN_USER_DATA = path.join(SCRATCH_DIR, 'Profile');
delete process.env.ANTIFAN_USER_DATA_DIR;
fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.ANTIFAN_USER_DATA, { recursive: true });

interface CapturedMenuItem {
  label?: string;
  accelerator?: string;
  enabled?: boolean;
  click?: (item?: unknown, window?: unknown, event?: unknown) => unknown;
  submenu?: CapturedMenuItem[];
}

const capturedMenus: CapturedMenuItem[][] = [];
const electronStub = require('electron') as {
  Menu: {
    buildFromTemplate: (template: CapturedMenuItem[]) => { items: CapturedMenuItem[] };
  };
};
electronStub.Menu.buildFromTemplate = (template: CapturedMenuItem[]) => {
  capturedMenus.push(template);
  return { items: template };
};

const indexMod = require('../../src/main/index') as typeof import('../../src/main/index');
const appMenuMod = require('../../src/main/browser/app-menu') as typeof import('../../src/main/browser/app-menu');
const shellMod = require('../../src/main/browser/project-window-shell') as typeof import('../../src/main/browser/project-window-shell');
const closerMod = require('../../src/main/project/project-inactivity-closer') as typeof import('../../src/main/project/project-inactivity-closer');
const disabledTmMod = require('../../src/main/browser/disabled-terminal-manager') as typeof import('../../src/main/browser/disabled-terminal-manager');
const terminalCapsMod = require('../../src/main/tools/terminal-capabilities') as typeof import('../../src/main/tools/terminal-capabilities');
const catalogueMod = require('../../src/main/tools/capability-catalogue') as typeof import('../../src/main/tools/capability-catalogue');
const cpRuntimeMod = require('../../src/main/control-plane/control-plane-runtime') as typeof import('../../src/main/control-plane/control-plane-runtime');
const contractsMod = require('../../src/shared/control-plane-contracts') as typeof import('../../src/shared/control-plane-contracts');
const syncBarrierMod = require('../../src/main/qa/haravan-sync-barrier') as typeof import('../../src/main/qa/haravan-sync-barrier');
const annotationDispatchMod = require('../../src/main/browser/annotation-dispatch') as typeof import('../../src/main/browser/annotation-dispatch');
const terminalManagerMod = require('../../src/main/browser/terminal-manager') as typeof import('../../src/main/browser/terminal-manager');

const {
  isTerminalDisabledFromProcess,
  initializeTerminalHost,
  planBootWindows,
  restoreTerminalManagerIfOpenAtLastExit,
  projectRegistry,
} = indexMod;
const { buildApplicationMenu, dispatchApplicationMenuShortcut } = appMenuMod;
const { ProjectWindowShell } = shellMod;
const { createProjectInactivityCloser } = closerMod;
const { DisabledTerminalManager, TERMINAL_DISABLED_NOTICE } = disabledTmMod;
const { registerTerminalCapabilities } = terminalCapsMod;
const { CapabilityCatalogue } = catalogueMod;
const { ControlPlaneRuntime } = cpRuntimeMod;
const { CapabilityError, issueRuntimeLease, makeControlPlaneId } = contractsMod;
const { HaravanSyncBarrier } = syncBarrierMod;
const { dispatchAnnotationToTerminal } = annotationDispatchMod;
const { TerminalManager } = terminalManagerMod;

function keyInput(overrides: Partial<Input> & { key: string }): Input {
  return {
    type: 'keyDown',
    control: false,
    meta: false,
    alt: false,
    shift: false,
    ...overrides,
  } as Input;
}

function makeFakeNativeSeam() {
  const loadedFiles: string[] = [];
  const createViewCalls: number[] = [];
  const noop = (): void => {};
  const native: import('../../src/main/browser/project-window-shell').ShellNativeSeam = {
    createWindow: () =>
      ({
        on: noop,
        once: noop,
        off: noop,
        setMenu: noop,
        isDestroyed: () => false,
        getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
        contentView: { addChildView: noop, removeChildView: noop, children: [] },
        webContents: { id: 1, isDestroyed: () => false, on: noop },
      }) as unknown as BrowserWindow,
    createView: () => {
      createViewCalls.push(createViewCalls.length + 1);
      return {
        setBackgroundColor: noop,
        setBounds: noop,
        webContents: {
          id: 100 + createViewCalls.length,
          isDestroyed: () => false,
          on: noop,
          loadFile: (filePath: string) => {
            loadedFiles.push(path.basename(filePath));
            return Promise.resolve();
          },
        },
      } as unknown as WebContentsView;
    },
    displayForBounds: () => undefined,
  };
  return { native, loadedFiles, createViewCalls };
}

describe('no-terminal mode (--no-terminal / ANTIFAN_NO_TERMINAL=1)', () => {
  after(async () => {
    try {
      await TerminalManager.getInstance().dispose();
    } catch {}
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    } catch {}
  });

  it('parses --no-terminal flag and ANTIFAN_NO_TERMINAL=1 consistently', () => {
    assert.equal(isTerminalDisabledFromProcess([], {}), false);
    assert.equal(isTerminalDisabledFromProcess(['node', 'main.cjs', '--no-terminal'], {}), true);
    assert.equal(isTerminalDisabledFromProcess([], { ANTIFAN_NO_TERMINAL: '1' }), true);
    assert.equal(isTerminalDisabledFromProcess(['node', '--no-terminal'], { ANTIFAN_NO_TERMINAL: '1' }), true);
    assert.equal(isTerminalDisabledFromProcess(['node', '--production'], { ANTIFAN_NO_TERMINAL: '0' }), false);
    assert.equal(isTerminalDisabledFromProcess([], { ANTIFAN_NO_TERMINAL: 'false' }), false);
    assert.equal(isTerminalDisabledFromProcess([], { ANTIFAN_NO_TERMINAL: '' }), false);
  });

  it('does not call ensureDaemon and installs DisabledTerminalManager during startup when disabled', async () => {
    let daemonCalls = 0;
    let installed: unknown = null;

    const result = await initializeTerminalHost({
      terminalDisabled: true,
      useDaemon: true,
      ensureDaemonFn: async () => {
        daemonCalls += 1;
        return { mode: 'attached' };
      },
      installInstanceFn: (inst) => {
        installed = inst;
      },
    });

    assert.equal(daemonCalls, 0);
    assert.equal(result.daemonCalled, false);
    assert.equal(result.mode, 'disabled');
    assert.ok(installed instanceof DisabledTerminalManager);
    assert.equal(result.terminalManager, installed);

    const disabledTm = result.terminalManager as InstanceType<typeof DisabledTerminalManager>;
    assert.equal(disabledTm.startTerminal(), false);
    assert.equal(disabledTm.createSession(), '');
    assert.equal(disabledTm.createSplitSession('t1'), '');
    assert.equal(await disabledTm.closeSession('t1'), false);
    assert.equal(disabledTm.write('ls'), false);
    assert.equal(disabledTm.writeTo('t1', 'ls'), false);
    assert.deepEqual(disabledTm.listSessions(), []);
    assert.equal(disabledTm.getStats().sessionCount, 0);
    assert.deepEqual(disabledTm.getSessionState(), {
      activeSessionId: '',
      sessions: [],
      snapshot: '',
      snapshotThroughSeq: 0,
    });
    assert.deepEqual(disabledTm.getFullBuffer('t1'), {
      sessionId: 't1',
      buffer: '',
      snapshotThroughSeq: 0,
    });
    assert.deepEqual(disabledTm.getTerminalDelta('t1', 1, 0), { status: 'SESSION_CLOSED', finalSeq: 0 });
    assert.deepEqual(disabledTm.syncTerminalView({ sessionId: 't1', knownGeneration: 1, lastAppliedSeq: 0 }), {
      status: 'SESSION_CLOSED',
      finalSeq: 0,
    });
    assert.deepEqual(disabledTm.sleepSession('t1'), { ok: false, reason: 'NOT_RUNNING' });
    await disabledTm.dispose();
  });

  it('calls ensureDaemon when terminal mode is enabled and useDaemon is true', async () => {
    let daemonCalls = 0;
    let installed: unknown = null;
    const fakeProxy = { kind: 'fake-proxy' } as unknown as TerminalManagerType;

    const result = await initializeTerminalHost({
      terminalDisabled: false,
      useDaemon: true,
      ensureDaemonFn: async () => {
        daemonCalls += 1;
        return {
          mode: 'attached',
          handle: { mode: 'attached', pid: 1234, port: 4321, token: 'tok', version: '1.0.0' },
        };
      },
      createProxyFn: async () => fakeProxy,
      installInstanceFn: (inst) => {
        installed = inst;
      },
      getInstanceFn: () => fakeProxy,
    });

    assert.equal(daemonCalls, 1);
    assert.equal(result.daemonCalled, true);
    assert.equal(result.mode, 'attached');
    assert.equal(installed, fakeProxy);
  });

  it('skips restoring Shared Terminal Manager and prefers open project at boot when disabled', async () => {
    let opened = false;
    const restored = await restoreTerminalManagerIfOpenAtLastExit(
      new Set(['unassigned']),
      async () => {
        opened = true;
      },
      { terminalDisabled: true },
    );
    assert.equal(restored, false);
    assert.equal(opened, false);

    let openedDefault = false;
    const restoredDefault = await restoreTerminalManagerIfOpenAtLastExit(
      new Set(['unassigned']),
      async () => {
        openedDefault = true;
      },
      { terminalDisabled: false },
    );
    assert.equal(restoredDefault, true);
    assert.equal(openedDefault, true);

    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const wsDir = path.join(SCRATCH_DIR, 'boot-proj');
    fs.mkdirSync(wsDir, { recursive: true });
    projectRegistry.ensureInitialWorkspace(projectId, workspaceId, wsDir, SCRATCH_DIR);
    try {
      const plan = planBootWindows([], undefined, { terminalDisabled: true });
      assert.deepEqual(plan, {
        bootOwner: { kind: 'project', projectId },
        restoreProjectIds: [],
      });
    } finally {
      projectRegistry.closeProject(projectId);
    }
  });

  it('disables projectInactivityCloser without reading terminal states or closing windows', () => {
    let terminalStatesRead = 0;
    let windowIdsRead = 0;
    let closedCount = 0;
    const closer = createProjectInactivityCloser({
      disabled: true,
      windowProjectIds: () => {
        windowIdsRead += 1;
        return ['proj-1'];
      },
      terminalStates: () => {
        terminalStatesRead += 1;
        return new Map([['proj-1', 'running']]);
      },
      isLastVisibleWindow: () => false,
      closeWindow: () => {
        closedCount += 1;
      },
    });

    closer.windowOpened('proj-1');
    closer.evaluate();
    closer.closeIdleWindows();

    assert.equal(terminalStatesRead, 0);
    assert.equal(windowIdsRead, 0);
    assert.equal(closedCount, 0);
  });

  it('keeps terminal sidebar hidden by default and omits sidebarView when terminalDisabled is set', () => {
    const projectSeam = makeFakeNativeSeam();
    const projectShell = new ProjectWindowShell(
      {
        owner: { kind: 'project', projectId: 'project-1' },
        title: 'Project 1',
        bounds: { width: 1200, height: 800 },
        terminalDisabled: true,
      },
      { isOpen: true, width: 420 },
      projectSeam.native,
    );
    assert.equal(projectShell.isSidebarOpen, false);
    assert.equal(projectShell.sidebarView, null);
    assert.equal(projectShell.isTerminalOnly(), false);
    assert.deepEqual(projectSeam.loadedFiles, ['frame-backdrop.html', 'toolbar.html']);

    const unassignedSeam = makeFakeNativeSeam();
    const unassignedShell = new ProjectWindowShell(
      {
        owner: { kind: 'unassigned' },
        title: 'Unassigned',
        bounds: { width: 1200, height: 800 },
        terminalDisabled: true,
      },
      { isOpen: true, width: 420 },
      unassignedSeam.native,
    );
    assert.equal(unassignedShell.isSidebarOpen, false);
    assert.equal(unassignedShell.sidebarView, null);
    assert.equal(unassignedShell.isTerminalOnly(), false);
  });

  it('shows Vietnamese notice instead of opening Terminal Manager or sidebar via shortcuts and menu', () => {
    let managerOpened = 0;
    let sidebarToggled = 0;
    const notices: Array<BrowserWindow | null> = [];
    const hostStub = {
      toggleSidebar: () => {
        sidebarToggled += 1;
        return false;
      },
    };
    const winA = { id: 10, isDestroyed: () => false } as unknown as BrowserWindow;

    const menuOptions = {
      terminalDisabled: true,
      openSharedTerminalManager: () => {
        managerOpened += 1;
      },
      notifyTerminalDisabled: (win: BrowserWindow | null) => {
        notices.push(win);
      },
    };

    assert.equal(
      dispatchApplicationMenuShortcut(keyInput({ control: true, shift: true, key: 'M' }), {
        host: hostStub as never,
        window: winA,
        sender: {} as WebContents,
        options: menuOptions,
      }),
      true,
    );
    assert.equal(
      dispatchApplicationMenuShortcut(keyInput({ control: true, alt: true, key: 'B' }), {
        host: hostStub as never,
        window: winA,
        sender: {} as WebContents,
        options: menuOptions,
      }),
      true,
    );
    assert.equal(
      dispatchApplicationMenuShortcut(keyInput({ control: true, key: '`' }), {
        host: hostStub as never,
        window: winA,
        sender: {} as WebContents,
        options: menuOptions,
      }),
      true,
    );

    assert.equal(managerOpened, 0);
    assert.equal(sidebarToggled, 0);
    assert.deepEqual(notices, [winA, winA, winA]);

    capturedMenus.length = 0;
    buildApplicationMenu(winA, hostStub as never, menuOptions);
    const template = capturedMenus[capturedMenus.length - 1];
    assert.ok(template);
    const terminalMenu = template.find((item) => item.label === 'Terminal');
    assert.ok(terminalMenu?.submenu);
    const sharedItem = terminalMenu.submenu.find(
      (item) => item.label === 'Cửa sổ Terminal chung (Shared Terminal Manager)',
    );
    const sidebarItem = terminalMenu.submenu.find((item) => item.label === 'Toggle Sidebar Terminal');
    assert.ok(sharedItem);
    assert.ok(sidebarItem);
    assert.equal(sharedItem.enabled, true);

    sharedItem.click?.(undefined, winA);
    sidebarItem.click?.(undefined, winA);

    assert.equal(managerOpened, 0);
    assert.equal(sidebarToggled, 0);
    assert.equal(notices.length, 5);
    assert.match(TERMINAL_DISABLED_NOTICE.message, /Terminal đã tắt/);
  });

  it('rejects all terminal_* MCP tools with TERMINAL_DISABLED when disabled', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
    const disabledTerminal = new DisabledTerminalManager();

    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      getActiveLease: () => lease,
    });
    registerTerminalCapabilities(catalogue, disabledTerminal as unknown as TerminalManagerType, undefined, {
      disabled: true,
    });

    const cpRuntime = new ControlPlaneRuntime({
      projectId,
      workspaceId,
      dataRoot: path.join(SCRATCH_DIR, 'cp-disabled'),
      terminalDisabled: true,
      terminal: disabledTerminal as unknown as TerminalManagerType,
    });
    const cpLease = cpRuntime.getLease();

    const cases: Array<{ name: string; params: Record<string, unknown>; grant: 'read' | 'write' }> = [
      { name: 'terminal.list', params: {}, grant: 'read' },
      { name: 'terminal.create', params: {}, grant: 'write' },
      { name: 'terminal.write', params: { sessionId: 'terminal-1', input: 'echo hi\r' }, grant: 'write' },
      { name: 'terminal.resize', params: { sessionId: 'terminal-1', cols: 80, rows: 24 }, grant: 'write' },
      { name: 'terminal.wait', params: { sessionId: 'terminal-1', condition: 'silence', silenceMs: 100 }, grant: 'read' },
      { name: 'terminal.close', params: { sessionId: 'terminal-1' }, grant: 'write' },
    ];

    for (const c of cases) {
      await assert.rejects(
        () =>
          catalogue.dispatch(c.name, c.params, {
            lease,
            leaseToken: lease.token,
            projectId,
            workspaceId,
            grant: c.grant,
          }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_DISABLED',
      );
      await assert.rejects(
        () =>
          cpRuntime.capabilities.dispatch(c.name, c.params, {
            lease: cpLease,
            leaseToken: cpLease.token,
            projectId,
            workspaceId,
            grant: c.grant,
          }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_DISABLED',
      );
    }

    assert.deepEqual(cpRuntime.resolveTerminalScope('terminal-1'), { kind: 'unattributed' });
    await cpRuntime.ensureTerminalProject('terminal-1');
  });

  it('handles HaravanSyncBarrier and annotation dispatch safely with DisabledTerminalManager', async () => {
    const disabledTerminal = new DisabledTerminalManager();
    const barrier = new HaravanSyncBarrier(disabledTerminal);

    assert.throws(
      () => barrier.captureBaselineCursor('terminal-1'),
      (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_DISABLED',
    );
    await assert.rejects(
      () =>
        barrier.awaitSync(1, {
          cursor: { sessionId: 'terminal-1', sessionGeneration: 1, baselineSeq: 0 },
        }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_DISABLED',
    );

    assert.doesNotThrow(() => {
      dispatchAnnotationToTerminal(disabledTerminal, 'terminal-1', 'inspect this button');
    });
  });
});
