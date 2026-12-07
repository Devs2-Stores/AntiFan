/**
 * Browser viewport width calculation, window resize/maximize/unmaximize, split review,
 * capture-lend to Terminal Manager, legacy `sidebarWidth` backward compatibility, and
 * manager dropdown overlay z-order (`setManagerOverlayActive`).
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type { BrowserWindow, View, WebContentsView } from 'electron';
import {
  computeAvailableBrowserWidth,
  ProjectWindowShell,
  type ShellDisplayInfo,
  type ShellNativeSeam,
  type WindowOwner,
} from '../../../src/main/browser/project-window-shell';
import { createShellDouble, type ShellDouble } from '../../support/project-window-shell-double';

type Rect = { x: number; y: number; width: number; height: number };

// Redirect Electron/AntiFan runtime & config dirs before loading NativeTabHost so nothing touches live user data.
const SCRATCH_DIR = path.join(process.cwd(), 'node_modules', '.cache', 'tsc-wsg', 'tmp-browser-viewport-width');
process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH_DIR, 'config');
process.env.ANTIFAN_DATA_ROOT = SCRATCH_DIR;
delete process.env.ANTIFAN_USER_DATA;
delete process.env.ANTIFAN_USER_DATA_DIR;

const fakeElectron: Record<string, unknown> = {
  app: {
    getPath: () => path.join(SCRATCH_DIR, 'userdata'),
    getName: () => 'AntiFan',
    getVersion: () => '0.0.0-test',
    getAppPath: () => process.cwd(),
    isPackaged: false,
    on: () => {},
    whenReady: () => Promise.resolve(),
    quit: () => {},
    setPath: () => {},
    requestSingleInstanceLock: () => true,
    commandLine: { appendSwitch: () => {}, hasSwitch: () => false },
  },
  BrowserWindow: class {},
  WebContentsView: class {},
  Menu: { buildFromTemplate: () => ({ popup: () => {} }), setApplicationMenu: () => {} },
  MenuItem: function MenuItem() {},
  clipboard: { writeText: () => {}, readText: () => '' },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  shell: { openExternal: () => Promise.resolve(), showItemInFolder: () => {} },
  dialog: { showMessageBox: () => Promise.resolve({ response: 0 }) },
  net: {},
  session: { fromPartition: () => ({}), defaultSession: {} },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.from(''), decryptString: () => '' },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }],
    getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    on: () => {},
    removeListener: () => {},
  },
};

const NodeModule = require('node:module') as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const originalLoad = NodeModule._load;
NodeModule._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
  if (request === 'electron') return fakeElectron;
  return originalLoad.call(this, request, parent, isMain);
};

const { NativeTabHost } = require('../../../src/main/browser/native-tab-host') as typeof import('../../../src/main/browser/native-tab-host');

class StubView {
  public bounds: Rect = { x: 0, y: 0, width: 0, height: 0 };
  public visible = true;
  public readonly children: unknown[] = [];
  public readonly webContents: Record<string, unknown> = new Proxy({ id: 1, isDestroyed: () => false } as Record<string, unknown>, {
    get: (target, key: string) => (key in target ? target[key] : () => undefined),
  });
  public setBounds(bounds: Rect): void { this.bounds = { ...bounds }; }
  public getBounds(): Rect { return { ...this.bounds }; }
  public addChildView(view: unknown): void { this.children.push(view); }
  public removeChildView(view: unknown): void {
    const idx = this.children.indexOf(view);
    if (idx >= 0) this.children.splice(idx, 1);
  }
  public setBackgroundColor(): void {}
  public setVisible(v: boolean): void { this.visible = v; }
}

class StubWindow extends EventEmitter {
  public destroyed = false;
  public visible = false;
  public minimized = false;
  public contentBounds: Rect;
  public readonly children: unknown[] = [];
  public readonly contentView = {
    children: this.children,
    addChildView: (view: unknown, index?: number): void => {
      const existing = this.children.indexOf(view);
      if (existing >= 0) this.children.splice(existing, 1);
      if (typeof index === 'number') this.children.splice(Math.max(0, Math.min(index, this.children.length)), 0, view);
      else this.children.push(view);
    },
    removeChildView: (view: unknown): void => {
      const existing = this.children.indexOf(view);
      if (existing >= 0) this.children.splice(existing, 1);
    },
  };
  public readonly webContents = { id: 2, isDestroyed: () => false, on() {}, removeListener() {}, once() {} };

  constructor(bounds: Rect) {
    super();
    this.contentBounds = { ...bounds };
  }
  public isDestroyed(): boolean { return this.destroyed; }
  public isVisible(): boolean { return this.visible; }
  public isMinimized(): boolean { return this.minimized; }
  public isMaximized(): boolean { return false; }
  public getBounds(): Rect { return { ...this.contentBounds }; }
  public getContentBounds(): Rect { return { ...this.contentBounds }; }
}

function createRealShell(
  owner: WindowOwner,
  bounds: Rect,
  sidebar?: { isOpen: boolean; width: number },
): { shell: ProjectWindowShell; window: StubWindow; root: StubView } {
  let root: StubView | undefined;
  let win: StubWindow | undefined;
  const display: ShellDisplayInfo = {
    id: 1, scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  };
  const seam: ShellNativeSeam = {
    createWindow: () => {
      win = new StubWindow(bounds);
      return win as unknown as BrowserWindow;
    },
    createView: () => new StubView() as unknown as WebContentsView,
    createRootView: () => {
      root = new StubView();
      return root as unknown as View;
    },
    displayForBounds: () => ({ ...display }),
  };
  const shell = new ProjectWindowShell({ owner, title: owner.kind === 'project' ? owner.projectId : 'Unassigned', bounds }, sidebar, seam);
  assert.ok(win && root);
  return { shell, window: win, root };
}

describe('computeAvailableBrowserWidth (pure geometry & legacy sidebarWidth)', () => {
  it('returns 0 for terminal-only manager or zero-width surface', () => {
    assert.strictEqual(computeAvailableBrowserWidth({
      surfaceWidth: 1568,
      terminalOnly: true,
      isSidebarOpen: true,
      docked: false,
      lentForCapture: false,
      sidebarWidth: 380,
    }), 0);
    assert.strictEqual(computeAvailableBrowserWidth({
      surfaceWidth: 0,
      terminalOnly: false,
      isSidebarOpen: false,
      docked: false,
      lentForCapture: false,
      sidebarWidth: 380,
    }), 0);
  });

  it('gives full surface width when docked, lentForCapture, or sidebar closed (normal 1568px & maximized 1920px)', () => {
    for (const width of [1568, 1920]) {
      assert.strictEqual(computeAvailableBrowserWidth({
        surfaceWidth: width,
        terminalOnly: false,
        isSidebarOpen: true,
        docked: true,
        lentForCapture: false,
        sidebarWidth: 420,
      }), width);
      assert.strictEqual(computeAvailableBrowserWidth({
        surfaceWidth: width,
        terminalOnly: false,
        isSidebarOpen: true,
        docked: false,
        lentForCapture: true,
        sidebarWidth: 420,
      }), width);
      assert.strictEqual(computeAvailableBrowserWidth({
        surfaceWidth: width,
        terminalOnly: false,
        isSidebarOpen: false,
        docked: false,
        lentForCapture: false,
        sidebarWidth: 420,
      }), width);
    }
  });

  it('clamps legacy/corrupt sidebarWidth values safely without underflowing narrow windows', () => {
    assert.strictEqual(computeAvailableBrowserWidth({
      surfaceWidth: 1568,
      terminalOnly: false,
      isSidebarOpen: true,
      docked: false,
      lentForCapture: false,
      sidebarWidth: Number.NaN,
    }), 1568);
    assert.strictEqual(computeAvailableBrowserWidth({
      surfaceWidth: 1568,
      terminalOnly: false,
      isSidebarOpen: true,
      docked: false,
      lentForCapture: false,
      sidebarWidth: -50,
    }), 1568);
    assert.strictEqual(computeAvailableBrowserWidth({
      surfaceWidth: 1568,
      terminalOnly: false,
      isSidebarOpen: true,
      docked: false,
      lentForCapture: false,
      sidebarWidth: 5000,
    }), 400);
    // Surface narrower than 400px never expands past its own bounds.
    assert.strictEqual(computeAvailableBrowserWidth({
      surfaceWidth: 320,
      terminalOnly: false,
      isSidebarOpen: true,
      docked: false,
      lentForCapture: false,
      sidebarWidth: 380,
    }), 320);
  });
});

describe('ProjectWindowShell & NativeTabHost browser width across normal, maximize, split, and capture lend', () => {
  it('uses full 1568px slot when docked and expands/restores cleanly on maximize and unmaximize', () => {
    const project = createRealShell(
      { kind: 'project', projectId: 'antifan' },
      { x: 0, y: 0, width: 1568, height: 960 },
      { isOpen: true, width: 380 },
    );
    const manager = createRealShell({ kind: 'unassigned' }, { x: 0, y: 0, width: 1568, height: 960 });
    project.window.visible = true;
    manager.window.visible = true;

    // Docked at full top-bar slot (x: 0, y: 38, width: 1568, height: 922)
    assert.strictEqual(project.shell.dockInto(manager.shell, { x: 0, y: 38, width: 1568, height: 922 }), true);
    let geom = project.shell.getContentGeometry(76)!;
    assert.strictEqual(geom.width, 1568);
    assert.strictEqual(geom.availableWidth, 1568);
    assert.strictEqual(geom.sidebarActualWidth, 0);

    // Maximized manager re-docks to 1920x1040
    manager.window.contentBounds = { x: 0, y: 0, width: 1920, height: 1040 };
    assert.strictEqual(project.shell.dockInto(manager.shell, { x: 0, y: 38, width: 1920, height: 1002 }), true);
    geom = project.shell.getContentGeometry(76)!;
    assert.strictEqual(geom.availableWidth, 1920);
    assert.strictEqual(geom.availableHeight, 926);

    // Undocked project window still tracks maximize/unmaximize events on its own root & resize listeners
    project.shell.undock();
    project.shell.isSidebarOpen = false;
    let resizeCount = 0;
    project.shell.onResize(() => { resizeCount += 1; });

    project.window.contentBounds = { x: 0, y: 0, width: 1920, height: 1040 };
    project.window.emit('maximize');
    assert.deepStrictEqual(project.root.bounds, { x: 0, y: 0, width: 1920, height: 1040 });
    assert.strictEqual(project.shell.getContentGeometry(76)!.availableWidth, 1920);

    project.window.contentBounds = { x: 0, y: 0, width: 1568, height: 960 };
    project.window.emit('unmaximize');
    assert.deepStrictEqual(project.root.bounds, { x: 0, y: 0, width: 1568, height: 960 });
    assert.strictEqual(project.shell.getContentGeometry(76)!.availableWidth, 1568);
    assert.strictEqual(resizeCount, 2);
  });

  it('gives full width when lent to Terminal Manager even if legacy state has isSidebarOpen=true & sidebarWidth=380', () => {
    const project = createRealShell(
      { kind: 'project', projectId: 'lent-proj' },
      { x: 0, y: 0, width: 1568, height: 960 },
      { isOpen: true, width: 380 },
    );
    const manager = createRealShell({ kind: 'unassigned' }, { x: 0, y: 0, width: 1568, height: 960 });
    project.window.visible = true;
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);

    // Remember a 1568-wide dock slot, then undock and lend to manager.
    project.shell.dockInto(manager.shell, { x: 0, y: 38, width: 1568, height: 922 });
    project.shell.undock();

    const release = project.shell.holdForCapture();
    assert.ok(release);
    assert.strictEqual(project.shell.lentForCapture, true);
    assert.strictEqual((project.shell.sidebarView as unknown as StubView).visible, false);

    const geom = project.shell.getContentGeometry(76)!;
    assert.strictEqual(geom.availableWidth, 1568, 'capture lend must not subtract legacy sidebarWidth');
    assert.strictEqual(geom.sidebarActualWidth, 0);

    project.shell.applyChromeBounds(geom, { active: false, extraHeight: 0 });
    assert.strictEqual((project.shell.toolbarView as unknown as StubView).bounds.width, 1568);
    assert.strictEqual((project.shell.sidebarView as unknown as StubView).visible, false);

    release!();
    assert.strictEqual(project.shell.lentForCapture, false);
  });

  it('computes split-mode desktop and mobile pane bounds using full 1568px docked/lent width in NativeTabHost', () => {
    const host = Object.create(NativeTabHost.prototype) as InstanceType<typeof NativeTabHost>;
    const shell = createShellDouble({
      isSidebarOpen: true,
      sidebarWidth: 380,
      contentBounds: { x: 0, y: 0, width: 1568, height: 922 },
    }) as unknown as ShellDouble;
    shell.docked = true;
    (host as unknown as { shell: typeof shell }).shell = shell;
    (host as unknown as { getToolbarHeight: () => number }).getToolbarHeight = () => 76;
    const mobileView = new StubView();
    const tabs = new Map([
      ['t1', {
        view: new StubView(),
        mobileView,
        state: {
          id: 't1',
          url: 'https://example.com',
          title: 'Example',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor: 1.0,
          splitMode: true,
          splitDesktopPresetId: 'laptop-macbook14',
          splitMobilePresetId: 'phone-iphone15pro',
        },
      }],
    ]);
    (host as unknown as { tabs: unknown }).tabs = tabs;

    const desktopBounds = host.getTabContentBounds('t1', 'desktop');
    const mobileBounds = host.getTabContentBounds('t1', 'mobile');
    assert.ok(desktopBounds && mobileBounds);
    assert.ok(desktopBounds.width > 900, `expected wide split desktop pane on 1568px host, got ${desktopBounds.width}`);
    assert.ok(mobileBounds.width >= 300 && mobileBounds.width < desktopBounds.width);

    // Same full width when docked=false but lentForCapture=true
    shell.docked = false;
    shell.lentForCapture = true;
    const lentDesktopBounds = host.getTabContentBounds('t1', 'desktop');
    assert.deepStrictEqual(lentDesktopBounds, desktopBounds);
  });

  it('manages manager overlay z-order without detaching docked Web Hub or covering lent root', () => {
    const manager = createRealShell({ kind: 'unassigned' }, { x: 0, y: 0, width: 1568, height: 960 });
    manager.window.visible = true;
    const docked = createRealShell({ kind: 'project', projectId: 'docked' }, { x: 0, y: 0, width: 1568, height: 960 });
    const parked = createRealShell({ kind: 'project', projectId: 'parked' }, { x: 0, y: 0, width: 1568, height: 960 });
    parked.shell.setDockLender(() => manager.shell);

    assert.strictEqual(docked.shell.dockInto(manager.shell, { x: 0, y: 38, width: 1568, height: 922 }), true);
    const release = parked.shell.holdForCapture()!;
    assert.deepStrictEqual(manager.window.children, [parked.root, manager.root, docked.root]);

    // Opening dropdown lifts manager.root above docked.root while keeping lent root at bottom.
    manager.shell.setManagerOverlayActive(true);
    assert.deepStrictEqual(manager.window.children, [parked.root, docked.root, manager.root]);
    assert.strictEqual(docked.shell.docked, true, 'overlay never undocks the project');

    // Closing dropdown restores docked.root on top of manager.root.
    manager.shell.setManagerOverlayActive(false);
    assert.deepStrictEqual(manager.window.children, [parked.root, manager.root, docked.root]);

    // Docking a new project while overlay was active resets overlay and puts the new project on top.
    manager.shell.setManagerOverlayActive(true);
    const second = createRealShell({ kind: 'project', projectId: 'second' }, { x: 0, y: 0, width: 1568, height: 960 });
    docked.shell.undock();
    assert.strictEqual(second.shell.dockInto(manager.shell, { x: 0, y: 38, width: 1568, height: 922 }), true);
    assert.deepStrictEqual(manager.window.children, [parked.root, manager.root, second.root]);

    release();
  });
});
