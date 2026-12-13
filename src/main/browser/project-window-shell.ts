/**
 * AntiFan Browser Desktop — Project Window Shell
 *
 * Owns the native presentation of exactly one project window: its BrowserWindow,
 * the three chrome WebContentsViews (toolbar, frame backdrop, terminal sidebar),
 * the sidebar layout preferences, and the geometry derived from them.
 *
 * It is deliberately NOT an authority. It owns no tab map, no selection, no
 * attachments and no shared service. Tab views are attached and stacked by the
 * singleton tab authority, which reads geometry from the shell.
 *
 * Two presentation rules hold here:
 * - Identity comes from the validated record Main passes in. A page inside the
 *   window can never retitle the project (`page-title-updated` is refused), and
 *   no shell API accepts a renderer-supplied name.
 * - Construction never presents. The window is built hidden unless the caller
 *   explicitly asked for `show`, so an agent-driven creation cannot raise,
 *   focus or maximize anything; explicit user presentation stays the caller's
 *   action.
 *
 * Native close lives here too, because only this shell can observe its own window and its
 * own chrome contents. There is one attempt at a time and authorization is an explicit,
 * single-use token — never a flag such as "shutdown in progress". The order the close
 * coordinator must use:
 * 1. The platform asks to close. The shell calls `event.preventDefault()` synchronously and
 *    notifies its `onCloseRequest` listeners. Nothing was torn down and nothing is authorized.
 * 2. The policy owner (`ProjectCloseCoordinator`) closes this shell's member pages and then,
 *    through its surface adapter, calls `closeSelf()`.
 * 3. `closeSelf()` mints one attempt (`beginCloseAttempt()`: exact-instance observers
 *    registered before any native call), arms its single-use authorization (`authorize()`),
 *    issues the native close (`requestNativeClose()`) and settles from that attempt.
 * 4. Veto or error: the attempt is reset (`reset()`), so authorization never survives the
 *    attempt it was minted for and the next native close is checked again.
 */
import type { SurfaceCloseOutcome } from './project-close-coordinator';
import { BrowserWindow, View, WebContentsView, screen } from 'electron';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ownerKey, type WindowOwner } from './window-owner';
// Owner identity lives in a pure module: `terminal-manager.ts` stamps it onto sessions and
// is itself the headless daemon's closure, which must not import Electron. Re-exported here
// so every existing `from './project-window-shell'` import keeps working.
export { ownerKey, type WindowOwner };

/** Human label for a title bar; disambiguation with a path stays the caller's job. */
export function ownerLabel(owner: WindowOwner): string {
  if (owner.kind === 'project') return owner.projectId;
  return 'Unassigned';
}

/**
 * Called when the platform asked to close a shell and the shell refused to do it on its own,
 * so policy can run instead. The native close is already prevented when this fires and the
 * shell, its views and its tabs are untouched.
 */
export type ShellCloseRequestListener = (key: string) => void;

/**
 * One attempt at closing this shell's own window. Authorization is single-use and belongs to
 * this attempt alone: `authorize()` covers exactly the next native close request, and
 * `reset()` withdraws it, so no later native close inherits a decision made for this one.
 */
export interface ShellCloseAttempt {
  /** Monotonic identity within this shell; never reused. */
  readonly id: number;
  /** True while this attempt may still authorize a native close. */
  isAuthorized(): boolean;
  /** Arm the single-use authorization for the native close this attempt is about to issue. */
  authorize(): void;
  /** Withdraw the authorization after a veto or an error, settling the attempt `'unknown'`. */
  reset(): void;
  /**
   * Terminal outcome: `'closed'` when this window is gone, `'vetoed'` when the close was
   * refused, `'unknown'` when the attempt was withdrawn before any terminal signal.
   */
  readonly settled: Promise<SurfaceCloseOutcome>;
}

/** What the shell itself needs to know about the attempt it is running. */
interface ActiveCloseAttempt extends ShellCloseAttempt {
  /** Consume this attempt's authorization with the one native close request it covers. */
  consume(): void;
  /** True once a native close was dispatched for this attempt: only then can a veto belong to it. */
  isCloseDispatched(): boolean;
  isSettled(): boolean;
  /** Set when this attempt's own-content audit starts, so one closure is audited exactly once. */
  auditStarted: boolean;
  /** WebContents ids of this shell's own contents seen reaching `destroyed` in this attempt. */
  readonly observedDestroyed: Set<number>;
  /** Exact-instance detachers, drained on settlement so no attempt can settle another. */
  readonly observers: Array<() => void>;
  settle(outcome: SurfaceCloseOutcome): void;
}

/**
 * The chrome renderers a shell owns. IPC authorization is keyed on this role,
 * not on a webContents id alone: the sidebar and the toolbar of one window must
 * not be able to invoke each other's channels.
 */
export type ChromeSurface = 'toolbar' | 'sidebar' | 'frameBackdrop';

export const TOOLBAR_HEIGHT_COMPACT = 76;
export const TOOLBAR_HEIGHT_WITH_BOOKMARKS = 108;

/**
 * How long a chrome content gets to finish dying before its survival is called a leak.
 *
 * Chromium completes a `WebContents` teardown on a later turn, not in the call that asked for
 * it: measured with Electron 43, a `WebContentsView` content still answers
 * `isDestroyed() === false` in the task that called `destroy()` and has landed within ~5ms.
 * Judging disposal inside that task therefore reported a content that was already on its way
 * out; judging it after this window reports only what genuinely failed to die.
 */
const CHROME_DISPOSAL_SETTLE_MS = 50;

/**
 * How long one shell's own close may stay silent before it is reported `unknown`.
 *
 * The platform can answer a close with nothing at all — measured on the auxiliary terminal
 * window, where neither `close`, nor `will-prevent-unload`, nor `closed` ever arrived. Without
 * a bound this attempt's promise never resolves, and the application quit awaits it while
 * holding application admission, so that swallow alone makes the app unquittable. The bound
 * decides nothing about the close: `closed` is still reported only from a fact (the window is
 * gone), a surviving window is reported `unknown` — which the coordinator retains and retries —
 * and nothing is ever destroyed on a timer.
 */
const SHELL_CLOSE_OUTCOME_DEADLINE_MS = 1_500;

/**
 * Display facts a shell needs for its own scale-aware layout. Deliberately a
 * plain serializable shape instead of Electron's `Display`, so a shell-local
 * event can cross an IPC seam later without carrying the whole native object.
 */
export interface ShellDisplayInfo {
  id: number;
  scaleFactor: number;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
}

/** Native constructors and display lookup. Production uses Electron; tests inject a stub. */
export interface ShellNativeSeam {
  createWindow(options: Electron.BrowserWindowConstructorOptions): BrowserWindow;
  createView(options: Electron.WebContentsViewConstructorOptions): WebContentsView;
  /**
   * The container every chrome and tab view of one shell lives in. A seam without it keeps the
   * window's own content view as the surface, which is a shell that can never be docked.
   */
  createRootView?(): View | undefined;
  /** The display a window rectangle occupies; undefined when it cannot be resolved. */
  displayForBounds(bounds: { x: number; y: number; width: number; height: number }): ShellDisplayInfo | undefined;
  /** Bounds of every connected display; empty when the layout cannot be read (tests, pre-boot). */
  allDisplayBounds?(): Array<{ x: number; y: number; width: number; height: number }>;
}

export const defaultShellNativeSeam: ShellNativeSeam = {
  createWindow: (options) => new BrowserWindow(options),
  createView: (options) => new WebContentsView(options),
  // `View` is absent under the test doubles that stand in for electron: no root, no docking.
  createRootView: () => (typeof View === 'function' ? new View() : undefined),
  displayForBounds: (bounds) => {
    try {
      const display = screen.getDisplayMatching(bounds);
      return {
        id: display.id,
        scaleFactor: display.scaleFactor,
        bounds: { ...display.bounds },
        workArea: { ...display.workArea },
      };
    } catch {
      return undefined;
    }
  },
  allDisplayBounds: () => {
    try {
      return screen.getAllDisplays().map((display) => ({ ...display.bounds }));
    } catch {
      return [];
    }
  },
};

