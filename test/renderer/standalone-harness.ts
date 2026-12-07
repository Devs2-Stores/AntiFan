/**
 * Shared harness for driving `src/renderer/standalone.js` under Node.
 *
 * The renderer is a plain browser script with no module boundary, so tests load it into a vm
 * context whose DOM and preload-bridge surfaces are stubbed. Everything the renderer itself
 * contains (project grouping, Web Hub strip, picker modal, resizer, key handlers) then runs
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
 * isolated build directories whose depth differs from the default `.compiled/`.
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

export interface StandaloneApi {
  openProject: (projectId?: string, options?: { pickFolder?: boolean }) => Promise<unknown>;
  listProjects: () => Promise<{ candidates: unknown[]; stored?: unknown[] }>;
  answerProjectOpenPicker: (payload: unknown) => Promise<unknown>;
  onProjectOpenPicker: (listener: (payload: unknown) => void) => unknown;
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
  [key: string]: unknown;
}

export interface KeyEventLike {
  key: string;
  type?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  button?: number;
  preventDefault: () => void;
  stopPropagation: () => void;
  target?: unknown;
  clipboardData?: { getData: (type: string) => string };
}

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
  public dataset: Record<string, string> = {};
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

  public [Symbol.for('nodejs.util.inspect.custom')](): string {
    const id = this.elementId ? `#${this.elementId}` : '';
    const name = this.className ? `.${this.className.split(/\s+/).filter(Boolean).join('.')}` : '';
    return `<${this.tagName}${id}${name}>`;
  }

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

  public get parentNode(): FakeElement | null {
    return this.parent;
  }

  public get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  public get lastChild(): FakeElement | null {
    return this.children[this.children.length - 1] ?? null;
  }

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

  public static focused: FakeElement | null = null;

  public focus(): void {
    FakeElement.focused = this;
  }

  public blur(): void {
    if (FakeElement.focused === this) FakeElement.focused = null;
  }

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

  public getClientRects(): unknown[] {
    if (this.style.display === 'none' || this.hidden) return [];
    if (this.classes.has('project-select-popover') && !this.classes.has('is-open')) return [];
    return [{}];
  }

  private descendants(): FakeElement[] {
    const found: FakeElement[] = [];
    for (const child of this.children) {
      if (!(child instanceof FakeElement)) continue;
      found.push(child, ...child.descendants());
    }
    return found;
  }
}

export interface StandaloneHarness {
  api: StandaloneApi;
  apiCalls: string[];
  apiCallArgs: Array<{ name: string; args: unknown[] }>;
  elements: Map<string, FakeElement>;
  container: FakeElement;
  standaloneRoot: FakeElement;
  tabSidebarResizer: FakeElement;
  tabsRoot: FakeElement;
  tabStrip: FakeElement;
  windowKeydownListeners: Array<(event: KeyEventLike) => boolean | void>;
  documentKeydownListeners: Array<(event: KeyEventLike) => boolean | void>;
  setElementFromPoint: (el: FakeElement | null) => void;
  dispatchWindowPointer: (type: string, event: Partial<KeyEventLike>) => void;
  dispatchWindowFocusBlur: (type: 'focus' | 'blur') => void;
  setDocumentHidden: (hidden: boolean) => void;
  assign(expression: string): void;
  read<T>(expression: string): T;
  setConfirmAnswer: (answer: boolean) => void;
  confirmMessages: string[];
  queryAll(selector: string): FakeElement[];
  emitProjectPicker(payload: unknown): void;
  emitProjectInventoryChanged(): void;
  emitProjectWebEvent(event: unknown): void;
  emitPersonalOwnerLockState(state: unknown): void;
  projectWebEventListeners: Array<(event: unknown) => void>;
  renderTabs: () => void;
  localStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
    clear: () => void;
  };
}

function computedStyle(): Record<string, string> {
  return new Proxy({}, {
    get: (_target, property) => (property === 'getPropertyValue' ? () => '' : ''),
  }) as Record<string, string>;
}

export function loadStandalone(options: {
  initialState?: unknown;
  search?: string;
  localStorage?: Record<string, string>;
} = {}): StandaloneHarness {
  const elements = new Map<string, FakeElement>();
  FakeElement.focused = null;
  const elementById = (id: string): FakeElement => {
    if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
    return elements.get(id)!;
  };

  const standaloneElement = new FakeElement('main');
  standaloneElement.className = 'standalone tabs-sidebar project-topbar-layout';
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
  headerActionsElement.appendChild(elementById('btnRestartApp'));
  headerActionsElement.appendChild(elementById('btnToggleAnimations'));
  headerActionsElement.appendChild(elementById('btnFullscreenHeader'));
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

  const documentKeydownListeners: Array<(event: KeyEventLike) => boolean | void> = [];
  const documentClickListeners: Array<(event: KeyEventLike) => boolean | void> = [];
  const documentVisibilityListeners: Array<() => void> = [];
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
  const confirmMessages: string[] = [];
  let confirmAnswer = true;
  const windowStub: Record<string, unknown> = {
    confirm: (message: string) => {
      confirmMessages.push(String(message));
      return confirmAnswer;
    },
    document: documentStub,
    location: { search: options.search ?? '', href: 'file:///standalone.html', origin: 'file://' },
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: (type: string, listener: (event: KeyEventLike) => boolean | void) => {
      if (type === 'keydown') windowKeydownListeners.push(listener);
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

  const projectPickerListeners: Array<(payload: unknown) => void> = [];
  const projectInventoryListeners: Array<() => void> = [];
  const projectWebEventListeners: Array<(event: unknown) => void> = [];
  const personalOwnerLockListeners: Array<(state: unknown) => void> = [];
  let personalOwnerLockState: unknown = { pendingRequests: [], activeGrants: [] };
  const bridgeTarget: Record<string, unknown> = {
    getInitialState: async () => options.initialState,
    onProjectOpenPicker: (listener: (payload: unknown) => void) => { projectPickerListeners.push(listener); },
    onProjectInventoryChanged: (listener: () => void) => { projectInventoryListeners.push(listener); },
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
    answerProjectOpenPicker: async () => ({ status: 'ACCEPTED' }),
    projectWeb: async (payload?: { op?: string; projectId?: string }) => {
      const id = payload && payload.projectId ? payload.projectId : '';
      if (id && (payload?.op === 'dock' || payload?.op === 'detach')) {
        return { projects: { [id]: { docked: payload?.op === 'dock', tabCount: 0, live: true } } };
      }
      return { projects: {} };
    },
  };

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
  });

  vm.runInContext(fs.readFileSync(STANDALONE_PATH, 'utf8'), context, { filename: 'standalone.js' });

  const read = <T>(expression: string): T => vm.runInContext(expression, context) as T;

  return {
    api,
    apiCalls,
    apiCallArgs,
    elements,
    container: elementById('terminal'),
    standaloneRoot: standaloneElement,
    tabSidebarResizer: tabSidebarResizerElement,
    tabsRoot: tabsRootElement,
    tabStrip: tabStripElement,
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
    assign: (expression: string) => {
      vm.runInContext(expression, context);
    },
    read,
    setConfirmAnswer: (answer: boolean) => {
      confirmAnswer = answer;
    },
    confirmMessages,
    queryAll: (selector: string) => [...standaloneElement.querySelectorAll(selector), ...documentStub.body.querySelectorAll(selector)],
    emitProjectPicker: (payload: unknown) => {
      for (const listener of [...projectPickerListeners]) listener(payload);
    },
    emitProjectInventoryChanged: () => {
      for (const listener of [...projectInventoryListeners]) listener();
    },
    emitProjectWebEvent: (event: unknown) => {
      for (const listener of [...projectWebEventListeners]) listener(event);
    },
    emitPersonalOwnerLockState: (state: unknown) => {
      personalOwnerLockState = state;
      for (const listener of [...personalOwnerLockListeners]) listener(state);
    },
    projectWebEventListeners,
    renderTabs: read<StandaloneHarness['renderTabs']>('renderTabs'),
    localStorage: windowStub.localStorage as StandaloneHarness['localStorage'],
  };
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
