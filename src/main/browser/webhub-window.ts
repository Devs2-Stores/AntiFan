import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';

import { resolveRendererAsset, resolvePreloadAsset, type DockHost, type ShellDockRect } from './project-window-shell';
import type { ProjectWindowShell } from './project-window-shell';
import { PROJECT_WINDOW_CHANNELS } from '../../shared/contracts';
import type { WebHubProjectRow, WebHubRequest, WebHubState } from '../../shared/contracts';

/**
 * The one window that manages every project's Web Hub.
 *
 * A project's pages are Chromium views owned by that project's shell. This window borrows them
 * the same way the Terminal Manager borrows one project's hub: `dockInto` reparents the views
 * into this window without recreating a tab, so a page keeps its state and nothing reloads.
 * Only the selected project is docked at a time, filling the hub's content slot; the list on
 * the left is this window's own HTML and never covers a guest.
 */

export interface WebHubWindowDeps {
  /** Every project the sidebar would list, with its Web tab count. */
  listProjects: () => WebHubProjectRow[];
  /** The shell that owns a project's pages, created on demand when the person picks it. */
  ensureShell: (projectId: string) => Promise<ProjectWindowShell | undefined>;
  /** A shell already live for the project, if any (never created here). */
  liveShell: (projectId: string) => ProjectWindowShell | undefined;
  /** Hands the window to the store that remembers where a window of this role was placed. */
  manage: (win: BrowserWindow, key: string) => void;
  /** Every sidebar mirrors "is the hub open"; Main is the only authority on that answer. */
  onStateChanged: (state: WebHubState) => void;
  /** The window factory, injectable so the hub's rules are provable without a real window. */
  createWindow?: (options: BrowserWindowConstructorOptions) => BrowserWindow;
}

export class WebHubWindow {
  private win: BrowserWindow | null = null;
  private selected = '';
  private selectionRevision = 0;
  private guest: ProjectWindowShell | null = null;
  private slot: ShellDockRect | null = null;

  constructor(private readonly deps: WebHubWindowDeps) {}

  /** The hub page's webContents id, so Main can admit exactly its messages. */
  get webContentsId(): number | undefined {
    if (!this.win || this.win.isDestroyed()) return undefined;
    return this.win.webContents.id;
  }

  get isOpen(): boolean {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  state(): WebHubState {
    return {
      open: this.isOpen,
      selectedProjectId: this.selected,
      projects: this.deps.listProjects(),
    };
  }

  /** Open the hub (optionally selecting a project) or close it when it is already open. */
  async toggle(projectId?: string): Promise<WebHubState> {
    if (this.isOpen) {
      this.close();
      return this.state();
    }
    return this.open(projectId);
  }

  async open(projectId?: string): Promise<WebHubState> {
    if (!this.isOpen) this.createWindow();
    this.pushState();
    const wanted = projectId || this.selected;
    if (wanted) await this.select(wanted);
    return this.state();
  }

  close(): void {
    this.selectionRevision++;
    const win = this.win;
    this.win = null;
    this.releaseGuest();
    this.selected = '';
    this.slot = null;
    if (win && !win.isDestroyed()) win.close();
    this.pushState();
  }

  /** Show one project's Web Hub inside this window, taking it back from wherever it lived. */
  async select(projectId: string): Promise<WebHubState> {
    if (!this.isOpen) return this.open(projectId);
    const revision = ++this.selectionRevision;
    if (projectId !== this.selected) this.releaseGuest();
    this.selected = projectId;
    const shell = this.deps.liveShell(projectId) ?? await this.deps.ensureShell(projectId);
    // A slower shell from an earlier click (or an earlier window) must not steal the slot.
    if (revision !== this.selectionRevision || !this.isOpen) return this.state();
    if (shell) {
      this.guest = shell;
      this.dockGuest();
    }
    this.pushState();
    return this.state();
  }

  /** The slot the hub page measured for its content area (content coordinates). */
  placeSlot(rect: ShellDockRect): void {
    this.slot = rect;
    if (this.guest) this.dockGuest();
  }

  /** A tab was opened, closed or renamed: the counts and the selection may have moved. */
  pushState(): void {
    if (!this.isOpen || !this.win) {
      this.deps.onStateChanged(this.state());
      return;
    }
    this.deps.onStateChanged(this.state());
    try {
      this.win.webContents.send(PROJECT_WINDOW_CHANNELS.WEBHUB_EVENT, this.state());
    } catch {
      // A closing window is not a reason to fail the action that changed the state.
    }
  }

  private dockGuest(): void {
    const guest = this.guest;
    if (!guest || !this.win || this.win.isDestroyed()) return;
    const rect = this.slot;
    if (!rect) return;
    const host: DockHost = {
      window: this.win,
      guests: this.dockedGuests,
      managerOverlayActive: false,
    };
    if (!guest.dockInto(host, rect)) {
      // The pages could not move (a closing shell): the page is told so instead of pretending.
      this.guest = null;
    }
  }

  /** Guests registered by `dockInto`; a close hands every one of them back. */
  private readonly dockedGuests = new Set<ProjectWindowShell>();

  private releaseGuest(): void {
    const guest = this.guest;
    this.guest = null;
    this.dockedGuests.clear();
    if (!guest) return;
    try {
      guest.undock();
    } catch {
      // Undocking a shell whose window is already gone has nothing left to repair.
    }
  }

  private createWindow(): void {
    const factory = this.deps.createWindow ?? ((options: BrowserWindowConstructorOptions) => new BrowserWindow(options));
    const win = factory({
      width: 1280,
      height: 860,
      minWidth: 560,
      minHeight: 420,
      backgroundColor: '#080c14',
      title: 'Web Hub',
      show: false,
      webPreferences: {
        preload: resolvePreloadAsset('webhub-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    this.win = win;
    this.deps.manage(win, 'webhub');
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      if (this.win !== win) return;
      this.selectionRevision++;
      this.win = null;
      this.releaseGuest();
      this.selected = '';
      this.slot = null;
      this.pushState();
    });
    void win.loadFile(resolveRendererAsset('webhub.html'));
  }

  /** Route one request from the hub page or the manager. */
  async handle(request: WebHubRequest): Promise<WebHubState> {
    switch (request.op) {
      case 'open':
        return this.open(request.projectId);
      case 'toggle':
        return this.toggle(request.projectId);
      case 'close':
        this.close();
        return this.state();
      case 'select':
        return this.select(request.projectId);
      case 'rect':
        this.placeSlot(request.rect);
        return this.state();
      case 'state':
      default:
        return this.state();
    }
  }
}
