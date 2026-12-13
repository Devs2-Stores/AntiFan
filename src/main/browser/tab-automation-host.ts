/**
 * AntiFan Browser Desktop — Tab Automation Host Sub-Controller
 * Encapsulates Agent Visual Cursor, Action Dispatching, Bézier Trajectory Execution,
 * Isolated World (World 1004) Script Evaluation, and Semantic Snapshot Generation.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { SplitPaneId } from '../../shared/contracts';
import { CapabilityError, CONTROL_PLANE_DEFAULT_PROJECT_ID, type ArtifactRef } from '../../shared/control-plane-contracts';
import { dialogOfError, isDialogOpenError } from './js-dialog-tracker';
import { AGENT_BROWSER_SCRIPT, sanitizeHighlightColor } from './agent-browser';
import { SemanticRefRegistry, makeTargetKey, SnapshotFindResult } from './semantic-ref-registry';
import { fileChooserTarget } from './file-chooser-intercept';
import { buildSecretFieldMarkScript } from './screenshot-guard-css';
import { sequenceProgress } from './sequence-progress';
import {
  buildIsolatedExecutorScript,
  buildFieldReadBackScript,
  parseFieldReadBack,
  buildLocatorResolveScript,
  parseLocatorResolution,
  parseElementLocator,
  parseControlStateInput,
  clampActionTimeoutMs,
  buildActionErrorRecovery,
  type ElementLocator,
  type LocatorResolution,
  buildIsolatedCollectorScript,
  ISOLATED_AGENT_WORLD_ID,
  validateActionResponse,
} from './semantic-ref-executor';
import {
  buildInspectStylesIsolatedScript,
  buildInspectRegionIsolatedScript,
  buildInspectFontIsolatedScript,
} from './scripts/advanced-inspection-scripts';
import type { ElementGlobalRect, SemanticElementDescriptor, RendererActionRequest, SnapshotFormatOptions } from './semantic-ref-types';
import { generateCollectionNonce, validateCollectionEnvelope, transformFormattedSnapshot } from './semantic-ref-types';
import type { NativeTabRecord } from './native-tab-host';
import type { TabDevToolsHost } from './tab-devtools-host';
import { withEvalCeiling } from './eval-ceiling';
import { validateAuthorizedWorkspaceRoot } from './workspace-resolver';
import { buildCdpKeyEvents } from './keyboard-normalizer';

/**
 * Isolated-world pre-flight refusals that must NOT be retried through the
 * synthetic dispatch fallback. The fallback exists so a busy CDP channel or a
 * missing debugger still gets a best-effort gesture; it must never be used to
 * punch an event through a covering overlay, because `dispatchEvent` ignores
 * hit-testing and would report success for a click a real user could not make.
 *
 * Scope: this covers the isolated-executor path — `dispatchAgentAction` and its
 * `agentClick`/`agentType`/`agentHover` wrappers. `agentTrajectory` is a
 * separate injected engine (`window.__antifanAgentTrajectory`) that does not
 * consult this gate, so a trajectory step can still be delivered through an
 * overlay; do not read a fail-closed guarantee into that path.
 */
const BLOCKING_PREFLIGHT_CODES: Record<string, true> = {
  TARGET_OBSCURED: true,
  TARGET_ZERO_SIZE: true,
  TARGET_OFFSCREEN: true,
  ELEMENT_DISABLED: true,
  ELEMENT_NOT_VISIBLE: true,
  ELEMENT_NOT_ACTIONABLE: true,
  REF_NOT_FOUND: true,
  REF_STALE: true,
  REF_DETACHED: true,
  REF_DOCUMENT_MUTATED: true,
};

/**
 * DOM events a click that reached the page produces. The trusted click is verified by a capture
 * listener for these in the isolated agent world (invisible to the page): CDP answers a dispatched
 * mouse event as soon as it is queued, so a renderer that drops real mouse input still lets every
 * call succeed. A point over a frame (`iframe`, `embed`, `object`) or over nothing the page can name
 * (`elementFromPoint` answers null) is not verified: a frame's events stay inside the child document.
 */
const CLICK_PROBE_EVENT_TYPES = ['pointerdown', 'mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend', 'click'];
const clickProbeArmScript = (x: number, y: number): string => `(() => {
  try {
    const w = window;
    if (w.__antifanClickProbe) { w.__antifanClickProbe.off(); delete w.__antifanClickProbe; }
    const hit = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
    if (!hit || /^(?:IFRAME|FRAME|EMBED|OBJECT)$/.test(hit.tagName)) return false;
    const types = ${JSON.stringify(CLICK_PROBE_EVENT_TYPES)};
    const state = { seen: 0, off: null };
    const handler = () => { state.seen += 1; };
    for (const t of types) w.addEventListener(t, handler, true);
    state.off = () => { for (const t of types) w.removeEventListener(t, handler, true); };
    w.__antifanClickProbe = state;
    return true;
  } catch { return false; }
})()`;
const clickProbeReadScript = (disarm: boolean): string => `(() => {
  try {
    const p = window.__antifanClickProbe;
    if (!p) return null;
    const seen = p.seen;
    if (seen > 0 || ${disarm ? 'true' : 'false'}) { p.off(); delete window.__antifanClickProbe; }
    return seen;
  } catch { return null; }
})()`;
/** How long the page gets, after the release was acknowledged, to run its handlers before a click counts as dropped. */
const CLICK_PROBE_SETTLE_MS = 40;
/** Short surface linger so warm bursts of background actions reuse the painting surface without per-call churn. */
const INPUT_SURFACE_LINGER_MS = 1500;
/** Main-process grace window before reading back a CDP-typed field (never subject to Chromium's hidden-tab timer clamp). */
const TRUSTED_TYPE_READBACK_GRACE_MS = 16;

/** The reason reported when the WebContents is gone after an action dispatched. */
const NAVIGATED_DURING_ACTION = 'Document navigated during action execution';
/** How long `expectNavigation` waits for a navigation to start when the caller names no window. */
const EXPECT_NAVIGATION_DEFAULT_WAIT_MS = 3_000;
const EXPECT_NAVIGATION_MIN_WAIT_MS = 100;
const EXPECT_NAVIGATION_MAX_WAIT_MS = 15_000;
/** Longest wait for a navigation that has started to commit before it is reported as pending. */
const NAVIGATION_COMMIT_WAIT_MS = 5_000;
/** Longest wait for a navigated sequence step's new document to finish loading before the next step. */
const NAVIGATED_STEP_LOAD_WAIT_MS = 5_000;
/** Read-back polls after a control click, for frameworks that apply the new state a frame later. */
const CONTROL_READBACK_ATTEMPTS = 4;
const CONTROL_READBACK_INTERVAL_MS = 120;
/** Sequence `waitCondition` polling bounds: default 3000 ms, capped at 15000 ms, polled every 100 ms. */
const WAIT_CONDITION_DEFAULT_TIMEOUT_MS = 3_000;
const WAIT_CONDITION_MIN_TIMEOUT_MS = 50;
const WAIT_CONDITION_MAX_TIMEOUT_MS = 15_000;
const WAIT_CONDITION_POLL_INTERVAL_MS = 100;

/** Why the document an action was aimed at is no longer the live one; `undefined` while it still is. */
type DocumentDrift = () => string | undefined;

/** The document an action starts from: read immediately before the gesture is delivered. */
interface DocumentBaseline {
  generation: number;
  url: string;
}

interface NavigationExpectation {
  expected: boolean;
  waitMs: number;
}

/** `navigationTimeoutMs` clamped to 100-15000 ms, defaulting to 3000. */
function navigationExpectation(params: { expectNavigation?: boolean; navigationTimeoutMs?: unknown }): NavigationExpectation {
  const requested = typeof params.navigationTimeoutMs === 'number' && Number.isFinite(params.navigationTimeoutMs)
    ? params.navigationTimeoutMs
    : EXPECT_NAVIGATION_DEFAULT_WAIT_MS;
  return {
    expected: params.expectNavigation === true,
    waitMs: Math.min(EXPECT_NAVIGATION_MAX_WAIT_MS, Math.max(EXPECT_NAVIGATION_MIN_WAIT_MS, Math.floor(requested))),
  };
}

/** Actions the isolated renderer executor implements; everything else is refused. */
const ISOLATED_ACTION_NAMES: Record<string, true> = {
  click: true,
  type: true,
  move: true,
  hover: true,
  scroll: true,
  highlight: true,
  focus: true,
  probe: true,
};

/** Pacing bounds for a bounded pointer drag: short enough to stay snappy, long enough for slider libraries to see distinct frames. */
const DRAG_STEP_BOUNDS = { min: 4, max: 20, default: 10, intervalMs: 16 };

/** True when a failure message is the page rejecting selector text as invalid CSS. */
function isSelectorSyntaxFailure(text: string): boolean {
  return /SyntaxError|is not a valid selector/i.test(text);
}

function invalidSelectorError(selector: string, detail: string): CapabilityError {
  return new CapabilityError('INVALID_SELECTOR', `Selector '${selector}' is not valid CSS: ${detail}`, {
    selector,
    recovery: 'Pass a CSS selector or an @eN ref only; remove engine syntax such as ">> nth=0"',
  });
}

/**
 * Ceiling for one agent-side renderer round trip. The soft budget only warns — a heavy page or a
 * busy CPU is slow, not dead — while the derived hard ceiling (~25s here) terminates the
 * overrunning script and refuses with `EVAL_HARD_TIMEOUT`. The ceiling exists because silence is
 * the normal failure mode of a dead renderer: an evaluation on a WebContents whose renderer never
 * came up (`pid = 0`, an un-navigated view) or has since died never settles at all, and because
 * actions are serialized per target every later action queues behind it and never answers either.
 */
const AGENT_SCRIPT_SOFT_BUDGET_MS = 10_000;
/** A trajectory animates its steps by design, so its silence ceiling sits above a real animation. */
const AGENT_TRAJECTORY_SOFT_BUDGET_MS = 30_000;

function isIsolatedAction(value: string): value is RendererActionRequest['action'] {
  return ISOLATED_ACTION_NAMES[value] === true;
}

/** How far a navigation must progress before `navigate` answers. `load` is the default and the strictest. */
export type NavigationWaitUntil = 'commit' | 'domcontentloaded' | 'load';
export const NAVIGATION_WAIT_UNTIL_VALUES: readonly NavigationWaitUntil[] = Object.freeze(['commit', 'domcontentloaded', 'load']);

/** Third argument of `navigateAndWait`: a bare number is the legacy timeout form. */
export interface NavigationWaitOptions {
  timeoutMs?: number;
  waitUntil?: NavigationWaitUntil;
}

export function isNavigationWaitUntil(value: unknown): value is NavigationWaitUntil {
  return typeof value === 'string' && (NAVIGATION_WAIT_UNTIL_VALUES as readonly string[]).includes(value);
}

/** Reported progress of a navigation that reached the requested stage (`timeout` is reported by the caller). */
export function navigationLoadStateFor(waitUntil: NavigationWaitUntil): 'committed' | 'domcontentloaded' | 'loaded' {
  return waitUntil === 'commit' ? 'committed' : waitUntil === 'domcontentloaded' ? 'domcontentloaded' : 'loaded';
}

export interface SequenceActionItem {
  type: 'navigate' | 'click' | 'type' | 'scroll' | 'hover' | 'pressKey' | 'wait' | 'waitCondition' | 'setControl' | 'screenshot' | 'snapshot' | 'awaitNetwork' | 'dismissModals';
  url?: string;
  ref?: string;
  selector?: string;
  /** Text / role locator resolved in the page instead of a ref or selector; see `ElementLocator`. */
  locator?: unknown;
  /** `click` and `type`: wait for a navigation and report `navigated:false` with a hint when none starts (the action itself still counts as done). */
  expectNavigation?: boolean;
  /** `click` and `type` with `expectNavigation`: how long to wait for the navigation to start, 100-15000 ms (default 3000). */
  navigationTimeoutMs?: number;
  /** Opt-in actionability auto-wait timeout in ms (200-10000, default 1500). */
  actionTimeoutMs?: number;
  x?: number;
  y?: number;
  text?: string;
  clear?: boolean;
  trusted?: boolean;
  force?: boolean;
  /** `setControl`: desired boolean/string state for checkbox/radio/switch/toggle. */
  state?: boolean | string;
  /** `setControl`: alias for boolean checked state. */
  checked?: boolean | string;
  /** `setControl`: alias for selected state on toggle/option. */
  selected?: boolean | string;
  /** `setControl`: direct value to apply to `<select>`, `<input>`, `<textarea>`, or `[contenteditable]`. */
  value?: string | number;
  deltaY?: number;
  key?: string;
  modifiers?: string[];
  waitMs?: number;
  timeoutMs?: number;
  /** `waitCondition`: substring the live tab URL must include. */
  urlIncludes?: string;
  /** `waitCondition`: substring the visible page text must include. */
  textIncludes?: string;
  /** `navigate` only: `commit`, `domcontentloaded` or `load` (default). */
  waitUntil?: NavigationWaitUntil;
  settleMs?: number;
  format?: 'png' | 'jpeg';
  quality?: number;
  maxWidth?: number;
  /** `snapshot` opt-in formatting flags. */
  compact?: boolean;
  diff?: boolean;
  maxItems?: number;
  viewportOnly?: boolean;
}

export interface SequenceScreenshotArtifact {
  _type: 'ArtifactRef';
  artifactId: string;
  id: string;
  mimeType: 'image/png' | 'image/jpeg';
  mime: 'image/png' | 'image/jpeg';
  byteLength: number;
  sha256: string;
  path?: string;
}

export type SequenceScreenshotStager = (input: {
  data: Buffer;
  mime: 'image/png' | 'image/jpeg';
  tabId: string;
  paneId: SplitPaneId;
}) => Promise<ArtifactRef | SequenceScreenshotArtifact | Record<string, unknown> | null | undefined> | ArtifactRef | SequenceScreenshotArtifact | Record<string, unknown> | null | undefined;

export interface SequenceArtifactStoreLike {
  stage?(input: {
    kind: 'screenshot';
    mime: string;
    data: Buffer;
    runId: string;
    attemptId: string;
    projectId: string;
    workspaceId: string;
    maxBytes?: number;
    overflowMode?: 'truncate' | 'reject';
  }): ArtifactRef;
  stageAsync?(input: {
    kind: 'screenshot';
    mime: string;
    data: Buffer;
    runId: string;
    attemptId: string;
    projectId: string;
    workspaceId: string;
    maxBytes?: number;
    overflowMode?: 'truncate' | 'reject';
  }): Promise<ArtifactRef>;
}

export interface ActionSequenceParams {
  actions: SequenceActionItem[];
  tabId?: string;
  paneId?: SplitPaneId;
  stopOnError?: boolean;
  /** Optional artifact stager (supplied by BrowserControlPort) to store finalScreenshot as compact ArtifactRef metadata. */
  stageScreenshotArtifact?: SequenceScreenshotStager;
  /** Optional ArtifactStore sink fallback when no custom stager callback is provided. */
  artifactStore?: SequenceArtifactStoreLike;
}

export interface ActionSequenceResult {
  success: boolean;
  executedCount: number;
  totalCount: number;
  /** Steps that ran and succeeded; `executedCount` also counts the step that failed. */
  completedSteps: number;
  /** Index of the first step that failed; absent when none did. */
  failedStepIndex?: number;
  navigatedEarly?: boolean;
  results: Array<{
    actionIndex: number;
    type: string;
    success: boolean;
    data?: unknown;
    error?: string;
  }>;
  finalSnapshot?: string;
  finalScreenshot?: string | SequenceScreenshotArtifact;
  reason?: string;
}

export interface TabAutomationContext {
  getTabWebContents: (tabId?: string, paneId?: SplitPaneId) => Electron.WebContents | null;
  getTabRecord: (tabId: string) => NativeTabRecord | undefined;
  ensureTabReady?: (tabId: string, timeoutMs?: number) => Promise<boolean>;
  getAutomationTabId: () => string | null;
  getActiveTabId: () => string;
  getBrowserEpoch: () => number;
  getSemanticDocumentGeneration: (tabId: string, paneId?: string) => number;
  getCrossDocumentGeneration?: (tabId: string, paneId?: string) => number;
  getLegacyDocumentGeneration?: (tabId: string) => number;
  semanticRefRegistry: SemanticRefRegistry;
  runTargetOperation: <T>(tabId: string, paneId: SplitPaneId | undefined, operation: () => Promise<T>) => Promise<T>;
  broadcastState: () => void;
  syncFrameBackdrop: () => void;
  getAllTabs: () => IterableIterator<[string, NativeTabRecord]>;
  applyTabThrottling?: () => void;
  tabDevToolsHost?: TabDevToolsHost;
  stageScreenshotArtifact?: SequenceScreenshotStager;
  artifactStore?: SequenceArtifactStoreLike;
  getInputScale?: (wc: Electron.WebContents) => number;
  /**
   * Overrides the agent-side eval soft budget (and therefore the derived hard ceiling). Production
   * leaves it unset; a test sets it so it can prove a silent renderer is refused without waiting
   * the production budget out.
   */
  agentEvalSoftBudgetMs?: number;
  resolveTargetWorkspace?: (targetSessionId?: string, tabUrl?: string) => string;
  resolveAnchorWorkspace?: () => string;
  getTabTerminalSession?: (tabId: string) => string | undefined;
  sendKeyboardPress?: (params: { key: string; modifiers?: string[]; tabId?: string }) => Promise<{ success: boolean; key: string; modifiers: string[] }>;
  /**
   * Attribution wrapper around a trusted input dispatch: the counter stays
   * incremented across the awaited work so a CDP `Input.*` event can never
   * stamp the user-presence clock and defer a later activation.
   */
  withAgentInput?: <T>(action: () => Promise<T>) => Promise<T>;
  /**
   * Holds a tab's pane attached and unthrottled while `action` runs. A detached background pane
   * produces no frames, and Chromium delivers a CDP `mouseMoved` (rAF-aligned input) only on the
   * next frame, so every trusted pointer gesture there stalled about 5 s before its first event.
   */
  withPaintingSurface?: <T>(tabId: string, paneId: SplitPaneId, action: () => Promise<T>, options?: { forcePaintingHost?: boolean; lingerMs?: number }) => Promise<T>;
  navigateAndWait?: (tabId: string, inputUrl: string, wait?: number | NavigationWaitOptions) => Promise<boolean>;
  /** The recorded failure of the tab's last navigation, when the host kept one. */
  getLastNavigationFailure?: (tabId: string) => { cause: string; message: string; timedOut: boolean } | undefined;
  /** Note user/agent interaction on a tab so adaptive screenshot settle stays protective immediately afterwards. */
  noteVisualActivity?: (tabId: string, at?: number) => void;
}

const UPLOAD_CONTROL_CHAR_RE = /[\x00-\x1f]/;

/**
 * Resolves one upload file to its real path. The tab must still be bound to an
 * existing workspace, but the file itself may live anywhere on this machine: the
 * agent driving a local AntiFan already has the same filesystem reach, so confining
 * uploads to the workspace only forced copies into the theme tree.
 */
function resolveUploadFilePath(rawFilePath: string, rawWorkspaceRoot: string): string {
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
    throw new CapabilityError('INVALID_ARGUMENT', 'filePaths entry must be a non-empty string');
  }
  if (UPLOAD_CONTROL_CHAR_RE.test(rawFilePath)) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      'filePaths entry contains a control character (likely an unescaped Windows backslash such as \\t, \\n, \\r, \\b, or \\f). Use forward slashes (E:/...) or doubled backslashes (E:\\\\...).'
    );
  }
  if (typeof rawWorkspaceRoot !== 'string' || !rawWorkspaceRoot.trim()) {
    throw new CapabilityError('WORKSPACE_UNBOUND', 'No authoritative workspace root bound to target tab');
  }

  let normalizedInput = rawFilePath.trim();
  if (/^file:\/\//i.test(normalizedInput)) {
    normalizedInput = normalizedInput.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(normalizedInput)) normalizedInput = normalizedInput.slice('localhost'.length);
    if (/^\/[a-zA-Z]:[\\/]/.test(normalizedInput)) normalizedInput = normalizedInput.slice(1);
    try {
      normalizedInput = decodeURIComponent(normalizedInput);
    } catch {}
  }

  const absRoot = path.resolve(rawWorkspaceRoot);
  if (!fs.existsSync(absRoot)) {
    throw new CapabilityError('WORKSPACE_UNBOUND', `Authoritative workspace root does not exist on disk: ${rawWorkspaceRoot}`);
  }
  const absPath = path.isAbsolute(normalizedInput)
    ? path.resolve(normalizedInput)
    : path.resolve(absRoot, normalizedInput);

  if (!fs.existsSync(absPath)) {
    const resolvedNote = absPath !== rawFilePath ? ` (resolved to ${absPath})` : '';
    throw new CapabilityError('INVALID_ARGUMENT', `File does not exist on disk: ${rawFilePath}${resolvedNote}`);
  }

  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new CapabilityError('INVALID_ARGUMENT', `Path is not a regular file: ${rawFilePath}`);
  }

  return fs.realpathSync(absPath);
}

/**
 * Dispatch the agent-glow script into one tab view, best effort. Two facts make this racy by
 * nature: a view whose native object is gone raises on the `webContents` read itself, and a
 * contents destroyed after the liveness probe raises out of the dispatch instead of rejecting
 * a promise, so `.catch()` alone never sees it. The glow is decorative and its async failures
 * are already discarded; the synchronous path now treats a dispatch it cannot make the same
 * way, instead of letting a teardown-time glow clear abort the caller.
 */
function dispatchGlowScript(view: Electron.WebContentsView | null | undefined, script: string): void {
  if (!view) return;
  try {
    const contents = view.webContents;
    if (!contents || contents.isDestroyed()) return;
    const dispatched = contents.executeJavaScript(script);
    if (dispatched && typeof dispatched.catch === 'function') dispatched.catch(() => {});
  } catch {
    // The view or its contents disappeared mid-dispatch: nothing is left to glow.
  }
}

export class TabAutomationHost {
  private readonly ctx: TabAutomationContext;
  public agentWorkingTimers = new Map<string, NodeJS.Timeout>();
  public agentWorkingRefs = new Map<string, number>();
  private noAutoDismissTabs = new Set<string>();

  public setNoAutoDismiss(tabId: string, value: boolean): void {
    if (value) {
      this.noAutoDismissTabs.add(tabId);
    } else {
      this.noAutoDismissTabs.delete(tabId);
    }
  }

  public isNoAutoDismiss(tabId: string): boolean {
    return this.noAutoDismissTabs.has(tabId);
  }

  constructor(ctx: TabAutomationContext) {
    this.ctx = ctx;
  }

  private resolveAutomationTargetId(tabId?: string, actionName = 'Agent action'): string {
    const cleanTabId = typeof tabId === 'string' && tabId.trim().length > 0 ? tabId.trim() : undefined;
    const autoTabId = this.ctx.getAutomationTabId();
    const cleanAutoId = typeof autoTabId === 'string' && autoTabId.trim().length > 0 ? autoTabId.trim() : undefined;
    const targetId = cleanTabId || cleanAutoId;
    if (!targetId) {
      throw new CapabilityError(
        'TARGET_REQUIRED',
        `${actionName} requires an explicit target tabId or bound automation tab; refusing to target active foreground tab`
      );
    }
    const stamped = this.ctx.getTabRecord(targetId);
    if (stamped) stamped.agentActivityAt = Date.now();
    return targetId;
  }