/** What a passive capture needs to know about one view, without presenting the window. */
export interface ShellCaptureReadiness {
  /** Exact instance identity: this same view is an attached child of this window right now. */
  attached: boolean;
  /** Attached view and window both have non-zero laid-out bounds, so a raster has pixels. */
  laidOut: boolean;
  /** The view's current bounds when attached; undefined otherwise. */
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface ProjectWindowShellOptions {
  owner: WindowOwner;
  /** Validated registry title Main resolved for this owner. Never a renderer string. */
  title: string;
  /** Validated workspace-path label; disambiguates duplicate project names. */
  pathLabel?: string;
  icon?: string;
  bounds: { x?: number; y?: number; width: number; height: number };
  minWidth?: number;
  minHeight?: number;
  backgroundColor?: string;
  /** Explicit construction-time presentation. Default false: a shell never shows itself. */
  show?: boolean;
}

/** Inputs deciding how much horizontal width belongs to the browser pane. */
export interface BrowserWidthInput {
  surfaceWidth: number;
  terminalOnly: boolean;
  isSidebarOpen: boolean;
  docked: boolean;
  lentForCapture: boolean;
  sidebarWidth: number;
}

/**
 * Compute the width available to browser views inside a project window or docked slot.
 * Docked and capture-lent shells hide their own terminal sidebar so the browser takes the
 * full surface width, and legacy persisted `sidebarWidth` values never crash or underflow.
 */
export function computeAvailableBrowserWidth(input: BrowserWidthInput): number {
  if (input.terminalOnly) return 0;
  const width = Number.isFinite(input.surfaceWidth) ? Math.max(0, input.surfaceWidth) : 0;
  if (width === 0) return 0;
  if (!input.isSidebarOpen || input.docked || input.lentForCapture) return width;
  const rawSidebar = Number.isFinite(input.sidebarWidth) ? Math.max(0, input.sidebarWidth) : 0;
  const minBrowserWidth = Math.min(400, width);
  return Math.max(minBrowserWidth, width - rawSidebar);
}

/** Content rectangle available to tab views for a given sidebar/toolbar state. */
export interface ShellContentGeometry {
  width: number;
  height: number;
  toolbarHeight: number;
  availableWidth: number;
  availableHeight: number;
  sidebarActualWidth: number;
}

/** Rectangle in the docking window's content coordinates (device-independent pixels). */
export interface ShellDockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Window events a shell re-emits from whichever window currently presents it. */
type SurfaceEvent = 'resize' | 'restore' | 'show' | 'hide' | 'minimize' | 'focus' | 'blur';

/** A usable dock rectangle, rounded to whole pixels, or null when any part is not a finite non-negative size. */
export function normalizeDockRect(rect: ShellDockRect, limit?: { width: number; height: number }): ShellDockRect | null {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  if (rect.width < 0 || rect.height < 0) return null;
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (!limit) return { x, y, width, height };
  return { x, y, width: Math.max(0, Math.min(width, limit.width - x)), height: Math.max(0, Math.min(height, limit.height - y)) };
}

// Compiled asset paths already found on disk. Chrome-surface authorization resolves an asset on
// every renderer IPC — each keystroke typed into a terminal included — and a synchronous
// existsSync per message showed up as ~0.5s of main-thread time per 30s. A miss is not cached,
// so an asset that appears later (a compile during dev) is still picked up.
const compiledRendererAssets = new Map<string, string>();
// loadsExpectedPage verdicts per (asset, frame URL): the URL parse and two path resolutions ran
// on every chrome IPC as well. Cached only once the asset resolved to its compiled path, which
// never changes afterwards; chrome views load a handful of URLs, so the bound is never reached
// in practice and only guards against an unbounded set of navigated URLs.
const expectedPageVerdicts = new Map<string, boolean>();
const MAX_EXPECTED_PAGE_VERDICTS = 64;

/**
 * Resolve a renderer asset that may live beside the compiled output or in the
 * source tree during development.
 */
export function resolveRendererAsset(fileName: string): string {
  const known = compiledRendererAssets.get(fileName);
  if (known) return known;
  const compiled = path.join(__dirname, '..', '..', 'renderer', fileName);
  if (fs.existsSync(compiled)) {
    compiledRendererAssets.set(fileName, compiled);
    return compiled;
  }
  return path.join(process.cwd(), 'src', 'renderer', fileName);
}

export function resolvePreloadAsset(fileName: string): string {
  return path.join(__dirname, '..', '..', 'preload', fileName);
}

/**
 * What a shell needs from a window to host docked Web Hubs. A shell is the usual host, but the
 * Web Hub window is a plain window that hosts several projects' hubs at once, so the dock is
 * written against this surface instead of a concrete shell.
 */
export interface DockHost {
  readonly window: BrowserWindow;
  readonly guests: Set<ProjectWindowShell>;
  managerOverlayActive: boolean;
}

export class ProjectWindowShell {
  public readonly owner: WindowOwner;
  /**
   * Validated registry identity. Only `retitle` may change it, and only after Main has
   * renamed the durable record: a page title or a renderer message must never become
   * the project's name in the title bar.
   */
  private _title: string;
  public get title(): string {
    return this._title;
  }
  public readonly pathLabel?: string;
  public readonly window: BrowserWindow;
  public toolbarView: WebContentsView | null = null;
  public frameBackdropView: WebContentsView | null = null;
  public sidebarView: WebContentsView | null = null;
  /** Container of every chrome and tab view; lives in the own window or, docked, in the manager. */
  private readonly root: View | null;
  /** The shell whose window currently holds `root`, or null while it sits in this shell's own window. */
  private dockHost: DockHost | null = null;
  private dockRect: ShellDockRect | null = null;
  /** Last slot the manager gave this root; a capture lend reuses it so the page is measured at its docked size. */
  private lastDockRect: ShellDockRect | null = null;
  /** Answers which window shows this shell when it is dock-preferred (the manager), or undefined for a shell with its own window. */
  private dockLender: (() => ProjectWindowShell | undefined) | null = null;
  /** The root temporarily composited in the manager beneath its own views while a capture runs. */
  private lend: { host: ProjectWindowShell; refs: number; rect: ShellDockRect } | null = null;
  /** The lend an agent working in this parked shell keeps alive between its commands; see `holdForAgent`. */
  private agentPresence: { release: () => void; lend: object; timer: NodeJS.Timeout | undefined } | null = null;
  /** Shells docked into this one's window; released before this window can go away. */
  public readonly guests = new Set<ProjectWindowShell>();
  /** True while the shared manager is presenting an HTML dropdown/modal above docked Web Hubs. */
  public managerOverlayActive = false;
  private dockForwarders: Array<[SurfaceEvent, () => void]> = [];
  private readonly surfaceListeners: Record<SurfaceEvent, Set<() => void>> = {
    resize: new Set(), restore: new Set(), show: new Set(), hide: new Set(), minimize: new Set(), focus: new Set(), blur: new Set(),
  };
  private readonly chromeViewCreatedListeners = new Set<(role: ChromeSurface, view: WebContentsView) => void>();
  private lastGeometry: ShellContentGeometry | null = null;

  /**
   * Sidebar presentation state belongs to the shell: it is what the chrome
   * geometry is derived from. The tab authority writes it when the user (or a
   * persisted preference) changes it, and never reads another window's copy.
   */
  public isSidebarOpen: boolean;
  public sidebarWidth: number;
  private chromeDisposed = false;
  /** One attempt at a time: two closes of one window would fight over a single authorization. */
  private activeCloseAttempt: ActiveCloseAttempt | null = null;
  private closeAttemptCounter = 0;
  private readonly closeRequestListeners = new Set<ShellCloseRequestListener>();
  private readonly closedListeners = new Set<() => void>();
  private closedNotified = false;
  /**
   * Chrome contents this shell disposed, recorded by `disposeChrome()` before it forgets the
   * views. The shell's own `closed` listener disposes the chrome before a close attempt audits
   * it, so this is what keeps the audit able to answer for every surface it owned.
   */
  private readonly disposedChrome: Array<{ role: string; contents: Electron.WebContents }> = [];
  private readonly native: ShellNativeSeam;
  private displayInfo: ShellDisplayInfo | undefined;
  private displaySignature = '';
  private readonly displayChangeListeners = new Set<(info: ShellDisplayInfo | undefined) => void>();
  private readonly handleDisplayCandidate = (): void => { this.refreshDisplayInfo(); };

