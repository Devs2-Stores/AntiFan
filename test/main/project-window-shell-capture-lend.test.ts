/**
 * A dock-preferred project parked behind a manager terminal must still be capturable: a capture
 * lends the shell's root to the visible manager window beneath its views and gives it back, and
 * none of that may ever show the project's own window or fight a dock the person asked for.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import type { BrowserWindow, View, WebContentsView } from 'electron';
import {
  ProjectWindowShell,
  type ShellDisplayInfo,
  type ShellNativeSeam,
  type WindowOwner,
} from '../../src/main/browser/project-window-shell';

type Rect = { x: number; y: number; width: number; height: number };

class StubView {
  public bounds: Rect = { x: 0, y: 0, width: 0, height: 0 };
  // Chrome setup calls many webContents members that this suite does not care about: any other member is a no-op.
  public readonly webContents: Record<string, unknown> = new Proxy({ id: 1, isDestroyed: () => false } as Record<string, unknown>, {
    get: (target, key: string) => (key in target ? target[key] : () => undefined),
  });
  public setBounds(bounds: Rect): void { this.bounds = bounds; }
  public readonly children: unknown[] = [];
  public addChildView(view: unknown): void { this.children.push(view); }
  public removeChildView(view: unknown): void {
    const index = this.children.indexOf(view);
    if (index >= 0) this.children.splice(index, 1);
  }
  public setBackgroundColor(): void {}
  public setVisible(): void {}
}

class StubWindow {
  public destroyed = false;
  public visible = false;
  public minimized = false;
  public readonly children: unknown[] = [];
  public readonly contentView = {
    children: this.children,
    addChildView: (view: unknown, index?: number): void => {
      const existing = this.children.indexOf(view);
      if (existing >= 0) this.children.splice(existing, 1);
      if (typeof index === 'number') this.children.splice(index, 0, view);
      else this.children.push(view);
    },
    removeChildView: (view: unknown): void => {
      const existing = this.children.indexOf(view);
      if (existing >= 0) this.children.splice(existing, 1);
    },
  };
  public readonly webContents = { id: 2, isDestroyed: () => false, on() {}, removeListener() {}, once() {} };
  public isDestroyed(): boolean { return this.destroyed; }
  public isVisible(): boolean { return this.visible; }
  public isMinimized(): boolean { return this.minimized; }
  public isMaximized(): boolean { return false; }
  public getBounds(): Rect { return { x: 0, y: 0, width: 1280, height: 800 }; }
  public getContentBounds(): Rect { return { x: 0, y: 0, width: 1280, height: 800 }; }
  public on(): this { return this; }
  public once(): this { return this; }
  public removeListener(): this { return this; }
}

interface Fixture { shell: ProjectWindowShell; window: StubWindow; root: StubView }

function createShell(projectId: string, kind: 'project' | 'unassigned' = 'project'): Fixture {
  const windows: StubWindow[] = [];
  let root: StubView | undefined;
  const display: ShellDisplayInfo = {
    id: 1, scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    workArea: { x: 0, y: 0, width: 1280, height: 760 },
  };
  const seam: ShellNativeSeam = {
    createWindow: () => { const w = new StubWindow(); windows.push(w); return w as unknown as BrowserWindow; },
    createView: () => new StubView() as unknown as WebContentsView,
    createRootView: () => { root = new StubView(); return root as unknown as View; },
    displayForBounds: () => ({ ...display }),
  };
  const owner: WindowOwner = kind === 'project' ? { kind: 'project', projectId } : { kind: 'unassigned' };
  const shell = new ProjectWindowShell({ owner, title: projectId, bounds: { width: 1280, height: 800 } }, undefined, seam);
  assert.ok(windows[0] && root, 'the seam must have created a window and a root');
  return { shell, window: windows[0]!, root: root! };
}

describe('project window shell — capture lend for a docked-preferred project', () => {
  it('lends the root to a visible manager beneath its views, reports the manager as presenter, and gives it back', () => {
    const project = createShell('project-lend-1');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    const managerSidebar = new StubView();
    manager.window.contentView.addChildView(managerSidebar);
    project.shell.setDockLender(() => manager.shell);

    assert.equal(project.shell.capturePresentingWindow, manager.window as unknown as BrowserWindow, 'a parked dock-preferred shell is judged by the manager');
    const release = project.shell.holdForCapture();
    assert.ok(release, 'a visible manager must be able to take the lend');
    assert.equal(manager.window.children[0], project.root, 'the lent root sits at the bottom of the manager stack');
    assert.equal(manager.window.children[manager.window.children.length - 1], managerSidebar, 'the manager sidebar stays on top');
    assert.equal(project.window.children.includes(project.root), false);
    assert.equal(project.shell.docked, false, 'a lend is not a dock');
    assert.equal(project.shell.presentingWindow, manager.window as unknown as BrowserWindow);
    assert.equal(project.window.visible, false, 'the project own window never shows');

    release!();
    assert.equal(manager.window.children.includes(project.root), false);
    assert.equal(project.window.children.includes(project.root), true, 'the root is parked back in its own window');
    assert.equal(project.shell.lentForCapture, false);
  });

  it('refcounts concurrent captures: the root returns only when the last one releases', () => {
    const project = createShell('project-lend-2');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);
    const a = project.shell.holdForCapture()!;
    const b = project.shell.holdForCapture()!;
    a();
    a(); // a double release must not drop b's hold
    assert.equal(project.shell.lentForCapture, true);
    b();
    assert.equal(project.shell.lentForCapture, false);
  });

  it('refuses the lend (old behaviour) when the manager is hidden, minimized, or the shell has no lender', () => {
    const project = createShell('project-lend-3');
    const manager = createShell('manager', 'unassigned');
    project.shell.setDockLender(() => manager.shell);
    assert.equal(project.shell.holdForCapture(), null, 'hidden manager');
    manager.window.visible = true;
    manager.window.minimized = true;
    assert.equal(project.shell.holdForCapture(), null, 'minimized manager');
    project.shell.setDockLender(() => undefined);
    manager.window.minimized = false;
    assert.equal(project.shell.holdForCapture(), null, 'a project that is not dock-preferred is never lent');
    assert.equal(project.shell.capturePresentingWindow, project.window as unknown as BrowserWindow);
  });

  it('lets a dock win over a lend: the later release must not pull the docked root out of the manager', () => {
    const project = createShell('project-lend-4');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);
    const release = project.shell.holdForCapture()!;
    assert.equal(project.shell.dockInto(manager.shell, { x: 10, y: 10, width: 800, height: 600 }), true);
    assert.equal(project.shell.docked, true);
    release();
    assert.equal(manager.window.children.includes(project.root), true, 'the dock must survive the lend release');
    assert.equal(project.window.children.includes(project.root), false);
    assert.equal(project.shell.lentForCapture, false);
  });

  it('returns a lent root to its own window when the manager window is released for closing', () => {
    const project = createShell('project-lend-5');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);
    const release = project.shell.holdForCapture()!;
    (manager.shell as unknown as { releaseGuests(): void }).releaseGuests();
    assert.equal(project.shell.lentForCapture, false);
    assert.equal(project.window.children.includes(project.root), true);
    release(); // stale release is harmless
    assert.equal(project.window.children.includes(project.root), true);
  });

  it('sizes the lent root to the last dock slot, so the page keeps its docked size', () => {
    const project = createShell('project-lend-6');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);
    project.shell.dockInto(manager.shell, { x: 200, y: 40, width: 900, height: 700 });
    project.shell.undock();
    const release = project.shell.holdForCapture()!;
    assert.deepEqual(project.root.bounds, { x: 200, y: 40, width: 900, height: 700 });
    assert.deepEqual(project.shell.getSurfaceSize(), { width: 900, height: 700 });
    release();
  });

  it('keeps a parked project composited for an agent between its commands and lets it go after the linger', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const project = createShell('project-agent-1');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);
    assert.equal(project.shell.holdForAgent(1_000), true);
    assert.equal(manager.window.children[0], project.root, 'the agent hold lends the root beneath the manager views');
    t.mock.timers.tick(600);
    assert.equal(project.shell.holdForAgent(1_000), true, 'a later command renews the same hold');
    t.mock.timers.tick(600);
    assert.equal(project.shell.lentForCapture, true, 'the renewal moved the deadline');
    t.mock.timers.tick(400);
    assert.equal(project.shell.lentForCapture, false, 'the root goes home once the agent goes quiet');
    assert.equal(project.window.children.includes(project.root), true);
  });

  it('steps aside for a dock and lends again on the next agent command after the undock', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const project = createShell('project-agent-2');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);
    assert.equal(project.shell.holdForAgent(60_000), true);
    assert.equal(project.shell.dockInto(manager.shell, { x: 0, y: 0, width: 800, height: 600 }), true);
    assert.equal(project.shell.holdForAgent(60_000), true, 'a docked shell is already composited');
    assert.equal(project.shell.lentForCapture, false);
    project.shell.undock();
    assert.equal(project.window.children.includes(project.root), true, 'the user moved it away: it parks first');
    assert.equal(project.shell.holdForAgent(60_000), true);
    assert.equal(project.shell.lentForCapture, true, 'the agent keeps working on a composited page');
    project.shell.dispose();
    assert.equal(manager.window.children.includes(project.root), false, 'disposing the shell takes its root out of the manager');
  });

  it('cannot hold a project whose manager is hidden, nor one that keeps its own window', () => {
    const project = createShell('project-agent-3');
    const manager = createShell('manager', 'unassigned');
    project.shell.setDockLender(() => manager.shell);
    assert.equal(project.shell.holdForAgent(60_000), false, 'hidden manager');
    project.shell.setDockLender(() => undefined);
    manager.window.visible = true;
    assert.equal(project.shell.holdForAgent(60_000), false, 'a detached project is presented by its own window');
    assert.equal(project.shell.lentForCapture, false);
  });

  it('does not mark a hidden docked-preferred shell shownToUser when merely lent beneath the manager', () => {
    const project = createShell('project-lend-hidden');
    const manager = createShell('manager', 'unassigned');
    manager.window.visible = true;
    project.shell.setDockLender(() => manager.shell);

    assert.equal(project.shell.shownToUser, false, 'hidden parked shell is not shown');
    const release = project.shell.holdForCapture()!;
    assert.equal(project.shell.lentForCapture, true);
    assert.equal(project.shell.shownToUser, false, 'lending for capture must not count as user visibility');
    release();

    assert.equal(project.shell.holdForAgent(20_000), true);
    assert.equal(project.shell.shownToUser, false, 'lending for agent presence must not reset idle visibility');

    project.window.visible = true;
    project.window.minimized = true;
    assert.equal(project.shell.shownToUser, true, 'minimized own window retains Chromium discarder visibility contract');
  });
});