  public activateAgentVisualGlow(tabId: string): void {
    const tab = this.ctx.getTabRecord(tabId);
    if (!tab) return;
    const script = `(() => {
      try {
        if (typeof window.__antifanAgentActive === 'function') {
          window.__antifanAgentActive();
        }
      } catch {}
    })()`;
    dispatchGlowScript(tab.view, script);
    dispatchGlowScript(tab.mobileView, script);
    this.ctx.syncFrameBackdrop();
  }

  public deactivateAgentVisualGlow(tabId: string): void {
    const tab = this.ctx.getTabRecord(tabId);
    if (!tab) return;
    const script = `(() => {
      try {
        if (typeof window.__antifanAgentClear === 'function') {
          window.__antifanAgentClear();
        }
      } catch {}
    })()`;
    dispatchGlowScript(tab.view, script);
    dispatchGlowScript(tab.mobileView, script);
    this.ctx.syncFrameBackdrop();
  }

  public beginTabAgentWorking(tabId: string): void {
    const target = this.ctx.getTabRecord(tabId);
    if (!target) return;
    this.agentWorkingRefs.set(tabId, (this.agentWorkingRefs.get(tabId) || 0) + 1);
    if (target.state.aiState !== 'agent_working') {
      target.state.aiState = 'agent_working';
      this.ctx.broadcastState();
      this.ctx.applyTabThrottling?.();
    }
    this.activateAgentVisualGlow(tabId);
  }
  public clearTabAgentWorking(tabId: string): void {
    // Bookkeeping first, and unconditionally: releasing the timer and the working ref is what
    // clearing a tab owes it, and none of it touches a native object. Everything after it is
    // view and window work, guarded where those facts actually live — the tab view's own
    // liveness in `dispatchGlowScript`, and the shell window's in the host's backdrop sync.
    const timer = this.agentWorkingTimers.get(tabId);
    if (timer) clearTimeout(timer);
    this.agentWorkingTimers.delete(tabId);
    this.agentWorkingRefs.delete(tabId);
    this.deactivateAgentVisualGlow(tabId);
    this.ctx.applyTabThrottling?.();
  }
  public endTabAgentWorking(tabId: string): void {
    const refs = (this.agentWorkingRefs.get(tabId) || 0) - 1;
    if (refs > 0) {
      this.agentWorkingRefs.set(tabId, refs);
      return;
    }
    this.agentWorkingRefs.delete(tabId);
    if (!this.agentWorkingTimers.has(tabId)) {
      const target = this.ctx.getTabRecord(tabId);
      if (target?.state.aiState === 'agent_working') {
        target.state.aiState = 'idle';
        this.ctx.broadcastState();
        this.ctx.applyTabThrottling?.();
      }
      this.deactivateAgentVisualGlow(tabId);
    }
  }

  public async withTabAgentWorking<T>(tabId: string, action: () => Promise<T>): Promise<T> {
    this.beginTabAgentWorking(tabId);
    try {
      return await action();
    } finally {
      this.endTabAgentWorking(tabId);
    }
  }

  public markTabAgentWorking(tabId?: string, durationMs = 5000): void {
    const targetId = tabId || this.ctx.getAutomationTabId();
    if (!targetId) return;
    const tab = this.ctx.getTabRecord(targetId);
    if (!tab) return;

    tab.state.aiState = 'agent_working';
    this.ctx.broadcastState();
    this.ctx.applyTabThrottling?.();
    this.activateAgentVisualGlow(targetId);

    const existingTimer = this.agentWorkingTimers.get(targetId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      if ((this.agentWorkingRefs.get(targetId) || 0) === 0) {
        const current = this.ctx.getTabRecord(targetId);
        if (current?.state.aiState === 'agent_working') {
          current.state.aiState = 'idle';
          this.ctx.broadcastState();
          this.ctx.applyTabThrottling?.();
        }
        this.deactivateAgentVisualGlow(targetId);
      }
      this.agentWorkingTimers.delete(targetId);
    }, durationMs);
    if (typeof timer?.unref === 'function') {
      timer.unref();
    }