  constructor(
    options: ProjectWindowShellOptions,
    sidebar?: { isOpen: boolean; width: number },
    native: ShellNativeSeam = defaultShellNativeSeam,
  ) {
    this.owner = options.owner;
    this._title = options.title;
    this.pathLabel = options.pathLabel;
    this.native = native;
    // The Terminal Manager is a terminals-only surface: its sidebar is the whole window and
    // never closes, so it is born open whatever the persisted state said.
    this.isSidebarOpen = this.isTerminalOnly() || (sidebar?.isOpen ?? false);
    this.sidebarWidth = sidebar?.width ?? 380;

    this.window = native.createWindow({
      title: options.title,
      icon: options.icon,
      x: options.bounds.x,
      y: options.bounds.y,
      width: options.bounds.width,
      height: options.bounds.height,
      minWidth: options.minWidth ?? 700,
      minHeight: options.minHeight ?? 500,
      backgroundColor: options.backgroundColor ?? '#080c14',
      autoHideMenuBar: true,
      show: options.show ?? false,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: true,
      },
    });
    // A page title is not project identity. Electron would otherwise follow the
    // window's own document title, and a renamed window would mislabel the
    // project the manager routed this shell for.
    this.window.on('page-title-updated', (event: Electron.Event) => { event.preventDefault(); });
    // Display placement is shell-local: only this window's move/resize can
    // change which display it occupies, and only its listeners hear about it.
    this.window.on('move', this.handleDisplayCandidate);
    this.window.on('resize', this.handleDisplayCandidate);
    this.window.on('maximize', this.handleDisplayCandidate);
    this.window.on('unmaximize', this.handleDisplayCandidate);
    this.window.on('restore', this.handleDisplayCandidate);
    // The platform asking to close is not an instruction to obey: the shell refuses the
    // native close synchronously and lets the close coordinator decide (see the call order
    // in the module header). Nothing is torn down here.
    this.window.on('close', (event: Electron.Event) => { this.handleNativeClose(event); });
    // Native closure does not prove child chrome disposal, so the shell tears its own chrome
    // down first and then reports the closure to its listeners.
    this.window.on('closed', () => {
      // A window that vanishes without a close request (destroy) still hands its guests back.
      this.releaseGuests();
      if (this.dockHost) this.leaveDockHost(this.dockHost);
      this.disposeChrome();
      this.notifyClosed();
    });
    this.refreshDisplayInfo();
    this.stripMenuBar();

    // Every chrome and tab view hangs off one root view, so the whole Web Hub can move into the
    // Terminal Manager's window (and back) without a single page being reloaded.
    this.root = native.createRootView?.() ?? null;
    if (this.root) {
      this.window.contentView.addChildView(this.root);
      this.syncRootToWindow();
    }
    this.window.on('resize', () => { this.syncRootToWindow(); if (!this.dockHost) this.emitSurfaceEvent('resize'); });
    this.window.on('maximize', () => { this.syncRootToWindow(); if (!this.dockHost) this.emitSurfaceEvent('resize'); });
    this.window.on('unmaximize', () => { this.syncRootToWindow(); if (!this.dockHost) this.emitSurfaceEvent('resize'); });
    this.window.on('restore', () => { this.syncRootToWindow(); if (!this.dockHost) this.emitSurfaceEvent('restore'); });
    this.window.on('show', () => { if (!this.dockHost) this.emitSurfaceEvent('show'); });
    this.window.on('hide', () => { if (!this.dockHost) this.emitSurfaceEvent('hide'); });
    this.window.on('minimize', () => { if (!this.dockHost) this.emitSurfaceEvent('minimize'); });
    this.window.on('focus', () => { if (!this.dockHost) this.emitSurfaceEvent('focus'); });
    this.window.on('blur', () => { if (!this.dockHost) this.emitSurfaceEvent('blur'); });

    // Terminal Manager has no browser tabs or address bar; project windows create only the
    // toolbar eagerly and lazy-create frameBackdrop/sidebar views only when shown.
    if (!this.isTerminalOnly()) {
      this.createToolbarView();
    }
    if (this.isSidebarOpen) {
      this.ensureSidebarView();
    }
  }

  /**
   * Retire the native `electron::MenuBar` this window was born with.
   *
   * Crash class this closes (three identical minidumps, `electron.exe+0xe22b52`,
   * `views::FocusManager::SetFocusedViewWithReason` CHECK `view && ContainsView(view)`):
   * `RootView::HandleKeyEvent` records `last_focused_view_tracker_` on every Alt release
   * while a menubar exists — autoHideMenuBar does NOT exempt it, Alt is precisely how the
   * hidden strip is raised — and `ViewTracker` only clears that pointer when the tracked
   * view is DESTROYED, never when it is detached. This shell reparents tab
   * WebContentsViews for capture-lift, tab-switch detaches, resurface, and split panes, so
   * the tracker can hold a view that no longer lives under the RootView; the next
   * `MenuBar::RestoreFocus` caller (AcceleratorPressed / OnDidChangeFocus /
   * OnBeforeExecuteCommand) feeds it to `SetFocusedViewWithReason` and the process dies.
   *
   * `setMenu(null)` resets `menu_bar_` (all three callers die with it) and unregisters the
   * window's accelerators; the chord set the menu owned is replayed on `before-input-event`
   * by `dispatchApplicationMenuShortcut` in app-menu.ts. macOS keeps its global NSMenu —
   * it never instantiates `views::MenuBar` — so this is a no-op off win32/linux surfaces.
   * Called again by `installApplicationMenu` after `Menu.setApplicationMenu` re-applies a
   * menubar to every live window. Doubles may omit `setMenu`; `?.` keeps them working.
   */
  public stripMenuBar(): void {
    if (process.platform === 'darwin') return;
    if (this.window.isDestroyed()) return;
    this.window.setMenu?.(null);
  }

  /**
   * Re-label the window after Main renamed the project's durable record (the capsule
   * store). The record changed first — this only mirrors it into the title bar and the
   * chrome identity projections — so the renderer-facing name still cannot be authored
   * by a page or a renderer message.
   */
  public retitle(title: string): void {
    if (typeof title !== 'string' || !title.trim()) return;
    const next = title.trim();
    if (next === this._title) return;
    this._title = next;
    if (!this.window.isDestroyed()) {
      this.window.setTitle(next);
    }
  }

  /**
   * Report a chrome renderer's liveness against the surface that owns it. Deliberately not a
   * teardown guard: it decides nothing and changes no behaviour, it only makes the fact
   * visible, because a hung chrome renderer must not be indistinguishable from a hung caller.
   */
  private watchChromeLiveness(role: ChromeSurface, view: WebContentsView | null): void {
    const contents = this.contentsOf(view);
    if (!contents) return;
    try {
      contents.on('unresponsive', () => {
        console.warn(`[project-window-shell] ${role} renderer stopped answering (unresponsive)`);
      });
      contents.on('responsive', () => {
        console.warn(`[project-window-shell] ${role} renderer answering again`);
      });
    } catch (err) {
      console.warn('[project-window-shell] Failed to watch chrome liveness:', err);
    }
  }

  public onChromeViewCreated(listener: (role: ChromeSurface, view: WebContentsView) => void): () => void {
    this.chromeViewCreatedListeners.add(listener);
    return () => {
      this.chromeViewCreatedListeners.delete(listener);
    };
  }

  private emitChromeViewCreated(role: ChromeSurface, view: WebContentsView): void {
    this.watchChromeLiveness(role, view);
    for (const listener of [...this.chromeViewCreatedListeners]) {
      try {
        listener(role, view);
      } catch (err) {
        console.error(`[project-window-shell] ${role} creation listener failed:`, err);
      }
    }
  }

  private createToolbarView(): void {
    try {
      this.toolbarView = this.native.createView({
        webPreferences: {
          preload: resolvePreloadAsset('toolbar-preload.js'),
          contextIsolation: true,
          sandbox: false,
          nodeIntegration: false,
          backgroundThrottling: true,
        },
      });
      this.toolbarView.setBackgroundColor('#00000000');
      this.surface.addChildView(this.toolbarView);
      this.toolbarView.webContents.loadFile(resolveRendererAsset('toolbar.html'));
      this.emitChromeViewCreated('toolbar', this.toolbarView);
    } catch (err) {
      console.error('[project-window-shell] Failed to initialize toolbarView:', err);
      this.toolbarView = null;
    }
  }

  public ensureFrameBackdropView(): WebContentsView | null {
    if (this.chromeDisposed || this.isWindowGone() || this.isTerminalOnly()) return null;
    if (this.frameBackdropView) {
      const existing = this.contentsOf(this.frameBackdropView);
      if (!existing || !this.isContentsDestroyed(existing)) {
        return this.frameBackdropView;
      }
      this.frameBackdropView = null;
    }
    try {
      const view = this.native.createView({
        webPreferences: {
          preload: resolvePreloadAsset('frame-backdrop-preload.js'),
          contextIsolation: true,
          sandbox: false,
          nodeIntegration: false,
          backgroundThrottling: true,
        },
      });
      view.setBackgroundColor('#060910');
      this.surface.addChildView(view, 0);
      if (this.lastGeometry) {
        view.setBounds({
          x: 0,
          y: this.lastGeometry.toolbarHeight,
          width: this.lastGeometry.availableWidth,
          height: this.lastGeometry.availableHeight,
        });
      }
      view.webContents.loadFile(resolveRendererAsset('frame-backdrop.html'));
      this.frameBackdropView = view;
      this.emitChromeViewCreated('frameBackdrop', view);
      return view;
    } catch (err) {
      console.error('[project-window-shell] Failed to initialize frameBackdropView:', err);
      this.frameBackdropView = null;
      return null;
    }
  }

