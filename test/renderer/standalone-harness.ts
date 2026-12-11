/**
 * Shared harness for driving `src/renderer/standalone.js` under Node.
 *
 * The renderer is a plain browser script with no module boundary, so tests load it into a vm
 * context whose DOM, xterm, and preload-bridge surfaces are stubbed. Everything the renderer
 * itself contains (chunk state machine, split geometry, context menu, key handlers) then runs
 * as shipped code; only the platform boundaries are fake.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

/**
 * Locate the shipped renderer relative to the compiled harness.
 *
 * Walking up beats a fixed `../../../src` hop: the harness is also compiled into
 * isolated build directories (e.g. `node_modules/.cache/tsc-wsf/...`) whose depth
 * differs from the default `.compiled/`, and a fixed hop would silently load a
 * non-existent path.
 */
function resolveStandalonePath(): string {
  let dir = __dirname;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!dir.split(/[/\\]/).includes('.compiled')) {
      const candidate = path.join(dir, 'src', 'renderer', 'standalone.js');
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..', 'src', 'renderer', 'standalone.js');
}

export const STANDALONE_PATH = resolveStandalonePath();

/** Directory holding the shipped renderer assets (standalone.js/html/css). */
export const RENDERER_DIR = path.dirname(STANDALONE_PATH);

export type SyncState = 'READY' | 'GAPPED' | 'RESYNCING' | 'DEGRADED';

export interface Chunk {
  seq: number;
  generation: number;
  data: string;
}

export interface DeltaResult {
  status: string;
  chunks?: Array<{ seq: number; data: string }>;
  currentGeneration?: number;
}

export interface StandaloneApi {
  getTerminalDelta: (sessionId: string, generation: number, fromSeq: number) => Promise<DeltaResult | null>;
  splitTerminal: (sessionId: string, geometry: { cols: number; rows: number }) => Promise<string>;
  unsplitTerminal: (sessionId: string) => Promise<unknown>;
  syncTerminalView: (payload: unknown) => Promise<unknown>;
  getFullBuffer: (sessionId: string) => Promise<unknown>;
  resizeTerminalTo: (sessionId: string, cols: number, rows: number) => void;
  /** Project inventory, capsule labels, and the project handover the picker dispatches. */
  openProject: (projectId: string) => Promise<unknown>;
  listCapsules: () => Promise<{ activeCapsuleId?: string; capsules: unknown[] }>;
  assignTerminalProject: (sessionId: string, projectId: string) => Promise<unknown>;
  /** Terminal link opening: Main opens the URL in the window that owns the session. */
  openTerminalLink?: (sessionId: string, url: string) => Promise<unknown>;
  listProjects: () => Promise<{ candidates: unknown[] }>;
  answerProjectOpenPicker: (payload: unknown) => Promise<unknown>;
  onProjectOpenPicker: (listener: (payload: unknown) => void) => unknown;
<<<<<<< HEAD
  onProjectInventoryChanged?: (listener: () => void) => unknown;
  projectWeb?: (payload?: { op?: string; projectId?: string; rect?: unknown; workspaceId?: string; workspaceRoot?: string }) => Promise<unknown>;
  onProjectWebEvent?: (listener: (event: unknown) => void) => unknown;
  setProjectAppearance?: (payload: unknown) => Promise<unknown>;
  renameProject?: (payload: unknown) => Promise<unknown>;
  removeProject?: (payload: unknown) => Promise<unknown>;
  answerProjectRemove?: (payload: unknown) => Promise<unknown>;
  setTerminalTabPrefs?: (prefs: unknown) => Promise<unknown>;
  restartAntiFan?: () => Promise<{ ok: boolean; cancelled?: boolean; restarting?: boolean }>;
  toggleFullScreen?: () => Promise<unknown>;
  getInitialState?: () => Promise<unknown>;
  personalOwnerLock?: {
    getState: () => Promise<unknown>;
    approve: (requestId: string, ttlMinutes?: 15 | 20 | 30) => Promise<unknown>;
    deny: (requestId: string) => Promise<unknown>;
    lockNow: (grantId?: string) => Promise<unknown>;
    onStateChanged: (listener: (state: unknown) => void) => () => void;
  };
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  onProjectInventoryChanged?: (listener: () => void) => unknown;
  projectWeb?: (payload?: { op?: string; projectId?: string; rect?: unknown; workspaceId?: string; workspaceRoot?: string }) => Promise<unknown>;
  onProjectWebEvent?: (listener: (event: unknown) => void) => unknown;
  setProjectAppearance?: (payload: unknown) => Promise<unknown>;
  renameProject?: (payload: unknown) => Promise<unknown>;
  removeProject?: (payload: unknown) => Promise<unknown>;
  answerProjectRemove?: (payload: unknown) => Promise<unknown>;
  setTerminalTabPrefs?: (prefs: unknown) => Promise<unknown>;
  restartAntiFan?: () => Promise<{ ok: boolean; cancelled?: boolean; restarting?: boolean }>;
  toggleFullScreen?: () => Promise<unknown>;
  getInitialState?: () => Promise<unknown>;
=======
  getBridgeStatus?: () => Promise<unknown>;
  onBridgeStatus?: (listener: (report: unknown) => void) => () => void;
  runControl?: (terminalSessionId: string, op: string, text?: string) => Promise<unknown>;
  onRunCardState?: (listener: (payload: unknown) => void) => unknown;
  capsuleGetBrief?: (capsuleId: string) => Promise<unknown>;
  capsuleSetBrief?: (capsuleId: string, brief: unknown) => Promise<unknown>;
  openInVSCode?: (path?: string) => Promise<unknown>;
  hostOs?: { platform: string; release: string };
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  [key: string]: unknown;
}

export interface SplitGeometry {
  usable: number;
  paneMin: number;
  dividerTotal: number;
  dividerHeight: number;
  dividerMarginTop: number;
  dividerMarginBottom: number;
  contentTopOffset: number;
}

export interface KeyEventLike {
  key: string;
  type?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  /** Pointer fields: the same stub also dispatches pointerdown/move/up events. */
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  /** 0 = primary button. The strip's `pointerdown` guard refuses every other button. */
  button?: number;
  preventDefault: () => void;
  stopPropagation: () => void;
  target?: unknown;
  clipboardData?: { getData: (type: string) => string };
  /** Drag & drop payload used by the tab reorder handlers. */
  dataTransfer?: {
    getData: (type: string) => string;
    setData: (type: string, value: string) => void;
    effectAllowed?: string;
    dropEffect?: string;
  };
}

/**
 * Inline style stub. Declared fields cover every property the renderer assigns
 * directly; `setProperty`/`getPropertyValue` cover CSS custom properties (the tab
 * sidebar width is published as `--term-sidebar-w`), which cannot be plain fields.
 */
export class FakeStyle {
  public cssText = '';
  public flex = '';
  public height = '';
  public minHeight = '';
  public maxHeight = '';
  public display = '';
  public width = '';
  public left = '';
  public top = '';
  public cursor = '';
  public userSelect = '';
  public pointerEvents = '';
  public background = '';
  public color = '';
  private readonly customProps = new Map<string, string>();

  public setProperty(name: string, value: string): void {
    if (name.startsWith('--')) {
      this.customProps.set(name, String(value));
      return;
    }
    (this as unknown as Record<string, string>)[name] = String(value);
  }

  public getPropertyValue(name: string): string {
    if (name.startsWith('--')) return this.customProps.get(name) ?? '';
    return (this as unknown as Record<string, string>)[name] ?? '';
  }

  public removeProperty(name: string): void {
    this.customProps.delete(name);
  }
}