    this.agentWorkingTimers.set(targetId, timer);
  }
  public setTabAiState(tabId: string, aiState: 'idle' | 'thinking' | 'streaming' | 'completed' | 'agent_working'): void {
    const tab = this.ctx.getTabRecord(tabId);
    if (!tab) return;
    tab.state.aiState = aiState;
    this.ctx.broadcastState();
    this.ctx.applyTabThrottling?.();
  }
  public clearAllAgentWorking(): void {
    for (const [, timer] of this.agentWorkingTimers.entries()) {
      clearTimeout(timer);
    }
    this.agentWorkingTimers.clear();
    this.agentWorkingRefs.clear();
    for (const [tabId, tab] of this.ctx.getAllTabs()) {
      if (tab.state.aiState === 'agent_working') {
        tab.state.aiState = 'idle';
      }
      this.deactivateAgentVisualGlow(tabId);
    }
    this.ctx.broadcastState();
    this.ctx.syncFrameBackdrop();
    this.ctx.applyTabThrottling?.();
  }

  /** Soft budget for agent-side renderer scripts; overridable through the injected context. */
  private agentScriptSoftBudgetMs(): number {
    const override = this.ctx.agentEvalSoftBudgetMs;
    return typeof override === 'number' && Number.isFinite(override) && override > 0
      ? Math.round(override)
      : AGENT_SCRIPT_SOFT_BUDGET_MS;
  }

  /**
   * Run one agent-side renderer script under the shared ceiling (`eval-ceiling.ts`).
   *
   * The isolated agent world is where every synthetic action and inspection script runs, and an
   * evaluation there is answered with NOTHING once the page's renderer is gone: the promise
   * neither resolves nor rejects, so a caller that awaits it waits forever, and every later
   * action on that target queues behind it and never answers either. The ceiling turns that
   * silence into `EVAL_HARD_TIMEOUT` and terminates the overrunning execution so the renderer can
   * take the next action. A silent script is never reported as a result.
   */
  private runAgentScript<T>(
    label: string,
    wc: Electron.WebContents | undefined,
    softBudgetMs: number,
    work: () => Promise<T>
  ): Promise<T> {
    const devToolsHost = this.ctx.tabDevToolsHost;
    return withEvalCeiling({
      wc,
      label,
      softBudgetMs,
      work,
      terminate: devToolsHost
        ? (target) => devToolsHost.sendCdpCommand(target, 'Runtime.terminateExecution', {}).catch(() => undefined)
        : undefined,
    });
  }

  public async ensureAgentBrowserInjected(tabId?: string, paneId?: SplitPaneId): Promise<boolean> {
    const targetId = this.resolveAutomationTargetId(tabId, 'ensureAgentBrowserInjected');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) return false;
    const effectivePane = paneId || target.focusedPane || 'desktop';
    const wc = this.ctx.getTabWebContents(target.state.id, effectivePane);
    if (!wc || wc.isDestroyed()) return false;
    try {
      await this.runAgentScript('agent browser injection', wc, this.agentScriptSoftBudgetMs(), () =>
        wc.executeJavaScript(AGENT_BROWSER_SCRIPT)
      );
      return true;
    } catch (err) {
      // Injection that never answered is a failure, not a success: the boolean is this API's own
      // failure channel, and a swallowed refusal would make a dead tab look healthy.
      if (err instanceof CapabilityError && err.code === 'EVAL_HARD_TIMEOUT') {
        console.warn(`[tab-automation-host] agent browser injection refused: ${err.message}`);
      }
      return false;
    }
  }
  public async executeInIsolatedWorld(wc: Electron.WebContents, script: string): Promise<unknown> {
    const rawWc = wc as unknown as {
      mainFrame?: { executeJavaScriptInIsolatedWorld?: (worldId: number, scripts: Array<{ code: string }>) => Promise<unknown> };
      executeJavaScriptInIsolatedWorld?: (worldId: number, scripts: Array<{ code: string }>) => Promise<unknown>;
      executeJavaScript?: (code: string) => Promise<unknown>;
    };
    const softBudgetMs = this.agentScriptSoftBudgetMs();
    const mainFrameIsolated = rawWc.mainFrame?.executeJavaScriptInIsolatedWorld?.bind(rawWc.mainFrame);
    const isolated = mainFrameIsolated ?? rawWc.executeJavaScriptInIsolatedWorld?.bind(rawWc);
    if (isolated) {
      return this.runAgentScript('isolated agent script', wc, softBudgetMs, () =>
        isolated(ISOLATED_AGENT_WORLD_ID, [{ code: script }])
      );
    }
    return this.evaluateIsolatedCdp(wc, script, softBudgetMs);
  }

  private async evaluateIsolatedCdp(wc: Electron.WebContents, script: string, softBudgetMs: number): Promise<unknown> {
    const devToolsHost = this.ctx.tabDevToolsHost;
    if (devToolsHost) {
      try {
        const isolatedCtxId = await this.runAgentScript('isolated world context', wc, softBudgetMs, async () =>
          devToolsHost.getOrCreateIsolatedWorldContext?.(wc)
        );
        if (!isolatedCtxId) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Isolated world execution is not supported: CDP context unavailable');
        const evalRes = await this.runAgentScript('isolated agent script (cdp)', wc, softBudgetMs, () =>
          devToolsHost.sendCdpCommand<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
            wc,
            'Runtime.evaluate',
            {
              expression: script,
              contextId: isolatedCtxId,
              returnByValue: true,
              awaitPromise: true,
            }
          )
        );
        if (evalRes && evalRes.result && 'value' in evalRes.result) {
          return evalRes.result.value;
        }
      } catch (err) {
        if (err instanceof CapabilityError) throw err;
        throw new CapabilityError('REF_NOT_FOUND', 'Isolated CDP collection failed', { cause: String(err) });
      }
    }
    throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Isolated world execution (world 1004) is not supported in this WebContents environment');
  }
  private async sendCdpInputCommand(
    wc: Electron.WebContents,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 10_000
  ): Promise<unknown> {
    params = this.toInputSpace(wc, method, params);
    if (this.ctx.tabDevToolsHost) {
      return this.ctx.tabDevToolsHost.sendCdpCommand(wc, method, params, timeoutMs);
    }

    const command = wc.debugger.sendCommand(method, params);
    command.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        command,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`CDP input command ${method} timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async sendCdpInputCommandBatch(
    wc: Electron.WebContents,
    commands: ReadonlyArray<{ method: string; params: Record<string, unknown> }>,
    timeoutMs = 10_000,
    options?: {
      onBatchStart?: () => void;
      onCommandDispatched?: (index: number, cmd: { method: string; params?: Record<string, unknown> }) => void;
      onCommandResolved?: (index: number, cmd: { method: string; params?: Record<string, unknown> }) => void;
    }
  ): Promise<unknown[]> {
    const scaled = commands.map((cmd) => ({
      method: cmd.method,
      params: this.toInputSpace(wc, cmd.method, cmd.params),
    }));
    const devTools = this.ctx.tabDevToolsHost as (TabDevToolsHost & {
      sendCdpCommandBatch?: (
        target: Electron.WebContents,
        cmds: ReadonlyArray<{ method: string; params?: Record<string, unknown> }>,
        timeout?: number,
        opts?: {
          onBatchStart?: () => void;
          onCommandDispatched?: (index: number, cmd: { method: string; params?: Record<string, unknown> }) => void;
          onCommandResolved?: (index: number, cmd: { method: string; params?: Record<string, unknown> }) => void;
        }
      ) => Promise<unknown[]>;
    }) | undefined;
    if (devTools) {
      if (typeof devTools.sendCdpCommandBatch === 'function') {
        return devTools.sendCdpCommandBatch(wc, scaled, timeoutMs, options);
      }
      try { options?.onBatchStart?.(); } catch {}
      const out: unknown[] = [];
      for (let i = 0; i < scaled.length; i++) {
        const cmd = scaled[i]!;
        try { options?.onCommandDispatched?.(i, cmd); } catch {}
        const res = await devTools.sendCdpCommand(wc, cmd.method, cmd.params, timeoutMs);
        try { options?.onCommandResolved?.(i, cmd); } catch {}
        out.push(res);
      }
      return out;
    }
    try { options?.onBatchStart?.(); } catch {}
    let timer: NodeJS.Timeout | undefined;
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < scaled.length; i++) {
      const cmd = scaled[i]!;
      try { options?.onCommandDispatched?.(i, cmd); } catch {}
      const p = wc.debugger.sendCommand(cmd.method, cmd.params);
      p.then(
        () => { try { options?.onCommandResolved?.(i, cmd); } catch {} },
        () => {}
      );
      pending.push(p);
    }
    try {
      return await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`CDP input batch timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private toInputSpace(wc: Electron.WebContents, method: string, params: Record<string, unknown>): Record<string, unknown> {
    const scale = this.ctx.getInputScale?.(wc) ?? 1;
    if (!(scale > 0) || scale === 1) return params;
    if (method === 'Input.dispatchMouseEvent' && typeof params.x === 'number' && typeof params.y === 'number') {
      return { ...params, x: params.x * scale, y: params.y * scale };
    }
    if (method === 'Input.dispatchTouchEvent' && Array.isArray(params.touchPoints)) {
      return {
        ...params,
        touchPoints: params.touchPoints.map((p: Record<string, unknown>) =>
          typeof p.x === 'number' && typeof p.y === 'number' ? { ...p, x: p.x * scale, y: p.y * scale } : p
        ),
      };
    }
    return params;
  }

  private async executeTrustedType(
    wc: Electron.WebContents,
    focusScript: string,
    text: string,
    clear?: boolean,
    secret?: boolean,
    driftGuard?: DocumentDrift,
    isActiveTab = true
  ): Promise<{ success: boolean; data?: unknown; reason?: string; executionTier?: 'cdp_trusted' | 'isolated_synthetic' }> {
    // 1. Focus element and select in isolated world
    const rawRes = await this.executeInIsolatedWorld(wc, focusScript);
    const res = validateActionResponse(rawRes);
    if (!res.ok) {
      return {
        success: false,
        reason: res.error || 'Failed to focus element for trusted type',
        executionTier: 'isolated_synthetic',
        data: { ok: false, error: res.error, code: res.code, metadata: res.metadata, executionTier: 'isolated_synthetic' },
      };
    }
    // The field was focused in the document the caller targeted. A navigation since then would
    // send the text to a different page, so nothing is typed.
    const drifted = driftGuard?.();
    if (drifted) return { success: false, reason: drifted };
    // A secret is marked before any text lands, so no frame of it is ever on screen unmasked.
    if (secret) {
      try {
        await this.executeInIsolatedWorld(wc, buildSecretFieldMarkScript());
      } catch (markErr) {
        return { success: false, reason: `Could not mask the secret field before typing: ${markErr instanceof Error ? markErr.message : String(markErr)}` };
      }
    }

    // 2. Attach debugger if needed
    if (!wc.debugger) {
      return { success: false, reason: 'Debugger interface not available on WebContents' };
    }
    if (!wc.debugger.isAttached()) {
      try {
        wc.debugger.attach('1.3');
      } catch (attachErr) {
        return {
          success: false,
          reason: `Failed to attach debugger for trusted input: ${attachErr instanceof Error ? attachErr.message : String(attachErr)}`,
        };
      }
    }

    // 3. If clear is requested, send CDP SelectAll + Backspace to generate authentic trusted deletion events
    if (clear) {
      try {
        const isMac = process.platform === 'darwin';
        const modifierFlag = isMac ? 4 : 2; // Meta (4) on Darwin, Control (2) on Win/Linux
        await this.sendCdpInputCommandBatch(wc, [
          {
            method: 'Input.dispatchKeyEvent',
            params: {
              type: 'keyDown',
              modifiers: modifierFlag,
              windowsVirtualKeyCode: 65,
              code: 'KeyA',
              key: 'a',
            },
          },
          {
            method: 'Input.dispatchKeyEvent',
            params: {
              type: 'keyUp',
              modifiers: modifierFlag,
              windowsVirtualKeyCode: 65,
              code: 'KeyA',
              key: 'a',
            },
          },
          {
            method: 'Input.dispatchKeyEvent',
            params: {
              type: 'keyDown',
              windowsVirtualKeyCode: 8,
              code: 'Backspace',
              key: 'Backspace',
            },
          },
          {
            method: 'Input.dispatchKeyEvent',
            params: {
              type: 'keyUp',
              windowsVirtualKeyCode: 8,
              code: 'Backspace',
              key: 'Backspace',
            },
          },
        ]);
      } catch (clearErr) {
        return {
          success: false,
          reason: `CDP trusted clear failed: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
        };
      }
    }
    // 4. Issue CDP Input.insertText exactly once
    try {
      if (isActiveTab && res.rect && typeof res.rect.centerX === 'number' && typeof res.rect.centerY === 'number') {
        wc.executeJavaScript(`(() => {
          try {
            if (typeof window.__antifanAgentMove === 'function') {
              window.__antifanAgentMove(${res.rect.centerX}, ${res.rect.centerY}, 'Typing...');
            }
          } catch {}
        })()`).catch(() => {});
      }
      // Emptying a field (clear with no text) has nothing to insert.
      if (text.length > 0) await this.sendCdpInputCommand(wc, 'Input.insertText', { text });
      const readBack = await this.readBackTypedText(wc, text, clear === true, secret === true);
      return { success: true, executionTier: 'cdp_trusted', data: { ok: true, executed: true, tier: 'cdp_trusted', executionTier: 'cdp_trusted', rect: res.rect, ...readBack } };
    } catch (cdpErr) {
      const dialog = dialogOfError(cdpErr);
      if (dialog) {
        // The text landed and the page answered it with a JavaScript dialog.
        return { success: true, executionTier: 'cdp_trusted', data: { ok: true, executed: true, tier: 'cdp_trusted', executionTier: 'cdp_trusted', rect: res.rect, dialog } };
      }
      return {
        success: false,
        reason: `CDP Input.insertText failed: ${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}`,
      };
    }
  }

  /**
   * Reads the focused field after text entry and reports whether the text is actually there: a
   * framework that reverts a value it does not own leaves the insert reporting success against an
   * empty field. A secret is never read back nor compared: the comparison would have to send the
   * secret to the page inside a script, so it answers `verified: null`. `null` means the field
   * could not be (or was not) read, never a pass.
   */
  private async readBackTypedText(
    wc: Electron.WebContents,
    text: string,
    clear: boolean,
    secret: boolean
  ): Promise<{ verified: boolean | null; readBack?: string; readBackTruncated?: boolean }> {
    if (secret) return { verified: null };
    try {
      // Wait the short revert grace window in Node main process (never throttled by Chromium's
      // 1 Hz hidden-tab timer clamp), then read back after an unthrottled macrotask turn.
      await new Promise((resolve) => setTimeout(resolve, TRUSTED_TYPE_READBACK_GRACE_MS));
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return { verified: null };
      const parsed = parseFieldReadBack(await this.executeInIsolatedWorld(wc, buildFieldReadBackScript(text, clear, 0)));
      return {
        verified: parsed.verified,
        ...(parsed.readBack !== undefined ? { readBack: parsed.readBack } : {}),
        ...(parsed.readBackTruncated ? { readBackTruncated: true } : {}),
      };
    } catch {
      return { verified: null };
    }
  }

  /**
   * A gesture the caller asked to be trusted, delivered synthetically instead, is a silent
   * trust regression: the caller sees a successful action and never learns that the event it
   * produced is readable by the page as non-user input. Name the downgrade where the decision
   * to fall back is made, so it is never silent.
   *
   * Four call sites (ref and selector dispatch, click and hover) depend on this message format.
   */
  private warnTrustedDowngrade(res: { reason?: string }, action: string): void {
    console.warn(`[tab-automation-host] trusted ${action} downgraded to synthetic: ${res.reason || 'no reason reported'}`);
  }

  /** Arms the delivery probe; false when the isolated world could not run it (the click then goes unverified). */
  private async armClickProbe(wc: Electron.WebContents, x: number, y: number): Promise<boolean> {
    try {
      return (await this.executeInIsolatedWorld(wc, clickProbeArmScript(x, y))) === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the page saw the click: `delivered` when a press, release or click event arrived,
   * `dropped` when none did after a short settle, `unknown` when the probe is gone (the document
   * was replaced, usually by the click itself) or unreadable.
   */
  private async readClickProbe(wc: Electron.WebContents): Promise<'delivered' | 'dropped' | 'unknown'> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const last = attempt === 1;
      let seen: unknown;
      try {
        seen = await this.executeInIsolatedWorld(wc, clickProbeReadScript(last));
      } catch {
        return 'unknown';
      }
      if (typeof seen !== 'number') return 'unknown';
      if (seen > 0) {
        return 'delivered';
      }
      if (!last) {
        const settle = Promise.withResolvers<void>();
        setTimeout(() => settle.resolve(), CLICK_PROBE_SETTLE_MS);
        await settle.promise;
      }
    }
    return 'dropped';
  }

  private async executeTrustedClick(
    wc: Electron.WebContents,
    focusScript?: string,
    x?: number,
    y?: number,
    presetId?: string,
    driftGuard?: DocumentDrift,
    isActiveTab = true
  ): Promise<{ success: boolean; data?: unknown; reason?: string; fallbackNeeded?: boolean; executionTier?: 'cdp_trusted' | 'isolated_synthetic' }> {
    let clickX = x;
    let clickY = y;
    let rect: { x: number; y: number; width: number; height: number; centerX?: number; centerY?: number } | undefined = undefined;
    let touchCapable = false;
    const isMobilePreset = Boolean(
      presetId && (
        presetId.startsWith('phone-') ||
        presetId.startsWith('iphone') ||
        presetId.startsWith('galaxy-') ||
        presetId.startsWith('tablet-') ||
        presetId.includes('mobile')
      )
    );

    if (focusScript) {
      const rawRes = await this.executeInIsolatedWorld(wc, focusScript);
      const res = validateActionResponse(rawRes);
      if (!res.ok) {
        if (res.code && BLOCKING_PREFLIGHT_CODES[res.code]) {
          // No tier is reported: nothing was dispatched. The tier vocabulary
          // means "how the gesture was delivered", and claiming a tier on a
          // refusal would read as if a synthetic click had been delivered.
          return {
            success: false,
            fallbackNeeded: false,
            reason: res.error || 'Action refused by the actionability gate',
            data: { ok: false, error: res.error, code: res.code, metadata: res.metadata },
          };
        }
        return { success: false, reason: res.error || 'Failed to resolve element for trusted click', fallbackNeeded: true };
      }
      rect = res.rect;
      touchCapable = res.metadata?.touchCapable === true || isMobilePreset;
      // A resolved target is clicked where the pre-flight verified it.
      // `rect.centerX/Y` is that point — the gate replaces the geometric center
      // when occlusion moved it — so honouring a caller-supplied offset instead
      // would dispatch the click to whatever covers that offset, i.e. exactly
      // the click the gate refused a moment earlier. Caller coordinates steer
      // only the coordinate-only form, which has no target to verify.
      if (rect && typeof rect.centerX === 'number' && typeof rect.centerY === 'number') {
        clickX = rect.centerX;
        clickY = rect.centerY;
      }
    }

    if (typeof clickX !== 'number' || typeof clickY !== 'number') {
      return { success: false, reason: 'Coordinates could not be resolved for CDP click', fallbackNeeded: true };
    }

    if (!wc.debugger) {
      return { success: false, fallbackNeeded: true, reason: 'Debugger interface not available' };
    }

    if (!wc.debugger.isAttached()) {
      try {
        wc.debugger.attach('1.3');
      } catch (attachErr) {
        const detail = attachErr instanceof Error ? attachErr.message : String(attachErr);
        return { success: false, fallbackNeeded: true, reason: `Debugger busy: ${detail}` };
      }
    }
    const dispatch = async (): Promise<{ success: boolean; data?: unknown; reason?: string; fallbackNeeded?: boolean; executionTier?: 'cdp_trusted' | 'isolated_synthetic' }> => {
      // The pre-flight resolved the target in the document the caller aimed at. When that document
      // has been replaced since, the coordinates belong to a different page: dispatch nothing.
      const drifted = driftGuard?.();
      if (drifted) return { success: false, fallbackNeeded: false, reason: drifted };
      let focusEmulationEnabled = false;
      try {
        // Focus emulation only — never wc.focus(): a real DOM focus move would
        // steal the window's focus surface from whatever chrome the user is on.
        await this.sendCdpInputCommand(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true });
        focusEmulationEnabled = true;
      } catch {}

      let dispatchStage: 'none' | 'moved' | 'pressed' | 'releasing' | 'released' = 'none';
      let batchReportedProgress = false;
      let batchEntered = false;
      let moveResolved = false;
      let pressMayHaveBeenSent = false;
      let pressConfirmed = false;
      try {
        if (isActiveTab) {
          wc.executeJavaScript(`(() => {
            try {
              if (typeof window.__antifanAgentClick === 'function') {
                window.__antifanAgentClick('', ${clickX}, ${clickY}, 'Clicking...', false);
              } else if (typeof window.__antifanAgentMove === 'function') {
                window.__antifanAgentMove(${clickX}, ${clickY}, 'Clicking...');
              }
            } catch {}
          })()`).catch(() => {});
        }

        // Touch-capable viewports are handled by the page's touch emulation: the trusted path
        // dispatches exactly one mouseMoved -> mousePressed -> mouseReleased and reports
        // `inputType: 'touch'`. A second press/release pair here would double-fire the click and,
        // on a rejected mouseReleased, cross tiers after the press had already landed.
        // Pipeline mouseMoved + mousePressed in one CDP batch so Blink's MainThreadEventQueue
        // flushes the rAF-aligned mouseMoved immediately on hidden tabs instead of waiting for
        // a 1 Hz BeginMainFrame.
        const probeArmed = await this.armClickProbe(wc, Number(clickX), Number(clickY));
        batchEntered = true;
        await this.sendCdpInputCommandBatch(
          wc,
          [
            {
              method: 'Input.dispatchMouseEvent',
              params: {
                type: 'mouseMoved',
                x: clickX,
                y: clickY,
              },
            },
            {
              method: 'Input.dispatchMouseEvent',
              params: {
                type: 'mousePressed',
                x: clickX,
                y: clickY,
                button: 'left',
                buttons: 1,
                clickCount: 1,
              },
            },
          ],
          10_000,
          {
            onBatchStart: () => {
              batchReportedProgress = true;
            },
            onCommandDispatched: (index) => {
              if (index === 0) {
                dispatchStage = 'moved';
              } else if (index === 1) {
                dispatchStage = 'pressed';
                pressMayHaveBeenSent = true;
              }
            },
            onCommandResolved: (index) => {
              if (index === 0) {
                moveResolved = true;
              }
            },
          }
        );
        moveResolved = true;
        pressMayHaveBeenSent = true;
        pressConfirmed = true;
        dispatchStage = 'pressed';

        dispatchStage = 'releasing';
        await this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: clickX,
          y: clickY,
          button: 'left',
          buttons: 0,
          clickCount: 1,
        });
        dispatchStage = 'released';

        if (probeArmed && (await this.readClickProbe(wc)) === 'dropped') {
          const reason =
            `CLICK_NOT_DELIVERED: a trusted click was dispatched at (${Math.round(clickX)}, ${Math.round(clickY)}) but the page received no mousedown, mouseup or click, so nothing happened on it. ` +
            'The renderer dropped the real mouse input (the tab still accepts scripts and typed text). ' +
            'Retry with trusted:false (a synthetic click whose events carry isTrusted:false), or click through anti.browser.evaluate (element.click()), and check the page afterwards.';
          return {
            success: false,
            fallbackNeeded: false,
            executionTier: 'cdp_trusted',
            reason,
            data: {
              ok: false,
              code: 'CLICK_NOT_DELIVERED',
              error: reason,
              tier: 'cdp_trusted',
              executionTier: 'cdp_trusted',
              x: clickX,
              y: clickY,
              rect,
              recovery: 'retry with trusted:false, or anti.browser.evaluate on the element',
            },
          };
        }

        return {
          success: true,
          executionTier: 'cdp_trusted',
          data: { ok: true, executed: true, tier: 'cdp_trusted', executionTier: 'cdp_trusted', inputType: touchCapable ? 'touch' : undefined, x: clickX, y: clickY, rect },
        };
      } catch (cdpErr) {
        const errMsg = cdpErr instanceof Error ? cdpErr.message : String(cdpErr);
        // If a custom batch transport rejected without reporting per-command progress,
        // we cannot prove mousePressed was never enqueued — fail closed against fallback.
        const pressUncertainAfterBatch = batchEntered && !batchReportedProgress;
        const pressPossiblySent = pressMayHaveBeenSent || pressUncertainAfterBatch;
        const dialog = dialogOfError(cdpErr);
        if (dialog) {
          // Only claim press success when the press batch finished (e.g. release-triggered dialog)
          // or mouseMoved resolved cleanly before mousePressed triggered a mousedown dialog.
          // Never claim success for a pre-enqueue, move-stage, or ambiguous-move dialog.
          if (!pressConfirmed && !(pressMayHaveBeenSent && moveResolved)) {
            const reason = dispatchStage === 'none'
              ? 'A JavaScript dialog opened before the mouse move/press'
              : 'A JavaScript dialog opened on the pointer move, before the press';
            return { success: false, fallbackNeeded: false, executionTier: 'cdp_trusted', reason, data: { dialog } };
          }
          // The press landed and the page answered it with a JavaScript dialog (a `confirm()` in a
          // click handler). The frozen release settles on its own once the dialog is answered.
          return {
            success: true,
            executionTier: 'cdp_trusted',
            data: { ok: true, executed: true, tier: 'cdp_trusted', executionTier: 'cdp_trusted', inputType: touchCapable ? 'touch' : undefined, x: clickX, y: clickY, rect, dialog },
          };
        }
        console.warn(`[tab-automation-host] Trusted click CDP failure at stage '${dispatchStage}': ${errMsg}`);
        if (pressPossiblySent) {
          if (dispatchStage !== 'released' && (typeof wc.isDestroyed !== 'function' || !wc.isDestroyed())) {
            let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', {
                  type: 'mouseReleased',
                  x: clickX,
                  y: clickY,
                  button: 'left',
                  buttons: 0,
                  clickCount: 1,
                }, 1000),
                new Promise((_, reject) => {
                  cleanupTimer = setTimeout(() => reject(new Error('Cleanup mouse release timed out')), 1000);
                  cleanupTimer.unref?.();
                }),
              ]);
            } catch {
              // Bounded cleanup error ignored
            } finally {
              if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
            }
          }
          return {
            success: false,
            fallbackNeeded: false,
            executionTier: 'cdp_trusted',
            reason: dispatchStage === 'releasing'
              ? `CDP mouse release failed after mousePressed: ${errMsg}`
              : `CDP mouse press failed after mousePressed may have been sent: ${errMsg}`,
          };
        }

        return {
          success: false,
          fallbackNeeded: true,
          executionTier: 'cdp_trusted',
          reason: `CDP dispatch failed: ${errMsg}`,
        };
      } finally {
        if (focusEmulationEnabled) {
          try {
            await this.sendCdpInputCommand(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 1000);
          } catch (err) {
            // Refused while the click's dialog shows; switch it off once the page is answered.
            const devTools = this.ctx.tabDevToolsHost;
            if (isDialogOpenError(err) && devTools) {
              void devTools.jsDialogs.waitClosed(wc.id, 10 * 60_000)
                .then((closed) => (closed && !wc.isDestroyed()
                  ? this.sendCdpInputCommand(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 1000)
                  : undefined))
                .catch(() => {});
            }
          }
        }
      }
    };
    return this.ctx.withAgentInput ? this.ctx.withAgentInput(dispatch) : dispatch();
  }

  /**
   * Include focus and actionability checks in the frame hold, not just the CDP input.
   * Uses a short linger so warm bursts of background actions reuse the painting surface
   * instead of paying per-call attach/BrowserWindow/visibilitychange churn.
   */
  private withInputSurface<T>(tabId: string, pane: SplitPaneId, action: () => Promise<T>): Promise<T> {
    if (!this.ctx.withPaintingSurface || this.ctx.getActiveTabId() === tabId) return action();
    return this.ctx.withPaintingSurface(tabId, pane, action, { lingerMs: INPUT_SURFACE_LINGER_MS });
  }

  private async executeTrustedHover(
    wc: Electron.WebContents,
    focusScript?: string,
    x?: number,
    y?: number,
    targetSelector?: string,
    driftGuard?: DocumentDrift
  ): Promise<{ success: boolean; data?: unknown; reason?: string; fallbackNeeded?: boolean; executionTier?: 'cdp_trusted' | 'isolated_synthetic' }> {
    let hoverX = x;
    let hoverY = y;
    let rect: { x: number; y: number; width: number; height: number; centerX?: number; centerY?: number } | undefined = undefined;

    if (focusScript) {
      const rawRes = await this.executeInIsolatedWorld(wc, focusScript);
      const res = validateActionResponse(rawRes);
      if (!res.ok) {
        if (res.code && BLOCKING_PREFLIGHT_CODES[res.code]) {
          return {
            success: false,
            fallbackNeeded: false,
            reason: res.error || 'Action refused by the actionability gate',
            data: { ok: false, error: res.error, code: res.code, metadata: res.metadata },
          };
        }
        return { success: false, reason: res.error || 'Failed to resolve element for trusted hover', fallbackNeeded: true };
      }
      rect = res.rect;
      // Same rule as the click path: a resolved target is hovered at the point
      // the pre-flight proved, never at a caller offset the gate did not check.
      if (rect && typeof rect.centerX === 'number' && typeof rect.centerY === 'number') {
        hoverX = rect.centerX;
        hoverY = rect.centerY;
      }
    }

    if (typeof hoverX !== 'number' || typeof hoverY !== 'number') {
      return { success: false, reason: 'Coordinates could not be resolved for CDP hover', fallbackNeeded: true };
    }
    if (!wc.debugger) {
      return { success: false, fallbackNeeded: true, reason: 'Debugger interface not available' };
    }

    if (!wc.debugger.isAttached()) {
      try {
        wc.debugger.attach('1.3');
      } catch (attachErr) {
        const detail = attachErr instanceof Error ? attachErr.message : String(attachErr);
        return { success: false, fallbackNeeded: true, reason: `Debugger busy: ${detail}` };
      }
    }

    const pointX: number = hoverX;
    const pointY: number = hoverY;

    const dispatch = async (): Promise<{ success: boolean; data?: unknown; reason?: string; fallbackNeeded?: boolean; executionTier?: 'cdp_trusted' | 'isolated_synthetic' }> => {
      const drifted = driftGuard?.();
      if (drifted) return { success: false, fallbackNeeded: false, reason: drifted };
      let focusEmulationEnabled = false;
      try {
        // Focus emulation only — never wc.focus(): a real DOM focus move would
        // steal the window's focus surface from whatever chrome the user is on.
        await this.sendCdpInputCommand(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true });
        focusEmulationEnabled = true;
      } catch {}
      try {
        wc.executeJavaScript(`(() => {
          try {
            if (typeof window.__antifanAgentHover === 'function') {
              window.__antifanAgentHover('', ${hoverX}, ${hoverY}, 'Hovering');
            } else if (typeof window.__antifanAgentMove === 'function') {
              window.__antifanAgentMove(${hoverX}, ${hoverY}, 'Hovering');
            }
          } catch {}
        })()`).catch(() => {});

        const moveTo = (px: number, py: number) =>
          this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
        // true/false is a measured :hover reading; null means the reading itself failed.
        const readHover = async (px: number, py: number): Promise<boolean | null> => {
          try {
            const verifyScript = `(() => {
              try {
                const el = document.elementFromPoint(${px}, ${py});
                if (el && (el.matches(':hover') || (el.closest && el.closest(':hover')))) return true;
                ${targetSelector ? `const t = document.querySelector(${JSON.stringify(targetSelector)}); if (t && t.matches(':hover')) return true;` : ''}
                return false;
              } catch { return false; }
            })()`;
            return Boolean(await this.executeInIsolatedWorld(wc, verifyScript));
          } catch {
            return null;
          }
        };
        await moveTo(pointX, pointY);
        let hoverActive = await readHover(pointX, pointY);
        let landedX = pointX;
        let landedY = pointY;
        let recovery: string | undefined;
        if (hoverActive === false) {
          // A single move can land before the page has laid out the target, or on a point the
          // page only treats as hovered after the pointer travels into it. Bring the target into
          // view, then approach its centre from a corner so the page sees an entering pointer.
          let centerX = pointX;
          let centerY = pointY;
          let halfW = rect ? Math.max(1, rect.width / 2) : 12;
          let halfH = rect ? Math.max(1, rect.height / 2) : 12;
          if (targetSelector) {
            try {
              const moved = await this.executeInIsolatedWorld(wc, `(() => {
                try {
                  const t = document.querySelector(${JSON.stringify(targetSelector)});
                  if (!t) return null;
                  t.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                  const r = t.getBoundingClientRect();
                  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
                } catch { return null; }
              })()`) as { x: number; y: number; w: number; h: number } | null;
              if (moved && Number.isFinite(moved.x) && Number.isFinite(moved.y)) {
                centerX = moved.x;
                centerY = moved.y;
                halfW = Math.max(1, moved.w / 2);
                halfH = Math.max(1, moved.h / 2);
              }
            } catch {}
          }
          const corner = { x: Math.max(0, centerX - halfW + 1), y: Math.max(0, centerY - halfH + 1) };
          const mid = { x: (corner.x + centerX) / 2, y: (corner.y + centerY) / 2 };
          for (const step of [corner, mid, { x: centerX, y: centerY }]) {
            await moveTo(step.x, step.y);
            const gate = Promise.withResolvers<void>();
            setTimeout(() => gate.resolve(), 30);
            await gate.promise;
          }
          landedX = centerX;
          landedY = centerY;
          hoverActive = await readHover(centerX, centerY);
          recovery = 'scroll-into-view-and-approach';
          if (hoverActive === false) {
            const reason = `HOVER_NOT_ACTIVE: CSS :hover is still inactive at (${Math.round(centerX)}, ${Math.round(centerY)}) after real mouse movement, scroll into view and a 3-step approach${targetSelector ? ` on '${targetSelector}'` : ''}; the element may be covered, pointer-events:none, or drive its menu from a different element`;
            return {
              success: false,
              fallbackNeeded: false,
              executionTier: 'cdp_trusted',
              reason,
              data: { ok: false, code: 'HOVER_NOT_ACTIVE', error: reason, tier: 'cdp_trusted', executionTier: 'cdp_trusted', hoverActive: false, x: centerX, y: centerY, rect, recovery },
            };
          }
        }
        return {
          success: true,
          executionTier: 'cdp_trusted',
          data: { ok: true, executed: true, tier: 'cdp_trusted', executionTier: 'cdp_trusted', hoverActive: hoverActive === true, x: landedX, y: landedY, rect, ...(recovery ? { recovery } : {}) },
        };
      } catch (cdpErr) {
        console.warn(`[tab-automation-host] CDP Input.dispatchMouseEvent (mouseMoved) failed, using fallback: ${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}`);
        return {
          success: false,
          fallbackNeeded: true,
          executionTier: 'cdp_trusted',
          reason: `CDP dispatch failed: ${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}`,
        };
      } finally {
        // Symmetric focus-emulation teardown: hover must not leave input focus
        // emulated after the gesture completes, mirroring executeTrustedClick.
        if (focusEmulationEnabled) {
          try {
            await this.sendCdpInputCommand(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 1000);
          } catch {}
        }
      }
    };
    return this.ctx.withAgentInput ? this.ctx.withAgentInput(dispatch) : dispatch();
  }

  private ensureTargetTabReady(targetId: string, target: NativeTabRecord): Promise<boolean> | undefined {
    const mobileMissing =
      target.state?.splitMode === true &&
      (!target.mobileView || target.mobileView.webContents?.isDestroyed?.() === true);
    if (target.state?.hibernated === true || !target.view || target.view.webContents?.isDestroyed?.() || mobileMissing) {
      return this.ctx.ensureTabReady?.(targetId);
    }
    return undefined;
  }
  public async dispatchAgentAction(
    action: 'click' | 'type' | 'move' | 'hover' | 'scroll' | 'highlight' | 'clear' | 'trajectory',
    params: {
      selector?: string;
      ref?: string;
      x?: number;
      y?: number;
      text?: string;
      /** The text is a secret: the field is masked in screenshots before it is typed, and typing is always trusted. */
      secret?: boolean;
      clear?: boolean;
      trusted?: boolean;
      force?: boolean;
      deltaY?: number;
      label?: string;
      color?: string;
      tabId?: string;
      paneId?: SplitPaneId;
      noAutoDismiss?: boolean;
      presetId?: string;
      speed?: 'fast' | 'natural' | 'slow';
      smoothScroll?: boolean;
      /** When true, a click or type that starts no navigation reports `navigated:false` with a hint after waiting; the dispatched action still counts as done. */
      expectNavigation?: boolean;
      /** With `expectNavigation`: how long to wait for the navigation to start, 100-15000 ms (default 3000). */
      navigationTimeoutMs?: number;
      /** Opt-in actionability auto-wait timeout in ms (200-10000, default 1500). */
      actionTimeoutMs?: number;
      /** Text / role locator, used when neither `ref` nor `selector` is given. */
      locator?: unknown;
    }
  ): Promise<{ success: boolean; data?: unknown; reason?: string }> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'dispatchAgentAction');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      return { success: false, reason: `Tab '${targetId}' not found` };
    }
    this.ctx.noteVisualActivity?.(targetId);
    const resolvedActionTimeoutMs = params.actionTimeoutMs !== undefined ? clampActionTimeoutMs(params.actionTimeoutMs) : undefined;

    try {
      // Capture focus before yielding. A foreground switch must never retarget a queued action.
      const effectivePane: SplitPaneId = params.paneId || (target.state.splitMode ? target.focusedPane || target.state.splitFocusedPane || 'desktop' : 'desktop');
      if (!target.state.hibernated && target.view?.webContents?.isDestroyed?.()) {
        return { success: false, reason: 'WebContents destroyed' };
      }
      const waking = this.ensureTargetTabReady(targetId, target);
      if (waking && !await waking) return { success: false, reason: 'Target tab not ready' };
    const navExpect = navigationExpectation(params);

    // A locator stands in for a ref or selector: resolve it against the live page first, then run
    // the action on the element it names. Resolution is its own target operation, so it must
    // finish before the action queues its own.
    const hasRef = typeof params.ref === 'string' && params.ref.trim().length > 0;
    if (params.locator !== undefined && !hasRef && !params.selector && action !== 'clear' && action !== 'trajectory') {
      let located: LocatorResolution;
      try {
        located = await this.resolveLocator(params.locator, { tabId: targetId, paneId: effectivePane });
      } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
        return { success: false, reason: err instanceof Error ? err.message : String(err), data: code ? { code } : undefined };
      }
      if (!located.ok) {
        return {
          success: false,
          reason: located.error,
          data: { ok: false, code: located.code, error: located.error, matchCount: located.matchCount, candidates: located.candidates, ...(located.truncated ? { truncated: true } : {}) },
        };
      }
      const acted = await this.dispatchAgentAction(action, { ...params, tabId: targetId, paneId: effectivePane, locator: undefined, selector: located.selector });
      const prior = acted.data && typeof acted.data === 'object' ? (acted.data as Record<string, unknown>) : {};
      return {
        ...acted,
        data: { ...prior, locator: { selector: located.selector, matchCount: located.matchCount, index: located.index, candidate: located.candidate } },
      };
    }

    // 1. Ref Mode — Strict Fail-Closed Main Resolution & Synchronous World-1004 Execution
    if (typeof params.ref === 'string' && params.ref.trim().length > 0) {
      const refToken = params.ref.trim();

      return await this.withTabAgentWorking(targetId, async () => {
        return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
          const curTab = this.ctx.getTabRecord(targetId);
          if (!curTab) return { success: false, reason: 'Tab closed' };
          const wc = this.ctx.getTabWebContents(targetId, effectivePane);
          if (!wc || wc.isDestroyed()) return { success: false, reason: 'WebContents destroyed' };

          const curEpoch = this.ctx.getBrowserEpoch();
          const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
          const curDocGen = this.documentGenerationOf(targetId, effectivePane);
          const curUrl = wc.getURL();
          const baseline: DocumentBaseline = { generation: curDocGen, url: curUrl };
          const drift = this.documentDriftGuard(wc, targetId, effectivePane, baseline.generation);

          let descriptor: SemanticElementDescriptor;
          try {
            if (!this.ctx.semanticRefRegistry) {
              throw new CapabilityError('RUNTIME_DRAINING', 'Ref registry is not available');
            }
            descriptor = this.ctx.semanticRefRegistry.resolveRef({
              tabId: targetId,
              paneId: effectivePane,
              browserEpoch: curEpoch,
              documentGeneration: curGen,
              documentUrl: curUrl,
            }, refToken);
          } catch (err: unknown) {
            const reason = err instanceof Error ? err.message : String(err);
            const code =
              err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
                ? err.code
                : undefined;
            const baseMetadata =
              err && typeof err === 'object' && 'details' in err && err.details && typeof err.details === 'object'
                ? (err.details as Record<string, unknown>)
                : undefined;
            const recoveryMeta = code
              ? buildActionErrorRecovery({ code, tabId: targetId, ref: refToken })
              : undefined;
            const metadata = baseMetadata || recoveryMeta
              ? { ...(baseMetadata || {}), ...(recoveryMeta || {}) }
              : undefined;
            return { success: false, reason, data: code ? { code, ...(metadata ? { metadata } : {}) } : undefined };
          }

          if (this.ctx.getSemanticDocumentGeneration(targetId, effectivePane) !== curGen || wc.isDestroyed()) {
            return { success: false, reason: 'Document navigated during preflight' };
          }

          try {
            if (params.trusted !== false && action === 'click') {
              const focusScript = buildIsolatedExecutorScript({
                action: 'focus',
                ref: refToken,
                descriptor,
                force: params.force,
                noAutoDismiss: params.noAutoDismiss || this.isNoAutoDismiss(targetId),
                presetId: params.presetId,
                documentUrl: curUrl,
                nonce: descriptor.nonce,
                tabId: targetId,
                ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
              });
              const trustedRes = await this.withInputSurface(targetId, effectivePane, () => this.executeTrustedClick(wc, focusScript, params.x, params.y, params.presetId, drift, this.ctx.getActiveTabId() === targetId));
              if (trustedRes.success) {
                return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, trustedRes, navExpect);
              }
              if (!trustedRes.fallbackNeeded) {
                return trustedRes;
              }
              this.warnTrustedDowngrade(trustedRes, action);
            }

            if (params.trusted !== false && action === 'hover') {
              const focusScript = buildIsolatedExecutorScript({
                action: 'focus',
                ref: refToken,
                descriptor,
                nonce: descriptor.nonce,
                documentUrl: curUrl,
                force: params.force,
                skipFocus: true,
                // The focus gate is input-bearing, so it would auto-dismiss popups unless told not to.
                noAutoDismiss: params.noAutoDismiss || this.isNoAutoDismiss(targetId),
                presetId: params.presetId,
                tabId: targetId,
                ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
              });
              const trustedRes = await this.withInputSurface(targetId, effectivePane, () => this.executeTrustedHover(wc, focusScript, params.x, params.y, params.selector, drift));
              if (trustedRes.success) {
                return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, trustedRes, navExpect);
              }
              if (!trustedRes.fallbackNeeded) {
                return trustedRes;
              }
              this.warnTrustedDowngrade(trustedRes, action);
            }
            if ((params.trusted || params.secret === true) && action === 'type' && typeof params.text === 'string') {
              const focusScript = buildIsolatedExecutorScript({
                action: 'focus',
                ref: refToken,
                descriptor,
                clear: params.clear,
                force: params.force,
                forTyping: true,
                documentUrl: curUrl,
                nonce: descriptor.nonce,
                tabId: targetId,
                ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
              });
              const trustedRes = await this.withInputSurface(targetId, effectivePane, () => this.executeTrustedType(wc, focusScript, params.text!, params.clear, params.secret === true, drift, this.ctx.getActiveTabId() === targetId));
              return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, trustedRes, navExpect);
            }

            if (!isIsolatedAction(action)) {
              return { success: false, reason: `Unsupported action: "${action}"` };
            }
            const script = buildIsolatedExecutorScript({
              action,
              ref: refToken,
              descriptor,
              text: params.text,
              clear: params.clear,
              trusted: params.trusted,
              force: params.force,
              deltaY: params.deltaY,
              documentUrl: curUrl,
              nonce: descriptor.nonce,
              color: action === 'highlight' ? sanitizeHighlightColor(params.color) : undefined,
              label: params.label,
              tabId: targetId,
              ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
            });

            const drifted = drift();
            if (drifted) return { success: false, reason: drifted };
            const rawRes = action === 'type'
              ? await this.withInputSurface(targetId, effectivePane, () => this.executeInIsolatedWorld(wc, script))
              : await this.executeInIsolatedWorld(wc, script);
            const res = validateActionResponse(rawRes);

            if (wc.isDestroyed()) {
              return { success: false, reason: NAVIGATED_DURING_ACTION };
            }
            if (!res.ok) {
              return { success: false, reason: res.error, data: { ...res, executionTier: 'isolated_synthetic' } };
            }
            if (res.executed && (action === 'click' || action === 'type')) {
              return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, { success: true, data: { ...res, executionTier: 'isolated_synthetic' } }, navExpect);
            }
            if (this.documentGenerationOf(targetId, effectivePane) !== curDocGen) {
              return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, { success: res.executed, data: { ...res, executionTier: 'isolated_synthetic' } });
            }
            if (action === 'hover' || action === 'move') {
              const hoverActive = Boolean('hoverActive' in res && res.hoverActive);
              return {
                success: res.executed,
                data: {
                  ...res,
                  executionTier: 'isolated_synthetic',
                  hoverActive,
                  ...(!hoverActive ? { hint: 'Synthetic hover dispatched events but CSS :hover is inactive. Use anti.trace.interaction for trusted CDP hover.' } : {}),
                },
                ...(!hoverActive ? { reason: 'Synthetic hover dispatched events but CSS :hover is inactive. Use anti.trace.interaction for trusted CDP hover.' } : {}),
              };
            }
            return { success: res.executed, data: { ...res, executionTier: 'isolated_synthetic' } };
          } catch (err: unknown) {
            const reason = err instanceof Error ? err.message : String(err);
            const code =
              err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
                ? err.code
                : undefined;
            const metadata =
              err && typeof err === 'object' && 'details' in err && err.details && typeof err.details === 'object'
                ? (err.details as Record<string, unknown>)
                : undefined;
            return { success: false, reason, data: code ? { code, ...(metadata ? { metadata } : {}) } : undefined };
          }
        });
      });
    }

    // 2. Explicit Selector / Coordinate / Non-ref Mode (FIFO synchronized with target operations)
    return await this.withTabAgentWorking(targetId, async () => {
      return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
        const wc = this.ctx.getTabWebContents(targetId, effectivePane);
        if (!wc || wc.isDestroyed()) return { success: false, reason: 'WebContents destroyed' };

        try {
          if (action === 'trajectory') {
            const trajRes = await this.agentTrajectoryInternal(params, effectivePane);
            return { success: Boolean(trajRes.success), data: trajRes };
          }
          if (action === 'clear') {
            try {
              await this.sendCdpInputCommand(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 1000);
            } catch {}
            await this.executeInIsolatedWorld(wc, `(() => {
              const ids = ['__antifan_agent_overlay__', '__antifan_agent_cursor__', '__antifan_agent_highlight__', '__antifan_agent_banner__', '__antifan_agent_style__'];
              for (let i = 0; i < ids.length; i++) {
                const el = document.getElementById(ids[i]);
                if (el) el.remove();
              }
              return { ok: true, executed: true };
            })()`);
            return { success: true };
          }
          const isActiveTab = this.ctx.getActiveTabId() === targetId;
          // Visual cursor/overlay injection is only observable on the presented tab (or explicit highlight).
          // Skipping it on background tabs avoids re-parsing 35 KB of overlay JS per call and prevents
          // cursor ripple animations from kicking Blink's 1 Hz hidden BeginMainFrame timer.
          if (isActiveTab || action === 'highlight') {
            await this.ensureAgentBrowserInjected(targetId, effectivePane);
          }
          if (action === 'scroll' && isActiveTab) {
            wc.executeJavaScript(`(() => {
              try {
                if (typeof window.__antifanAgentScroll === 'function') {
                  window.__antifanAgentScroll(${params.deltaY ?? params.y ?? 400}, ${JSON.stringify(params.selector || '')});
                }
              } catch {}
            })()`).catch(() => {});
          }
          if (action === 'highlight') {
            const highlightColor = sanitizeHighlightColor(params.color) || '';
            wc.executeJavaScript(`(() => {
              try {
                if (typeof window.__antifanAgentHighlight === 'function') {
                  window.__antifanAgentHighlight(${JSON.stringify(params.selector || '')}, ${JSON.stringify(params.label || '')}, ${JSON.stringify(highlightColor)});
                }
              } catch {}
            })()`).catch(() => {});
          }
          if (params.trusted !== false && action === 'click') {
            const focusScript = params.selector ? buildIsolatedExecutorScript({
              action: 'focus',
              selector: params.selector,
              x: params.x,
              y: params.y,
              force: params.force,
              noAutoDismiss: params.noAutoDismiss || this.isNoAutoDismiss(targetId),
              presetId: params.presetId,
              documentUrl: wc.getURL(),
              nonce: generateCollectionNonce(),
              tabId: targetId,
              ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
            }) : undefined;
            const baseline = this.documentBaseline(wc, targetId, effectivePane);
            const drift = this.documentDriftGuard(wc, targetId, effectivePane, baseline.generation);
            const trustedRes = await this.withInputSurface(targetId, effectivePane, () => this.executeTrustedClick(wc, focusScript, params.x, params.y, params.presetId, drift, isActiveTab));
            if (trustedRes.success) {
              return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, trustedRes, navExpect);
            }
            if (!trustedRes.fallbackNeeded) {
              return trustedRes;
            }
            this.warnTrustedDowngrade(trustedRes, action);
          }

          if (params.trusted !== false && action === 'hover') {
            const focusScript = params.selector ? buildIsolatedExecutorScript({
              action: 'focus',
              selector: params.selector,
              x: params.x,
              y: params.y,
              documentUrl: wc.getURL(),
              force: params.force,
              skipFocus: true,
              noAutoDismiss: params.noAutoDismiss || this.isNoAutoDismiss(targetId),
              presetId: params.presetId,
              nonce: generateCollectionNonce(),
              tabId: targetId,
              ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
            }) : undefined;
            const baseline = this.documentBaseline(wc, targetId, effectivePane);
            const drift = this.documentDriftGuard(wc, targetId, effectivePane, baseline.generation);
            const trustedRes = await this.withInputSurface(targetId, effectivePane, () => this.executeTrustedHover(wc, focusScript, params.x, params.y, params.selector, drift));
            if (trustedRes.success) {
              return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, trustedRes, navExpect);
            }
            if (!trustedRes.fallbackNeeded) {
              return trustedRes;
            }
            this.warnTrustedDowngrade(trustedRes, action);
          }
          if ((params.trusted || params.secret === true) && action === 'type' && typeof params.text === 'string') {
            const focusScript = buildIsolatedExecutorScript({
              action: 'focus',
              selector: params.selector,
              x: params.x,
              y: params.y,
              clear: params.clear,
              force: params.force,
              forTyping: true,
              noAutoDismiss: params.noAutoDismiss || this.isNoAutoDismiss(targetId),
              presetId: params.presetId,
              documentUrl: wc.getURL(),
              nonce: generateCollectionNonce(),
              tabId: targetId,
              ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
            });
            const baseline = this.documentBaseline(wc, targetId, effectivePane);
            const drift = this.documentDriftGuard(wc, targetId, effectivePane, baseline.generation);
            const trustedRes = await this.withInputSurface(targetId, effectivePane, () => this.executeTrustedType(wc, focusScript, params.text!, params.clear, params.secret === true, drift, isActiveTab));
            return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, trustedRes, navExpect);
          }

          if (!isIsolatedAction(action)) {
            return { success: false, reason: `Unsupported action: "${action}"` };
          }
          const script = buildIsolatedExecutorScript({
            action,
            selector: params.selector,
            x: params.x,
            y: params.y,
            text: params.text,
            clear: params.clear,
            trusted: params.trusted,
            force: params.force,
            deltaY: params.deltaY,
            noAutoDismiss: params.noAutoDismiss || this.isNoAutoDismiss(targetId),
            presetId: params.presetId,
            documentUrl: wc.getURL(),
            nonce: generateCollectionNonce(),
            tabId: targetId,
            ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
          });
          const baseline = this.documentBaseline(wc, targetId, effectivePane);
          const rawRes = action === 'type'
            ? await this.withInputSurface(targetId, effectivePane, () => this.executeInIsolatedWorld(wc, script))
            : await this.executeInIsolatedWorld(wc, script);
          const res = validateActionResponse(rawRes);
          if (res.ok && res.executed && (action === 'click' || action === 'type')) {
            return await this.reconcileNavigation(wc, targetId, effectivePane, baseline, { success: true, data: { ...res, executionTier: 'isolated_synthetic' } }, navExpect);
          }
          if (!res.ok) {
            return { success: false, reason: res.error, data: { ...res, executionTier: 'isolated_synthetic' } };
          }
          if (action === 'hover' || action === 'move') {
            const hoverActive = Boolean('hoverActive' in res && res.hoverActive);
            return {
              success: res.executed,
              data: {
                ...res,
                executionTier: 'isolated_synthetic',
                hoverActive,
                ...(!hoverActive ? { hint: 'Synthetic hover dispatched events but CSS :hover is inactive. Use anti.trace.interaction for trusted CDP hover.' } : {}),
              },
              ...(!hoverActive ? { reason: 'Synthetic hover dispatched events but CSS :hover is inactive. Use anti.trace.interaction for trusted CDP hover.' } : {}),
            };
          }
          return { success: res.executed, data: { ...res, executionTier: 'isolated_synthetic' } };
        } catch (err: unknown) {
          const reason = err instanceof Error ? err.message : String(err);
          const code =
            err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
              ? err.code
              : undefined;
          const metadata =
            err && typeof err === 'object' && 'details' in err && err.details && typeof err.details === 'object'
              ? (err.details as Record<string, unknown>)
              : undefined;
          return { success: false, reason, data: code ? { code, ...(metadata ? { metadata } : {}) } : undefined };
        }
      });
    });
    } finally {
      this.ctx.noteVisualActivity?.(targetId);
    }
  }

  private documentGenerationOf(tabId: string, paneId: SplitPaneId): number {
    return this.ctx.getCrossDocumentGeneration
      ? this.ctx.getCrossDocumentGeneration(tabId, paneId)
      : this.ctx.getSemanticDocumentGeneration(tabId, paneId);
  }

  public async agentClick(params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: SplitPaneId }): Promise<boolean> {
    const res = await this.dispatchAgentAction('click', params);
    return res.success;
  }

  public async agentType(params: { selector?: string; ref?: string; text: string; clear?: boolean; secret?: boolean; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: SplitPaneId }): Promise<boolean> {
    const res = await this.dispatchAgentAction('type', params);
    return res.success;
  }
  public async agentScroll(params: { deltaY?: number; selector?: string; ref?: string; tabId?: string; paneId?: SplitPaneId }): Promise<boolean> {
    const res = await this.dispatchAgentAction('scroll', params);
    return res.success;
  }

  private async waitForDocumentLoad(wc: Electron.WebContents, maxMs: number): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (!wc.isDestroyed() && typeof wc.isLoading === 'function' && wc.isLoading() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private documentBaseline(wc: Electron.WebContents, tabId: string, paneId: SplitPaneId): DocumentBaseline {
    return { generation: this.documentGenerationOf(tabId, paneId), url: wc.isDestroyed() ? '' : wc.getURL() };
  }

  private documentDriftGuard(wc: Electron.WebContents, tabId: string, paneId: SplitPaneId, baselineGeneration: number): DocumentDrift {
    return () => (wc.isDestroyed() || this.documentGenerationOf(tabId, paneId) !== baselineGeneration ? NAVIGATED_DURING_ACTION : undefined);
  }

  /**
   * Waits until a navigation that has started has committed, so the URL read afterwards belongs to
   * the new document. The generation moves when the navigation starts, and `getURL()` still names
   * the old document until commit. Committed means the URL changed, or the tab stopped loading
   * (a navigation to the same URL never changes it) on two readings in a row, so a navigation
   * that has not yet raised the loading flag is not mistaken for a finished one.
   */
  private async waitForNavigationCommit(wc: Electron.WebContents, urlBefore: string, maxMs: number): Promise<boolean> {
    const deadline = Date.now() + maxMs;
    let idleReadings = 0;
    for (;;) {
      if (wc.isDestroyed()) return false;
      if (wc.getURL() !== urlBefore) return true;
      const loading = typeof wc.isLoading === 'function' && wc.isLoading();
      idleReadings = loading ? 0 : idleReadings + 1;
      if (idleReadings >= 2) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Settles what an action that already dispatched did to the document. A navigation the action
   * itself caused is the expected outcome of a click on a link or a submit, so it reports
   * success with `navigated`, the URL of the committed document and the new generation; reading
   * it as a failure made callers repeat a click that had worked. A navigation still pending at the
   * commit deadline is reported as `navigationPending` without a URL. A destroyed WebContents is
   * still a failure: the outcome of the action is unknowable.
   *
   * `expectNavigation` never turns a dispatched action into a failure: the click happened and its
   * side effects stand, so a caller that retried on `success:false` would repeat them. When no
   * navigation started within the window the action stays successful and reports
   * `navigated:false` with a hint.
   */
  private async reconcileNavigation<T extends { success: boolean; data?: unknown; reason?: string }>(
    wc: Electron.WebContents,
    targetId: string,
    paneId: SplitPaneId,
    baseline: DocumentBaseline,
    result: T,
    expectation?: NavigationExpectation
  ): Promise<T | { success: false; reason: string; data?: unknown }> {
    if (wc.isDestroyed()) return { success: false, reason: NAVIGATED_DURING_ACTION };
    let changed = this.documentGenerationOf(targetId, paneId) !== baseline.generation;
    if (!changed && expectation?.expected === true && result.success) {
      const deadline = Date.now() + expectation.waitMs;
      while (!changed && Date.now() < deadline && !wc.isDestroyed()) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (wc.isDestroyed()) break;
        changed = this.documentGenerationOf(targetId, paneId) !== baseline.generation;
      }
      if (wc.isDestroyed()) return { success: false, reason: NAVIGATED_DURING_ACTION };
    }
    if (!result.success) return result;
    const prior = result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : {};
    if (changed) {
      const committed = await this.waitForNavigationCommit(wc, baseline.url, NAVIGATION_COMMIT_WAIT_MS);
      if (wc.isDestroyed()) return { success: false, reason: NAVIGATED_DURING_ACTION };
      const documentGeneration = this.documentGenerationOf(targetId, paneId);
      return {
        ...result,
        data: { ...prior, navigated: true, ...(committed ? { committedUrl: wc.getURL() } : { navigationPending: true }), documentGeneration },
      };
    }
    if (expectation?.expected === true) {
      return {
        ...result,
        data: {
          ...prior,
          navigated: false,
          committedUrl: wc.getURL(),
          documentGeneration: this.documentGenerationOf(targetId, paneId),
          hint: `expectNavigation: the action dispatched but no navigation started within ${expectation.waitMs}ms; the document is still ${wc.getURL()}. The action's own effect stands, so do not repeat it blindly.`,
        },
      };
    }
    return result;
  }

  /**
   * Resolves a text / role locator to one element of the live page, in the isolated world. The
   * answer is a selector that addresses that element, or the candidates that make the locator
   * unusable (none, several, an `nth` out of range). Serialized with the tab's other operations.
   */
  public async resolveLocator(
    locatorInput: unknown,
    options: { tabId?: string; paneId?: SplitPaneId; waitMs?: number } = {}
  ): Promise<LocatorResolution> {
    const locator: ElementLocator = parseElementLocator(locatorInput);
    const targetId = this.resolveAutomationTargetId(options.tabId, 'resolveLocator');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) throw new CapabilityError('TARGET_STALE', `Tab '${targetId}' not found`);
    const splitHasLiveMobile = Boolean(target.state.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const pane: SplitPaneId = options.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    return await this.ctx.runTargetOperation(targetId, pane, async () => {
      const wc = this.ctx.getTabWebContents(targetId, pane);
      if (!wc || wc.isDestroyed()) throw new CapabilityError('TARGET_STALE', 'WebContents destroyed');
      return parseLocatorResolution(await this.executeInIsolatedWorld(wc, buildLocatorResolveScript(locator, options.waitMs)));
    });
  }

  /** Reads the checked / pressed / selected state of the target, without scrolling or clicking. */
  private async readControlState(
    targetId: string,
    pane: SplitPaneId,
    endpoint: { ref?: string; selector?: string },
    actionTimeoutMs?: number
  ): Promise<{ ok: true; state: Record<string, unknown> } | { ok: false; reason: string; code?: string; metadata?: Record<string, unknown> }> {
    return await this.ctx.runTargetOperation(targetId, pane, async () => {
      const wc = this.ctx.getTabWebContents(targetId, pane);
      if (!wc || wc.isDestroyed()) return { ok: false as const, reason: 'WebContents destroyed', code: 'TARGET_STALE' };
      try {
        const script = this.buildDragEndpointScript(endpoint, targetId, pane, wc.getURL(), 'probe', undefined, true, actionTimeoutMs);
        const res = validateActionResponse(await this.executeInIsolatedWorld(wc, script));
        if (!res.ok) return { ok: false as const, reason: res.error, code: res.code, ...(res.metadata ? { metadata: res.metadata } : {}) };
        const state = res.metadata && typeof res.metadata.controlState === 'object' && res.metadata.controlState
          ? (res.metadata.controlState as Record<string, unknown>)
          : undefined;
        if (!state) return { ok: false as const, reason: 'The page returned no control state' };
        return { ok: true as const, state };
      } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
        const baseMetadata =
          err && typeof err === 'object' && 'details' in err && err.details && typeof err.details === 'object'
            ? (err.details as Record<string, unknown>)
            : undefined;
        const recoveryMeta = code ? buildActionErrorRecovery({ code, tabId: targetId, ref: endpoint.ref, selector: endpoint.selector }) : undefined;
        const metadata = baseMetadata || recoveryMeta ? { ...(baseMetadata || {}), ...(recoveryMeta || {}) } : undefined;
        return { ok: false as const, reason: err instanceof Error ? err.message : String(err), code, ...(metadata ? { metadata } : {}) };
      }
    });
  }

  /**
   * Puts a checkbox, radio, switch or toggle into the requested state. The state is read first
   * and the control is clicked only when it differs, so the call is idempotent where a bare click
   * would flip a control that was already right. The state is read back after the click (a
   * framework may apply it a frame later), and `applied` is true only when the read-back matches.
   */
  public async setControl(params: {
    ref?: string;
    selector?: string;
    locator?: unknown;
    state: boolean;
    trusted?: boolean;
    force?: boolean;
    actionTimeoutMs?: number;
    tabId?: string;
    paneId?: SplitPaneId;
  }): Promise<{ success: boolean; data?: Record<string, unknown>; reason?: string; code?: string }> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'setControl');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) return { success: false, reason: `Tab '${targetId}' not found`, code: 'TARGET_STALE' };
    const splitHasLiveMobile = Boolean(target.state.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const pane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    const resolvedActionTimeoutMs = params.actionTimeoutMs !== undefined ? clampActionTimeoutMs(params.actionTimeoutMs) : undefined;

    const ref = typeof params.ref === 'string' ? params.ref.trim() : '';
    let selector = typeof params.selector === 'string' ? params.selector.trim() : '';
    let locatorInfo: Record<string, unknown> | undefined;
    if (!ref && !selector && params.locator !== undefined) {
      const located = await this.resolveLocator(params.locator, { tabId: targetId, paneId: pane });
      if (!located.ok) {
        return {
          success: false,
          reason: located.error,
          code: located.code,
          data: { matchCount: located.matchCount, candidates: located.candidates, ...(located.truncated ? { truncated: true } : {}) },
        };
      }
      selector = located.selector;
      locatorInfo = { selector: located.selector, matchCount: located.matchCount, index: located.index, candidate: located.candidate };
    }
    if (!ref && !selector) {
      return { success: false, reason: 'set_control needs a ref, a selector or a locator', code: 'INVALID_ARGUMENT' };
    }
    const endpoint = ref ? { ref } : { selector };
    const withLocator = (data: Record<string, unknown>): Record<string, unknown> => (locatorInfo ? { ...data, locator: locatorInfo } : data);

    const before = await this.readControlState(targetId, pane, endpoint, resolvedActionTimeoutMs);
    if (!before.ok) {
      return {
        success: false,
        reason: before.reason,
        code: before.code,
        ...(before.metadata ? { data: withLocator(before.metadata) } : {}),
      };
    }
    const previous = before.state;
    if (typeof previous.checked !== 'boolean' && previous.mixed !== true) {
      const recoveryMeta = buildActionErrorRecovery({ code: 'ELEMENT_NOT_ACTIONABLE', tabId: targetId, ref: ref || undefined, selector: selector || undefined });
      return {
        success: false,
        reason: `The target exposes no checked, pressed or selected state (${String(previous.reason || 'not a stateful control')}); use click for a plain button`,
        code: 'ELEMENT_NOT_ACTIONABLE',
        data: withLocator({ requested: params.state, previous, ...(recoveryMeta || {}) }),
      };
    }
    if (previous.disabled === true) {
      const recoveryMeta = buildActionErrorRecovery({ code: 'ELEMENT_DISABLED', tabId: targetId, ref: ref || undefined, selector: selector || undefined, reason: 'disabled' });
      return {
        success: false,
        reason: 'The control is disabled',
        code: 'ELEMENT_DISABLED',
        data: withLocator({ requested: params.state, previous, ...(recoveryMeta || {}) }),
      };
    }
    if (previous.checked === params.state) {
      return { success: true, data: withLocator({ applied: true, changed: false, requested: params.state, previous, observed: previous }) };
    }
    if (params.state === false && previous.kind === 'radio') {
      return {
        success: false,
        reason: 'A radio button cannot be unchecked; check another radio of the group instead',
        code: 'ELEMENT_NOT_ACTIONABLE',
        data: withLocator({ requested: params.state, previous }),
      };
    }

    const click = await this.dispatchAgentAction('click', {
      ...(ref ? { ref } : { selector }),
      trusted: params.trusted,
      force: params.force,
      ...(resolvedActionTimeoutMs !== undefined ? { actionTimeoutMs: resolvedActionTimeoutMs } : {}),
      tabId: targetId,
      paneId: pane,
    });
    if (!click.success) {
      const clickData = click.data && typeof click.data === 'object' ? (click.data as Record<string, unknown>) : {};
      const clickMetadata = clickData.metadata && typeof clickData.metadata === 'object' ? (clickData.metadata as Record<string, unknown>) : undefined;
      return {
        success: false,
        reason: click.reason || 'Click on the control failed',
        code: typeof clickData.code === 'string' ? clickData.code : undefined,
        data: withLocator({
          requested: params.state,
          previous,
          changed: false,
          ...(clickMetadata ? clickMetadata : {}),
        }),
      };
    }

    let observed: Record<string, unknown> = previous;
    for (let attempt = 0; attempt < CONTROL_READBACK_ATTEMPTS; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, CONTROL_READBACK_INTERVAL_MS));
      const after = await this.readControlState(targetId, pane, endpoint, resolvedActionTimeoutMs);
      if (!after.ok) {
        // The control may have been replaced by the click (a framework re-render, a navigation).
        return {
          success: false,
          reason: `Clicked, but the control state could not be read back: ${after.reason}`,
          code: after.code,
          data: withLocator({ requested: params.state, previous, changed: true, applied: false, ...(after.metadata ? after.metadata : {}) }),
        };
      }
      observed = after.state;
      if (observed.checked === params.state) break;
    }
    const applied = observed.checked === params.state;
    return {
      success: applied,
      ...(applied ? {} : { reason: `The control reads ${String(observed.checked)} after the click, not the requested ${String(params.state)}`, code: 'ELEMENT_NOT_ACTIONABLE' }),
      data: withLocator({ applied, changed: true, requested: params.state, previous, observed }),
    };
  }

  public async agentHover(params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: SplitPaneId }): Promise<boolean> {
    const res = await this.dispatchAgentAction('hover', params);
    return res.success;
  }

  public async agentMove(args: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: SplitPaneId }): Promise<boolean> {
    return this.agentHover(args);
  }

  public async agentHighlight(params: { selector?: string; ref?: string; label?: string; color?: string; tabId?: string; paneId?: SplitPaneId }): Promise<boolean> {
    const res = await this.dispatchAgentAction('highlight', params);
    return res.success;
  }

  public async agentClear(tabId?: string, paneId?: SplitPaneId): Promise<boolean> {
    const targetId = this.resolveAutomationTargetId(tabId, 'agentClear');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) return false;
    const effectivePane = paneId || target.focusedPane || 'desktop';
    const wc = this.ctx.getTabWebContents(target.state.id, effectivePane);
    if (!wc || wc.isDestroyed()) return false;
    try {
      await this.runAgentScript('agent visual clear', wc, this.agentScriptSoftBudgetMs(), () =>
        wc.executeJavaScript(`(() => {
        if (typeof window.__antifanAgentClear === 'function') {
          window.__antifanAgentClear();
        }
      })()`)
      );
      return true;
    } catch {
      return false;
    }
  }
  /**
   * Direct form-control value setter used by `setControl` sequence steps when `value` is provided
   * (covers `<select>`, `<input>`, `<textarea>`, and `[contenteditable]` in one round-trip).
   */
  private async setControlValueInSequence(
    wc: Electron.WebContents,
    targetId: string,
    effectivePane: SplitPaneId,
    action: SequenceActionItem
  ): Promise<{ success: boolean; data?: Record<string, unknown>; reason?: string }> {
    const ref = typeof action.ref === 'string' ? action.ref.trim() : '';
    let selector = typeof action.selector === 'string' ? action.selector.trim() : '';
    if (!ref && !selector && action.locator !== undefined) {
      const located = await this.resolveLocator(action.locator, { tabId: targetId, paneId: effectivePane });
      if (!located.ok) {
        return { success: false, reason: located.error, data: { code: located.code, matchCount: located.matchCount, candidates: located.candidates } };
      }
      selector = located.selector;
    }
    if (!ref && !selector) {
      return { success: false, reason: 'setControl with value requires ref, selector, or locator' };
    }
    let descriptor: SemanticElementDescriptor | undefined;
    if (ref) {
      try {
        if (!this.ctx.semanticRefRegistry) {
          throw new CapabilityError('RUNTIME_DRAINING', 'Ref registry is not available');
        }
        descriptor = this.ctx.semanticRefRegistry.resolveRef({
          tabId: targetId,
          paneId: effectivePane,
          browserEpoch: this.ctx.getBrowserEpoch(),
          documentGeneration: this.ctx.getSemanticDocumentGeneration(targetId, effectivePane),
          documentUrl: wc.getURL(),
        }, ref);
      } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : 'REF_STALE';
        const recovery = buildActionErrorRecovery({ code, tabId: targetId, ref });
        return {
          success: false,
          reason: err instanceof Error ? err.message : String(err),
          data: { code, ...(recovery ? { metadata: recovery } : {}) },
        };
      }
    }
    const desiredValue = String(action.value ?? '');
    const waitBudgetMs = clampActionTimeoutMs(action.actionTimeoutMs);
    const payloadJson = JSON.stringify({
      selector: selector || undefined,
      ref: ref || undefined,
      descriptor: descriptor ? { path: descriptor.path, id: descriptor.id, fingerprint: descriptor.fingerprint } : undefined,
      value: desiredValue,
      waitBudgetMs,
      tabId: targetId,
    });
    const script = `(async () => {
      try {
        const cfg = ${payloadJson};
        function resolveByPath(path) {
          if (!Array.isArray(path) || path.length === 0) return null;
          let cur = document;
          for (let i = 0; i < path.length; i++) {
            const step = path[i];
            if (!step || typeof step !== 'object') return null;
            if (step.kind === 'dom') {
              const kids = Array.from(cur.children || []);
              let next = kids[step.index] || null;
              if (!next && step.id && typeof cur.getElementById === 'function') next = cur.getElementById(step.id);
              if (!next) return null;
              cur = next;
            } else if (step.kind === 'shadow') {
              if (!cur.shadowRoot) return null;
              cur = cur.shadowRoot;
            } else if (step.kind === 'iframe') {
              try { if (!cur.contentDocument) return null; cur = cur.contentDocument; } catch { return null; }
            } else return null;
          }
          return cur && cur.nodeType === 1 ? cur : null;
        }
        function queryDeep(sel, root) {
          if (!root) return null;
          try { const hit = root.querySelector(sel); if (hit) return hit; } catch (e) { throw e; }
          const all = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
          for (let i = 0; i < all.length; i++) {
            if (all[i] && all[i].shadowRoot) {
              const found = queryDeep(sel, all[i].shadowRoot);
              if (found) return found;
            }
          }
          return null;
        }
        function findTarget() {
          if (cfg.descriptor) {
            const byPath = resolveByPath(cfg.descriptor.path);
            if (byPath && byPath.isConnected) return byPath;
            const id = cfg.descriptor.id || (cfg.descriptor.fingerprint && cfg.descriptor.fingerprint.id);
            if (id && typeof document.getElementById === 'function') {
              const byId = document.getElementById(id);
              if (byId && byId.isConnected) return byId;
            }
            const sel = cfg.descriptor.fingerprint && cfg.descriptor.fingerprint.selector;
            if (sel) return queryDeep(sel, document);
          }
          if (cfg.selector) return queryDeep(cfg.selector, document);
          return null;
        }
        let el = findTarget();
        const deadline = Date.now() + cfg.waitBudgetMs;
        while ((!el || !el.isConnected) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
          el = findTarget();
        }
        if (!el || !el.isConnected) {
          return {
            ok: false,
            code: 'REF_NOT_FOUND',
            error: 'setControl target not found: ' + (cfg.ref || cfg.selector || 'unknown'),
            metadata: {
              nextCall: { tool: 'anti.inspect.snapshot', args: { tabId: cfg.tabId, diff: true, compact: true } },
            },
          };
        }
        if (el.disabled === true || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) {
          return {
            ok: false,
            code: 'ELEMENT_DISABLED',
            error: 'setControl target is disabled',
            metadata: {
              nextCall: { tool: 'anti.inspect.snapshot', args: { tabId: cfg.tabId, diff: true, compact: true } },
            },
          };
        }
        const tag = String(el.tagName || '').toLowerCase();
        const inputType = tag === 'input' ? String(el.type || (el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase() : '';
        const isSensitive = inputType === 'password' || (typeof el.hasAttribute === 'function' && el.hasAttribute('data-antifan-secret'));
        if (tag === 'select') {
          const opts = Array.from(el.options || []);
          const wanted = String(cfg.value);
          const wantedLower = wanted.trim().toLowerCase();
          const match = opts.find((o) => String(o.value) === wanted)
            || opts.find((o) => String(o.textContent || '').trim() === wanted.trim())
            || opts.find((o) => String(o.textContent || '').trim().toLowerCase() === wantedLower);
          if (!match) {
            return {
              ok: false,
              code: 'ELEMENT_NOT_ACTIONABLE',
              error: 'No <option> matching "' + wanted + '" in <select>',
              metadata: {
                availableOptions: opts.slice(0, 20).map((o) => ({ value: String(o.value), text: String(o.textContent || '').trim().slice(0, 60) })),
                nextCall: { tool: 'anti.inspect.snapshot', args: { tabId: cfg.tabId, compact: true } },
              },
            };
          }
          const prevVal = String(el.value ?? '');
          match.selected = true;
          el.value = match.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, applied: true, changed: prevVal !== String(el.value), tag, value: String(el.value), selectedText: String(match.textContent || '').trim() };
        }
        if (tag === 'input' || tag === 'textarea') {
          if (el.readOnly === true || (typeof el.getAttribute === 'function' && el.getAttribute('aria-readonly') === 'true')) {
            return {
              ok: false,
              code: 'ELEMENT_NOT_ACTIONABLE',
              error: 'setControl target is readonly',
              metadata: { nextCall: { tool: 'anti.inspect.snapshot', args: { tabId: cfg.tabId, compact: true } } },
            };
          }
          const prevVal = String(el.value ?? '');
          const proto = tag === 'textarea'
            ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
            : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
          const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
          if (typeof el.focus === 'function') { try { el.focus(); } catch {} }
          if (setter) setter.call(el, cfg.value);
          else el.value = cfg.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          const curVal = String(el.value ?? '');
          return {
            ok: true,
            applied: curVal === cfg.value,
            changed: prevVal !== curVal,
            tag,
            ...(isSensitive ? { redacted: true } : { value: curVal }),
          };
        }
        if (el.isContentEditable === true || (typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') !== null && el.getAttribute('contenteditable') !== 'false')) {
          const prevText = String(el.textContent || '');
          if (typeof el.focus === 'function') { try { el.focus(); } catch {} }
          el.textContent = cfg.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, applied: true, changed: prevText !== cfg.value, tag, ...(isSensitive ? { redacted: true } : { value: String(el.textContent || '') }) };
        }
        return {
          ok: false,
          code: 'ELEMENT_NOT_ACTIONABLE',
          error: 'setControl with value requires <select>, <input>, <textarea>, or [contenteditable]; got <' + tag + '>',
          metadata: { nextCall: { tool: 'anti.inspect.snapshot', args: { tabId: cfg.tabId, compact: true } } },
        };
      } catch (err) {
        return { ok: false, code: 'EXECUTION_ERROR', error: err && err.message ? err.message : String(err) };
      }
    })()`;
    const raw = await this.executeInIsolatedWorld(wc, script);
    const res = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!res || res.ok !== true) {
      return {
        success: false,
        reason: typeof res?.error === 'string' ? res.error : 'setControl value update failed',
        data: res ? { ...(typeof res.code === 'string' ? { code: res.code } : {}), ...(res.metadata && typeof res.metadata === 'object' ? { metadata: res.metadata } : {}) } : undefined,
      };
    }
    return { success: true, data: res };
  }

  /**
   * Real condition-based polling for `waitCondition` sequence steps:
   * supports `selector`, `urlIncludes`, and `textIncludes` (AND semantics when combined),
   * default 3000 ms, capped at 15000 ms, polled every 100 ms.
   */
  private async waitForSequenceCondition(
    wc: Electron.WebContents,
    action: SequenceActionItem
  ): Promise<{ success: boolean; data: Record<string, unknown>; reason?: string }> {
    const selector = typeof action.selector === 'string' && action.selector.trim() ? action.selector.trim() : undefined;
    const urlIncludes = typeof action.urlIncludes === 'string' && action.urlIncludes.length > 0 ? action.urlIncludes : undefined;
    const textIncludes = typeof action.textIncludes === 'string' && action.textIncludes.length > 0 ? action.textIncludes : undefined;
    if (!selector && !urlIncludes && !textIncludes) {
      return {
        success: false,
        data: { matched: false },
        reason: 'waitCondition requires at least one of selector, urlIncludes, or textIncludes',
      };
    }
    const rawTimeout = typeof action.timeoutMs === 'number' && Number.isFinite(action.timeoutMs)
      ? action.timeoutMs
      : WAIT_CONDITION_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(WAIT_CONDITION_MIN_TIMEOUT_MS, Math.min(WAIT_CONDITION_MAX_TIMEOUT_MS, Math.floor(rawTimeout)));
    const conditions = {
      ...(selector ? { selector } : {}),
      ...(urlIncludes ? { urlIncludes } : {}),
      ...(textIncludes ? { textIncludes } : {}),
    };
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;

    const probeScript = (selector || textIncludes)
      ? `(() => {
          const sel = ${JSON.stringify(selector ?? null)};
          const txt = ${JSON.stringify(textIncludes ?? null)};
          let selectorOk = !sel;
          let textOk = !txt;
          if (sel) {
            function findDeep(s, root) {
              if (!root) return null;
              const hit = root.querySelector ? root.querySelector(s) : null;
              if (hit) return hit;
              const all = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
              for (let i = 0; i < all.length; i++) {
                if (all[i] && all[i].shadowRoot) {
                  const nested = findDeep(s, all[i].shadowRoot);
                  if (nested) return nested;
                }
              }
              return null;
            }
            try {
              const el = findDeep(sel, document);
              if (el && el.isConnected !== false) {
                let visible = true;
                try {
                  const st = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
                  if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0)) {
                    visible = false;
                  }
                } catch {}
                selectorOk = visible;
              } else {
                selectorOk = false;
              }
            } catch (e) {
              return { invalidSelector: true, error: e && e.message ? e.message : String(e) };
            }
          }
          if (txt) {
            const bodyText = (document.body && typeof document.body.innerText === 'string' && document.body.innerText)
              || (document.body && typeof document.body.textContent === 'string' && document.body.textContent)
              || (document.documentElement && typeof document.documentElement.textContent === 'string' && document.documentElement.textContent)
              || '';
            textOk = bodyText.includes(txt);
          }
          return { selectorOk, textOk };
        })()`
      : undefined;

    for (;;) {
      if (wc.isDestroyed()) {
        return {
          success: false,
          data: { matched: false, timedOut: false, elapsedMs: Date.now() - startedAt, timeoutMs, conditions },
          reason: 'WebContents destroyed during waitCondition',
        };
      }
      const currentUrl = wc.getURL();
      const urlOk = !urlIncludes || currentUrl.includes(urlIncludes);
      let domOk = true;
      if (urlOk && probeScript) {
        try {
          const probe = await this.executeInIsolatedWorld(wc, probeScript);
          const rec = probe && typeof probe === 'object' ? (probe as Record<string, unknown>) : null;
          if (rec?.invalidSelector === true) {
            return {
              success: false,
              data: { matched: false, timedOut: false, elapsedMs: Date.now() - startedAt, timeoutMs, url: currentUrl, conditions },
              reason: `Invalid selector in waitCondition "${selector}": ${String(rec.error || 'SyntaxError')}`,
            };
          }
          domOk = Boolean(rec && rec.selectorOk === true && rec.textOk === true);
        } catch {
          domOk = false;
        }
      }
      if (urlOk && domOk) {
        return {
          success: true,
          data: {
            matched: true,
            elapsedMs: Date.now() - startedAt,
            timeoutMs,
            url: currentUrl,
            conditions,
          },
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const descParts = [
          ...(selector ? [`selector=${JSON.stringify(selector)}`] : []),
          ...(urlIncludes ? [`urlIncludes=${JSON.stringify(urlIncludes)}`] : []),
          ...(textIncludes ? [`textIncludes=${JSON.stringify(textIncludes)}`] : []),
        ];
        return {
          success: false,
          data: {
            matched: false,
            timedOut: true,
            elapsedMs: Date.now() - startedAt,
            timeoutMs,
            url: currentUrl,
            conditions,
          },
          reason: `waitCondition timed out after ${timeoutMs}ms waiting for ${descParts.join(' & ')}`,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_CONDITION_POLL_INTERVAL_MS, remaining)));
    }
  }

  public async executeActionSequence(params: ActionSequenceParams): Promise<ActionSequenceResult> {
    const rawActions = params?.actions;
    if (!Array.isArray(rawActions) || rawActions.length === 0) {
      return { success: false, executedCount: 0, completedSteps: 0, totalCount: 0, results: [], reason: 'Actions array is required and must not be empty' };
    }
    if (rawActions.length > 30) {
      return { success: false, executedCount: 0, completedSteps: 0, totalCount: rawActions.length, results: [], reason: 'Actions array exceeds maximum batch cap (30)' };
    }

    const targetId = this.resolveAutomationTargetId(params.tabId, 'executeActionSequence');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      return { success: false, executedCount: 0, completedSteps: 0, totalCount: rawActions.length, results: [], reason: `Target tab not found: ${targetId}` };
    }

    const effectivePane = params.paneId || (target.state?.splitMode ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) {
      return { success: false, executedCount: 0, completedSteps: 0, totalCount: rawActions.length, results: [], reason: 'Target webContents is unavailable' };
    }

    const results: Array<{ actionIndex: number; type: string; success: boolean; data?: unknown; error?: string }> = [];
    let initialUrl = wc.getURL();
    let initialGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
    let finalSnapshot: string | undefined;
    let finalScreenshot: string | SequenceScreenshotArtifact | undefined;

    const needsInputSurface = rawActions.some((step) => {
      if (!step || typeof step !== 'object') return false;
      const t = step.type;
      return t === 'click' || t === 'type' || t === 'hover' || t === 'pressKey' || t === 'setControl' || t === 'screenshot' || t === 'snapshot';
    });

    const runSteps = async (): Promise<ActionSequenceResult> => {
    for (let i = 0; i < rawActions.length; i++) {
      const action = rawActions[i];
      if (!action || typeof action !== 'object') {
        const error = `Action at index ${i} is invalid`;
        results.push({ actionIndex: i, type: 'unknown', success: false, error });
        if (params.stopOnError !== false) {
          return { success: false, executedCount: i + 1, ...sequenceProgress(results), totalCount: rawActions.length, results, reason: error };
        }
        continue;
      }

      // Safety 1: Break-on-Navigate Guard
      if (i > 0) {
        const curUrl = wc.isDestroyed() ? '' : wc.getURL();
        const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
        if (curUrl !== initialUrl || curGen !== initialGen) {
          if (action.type === 'click' || action.type === 'type' || action.type === 'hover' || action.type === 'scroll' || action.type === 'setControl') {
            return {
              success: true,
              executedCount: i,
              ...sequenceProgress(results),
              totalCount: rawActions.length,
              navigatedEarly: true,
              results,
              finalSnapshot,
              finalScreenshot,
              reason: 'Navigation detected during sequence execution; stopped early to preserve semantic ref integrity',
            };
          }
        }
      }

      let stepSuccess = false;
      let stepData: unknown = undefined;
      let stepError: string | undefined = undefined;

      try {
        switch (action.type) {
          case 'navigate': {
            if (!action.url || typeof action.url !== 'string' || !action.url.trim()) {
              stepSuccess = false;
              stepError = 'Missing or invalid url for navigate action';
            } else if (action.waitUntil !== undefined && !isNavigationWaitUntil(action.waitUntil)) {
              stepSuccess = false;
              stepError = `Invalid waitUntil '${String(action.waitUntil)}' for navigate action; use one of ${NAVIGATION_WAIT_UNTIL_VALUES.join(', ')}`;
            } else if (this.ctx.navigateAndWait) {
              const requestedNavTimeout = typeof action.timeoutMs === 'number' && Number.isFinite(action.timeoutMs) ? action.timeoutMs : 10_000;
              const navTimeoutMs = Math.max(1_000, Math.min(60_000, Math.floor(requestedNavTimeout)));
              const waitUntil = action.waitUntil ?? 'load';
              const navOk = await this.ctx.navigateAndWait(targetId, action.url.trim(), { timeoutMs: navTimeoutMs, waitUntil });
              stepSuccess = navOk;
              if (!navOk) stepError = `Navigation to "${action.url}" failed or timed out`;
              initialUrl = wc.isDestroyed() ? action.url.trim() : wc.getURL();
              initialGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
              // Only a recorded timeout is reported as `timeout`; a blocked or failed load has no
              // load state to claim, and neither does a failure the host kept no record of.
              const navFailure = navOk ? undefined : this.ctx.getLastNavigationFailure?.(targetId);
              const navLoadState = navOk ? navigationLoadStateFor(waitUntil) : navFailure?.timedOut === true ? 'timeout' : undefined;
              stepData = {
                navigatedUrl: initialUrl,
                committedUrl: initialUrl,
                ...(navLoadState ? { loadState: navLoadState } : {}),
                documentGeneration: initialGen,
              };
            } else {
              wc.loadURL(action.url.trim()).catch(() => {});
              stepSuccess = true;
              initialUrl = action.url.trim();
              initialGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
              stepData = { navigatedUrl: initialUrl };
            }
            break;
          }
          case 'click': {
            const res = await this.dispatchAgentAction('click', {
              selector: action.selector,
              ref: action.ref,
              locator: action.locator,
              x: action.x,
              y: action.y,
              trusted: action.trusted,
              force: action.force,
              actionTimeoutMs: action.actionTimeoutMs,
              expectNavigation: action.expectNavigation,
              navigationTimeoutMs: action.navigationTimeoutMs,
              tabId: targetId,
              paneId: effectivePane,
            });
            stepSuccess = res.success;
            stepData = res.data;
            if (!res.success) stepError = res.reason || 'Click failed';
            break;
          }
          case 'type': {
            const res = await this.dispatchAgentAction('type', {
              selector: action.selector,
              ref: action.ref,
              locator: action.locator,
              text: action.text || '',
              clear: action.clear,
              trusted: action.trusted,
              force: action.force,
              actionTimeoutMs: action.actionTimeoutMs,
              expectNavigation: action.expectNavigation,
              navigationTimeoutMs: action.navigationTimeoutMs,
              tabId: targetId,
              paneId: effectivePane,
            });
            stepSuccess = res.success;
            stepData = res.data;
            if (!res.success) stepError = res.reason || 'Type failed';
            break;
          }
          case 'scroll': {
            const res = await this.dispatchAgentAction('scroll', {
              deltaY: action.deltaY,
              selector: action.selector,
              ref: action.ref,
              locator: action.locator,
              actionTimeoutMs: action.actionTimeoutMs,
              tabId: targetId,
              paneId: effectivePane,
            });
            stepSuccess = res.success;
            stepData = res.data;
            if (!res.success) stepError = res.reason || 'Scroll failed';
            break;
          }
          case 'hover': {
            const res = await this.dispatchAgentAction('hover', {
              selector: action.selector,
              ref: action.ref,
              locator: action.locator,
              x: action.x,
              y: action.y,
              force: action.force,
              actionTimeoutMs: action.actionTimeoutMs,
              tabId: targetId,
              paneId: effectivePane,
            });
            stepSuccess = res.success;
            stepData = res.data;
            if (!res.success) stepError = res.reason || 'Hover failed';
            break;
          }
          case 'setControl': {
            if (action.value !== undefined) {
              const res = await this.setControlValueInSequence(wc, targetId, effectivePane, action);
              stepSuccess = res.success;
              stepData = res.data;
              if (!res.success) stepError = res.reason || 'setControl failed';
            } else {
              const rawState = action.state !== undefined ? action.state : (action.checked !== undefined ? action.checked : action.selected);
              if (rawState === undefined) {
                stepSuccess = false;
                stepError = 'setControl step requires state, checked, selected, or value';
              } else {
                const desired = parseControlStateInput(rawState);
                const res = await this.setControl({
                  ref: action.ref,
                  selector: action.selector,
                  locator: action.locator,
                  state: desired,
                  trusted: action.trusted,
                  force: action.force,
                  actionTimeoutMs: action.actionTimeoutMs,
                  tabId: targetId,
                  paneId: effectivePane,
                });
                stepSuccess = res.success;
                stepData = res.data;
                if (!res.success) stepError = res.reason || 'setControl failed';
              }
            }
            break;
          }
          case 'pressKey': {
            if (!action.key) {
              stepSuccess = false;
              stepError = 'Missing key for pressKey action';
            } else {
              // CDP first: Electron sendInputEvent keyboard events never reach a page whose window
              // lacks OS focus, which is the normal state of a background agent tab.
              let cdpError: string | undefined;
              try {
                for (const evt of buildCdpKeyEvents(action.key, action.modifiers)) {
                  await this.sendCdpInputCommand(wc, 'Input.dispatchKeyEvent', evt as unknown as Record<string, unknown>);
                }
                stepSuccess = true;
              } catch (err) {
                cdpError = err instanceof Error ? err.message : String(err);
              }
              if (!stepSuccess && this.ctx.sendKeyboardPress) {
                const pressRes = await this.ctx.sendKeyboardPress({ key: action.key, modifiers: action.modifiers, tabId: targetId });
                stepSuccess = pressRes.success;
              } else if (!stepSuccess) {
                stepError = `pressKey failed: ${cdpError}`;
              }
            }
            break;
          }
          case 'wait': {
            // Bounds one step, not the gate: the viewport gate admits a whole
            // sequence for `VIEWPORT_GATE_ADMISSION_BUDGET_MS` (30s), so a step
            // that may hold the window for its own convenience is clamped an
            // order below it. Without this, a single wait could advertise the
            // entire admission budget to the steps queued behind it.
            const waitMs = Math.max(1, Math.min(10000, action.waitMs || 100));
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            stepSuccess = true;
            stepData = { waitedMs: waitMs };
            break;
          }
          case 'waitCondition': {
            const condRes = await this.waitForSequenceCondition(wc, action);
            stepSuccess = condRes.success;
            stepData = condRes.data;
            if (!condRes.success) {
              stepError = condRes.reason || 'waitCondition failed';
            } else if (!wc.isDestroyed()) {
              // Caller explicitly waited for a live condition (e.g. post-click URL or DOM arrival);
              // advance the sequence baseline so subsequent selector/locator steps do not trip break-on-navigate.
              initialUrl = wc.getURL();
              initialGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
            }
            break;
          }
          case 'screenshot': {
            const format = action.format || 'jpeg';
            const quality = action.quality ?? 85;
            if (this.ctx.tabDevToolsHost) {
              const shot = await this.ctx.tabDevToolsHost.captureScreenshot(undefined, targetId, effectivePane, {
                format,
                quality,
                ...(typeof action.maxWidth === 'number' ? { maxWidth: action.maxWidth } : {}),
              });
              stepSuccess = !!shot;
              const decodedBuf = shot ? Buffer.from(shot, 'base64') : Buffer.alloc(0);
              const detectedMime: 'image/png' | 'image/jpeg' =
                decodedBuf.length >= 4 && decodedBuf[0] === 0x89 && decodedBuf[1] === 0x50 && decodedBuf[2] === 0x4e && decodedBuf[3] === 0x47
                  ? 'image/png'
                  : decodedBuf.length >= 3 && decodedBuf[0] === 0xff && decodedBuf[1] === 0xd8 && decodedBuf[2] === 0xff
                  ? 'image/jpeg'
                  : format === 'png'
                  ? 'image/png'
                  : 'image/jpeg';
              let stagedArtifact: SequenceScreenshotArtifact | undefined;
              if (shot && decodedBuf.length > 0) {
                const stager = params.stageScreenshotArtifact ?? this.ctx.stageScreenshotArtifact;
                const store = params.artifactStore ?? this.ctx.artifactStore;
                try {
                  let rawStaged: ArtifactRef | SequenceScreenshotArtifact | Record<string, unknown> | null | undefined;
                  if (typeof stager === 'function') {
                    rawStaged = await stager({
                      data: decodedBuf,
                      mime: detectedMime,
                      tabId: targetId,
                      paneId: effectivePane,
                    });
                  } else if (store && (typeof store.stageAsync === 'function' || typeof store.stage === 'function')) {
                    const stageInput = {
                      kind: 'screenshot' as const,
                      mime: detectedMime,
                      data: decodedBuf,
                      runId: 'sequence-run',
                      attemptId: `sequence-${Date.now()}`,
                      projectId: CONTROL_PLANE_DEFAULT_PROJECT_ID,
                      workspaceId: 'workspace-unbound',
                      maxBytes: 8 * 1024 * 1024,
                      overflowMode: 'reject' as const,
                    };
                    rawStaged = typeof store.stageAsync === 'function'
                      ? await store.stageAsync(stageInput)
                      : store.stage!(stageInput);
                  }
                  if (rawStaged && typeof rawStaged === 'object') {
                    const rec = rawStaged as Record<string, unknown>;
                    const artifactId =
                      typeof rec.artifactId === 'string' && rec.artifactId
                        ? rec.artifactId
                        : typeof rec.id === 'string' && rec.id
                        ? rec.id
                        : '';
                    if (artifactId) {
                      const rawMime = typeof rec.mimeType === 'string' ? rec.mimeType : typeof rec.mime === 'string' ? rec.mime : detectedMime;
                      const normalizedMime: 'image/png' | 'image/jpeg' = rawMime === 'image/png' ? 'image/png' : 'image/jpeg';
                      stagedArtifact = {
                        _type: 'ArtifactRef',
                        artifactId,
                        id: artifactId,
                        mimeType: normalizedMime,
                        mime: normalizedMime,
                        byteLength: typeof rec.byteLength === 'number' ? rec.byteLength : decodedBuf.length,
                        sha256: typeof rec.sha256 === 'string' ? rec.sha256 : '',
                        ...(typeof rec.path === 'string' && rec.path ? { path: rec.path } : {}),
                      };
                    }
                  }
                } catch {
                  // Fallback to legacy string payload if artifact staging fails.
                }
              }
              if (stagedArtifact) {
                stepData = {
                  captured: true,
                  staged: true,
                  artifactId: stagedArtifact.artifactId,
                  byteLength: stagedArtifact.byteLength,
                  mimeType: stagedArtifact.mimeType,
                };
                finalScreenshot = stagedArtifact;
              } else {
                stepData = { captured: true, byteLength: decodedBuf.length || shot.length, mimeType: detectedMime };
                finalScreenshot = shot;
              }
            } else {
              stepSuccess = false;
              stepError = 'DevToolsHost unavailable for screenshot';
            }
            break;
          }
          case 'snapshot': {
            const hasFormatOpts = action.compact === true || action.diff === true || action.maxItems !== undefined;
            const formatOptions: SnapshotFormatOptions | undefined = hasFormatOpts
              ? {
                  ...(action.compact === true ? { compact: true } : {}),
                  ...(action.diff === true ? { diff: true } : {}),
                  ...(typeof action.maxItems === 'number' && Number.isFinite(action.maxItems) ? { maxItems: action.maxItems } : {}),
                }
              : undefined;
            const prevSnapshotText = hasFormatOpts ? finalSnapshot : undefined;
            const rawSnap = await this.agentSnapshot(targetId, effectivePane, action.selector, action.viewportOnly, formatOptions);
            let snap = rawSnap;
            // Only apply fallback post-formatting when a caller/test overrode `agentSnapshot` without honoring formatOptions.
            const alreadyFormatted = rawSnap.includes('[diff:') || rawSnap.includes('# section "');
            if (hasFormatOpts && this.agentSnapshot !== TabAutomationHost.prototype.agentSnapshot && rawSnap && !alreadyFormatted) {
              const transformed = transformFormattedSnapshot(rawSnap, prevSnapshotText, formatOptions);
              if (transformed.totalCount > 0) {
                snap = transformed.formattedText;
              }
            }
            stepSuccess = !!snap;
            stepData = {
              snapshotLength: snap.length,
              ...(action.compact === true ? { compact: true } : {}),
              ...(action.diff === true ? { diff: true } : {}),
              ...(action.viewportOnly === true ? { viewportOnly: true } : {}),
              ...(typeof action.maxItems === 'number' ? { maxItems: action.maxItems } : {}),
            };
            finalSnapshot = snap;
            break;
          }
          case 'awaitNetwork': {
            const timeoutMs = Math.max(50, Math.min(5000, action.timeoutMs || 300));
            await new Promise((resolve) => setTimeout(resolve, timeoutMs));
            stepSuccess = true;
            stepData = { quiescenceWaitMs: timeoutMs };
            break;
          }
          case 'dismissModals': {
            try {
              const dismissScript = `(() => {
                const closeSelectors = [
                  '[aria-label*="Close" i]',
                  '[aria-label*="Đóng" i]',
                  'button.close',
                  '.modal-close',
                  '.popup-close',
                  '[data-dismiss="modal"]',
                  '.fancybox-close-small',
                  '#popup-close'
                ];
                let clickedCount = 0;
                for (const sel of closeSelectors) {
                  const buttons = document.querySelectorAll(sel);
                  for (const btn of buttons) {
                    if (btn && typeof btn.click === 'function') {
                      const rect = btn.getBoundingClientRect();
                      if (rect.width > 0 && rect.height > 0) {
                        btn.click();
                        clickedCount++;
                      }
                    }
                  }
                }
                return { clickedCount };
              })()`;
              const dismissRes = await this.executeInIsolatedWorld(wc, dismissScript);
              stepSuccess = true;
              stepData = dismissRes;
            } catch {
              stepSuccess = true;
              stepData = { clickedCount: 0 };
            }
            break;
          }
          default: {
            stepSuccess = false;
            stepError = `Unsupported action type: ${(action as any).type}`;
            break;
          }
        }
      } catch (err: unknown) {
        stepSuccess = false;
        stepError = err instanceof Error ? err.message : String(err);
      }

      results.push({
        actionIndex: i,
        type: action.type,
        success: stepSuccess,
        data: stepData,
        error: stepError,
      });

      // A step that navigated the document on purpose moves the sequence onto the new document:
      // the break-on-navigate guard exists for navigations nobody asked for, and a step that
      // reported `navigated` was one the caller made. Refs from the previous document stay stale
      // (the registry refuses them); selector and locator steps carry on against the new page.
      if (stepSuccess && stepData && typeof stepData === 'object' && (stepData as Record<string, unknown>).navigated === true && !wc.isDestroyed()) {
        await this.waitForDocumentLoad(wc, NAVIGATED_STEP_LOAD_WAIT_MS);
        initialUrl = wc.isDestroyed() ? initialUrl : wc.getURL();
        initialGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
      }

      // Safety 2: Auto-Wait Settle Time
      const settleMs = typeof action.settleMs === 'number' ? action.settleMs : (action.type === 'click' || action.type === 'type' || action.type === 'pressKey' || action.type === 'setControl' ? 50 : 0);
      if (settleMs > 0 && i < rawActions.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      }

      // Safety 3: Stop-On-Error
      if (!stepSuccess && params.stopOnError !== false) {
        return {
          success: false,
          executedCount: i + 1,
          ...sequenceProgress(results),
          totalCount: rawActions.length,
          results,
          reason: stepError || `Action at index ${i} (${action.type}) failed`,
          finalSnapshot,
          finalScreenshot,
        };
      }
    }

    return {
      success: true,
      executedCount: rawActions.length,
      ...sequenceProgress(results),
      totalCount: rawActions.length,
      results,
      finalSnapshot,
      finalScreenshot,
    };
    };

    return needsInputSurface && this.ctx.getActiveTabId() !== targetId
      ? this.withInputSurface(targetId, effectivePane, runSteps)
      : runSteps();
  }

  public async agentTrajectoryInternal(
    params: { steps?: Array<Record<string, unknown>>; speed?: 'fast' | 'natural' | 'slow'; smoothScroll?: boolean; tabId?: string; paneId?: SplitPaneId },
    paneId?: SplitPaneId
  ): Promise<Record<string, unknown>> {
    const targetId = this.resolveAutomationTargetId(params?.tabId, 'agentTrajectory');
    const steps = Array.isArray(params?.steps) ? params.steps : null;
    const totalSteps = steps ? steps.length : 0;
    if (!steps || totalSteps === 0) {
      return { success: false, executedSteps: 0, totalSteps: 0, reason: 'Missing or invalid steps array' };
    }
    let normalizedSteps: Array<Record<string, unknown>>;
    try {
      normalizedSteps = steps.map((step, index) => {
        if (!step || typeof step !== 'object') throw new Error(`Trajectory step ${index} must be an object`);
        const candidate = step as Record<string, unknown>;
        const action = candidate.action || candidate.type;
        if (action !== 'move' && action !== 'hover' && action !== 'click' && action !== 'type' && action !== 'scroll') {
          throw new Error(`Unsupported trajectory action at step ${index}: ${String(action || 'missing')}`);
        }
        return { ...candidate, action };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Invalid trajectory steps';
      return { success: false, executedSteps: 0, totalSteps, reason };
    }

    const tab = this.ctx.getTabRecord(targetId);
    if (!tab) {
      return { success: false, executedSteps: 0, totalSteps, reason: 'Target tab is unavailable' };
    }
    this.ctx.noteVisualActivity?.(targetId);
    const effectivePane = paneId || params?.paneId || (tab.state.splitMode ? (tab.focusedPane || tab.state.splitFocusedPane || 'desktop') : 'desktop');
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) {
      return { success: false, executedSteps: 0, totalSteps, reason: 'Target webContents is unavailable' };
    }

    const generationBefore = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
    const legacyDocGenBefore = this.ctx.getLegacyDocumentGeneration?.(targetId) || 0;
    const urlBefore = wc.getURL();

    if (!await this.ensureAgentBrowserInjected(targetId, effectivePane)) {
      return { success: false, executedSteps: 0, totalSteps, reason: 'Agent browser injection failed' };
    }

    try {
      const result = await this.runAgentScript('agent trajectory', wc, AGENT_TRAJECTORY_SOFT_BUDGET_MS, () =>
        wc.executeJavaScript(`window.__antifanAgentTrajectory(${JSON.stringify(normalizedSteps)}, ${JSON.stringify({ speed: params?.speed, smoothScroll: params?.smoothScroll })})`)
      );
      const generationChanged = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane) !== generationBefore || (this.ctx.getLegacyDocumentGeneration?.(targetId) || 0) !== legacyDocGenBefore;
      const urlChanged = wc.isDestroyed() || wc.getURL() !== urlBefore;
      const obj = result && typeof result === 'object' ? result as Record<string, unknown> : null;
      const rawExecuted = obj?.executedSteps;
      const rawTotal = obj?.totalSteps;
      const hasValidExecuted = typeof rawExecuted === 'number' && Number.isInteger(rawExecuted) && rawExecuted >= 0 && rawExecuted <= totalSteps;
      const hasValidTotal = typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal === totalSteps;
      const executedSteps = hasValidExecuted ? rawExecuted as number : 0;
      const invalidResult = !obj || typeof obj.success !== 'boolean' || !hasValidExecuted || !hasValidTotal;
      const countsMatch = hasValidExecuted && hasValidTotal && executedSteps === totalSteps;
      const interrupted = generationChanged || urlChanged;
      const reason = interrupted
        ? (typeof obj?.reason === 'string' ? obj.reason : 'Interrupted by navigation or document change')
        : invalidResult
          ? 'Trajectory returned an invalid result'
          : !countsMatch
            ? (typeof obj?.reason === 'string' ? obj.reason : 'Trajectory did not complete all steps')
            : (typeof obj?.reason === 'string' ? obj.reason : undefined);
      return {
        ...(obj || {}),
        success: !interrupted && !invalidResult && countsMatch && obj?.success === true,
        executedSteps,
        totalSteps,
        ...(reason ? { reason } : {}),
      };
    } catch (err) {
      console.error('[tab-automation-host] agentTrajectory error:', err);
      return {
        success: false,
        executedSteps: 0,
        totalSteps,
        reason:
          err instanceof CapabilityError && err.code === 'EVAL_HARD_TIMEOUT'
            ? err.message
            : 'Trajectory execution failed',
      };
    } finally {
      this.ctx.noteVisualActivity?.(targetId);
    }
  }

  public async agentTrajectory(params: { steps: Array<Record<string, unknown>>; speed?: 'fast' | 'natural' | 'slow'; smoothScroll?: boolean; tabId?: string; paneId?: SplitPaneId }): Promise<Record<string, unknown>> {
    const res = await this.dispatchAgentAction('trajectory', params);
    if (res.data && typeof res.data === 'object') {
      return res.data as Record<string, unknown>;
    }
    return { success: res.success, executedSteps: 0, totalSteps: params?.steps?.length || 0, reason: res.reason };
  }

  private async internalCollectSnapshot(
    targetId: string,
    effectivePane: SplitPaneId,
    selector?: string,
    viewportOnly?: boolean,
    formatOptions?: SnapshotFormatOptions
  ): Promise<string> {
    if (!this.ctx.getTabRecord(targetId)) throw new CapabilityError('TARGET_STALE', 'Snapshot tab was closed', { tabId: targetId });
    const curWc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!curWc || curWc.isDestroyed()) throw new CapabilityError('TARGET_STALE', 'Snapshot surface is unavailable', { tabId: targetId });

    const curEpoch = this.ctx.getBrowserEpoch();
    const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
    const curUrl = curWc.getURL();

    if (!this.ctx.semanticRefRegistry) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Snapshot registry unavailable');
    const collectionSession = this.ctx.semanticRefRegistry.beginCollection({
      tabId: targetId,
      paneId: effectivePane,
      browserEpoch: curEpoch,
      documentGeneration: curGen,
      documentUrl: curUrl,
    });

    try {
      const collectorScript = buildIsolatedCollectorScript(collectionSession.nonce, curUrl, selector, viewportOnly);
      let rawRes: unknown;
      try {
        rawRes = await this.executeInIsolatedWorld(curWc, collectorScript);
      } catch (err) {
        // Only collection is read-only. Never replay an action after a renderer timeout.
        if (!(err instanceof CapabilityError) || err.code !== 'EVAL_HARD_TIMEOUT' ||
            !this.ctx.tabDevToolsHost?.getOrCreateIsolatedWorldContext ||
            !(curWc.executeJavaScriptInIsolatedWorld ||
              (curWc.mainFrame && 'executeJavaScriptInIsolatedWorld' in curWc.mainFrame))) throw err;
        rawRes = await this.evaluateIsolatedCdp(curWc, collectorScript, 3000);
      }
      const rawDescriptors = validateCollectionEnvelope(rawRes, collectionSession.nonce, curUrl);

      if (this.ctx.getSemanticDocumentGeneration(targetId, effectivePane) !== curGen || curWc.isDestroyed() || curWc.getURL() !== curUrl) {
        throw new CapabilityError('REF_STALE', 'Document changed during snapshot collection', { tabId: targetId });
      }

      const published = this.ctx.semanticRefRegistry.publishSnapshot({
        tabId: targetId,
        paneId: effectivePane,
        nonce: collectionSession.nonce,
        sequence: collectionSession.sequence,
        browserEpoch: curEpoch,
        documentGeneration: curGen,
        documentUrl: curUrl,
        rawDescriptors,
        ...(formatOptions ? { formatOptions } : {}),
      });

      const frames = rawRes && typeof rawRes === 'object' && 'opaqueFrames' in rawRes ? rawRes.opaqueFrames : undefined;
      if (!Array.isArray(frames) || !frames.length) return published.formattedText;
      const notes = frames.slice(0, 32).map(src => {
        const origin = typeof src === 'string' && /^https?:\/\/[\w.:[\]-]+$/.test(src) ? src.slice(0, 256) : 'opaque';
        return `[iframe cross-origin src=${origin} — use anti.browser.evaluate_frame]`;
      });
      return published.formattedText.replace(']]></storefront_untrusted_dom>', `\n${notes.join('\n')}]]></storefront_untrusted_dom>`);
    } catch (err: unknown) {
      this.ctx.semanticRefRegistry.invalidateTarget(targetId, effectivePane);
      throw err;
    }
  }

  public async agentSnapshot(
    tabId?: string,
    paneId?: SplitPaneId,
    selector?: string,
    viewportOnly?: boolean,
    formatOptions?: SnapshotFormatOptions
  ): Promise<string> {
    const targetId = this.resolveAutomationTargetId(tabId, 'agentSnapshot');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) throw new CapabilityError('TARGET_STALE', 'Snapshot tab was closed', { tabId: targetId });
    await this.ensureTargetTabReady(targetId, target);
    const splitHasLiveMobile = Boolean(target.state.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = paneId || (splitHasLiveMobile ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) throw new CapabilityError('TARGET_STALE', 'Snapshot surface is unavailable', { tabId: targetId });
    return this.ctx.runTargetOperation(targetId, effectivePane, () => {
      const collect = () => this.internalCollectSnapshot(targetId, effectivePane, selector, viewportOnly, formatOptions);
      return this.ctx.withPaintingSurface && this.ctx.getActiveTabId() !== targetId
        ? this.ctx.withPaintingSurface(targetId, effectivePane, collect)
        : collect();
    });
  }

  public async agentFind(params: {
    text?: string;
    regex?: string;
    tabId?: string;
    paneId?: SplitPaneId;
    maxMatches?: number;
  }): Promise<SnapshotFindResult> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'agentFind');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new CapabilityError('TARGET_STALE', `Target tab not found: ${targetId}`, { cause: 'tab-gone', tabId: targetId });
    }

    const splitHasLiveMobile = Boolean(target.state.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) {
      throw new CapabilityError('TARGET_STALE', `WebContents destroyed for tab ${targetId}`, { cause: 'tab-gone', tabId: targetId });
    }

    return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      const curEpoch = this.ctx.getBrowserEpoch();
      const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
      const curUrl = wc.getURL();

      const existing = this.ctx.semanticRefRegistry.getActiveRecord({
        tabId: targetId,
        paneId: effectivePane,
        browserEpoch: curEpoch,
        documentGeneration: curGen,
        documentUrl: curUrl,
      });

      if (!existing || existing.descriptors.size === 0) {
        await this.internalCollectSnapshot(targetId, effectivePane);
      }

      return this.ctx.semanticRefRegistry.findInSnapshot({
        ...params,
        tabId: targetId,
        paneId: effectivePane,
        text: params.text,
        regex: params.regex,
        maxMatches: params.maxMatches,
      });
    });
  }

  /** True only when the page confirms the resolved element is not an `<input type=file>`; an unreadable answer keeps the direct path. */
  private async isResolvedNonFileInput(wc: Electron.WebContents, objectId: string): Promise<boolean> {
    try {
      const res = await this.ctx.tabDevToolsHost!.sendCdpCommand<{ result?: { value?: { isFileInput?: boolean } } }>(wc, 'Runtime.callFunctionOn', {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() { return { isFileInput: this instanceof HTMLInputElement && String(this.type).toLowerCase() === 'file' }; }`,
      });
      return res?.result?.value?.isFileInput === false;
    } catch {
      return false;
    }
  }

  /**
   * Attach files through the native chooser the element opens: scroll it into view, click it with
   * trusted input while the chooser is intercepted, and hand the files to the input the page names.
   */
  private async uploadViaFileChooser(
    wc: Electron.WebContents,
    objectId: string,
    filePaths: string[],
    targetRef: string
  ): Promise<{ success: boolean; uploadedCount: number }> {
    const devTools = this.ctx.tabDevToolsHost!;
    const measured = await devTools.sendCdpCommand<{ result?: { value?: { x: number; y: number; width: number; height: number } } }>(wc, 'Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        if (typeof this.scrollIntoView === 'function') this.scrollIntoView({ block: 'center', inline: 'center' });
        const r = this.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
      }`,
    });
    const box = measured?.result?.value;
    if (!box || !(box.width > 0) || !(box.height > 0)) {
      throw new CapabilityError('ELEMENT_NOT_ACTIONABLE', `${targetRef} has no visible box to click, so it cannot open the page's file chooser`);
    }
    const opened = await devTools.captureFileChooser(wc, async () => {
      const click = await this.executeTrustedClick(wc, undefined, box.x, box.y);
      if (!click.success) {
        throw new CapabilityError('EXECUTION_ERROR', `Clicking ${targetRef} to open the file chooser failed: ${click.reason || 'no reason reported'}`);
      }
    });
    const backendNodeId = fileChooserTarget(opened, filePaths.length);
    await devTools.sendCdpCommand(wc, 'DOM.setFileInputFiles', { files: filePaths, backendNodeId });
    return { success: true, uploadedCount: filePaths.length };
  }

  public async uploadFileInput(
    refOrSelectorOrOptions: string | { refOrSelector: string; filePaths: string[] | string; workspaceRoot?: string; workspaceRootAuthoritative?: boolean; tabId?: string; paneId?: SplitPaneId; viaFileChooser?: boolean },
    filePathsParam?: string[] | string,
    tabIdParam?: string,
    paneIdParam?: SplitPaneId,
    workspaceRootParam?: string,
    viaFileChooserParam?: boolean,
    workspaceRootAuthoritativeParam?: boolean
  ): Promise<{ success: boolean; uploadedCount: number; reason?: string }> {
    const isOptionsObj = typeof refOrSelectorOrOptions === 'object' && refOrSelectorOrOptions !== null;
    const refOrSelector = isOptionsObj ? refOrSelectorOrOptions.refOrSelector : refOrSelectorOrOptions;
    const rawFilePaths = isOptionsObj ? refOrSelectorOrOptions.filePaths : filePathsParam;
    const filePaths = typeof rawFilePaths === 'string' && rawFilePaths.trim() ? [rawFilePaths] : rawFilePaths;
    const tabId = isOptionsObj ? refOrSelectorOrOptions.tabId : tabIdParam;
    const paneId = isOptionsObj ? refOrSelectorOrOptions.paneId : paneIdParam;
    const explicitWorkspaceRoot = isOptionsObj ? refOrSelectorOrOptions.workspaceRoot : workspaceRootParam;
    const workspaceRootAuthoritative = (isOptionsObj ? refOrSelectorOrOptions.workspaceRootAuthoritative : workspaceRootAuthoritativeParam) === true;
    const viaFileChooser = (isOptionsObj ? refOrSelectorOrOptions.viaFileChooser : viaFileChooserParam) === true;

    const targetId = this.resolveAutomationTargetId(tabId, 'uploadFileInput');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) return { success: false, uploadedCount: 0, reason: 'Target tab not found' };
    this.ctx.noteVisualActivity?.(targetId);

    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        'filePaths is required and must be a non-empty path string or string[]. Example: {"refOrSelector":"#main","filePaths":["C:/path/to/file.txt"]}',
        { invalid: ['filePaths'] }
      );
    }

    let targetWorkspace = '';
    if (explicitWorkspaceRoot && typeof explicitWorkspaceRoot === 'string' && explicitWorkspaceRoot.trim()) {
      const candidateRoot = explicitWorkspaceRoot.trim();
      if (workspaceRootAuthoritative) {
        const resolved = path.resolve(candidateRoot);
        if (!fs.existsSync(resolved)) {
          throw new CapabilityError('WORKSPACE_UNBOUND', `Authoritative workspace root does not exist on disk: ${candidateRoot}`);
        }
        const realCandidate = fs.realpathSync(resolved);
        if (!fs.statSync(realCandidate).isDirectory()) {
          throw new CapabilityError('INVALID_ARGUMENT', `Workspace root is not a directory: ${candidateRoot}`);
        }
        targetWorkspace = path.normalize(realCandidate);
      } else {
        targetWorkspace = validateAuthorizedWorkspaceRoot(candidateRoot, undefined, { filePath: typeof filePaths[0] === 'string' ? filePaths[0] : undefined });
      }
    } else {
      const targetSessionId = this.ctx.getTabTerminalSession?.(targetId);
      const curTabUrl = target.state?.url || '';
      targetWorkspace = this.ctx.resolveTargetWorkspace?.(targetSessionId, curTabUrl) || '';
      if (!targetWorkspace && this.ctx.resolveAnchorWorkspace) {
        const anchorWs = this.ctx.resolveAnchorWorkspace();
        if (anchorWs && fs.existsSync(anchorWs)) {
          targetWorkspace = path.normalize(anchorWs);
        }
      }
    }

    if (!targetWorkspace) {
      throw new CapabilityError('WORKSPACE_UNBOUND', 'No authoritative workspace bound to target tab session');
    }
    const resolvedPaths = filePaths.map((p) => resolveUploadFilePath(p, targetWorkspace));
    await this.ensureTargetTabReady(targetId, target);
    const splitHasLiveMobile = Boolean(target.state.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = paneId || (splitHasLiveMobile ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) return { success: false, uploadedCount: 0, reason: 'WebContents destroyed' };

    try {
      return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      let resolvedObjectId: string | undefined;
      let resolvedNodeId: number | undefined;
      const targetRef = String(refOrSelector || '').trim();
      if (!targetRef) {
        throw new CapabilityError('INVALID_ARGUMENT', 'refOrSelector is required for uploadFileInput');
      }
      const isRef = targetRef.startsWith('@') || /^e\d+$/i.test(targetRef);

      if (!this.ctx.tabDevToolsHost) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', 'CDP TabDevToolsHost is required for file upload');
      }
      const isolatedCtxId = await this.ctx.tabDevToolsHost.getOrCreateIsolatedWorldContext?.(wc);

      if (isRef) {
        if (!this.ctx.semanticRefRegistry) {
          throw new CapabilityError('REF_NOT_FOUND', `Semantic ref registry unavailable for ${refOrSelector}`);
        }
        const normRef = targetRef.startsWith('@') ? targetRef : `@${targetRef}`;
        const curEpoch = this.ctx.getBrowserEpoch();
        const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
        const curUrl = wc.getURL();
        let desc: SemanticElementDescriptor;
        try {
          desc = this.ctx.semanticRefRegistry.resolveRef(
            {
              tabId: targetId,
              paneId: effectivePane,
              browserEpoch: curEpoch,
              documentGeneration: curGen,
              documentUrl: curUrl,
            },
            normRef
          );
        } catch (err: unknown) {
          if (err instanceof CapabilityError && (err.code === 'REF_NOT_FOUND' || err.code === 'REF_STALE')) {
            const recovery = 'Call anti.inspect.snapshot to refresh @eN refs on the current page, or pass a CSS selector (e.g. input[type="file"]) or target the visible upload button with viaFileChooser: true.';
            throw new CapabilityError(err.code, `${err.message}. ${recovery}`, {
              ...(err.details || {}),
              refOrSelector: targetRef,
              recovery,
            });
          }
          throw err;
        }
        if (!desc) {
          const recovery = 'Call anti.inspect.snapshot to refresh @eN refs on the current page, or pass a CSS selector (e.g. input[type="file"]).';
          throw new CapabilityError('REF_NOT_FOUND', `Semantic reference not found: ${targetRef}. ${recovery}`, {
            refOrSelector: targetRef,
            recovery,
          });
        }
        const evalParams: Record<string, unknown> = {
          expression: `(() => {
            const desc = ${JSON.stringify(desc)};
            function resolveTraversalPath(path) {
              if (!Array.isArray(path) || path.length === 0) return null;
              let current = document;
              for (let i = 0; i < path.length; i++) {
                const step = path[i];
                if (!step || typeof step !== 'object') return null;
                if (step.kind === 'dom') {
                  const children = Array.from(current.children || []);
                  let candidate = children[step.index] || null;
                  if (!candidate && step.id) {
                    if (typeof current.getElementById === 'function') candidate = current.getElementById(step.id);
                    if (!candidate && typeof document.getElementById === 'function') candidate = document.getElementById(step.id);
                  }
                  if (!candidate) return null;
                  current = candidate;
                } else if (step.kind === 'shadow') {
                  if (!current.shadowRoot) return null;
                  current = current.shadowRoot;
                } else if (step.kind === 'iframe') {
                  if (!current.contentDocument) return null;
                  current = current.contentDocument;
                } else {
                  return null;
                }
              }
              return current instanceof Element ? current : null;
            }

            let el = resolveTraversalPath(desc.path);
            if (!el && desc.id) el = document.getElementById(desc.id);
            if (!el && desc.fingerprint?.id) el = document.getElementById(desc.fingerprint.id);
            if (el && el.tagName !== 'INPUT' && typeof el.querySelector === 'function') {
              el = el.querySelector('input[type="file"]') || el;
            }
            return el;
          })()`,
          returnByValue: false,
        };
        if (isolatedCtxId) {
          evalParams.contextId = isolatedCtxId;
        }

        const evalRes = await this.ctx.tabDevToolsHost.sendCdpCommand<{ result?: { objectId?: string } }>(
          wc,
          'Runtime.evaluate',
          evalParams
        );
        if (evalRes?.result?.objectId) {
          resolvedObjectId = evalRes.result.objectId;
          resolvedNodeId = await this.ctx.tabDevToolsHost.describeNodeByObjectId(wc, evalRes.result.objectId);
        }
      } else {
        const evalParams: Record<string, unknown> = {
          expression: `document.querySelector(${JSON.stringify(targetRef)})`,
          returnByValue: false,
        };
        if (isolatedCtxId) {
          evalParams.contextId = isolatedCtxId;
        }
        const evalRes = await this.ctx.tabDevToolsHost.sendCdpCommand<{
          result?: { objectId?: string };
          exceptionDetails?: { text?: string; exception?: { className?: string; description?: string } };
        }>(
          wc,
          'Runtime.evaluate',
          evalParams
        );
        // querySelector throws a SyntaxError for text that is not CSS: that is an unusable selector,
        // not an element that was merely not found.
        if (evalRes?.exceptionDetails) {
          const detail = evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text || 'selector evaluation failed';
          if (evalRes.exceptionDetails.exception?.className === 'SyntaxError' || isSelectorSyntaxFailure(detail)) {
            throw invalidSelectorError(targetRef, detail);
          }
          throw new CapabilityError('EXECUTION_ERROR', `Selector evaluation failed for ${refOrSelector}: ${detail}`);
        }
        if (evalRes?.result?.objectId) {
          resolvedObjectId = evalRes.result.objectId;
          resolvedNodeId = await this.ctx.tabDevToolsHost.describeNodeByObjectId(wc, evalRes.result.objectId);
        }
      }

      // A target that is not itself an <input type=file> (a button, label or drop zone the page wires to a
      // chooser, often creating the input only on click) is reached through the chooser it opens.
      if (resolvedObjectId && (viaFileChooser || await this.isResolvedNonFileInput(wc, resolvedObjectId))) {
        return await this.uploadViaFileChooser(wc, resolvedObjectId, resolvedPaths, targetRef);
      }
      if (!resolvedNodeId || !resolvedObjectId) {
        const recovery = isRef
          ? 'Call anti.inspect.snapshot to refresh @eN refs (DOM may have re-rendered), or pass a CSS selector (e.g. input[type="file"]) or target the visible upload button with viaFileChooser: true.'
          : 'Call anti.inspect.snapshot to inspect available elements/refs, verify the CSS selector, or target the visible upload button with viaFileChooser: true if the <input type="file"> is created on click.';
        throw new CapabilityError(
          'REF_NOT_FOUND',
          `Could not resolve target file upload element '${targetRef}'. ${recovery}`,
          { refOrSelector: targetRef, recovery }
        );
      }
      await this.ctx.tabDevToolsHost.sendCdpCommand(wc, 'DOM.setFileInputFiles', {
        files: resolvedPaths,
        backendNodeId: resolvedNodeId,
      });
      // Chromium fires input/change in setFileInputFiles. A SPA can synchronously
      // unmount the input there; dispatching again would also submit twice.

      return { success: true, uploadedCount: resolvedPaths.length };
    });
    } finally {
      this.ctx.noteVisualActivity?.(targetId);
    }
  }

  public async dropFiles(
    refOrSelector: string,
    filePaths: string[],
    tabId?: string,
    paneId?: SplitPaneId
  ): Promise<{ success: boolean; droppedCount: number; reason?: string }> {
    const targetRef = String(refOrSelector || '').trim();
    if (!targetRef) {
      throw new CapabilityError('INVALID_ARGUMENT', 'refOrSelector is required for dropFiles');
    }

    const targetId = this.resolveAutomationTargetId(tabId, 'dropFiles');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) return { success: false, droppedCount: 0, reason: 'Target tab not found' };
    this.ctx.noteVisualActivity?.(targetId);

    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return { success: false, droppedCount: 0, reason: 'filePaths array is required and must not be empty' };
    }

    const targetSessionId = this.ctx.getTabTerminalSession?.(targetId);
    const curTabUrl = target.state?.url || '';
    let targetWorkspace = this.ctx.resolveTargetWorkspace?.(targetSessionId, curTabUrl) || '';
    if (!targetWorkspace && this.ctx.resolveAnchorWorkspace) {
      const anchorWs = this.ctx.resolveAnchorWorkspace();
      if (anchorWs && fs.existsSync(anchorWs)) {
        targetWorkspace = path.normalize(anchorWs);
      }
    }
    if (!targetWorkspace) {
      throw new CapabilityError('WORKSPACE_UNBOUND', 'No authoritative workspace bound to target tab session');
    }

    const resolvedPaths = filePaths.map((p) => resolveUploadFilePath(p, targetWorkspace));
    await this.ensureTargetTabReady(targetId, target);
    const splitHasLiveMobile = Boolean(target.state.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = paneId || (splitHasLiveMobile ? (target.focusedPane || target.state.splitFocusedPane || 'desktop') : 'desktop');
    const wc = this.ctx.getTabWebContents(targetId, effectivePane);
    if (!wc || wc.isDestroyed()) return { success: false, droppedCount: 0, reason: 'WebContents destroyed' };

    if (!this.ctx.tabDevToolsHost) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'CDP TabDevToolsHost is required for native drag-drop');
    }

    try {
      return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      // 1. Resolve target element coordinates strictly without @eN fallback to querySelector
      const targetSel = JSON.stringify(targetRef);
      const isRef = targetRef.startsWith('@') || /^e\d+$/i.test(targetRef);

      let dropCoords: { x: number; y: number } | null = null;

      if (isRef) {
        if (!this.ctx.semanticRefRegistry) {
          throw new CapabilityError('REF_NOT_FOUND', `Semantic ref registry unavailable for ${refOrSelector}`);
        }
        const normRef = targetRef.startsWith('@') ? targetRef : `@${targetRef}`;
        const curEpoch = this.ctx.getBrowserEpoch();
        const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
        const desc = this.ctx.semanticRefRegistry.resolveRef(
          {
            tabId: targetId,
            paneId: effectivePane,
            browserEpoch: curEpoch,
            documentGeneration: curGen,
            documentUrl: curTabUrl,
          },
          normRef
        );
        if (!desc || !desc.rect || desc.rect.width <= 0 || desc.rect.height <= 0) {
          throw new CapabilityError('REF_NOT_FOUND', `Semantic drop target not found or has zero dimensions: ${refOrSelector}`);
        }
        dropCoords = { x: desc.rect.centerX, y: desc.rect.centerY };
      } else {
        let rawCoords: unknown;
        try {
          rawCoords = await this.executeInIsolatedWorld(wc, `(() => {
          const el = document.querySelector(${targetSel});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        } catch (err: unknown) {
          const detail = err instanceof Error ? err.message : String(err);
          if (isSelectorSyntaxFailure(detail)) throw invalidSelectorError(targetRef, detail);
          throw err;
        }
        const coordsRes = rawCoords && typeof rawCoords === 'object' && 'x' in rawCoords && 'y' in rawCoords
          ? { x: Number((rawCoords as { x: unknown }).x), y: Number((rawCoords as { y: unknown }).y) }
          : null;

        if (!coordsRes || !Number.isFinite(coordsRes.x) || !Number.isFinite(coordsRes.y)) {
          throw new CapabilityError('REF_NOT_FOUND', `Target drop element not found or has zero dimensions: ${refOrSelector}`);
        }
        dropCoords = coordsRes;
      }

      if (!dropCoords) {
        throw new CapabilityError('REF_NOT_FOUND', `Target drop coordinates could not be resolved: ${refOrSelector}`);
      }

      const dropX = dropCoords.x;
      const dropY = dropCoords.y;
      // 2. Dispatch CDP-native Input.dispatchDragEvent with fail-closed error propagation
      try {
        const dragData = {
          items: [],
          files: resolvedPaths,
          dragOperationsMask: 1,
        };
        await this.ctx.tabDevToolsHost!.sendCdpCommand(wc, 'Input.dispatchDragEvent', {
          type: 'dragEnter',
          x: dropX,
          y: dropY,
          data: dragData,
        });
        await this.ctx.tabDevToolsHost!.sendCdpCommand(wc, 'Input.dispatchDragEvent', {
          type: 'dragOver',
          x: dropX,
          y: dropY,
          data: dragData,
        });
        await this.ctx.tabDevToolsHost!.sendCdpCommand(wc, 'Input.dispatchDragEvent', {
          type: 'drop',
          x: dropX,
          y: dropY,
          data: dragData,
        });
        return { success: true, droppedCount: resolvedPaths.length };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `CDP Input.dispatchDragEvent failed: ${msg}`);
      }
    });
    } finally {
      this.ctx.noteVisualActivity?.(targetId);
    }
  }
  /**
   * Builds a non-mutating probe for one drag endpoint: no scrolling, no
   * occlusion gate, no dispatch.
   *
   * The `focus` pre-flight cannot be reused here. It scrolls the element to the
   * center of the viewport, so resolving the destination would invalidate the
   * origin's coordinates between the two resolutions, and reading the control's
   * value after the gesture through it would re-arm the gate against whatever
   * the drag itself revealed — a value bubble, a loading scrim — making the
   * post-drag reading fail for a drag that worked.
   *
   * Scrolling is therefore resolved explicitly: the origin gets one `focus`
   * pre-flight because that is what proves the gesture starts on a reachable,
   * unobstructed control, and it runs before the reading rather than between
   * readings.
   */
  private buildDragEndpointScript(
    endpoint: { ref?: string; selector?: string },
    targetId: string,
    paneId: SplitPaneId,
    documentUrl: string,
    action: 'probe' | 'focus',
    force?: boolean,
    controlState?: boolean,
    actionTimeoutMs?: number
  ): string {
    const scrolling = action === 'focus' ? {} : { scrollIntoView: false };
    const timeoutField = actionTimeoutMs !== undefined ? { actionTimeoutMs: clampActionTimeoutMs(actionTimeoutMs) } : {};
    const rawRef = typeof endpoint.ref === 'string' ? endpoint.ref.trim() : '';
    if (rawRef) {
      const registry = this.ctx.semanticRefRegistry;
      if (!registry) {
        throw new CapabilityError('REF_NOT_FOUND', 'Semantic ref registry unavailable for drag endpoint');
      }
      const normRef = rawRef.startsWith('@') ? rawRef : `@${rawRef}`;
      const descriptor = registry.resolveRef(
        {
          tabId: targetId,
          paneId,
          browserEpoch: this.ctx.getBrowserEpoch(),
          documentGeneration: this.ctx.getSemanticDocumentGeneration(targetId, paneId),
          documentUrl,
        },
        normRef
      );
      return buildIsolatedExecutorScript({
        action,
        ref: normRef,
        descriptor,
        force,
        ...scrolling,
        ...(controlState ? { controlState: true } : {}),
        ...timeoutField,
        tabId: targetId,
        documentUrl,
        nonce: descriptor.nonce,
      });
    }

    const selector = typeof endpoint.selector === 'string' ? endpoint.selector.trim() : '';
    if (selector) {
      return buildIsolatedExecutorScript({
        action,
        selector,
        force,
        ...scrolling,
        ...(controlState ? { controlState: true } : {}),
        ...timeoutField,
        tabId: targetId,
        documentUrl,
        nonce: generateCollectionNonce(),
      });
    }

    throw new CapabilityError('INVALID_ARGUMENT', 'Drag endpoint requires a ref or a selector');
  }

  private async readDragEndpoint(
    wc: Electron.WebContents,
    script: string,
    label: string
  ): Promise<{ rect: ElementGlobalRect; valueSignature?: Record<string, unknown> }> {
    const res = validateActionResponse(await this.executeInIsolatedWorld(wc, script));
    if (!res.ok) {
      throw new CapabilityError(res.code || 'REF_NOT_FOUND', `${label}: ${res.error}`);
    }
    if (!res.rect) {
      throw new CapabilityError('REF_NOT_FOUND', `${label} could not be resolved to a rect`);
    }
    const signature = res.metadata?.valueSignature;
    return {
      rect: res.rect,
      valueSignature: signature && typeof signature === 'object' ? (signature as Record<string, unknown>) : undefined,
    };
  }

  /**
   * Drag a control (price-filter slider, range handle, drag-to-reorder row) with
   * a real interpolated pointer gesture. A destination-only press/release is
   * what a naive click-through produces: slider libraries bind to `pointermove`
   * between press and release, so the handle snaps back to where it started.
   * The gesture is bounded (4..20 steps at 16ms), so it costs tens of
   * milliseconds instead of a synthesized human path.
   *
   * Slider destinations are expressed as a fraction of the track, not as an
   * element center: the pressable part of a range control is the thumb, and its
   * position is the value — aiming at the track's center sets 50% and then
   * drags from there, which is only correct by accident. For a native range
   * control the gesture lands at the fraction, so the caller can predict the
   * value; for a custom or dual-thumb slider the caller names the handle it
   * wants moved and still aims by fraction.
   *
   * The release is guaranteed once a press has been *dispatched*, not once it
   * has been acknowledged: a press whose acknowledgement times out may well have
   * reached the renderer, and a tab left holding a left button poisons every
   * later interaction.
   */
  public async agentDrag(params: {
    fromRef?: string;
    fromSelector?: string;
    fromX?: number;
    fromY?: number;
    fromFraction?: number;
    toRef?: string;
    toSelector?: string;
    toX?: number;
    toY?: number;
    toFraction?: number;
    steps?: number;
    force?: boolean;
    tabId?: string;
    paneId?: SplitPaneId;
  }): Promise<{ success: boolean; reason?: string; data?: unknown }> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'agentDrag');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      return { success: false, reason: `Tab '${targetId}' not found` };
    }
    this.ctx.noteVisualActivity?.(targetId);
    await this.ensureTargetTabReady(targetId, target);

    const splitHasLiveMobile = Boolean(target.state?.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state?.splitFocusedPane || 'desktop') : 'desktop');

    try {
      return await this.withTabAgentWorking(targetId, async () => {
      // Every step of the gesture is a `mouseMoved`, each one stalled on a pane that paints nothing.
      return await this.ctx.runTargetOperation(targetId, effectivePane, () => this.withInputSurface(targetId, effectivePane, async () => {
        const wc = this.ctx.getTabWebContents(targetId, effectivePane);
        if (!wc || wc.isDestroyed()) return { success: false, reason: 'WebContents destroyed' };

        try {
          await this.ensureAgentBrowserInjected(targetId, effectivePane);
          const documentUrl = wc.getURL();
          const fromPoint = { x: params.fromX, y: params.fromY };
          const fromHasScript = Boolean(params.fromRef || params.fromSelector);
          if (!fromHasScript && !(typeof fromPoint.x === 'number' && typeof fromPoint.y === 'number')) {
            return { success: false, reason: 'Drag origin requires a ref, a selector, or an x/y coordinate pair' };
          }

          // The gate runs first and alone: it is the only step that scrolls, and
          // everything measured after it must stay valid until the release.
          if (fromHasScript) {
            const gate = this.buildDragEndpointScript(
              { ref: params.fromRef, selector: params.fromSelector },
              targetId,
              effectivePane,
              documentUrl,
              'focus',
              params.force
            );
            const gateRes = validateActionResponse(await this.executeInIsolatedWorld(wc, gate));
            if (!gateRes.ok) {
              return { success: false, reason: `Drag origin refused: ${gateRes.error}`, data: gateRes };
            }
          }

          let originRect: ElementGlobalRect | undefined;
          let valueBefore: Record<string, unknown> | undefined;
          const originProbeScript = fromHasScript
            ? this.buildDragEndpointScript(
                { ref: params.fromRef, selector: params.fromSelector },
                targetId,
                effectivePane,
                documentUrl,
                'probe'
              )
            : undefined;

          if (originProbeScript) {
            const probed = await this.readDragEndpoint(wc, originProbeScript, 'Drag origin');
            originRect = probed.rect;
            valueBefore = probed.valueSignature;
          } else if (typeof fromPoint.x === 'number' && typeof fromPoint.y === 'number') {
            originRect = { x: fromPoint.x, y: fromPoint.y, width: 0, height: 0, centerX: fromPoint.x, centerY: fromPoint.y };
          }

          if (!originRect) {
            return { success: false, reason: 'Drag origin could not be resolved to a rect' };
          }

          const fromFraction = typeof params.fromFraction === 'number' && Number.isFinite(params.fromFraction)
            ? Math.min(1, Math.max(0, params.fromFraction))
            : 0.5;
          const startPoint = originRect.width > 0 && typeof fromPoint.x !== 'number'
            ? { x: originRect.x + originRect.width * fromFraction, y: originRect.y + originRect.height / 2 }
            : { x: originRect.centerX, y: originRect.centerY };

          let endPoint: { x: number; y: number };
          let destination: string;
          if (typeof params.toFraction === 'number' && Number.isFinite(params.toFraction)) {
            const fraction = Math.min(1, Math.max(0, params.toFraction));
            endPoint = { x: originRect.x + originRect.width * fraction, y: startPoint.y };
            destination = `fraction:${fraction}`;
          } else if (typeof params.toX === 'number' && typeof params.toY === 'number') {
            endPoint = { x: params.toX, y: params.toY };
            destination = 'point';
          } else if (params.toRef || params.toSelector) {
            // Deliberately not scrolled: moving the page now would invalidate the
            // origin coordinates the press depends on, so a destination must be
            // reachable in the same viewport region as the origin.
            const toScript = this.buildDragEndpointScript(
              { ref: params.toRef, selector: params.toSelector },
              targetId,
              effectivePane,
              documentUrl,
              'probe'
            );
            const probed = await this.readDragEndpoint(wc, toScript, 'Drag destination');
            endPoint = { x: probed.rect.centerX, y: probed.rect.centerY };
            destination = 'element';
          } else {
            return { success: false, reason: 'Drag destination requires toFraction, toX/toY, toRef, or toSelector' };
          }

          const requested = typeof params.steps === 'number' && Number.isFinite(params.steps) ? Math.round(params.steps) : DRAG_STEP_BOUNDS.default;
          const steps = Math.max(DRAG_STEP_BOUNDS.min, Math.min(DRAG_STEP_BOUNDS.max, requested));

          const readValueSignature = async (): Promise<Record<string, unknown> | undefined> => {
            if (!originProbeScript) return undefined;
            const probed = await this.readDragEndpoint(wc, originProbeScript, 'Drag origin');
            return probed.valueSignature;
          };

          wc.executeJavaScript(`(() => {
            try {
              if (typeof window.__antifanAgentMove === 'function') {
                window.__antifanAgentMove(${startPoint.x}, ${startPoint.y}, 'Dragging...');
              }
            } catch {}
          })()`).catch(() => {});

          let pressDispatched = false;
          let dispatchedSteps = 0;
          try {
            await this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: startPoint.x, y: startPoint.y });
            // Set before the await, never after: a press whose acknowledgement
            // never arrives has still been handed to Chromium, and that is
            // exactly the state the release path has to cover.
            pressDispatched = true;
            await this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: startPoint.x,
              y: startPoint.y,
              button: 'left',
              buttons: 1,
              clickCount: 1,
            });

            for (let step = 1; step <= steps; step++) {
              const ratio = step / steps;
              // A held background pane sits under the presented tab, and an occluded view gets about
              // one frame per second: each rAF-aligned move would wait for it. Ask for the frame.
              wc.invalidate?.();
              await this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: Math.round(startPoint.x + (endPoint.x - startPoint.x) * ratio),
                y: Math.round(startPoint.y + (endPoint.y - startPoint.y) * ratio),
                button: 'left',
                buttons: 1,
              });
              dispatchedSteps = step;
              if (step < steps) {
                const stepGate = Promise.withResolvers<void>();
                setTimeout(() => stepGate.resolve(), DRAG_STEP_BOUNDS.intervalMs);
                await stepGate.promise;
              }
            }

            await this.sendCdpInputCommand(wc, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: endPoint.x,
              y: endPoint.y,
              button: 'left',
              buttons: 0,
              clickCount: 1,
            });
            pressDispatched = false;
          } finally {
            if (pressDispatched) {
              try {
                await this.sendCdpInputCommand(
                  wc,
                  'Input.dispatchMouseEvent',
                  { type: 'mouseReleased', x: endPoint.x, y: endPoint.y, button: 'left', buttons: 0, clickCount: 1 },
                  1000
                );
              } catch {}
            }
          }

          const valueAfter = await readValueSignature();
          const beforeValue = valueBefore?.value ?? valueBefore?.ariaValueNow ?? null;
          const afterValue = valueAfter?.value ?? valueAfter?.ariaValueNow ?? null;

          return {
            success: true,
            data: {
              ok: true,
              executed: true,
              interaction: 'pointer-drag',
              steps: dispatchedSteps,
              destination,
              fromFraction,
              startPoint,
              endPoint,
              originRect,
              valueBefore,
              valueAfter,
              valueChanged: beforeValue !== null || afterValue !== null ? beforeValue !== afterValue : undefined,
            },
          };
        } catch (err: unknown) {
          const reason = err instanceof Error ? err.message : String(err);
          return { success: false, reason };
        }
      }));
    });
    } finally {
      this.ctx.noteVisualActivity?.(targetId);
    }
  }

  public async inspectStyles(params: {
    selector?: string;
    ref?: string;
    properties?: string[];
    tabId?: string;
    paneId?: SplitPaneId;
  }): Promise<Record<string, unknown>> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'inspectStyles');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new CapabilityError('TARGET_STALE', `Tab '${targetId}' not found`, { cause: 'tab-gone', tabId: targetId });
    }
    await this.ensureTargetTabReady(targetId, target);

    const splitHasLiveMobile = Boolean(target.state?.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state?.splitFocusedPane || 'desktop') : 'desktop');

    return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      const wc = this.ctx.getTabWebContents(targetId, effectivePane);
      if (!wc || wc.isDestroyed()) {
        throw new CapabilityError('TARGET_STALE', 'Target WebContents is destroyed or unavailable', { cause: 'tab-gone', tabId: targetId });
      }

      let descriptor: SemanticElementDescriptor | undefined;
      const curEpoch = this.ctx.getBrowserEpoch();
      const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
      const curUrl = wc.getURL();

      if (typeof params.ref === 'string' && params.ref.trim().length > 0) {
        if (!this.ctx.semanticRefRegistry) {
          throw new CapabilityError('RUNTIME_DRAINING', 'Semantic ref registry is not available');
        }
        const normRef = params.ref.trim().startsWith('@') ? params.ref.trim() : `@${params.ref.trim()}`;
        try {
          descriptor = this.ctx.semanticRefRegistry.resolveRef({
            tabId: targetId,
            paneId: effectivePane,
            browserEpoch: curEpoch,
            documentGeneration: curGen,
            documentUrl: curUrl,
          }, normRef);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new CapabilityError('REF_NOT_FOUND', msg);
        }
      }

      const script = buildInspectStylesIsolatedScript({
        descriptor,
        selector: params.selector,
        properties: params.properties,
        documentUrl: curUrl,
      });

      const rawRes = await this.executeInIsolatedWorld(wc, script);
      const res = rawRes as { ok: boolean; data?: Record<string, unknown>; error?: string; code?: string } | null;

      if (!res || !res.ok) {
        const errCode = res?.code === 'REF_NOT_FOUND' ? 'REF_NOT_FOUND'
          : res?.code === 'INVALID_SELECTOR' ? 'INVALID_ARGUMENT'
          : res?.code === 'REF_DOCUMENT_MUTATED' ? 'TARGET_STALE'
          : 'NODE_DETACHED';
        throw new CapabilityError(errCode, res?.error || 'Failed to inspect element styles', errCode === 'TARGET_STALE' ? { cause: 'dom-drift', tabId: targetId } : undefined);
      }

      return res.data || {};
    });
  }

  public async inspectRegion(params: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    selector?: string;
    ref?: string;
    tabId?: string;
    paneId?: SplitPaneId;
  }): Promise<Record<string, unknown>> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'inspectRegion');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new CapabilityError('TARGET_STALE', `Tab '${targetId}' not found`, { cause: 'tab-gone', tabId: targetId });
    }
    await this.ensureTargetTabReady(targetId, target);

    const splitHasLiveMobile = Boolean(target.state?.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state?.splitFocusedPane || 'desktop') : 'desktop');

    return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      const wc = this.ctx.getTabWebContents(targetId, effectivePane);
      if (!wc || wc.isDestroyed()) {
        throw new CapabilityError('TARGET_STALE', 'Target WebContents is destroyed or unavailable', { cause: 'tab-gone', tabId: targetId });
      }

      let descriptor: SemanticElementDescriptor | undefined;
      const curEpoch = this.ctx.getBrowserEpoch();
      const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
      const curUrl = wc.getURL();

      if (typeof params.ref === 'string' && params.ref.trim().length > 0) {
        if (!this.ctx.semanticRefRegistry) {
          throw new CapabilityError('RUNTIME_DRAINING', 'Semantic ref registry is not available');
        }
        const normRef = params.ref.trim().startsWith('@') ? params.ref.trim() : `@${params.ref.trim()}`;
        try {
          descriptor = this.ctx.semanticRefRegistry.resolveRef({
            tabId: targetId,
            paneId: effectivePane,
            browserEpoch: curEpoch,
            documentGeneration: curGen,
            documentUrl: curUrl,
          }, normRef);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new CapabilityError('REF_NOT_FOUND', msg);
        }
      }

      const script = buildInspectRegionIsolatedScript({
        descriptor,
        selector: params.selector,
        x: params.x,
        y: params.y,
        width: params.width,
        height: params.height,
        documentUrl: curUrl,
      });

      const rawRes = await this.executeInIsolatedWorld(wc, script);
      const res = rawRes as { ok: boolean; data?: Record<string, unknown>; error?: string; code?: string } | null;

      if (!res || !res.ok) {
        const errCode = res?.code === 'REF_NOT_FOUND' ? 'REF_NOT_FOUND'
          : res?.code === 'INVALID_SELECTOR' ? 'INVALID_ARGUMENT'
          : res?.code === 'REF_DOCUMENT_MUTATED' ? 'TARGET_STALE'
          : 'NODE_DETACHED';
        throw new CapabilityError(errCode, res?.error || 'Failed to inspect spatial region', errCode === 'TARGET_STALE' ? { cause: 'dom-drift', tabId: targetId } : undefined);
      }

      return res.data || {};
    });
  }

  public async inspectFont(params: {
    selector?: string;
    ref?: string;
    tabId?: string;
    paneId?: SplitPaneId;
  }): Promise<Record<string, unknown>> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'inspectFont');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new CapabilityError('TARGET_STALE', `Tab '${targetId}' not found`, { cause: 'tab-gone', tabId: targetId });
    }
    await this.ensureTargetTabReady(targetId, target);

    const splitHasLiveMobile = Boolean(target.state?.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state?.splitFocusedPane || 'desktop') : 'desktop');

    return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      const wc = this.ctx.getTabWebContents(targetId, effectivePane);
      if (!wc || wc.isDestroyed()) {
        throw new CapabilityError('TARGET_STALE', 'Target WebContents is destroyed or unavailable', { cause: 'tab-gone', tabId: targetId });
      }

      let descriptor: SemanticElementDescriptor | undefined;
      const curEpoch = this.ctx.getBrowserEpoch();
      const curGen = this.ctx.getSemanticDocumentGeneration(targetId, effectivePane);
      const curUrl = wc.getURL();

      if (typeof params.ref === 'string' && params.ref.trim().length > 0) {
        if (!this.ctx.semanticRefRegistry) {
          throw new CapabilityError('RUNTIME_DRAINING', 'Semantic ref registry is not available');
        }
        const normRef = params.ref.trim().startsWith('@') ? params.ref.trim() : `@${params.ref.trim()}`;
        try {
          descriptor = this.ctx.semanticRefRegistry.resolveRef({
            tabId: targetId,
            paneId: effectivePane,
            browserEpoch: curEpoch,
            documentGeneration: curGen,
            documentUrl: curUrl,
          }, normRef);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new CapabilityError('REF_NOT_FOUND', msg);
        }
      }

      const script = buildInspectFontIsolatedScript({
        descriptor,
        selector: params.selector,
        documentUrl: curUrl,
      });

      const rawRes = await this.executeInIsolatedWorld(wc, script);
      const res = rawRes as { ok: boolean; data?: Record<string, unknown>; error?: string; code?: string } | null;

      if (!res || !res.ok) {
        const errCode = res?.code === 'REF_NOT_FOUND' ? 'REF_NOT_FOUND'
          : res?.code === 'INVALID_SELECTOR' ? 'INVALID_ARGUMENT'
          : res?.code === 'REF_DOCUMENT_MUTATED' ? 'TARGET_STALE'
          : 'NODE_DETACHED';
        throw new CapabilityError(errCode, res?.error || 'Failed to inspect element font', errCode === 'TARGET_STALE' ? { cause: 'dom-drift', tabId: targetId } : undefined);
      }

      const inPageData = res.data || {};
      const declared = (inPageData.declared as Record<string, unknown>) || {};
      const textMetrics = (inPageData.textMetrics as Record<string, unknown>) || {};
      const primaryDeclared = String(declared.primaryDeclared || '');

      // Query Chromium rendering engine via CDP CSS.getPlatformFontsForNode
      let cdpFonts: Array<{ familyName: string; isCustomFont: boolean; glyphCount: number }> = [];
      if (this.ctx.tabDevToolsHost) {
        try {
          cdpFonts = await this.ctx.tabDevToolsHost.getPlatformFontsForNode(wc, { selector: params.selector });
        } catch {}
      }

      const is100PercentAccurate = cdpFonts.length > 0;
      const primaryRendered = cdpFonts.find((f) => f.familyName.toLowerCase() === primaryDeclared.toLowerCase());
      const isPrimaryRendered = Boolean(primaryRendered && primaryRendered.glyphCount > 0);
      const fallbackFonts = cdpFonts.filter((f) => f !== primaryRendered).map((f) => f.familyName);
      const hasFallbackGlyphs = fallbackFonts.length > 0;

      let verdict: 'PERFECT_MATCH' | 'FALLBACK_DETECTED' | 'FONT_MISSING_OR_FAILED' | 'NO_TEXT_OR_EMPTY' | 'CDP_UNAVAILABLE';
      let summary = '';

      if (!is100PercentAccurate) {
        verdict = 'CDP_UNAVAILABLE';
        summary = `Rendered platform fonts could not be queried via CDP. In-page CSS declares "${declared.fontFamily}".`;
      } else if (cdpFonts.length === 0 || Number(textMetrics.glyphCount || 0) === 0) {
        verdict = 'NO_TEXT_OR_EMPTY';
        summary = 'Target element contains no rendered glyphs or text content.';
      } else if (isPrimaryRendered && !hasFallbackGlyphs) {
        verdict = 'PERFECT_MATCH';
        summary = `100% of rendered glyphs (${primaryRendered?.glyphCount || 0}) are rendered with primary declared font "${primaryDeclared}".`;
      } else if (isPrimaryRendered && hasFallbackGlyphs) {
        verdict = 'FALLBACK_DETECTED';
        const fallbackGlyphs = cdpFonts.filter((f) => f !== primaryRendered).reduce((sum, f) => sum + f.glyphCount, 0);
        summary = `Primary font "${primaryDeclared}" rendered ${primaryRendered?.glyphCount || 0} glyphs, but ${fallbackGlyphs} glyphs fell back to ${fallbackFonts.join(', ')}.`;
      } else {
        verdict = 'FONT_MISSING_OR_FAILED';
        summary = `Declared font "${primaryDeclared}" was NOT rendered! 100% of glyphs fell back to ${cdpFonts.map((f) => f.familyName).join(', ')}.`;
      }

      return {
        target: inPageData.target,
        declared,
        textMetrics,
        rendered: {
          is100PercentAccurate,
          isPrimaryRendered,
          hasFallbackGlyphs,
          primaryRenderedFont: primaryRendered ? primaryRendered.familyName : undefined,
          renderedFonts: cdpFonts,
          fallbackFonts,
        },
        fontFaceStatus: inPageData.fontFaceStatus,
        verdict,
        summary,
      };
    });
  }
  /**
   * Authorized read-only page-global inspection.
   * Deliberately reads the page main world through a narrowly authorized, result-sanitized path
   * when the documented target is page globals (e.g. Shopify, Haravan, storefront metadata).
   * Does NOT execute mutations and does NOT expose preload or main-process privileges.
   */
  public async inspectPageGlobal(params: {
    propertyChain: string;
    tabId?: string;
    paneId?: SplitPaneId;
  }): Promise<unknown> {
    const targetId = this.resolveAutomationTargetId(params.tabId, 'inspectPageGlobal');
    const target = this.ctx.getTabRecord(targetId);
    if (!target) {
      throw new CapabilityError('TARGET_STALE', `Tab '${targetId}' not found`, { cause: 'tab-gone', tabId: targetId });
    }
    await this.ensureTargetTabReady(targetId, target);

    const splitHasLiveMobile = Boolean(target.state?.splitMode && target.mobileView && !target.mobileView.webContents.isDestroyed());
    const effectivePane: SplitPaneId = params.paneId || (splitHasLiveMobile ? (target.focusedPane || target.state?.splitFocusedPane || 'desktop') : 'desktop');

    return await this.ctx.runTargetOperation(targetId, effectivePane, async () => {
      const wc = this.ctx.getTabWebContents(targetId, effectivePane);
      if (!wc || wc.isDestroyed()) {
        throw new CapabilityError('TARGET_STALE', 'Target WebContents is destroyed or unavailable', { cause: 'tab-gone', tabId: targetId });
      }

      // Sanitize property chain: must be a safe identifier or dot-separated path
      const chain = (params.propertyChain || '').trim();
      if (!chain || !/^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)*$/.test(chain)) {
        throw new CapabilityError('INVALID_ARGUMENT', `Invalid page global property path: ${chain}`);
      }

      // Narrowly authorized read-only inspection script in page main world
      const script = `(() => {
        try {
          const parts = ${JSON.stringify(chain.split('.'))};
          let cur = window;
          for (const p of parts) {
            if (cur == null) return undefined;
            cur = cur[p];
          }
          if (cur === undefined) return undefined;
          if (cur === null) return null;
          const t = typeof cur;
          if (t === 'string' || t === 'number' || t === 'boolean') return cur;
          if (t === 'function') return '[Function: ' + (cur.name || 'anonymous') + ']';
          return JSON.parse(JSON.stringify(cur));
        } catch (e) {
          return { __error: e instanceof Error ? e.message : String(e) };
        }
      })()`;

      return await this.runAgentScript('page global inspection', wc, this.agentScriptSoftBudgetMs(), () =>
        wc.executeJavaScript(script)
      );
    });
  }
  public dispose(): void {
    for (const [, timer] of this.agentWorkingTimers.entries()) {
      clearTimeout(timer);
    }
    this.agentWorkingTimers.clear();
    this.agentWorkingRefs.clear();
  }
}