  public disposeFrameBackdropView(): void {
    const view = this.frameBackdropView;
    if (!view) return;
    this.frameBackdropView = null;
    this.disposeChromeView('frameBackdrop', view);
  }

  public ensureSidebarView(): WebContentsView | null {
    if (this.chromeDisposed || this.isWindowGone()) return null;
    if (this.sidebarView) {
      const existing = this.contentsOf(this.sidebarView);
      if (!existing || !this.isContentsDestroyed(existing)) {
        return this.sidebarView;
      }
      this.sidebarView = null;
    }
    try {
      const view = this.native.createView({
        webPreferences: {
          preload: resolvePreloadAsset('standalone-preload.js'),
          contextIsolation: true,
          sandbox: false,
          nodeIntegration: false,
          backgroundThrottling: true,
        },
      });
      view.setBackgroundColor(this.isTerminalOnly() ? '#00000000' : '#060a11');
      this.surface.addChildView(view);
      if (this.toolbarView && !this.isTerminalOnly()) {
        try {
          // Keep toolbar overlays stacked above sidebar chrome when sidebar is lazy-created.
          this.surface.removeChildView(this.toolbarView);
          this.surface.addChildView(this.toolbarView);
        } catch {}
      }
      if (this.lastGeometry && this.lastGeometry.sidebarActualWidth > 0) {
        view.setBounds({
          x: this.lastGeometry.availableWidth,
          y: 0,
          width: this.lastGeometry.sidebarActualWidth,
          height: this.lastGeometry.height,
        });
      }
      view.webContents.loadFile(resolveRendererAsset('standalone.html'));
      this.sidebarView = view;
      this.emitChromeViewCreated('sidebar', view);
      return view;
    } catch (err) {
      console.error('[project-window-shell] Failed to initialize sidebarView:', err);
      this.sidebarView = null;
      return null;
    }
  }

  public disposeSidebarView(): void {
    if (this.isTerminalOnly()) return;
    const view = this.sidebarView;
    if (!view) return;
    this.sidebarView = null;
    this.disposeChromeView('sidebar', view);
  }

  /** Toolbar height for the current bookmark-bar state; the authority owns bookmarks. */
  public getToolbarHeight(hasBookmarks: boolean, bookmarkBarVisible: boolean): number {
    return bookmarkBarVisible && hasBookmarks ? TOOLBAR_HEIGHT_WITH_BOOKMARKS : TOOLBAR_HEIGHT_COMPACT;
  }

  /** The display this shell's window currently occupies, or undefined when unknown. */
  public getDisplayInfo(): ShellDisplayInfo | undefined {
    return this.displayInfo;
  }

  /**
   * Per-shell display events. Fires only when the display identity, its scale
   * factor or its geometry actually changed, so a move inside one monitor stays
   * silent. Main calls `refreshDisplayInfo()` after a global display-metrics
   * change; a shell's own listeners never hear another shell's window.
   */
  public onDisplayChange(listener: (info: ShellDisplayInfo | undefined) => void): () => void {
    this.displayChangeListeners.add(listener);
    return () => { this.displayChangeListeners.delete(listener); };
  }

  /** Re-read the current display. Never presents the window; a hidden shell has one too. */
  public refreshDisplayInfo(): void {
    if (this.window.isDestroyed()) return;
    let next: ShellDisplayInfo | undefined;
    try {
      next = this.native.displayForBounds(this.window.getBounds());
    } catch {
      next = undefined;
    }
    const signature = next
      ? `${next.id}:${next.scaleFactor}:${next.workArea.x},${next.workArea.y},${next.workArea.width},${next.workArea.height}`
      : '';
    if (signature === this.displaySignature && Boolean(next) === Boolean(this.displayInfo)) return;
    this.displaySignature = signature;
    this.displayInfo = next;
    for (const listener of [...this.displayChangeListeners]) {
      try {
        listener(next);
      } catch (err) {
        console.error('[project-window-shell] display change listener failed:', err);
      }
    }
  }

  /**
   * True once this shell's window is gone. Every measurement on a destroyed native window
   * raises, so the fact is probed once here instead of being caught at each call site, and a
   * probe that cannot even be asked counts as gone.
   */
  private isWindowGone(): boolean {
    try {
      return this.window.isDestroyed();
    } catch {
      return true;
    }
  }

  /**
   * The shared Terminal Manager (the `unassigned` owner) shows terminals only: no toolbar, no
   * tab strip, no page area. Browser pages live in the project windows.
   */
  public isTerminalOnly(): boolean {
    return this.owner.kind === 'unassigned';
  }