export class FakeElement {
  public innerHTML = '';
  public textContent = '';
  public title = '';
  public value = '';
  public draggable = false;
  public hidden = false;
  public style = new FakeStyle();
  public tabIndex = -1;
  // data-* attributes live on `dataset` in the DOM; the renderer's modal state rows
  // publish `data-state` through it.
  public dataset: Record<string, string> = {};
  // The graph edges are non-enumerable on purpose: `assert`/`node:test` serialise a
  // failing element through its enumerable own properties, and `parent`/`children`/
  // `listeners`/`registry` make the whole fake document reachable from any node —
  // that walk once produced a serialization so large it exhausted external memory
  // before the failure message could be printed. Hiding the edges keeps failure
  // output to the element itself; the fields still behave exactly as before.
  public parent: FakeElement | null = null;
  public readonly children: FakeElement[] = [];
  public clientHeight = 400;
  public clientWidth = 800;
  public clientTop = 0;
  public offsetHeight = 7;
  public onclick: (() => unknown) | null = null;
  public disabled = false;
  public readonly attributes: Record<string, string> = {};
  public readonly listeners: Record<string, Array<(event: KeyEventLike) => void>> = {};
  private readonly classes = new Set<string>();

  public registry?: Map<string, FakeElement>;

  constructor(public readonly tagName: string, public elementId = '') {
    for (const edge of ['parent', 'children', 'listeners', 'registry'] as const) {
      Object.defineProperty(this, edge, {
        value: this[edge],
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  }

  /**
   * `util.inspect` honours this, and `assert`/`node:test` format failures through it.
   * Without it a failed `assert.strictEqual(el, …)` walks the whole fake document —
   * every sibling subtree plus the shared registry map — into one serialization
   * that can outgrow the heap before the message is ever printed. The compact
   * form keeps a failing assertion readable and bounded.
   */
  public [Symbol.for('nodejs.util.inspect.custom')](): string {
    const id = this.elementId ? `#${this.elementId}` : '';
    const name = this.className ? `.${this.className.split(/\s+/).filter(Boolean).join('.')}` : '';
    return `<${this.tagName}${id}${name}>`;
  }

  /**
   * The DOM reflects `el.id = …` into the attribute, and `#id` selectors read it back. The
   * renderer assigns `id` as a property on nearly every element it creates, so without this
   * accessor those elements are unaddressable from a test even though the selector matches
   * them in a real browser.
   */
  public get id(): string {
    return this.elementId;
  }

  public set id(value: string) {
    this.elementId = String(value);
    this.attributes.id = this.elementId;
    if (this.registry && this.elementId) {
      this.registry.set(this.elementId, this);
    }
  }

  public get className(): string {
    return [...this.classes].join(' ');
  }

  public set className(value: string) {
    this.classes.clear();
    for (const name of value.split(/\s+/).filter(Boolean)) this.classes.add(name);
  }

  public get classList() {
    const classes = this.classes;
    return {
      add: (...names: string[]) => { for (const name of names) classes.add(name); },
      remove: (...names: string[]) => { for (const name of names) classes.delete(name); },
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force?: boolean) => {
        const next = force === undefined ? !classes.has(name) : force;
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
    };
  }

  /** Real-DOM alias the renderer may rely on for parent checks. */
  public get parentNode(): FakeElement | null {
    return this.parent;
  }

  public get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  public get lastChild(): FakeElement | null {
    return this.children[this.children.length - 1] ?? null;
  }

  /**
   * Mirrors the DOM: re-appending an existing child MOVES it to the end instead
   * of duplicating it. Without this, a re-render would grow `children` forever
   * and every `querySelectorAll` would return the same node many times. A move is
   * a removal first, so it blurs whatever focus the moved subtree held.
   */
  public appendChild<T extends FakeElement>(child: T): T {
    if (child.parent) FakeElement.releaseFocusWithin(child);
    if (child.parent && child.parent !== this) {
      child.parent.removeChild(child);
    } else {
      const existing = this.children.indexOf(child);
      if (existing >= 0) this.children.splice(existing, 1);
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }

  public append(...nodes: FakeElement[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  public prepend(...nodes: FakeElement[]): void {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      this.insertBefore(node, this.firstChild);
    }
  }


  /** Mirrors Node.insertBefore, including the `null` reference = append case. */
  public insertBefore<T extends FakeElement>(node: T, reference: FakeElement | null): T {
    if (!reference) return this.appendChild(node);
    if (node.parent) FakeElement.releaseFocusWithin(node);
    if (node.parent && node.parent !== this) {
      node.parent.removeChild(node);
    } else {
      const existing = this.children.indexOf(node);
      if (existing >= 0) this.children.splice(existing, 1);
    }
    node.parent = this;
    const index = this.children.indexOf(reference);
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }

  public removeChild(child: FakeElement): void {
    FakeElement.releaseFocusWithin(child);
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parent = null;
  }

  public remove(): void {
    this.parent?.removeChild(this);
    if (this.registry && this.elementId) {
      this.registry.delete(this.elementId);
    }
  }

  public querySelector(selector: string): FakeElement | null {
    const wantsLast = selector.includes(':last-child');
    const base = selector.replace(':last-child', '');
    const matches = this.descendants().filter(element => element.matches(base));
    return (wantsLast ? matches[matches.length - 1] : matches[0]) ?? null;
  }

  public querySelectorAll(selector: string): FakeElement[] {
    const base = selector.replace(':last-child', '');
    return this.descendants().filter(element => element.matches(base));
  }

  /** One compound selector (`tag.class#id[attr]`), the unit a descendant query walks in. */
  private matchesCompound(compound: string): boolean {
    if (!compound) return false;
    const parts = compound.split(/(?=[.#[])/).filter(Boolean);
    return parts.every(part => {
      if (part.startsWith('.')) return this.classes.has(part.slice(1));
      if (part.startsWith('#')) return this.elementId === part.slice(1);
      if (part.startsWith('[')) {
        const attribute = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(part);
        if (!attribute) return false;
        const [, name, expected] = attribute;
        const actual = this.attributes[name!];
        return expected === undefined ? actual !== undefined : actual === expected;
      }
      return this.tagName === part;
    });
  }

  /**
   * A selector with descendant combinators, matched right to left the way the DOM does: the
   * rightmost compound is the element itself and every earlier one has to match an ancestor.
   * A single-compound selector — every selector the renderer used before the header chip
   * added `header .heading` — takes the same path with nothing to walk.
   */
  public matches(selector: string): boolean {
    const alternatives = selector.split(',').map(part => part.trim()).filter(Boolean);
    if (alternatives.length > 1) {
      return alternatives.some(alternative => this.matches(alternative));
    }
    const chain = (alternatives[0] ?? '').replace(/:last-child/g, '').trim().split(/\s+/).filter(Boolean);
    if (chain.length === 0) return false;
    if (!this.matchesCompound(chain[chain.length - 1]!)) return false;
    let ancestor = this.parent;
    for (let index = chain.length - 2; index >= 0; index -= 1) {
      let matched = false;
      while (ancestor) {
        if (ancestor.matchesCompound(chain[index]!)) {
          matched = true;
          ancestor = ancestor.parent;
          break;
        }
        ancestor = ancestor.parent;
      }
      if (!matched) return false;
    }
    return true;
  }

  /**
   * Closest ancestor-or-self matching `selector`, mirroring `Element.closest`. The strip
   * resolves a drag's drop target by walking up from whatever
   * `document.elementFromPoint` returned, and its pointer guard uses the selector-list
   * form (`.a, .b`) to exempt the close button and the affinity badge, so both the walk
   * and the comma form have to work here.
   */
  public closest(selector: string): FakeElement | null {
    const alternatives = selector.split(',').map(part => part.trim()).filter(Boolean);
    let node: FakeElement | null = this;
    while (node) {
      if (alternatives.some(alternative => node!.matches(alternative))) return node;
      node = node.parent;
    }
    return null;
  }

  public addEventListener(type: string, listener: (event: KeyEventLike) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  public removeEventListener(type: string, listener: (event: KeyEventLike) => void): void {
    const list = this.listeners[type];
    if (!list) return;
    this.listeners[type] = list.filter(entry => entry !== listener);
  }

  public dispatch(type: string, event: Partial<KeyEventLike> = {}): void {
    const payload: KeyEventLike = {
      key: '',
      preventDefault: () => {},
      stopPropagation: () => {},
      ...event,
    };
    for (const listener of [...(this.listeners[type] ?? [])]) listener(payload);
    // A real dispatch invokes the inline handler too, and the renderer mixes the
    // two styles (`onclick = ...` on menu rows, addEventListener elsewhere).
    const inline = (this as unknown as Record<string, unknown>)[`on${type}`];
    if (typeof inline === 'function') (inline as (event: KeyEventLike) => void)(payload);
  }

  public setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'id') {
      this.elementId = value;
      if (this.registry && this.elementId) {
        this.registry.set(this.elementId, this);
      }
    }
  }

  public getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  public removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  public contains(node: unknown): boolean {
    if (node === this) return true;
    return this.descendants().includes(node as FakeElement);
  }

  /**
   * The element `focus()` last claimed, shared like the DOM's one-focused-element rule.
   * `document.activeElement` reads it back and treats a node that left the page as unfocused,
   * as a browser does when the focused node is removed.
   */
  public static focused: FakeElement | null = null;

  public focus(): void {
    FakeElement.focused = this;
  }

  public blur(): void {
    if (FakeElement.focused === this) FakeElement.focused = null;
  }

  /**
   * The DOM's focus fixup: a focused node that leaves its place in the tree loses focus to the
   * body, even when a move puts it straight back (only `moveBefore` preserves it). This is how
   * re-appending a pane takes the keyboard from the terminal inside it.
   */
  private static releaseFocusWithin(node: unknown): void {
    const focused = FakeElement.focused;
    if (focused && node instanceof FakeElement && node.contains(focused)) FakeElement.focused = null;
  }
  public click(): void {
    this.dispatch('click');
  }

  public getBoundingClientRect() {
    return { width: 185, height: 175, top: 40, left: 60, right: 245, bottom: 215 };
  }

<<<<<<< HEAD
  public getClientRects(): unknown[] {
    if (this.style.display === 'none' || this.hidden) return [];
    if (this.classes.has('project-select-popover') && !this.classes.has('is-open')) return [];
    return [{}];
  }

||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  public getClientRects(): unknown[] {
    return this.style.display === 'none' ? [] : [{}];
  }

=======
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  private descendants(): FakeElement[] {
    const found: FakeElement[] = [];
    for (const child of this.children) {
      // A text node is a child the DOM reports but no selector matches. The renderer
      // appends them for spacing, and walking one as an element would crash.
      if (!(child instanceof FakeElement)) continue;
      found.push(child, ...child.descendants());
    }
    return found;
  }
}

export class FakeTerm {
  public readonly writes: string[] = [];
  public resetCount = 0;
  public scrollToBottomCount = 0;
  public cols = 120;
  public rows = 30;

  public write(data: string, callback?: () => void): void {
    this.writes.push(data);
    callback?.();
  }

  public reset(): void {
    this.resetCount += 1;
  }

  public scrollToBottom(): void {
    this.scrollToBottomCount += 1;
  }

  public focus(): void {}
  public clear(): void {}
  public refresh(): void {}
  public resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
}

/** East Asian wide and emoji code points: the cells xterm gives two columns. */
function isWideCodePoint(cp: number): boolean {
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6) || cp >= 0x1f300;
}

/** A buffer row built from text the way xterm stores it: a wide glyph, then an empty 0-width cell. */
function fakeBufferLine(text: string, isWrapped: boolean) {
  const cells: Array<{ chars: string; width: number }> = [];
  for (const ch of text) {
    const wide = isWideCodePoint(ch.codePointAt(0) ?? 0);
    cells.push({ chars: ch, width: wide ? 2 : 1 });
    if (wide) cells.push({ chars: '', width: 0 });
  }
  return {
    isWrapped,
    length: cells.length,
    getCell: (x: number) => {
      const cell = cells[x];
      return cell ? { getChars: () => cell.chars, getWidth: () => cell.width } : undefined;
    },
  };
}

/** Minimal xterm terminal: records custom key handlers so shortcut routing can be driven. */
export class FakeTerminal {
  public cols = 120;
  public rows = 30;
  public readonly writes: string[] = [];
  public readonly element = new FakeElement('div');
  private bufferRows: Array<ReturnType<typeof fakeBufferLine>> = [];
  public readonly buffer = {
    active: {
      viewportY: 0,
      baseY: 0,
      getLine: (y: number) => this.bufferRows[y],
    },
  };
  /** Link providers the renderer registered, in order. */
  public readonly linkProviders: Array<{ provideLinks: (y: number, callback: (links: unknown) => void) => void }> = [];
  /** Lay out the buffer rows; `wrapped` marks a row that continues the one above it. */
  public setBufferRows(rows: Array<{ text: string; wrapped?: boolean }>): void {
    this.bufferRows = rows.map((row) => fakeBufferLine(row.text, row.wrapped === true));
  }
  public registerLinkProvider(provider: { provideLinks: (y: number, callback: (links: unknown) => void) => void }): { dispose: () => void } {
    this.linkProviders.push(provider);
    return { dispose: () => {} };
  }
  public customKeyHandler: ((event: KeyEventLike) => boolean) | null = null;
  public readonly addons: unknown[] = [];

  constructor(public readonly options: Record<string, unknown> = {}) {}

  public loadAddon(addon: unknown): void {
    this.addons.push(addon);
  }

  public open(): void {}
  public onDataHandler: ((data: string) => void) | null = null;
  public onData(handler?: (data: string) => void): { dispose: () => void } {
    if (handler) this.onDataHandler = handler;
    return { dispose: () => { if (this.onDataHandler === handler) this.onDataHandler = null; } };
  }
  /** Drive the xterm data event exactly as a user keystroke would. */
  public emitData(data: string): void {
    this.onDataHandler?.(data);
  }
  public onScroll(): { dispose: () => void } { return { dispose: () => {} }; }
  public attachCustomKeyEventHandler(handler: (event: KeyEventLike) => boolean): void {
    this.customKeyHandler = handler;
  }
  public write(data: string, callback?: () => void): void {
    this.writes.push(data);
    callback?.();
  }
  public reset(): void {}
  public dispose(): void {}
  /** How many times the renderer asked this terminal to take keyboard focus. */
  public focusCount = 0;
  public focus(): void { this.focusCount += 1; }
  public clear(): void {}
  public refresh(): void {}
  public scrollToBottom(): void {}
  public hasSelection(): boolean { return false; }
  public getSelection(): string { return ''; }
  public clearSelection(): void {}
  public resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
}

export class FakeFitAddon {
  public proposeDimensions(): { cols: number; rows: number } { return { cols: 120, rows: 30 }; }
  public dispose(): void {}
  public fit(): void {}
}

export interface StandaloneHarness {
  api: StandaloneApi;
  apiCalls: string[];
  /** Same calls as `apiCalls`, with their arguments, for payload assertions. */
  apiCallArgs: Array<{ name: string; args: unknown[] }>;
  elements: Map<string, FakeElement>;
  terminals: FakeTerminal[];
  webLinksHandlers: Array<(event: unknown, uri: string) => void>;
  container: FakeElement;
  mainPane: FakeElement;
  splitButton: FakeElement;
  contextMenu: FakeElement;
  standaloneRoot: FakeElement;
  tabLayoutButton: FakeElement;
  tabSidebarResizer: FakeElement;
  tabsRoot: FakeElement;
  /** The sidebar layout's tab strip (#terminalTabStrip): the selected project's tabs. */
  tabStrip: FakeElement;
  /** The wrap of one session wherever it lives: a sidebar row or a strip tab. */
  queryWrap: (sessionId: string) => FakeElement | null;
  windowKeydownListeners: Array<(event: KeyEventLike) => boolean | void>;
  documentKeydownListeners: Array<(event: KeyEventLike) => boolean | void>;
  /** Declare what `document.elementFromPoint` resolves to for the next pointer event. */
  setElementFromPoint: (el: FakeElement | null) => void;
  /** Dispatch a window-level pointer event through the renderer's own listeners. */
  dispatchWindowPointer: (type: string, event: Partial<KeyEventLike>) => void;
  /** Dispatch a window `focus` or `blur` event through the renderer's listeners. */
  dispatchWindowFocusBlur: (type: 'focus' | 'blur') => void;
  /** Update `document.hidden` and fire `visibilitychange` listeners. */
  setDocumentHidden: (hidden: boolean) => void;
  /** Toggle `body.af-quiet` (matching main's quiet-mode push) and reconcile cursorBlink. */
  setBodyQuiet: (quiet: boolean) => void;
  syncTerminalCursorBlink: () => void;
  focusMainPane: () => void;
  focusSplitPane: (paneId?: string) => void;
  assign(expression: string): void;
  read<T>(expression: string): T;
  processIncomingChunk: (viewState: unknown, chunk: Chunk, isSplit: boolean) => Promise<void>;
  terminalDataListeners: Array<(payload: unknown) => void>;
  terminalActivityListeners: Array<(payload: unknown) => void>;
  terminalSessionListeners: Array<(state: unknown) => void>;
  getSplitGeometry: () => SplitGeometry;
  applySplitRatio: (ratio?: number, resizePty?: boolean) => void;
  mountSplit: (sessionId: string, snapshot?: string, snapshotSeq?: number, focus?: boolean) => void;
  unmountSplit: (sessionId: string) => void;
  unmountAllSplits: () => void;
  reconcileSplitPanes: () => void;
  /** Answer every `window.confirm` from now on, recording the question it was asked. */
  setConfirmAnswer: (answer: boolean) => void;
  confirmMessages: string[];
  showContextMenu: (event: KeyEventLike & { clientX: number; clientY: number }, sessionId: string) => void;
  maxQueueBytes: number;
  maxQueueChunks: number;
  autoResyncBudget: number;
  /** Search the whole stubbed document, like `document.querySelectorAll`. */
  queryAll(selector: string): FakeElement[];
  /** Push a session broadcast through the renderer's `onTerminalSession` listener. */
  emitSession(state: unknown): void;
  /** Push a project-open request through the renderer's `onProjectOpenPicker` listener. */
  emitProjectPicker(payload: unknown): void;
  /** Deliver Main's "project list moved" notice through `onProjectInventoryChanged`. */
  emitProjectInventoryChanged(): void;
<<<<<<< HEAD
  emitProjectWebEvent(event: unknown): void;
  emitPersonalOwnerLockState(state: unknown): void;
  projectWebEventListeners: Array<(event: unknown) => void>;
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  emitProjectWebEvent(event: unknown): void;
  projectWebEventListeners: Array<(event: unknown) => void>;
=======
  /** Push a terminal data payload through the renderer's `onTerminalData` listener. */
  emitData(payload: unknown): void;
  /** Push a lightweight activity envelope through the renderer's `onTerminalActivity` listener. */
  emitActivity(payload: unknown): void;
  /** Replace the renderer's live `sessions` array (plain data only). */
  setSessions(list: unknown[]): void;
  getSessions(): Array<Record<string, unknown>>;
  setActiveId(id: string): void;
  getActiveId(): string;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  renderTabs: () => void;
  syncTerminalPool: (allSessions: unknown[], currentActiveId: string, snapshot?: string, snapshotThroughSeq?: number) => void;
  /** The read-only transcript preview mounted for a sleeping active session. */
  sleepPreview(): FakeElement | null;
  showCategoryPicker: (sessionId: string, anchorEl: FakeElement) => void;
  bridgeStatusListeners: Array<(report: unknown) => void>;
  emitBridgeStatus: (report: unknown) => void;
  renderBridgeChip: (report: unknown) => void;
  renderBridgeBanner: (report: unknown) => void;
  refreshBridgeStatus: () => Promise<void>;
  localStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
    clear: () => void;
  };
  /** Push a run-card projection through the renderer's `onRunCardState` listener. */
  runCardListeners: Array<(payload: unknown) => void>;
  emitRunCardState: (payload: unknown) => void;
  /** The capsule-brief dialog element (`#capsuleBriefDialog`). */
  capsuleBriefDialog: FakeElement;
  /** The Worker board header button (`#btnLeaderBoard`) and dialog (`#leaderBoardDialog`). */
  leaderBoardButton: FakeElement;
  leaderBoardDialog: FakeElement;
}

function computedStyle(): Record<string, string> {
  return new Proxy({}, {
    get: (_target, property) => (property === 'getPropertyValue' ? () => '' : ''),
  }) as Record<string, string>;
}

export function loadStandalone(options: {
  initialState?: unknown;
  contextMenuActions?: string[];
  popout?: boolean;
  search?: string;
  localStorage?: Record<string, string>;
  initialBridgeReport?: unknown;
  webglAddon?: unknown;
  hostOs?: { platform: string; release: string };
} = {}): StandaloneHarness {
  const elements = new Map<string, FakeElement>();
  // One focused element per page: a new page starts with none.
  FakeElement.focused = null;
  const elementById = (id: string): FakeElement => {
    if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
    return elements.get(id)!;
  };

  // The renderer captures element references at load time, so the tab-layout
  // nodes must exist before the script runs. The tree mirrors standalone.html:
  //   main.standalone > section.controls > #terminalTabs
  //                   > #tabsSidebarResizer
  //                   > #terminal
  const standaloneElement = new FakeElement('main');
<<<<<<< HEAD
  standaloneElement.className = 'standalone tabs-sidebar project-topbar-layout';
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  standaloneElement.className = 'standalone tabs-sidebar';
=======
  standaloneElement.className = 'standalone';
  // The header the sidebar's project chip lives in (`standalone.html`:
  // `main.standalone > header > div.heading`). It exists before the script runs because the
  // chip is appended to whatever heading is present at first paint.
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  const headerElement = new FakeElement('header');
  headerElement.className = 'project-topbar';
  const headingElement = new FakeElement('div');
  headingElement.className = 'heading';
  headerElement.appendChild(headingElement);
  const projectSelectWrapElement = elementById('projectSelectWrap');
  projectSelectWrapElement.className = 'project-select-wrap';
  const projectSelectTriggerElement = new FakeElement('button', 'projectSelectTrigger');
  projectSelectTriggerElement.registry = elements;
  elements.set('projectSelectTrigger', projectSelectTriggerElement);
  projectSelectTriggerElement.className = 'project-select-trigger';
  projectSelectTriggerElement.setAttribute('aria-expanded', 'false');
  const projectSelectDotElement = new FakeElement('span', 'projectSelectDot');
  projectSelectDotElement.registry = elements;
  elements.set('projectSelectDot', projectSelectDotElement);
  projectSelectDotElement.className = 'project-select-dot';
  const projectSelectLabelElement = new FakeElement('span', 'projectSelectLabel');
  projectSelectLabelElement.registry = elements;
  elements.set('projectSelectLabel', projectSelectLabelElement);
  projectSelectLabelElement.className = 'project-select-label';
  const projectSelectCountElement = new FakeElement('span', 'projectSelectCount');
  projectSelectCountElement.registry = elements;
  elements.set('projectSelectCount', projectSelectCountElement);
  projectSelectCountElement.className = 'project-select-count';
  projectSelectCountElement.hidden = true;
  projectSelectTriggerElement.append(projectSelectDotElement, projectSelectLabelElement, projectSelectCountElement);
  const projectTriggerColorElement = new FakeElement('input', 'projectTriggerColorInput');
  projectTriggerColorElement.registry = elements;
  elements.set('projectTriggerColorInput', projectTriggerColorElement);
  projectTriggerColorElement.className = 'terminal-tab-project-color';
  projectSelectWrapElement.append(projectSelectTriggerElement, projectTriggerColorElement);
  headerElement.appendChild(projectSelectWrapElement);
  const projectSelectPathHintElement = new FakeElement('span', 'projectSelectPathHint');
  projectSelectPathHintElement.registry = elements;
  elements.set('projectSelectPathHint', projectSelectPathHintElement);
  projectSelectPathHintElement.className = 'project-select-path-hint';
  projectSelectPathHintElement.hidden = true;
  headerElement.appendChild(projectSelectPathHintElement);
  const headerActionsElement = new FakeElement('div');
  headerActionsElement.className = 'header-actions';
  headerElement.appendChild(headerActionsElement);
  standaloneElement.appendChild(headerElement);
  const projectSelectBackdropElement = elementById('projectSelectBackdrop');
  projectSelectBackdropElement.className = 'project-select-backdrop';
  projectSelectBackdropElement.hidden = true;
  standaloneElement.appendChild(projectSelectBackdropElement);
  const controlsElement = new FakeElement('section', 'projectSelectPopover');
  controlsElement.registry = elements;
  elements.set('projectSelectPopover', controlsElement);
  controlsElement.className = 'controls project-select-popover';
  standaloneElement.appendChild(controlsElement);
  const tabsRootElement = elementById('terminalTabs');
  controlsElement.appendChild(tabsRootElement);
  const tabSidebarResizerElement = elementById('tabsSidebarResizer');
  standaloneElement.appendChild(tabSidebarResizerElement);
  const tabStripElement = elementById('terminalTabStrip');
  standaloneElement.appendChild(tabStripElement);
  const forMeUnlockBannerElement = elementById('forMeUnlockBanner');
  forMeUnlockBannerElement.hidden = true;
  forMeUnlockBannerElement.appendChild(elementById('forMeUnlockBannerText'));
  forMeUnlockBannerElement.appendChild(elementById('forMeBannerLockNow'));
  standaloneElement.appendChild(forMeUnlockBannerElement);
  const forMeApprovalOverlayElement = elementById('forMeApprovalOverlay');
  forMeApprovalOverlayElement.style.display = 'none';
  forMeApprovalOverlayElement.setAttribute('role', 'dialog');
  forMeApprovalOverlayElement.setAttribute('aria-modal', 'true');
  forMeApprovalOverlayElement.append(
    elementById('forMeApprovalPendingCount'),
    elementById('forMeApprovalAgent'),
    elementById('forMeApprovalAction'),
    elementById('forMeApprovalTab'),
    elementById('forMeApprovalUrlRow'),
    elementById('forMeApprovalUrl'),
    elementById('forMeApprovalDeny'),
    elementById('forMeApprovalApprove'),
  );
  standaloneElement.appendChild(forMeApprovalOverlayElement);
  standaloneElement.appendChild(elementById('terminal'));
  standaloneElement.appendChild(elementById('terminal-main'));

  // Context-menu rows must exist before the script runs: the renderer binds its
  // single delegated click handler to whatever `.context-item`s are present at
  // load time (exactly as standalone.html provides them).
  const contextMenuElement = elementById('tabContextMenu');
  for (const action of options.contextMenuActions ?? []) {
    const item = new FakeElement('div');
    item.className = 'context-item';
    item.setAttribute('data-action', action);
    item.appendChild(new FakeElement('span'));
    contextMenuElement.appendChild(item);
  }
  standaloneElement.appendChild(elementById('categoryPickerPopover'));
  // The capsule picker the tab context menu opens. It is read by id at open time and filled
  // with created nodes, exactly like the category picker beside it.
  standaloneElement.appendChild(elementById('capsulePickerPopover'));
  // The project-open modal Main's push drives. The renderer reads its fields by id at
  // push time — exactly as standalone.html declares them — so the subtree exists here the
  // same way the other popovers do.
  const projectOpenOverlayElement = elementById('projectOpenOverlay');
  const projectOpenModalElement = new FakeElement('div');
  projectOpenModalElement.className = 'project-open-modal';
  projectOpenOverlayElement.appendChild(projectOpenModalElement);
  projectOpenModalElement.appendChild(elementById('projectOpenTitle'));
  projectOpenModalElement.appendChild(elementById('projectOpenInput'));
  projectOpenModalElement.appendChild(elementById('projectOpenResults'));
  const projectOpenActionsElement = new FakeElement('div');
  projectOpenActionsElement.className = 'project-open-actions';
  projectOpenActionsElement.appendChild(elementById('projectOpenFolder'));
  projectOpenActionsElement.appendChild(elementById('projectOpenCancel'));
  projectOpenModalElement.appendChild(projectOpenActionsElement);
  standaloneElement.appendChild(projectOpenOverlayElement);
  // The capsule-brief dialog mirrors standalone.html's markup: one dialog whose
  // named fields the renderer reads by id at open time.
  const capsuleBriefDialogElement = elementById('capsuleBriefDialog');
  const capsuleBriefModalElement = new FakeElement('div');
  capsuleBriefModalElement.className = 'capsule-brief-modal';
  capsuleBriefDialogElement.appendChild(capsuleBriefModalElement);
  capsuleBriefModalElement.appendChild(elementById('capsuleBriefTitle'));
  capsuleBriefModalElement.appendChild(elementById('capsuleBriefUrl'));
  capsuleBriefModalElement.appendChild(elementById('capsuleBriefSite'));
  capsuleBriefModalElement.appendChild(elementById('capsuleBriefTheme'));
  capsuleBriefModalElement.appendChild(elementById('capsuleBriefRules'));
  capsuleBriefModalElement.appendChild(elementById('capsuleBriefError'));
  const capsuleBriefActionsElement = new FakeElement('div');
  capsuleBriefActionsElement.className = 'capsule-brief-actions';
  capsuleBriefModalElement.appendChild(capsuleBriefActionsElement);
  capsuleBriefActionsElement.appendChild(elementById('capsuleBriefSave'));
  capsuleBriefActionsElement.appendChild(elementById('capsuleBriefClear'));
  capsuleBriefActionsElement.appendChild(elementById('capsuleBriefCancel'));
  standaloneElement.appendChild(capsuleBriefDialogElement);
  // The Worker board: Manager-only header button plus its dialog, as standalone.html declares
  // them. The renderer reads every node by id when the board opens.
  const leaderBoardButtonElement = elementById('btnLeaderBoard');
  leaderBoardButtonElement.style.display = 'none';
  headerActionsElement.appendChild(leaderBoardButtonElement);
  const leaderBoardDialogElement = elementById('leaderBoardDialog');
  const leaderBoardModalElement = new FakeElement('div');
  leaderBoardModalElement.className = 'leader-board-modal';
  leaderBoardDialogElement.appendChild(leaderBoardModalElement);
  leaderBoardModalElement.appendChild(elementById('leaderBoardTitle'));
  leaderBoardModalElement.appendChild(elementById('leaderBoardAttention'));
  leaderBoardModalElement.appendChild(elementById('leaderBoardClose'));
  leaderBoardModalElement.appendChild(elementById('leaderBoardBody'));
  standaloneElement.appendChild(leaderBoardDialogElement);
  const tabLayoutButtonElement = elementById('btnTerminalTabLayout');

  const documentKeydownListeners: Array<(event: KeyEventLike) => boolean | void> = [];
  const documentClickListeners: Array<(event: KeyEventLike) => boolean | void> = [];
  const documentVisibilityListeners: Array<() => void> = [];
  // What `document.elementFromPoint` resolves to, set per test by `setElementFromPoint`.
  // Every stub element reports the same `getBoundingClientRect`, so coordinates cannot
  // discriminate between rows; declaring the hit instead keeps the renderer's own
  // `closest()` walk — the part that decides drop target vs. no drop — fully exercised.
  let elementFromPointHit: FakeElement | null = null;
  const documentBodyElement = new FakeElement('body', 'body');
  const documentStub = {
    getElementById: (id: string) => {
      if (standaloneElement.elementId === id) return standaloneElement;
      const found = standaloneElement.querySelector('#' + id);
      if (found) return found;
      if (elements.has(id)) return elements.get(id)!;
      const created = new FakeElement('div', id);
      created.registry = elements;
      elements.set(id, created);
      return created;
    },
    createElement: (tagName: string) => {
      const el = new FakeElement(tagName);
      el.registry = elements;
      return el;
    },
    createTextNode: (text: string) => ({ textContent: text }),
    body: documentBodyElement,
    documentElement: new FakeElement('html', 'html'),
    head: new FakeElement('head', 'head'),
    elementFromPoint: () => elementFromPointHit,
    addEventListener: (type: string, listener: (event: KeyEventLike) => boolean | void) => {
      if (type === 'keydown') documentKeydownListeners.push(listener);
      else if (type === 'click') documentClickListeners.push(listener);
      else if (type === 'visibilitychange') documentVisibilityListeners.push(listener as unknown as () => void);
    },
    removeEventListener: (type: string, listener: (event: KeyEventLike) => boolean | void) => {
      if (type === 'keydown') {
        const index = documentKeydownListeners.indexOf(listener);
        if (index >= 0) documentKeydownListeners.splice(index, 1);
      } else if (type === 'click') {
        const index = documentClickListeners.indexOf(listener);
        if (index >= 0) documentClickListeners.splice(index, 1);
      } else if (type === 'visibilitychange') {
        const index = documentVisibilityListeners.indexOf(listener as unknown as () => void);
        if (index >= 0) documentVisibilityListeners.splice(index, 1);
      }
    },
    get activeElement() {
      const focused = FakeElement.focused;
      if (!focused) return documentBodyElement;
      let top: FakeElement = focused;
      while (top.parent) top = top.parent;
      return top === standaloneElement || top === documentBodyElement ? focused : documentBodyElement;
    },
    querySelector: (selector: string) => {
      if (selector === '.standalone' || selector === 'main.standalone' || selector === 'main' || standaloneElement.matches(selector)) {
        return standaloneElement;
      }
      return standaloneElement.querySelector(selector) ?? documentBodyElement.querySelector(selector);
    },
    querySelectorAll: (selector: string) => [
      ...standaloneElement.querySelectorAll(selector),
      ...documentBodyElement.querySelectorAll(selector),
    ],
    readyState: 'complete',
    hidden: false,
  };

  const windowKeydownListeners: Array<(event: KeyEventLike) => boolean | void> = [];
  const windowPointerListeners: Array<{ type: string; listener: (event: KeyEventLike) => boolean | void }> = [];
  const windowFocusBlurListeners: Array<{ type: 'focus' | 'blur'; listener: () => void }> = [];
  const terminals: FakeTerminal[] = [];
  const webLinksHandlers: Array<(event: unknown, uri: string) => void> = [];
  const confirmMessages: string[] = [];
  let confirmAnswer = true;
  const windowStub: Record<string, unknown> = {
    confirm: (message: string) => {
      confirmMessages.push(String(message));
      return confirmAnswer;
    },
    document: documentStub,
    location: { search: options.search ?? (options.popout ? '?mode=popout' : ''), href: 'file:///standalone.html', origin: 'file://' },
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: (type: string, listener: (event: KeyEventLike) => boolean | void) => {
      if (type === 'keydown') windowKeydownListeners.push(listener);
      // The strip drags with pointer events bound on `window`, so those listeners have to
      // be captured as well: without them the gesture the renderer actually ships cannot
      // be driven from a test at all.
      else if (type === 'pointermove' || type === 'pointerup' || type === 'pointercancel') {
        windowPointerListeners.push({ type, listener });
      } else if (type === 'focus' || type === 'blur') {
        windowFocusBlurListeners.push({ type, listener: listener as unknown as () => void });
      }
    },
    removeEventListener: (type: string, listener: (event: KeyEventLike) => boolean | void) => {
      if (type === 'focus' || type === 'blur') {
        const index = windowFocusBlurListeners.findIndex(
          (entry) => entry.type === type && entry.listener === (listener as unknown as () => void),
        );
        if (index >= 0) windowFocusBlurListeners.splice(index, 1);
      }
    },
    requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    localStorage: (() => {
      const storage = new Map<string, string>();
      if (options.localStorage) {
        for (const [k, v] of Object.entries(options.localStorage)) {
          storage.set(k, String(v));
        }
      }
      return {
        getItem: (key: string) => (storage.has(String(key)) ? storage.get(String(key))! : null),
        setItem: (key: string, value: string) => { storage.set(String(key), String(value)); },
        removeItem: (key: string) => { storage.delete(String(key)); },
        clear: () => { storage.clear(); },
        get length() { return storage.size; },
        key: (index: number) => [...storage.keys()][index] ?? null,
      };
    })(),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => computedStyle(),
  };
  windowStub.window = windowStub;
  const terminalDataListeners: Array<(payload: unknown) => void> = [];
  const terminalSessionListeners: Array<(state: unknown) => void> = [];
  const terminalActivityListeners: Array<(payload: unknown) => void> = [];
  const projectPickerListeners: Array<(payload: unknown) => void> = [];
  const projectInventoryListeners: Array<() => void> = [];
<<<<<<< HEAD
  const projectWebEventListeners: Array<(event: unknown) => void> = [];
  const personalOwnerLockListeners: Array<(state: unknown) => void> = [];
  let personalOwnerLockState: unknown = { pendingRequests: [], activeGrants: [] };
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  const projectWebEventListeners: Array<(event: unknown) => void> = [];
=======
  const bridgeStatusListeners: Array<(report: unknown) => void> = [];
  const runCardListeners: Array<(payload: unknown) => void> = [];
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  const bridgeTarget: Record<string, unknown> = {
    getTerminalDelta: async () => null,
    splitTerminal: async () => '',
    unsplitTerminal: async () => undefined,
    syncTerminalView: async () => null,
    getFullBuffer: async () => null,
    sleepTerminal: async () => true,
    wakeTerminal: async () => true,
    setCategory: async () => true,
    listCapsules: async () => ({ activeCapsuleId: '', capsules: [] as unknown[] }),
    assignTerminalProject: async (sessionId: string, projectId: string) => ({ ok: true, sessionId, projectId, ownerKey: `project:${projectId}` }),
    // Boot payload for the sidebar/tab-layout prefs, as GET_INITIAL_STATE returns it.
    getInitialState: async () => options.initialState,
    // Capture push-channel listeners so tests can drive the data/session flow.
    onTerminalData: (listener: (payload: unknown) => void) => { terminalDataListeners.push(listener); },
    onTerminalActivity: (listener: (payload: unknown) => void) => { terminalActivityListeners.push(listener); },
    onTerminalSession: (listener: (state: unknown) => void) => { terminalSessionListeners.push(listener); },
    // The project-open push channel: listeners are captured so a test can deliver the
    // requestId exactly as Main's send would.
    onProjectOpenPicker: (listener: (payload: unknown) => void) => { projectPickerListeners.push(listener); },
    onProjectInventoryChanged: (listener: () => void) => { projectInventoryListeners.push(listener); },
<<<<<<< HEAD
    onProjectWebEvent: (listener: (event: unknown) => void) => { projectWebEventListeners.push(listener); },
    personalOwnerLock: {
      getState: async () => personalOwnerLockState,
      approve: async () => ({ ok: true }),
      deny: async () => ({ ok: true }),
      lockNow: async () => ({ ok: true, revokedCount: 0 }),
      onStateChanged: (listener: (state: unknown) => void) => {
        personalOwnerLockListeners.push(listener);
        return () => {
          const idx = personalOwnerLockListeners.indexOf(listener);
          if (idx >= 0) personalOwnerLockListeners.splice(idx, 1);
        };
      },
    },
    listProjects: async () => ({ candidates: [] as unknown[], stored: [] as unknown[] }),
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    onProjectWebEvent: (listener: (event: unknown) => void) => { projectWebEventListeners.push(listener); },
    listProjects: async () => ({ candidates: [] as unknown[], stored: [] as unknown[] }),
=======
    listProjects: async () => ({ candidates: [] as unknown[] }),
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    answerProjectOpenPicker: async () => ({ status: 'ACCEPTED' }),
    getBridgeStatus: async () => options.initialBridgeReport ?? {
      active: true,
      port: 20129,
      clientCount: 1,
      tabCount: 1,
      inspecting: false,
      health: 'listening',
      state: 'listening',
      record: { present: true, stale: false },
      clientFailures: { count: 0 },
    },
    onBridgeStatus: (listener: (report: unknown) => void) => {
      bridgeStatusListeners.push(listener);
      return () => {
        const idx = bridgeStatusListeners.indexOf(listener);
        if (idx >= 0) bridgeStatusListeners.splice(idx, 1);
      };
    },
    // The run-card push channel and its control route: listeners are captured so a
    // test can deliver the `{ runs }` projection exactly as Main's fan-out would.
    onRunCardState: (listener: (payload: unknown) => void) => {
      runCardListeners.push(listener);
      return () => {
        const idx = runCardListeners.indexOf(listener);
        if (idx >= 0) runCardListeners.splice(idx, 1);
      };
    },
    runControl: async () => ({ ok: true, op: 'cancel', at: Date.now() }),
    capsuleGetBrief: async () => ({ ok: true, capsuleId: '', brief: null }),
    capsuleSetBrief: async () => ({ ok: true, capsuleId: '', brief: null }),
    openInVSCode: async () => undefined,
    // A project's Web Hub dock/hide; state-shaped so a docked project reads as live.
    projectWeb: async (payload?: { op?: string; projectId?: string }) => {
      const id = payload && payload.projectId ? payload.projectId : '';
      if (id && (payload?.op === 'dock' || payload?.op === 'detach')) return { projects: { [id]: { live: true } } };
      return { projects: {} };
    },
    ...(options.hostOs ? { hostOs: options.hostOs } : {}),
  };
  // The renderer wires its whole preload bridge at load time, so unimplemented members are no-ops.
  // Every invocation is recorded so a test can prove which bridge calls a flow actually made.
  const apiCalls: string[] = [];
  const apiCallArgs: Array<{ name: string; args: unknown[] }> = [];
  const recordCall = (name: string, fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]): unknown => {
      apiCalls.push(name);
      apiCallArgs.push({ name, args });
      return fn(...args);
    };
  const api = new Proxy(bridgeTarget, {
    get: (target, property) => {
      if (typeof property !== 'string') return () => undefined;
      if (property in target) {
        const member = target[property];
        return typeof member === 'function'
          ? recordCall(property, member as (...args: unknown[]) => unknown)
          : member;
      }
      return recordCall(property, () => undefined);
    },
    set: (target, property, value) => {
      target[String(property)] = value;
      return true;
    },
  }) as unknown as StandaloneApi;
  windowStub.antifanStandalone = api;

  class TerminalGlobal extends FakeTerminal {
    constructor(options: Record<string, unknown> = {}) {
      super(options);
      terminals.push(this);
    }
  }
  class FitAddonGlobal extends FakeFitAddon {}
  type LinkHandler = (event: unknown, uri: string) => void;
  class WebLinksAddonGlobal {
    constructor(public readonly handler: LinkHandler) {
      webLinksHandlers.push(this.handler);
    }
    public dispose(): void {}
  }
  windowStub.WebLinksAddon = { WebLinksAddon: WebLinksAddonGlobal };
  if (options.webglAddon !== undefined) {
    windowStub.WebglAddon = options.webglAddon;
  }

  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    requestAnimationFrame: windowStub.requestAnimationFrame,
    cancelAnimationFrame: windowStub.cancelAnimationFrame,
    URLSearchParams,
    URL,
    TextEncoder,
    TextDecoder,
    Buffer,
    performance,
    crypto: { randomUUID: () => `renderer-test-${terminals.length}` },
    Terminal: TerminalGlobal,
    FitAddon: { FitAddon: FitAddonGlobal },
    ...(options.webglAddon !== undefined ? { WebglAddon: options.webglAddon } : {}),
  });

  // The shipped link matcher, so the renderer's link provider runs against the real module.
  const fileLinksPath = path.join(RENDERER_DIR, 'terminal-file-links.js');
  if (fs.existsSync(fileLinksPath)) {
    vm.runInContext(fs.readFileSync(fileLinksPath, 'utf8'), context, { filename: 'terminal-file-links.js' });
    for (const name of ['findTerminalFileLinks', 'findTerminalFileLinkRanges']) {
      const value = (windowStub as unknown as Record<string, unknown>)[name];
      if (value) (context as unknown as Record<string, unknown>)[name] = value;
    }
  }

  const sessionActivityPath = path.join(RENDERER_DIR, 'session-activity.js');
  if (fs.existsSync(sessionActivityPath)) {
    vm.runInContext(fs.readFileSync(sessionActivityPath, 'utf8'), context, { filename: 'session-activity.js' });
    if (windowStub.SessionActivityTracker) {
      (context as unknown as Record<string, unknown>).SessionActivityTracker = windowStub.SessionActivityTracker;
    }
    if (windowStub.sessionActivityLevel) {
      (context as unknown as Record<string, unknown>).sessionActivityLevel = windowStub.sessionActivityLevel;
    }
  }

  const webglLruPath = path.join(RENDERER_DIR, 'terminal-webgl-lru.js');
  if (fs.existsSync(webglLruPath)) {
    vm.runInContext(fs.readFileSync(webglLruPath, 'utf8'), context, { filename: 'terminal-webgl-lru.js' });
    if (windowStub.TerminalWebglLru) {
      (context as unknown as Record<string, unknown>).TerminalWebglLru = windowStub.TerminalWebglLru;
    }
  }

  const pendingQueuePath = path.join(RENDERER_DIR, 'terminal-pending-queue.js');
  if (fs.existsSync(pendingQueuePath)) {
    vm.runInContext(fs.readFileSync(pendingQueuePath, 'utf8'), context, { filename: 'terminal-pending-queue.js' });
    for (const name of ['TerminalPendingQueue', 'DEFAULT_MAX_PENDING_CHARS', 'ACTIVITY_TRUNCATION_THRESHOLD_CHARS']) {
      const value = (windowStub as unknown as Record<string, unknown>)[name];
      if (value !== undefined) (context as unknown as Record<string, unknown>)[name] = value;
    }
  }

  const terminalOptionsPath = path.join(RENDERER_DIR, 'terminal-options.js');
  if (fs.existsSync(terminalOptionsPath)) {
    vm.runInContext(fs.readFileSync(terminalOptionsPath, 'utf8'), context, { filename: 'terminal-options.js' });
    for (const name of [
      'DEFAULT_TERMINAL_SCROLLBACK',
      'parseWindowsBuildNumber',
      'resolveWindowsPtyOption',
      'resolveTerminalScrollback',
      'buildTerminalOptions',
      'shouldTerminalCursorBlink',
    ]) {
      const value = (windowStub as unknown as Record<string, unknown>)[name];
      if (value !== undefined) (context as unknown as Record<string, unknown>)[name] = value;
    }
  }

  const paneParkingPath = path.join(RENDERER_DIR, 'terminal-pane-parking.js');
  if (fs.existsSync(paneParkingPath)) {
    vm.runInContext(fs.readFileSync(paneParkingPath, 'utf8'), context, { filename: 'terminal-pane-parking.js' });
    for (const name of ['selectParkedTerminalPanes', 'TERMINAL_PANE_PARK_DELAY_MS']) {
      const value = (windowStub as unknown as Record<string, unknown>)[name];
      if (value !== undefined) (context as unknown as Record<string, unknown>)[name] = value;
    }
  }

  vm.runInContext(fs.readFileSync(STANDALONE_PATH, 'utf8'), context, { filename: 'standalone.js' });

  const read = <T>(expression: string): T => vm.runInContext(expression, context) as T;

  return {
    api,
    apiCalls,
    apiCallArgs,
    elements,
    terminals,
    webLinksHandlers,
    container: elementById('terminal'),
    mainPane: elementById('terminal-main'),
    splitButton: elementById('btnSplitTerminal'),
    contextMenu: elementById('tabContextMenu'),
    standaloneRoot: standaloneElement,
    tabLayoutButton: tabLayoutButtonElement,
    tabSidebarResizer: tabSidebarResizerElement,
    tabsRoot: tabsRootElement,
    tabStrip: tabStripElement,
    queryWrap: (sessionId: string) => {
      const selector = `.terminal-tab-wrap[data-session-id="${sessionId}"]`;
      return tabsRootElement.querySelector(selector) ?? tabStripElement.querySelector(selector);
    },
    windowKeydownListeners,
    documentKeydownListeners,
    setElementFromPoint: (el: FakeElement | null) => {
      elementFromPointHit = el;
    },
    dispatchWindowPointer: (type: string, event: Partial<KeyEventLike>) => {
      const payload: KeyEventLike = { key: '', preventDefault: () => {}, stopPropagation: () => {}, ...event };
      for (const entry of [...windowPointerListeners]) {
        if (entry.type === type) entry.listener(payload);
      }
    },
    dispatchWindowFocusBlur: (type: 'focus' | 'blur') => {
      for (const entry of [...windowFocusBlurListeners]) {
        if (entry.type === type) entry.listener();
      }
    },
    setDocumentHidden: (hidden: boolean) => {
      documentStub.hidden = hidden;
      for (const listener of [...documentVisibilityListeners]) {
        listener();
      }
    },
    setBodyQuiet: (quiet: boolean) => {
      documentBodyElement.classList.toggle('af-quiet', quiet);
      read<() => void>('syncTerminalCursorBlink')();
    },
    syncTerminalCursorBlink: read<() => void>('syncTerminalCursorBlink'),
    focusMainPane: read<() => void>('focusMainPane'),
    focusSplitPane: read<(paneId?: string) => void>('focusSplitPane'),
    assign: (expression: string) => {
      vm.runInContext(expression, context);
    },
    read,
    processIncomingChunk: read<StandaloneHarness['processIncomingChunk']>('processIncomingChunk').bind(null) as StandaloneHarness['processIncomingChunk'],
    terminalDataListeners,
    terminalActivityListeners,
    terminalSessionListeners,
    getSplitGeometry: read<StandaloneHarness['getSplitGeometry']>('getSplitGeometry'),
    applySplitRatio: read<StandaloneHarness['applySplitRatio']>('applySplitRatio'),
    mountSplit: read<StandaloneHarness['mountSplit']>('mountSplit'),
    unmountSplit: read<StandaloneHarness['unmountSplit']>('unmountSplit'),
    unmountAllSplits: read<StandaloneHarness['unmountAllSplits']>('unmountAllSplits'),
    reconcileSplitPanes: read<StandaloneHarness['reconcileSplitPanes']>('reconcileSplitPanes'),
    setConfirmAnswer: (answer: boolean) => {
      confirmAnswer = answer;
    },
    confirmMessages,
    showContextMenu: read<StandaloneHarness['showContextMenu']>('showContextMenu'),
    maxQueueBytes: read<number>('MAX_RECOVERY_QUEUE_BYTES'),
    maxQueueChunks: read<number>('MAX_RECOVERY_QUEUE_CHUNKS'),
    autoResyncBudget: read<number>('AUTO_RESYNC_MAX_PER_WINDOW'),
    queryAll: (selector: string) => [...standaloneElement.querySelectorAll(selector), ...documentStub.body.querySelectorAll(selector)],
    emitSession: (state: unknown) => {
      for (const listener of [...terminalSessionListeners]) listener(state);
    },
    emitData: (payload: unknown) => {
      for (const listener of [...terminalDataListeners]) listener(payload);
    },
    emitActivity: (payload: unknown) => {
      for (const listener of [...terminalActivityListeners]) listener(payload);
    },
    emitProjectPicker: (payload: unknown) => {
      for (const listener of [...projectPickerListeners]) listener(payload);
    },
    emitProjectInventoryChanged: () => {
      for (const listener of [...projectInventoryListeners]) listener();
    },
    setSessions: (list: unknown[]) => {
      vm.runInContext(`sessions = ${JSON.stringify(list)};`, context);
    },
<<<<<<< HEAD
    emitPersonalOwnerLockState: (state: unknown) => {
      personalOwnerLockState = state;
      for (const listener of [...personalOwnerLockListeners]) listener(state);
    },
    projectWebEventListeners,
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    projectWebEventListeners,
=======
    getSessions: () => read<Array<Record<string, unknown>>>('sessions'),
    setActiveId: (id: string) => {
      vm.runInContext(`activeId = ${JSON.stringify(id)};`, context);
    },
    getActiveId: () => read<string>('activeId'),
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    renderTabs: read<StandaloneHarness['renderTabs']>('renderTabs'),
    syncTerminalPool: read<StandaloneHarness['syncTerminalPool']>('syncTerminalPool'),
    sleepPreview: () => read<FakeElement | null>('sleepPreviewEl'),
    showCategoryPicker: read<StandaloneHarness['showCategoryPicker']>('showCategoryPicker'),
    bridgeStatusListeners,
    emitBridgeStatus: (report: unknown) => {
      for (const listener of [...bridgeStatusListeners]) listener(report);
    },
    renderBridgeChip: (report: unknown) => read<(report: unknown) => void>('renderBridgeChip')(report),
    renderBridgeBanner: (report: unknown) => read<(report: unknown) => void>('renderBridgeBanner')(report),
    refreshBridgeStatus: () => read<() => Promise<void>>('refreshBridgeStatus')(),
    runCardListeners,
    emitRunCardState: (payload: unknown) => {
      for (const listener of [...runCardListeners]) listener(payload);
    },
    capsuleBriefDialog: capsuleBriefDialogElement,
    leaderBoardButton: leaderBoardButtonElement,
    leaderBoardDialog: leaderBoardDialogElement,
    localStorage: windowStub.localStorage as StandaloneHarness['localStorage'],
  };
}

/** A view state shaped like the renderer's own pane records. */
export function createViewState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'test-s1',
    term: new FakeTerm(),
    paneEl: new FakeElement('div', 'pane-test-s1'),
    lastRenderedSeq: 0,
    sessionGeneration: 1,
    hydrationEpoch: 0,
    activeHydratingEpoch: null,
    liveQueue: [],
    syncState: 'READY' as SyncState,
    isFetchingDelta: false,
    pendingWriteAckSeq: 0,
    lastAckedSeq: 0,
    gapCount: 0,
    resyncCount: 0,
    degradedCount: 0,
    isUserScrolledUp: false,
    writeTarget: null,
    ...overrides,
  };
}

export function deltaChunks(from: number, to: number): Array<{ seq: number; data: string }> {
  return Array.from({ length: to - from + 1 }, (_unused, offset) => ({ seq: from + offset, data: `delta-${from + offset}` }));
}

/**
 * Right-click a project section header and click the menu row whose text starts with
 * `labelPrefix`. Returns the labels the menu offered, so a test can also assert what is absent.
 */
export function pickHeaderMenuItem(harness: StandaloneHarness, header: FakeElement, labelPrefix: string | null): string[] {
  header.dispatch('contextmenu', { clientX: 20, clientY: 20 } as never);
  const rows = harness.queryAll('.context-item[role="menuitem"]');
  const labels = rows.map((row) => row.textContent);
  if (labelPrefix !== null) {
    const row = rows.find((candidate) => candidate.textContent.startsWith(labelPrefix));
    assert.ok(row, `the header menu offers "${labelPrefix}" (offered: ${labels.join(' | ')})`);
    row.dispatch('click');
  }
  return labels;
}