  /**
   * A view's contents while that view can still be inspected. A view whose native object is
   * gone raises on the property read itself, so `undefined` answers "this surface cannot be
   * asked anything" rather than aborting a teardown step that was only reporting on it.
   */
  private contentsOf(view: WebContentsView | null | undefined): Electron.WebContents | undefined {
    if (!view) return undefined;
    try {
      return view.webContents ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Facts a passive capture needs, resolved without presenting anything: the
   * exact view instance must still be attached to this window and have laid-out
   * bounds. A hidden window answers this truthfully, which is what lets capture
   * run in the background instead of showing the project to raster it.
   */
  public captureReadinessFor(view: WebContentsView | null | undefined): ShellCaptureReadiness {
    // The view is checked first so the bounds read below is narrowed to a real view; the
    // contents probe then answers whether that view's native surface can still be inspected.
    if (!view) return { attached: false, laidOut: false };
    const contents = this.contentsOf(view);
    if (!contents || this.isContentsDestroyed(contents) || this.isWindowGone()) {
      return { attached: false, laidOut: false };
    }
    const children = this.surface?.children;
    if (!Array.isArray(children) || !children.includes(view)) return { attached: false, laidOut: false };

    const viewBounds = typeof view.getBounds === 'function' ? view.getBounds() : undefined;
    const contentBounds = this.getSurfaceSize();
    return {
      attached: true,
      laidOut: Boolean(viewBounds && viewBounds.width > 0 && viewBounds.height > 0 && contentBounds.width > 0 && contentBounds.height > 0),
      bounds: viewBounds,
    };
  }

  /**
   * Content rectangle available to the window's tab views, or undefined once this shell's
   * window is gone. A destroyed window cannot be measured at all, so its geometry is reported
   * as absent instead of raised: a teardown step that reads layout while the app is exiting
   * must not be the thing that aborts the steps after it. Only destruction answers this way —
   * a live window whose measurement genuinely fails still raises.
   */
  /** Effective horizontal browser pane width for the shell's current presentation state. */
  public getAvailableBrowserWidth(surfaceWidth?: number): number {
    const width = typeof surfaceWidth === 'number' ? surfaceWidth : this.getSurfaceSize().width;
    return computeAvailableBrowserWidth({
      surfaceWidth: width,
      terminalOnly: this.isTerminalOnly(),
      isSidebarOpen: this.isSidebarOpen,
      docked: this.docked,
      lentForCapture: this.lentForCapture,
      sidebarWidth: this.sidebarWidth,
    });
  }

  public getContentGeometry(toolbarHeight: number): ShellContentGeometry | undefined {
    if (this.isWindowGone()) return undefined;
    const { width, height } = this.getSurfaceSize();
    if (this.isTerminalOnly()) {
      return { width, height, toolbarHeight: 0, availableWidth: 0, availableHeight: 0, sidebarActualWidth: width };
    }
    const availableWidth = this.getAvailableBrowserWidth(width);
    return {
      width,
      height,
      toolbarHeight,
      availableWidth,
      availableHeight: Math.max(0, height - toolbarHeight),
      sidebarActualWidth: width - availableWidth,
    };
  }

  private frameBackdropVisible = false;

  public setFrameBackdropVisible(visible: boolean): void {
    if (this.chromeDisposed || this.isWindowGone() || this.isTerminalOnly()) return;
    if (visible) {
      if (!this.frameBackdropView) {
        this.ensureFrameBackdropView();
      }
      this.frameBackdropVisible = true;
      this.frameBackdropView?.setVisible?.(true);
      return;
    }
    this.frameBackdropVisible = false;
    if (this.frameBackdropView) {
      this.frameBackdropView.setVisible?.(false);
      this.disposeFrameBackdropView();
    }
  }

  /**
   * Apply chrome bounds for the current geometry. Tab view bounds stay with the
   * tab authority, which owns the tab records.
   */
  public applyChromeBounds(geometry: ShellContentGeometry, toolbarOverlay: { active: boolean; extraHeight: number }): void {
    // The chrome this repositions is this shell's own, so the shell can answer when it is
    // gone: after `disposeChrome()` these views are destroyed, and a destroyed window takes
    // its children with it. Neither state may reach a native `setBounds` — a layout pass that
    // arrives after disposal is reporting on nothing, not failing.
    if (this.chromeDisposed || this.isWindowGone()) return;
    this.lastGeometry = geometry;
    if (this.frameBackdropView) {
      this.frameBackdropView.setBounds({
        x: 0,
        y: geometry.toolbarHeight,
        width: geometry.availableWidth,
        height: geometry.availableHeight,
      });
    }

    if (this.toolbarView) {
      if (toolbarOverlay.active && !this.isTerminalOnly()) {
        const overlayHeight = toolbarOverlay.extraHeight > 0
          ? Math.min(geometry.height, geometry.toolbarHeight + toolbarOverlay.extraHeight)
          : geometry.height;
        this.toolbarView.setBounds({ x: 0, y: 0, width: geometry.availableWidth, height: overlayHeight });
      } else {
        this.toolbarView.setBounds({ x: 0, y: 0, width: geometry.availableWidth, height: geometry.toolbarHeight });
      }
    }

    const wantSidebarAlive = this.isTerminalOnly()
      || (this.isSidebarOpen && !this.docked && (this.lentForCapture ? Boolean(this.sidebarView) : geometry.sidebarActualWidth > 0));
    if (wantSidebarAlive && !this.sidebarView) {
      this.ensureSidebarView();
    } else if (!wantSidebarAlive && this.sidebarView) {
      this.disposeSidebarView();
    }

    if (this.sidebarView) {
      const sidebarVisible = this.isSidebarOpen && !this.docked && !this.lentForCapture && geometry.sidebarActualWidth > 0;
      if (sidebarVisible) {
        this.sidebarView.setBounds({ x: geometry.availableWidth, y: 0, width: geometry.sidebarActualWidth, height: geometry.height });
        this.sidebarView.setVisible?.(true);
      } else {
        this.sidebarView.setBounds({ x: geometry.width, y: 0, width: 0, height: 0 });
        this.sidebarView.setVisible?.(false);
      }
    }
  }

  /**
   * Which chrome surface a webContents presents, or undefined when this shell
   * owns neither. Ownership is not enough on its own: a chrome view that has
   * been navigated to some other page keeps its preload, so the frame must still
   * be showing the page this shell loaded.
   */
  public chromeSurfaceFor(webContentsId: number): ChromeSurface | undefined {
    if (this.loadsExpectedPage(this.toolbarView, 'toolbar.html', webContentsId)) return 'toolbar';
    if (this.loadsExpectedPage(this.frameBackdropView, 'frame-backdrop.html', webContentsId)) return 'frameBackdrop';
    if (this.loadsExpectedPage(this.sidebarView, 'standalone.html', webContentsId)) return 'sidebar';
    return undefined;
  }

  /** True when this webContents is the given view and still shows the page that view loaded. */
  private loadsExpectedPage(view: WebContentsView | null, fileName: string, webContentsId: number): boolean {
    const contents = this.contentsOf(view);
    if (!contents || contents.id !== webContentsId || this.isContentsDestroyed(contents)) return false;
    const frameUrl = contents.mainFrame?.url || contents.getURL();
    if (!frameUrl.startsWith('file:')) return false;
    const key = `${fileName}\n${frameUrl}`;
    const cached = expectedPageVerdicts.get(key);
    if (cached !== undefined) return cached;
    let verdict = false;
    try {
      const loaded = path.resolve(fileURLToPath(frameUrl));
      const expected = path.resolve(resolveRendererAsset(fileName));
      verdict = process.platform === 'win32' ? loaded.toLowerCase() === expected.toLowerCase() : loaded === expected;
    } catch {
      verdict = false;
    }
    if (compiledRendererAssets.has(fileName)) {
      if (expectedPageVerdicts.size >= MAX_EXPECTED_PAGE_VERDICTS) expectedPageVerdicts.clear();
      expectedPageVerdicts.set(key, verdict);
    }
    return verdict;
  }

  public ownsChromeWebContents(webContentsId: number): boolean {
    return this.chromeSurfaceFor(webContentsId) !== undefined;
  }

  public onResize(listener: () => void): void {
    this.surfaceListeners.resize.add(listener);
  }

  public onRestore(listener: () => void): void {
    this.surfaceListeners.restore.add(listener);
  }

  public onShow(listener: () => void): void {
    this.surfaceListeners.show.add(listener);
  }

  public onHide(listener: () => void): void {
    this.surfaceListeners.hide.add(listener);
  }

  public onMinimize(listener: () => void): void {
    this.surfaceListeners.minimize.add(listener);
  }

  public isHostSurfaceVisible(): boolean {
    if (this.chromeDisposed || this.isWindowGone()) return false;
    const hostWindow = this.dockHost && !this.dockHost.window.isDestroyed() ? this.dockHost.window : this.window;
    try {
      if (typeof hostWindow.isMinimized === 'function' && hostWindow.isMinimized()) return false;
      if (typeof hostWindow.isVisible === 'function') return hostWindow.isVisible();
    } catch {
      return false;
    }
    return true;
  }

  public onFocus(listener: () => void): void {
    this.surfaceListeners.focus.add(listener);
  }

  public onBlur(listener: () => void): void {
    this.surfaceListeners.blur.add(listener);
  }

  private emitSurfaceEvent(name: SurfaceEvent): void {
    for (const listener of [...this.surfaceListeners[name]]) {
      try {
        listener();
      } catch (err) {
        console.error(`[project-window-shell] ${name} listener failed:`, err);
      }
    }
  }

  /** The view every chrome and tab view of this shell is a child of. */
  public get surface(): View {
    return this.root ?? this.window.contentView;
  }

  /** True while the Web Hub is shown inside the Terminal Manager's window. */
  public get docked(): boolean {
    return this.dockHost !== null;
  }

  /**
   * Whether a person can currently see this shell's pages: docked in a manager window that is shown
   * or in its own shown window. A root lent beneath the manager for a capture or an agent is hidden
   * from the user, so it does not make the shell shown. A minimized window counts as shown (the same
   * rule Chromium's discarder uses), but a window parked entirely outside every connected display does
   * not — nobody can see it there, so its pages idle like a hidden shell's.
   */
  public get shownToUser(): boolean {
    if (this.isWindowGone()) return false;
    const win = this.dockHost && !this.dockHost.window.isDestroyed() ? this.dockHost.window : this.window;
    if (win.isMinimized()) return true; // checked first: a minimized window also reports not-visible
    if (!win.isVisible()) return false;
    const displays = this.native.allDisplayBounds?.() ?? [];
    if (displays.length === 0) return true; // layout unreadable: fail toward shown, never idle a visible page
    const bounds = win.getBounds();
    return displays.some((display) =>
      bounds.x < display.x + display.width && bounds.x + bounds.width > display.x
      && bounds.y < display.y + display.height && bounds.y + bounds.height > display.y
    );
  }

  /**
   * The window a person sees this shell's pages in: the Terminal Manager while docked in it,
   * the shell's own window otherwise. Visibility, focus, dialogs and menus belong to it.
   */
  public get presentingWindow(): BrowserWindow {
    const host = this.dockHost ?? this.lend?.host ?? null;
    return host && !host.window.isDestroyed() ? host.window : this.window;
  }

  /** Declares which shell is the dock host for this one when the person prefers it docked; null for a shell with its own window. */
  public setDockLender(lender: (() => ProjectWindowShell | undefined) | null): void {
    this.dockLender = lender;
  }

  /** The live manager shell this dock-preferred shell is shown in, or null. Never this shell's own window. */
  private lenderHost(): ProjectWindowShell | null {
    const host = this.dockLender?.();
    return host && host !== this && !host.window.isDestroyed() ? host : null;
  }

  /**
   * The window whose visibility decides whether this shell's pages can be rasterized. A
   * dock-preferred shell is presented by the manager (a capture lends it the root on demand),
   * never by its own hidden window; every other shell answers with `presentingWindow`.
   */
  public get capturePresentingWindow(): BrowserWindow {
    if (this.dockHost || this.lend) return this.presentingWindow;
    return this.lenderHost()?.window ?? this.window;
  }

  /**
   * Keep this shell's root composited for a capture while the manager shows something else. A
   * docked shell is already composited; a parked dock-preferred shell is attached beneath every
   * manager view (invisible, sized to the last dock slot) until the last holder releases.
   * Returns null when no visible manager can present it, so the caller keeps its old behaviour.
   * Refcounted; a user docking the shell meanwhile wins and the release becomes a no-op.
   */
  public holdForCapture(): (() => void) | null {
    if (!this.root || this.chromeDisposed || this.isWindowGone()) return null;
    if (this.dockHost) return () => {};
    if (this.lend) {
      const lend = this.lend;
      lend.refs++;
      return this.lendReleaser(lend);
    }
    const host = this.lenderHost();
    if (!host || !host.window.isVisible() || host.window.isMinimized()) return null;
    const size = host.window.getContentBounds();
    const rect = normalizeDockRect(this.lastDockRect ?? { x: 0, y: 0, width: size.width, height: size.height }, size)
      ?? { x: 0, y: 0, width: Math.max(1, size.width), height: Math.max(1, size.height) };
    try {
      this.window.contentView.removeChildView(this.root);
      host.window.contentView.addChildView(this.root, 0);
    } catch (err) {
      console.error('[project-window-shell] capture lend failed:', err);
      try { this.window.contentView.addChildView(this.root); } catch {}
      this.syncRootToWindow();
      return null;
    }
    const lend = { host, refs: 1, rect };
    this.lend = lend;
    host.guests.add(this);
    this.sidebarView?.setVisible?.(false);
    this.root.setBounds(rect);
    this.emitSurfaceEvent('resize');
    this.emitSurfaceEvent('show');
    return this.lendReleaser(lend);
  }

  /** Whether a capture lend is currently keeping this root in the manager. */
  public get lentForCapture(): boolean {
    return this.lend !== null;
  }

  /**
   * Keep a parked dock-preferred shell composited while an agent works in it. Without it the page
   * sits in its own hidden window between captures: the document reports itself hidden, animation
   * frames and CSS transitions stall, and QA reads a frozen page. Every call renews the hold; it is
   * released `lingerMs` after the last one. A docked shell needs nothing; a dock or a closing
   * manager that ends the lend is noticed on the next call, which lends again when it can.
   * Returns whether the shell is composited for the agent.
   */
  public holdForAgent(lingerMs: number): boolean {
    if (this.dockHost) {
      this.dropAgentPresence();
      return true;
    }
    if (this.agentPresence && this.agentPresence.lend !== this.lend) this.dropAgentPresence();
    if (!this.agentPresence) {
      const release = this.holdForCapture();
      if (!release || !this.lend) return false;
      this.agentPresence = { release, lend: this.lend, timer: undefined };
    }
    const presence = this.agentPresence;
    clearTimeout(presence.timer);
    presence.timer = setTimeout(() => {
      if (this.agentPresence === presence) this.dropAgentPresence();
    }, lingerMs);
    presence.timer.unref?.();
    return true;
  }

  private dropAgentPresence(): void {
    const presence = this.agentPresence;
    if (!presence) return;
    this.agentPresence = null;
    clearTimeout(presence.timer);
    presence.release();
  }

  private lendReleaser(lend: { refs: number }): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // A lend that already ended (the shell was docked, or the manager went away) owns nothing.
      if (this.lend !== lend) return;
      if (--lend.refs <= 0) this.endLend(true);
    };
  }

  /** Put a lent root back in the own window. `notify` is false when the caller is about to move it again. */
  private endLend(notify: boolean): void {
    const lend = this.lend;
    if (!lend) return;
    this.lend = null;
    lend.host.guests.delete(this);
    if (!lend.host.isWindowGone() && this.root) {
      try { lend.host.window.contentView.removeChildView(this.root); } catch {}
    }
    if (!this.isWindowGone() && this.root) {
      try { this.window.contentView.addChildView(this.root); } catch (err) { console.error('[project-window-shell] lend return failed:', err); }
      this.syncRootToWindow();
      const geom = this.getContentGeometry(0);
      const canShowSidebar = this.isSidebarOpen && (geom ? geom.sidebarActualWidth > 0 : true);
      this.sidebarView?.setVisible?.(canShowSidebar);
    }
    if (notify) {
      this.emitSurfaceEvent('resize');
      this.emitSurfaceEvent(this.isHostSurfaceVisible() ? 'show' : 'hide');
    }
  }

  /** Size the page area is laid out against: the dock slot while docked, else the window's content box. */
  public getSurfaceSize(): { width: number; height: number } {
    const slot = this.dockRect ?? this.lend?.rect;
    if (slot) return { width: slot.width, height: slot.height };
    const { width, height } = this.window.getContentBounds();
    return { width, height };
  }

  /** Keep the root filling the own window; a docked or minimized (zero-sized) window is left alone. */
  private syncRootToWindow(): void {
    if (!this.root || this.dockHost || this.lend || this.isWindowGone()) return;
    const { width, height } = this.window.getContentBounds();
    if (width > 0 && height > 0) this.root.setBounds({ x: 0, y: 0, width, height });
  }

  /**
   * Show this shell's Web Hub inside `host`'s window at `rect` (host content coordinates).
   * Moves the root view between windows: no tab view is recreated, so no page reloads.
   * Calling it again while docked only moves and resizes the slot.
   */
  public dockInto(host: DockHost, rect: ShellDockRect): boolean {
    if (!this.root || host.window === this.window || this.chromeDisposed || this.isWindowGone() || host.window.isDestroyed()) return false;
    const hostSize = host.window.getContentBounds();
    const bounds = normalizeDockRect(rect, { width: hostSize.width, height: hostSize.height });
    if (!bounds) return false;
    // A dock the person asked for beats a capture lend: the root returns to its own window first, so the move below starts from a known parent.
    this.endLend(false);
    const moved = this.dockHost !== host;
    if (moved) {
      this.undock();
      try {
        this.window.contentView.removeChildView(this.root);
        host.window.contentView.addChildView(this.root);
      } catch (err) {
        console.error('[project-window-shell] dock failed:', err);
        try { this.window.contentView.addChildView(this.root); } catch {}
        this.syncRootToWindow();
        return false;
      }
      this.dockHost = host;
      host.guests.add(this);
      host.managerOverlayActive = false;
      this.disposeSidebarView();
      for (const name of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur'] as const) {
        const forward = (): void => this.emitSurfaceEvent(name);
        (host.window as NodeJS.EventEmitter).on(name, forward);
        this.dockForwarders.push([name, forward]);
      }
    }
    this.dockRect = bounds;
    this.lastDockRect = bounds;
    this.root.setBounds(bounds);
    this.emitSurfaceEvent('resize');
    // A view reparented into another window may not be composited yet: present it again.
    if (moved) this.emitSurfaceEvent('show');
    return true;
  }

  /** Return the Web Hub to this shell's own window (hidden or not is the caller's decision). */
  public undock(): void {
    const host = this.dockHost;
    if (!host) return;
    this.leaveDockHost(host);
    if (!this.isWindowGone() && this.root) {
      try { this.window.contentView.addChildView(this.root); } catch (err) { console.error('[project-window-shell] undock failed:', err); }
      this.syncRootToWindow();
      const geom = this.getContentGeometry(0);
      const canShowSidebar = this.isSidebarOpen && (geom ? geom.sidebarActualWidth > 0 : true);
      if (canShowSidebar && !this.sidebarView && this.isHostSurfaceVisible()) {
        this.ensureSidebarView();
      } else if (!canShowSidebar) {
        this.disposeSidebarView();
      }
      this.sidebarView?.setVisible?.(canShowSidebar);
    }
    this.emitSurfaceEvent('resize');
    this.emitSurfaceEvent(this.isHostSurfaceVisible() ? 'show' : 'hide');
  }

  /**
   * Toggle whether the manager's own HTML surface sits above docked Web Hubs so a
   * dropdown/context-menu/modal can float over the Chromium viewport without undocking.
   */
  public setManagerOverlayActive(active: boolean): void {
    const next = Boolean(active);
    if (next === this.managerOverlayActive) return;
    this.managerOverlayActive = next;
    this.syncGuestZOrder();
  }

  private syncGuestZOrder(): void {
    if (this.isWindowGone()) return;
    if (this.managerOverlayActive) {
      if (this.root) {
        try { this.window.contentView.addChildView(this.root); } catch {}
      }
      return;
    }
    for (const guest of this.guests) {
      if (guest.docked && guest.root) {
        try { this.window.contentView.addChildView(guest.root); } catch {}
      }
    }
  }

  /** Forget the dock host and take the root out of its window; the root is left parentless. */
  private leaveDockHost(host: DockHost): void {
    for (const [name, forward] of this.dockForwarders.splice(0)) {
      try { (host.window as NodeJS.EventEmitter).removeListener(name, forward); } catch {}
    }
    host.guests.delete(this);
    if (!host.window.isDestroyed() && this.root) {
      try { host.window.contentView.removeChildView(this.root); } catch {}
    }
    this.dockHost = null;
    this.dockRect = null;
  }

  private releasedGuests: Array<[ProjectWindowShell, ShellDockRect]> = [];

  /** Hand every docked guest back to its own window: this window is about to go away. */
  private releaseGuests(): void {
    this.releasedGuests = [];
    for (const guest of [...this.guests]) {
      if (guest.dockRect) this.releasedGuests.push([guest, guest.dockRect]);
      guest.endLend(true);
      guest.undock();
    }
  }

  /** A close that did not happen: put the guests released for it back where they were. */
  private restoreReleasedGuests(): void {
    const released = this.releasedGuests;
    this.releasedGuests = [];
    if (this.window.isDestroyed()) return;
    for (const [guest, rect] of released) guest.dockInto(this, rect);
  }

  /**
   * Close requests the shell refused to perform on its own. The listener runs after the
   * native close was already prevented, so policy starts from a shell that is fully intact.
   */
  public onCloseRequest(listener: ShellCloseRequestListener): () => void {
    this.closeRequestListeners.add(listener);
    return () => { this.closeRequestListeners.delete(listener); };
  }

  /**
   * Fires once, after the platform destroyed this shell's window — the only proof the shell
   * is gone, and therefore the moment routing may be unregistered. A listener added after
   * the closure never runs.
   */
  public onClosed(listener: () => void): () => void {
    if (this.closedNotified) return () => {};
    this.closedListeners.add(listener);
    return () => { this.closedListeners.delete(listener); };
  }

  /**
   * Mint one close attempt, exact-instance observers first: the window's `closed` and every
   * content this shell owns. The attempt owns a single-use authorization, so a native close
   * is admitted only when the coordinator armed it for exactly this attempt.
   */
  public beginCloseAttempt(): ShellCloseAttempt {
    if (this.activeCloseAttempt !== null) {
      throw new Error('this shell is already running a close attempt');
    }
    const id = ++this.closeAttemptCounter;
    const deferred = Promise.withResolvers<SurfaceCloseOutcome>();
    let authorized = false;
    let closeDispatched = false;
    let settledWith: SurfaceCloseOutcome | null = null;
    const attempt: ActiveCloseAttempt = {
      id,
      settled: deferred.promise,
      observedDestroyed: new Set<number>(),
      observers: [],
      auditStarted: false,
      isAuthorized: () => authorized && !closeDispatched && settledWith === null,
      isCloseDispatched: () => closeDispatched,
      isSettled: () => settledWith !== null,
      authorize: () => {
        if (settledWith !== null) {
          throw new Error(`close attempt ${id} already settled as ${settledWith}`);
        }
        authorized = true;
      },
      consume: () => { closeDispatched = true; },
      settle: (outcome: SurfaceCloseOutcome): void => {
        if (settledWith !== null) return;
        settledWith = outcome;
        authorized = false;
        closeDispatched = false;
        for (const detach of attempt.observers.splice(0)) {
          try {
            detach();
          } catch {
            // The observed object is already gone; its listeners went with it.
          }
        }
        if (this.activeCloseAttempt === attempt) this.activeCloseAttempt = null;
        deferred.resolve(outcome);
      },
      reset: () => {
        if (settledWith !== null) return;
        authorized = false;
        closeDispatched = false;
        this.completeCloseAttempt(attempt, 'unknown');
      },
    };
    this.activeCloseAttempt = attempt;
    this.observeCloseAttempt(attempt);
    return attempt;
  }

  /**
   * Issue the native close for the running attempt. An armed authorization is required: it is
   * single-use and belongs to one attempt, so nothing — not even a shutdown in progress — can
   * push a close through this window unnoticed.
   */
  public requestNativeClose(): void {
    const attempt = this.activeCloseAttempt;
    if (attempt === null || !attempt.isAuthorized()) {
      throw new Error('requestNativeClose requires an armed close attempt');
    }
    if (this.window.isDestroyed()) return;
    this.window.close();
  }

  /**
   * Close this shell's own window, honoring unload: what the coordinator's surface adapter
   * calls. Resolving `'closed'` means the window is gone and this shell's chrome was disposed,
   * which the coordinator reads as "local teardown already ran".
   */
  public async closeSelf(force = false): Promise<SurfaceCloseOutcome> {
    if (this.window.isDestroyed()) return 'closed';
    const attempt = this.beginCloseAttempt();
    try {
      attempt.authorize();
      if (force) this.window.destroy();
      else this.requestNativeClose();
    } catch (error) {
      // An error is not a close: withdraw the authorization so the next native close is
      // checked again, and let the coordinator classify the rejection as `failed`.
      attempt.reset();
      throw error;
    }
    // The object minted by `beginCloseAttempt` is the active shape; the public interface only
    // promises the terminal outcome, and the bound has to ask whether it already settled.
    const running = attempt as ActiveCloseAttempt;
    const bound = setTimeout(() => {
      if (running.isSettled()) return;
      // `completeCloseAttempt`, not `settle`: a `'closed'` outcome owes the disposal audit
      // ("a shell never reports a closure whose disposal it has not seen"), while an
      // `'unknown'` one settles directly.
      this.completeCloseAttempt(running, this.window.isDestroyed() ? 'closed' : 'unknown');
    }, SHELL_CLOSE_OUTCOME_DEADLINE_MS);
    bound.unref?.();
    try {
      return await attempt.settled;
    } finally {
      clearTimeout(bound);
    }
  }

  /**
   * The platform asked to close this window. Only the running attempt's armed authorization
   * lets it through, and that authorization is consumed by exactly this request. Everything
   * else is refused synchronously and reported, so a native close can never destroy a shell
   * that policy has not cleared.
   */
  private handleNativeClose(event: Electron.Event): void {
    const attempt = this.activeCloseAttempt;
    if (attempt !== null && attempt.isAuthorized()) {
      attempt.consume();
      this.releaseGuests();
      // Veto detection needs the final state of this dispatch, so it runs after every
      // listener for the close event has had its turn.
      queueMicrotask(() => { this.settleFromCloseDispatch(attempt, event); });
      return;
    }
    event.preventDefault();
    for (const listener of [...this.closeRequestListeners]) {
      try {
        listener(ownerKey(this.owner));
      } catch (error) {
        console.error('[project-window-shell] close-request listener failed:', error);
      }
    }
  }

  /**
   * Settle an authorized close dispatch. A close event nobody prevented is being carried out
   * by the platform, so the exact-instance `closed` observer settles this attempt; a close
   * event some other listener prevented is a veto, and the shell reports it instead of
   * overriding it.
   */
  private settleFromCloseDispatch(attempt: ActiveCloseAttempt, event: Electron.Event): void {
    if (attempt.isSettled()) return;
    if (this.window.isDestroyed()) {
      this.completeCloseAttempt(attempt, 'closed');
      return;
    }
    if (event.defaultPrevented) this.completeCloseAttempt(attempt, 'vetoed');
  }

  /**
   * A page or a chrome document asked to prevent its unload. The shell honors that veto: it
   * never calls `preventDefault()` on `will-prevent-unload`, because doing so would override
   * the veto and destroy the window against the page's will. Only a `will-prevent-unload`
   * belonging to a dispatched close can be this attempt's outcome: a veto that arrives before
   * any native close carries no terminal meaning, so it is ignored rather than reported.
   */
  private handlePreventUnload(attempt: ActiveCloseAttempt): void {
    if (attempt.isSettled() || !attempt.isCloseDispatched()) return;
    this.completeCloseAttempt(attempt, this.window.isDestroyed() ? 'closed' : 'vetoed');
  }

  private completeCloseAttempt(attempt: ActiveCloseAttempt, outcome: SurfaceCloseOutcome): void {
    if (attempt.isSettled()) return;
    if (outcome !== 'closed') {
      if (outcome === 'vetoed') this.restoreReleasedGuests();
      attempt.settle(outcome);
      return;
    }
    // The window is gone, so this attempt now owns the one question the platform does not
    // answer: whether the chrome this shell owned went with it. That audit decides when
    // `'closed'` is settled, so a shell never reports a closure whose disposal it has not seen.
    if (attempt.auditStarted) return;
    attempt.auditStarted = true;
    this.auditOwnContentsDisposed(attempt);
  }

  /**
   * Register this attempt's exact-instance observers before any native call. The `destroyed`
   * observers are the shell's own account of child-content disposal, because a closed window
   * does not prove its child `WebContentsView` contents were destroyed.
   *
   * The window's own document is observed alongside the chrome views: the window close is
   * what runs that document's unload, so a page that vetoes there must reach this attempt as
   * a veto instead of an open-ended wait.
   */
  private observeCloseAttempt(attempt: ActiveCloseAttempt): void {
    const onWindowClosed = (): void => { this.completeCloseAttempt(attempt, 'closed'); };
    this.window.once('closed', onWindowClosed);
    attempt.observers.push(() => { this.window.removeListener('closed', onWindowClosed); });

    for (const { contents } of this.ownedContents()) {
      if (this.isContentsDestroyed(contents)) continue;
      const id = contents.id;
      const onDestroyed = (): void => { attempt.observedDestroyed.add(id); };
      const onPreventUnload = (): void => { this.handlePreventUnload(attempt); };
      contents.on('destroyed', onDestroyed);
      contents.on('will-prevent-unload', onPreventUnload);
      attempt.observers.push(() => {
        contents.removeListener('destroyed', onDestroyed);
        contents.removeListener('will-prevent-unload', onPreventUnload);
      });
    }
  }

  /**
   * Every content this shell owns and is therefore accountable for: the window's own
   * document first, then its chrome views, each with the role it presents. Tab pages are
   * never here — the tab authority owns them.
   */
  private ownedContents(): Array<{ role: string; contents: Electron.WebContents }> {
    const views: Array<[string, WebContentsView | null]> = [
      ['toolbar', this.toolbarView],
      ['sidebar', this.sidebarView],
      ['frameBackdrop', this.frameBackdropView],
    ];
    const out: Array<{ role: string; contents: Electron.WebContents }> = [];
    try {
      const contents = this.window.webContents as Electron.WebContents | null | undefined;
      if (contents) out.push({ role: 'window', contents });
    } catch {
      // A window whose native object is gone cannot report its contents; the closure this
      // attempt observes is its own signal.
    }
    for (const [role, view] of views) {
      let contents: Electron.WebContents | null | undefined;
      try {
        contents = view?.webContents as Electron.WebContents | null | undefined;
      } catch {
        // A view whose native object is gone cannot be inspected; the window teardown path
        // already attempted its disposal.
        continue;
      }
      if (!contents) continue;
      out.push({ role, contents });
    }
    return out;
  }

  private isContentsDestroyed(contents: Electron.WebContents): boolean {
    try {
      return contents.isDestroyed();
    } catch {
      return true;
    }
  }

  /**
   * Every content this shell owned, including the ones disposal has already forgotten.
   * `disposeChrome()` nulls the chrome views out to signal "no surface", so reading them there
   * would answer for a shell that never had a sidebar — which is how a leaked sidebar stayed
   * invisible while the audit reported only the toolbar.
   */
  private everOwnedContents(): Array<{ role: string; contents: Electron.WebContents }> {
    const seen = new Set<number>();
    const out: Array<{ role: string; contents: Electron.WebContents }> = [];
    for (const entry of [...this.ownedContents(), ...this.disposedChrome]) {
      if (seen.has(entry.contents.id)) continue;
      seen.add(entry.contents.id);
      out.push(entry);
    }
    return out;
  }

  /**
   * Dispose this shell's chrome, then judge the result before settling `'closed'`.
   *
   * Two measured facts shape this. A window's own destruction never destroys its child
   * `WebContentsView` contents — this shell's disposal is the only thing that does — and that
   * disposal is not instantaneous (see `CHROME_DISPOSAL_SETTLE_MS`). The honest question is
   * therefore "what is still alive once the teardown has had its chance", asked of
   * `everOwnedContents()` so a surface disposal already forgot is still somebody's answer.
   */
  private auditOwnContentsDisposed(attempt: ActiveCloseAttempt): void {
    const owned = this.everOwnedContents();
    this.disposeChrome();
    const pending = owned.filter(({ contents }) => !this.isContentsDestroyed(contents));
    if (pending.length === 0) {
      attempt.settle('closed');
      return;
    }
    const deadline = Date.now() + CHROME_DISPOSAL_SETTLE_MS;
    const settleWhenDisposed = (): void => {
      const alive = pending.filter(({ contents }) => !this.isContentsDestroyed(contents));
      if (alive.length === 0) {
        attempt.settle('closed');
        return;
      }
      if (Date.now() < deadline) {
        setTimeout(settleWhenDisposed, 1);
        return;
      }
      // Every one of these outlived its own disposal: a leak in this process, never a
      // silent success, and never an error the shell swallows.
      console.error(
        `[project-window-shell] ${ownerLabel(this.owner)} closed with ${alive.length} content(s) still alive ` +
        `${CHROME_DISPOSAL_SETTLE_MS}ms after disposal: ` +
        `${alive.map(({ role, contents }) => `${role}#${contents.id}`).join(', ')} ` +
        `(contents that reported destroyed during the attempt: ${attempt.observedDestroyed.size})`
      );
      attempt.settle('closed');
    };
    settleWhenDisposed();
  }

  private notifyClosed(): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    for (const listener of [...this.closedListeners]) {
      try {
        listener();
      } catch (error) {
        console.error('[project-window-shell] closed listener failed:', error);
      }
    }
  }

  private disposeChromeView(role: string, view: WebContentsView | null): void {
    if (!view) return;
    let contents: (Electron.WebContents & { destroy?: () => void }) | null | undefined;
    try {
      contents = view.webContents as (Electron.WebContents & { destroy?: () => void }) | null | undefined;
    } catch {
      // A view whose native object is gone cannot be inspected; nothing is left to record
      // or to destroy for it.
      return;
    }
    // Remembered before the view is forgotten below: the shell's own `closed` listener
    // disposes the chrome before a close attempt audits it, so an audit that read the live
    // views alone could never see a sidebar or a backdrop that outlived its disposal.
    if (contents) {
      for (let i = this.disposedChrome.length - 1; i >= 0; i--) {
        const item = this.disposedChrome[i];
        if (item && this.isContentsDestroyed(item.contents)) {
          this.disposedChrome.splice(i, 1);
        }
      }
      this.disposedChrome.push({ role, contents });
    }
    try {
      if (!this.window.isDestroyed()) this.surface.removeChildView(view);
    } catch {}
    try {
      if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return;
      // Electron 43 exposes destroy() at runtime but omits it from the declaration;
      // chrome teardown is a hard teardown, matching the tab host's disposal path.
      if (typeof contents.destroy === 'function') contents.destroy();
      else contents.close();
    } catch {}
  }

  /**
   * Destroy this shell's chrome surfaces. Only this window's own chrome is
   * touched; tab webContents and every shared service stay the authority's.
   */
  public disposeChrome(): void {
    if (this.chromeDisposed) return;
    this.chromeDisposed = true;

    this.disposeChromeView('sidebar', this.sidebarView);
    this.disposeChromeView('frameBackdrop', this.frameBackdropView);
    this.disposeChromeView('toolbar', this.toolbarView);
    this.sidebarView = null;
    this.frameBackdropView = null;
    this.toolbarView = null;
  }

  /**
   * Final teardown of this shell's own presentation: chrome views first, then
   * its window. The tab authority closes this window's pages before a shell is
   * disposed; this never presents, never touches another shell and never
   * disposes a shared service.
   */
  public dispose(): void {
    this.releaseGuests();
    this.dropAgentPresence();
    this.endLend(false);
    if (this.dockHost) this.leaveDockHost(this.dockHost);
    this.disposeChrome();
    this.displayChangeListeners.clear();
    try {
      this.window.removeListener('move', this.handleDisplayCandidate);
      this.window.removeListener('resize', this.handleDisplayCandidate);
      this.window.removeListener('maximize', this.handleDisplayCandidate);
      this.window.removeListener('unmaximize', this.handleDisplayCandidate);
      this.window.removeListener('restore', this.handleDisplayCandidate);
    } catch (err) {
      console.warn('[project-window-shell] Failed to detach display listeners:', err);
    }
    if (this.window.isDestroyed()) return;
    try {
      this.window.destroy();
    } catch (err) {
      console.error('[project-window-shell] Failed to destroy window:', err);
    }
  }
}
