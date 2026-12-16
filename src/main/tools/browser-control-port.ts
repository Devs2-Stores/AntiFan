import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getDomain } from 'tldts';
import type { AppConnectors } from '../connectors/app-connectors';
import {
  assertPartitionNotLegacyPrivate,
  assertPathNotLegacyPrivate,
} from '../security/legacy-private-partition-guard';
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildTreeWalkerSanitizerScript } from './adapters/tree-walker-sanitizer';
import {
  BrowserTarget,
  CapabilityError,
  type CapabilityErrorCode,
  ArtifactRef,
  assertExactBrowserTarget,
  assertNoReparseTraversal,
  assertWorkspaceContained,
  digestText,
  CapabilityRequestContext,
  AuthenticatedCapabilityContext,
  type TargetStaleCause,
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
} from '../../shared/control-plane-contracts';
import { computeSparseInteractionDelta } from '../verification/interaction-delta.js';
import { attributeMutations } from '../verification/mutation-attribution.js';
import { ActionBoundary, RawBehaviorScope, ObservationIntegrity } from '../verification/interaction-contract.js';
import {
  MaskLedger,
  MaskResolutionError,
  MultiKeyLock,
  NormalizationTransaction,
  TwoSourceCoherenceGuard,
  CaptureError,
  coherencePairReceipt,
  emptyMaskLedgerResult,
  emptyNormalizationReceipt,
  maskEntryReceipt,
  materializeRasterMasks,
  visualCaptureSpaceFromMeasured,
  VerificationCaptureEnvelope,
  checkRouteIdentity,
  type RouteAssertionResult,
  type RouteRefusalCode,
  VerificationCaptureReceipt,
  checkCaptureStateCompatibility,
  verificationCaptureReceipt,
  generateVisualMetricSamples,
  type EvidenceCaptureEnvelope,
  createVisualEvidenceReceipt,
  RENDER_SURFACE_PROBE_BOUND_MS,
  RENDER_SURFACE_PROBE_RETRY_BOUND_MS,
  REFERENCE_MATERIALIZATION_BOUND_MS,
  buildReferenceMaterializationScript,
  classifyRenderSurfaceCause,
  renderSurfaceRemedy,
  type CaptureViewportTransaction,
  type RenderSurfaceSnapshot,
  type CaptureIdentitySnapshot,
  type CoherencePairCheck,
  type MaskResolutionEntry,
  type NormalizationReceipt,
  type VisualStructuralMetrics,
  deriveCaptureFreezeMeasurement,
  type CaptureFreezeMeasurement,
} from '../verification/visual-capture.js';
import type { HostWindowPresentation, SwitchTabOptions, SwitchTabResult } from '../browser/native-tab-host';
import type { ProjectListQuery, ProjectListResult } from '../project/project-routing';
import type { NetworkLogFilters, NetworkLogResult } from '../browser/network-log-manager';
import { parseControlStateInput, parseElementLocator } from '../browser/semantic-ref-executor';
import { findEvalTruncation, type EvalTruncationReason } from '../browser/eval-result-truncation';
import { classifyNetworkUrl } from '../browser/network-policy.js';
import { withZeroNetworkDenialTransaction, type CdpDebuggerInterface } from '../browser/zero-network-interceptor.js';
import {
  normalizeVisualRegions,
  computeStructuralMetrics,
  buildStructuralQueryScript,
  type RawElementSensoryData,
  type VisualRegionBundle,
} from '../verification/visual-region.js';
import {
  CaptureSettleGate,
  createBrowserSettlePredicates,
  buildPreCaptureSampleExpr,
  type VisualSettleReceipt,
  type CaptureSettleOptions,
} from '../verification/capture-settle.js';
import {
  BaselineAuthority,
  readPngDimensions,
  type VisualBaselineRef,
} from '../verification/baseline-authority.js';
import { formatInflightNote, type InflightRequestSnapshot, type NetworkTrackerOptions } from '../browser/first-party-network-tracker.js';
import type { BrowserSessionUserAgentMode } from '../browser/browser-session-partition';
import type { JsDialogAnswer, JsDialogDescription } from '../browser/js-dialog-tracker';
import type { AntiFanTab } from '../../shared/contracts';
import { DEADLINES } from '../../shared/deadline-chain';
import {
  extractCorrelatableAssetFailures,
  extractNetworkLogThemeAssetFailures,
  extractTransientThemeAssetFailures,
  TRANSIENT_ASSET_5XX_CODE,
  type TransientThemeAssetFailure,
} from '../qa/diagnostics-filter';
import { injectedScriptStore } from '../browser/scripts/injected-script-store.js';
import { LayoutIntegrityEngine } from '../qa/scanners/layout-integrity-engine.js';
import { VisualQualityScanner, visualQualityEvalTimeoutMs, type VisualQualityScanResult } from '../qa/scanners/visual-quality-scanner.js';
import { DEFAULT_QA_THRESHOLDS } from '../qa/qa-thresholds.js';
import { ImageFrameScanner, type ImageFrameScanResult } from '../qa/scanners/image-frame-scanner.js';
import { runStateMatrix, StateMatrixResultCache, type StateMatrixOptions, type StateMatrixResult } from '../qa/state-matrix.js';
import { normalizeCandidateOptions, runLayoutCandidates, type LayoutCandidatesOptions, type LayoutCandidatesResult } from '../qa/layout-candidates.js';
import { requestedViewportWidth, viewportWidthMismatch } from '../browser/viewport-request.js';
import { tabShareGrants, isAllProjectsGrant, sameShareMeasurement } from '../browser/tab-share-grants.js';
import { DEFAULT_SWEEP_BREAKPOINTS, resolveSweepBreakpoints, viewportsToBreakpoints } from '../browser/sweep-viewports.js';
import { pickAutoBindCandidate, storefrontHostMatches } from './tab-binding.js';
import { FULL_PAGE_ARTIFACT_MAX_BYTES } from './artifact-store.js';
import { composeContactSheetFromPngs } from '../verification/png-contact-sheet.js';
import { FULL_PAGE_AUTO_JPEG_DEVICE_PX } from '../verification/full-page-tiles.js';
import type { PageCloseAdmission } from '../run/attachment-registry';
import { carriesSemanticRef, sequenceDependsOnPriorDocument, SEQUENCE_STEP_TYPES } from './sequence-fence.js';
import { AntiBotLatch, DEFAULT_ANTI_BOT_PARTITION, antiBotChallengeError, classifyAntiBotUrl, isOrdinaryPageOnHost } from './anti-bot-challenge.js';
import { PLATFORM_PREVIEW_CHROME, PLATFORM_PREVIEW_CHROME_SELECTORS } from '../qa/platform-preview-chrome.js';
import { buildTabRefusalGuide, splitReviewNote } from './capability-catalogue';
import { describeUsableTabs, listUsableTabs, type UsableTab } from './usable-tabs';
import { SESSION_TAB_LIMIT, SHARE_TAB_GUIDANCE } from '../../shared/tab-sharing';
/**
 * A sequence that addresses an element by `@eN` ref was refused because its document generation
 * drifted: say so, and point at the recovery (re-inspect, then repeat with fresh refs) instead of
 * the generic "re-inspect DOM" text. Any other error passes through.
 */
function annotateSequenceStaleDocument(err: unknown): unknown {
  if (!(err instanceof CapabilityError) || err.code !== 'TARGET_STALE' || err.details?.targetDocumentGeneration === undefined) return err;
  const live = err.details.liveDocumentGeneration;
  return new CapabilityError(
    'TARGET_STALE',
    `The page changed since you inspected it (document generation ${String(err.details.targetDocumentGeneration)} -> ${String(live)}); this sequence addresses elements by @eN ref on that earlier document. Take a fresh snapshot and repeat the sequence with the new refs, or start the sequence with a navigate step.`,
    { ...err.details, cause: 'dom-drift', dependsOnPriorDocument: true, recovery: 'anti.inspect.snapshot, then repeat anti.agent.sequence with the new refs' }
  );
}

/** `details` for a `TARGET_STALE` refusal: the cause tells the caller whether to re-inspect, rebind or stop. */
function staleDetails(cause: TargetStaleCause, details: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...details, cause };
}

/** Columns a `tabs.list` row can carry (the host's tab record plus the columns the port adds), for `fields` validation. */
export const LIST_TAB_FIELDS: readonly string[] = Object.freeze([
  'id', 'url', 'title', 'favicon', 'isLoading', 'canGoBack', 'canGoForward', 'zoomFactor', 'devicePresetId', 'crashed',
  'isAudible', 'isMuted', 'scrollX', 'scrollY', 'aiState', 'isAgentControlled', 'themeError', 'terminalSessionId', 'capsuleId',
  'userAgentMode', 'partition', 'cookieJar', 'projectId', 'popupOf', 'ephemeral', 'hibernated', 'lastActiveAt', 'splitMode',
  'splitDesktopPresetId', 'splitMobilePresetId', 'splitFocusedPane', 'splitError', 'osPid', 'mobileOsPid',
  'projectName', 'readyState',
  'affiliated', 'storefrontMatch', 'isBoundTab', 'isPrimaryTab',
]);

/** ANTI_BOT_CHALLENGE when `url` is a verification page the caller did not itself ask for; otherwise undefined. */
function antiBotRefusal(url: string | undefined, tabId: string, requestedUrl?: string): CapabilityError | undefined {
  const challenge = classifyAntiBotUrl(url);
  if (!challenge || classifyAntiBotUrl(requestedUrl)) return undefined;
  return antiBotChallengeError(challenge, { tabId });
}

/** True for a real http(s) page; empty, `about:blank` and anything else is not web work. */
function isWebUrl(url: string | undefined): boolean {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

/** Where a local file outside the workspace can be reached instead of by `file:`. */
export const LOCAL_FILE_SERVE_HINT = 'serve it over http://127.0.0.1:<port> and navigate to that URL';

/** True when the argument asks for a local document rather than a web page. */
export function isLocalFileNavigationUrl(url: unknown): boolean {
  return typeof url === 'string' && /^file:/i.test(url.trim());
}

/**
 * True when a tab creation was asked for a document on disk rather than a web page: a `file:`
 * URL, or the absolute Windows path form the host's own preview shortcut also accepts. Both are
 * local documents, so a capability-issued creation must route them through the workspace
 * admission instead of letting the host turn either one into a capsule preview.
 */
export function isLocalDocumentTarget(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return /^file:/i.test(trimmed) || /^[a-zA-Z]:[/\\]/.test(trimmed);
}

/** When `navigate` returns: at the first committed navigation, at DOMContentLoaded, or at the load event (default). */
export type NavigationWaitUntil = 'commit' | 'domcontentloaded' | 'load';
interface NavigationOptions {
  timeoutMs?: number;
  waitUntil?: NavigationWaitUntil | 'dom-stable';
  waitForSelector?: string;
  signal?: AbortSignal;
  softTimeout?: boolean;
  localFileRoot?: string;
}
/** How far the loaded document had progressed when `navigate` answered. */
export type NavigationLoadState = 'committed' | 'domcontentloaded' | 'loaded' | 'timeout';
const NAVIGATION_WAIT_UNTIL_LOAD_STATE: Readonly<Record<NavigationWaitUntil, NavigationLoadState>> = Object.freeze({
  commit: 'committed',
  domcontentloaded: 'domcontentloaded',
  load: 'loaded',
});

/** What a failed or timed-out load left behind: whether the URL committed, and that no load-complete document exists. */
function navigationOutcomeDetails(urlBefore: string | undefined, liveUrl: string | undefined, tabId: string): Record<string, unknown> {
  return {
    tabId,
    navigated: Boolean(liveUrl) && liveUrl !== urlBefore,
    loaded: false,
    ...(liveUrl ? { url: liveUrl } : {}),
  };
}

/**
 * Selector for a child frame of the page. A bare string is a URL substring; the object form adds
 * the stable frame id, the position among child frames (root excluded) and the `<iframe>` element
 * selector, for frames whose URL is `about:blank`, `srcdoc` or not unique.
 */
export type ChildFrameSelector = string | { frameUrl?: string; frameId?: number; index?: number; selector?: string };

function normalizeChildFrameSelector(frame: ChildFrameSelector | undefined): ChildFrameSelector {
  const fields = 'one of frameUrl (URL substring), frameId, frameIndex (position among child frames, root excluded) or frameSelector (the <iframe> element selector)';
  if (typeof frame === 'string') {
    if (!frame.trim()) throw new CapabilityError('INVALID_ARGUMENT', `A frame selector is required: pass ${fields}`);
    return frame.trim();
  }
  if (!frame || typeof frame !== 'object') throw new CapabilityError('INVALID_ARGUMENT', `A frame selector is required: pass ${fields}`);
  const out: { frameUrl?: string; frameId?: number; index?: number; selector?: string } = {};
  if (frame.frameUrl !== undefined) {
    if (typeof frame.frameUrl !== 'string' || !frame.frameUrl.trim()) throw new CapabilityError('INVALID_ARGUMENT', 'frameUrl must be a non-empty URL substring');
    out.frameUrl = frame.frameUrl.trim();
  }
  if (frame.frameId !== undefined) {
    if (typeof frame.frameId !== 'number' || !Number.isInteger(frame.frameId)) throw new CapabilityError('INVALID_ARGUMENT', 'frameId must be an integer frame id');
    out.frameId = frame.frameId;
  }
  if (frame.index !== undefined) {
    if (typeof frame.index !== 'number' || !Number.isInteger(frame.index) || frame.index < 0) throw new CapabilityError('INVALID_ARGUMENT', 'frameIndex must be an integer >= 0 (position among child frames, root excluded)');
    out.index = frame.index;
  }
  if (frame.selector !== undefined) {
    if (typeof frame.selector !== 'string' || !frame.selector.trim()) throw new CapabilityError('INVALID_ARGUMENT', 'frameSelector must be a non-empty CSS selector of the <iframe> element');
    out.selector = frame.selector.trim();
  }
  if (Object.keys(out).length === 0) throw new CapabilityError('INVALID_ARGUMENT', `A frame selector is required: pass ${fields}`);
  return out.frameUrl !== undefined && Object.keys(out).length === 1 ? out.frameUrl : out;
}

/** Secrets typed into a page may only come from variables an operator named for that purpose. */
const SECRET_ENV_NAME = /^ANTIFAN_SECRET_[A-Z0-9_]+$/;

/**
 * The point a pointer-addressed action names. Numeric strings are accepted because transports
 * that stringify every number deliver "960" for a coordinate, and refusing those costs the call;
 * anything non-numeric is refused rather than dropped, because a selector-less action without a
 * usable point would otherwise reach the page with no target at all.
 */
function pointArgumentsOf(args: { x?: unknown; y?: unknown }): { x: number; y: number } | undefined {
  const present = (value: unknown): boolean => value !== undefined && value !== null && String(value).trim() !== '';
  const hasX = present(args.x);
  const hasY = present(args.y);
  if (!hasX && !hasY) return undefined;
  if (hasX !== hasY) throw new CapabilityError('INVALID_ARGUMENT', 'A coordinate target needs both x and y');
  const x = Number(args.x);
  const y = Number(args.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    throw new CapabilityError('INVALID_ARGUMENT', `x and y must be non-negative finite CSS pixels, got ${JSON.stringify(args.x)} and ${JSON.stringify(args.y)}`);
  }
  return { x, y };
}

/**
 * Resolves the text to type. `fromEnv` names a process variable read here, in the main process:
 * the value goes to the page and nowhere else (never into a result, receipt or log), and only
 * `ANTIFAN_SECRET_*` names are readable so a caller cannot lift arbitrary environment values.
 */
function resolveTypedText(args: { text?: string; secret?: boolean; fromEnv?: string; clear?: boolean }): { text: string; secret: boolean } {
  if (args.fromEnv !== undefined) {
    if (typeof args.text === 'string' && args.text.length > 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Pass either text or fromEnv, not both');
    }
    const name = typeof args.fromEnv === 'string' ? args.fromEnv.trim() : '';
    if (!SECRET_ENV_NAME.test(name)) {
      throw new CapabilityError('INVALID_ARGUMENT', 'fromEnv must name an environment variable of the AntiFan process that starts with ANTIFAN_SECRET_ (upper-case letters, digits and underscores)');
    }
    const value = process.env[name];
    if (value === undefined || value === '') {
      throw new CapabilityError('INVALID_ARGUMENT', `Environment variable ${name} is not set in the AntiFan process`, { fromEnv: name });
    }
    return { text: value, secret: true };
  }
  if (typeof args.text !== 'string' || (args.text.trim().length === 0 && args.clear !== true)) {
    // Emptying a field types nothing: `clear:true` (with the text left out or empty) is that request,
    // while `text:""` with `clear:false` (which passes the schema's `clear` presence form) would do nothing.
    if (args.text === undefined && args.clear === true) return { text: '', secret: args.secret === true };
    throw new CapabilityError('INVALID_ARGUMENT', 'text (or fromEnv for a secret, or clear:true to only empty the field) is required');
  }
  return { text: args.text, secret: args.secret === true };
}

/** Reported on a call whose generation fence was rebased onto the live document. */
type DocumentGenerationRebase = { documentGenerationRebased?: { from: number; to: number } };

/** What a click, hover or type reports about the document it acted on. */
interface ActionOutcomeFields {
  /** The action itself navigated the document; the click or text entry did what the caller asked. */
  navigated?: boolean;
  committedUrl?: string;
  documentGeneration?: number;
  /** The element a locator resolved to, with the selector that addresses it. */
  locator?: unknown;
}

/** Lifts the navigation facts and the resolved locator out of a host action result. */
function actionOutcomeFields(data: unknown): ActionOutcomeFields {
  if (!data || typeof data !== 'object') return {};
  const record = data as Record<string, unknown>;
  return {
    ...(typeof record.navigated === 'boolean' ? { navigated: record.navigated } : {}),
    ...(typeof record.committedUrl === 'string' ? { committedUrl: record.committedUrl } : {}),
    ...(typeof record.documentGeneration === 'number' ? { documentGeneration: record.documentGeneration } : {}),
    ...(record.locator && typeof record.locator === 'object' ? { locator: record.locator } : {}),
  };
}

/**
 * Whether typed text is actually in the field. `verified: false` means the insert reported success
 * but the page no longer holds the text (an editor that reverts changes it does not own), so the
 * field's content is returned to show what is there instead. A secret never echoes anything:
 * only the boolean comparison leaves the page.
 */
function typedReadBackFields(data: unknown, secret: boolean): { verified?: boolean | null; readBack?: string; readBackTruncated?: boolean; hint?: string } {
  if (!data || typeof data !== 'object') return {};
  const record = data as Record<string, unknown>;
  if (record.verified !== null && typeof record.verified !== 'boolean') return {};
  if (secret) return { verified: record.verified };
  if (record.verified === false) {
    return {
      verified: false,
      ...(typeof record.readBack === 'string' ? { readBack: record.readBack } : {}),
      ...(record.readBackTruncated === true ? { readBackTruncated: true } : {}),
      hint: 'The text was inserted but the field does not hold it now: the page reverted or rewrote the edit. readBack is the field content.',
    };
  }
  return { verified: record.verified };
}

/** A locator replaces the ref / selector, so naming both is ambiguous; a malformed locator fails before the page is touched. */
function assertLocatorArguments(args: { ref?: string; selector?: string; locator?: unknown }): void {
  if (args.locator === undefined) return;
  parseElementLocator(args.locator);
  const hasRef = typeof args.ref === 'string' && args.ref.trim().length > 0;
  const hasSelector = typeof args.selector === 'string' && args.selector.trim().length > 0;
  if (hasRef || hasSelector) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Pass either locator or ref/selector, not both', { hasRef, hasSelector });
  }
}

function isTabRecord(item: unknown): item is AntiFanTab {
  if (typeof item !== 'object' || item === null || !('id' in item)) return false;
  return typeof item.id === 'string';
}
export interface ResponsiveBreakpointOption {
  id: string;
  name: string;
  width: number;
  height: number;
  mobile: boolean;
  deviceScaleFactor?: number;
}

export interface ResponsiveCheckParams {
  tabId?: string;
  selector?: string;
  customBreakpoints?: ResponsiveBreakpointOption[];
  /** Extra `{ w, h }` viewports measured after the standard (or custom) breakpoints; at most five, 200-3000 px each. */
  viewports?: Array<{ w: number; h: number }>;
  /**
   * Script the host evaluates once per breakpoint after the emulated width took effect; the result
   * comes back as `integrity` on that breakpoint. Trusted in-process callers only: never forward
   * it from MCP input, it runs in the page.
   */
  perWidthScript?: string;
}

interface ObservationIdentity {
  browserEpoch: number;
  documentGeneration: number;
  mutationRevision: number;
}

function sameObservationIdentity(left: ObservationIdentity, right: ObservationIdentity): boolean {
  return left.browserEpoch === right.browserEpoch
    && left.documentGeneration === right.documentGeneration
    && left.mutationRevision === right.mutationRevision;
}
/**
 * Result of activating a tab. `rendered` / `hostWindowHidden` describe the window holding the tab
 * when the host can tell; `restoreRefused` is set when `restoreWindow` was asked for a tab this
 * session may not drive, so its window was left untouched.
 */
export interface SwitchTabOutcome {
  switched: boolean;
  tabId: string;
  rendered?: boolean;
  hostWindowHidden?: boolean;
  restoreRefused?: 'TAB_NOT_IN_SESSION';
}

export interface BrowserHostPort {

  hasTab?(tabId?: string | null): boolean;
  resolveTargetTabId?(tabIdOrIdentifier?: string | null): string | undefined;
  adoptChildTab?(primaryOrBoundTabId: string, childTabId: string, generation?: number | string, source?: 'agent_spawned' | 'native_window_open' | 'user_attached', parentTabId?: string): boolean;
  getManagedTabIds?(primaryOrBoundTabId: string): Set<string>;
  isTabAllowed?(primaryOrBoundTabId: string, requestedTabId: string): boolean;
  /**
   * Diagnostic only: why `targetTabId` is or is not among the tabs the session bound to
   * `boundTabId` may drive (liveness, owner relation, managed ids). Never feeds a decision.
   */
  describeTabOwnership?(boundTabId: string, targetTabId: string): Record<string, unknown> | undefined;
  /** Whether the tab is in split review mode (has a mobile pane). */
  isTabSplit?(tabId: string): boolean | undefined;
  /**
   * Opens (hidden, without taking focus) the window of a known project that has none, so a
   * session that never started a window can still create its first tab. A no-op when a host exists.
   */
  ensureProjectTabHost?(projectId: string, options?: { visible?: boolean }): Promise<void>;
  listProjects?(query?: ProjectListQuery): Promise<ProjectListResult> | ProjectListResult;
  resolveProjectForWorkspace?(workspacePath: string): Promise<{ projectId: string; workspaceId?: string } | null> | { projectId: string; workspaceId?: string } | null;
  resolveProjectForUrl?(url: string): Promise<string | undefined> | string | undefined;
  /** Shows (unfocused) the window holding a tab when it is off-screen; a window on screen is untouched. */
  surfaceTabWindow?(tabId: string): void;
  getFailoverTargetTab?(staleTabId: string): string | undefined;
  getTabList(): unknown[];
  getProjectName?(projectId: string): string | undefined;
  getBrowserEpoch?(): number;
  getActiveTabId?(): string;
  getAutomationTabId?(): string | null;
  setAutomationTabId?(tabId?: string): void;
  noteAgentTabActivity?(tabId?: string): void;
  isTabEphemeral?(tabId?: string): boolean;
  /**
   * `capsuleId` binds the new tab to a workspace capsule at creation time, which is
   * what makes creation atomic. `anchorTabId` is the tab whose window owns the new
   * one: the adapter resolves the host from it, so a child is created in its
   * parent's window instead of whichever window happens to be first.
   */
  createTab?(url?: string, activate?: boolean, options?: { capsuleId?: string; userAgentMode?: BrowserSessionUserAgentMode; ephemeral?: boolean; cookieJar?: string; devicePresetId?: string; mobile?: boolean; anchorTabId?: string; plane?: 'user' | 'agent'; projectId?: string; createdByTerminalId?: string }): string;
  /** The capsule and project/workspace a tab was created in, or undefined when no capsule owns it. */
  resolveTabAffiliation?(tabId: string): { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
  /** A Leader terminal's web authority over its workers' projects: true when `terminalSessionId` is a Leader that owns `tabId` that way. */
  leaderDrivesTab?(terminalSessionId: string, tabId: string): boolean;
  /** The live, user-issued share grant of a tab, if any; consulted only by explicit rebind. */
  getTabShareGrant?(tabId: string): { projectId: string; expiresAt: number; measured?: { projectId?: string; workspaceId?: string } } | undefined;
  resolveTabWorkspace?(tabId?: string, tabUrl?: string): string;
  closeTab?(tabId: string, source?: string): boolean;
  switchTab?(tabId: string, opts?: SwitchTabOptions): boolean;
  /** Typed activation: reports why a switch did not happen. Preferred over the boolean form. */
  trySwitchTab?(tabId: string, opts?: SwitchTabOptions): SwitchTabResult;
  navigate(tabId: string, url: string): Promise<boolean> | boolean;
  /**
   * Navigates and resolves once the requested lifecycle point is reached. A number is the timeout alone
   * (waits for the load); the object form adds `waitUntil` (`commit` | `domcontentloaded` | `load`, default `load`).
   * `admittedLocalFilePath` marks a `file:` document this port already confined to the session's
   * workspace; it is the only way the host will load a local document.
   */
  navigateAndWait?(tabId: string, url: string, wait?: number | { timeoutMs?: number; waitUntil?: NavigationWaitUntil; admittedLocalFilePath?: string }): Promise<boolean>;
  getLastNavigationFailure?(tabId: string): { cause: string; message: string; timedOut: boolean } | undefined;
  getRedirectChain?(tabId: string): string[];
  getTabUrl?(tabId: string): string;
  getSemanticDocumentGeneration?(tabId: string, paneId?: 'desktop' | 'mobile'): number;
  reload(tabId: string, options?: { ownedReloadToken?: string }): Promise<boolean> | boolean;
  reloadAndWait?(tabId: string, timeoutMs?: number, options?: { ownedReloadToken?: string }): Promise<boolean>;
  getDom(selector?: string, tabId?: string, paneId?: 'desktop' | 'mobile'): Promise<string>;
  captureScreenshot(rect?: unknown, tabId?: string, paneId?: 'desktop' | 'mobile', options?: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; maxWidth?: number; saveTo?: string }): Promise<string>;
  captureVerificationScreenshot?(rect?: unknown, tabId?: string, paneId?: 'desktop' | 'mobile', options?: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; timeoutMs?: number; maxBytes?: number; autoJpegAboveDevicePx?: number; skipQuiescence?: boolean }): Promise<VerificationCaptureEnvelope>;
  /** Session-owned tab records, including agent-plane tabs the strip never shows. */
  getSessionTabList?(boundTabId: string): unknown[];
  /** True while the target holds a timed-out in-flight CDP command. */
  isTargetDraining?(tabId: string, paneId?: 'desktop' | 'mobile'): boolean;
  /** Bounded recovery: waits for the CDP queue tail, then performs a bounded reset. */
  drainTarget?(tabId: string, paneId?: 'desktop' | 'mobile', timeoutMs?: number): Promise<{ ok: boolean; drained: boolean; resetPerformed: boolean; elapsedMs: number }>;
  /** Bounded render-surface probe; rejects with NO_RENDER_SURFACE when unmeasurable. */
  readRenderSurface?(tabId?: string, paneId?: 'desktop' | 'mobile', timeoutMs?: number): Promise<RenderSurfaceSnapshot>;
  /** Post-drain geometry restore for a tab a capture moved (CDP is admissible again). */
  reapplyTabGeometry?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, before: { width: number; height: number; scrollX: number; scrollY: number }): Promise<CaptureViewportTransaction>;
  evalJs(expression: string, tabId?: string, paneId?: 'desktop' | 'mobile', userGesture?: boolean, timeoutMs?: number): Promise<unknown>;
  /** Evaluate inside a child frame (cross-origin iframe) selected by URL substring. */
  evalJsInFrame?(expression: string, frame: ChildFrameSelector, tabId?: string, paneId?: 'desktop' | 'mobile', userGesture?: boolean, timeoutMs?: number): Promise<unknown>;
  getDiagnostics?(tabId?: string, level?: number | string): { console: unknown[]; failures: unknown[] };
  runResponsiveCheck?(params?: ResponsiveCheckParams | string): Promise<Record<string, unknown>>;
  agentTrajectory?(params: { steps: Array<Record<string, unknown>>; speed?: 'fast' | 'natural' | 'slow'; smoothScroll?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<Record<string, unknown>>;
  dispatchAgentAction?(action: 'click' | 'type' | 'move' | 'hover' | 'scroll' | 'highlight' | 'clear' | 'trajectory', params: Record<string, unknown>): Promise<{ success: boolean; data?: unknown; reason?: string }>;
  agentMove?(args: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<boolean>;
  agentClick?(params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; trusted?: boolean; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<boolean>;
  agentType?(params: { selector?: string; ref?: string; text: string; secret?: boolean; clear?: boolean; trusted?: boolean; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<boolean>;
  /** The JavaScript dialog the tab shows now (the named pane, else either), if any. */
  getOpenJsDialog?(tabId: string, paneId?: 'desktop' | 'mobile'): JsDialogDescription | undefined;
  /** Answer the tab's open JavaScript dialog; NO_DIALOG_OPEN when it shows none. */
  answerJsDialog?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, accept: boolean): Promise<JsDialogAnswer>;
  agentScroll?(params: { deltaY?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<boolean>;
  agentHover?(params: { selector?: string; ref?: string; x?: number; y?: number; label?: string; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<boolean>;
  agentHighlight?(params: { selector?: string; ref?: string; label?: string; color?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<boolean>;
  agentClear?(tabId?: string, paneId?: 'desktop' | 'mobile'): Promise<boolean>;
  agentSnapshot?(tabId?: string, paneId?: 'desktop' | 'mobile', selector?: string, viewportOnly?: boolean): Promise<string>;
  agentFind?(params: { text?: string; regex?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; maxMatches?: number }): Promise<unknown>;
  sendKeyboardPress?(params: { key: string; modifiers?: string[]; tabId?: string }): Promise<{ success: boolean; key: string; modifiers: string[] }>;
  /** Whether the tab's scrollbars are currently hidden by a viewport call; undefined when the host cannot tell. */
  isScrollbarsHidden?(tabId?: string): boolean | undefined;
  setViewportSize?(options: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number; tabId?: string; reload?: boolean; hideScrollbar?: boolean }): Promise<{ success: boolean; reloaded?: boolean } | boolean> | { success: boolean; reloaded?: boolean } | boolean;
  setDevicePreset?(tabId: string, presetId: string, options?: { reload?: boolean }): boolean;
  getDevicePresets?(): unknown[];
  setZoom?(tabId: string, zoomFactor: number): boolean;
  toggleInspect?(): boolean;
  toggleSplitReview?(tabId: string, enabled?: boolean): boolean;
  isCurrentTarget?(target: BrowserTarget): boolean;
  clearAllAgentWorking?(): void;
  getDocumentGeneration?(tabId?: string): number;
  bumpDocumentGeneration?(tabId?: string): number;
  getMutationRevision?(tabId?: string): number;
  getLastMutationAt?(tabId?: string): number | undefined;
  /** Newest-last short descriptions (`tag#id.class`, at most 8) of the page mutations that moved the tab's mutation revision. */
  getMutationSamples?(tabId?: string): string[];
  bumpMutationRevision?(tabId?: string): number;
  /** Grant single-use ephemeral nonces to the isolated-world tab preload for owned DOM writes. */
  grantOwnedDomWriteTokens?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, tokens: string[], timeoutMs?: number): Promise<boolean>;
  /** Revoke previously granted owned DOM write nonces in the isolated-world tab preload. */
  revokeOwnedDomWriteTokens?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, tokens: string[], timeoutMs?: number): Promise<void>;
  /** Flush any pending debounced DOM mutation in the tab preload and await its FIFO IPC ack. */
  flushDomMutations?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, timeoutMs?: number): Promise<{ flushed: boolean; acked: boolean }>;
  noteVisualActivity?(tabId?: string, at?: number): void;
  uploadFileInput?(params: { refOrSelector: string; filePaths: string[]; workspaceRoot?: string; workspaceRootAuthoritative?: boolean; viaFileChooser?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<{ success: boolean; uploadedCount: number; reason?: string }>;
  dropFiles?(params: { refOrSelector: string; filePaths: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<{ success: boolean; droppedCount: number; reason?: string }>;
  /**
   * Bounded interpolated pointer drag for slider/range controls. A press and
   * release at the destination does not move a slider library: those bind to
   * `pointermove` between the two, so the handle snaps back.
   */
  agentDrag?(params: {
    fromRef?: string;
    fromSelector?: string;
    fromX?: number;
    fromY?: number;
    toRef?: string;
    toSelector?: string;
    toX?: number;
    toY?: number;
    steps?: number;
    force?: boolean;
    tabId?: string;
    paneId?: 'desktop' | 'mobile';
  }): Promise<{ success: boolean; reason?: string; data?: unknown }>;
  /** Apply or release ephemeral third-party tracker isolation on a target. */
  isTrackerIsolationActive?(tabId: string, paneId: 'desktop' | 'mobile'): boolean;
  setTrackerIsolation?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, active: boolean): Promise<{ active: boolean; reason?: string }>;
  executeActionSequence?(params: {
    actions: unknown[];
    tabId?: string;
    paneId?: 'desktop' | 'mobile';
    stopOnError?: boolean;
    stageScreenshotArtifact?: (input: {
      data: Buffer;
      mime: 'image/png' | 'image/jpeg';
      tabId: string;
      paneId: 'desktop' | 'mobile';
    }) => Promise<ArtifactRef | Record<string, unknown> | null | undefined> | ArtifactRef | Record<string, unknown> | null | undefined;
  }): Promise<unknown>;
  /** Puts a checkbox / radio / switch into a state: read, click only if different, read back. */
  setControl?(params: { ref?: string; selector?: string; locator?: unknown; state: boolean; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<{ success: boolean; data?: Record<string, unknown>; reason?: string; code?: string }>;
  /** The tab's recorded network requests (per-tab ring, survives navigation); starts recording on demand. */
  getNetworkLog?(tabId: string, filters?: NetworkLogFilters & { paneId?: 'desktop' | 'mobile' }): Promise<NetworkLogResult>;
  /** The host window's presentation state; undefined when the tab's window is unknown. */
  getHostWindowPresentation?(tabId?: string): HostWindowPresentation | undefined;
  /** Presents a hidden or minimized host window without taking focus. */
  restoreHostWindowUnfocused?(tabId?: string): { restored: boolean; presentation?: HostWindowPresentation };
  inspectStyles?(params: { selector?: string; ref?: string; properties?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<Record<string, unknown>>;
  inspectRegion?(params: { x?: number; y?: number; width?: number; height?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<Record<string, unknown>>;
  inspectFont?(params: { selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<Record<string, unknown>>;
  /** Tab URL plus the tab's partition cookies, for running Lighthouse under that tab's session. */
  getLighthouseTabContext?(tabId: string): Promise<{ url: string; cookies: Array<{ name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; session?: boolean; expirationDate?: number; sameSite?: string }> }>;
  getMatchedStylesForNode?(params: { nodeId?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }): Promise<Record<string, unknown> | null>;
  /** Registry descriptor (traversal path + fingerprint) of a snapshot ref on the tab's current document. */
  resolveSemanticRefDescriptor?(tabId: string, paneId: 'desktop' | 'mobile' | undefined, ref: string): { path: unknown[]; fingerprint?: { tag?: string; id?: string } ; id?: string } | null;
  /** Hold the pane attached and unthrottled (producing frames) while `action` runs. */
  withPaintingSurface?<T>(tabId: string, paneId: 'desktop' | 'mobile' | undefined, action: () => Promise<T>, options?: { forcePaintingHost?: boolean }): Promise<T>;
  /** Refuse page-initiated navigation until released; release reports where the page tried to go. */
  holdPageNavigation?(tabId: string, paneId: 'desktop' | 'mobile' | undefined): { release(): string[] };
  /** Apply the tab's current preset/viewport (attached when it is a background tab) and wait for it to land. */
  settleTabEmulation?(tabId: string): Promise<void>;
  /** Origin of the storefront the tab's project is built against (capsule brief); undefined when unknown or ambiguous. */
  getProjectStorefrontOrigin?(scope: { projectId?: string; workspaceId?: string; boundTabId?: string }): string | undefined;
  getNetworkTracker?(): {
    isAttached: (tabId: string, paneId?: string) => boolean;
    ensureAttached?: (tabId: string, paneId?: string) => Promise<void>;
    awaitQuiescence: (tabId: string, paneId?: string, options?: NetworkTrackerOptions, signal?: AbortSignal) => Promise<{ settled: boolean; durationMs: number; timedOut: boolean }>;
    getInflightSnapshot?: (tabId: string, paneId?: string) => Array<{ type: string; url: string; ageMs: number }>;
  };
  wait?(params: BrowserWaitParams, signal?: AbortSignal): Promise<BrowserWaitResult>;
  observe?(params: BrowserObserveParams): Promise<BrowserObserveResult>;
  getTabDebugger?(tabId: string): CdpDebuggerInterface | undefined;
}

export interface BrowserObserveParams {
  components?: Array<'dom' | 'screenshot' | 'snapshot' | 'diagnostics'>;
  selector?: string;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
}

export interface BrowserObserveResult {
  target: {
    tabId: string;
    paneId: 'desktop' | 'mobile';
    browserEpoch: number;
    documentGeneration: number;
    mutationRevision: number;
    documentUrl?: string;
  };
  components: {
    dom?: ArtifactRef | string;
    screenshot?: ArtifactRef | string;
    snapshot?: string;
    diagnostics?: { console: unknown[]; failures: unknown[] };
  };
  metadata: {
    timestamps: {
      start: number;
      end: number;
      perComponent: Record<string, { start: number; end: number }>;
    };
    driftMs: number;
    sequence: number[];
  };
}

export type BrowserWaitCondition =
  | 'selector'
  | 'url'
  | 'navigation'
  | 'dom-stable'
  | 'network'
  | 'actionability'
  | 'generation'
  | 'ref'
  | 'document_loaded'
  | 'url_match'
  | 'network_idle'
  | 'dom_stable'
  | 'images-settled'
  | 'timeout';

export interface BrowserWaitParams {
  condition: BrowserWaitCondition;
  type?: BrowserWaitCondition;
  selector?: string;
  ref?: string;
  urlPattern?: string;
  url?: string;
  minGeneration?: number;
  state?: 'attached' | 'visible' | 'actionable' | 'detached' | 'hidden';
  timeoutMs?: number;
  idleWindowMs?: number;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
}

function matchesUrlPattern(currentUrl: string, pattern: string): boolean {
  if (!pattern || pattern === '*') return true;
  if (currentUrl === pattern) return true;
  if (currentUrl.includes(pattern)) return true;
  try {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const rx = new RegExp(`^${escaped}$`, 'i');
    if (rx.test(currentUrl)) return true;
  } catch {}
  return false;
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw (signal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    reject(signal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return promise;
}

/**
 * Agent-facing tab rows drop inline `data:` favicons: they are pixels, not tab facts, and a
 * full strip of them pushed `tabs.list all:true` past MCP output ceilings. Remote favicon
 * URLs stay; the renderer keeps reading the untouched host rows.
 */
function withoutInlineFavicon<T extends { favicon?: unknown }>(row: T): T {
  if (typeof row.favicon === 'string' && row.favicon.startsWith('data:')) {
    const { favicon: _inlineFavicon, ...rest } = row;
    return rest as T;
  }
  return row;
}

/**
 * Response shaping for before/after style probes. The custom-property map is inherited from
 * :root and is normally identical on both sides, so it is reported once (on `beforeStyles`) and
 * the after side carries only the properties that changed. Evaluation keeps the full objects.
 */
export function compactStylePairForResponse(
  beforeStyles: Record<string, unknown>,
  afterStyles: Record<string, unknown>
): { beforeStyles: Record<string, unknown>; afterStyles: Record<string, unknown> } {
  const beforeVars = beforeStyles?.cssVariables;
  const afterVars = afterStyles?.cssVariables;
  if (!beforeVars || !afterVars || typeof beforeVars !== 'object' || typeof afterVars !== 'object') {
    return { beforeStyles, afterStyles };
  }
  const b = beforeVars as Record<string, unknown>;
  const a = afterVars as Record<string, unknown>;
  const cssVariablesDelta: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (b[key] !== a[key]) cssVariablesDelta[key] = key in a ? a[key] : null;
  }
  const { cssVariables: _unchangedCopy, ...afterRest } = afterStyles;
  return { beforeStyles, afterStyles: { ...afterRest, cssVariablesDelta } };
}

/** A snapshot ref's registry descriptor, reduced to what a page script needs to find it. */
export type RefLocator = { path: unknown[]; tag: string | null; id: string | null } | null;

/**
 * Page-script expression that evaluates to the element a snapshot ref or selector names.
 * anti.inspect.snapshot keeps refs in the semantic-ref registry, never on the DOM, so the
 * registry's traversal path is walked first (dom child index, shadow root, same-origin iframe)
 * and a tag mismatch is refused because the path is positional. Without a registry descriptor
 * a legacy `data-antifan-ref` stamp is tried (only for a well-formed @eN token, so the ref is
 * never spliced into a selector), then the selector.
 */
export function buildRefLookupExpression(locator: RefLocator, ref: string | undefined, selector: string | undefined): string {
  return `(function () {
    var loc = ${JSON.stringify(locator)};
    var ref = ${JSON.stringify(ref || '')};
    var sel = ${JSON.stringify(selector || '')};
    var el = null;
    if (loc) {
      var cur = document;
      var steps = Array.isArray(loc.path) ? loc.path : [];
      for (var i = 0; i < steps.length && cur; i++) {
        var step = steps[i];
        if (!step || typeof step !== 'object') { cur = null; break; }
        if (step.kind === 'dom') cur = (cur.children && cur.children[step.index]) || (step.id && cur.getElementById ? cur.getElementById(step.id) : null);
        else if (step.kind === 'shadow') cur = cur.shadowRoot || null;
        else if (step.kind === 'iframe') { try { cur = cur.contentDocument || null; } catch (e) { cur = null; } }
        else cur = null;
      }
      if (cur && cur.nodeType === 1) el = cur;
      if (!el && loc.id) el = document.getElementById(loc.id);
      if (el && loc.tag && el.tagName.toLowerCase() !== String(loc.tag).toLowerCase()) el = null;
    } else if (/^@?e\\d+$/.test(ref)) {
      el = document.querySelector('[data-antifan-ref="' + (ref.charAt(0) === '@' ? ref : '@' + ref) + '"]');
    }
    if (!el && sel) { try { el = document.querySelector(sel); } catch (e) {} }
    return el;
  })()`;
}

/** Largest local asset await_cdn_sync hashes and compares. */
const AWAIT_CDN_SYNC_MAX_ASSET_BYTES = 5 * 1024 * 1024;

/**
 * One batch_matrix route's verdict from its sweep: false on page overflow or a critical layout
 * finding at any measured width; null when a width was not measured (emulation not applied, no
 * overflow reading, or the integrity scan did not run) and nothing failed; true otherwise.
 */
export function batchRouteVerdict(
  breakpoints: Record<string, Record<string, unknown>>,
  expectedWidths: number
): { passed: boolean | null; unmeasured: string[] } {
  const unmeasured: string[] = [];
  let failed = false;
  const entries = Object.entries(breakpoints);
  for (const [key, bp] of entries) {
    if (!bp || typeof bp !== 'object') { unmeasured.push(key); continue; }
    const overflow = bp.hasHorizontalOverflow;
    if (bp.emulationApplied === false || typeof overflow !== 'boolean') unmeasured.push(key);
    else if (overflow) failed = true;
    const integrity = bp.integrity && typeof bp.integrity === 'object'
      ? (bp.integrity as { measured?: boolean; findings?: Array<{ severity?: string }> })
      : undefined;
    if (!integrity || integrity.measured === false) {
      if (!unmeasured.includes(key)) unmeasured.push(key);
    } else if (Array.isArray(integrity.findings) && integrity.findings.some((f) => f && f.severity === 'critical')) {
      failed = true;
    }
  }
  if (entries.length < expectedWidths) unmeasured.push(`${expectedWidths - entries.length} width(s) missing from the sweep`);
  return { passed: failed ? false : unmeasured.length ? null : true, unmeasured };
}

/** A caller `viewports` list is validated against the same rules the host sweep applies, so a bad one is refused before any tab is touched. */
function assertSweepViewports(viewports: unknown): void {
  try {
    viewportsToBreakpoints(viewports);
  } catch (err) {
    throw new CapabilityError('INVALID_ARGUMENT', err instanceof Error ? err.message : String(err));
  }
}

const CDN_EXPECTATION_MAX_ENTRIES = 20;
const CDN_EXPECTATION_MAX_CHARS = 512;

const NON_ASSET_THEME_ROOTS = new Set([
  'layout',
  'layouts',
  'sections',
  'snippets',
  'templates',
  'config',
  'configs',
  'locales',
]);

function stripAssetQueryAndHash(raw: string): string {
  const hashIdx = raw.indexOf('#');
  const noHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const queryIdx = noHash.indexOf('?');
  return queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash;
}

function isWindowsDriveOrUncPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

function normalizeAbsoluteToRelative(absPath: string, workspaceRoot: string): string | null {
  const realRoot = path.resolve(workspaceRoot);
  const resolvedAbs = path.resolve(absPath);
  const rel = path.relative(realRoot, resolvedAbs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/').replace(/^\/+/, '');
}

export interface NormalizedCdnSyncAsset {
  relPath: string;
  relCandidates: string[];
  isLiquidSource: boolean;
  isSapoScssSource: boolean;
  fileName: string;
  fromUrl: boolean;
}

const SAPO_ASSET_HOST_RE = /(?:^|\.)(?:bizweb\.dktcdn\.net|mysapo\.net|sapoapps\.vn|sapo\.vn)$/i;
const SAPO_WORKSPACE_FILE_MARKERS: readonly string[] = [
  'layouts/theme.bwt',
  'layout/theme.bwt',
  'configs/settings_schema.json',
  'configs/settings_data.json',
  'configs/settings.html',
];

function isSapoAssetUrl(rawInput: string): boolean {
  const trimmed = rawInput.trim();
  if (!/^https?:\/\//i.test(trimmed) && !/^\/\//.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    return SAPO_ASSET_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

export async function isSapoWorkspaceDir(workspaceRoot?: string): Promise<boolean> {
  const root = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (!root) return false;
  const resolved = path.resolve(root);
  for (const marker of SAPO_WORKSPACE_FILE_MARKERS) {
    try {
      const st = await fs.stat(path.join(resolved, ...marker.split('/')));
      if (st.isFile()) return true;
    } catch {}
  }
  try {
    const hasPluralLayouts = (await fs.stat(path.join(resolved, 'layouts'))).isDirectory();
    if (hasPluralLayouts) {
      try {
        const hasFlatLiquid = (await fs.stat(path.join(resolved, 'layout', 'theme.liquid'))).isFile();
        if (!hasFlatLiquid) return true;
      } catch {
        return true;
      }
    }
  } catch {}
  return false;
}

function classifyCompiledCdnAsset(
  relPath: string,
  isSapo: boolean
): { isLiquidSource: boolean; isSapoScssSource: boolean; fileName: string } {
  const isScssBwt = /\.scss\.bwt$/i.test(relPath);
  const isScssLiquid = /\.scss\.liquid$/i.test(relPath);
  const isPlainScss = /\.scss$/i.test(relPath);
  if (isScssBwt || (isSapo && (isPlainScss || isScssLiquid))) {
    const stripped = relPath.replace(/\.(?:liquid|bwt)$/i, '');
    return {
      isLiquidSource: isScssLiquid,
      isSapoScssSource: true,
      fileName: `${path.posix.basename(stripped)}.css`,
    };
  }
  const isLiquidSource = /\.liquid$/i.test(relPath);
  const fileName = path.posix.basename(isLiquidSource ? relPath.replace(/\.liquid$/i, '') : relPath);
  return { isLiquidSource, isSapoScssSource: false, fileName };
}

/**
 * Normalize unambiguous await_cdn_sync assetPath inputs (theme-relative path, bare filename,
 * ./assets/..., /assets/..., query/hash-suffixed path, full/protocol-relative CDN URL, or
 * absolute/file:// path inside workspaceRoot) into a theme-relative POSIX path.
 * Refuses ambiguous/invalid inputs with actionable examples without leaking workspaceRoot.
 */
export function normalizeCdnSyncAssetInput(
  rawInput: string,
  workspaceRoot?: string,
  options?: { isSapo?: boolean }
): NormalizedCdnSyncAsset {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
  const isSapo = options?.isSapo === true || isSapoAssetUrl(trimmed);
  if (!trimmed) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      'assetPath is required. Pass a theme-relative path (e.g. "assets/theme.css"), filename (e.g. "theme.css"), or CDN asset URL (e.g. "https://cdn.example.com/.../theme.css").'
    );
  }

  // 1. Full HTTP(S) or protocol-relative CDN URL
  if (/^https?:\/\//i.test(trimmed) || /^\/\//.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    } catch {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Invalid asset URL '${rawInput}'. Pass a valid CDN asset URL (e.g. "https://cdn.example.com/.../theme.css") or a theme-relative assetPath (e.g. "assets/theme.css").`
      );
    }
    let decodedPathname = parsed.pathname;
    try {
      decodedPathname = decodeURIComponent(parsed.pathname);
    } catch {}
    if (!decodedPathname || decodedPathname.endsWith('/')) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Invalid asset URL '${rawInput}': URL does not end with an asset filename. Pass a URL to a CSS/JS file (e.g. "https://cdn.example.com/.../theme.css") or a theme-relative assetPath (e.g. "assets/theme.css").`
      );
    }
    const assetsMatch = decodedPathname.match(/\/assets\/(.+)$/i);
    let relPath: string;
    if (assetsMatch && assetsMatch[1]) {
      const sub = assetsMatch[1].replace(/^\/+/, '').replace(/\/+$/, '');
      const normalizedSub = path.posix.normalize(sub);
      if (!normalizedSub || normalizedSub === '.' || normalizedSub === '..' || normalizedSub.startsWith('../') || !path.posix.basename(normalizedSub).includes('.')) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `Invalid asset URL '${rawInput}': expected a static asset path under /assets/ (e.g. "assets/theme.css").`
        );
      }
      relPath = `assets/${normalizedSub}`;
    } else {
      const base = path.posix.basename(decodedPathname);
      if (!base || base === '.' || base === '..' || !base.includes('.')) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `Invalid asset URL '${rawInput}': expected a URL pointing to a static asset file (e.g. "https://cdn.example.com/.../theme.css") or a theme-relative assetPath (e.g. "assets/theme.css").`
        );
      }
      relPath = `assets/${base}`;
    }
    const classified = classifyCompiledCdnAsset(relPath, isSapo);
    return { relPath, relCandidates: [relPath], ...classified, fromUrl: true };
  }

  // 2. file:// URL or filesystem absolute path
  let absCandidate: string | null = null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      absCandidate = stripAssetQueryAndHash(fileURLToPath(trimmed));
    } catch {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Invalid file URL '${rawInput}'. Pass a theme-relative assetPath (e.g. "assets/theme.css" or "theme.css").`
      );
    }
  } else if (isWindowsDriveOrUncPath(trimmed)) {
    absCandidate = stripAssetQueryAndHash(trimmed);
  } else if (trimmed.startsWith('/')) {
    const cleanSlash = stripAssetQueryAndHash(trimmed);
    const withinWorkspace = workspaceRoot && workspaceRoot.trim()
      ? normalizeAbsoluteToRelative(cleanSlash, workspaceRoot)
      : null;
    if (withinWorkspace !== null) {
      absCandidate = cleanSlash;
    } else if (!/^\/assets\//i.test(cleanSlash) && cleanSlash.split('/').filter(Boolean).length > 1) {
      // Looks like a POSIX absolute path outside the workspace (e.g. /tmp/other/assets/theme.css)
      absCandidate = cleanSlash;
    }
  }

  let relPath: string;
  if (absCandidate !== null) {
    if (workspaceRoot && workspaceRoot.trim()) {
      const rel = normalizeAbsoluteToRelative(absCandidate, workspaceRoot);
      if (rel === null) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `assetPath '${rawInput}' resolves outside the bound workspace. Pass a path relative to the theme root (e.g. "assets/theme.css" or "theme.css"), or pass workspaceRoot / themeRoot inside the bound workspace.`
        );
      }
      relPath = rel;
    } else {
      const posixAbs = absCandidate.replace(/\\/g, '/');
      if (/\.(?:liquid|scss\.bwt)$/i.test(posixAbs)) {
        const m = posixAbs.match(/\/assets\/(.+)$/i);
        const sub = m?.[1] ? path.posix.normalize(m[1]) : '';
        if (!sub || sub === '.' || sub === '..' || sub.startsWith('../')) {
          throw new CapabilityError(
            'INVALID_ARGUMENT',
            `Absolute path '${rawInput}' cannot be resolved without a workspace root. Pass a theme-relative assetPath (e.g. "assets/theme.css.liquid") or pass workspaceRoot / themeRoot.`
          );
        }
        relPath = `assets/${sub}`;
      } else {
        // Defer to WORKSPACE_UNBOUND check in awaitCdnSync when no workspace is bound.
        relPath = posixAbs.replace(/^\/+/, '');
      }
    }
  } else {
    const cleaned = stripAssetQueryAndHash(trimmed).replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
    const normalized = path.posix.normalize(cleaned);
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `assetPath '${rawInput}' resolves outside the bound workspace. Pass a theme-relative assetPath (e.g. "assets/theme.css" or "theme.css").`
      );
    }
    relPath = normalized;
  }

  const firstSeg = (relPath.split('/')[0] || '').toLowerCase();
  if (NON_ASSET_THEME_ROOTS.has(firstSeg)) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `'${rawInput}' is a theme template/config file under ${firstSeg}/, not a CDN static asset. anti.theme.await_cdn_sync only polls stylesheet/script assets under assets/ (e.g. { assetPath: "assets/theme.css" } or { assetPath: "assets/theme.css.liquid", expectContains: [".my-class"] }).`
    );
  }

  const classified = classifyCompiledCdnAsset(relPath, isSapo);
  const relCandidates = relPath.startsWith('assets/') ? [relPath] : [`assets/${relPath}`, relPath];
  return { relPath, relCandidates, ...classified, fromUrl: false };
}

function normalizeCdnExpectations(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `${name} must be an array of strings, got a single string. Wrap it in an array, e.g. ${name}: [${JSON.stringify(value)}]`
    );
  }
  if (!Array.isArray(value) || value.length > CDN_EXPECTATION_MAX_ENTRIES) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `${name} must be an array of at most ${CDN_EXPECTATION_MAX_ENTRIES} non-empty strings (e.g. ${name}: [".my-class"])`
    );
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > CDN_EXPECTATION_MAX_CHARS) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `${name}[${index}] must be a non-empty string of at most ${CDN_EXPECTATION_MAX_CHARS} characters (e.g. ${name}: [".my-class"])`
      );
    }
    return entry;
  });
}

/** Wall-clock share of one batch_matrix call a sweep may spend; the capability policy timeout sits above it. */
export const BATCH_MATRIX_BUDGET_MS = 180_000;
const BATCH_CELL_COST_MS = 2_500;
const BATCH_ROUTE_NAV_COST_MS = 5_000;
/** A width whose emulation did not land is measured again this many times before its cell reads unmeasured. */
const BATCH_EMULATION_RETRIES = 2;

/**
 * How many whole routes one batch_matrix call can sweep inside its budget: a route costs one
 * navigation plus one sweep cell per width. Never fewer than one, so a single route always runs.
 */
export function batchRoutesWithinBudget(routeCount: number, widthCount: number, budgetMs: number): number {
  const perRoute = BATCH_ROUTE_NAV_COST_MS + Math.max(1, widthCount) * BATCH_CELL_COST_MS;
  return Math.min(routeCount, Math.max(1, Math.floor(budgetMs / perRoute)));
}

function buildActionabilityCheckScript(selector?: string, ref?: string, locator: RefLocator = null): string {
  return `(() => {
    try {
      const el = ${buildRefLookupExpression(locator, ref, selector)};
      if (!el || !el.isConnected) return { actionable: false, reason: 'NOT_CONNECTED' };

      const style = window.getComputedStyle ? window.getComputedStyle(el) : el.style || {};
      let visible = !(style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0);
      if (!visible && el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) {
        let label = el.closest ? el.closest('label') : null;
        if (!label && el.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
          try { label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); } catch {}
        }
        if (label && label.isConnected) {
          const lStyle = window.getComputedStyle ? window.getComputedStyle(label) : label.style || {};
          if (lStyle.display !== 'none' && lStyle.visibility !== 'hidden' && parseFloat(lStyle.opacity || '1') > 0) {
            visible = true;
          }
        }
      }
      if (!visible) return { actionable: false, reason: 'NOT_VISIBLE' };

      const disabled = el.disabled === true || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true');
      if (disabled) return { actionable: false, reason: 'DISABLED' };

      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { actionable: false, reason: 'ZERO_SIZE' };

      if (typeof el.getAnimations === 'function') {
        const anims = el.getAnimations({ subtree: false });
        for (let i = 0; i < anims.length; i++) {
          const a = anims[i];
          if (a && a.playState === 'running') {
            const timing = a.effect && typeof a.effect.getComputedTiming === 'function' ? a.effect.getComputedTiming() : null;
            if (timing && (timing.iterations === Infinity || timing.duration === Infinity)) {
              // Infinite loop like spinner/pulse - allow
            } else {
              return { actionable: false, reason: 'ANIMATING' };
            }
          }
        }
      }

      return {
        actionable: true,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      };
    } catch (e) {
      return { actionable: false, reason: String(e) };
    }
  })()`;
}

export interface BrowserWaitResult {
  satisfied: boolean;
  condition: string;
  durationMs: number;
  details?: Record<string, unknown>;
  /** Set when the wait ended on the deadline (only reported for a clamped request; see `clamped`). */
  timedOut?: boolean;
  /** The caller asked for longer than the wait ceiling and the wait was cut at the ceiling. */
  clamped?: boolean;
  requestedTimeoutMs?: number;
  maxTimeoutMs?: number;
  message?: string;
}

export interface BrowserArtifactStageInput {
  kind: ArtifactRef['kind'];
  mime: string;
  data: string | Buffer;
  runId: string;
  attemptId: string;
  projectId: string;
  workspaceId: string;
  maxBytes?: number;
  leaseToken?: string;
  overflowMode?: 'truncate' | 'reject';
}

export interface BrowserArtifactSink {
  stage(input: BrowserArtifactStageInput): Promise<ArtifactRef> | ArtifactRef;
  /** Preferred when implemented: stages without blocking the main thread on large buffers. */
  stageAsync?(input: BrowserArtifactStageInput): Promise<ArtifactRef>;
  readBytesById?(artifactId: string, context?: { runId?: string; attemptId?: string; projectId?: string; workspaceId?: string }): { ref: ArtifactRef; data: Buffer };
}

export interface ViewportLockOptions {
  tabId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Refuse any new work while an application attempt (a quit) holds all admission closed.
 *
 * Every seam that admits work calls this before it registers anything, including work
 * that names no page: during a quit attempt the services the work would rely on are on
 * their way out, so a bindless management call is refused too. Fail-closed in both
 * directions — an unreadable admission state refuses instead of admitting, and the
 * refusal is the existing `RUNTIME_DRAINING` failure, which the caller retries once the
 * quit finishes or is refused. No-op when no admission is injected.
 */
export function assertApplicationAdmitsWork(admission: PageCloseAdmission | undefined, surface: string): void {
  if (!admission) return;
  let reserved: boolean;
  try {
    reserved = Boolean(admission.isApplicationAdmissionReserved());
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new CapabilityError(
      'RUNTIME_DRAINING',
      `${surface} refused: the application admission state could not be read (${cause}); no new work is admitted while it is unknown. Retry shortly.`,
      { applicationAdmissionUnreadable: true }
    );
  }
  if (!reserved) return;
  throw new CapabilityError(
    'RUNTIME_DRAINING',
    `${surface} refused: the application is quitting and admits no new work. Retry once the quit finishes or is refused.`,
    { applicationQuitting: true }
  );
}

/**
 * Refuse tab-scoped work whose page has its close reserved (see `PageCloseAdmission`).
 *
 * A reserved page is mid-unload: work admitted onto it races the destroy and its
 * result can never be delivered. The refusal is the existing `TARGET_STALE` failure —
 * final, with no retry-into-success — and an unreadable reservation is treated the
 * same way rather than as permission, because the page may be closing. The broader
 * application gate runs first (a quit refuses every page), and the whole check is a
 * no-op when no admission is injected, which keeps the previous behaviour.
 */
export function assertPageAdmitsWork(
  admission: PageCloseAdmission | undefined,
  tabId: string,
  surface: string
): void {
  if (!admission) return;
  assertApplicationAdmitsWork(admission, surface);
  let reserved: boolean;
  try {
    reserved = Boolean(admission.isPageReserved(tabId));
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new CapabilityError(
      'TARGET_STALE',
      `${surface} refused on tab '${tabId}': the close reservation could not be read (${cause}). Retry, or rebind to a live tab.`,
      staleDetails('closing', { tabId, closeReservationUnreadable: true })
    );
  }
  if (!reserved) return;
  throw new CapabilityError(
    'TARGET_STALE',
    `${surface} refused on tab '${tabId}': the page is reserved for close and admits no new work. Retry after the close, or rebind to a live tab.`,
    staleDetails('closing', { tabId, reservedForClose: true })
  );
}

/**
 * Bind a close-admission release to a once-only guard.
 *
 * The operation is registered once but its release runs from a `finally`, which must
 * never be the reason an operation reports the wrong outcome: a second release is a
 * no-op, and a throwing release is logged rather than allowed to replace the result
 * (or the failure) the operation actually produced.
 */
export function onceCloseAdmissionRelease(release: (() => void) | undefined): () => void {
  if (!release) return () => {};
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      release();
    } catch (err) {
      console.warn('[close-admission] release failed:', err);
    }
  };
}

/**
 * Admit one operation that works on a single page, from a seam that is not one of the
 * port's pools: the viewport gate (agent actions, sequences, traces) and the port's own
 * direct page work.
 *
 * The gate runs first — application admission, then the page reservation — and only then
 * does the operation register itself, attributed to the page it will reach. Both halves
 * matter: without the check, work is admitted against services a quit is tearing down or
 * onto a page inside its reservation window; without the registration, a close measuring
 * that page counts nothing and destroys it under the operation. `tabId` is optional
 * because a bindless operation (one that only reaches the host) still has to pass the
 * application gate, which is the evidence it can honestly support.
 *
 * The returned release is idempotent, so a `finally` that also runs on the refusal path
 * cannot double-count. A refusal throws before anything is registered, so it has no
 * counter to clear.
 */
export function admitPageOperation(
  admission: PageCloseAdmission | undefined,
  tabId: string | undefined,
  surface: string
): () => void {
  if (tabId) assertPageAdmitsWork(admission, tabId, surface);
  else assertApplicationAdmitsWork(admission, surface);
  return onceCloseAdmissionRelease(admission?.beginAdmittedOperation(tabId));
}

export type PassiveExecutionTier = 'default' | 'lightweight';

/** A caller parked until a slot frees; `grant` runs with the slot already counted. */
interface PoolWaiter {
  tabId: string;
  tier: PassiveExecutionTier;
  grant: () => void;
  refuse: (err: Error) => void;
}

export interface PassiveExecutionPoolOptions {
  /** How long a caller over the per-tab/global cap waits for a slot; 0 refuses at once. */
  queueTimeoutMs?: number;
  /** Callers parked at once across all tabs; the next one is refused. */
  maxQueued?: number;
  /** Maximum concurrent default-tier operations per tab (default 4). */
  maxPerTab?: number;
  /** Maximum concurrent lightweight read-only operations per tab (default 8). */
  maxLightweightPerTab?: number;
}

export class PassiveExecutionPool {
  private tabActiveCounts = new Map<string, number>();
  private globalActiveCount = 0;
  private readonly MAX_PER_TAB: number;
  private readonly MAX_LIGHTWEIGHT_PER_TAB: number;
  private readonly MAX_GLOBAL = 16;
  private readonly queueTimeoutMs: number;
  private readonly maxQueued: number;
  private readonly waiters: PoolWaiter[] = [];
  private closeAdmission?: PageCloseAdmission;
  /**
   * The slots the current async call chain holds. A nested `execute` on a tab the
   * chain already holds (screenshot -> media freeze -> freezeMedia) runs inside the
   * caller's slot: counting it again let four parallel captures fill every slot and
   * then refuse their own freeze/unfreeze with CAPABILITY_OVERLOADED.
   */
  private readonly heldSlots = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();

  /**
   * A burst over the cap parks briefly instead of failing: eight parallel
   * captures on one tab used to lose four to CAPABILITY_OVERLOADED although each
   * slot frees within a second. Sustained overload still refuses, by timeout or
   * by a full queue.
   */
  constructor(options: PassiveExecutionPoolOptions = {}) {
    this.queueTimeoutMs = Math.max(0, options.queueTimeoutMs ?? 5_000);
    this.maxQueued = Math.max(0, options.maxQueued ?? 8);
    this.MAX_PER_TAB = Math.max(1, options.maxPerTab ?? 4);
    this.MAX_LIGHTWEIGHT_PER_TAB = Math.max(this.MAX_PER_TAB, options.maxLightweightPerTab ?? 8);
  }

  /** Injects the close-admission seam (see `PageCloseAdmission`); absent = previous behaviour. */
  setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
  }

  async execute<T>(
    tabId: string,
    action: () => Promise<T>,
    options?: { tier?: PassiveExecutionTier }
  ): Promise<T> {
    // `active` goes false when the holder settles, so work the holder spawned and
    // left running cannot keep riding a slot it no longer owns.
    if (this.heldSlots.getStore()?.get(tabId)?.active === true) {
      return action();
    }

    const tier: PassiveExecutionTier = options?.tier ?? 'default';

    // Close admission runs before the counters move, so a refusal (thrown by the gate)
    // leaves both the counters and the action untouched, and an admitted operation is
    // registered before it is counted — a close measuring this pool sees real work
    // rather than a guess.
    assertPageAdmitsWork(this.closeAdmission, tabId, 'Background operation');
    if (!this.tryTakeSlot(tabId, tier)) {
      await this.waitForSlot(tabId, tier);
      // The page may have started closing while this caller was parked.
      try {
        assertPageAdmitsWork(this.closeAdmission, tabId, 'Background operation');
      } catch (err) {
        this.releaseSlot(tabId);
        throw err;
      }
    }
    const releaseAdmission = onceCloseAdmissionRelease(this.closeAdmission?.beginAdmittedOperation());

    const slot = { active: true };
    const held = new Map(this.heldSlots.getStore() ?? []);
    held.set(tabId, slot);
    try {
      return await this.heldSlots.run(held, action);
    } finally {
      slot.active = false;
      releaseAdmission();
      this.releaseSlot(tabId);
    }
  }

  private hasCapacity(tabId: string, tier: PassiveExecutionTier = 'default'): boolean {
    const perTabCap = tier === 'lightweight' ? this.MAX_LIGHTWEIGHT_PER_TAB : this.MAX_PER_TAB;
    return (this.tabActiveCounts.get(tabId) || 0) < perTabCap && this.globalActiveCount < this.MAX_GLOBAL;
  }

  private countSlot(tabId: string): void {
    this.tabActiveCounts.set(tabId, (this.tabActiveCounts.get(tabId) || 0) + 1);
    this.globalActiveCount++;
  }

  /** Takes a slot now unless the cap is reached or an earlier compatible waiter is parked for this tab. */
  private tryTakeSlot(tabId: string, tier: PassiveExecutionTier): boolean {
    const blockedByWaiter = this.waiters.some(
      (w) => w.tabId === tabId && (tier === 'default' || w.tier === 'lightweight')
    );
    if (!this.hasCapacity(tabId, tier) || blockedByWaiter) return false;
    this.countSlot(tabId);
    return true;
  }

  private overloaded(tabId: string): CapabilityError {
    return new CapabilityError('CAPABILITY_OVERLOADED', `Concurrency limit exceeded for background operations on tab ${tabId}`);
  }

  private waitForSlot(tabId: string, tier: PassiveExecutionTier): Promise<void> {
    if (this.queueTimeoutMs === 0 || this.waiters.length >= this.maxQueued) {
      return Promise.reject(this.overloaded(tabId));
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const waiter: PoolWaiter = {
      tabId,
      tier,
      grant: () => { clearTimeout(timer); resolve(); },
      refuse: (err) => { clearTimeout(timer); reject(err); },
    };
    const timer = setTimeout(() => {
      const idx = this.waiters.indexOf(waiter);
      if (idx >= 0) this.waiters.splice(idx, 1);
      reject(this.overloaded(tabId));
    }, this.queueTimeoutMs);
    this.waiters.push(waiter);
    return promise;
  }

  /** Frees a slot and hands freed capacity to parked callers in arrival order. */
  private releaseSlot(tabId: string): void {
    const updated = (this.tabActiveCounts.get(tabId) || 1) - 1;
    if (updated <= 0) this.tabActiveCounts.delete(tabId);
    else this.tabActiveCounts.set(tabId, updated);
    this.globalActiveCount = Math.max(0, this.globalActiveCount - 1);
    for (let i = 0; i < this.waiters.length && this.globalActiveCount < this.MAX_GLOBAL;) {
      const waiter = this.waiters[i]!;
      // A tab's earlier waiter still parked keeps its later compatible ones behind it.
      const earlierBlocking = this.waiters.slice(0, i).some(
        (w) => w.tabId === waiter.tabId && (waiter.tier === 'default' || w.tier === 'lightweight')
      );
      if (this.hasCapacity(waiter.tabId, waiter.tier) && !earlierBlocking) {
        this.waiters.splice(i, 1);
        this.countSlot(waiter.tabId);
        waiter.grant();
      } else {
        i++;
      }
    }
  }

  getActiveTabCount(tabId: string): number {
    return this.tabActiveCounts.get(tabId) || 0;
  }

  getGlobalActiveCount(): number {
    return this.globalActiveCount;
  }

  getQueuedCount(): number {
    return this.waiters.length;
  }

  clear(): void {
    this.tabActiveCounts.clear();
    this.globalActiveCount = 0;
    for (const waiter of this.waiters.splice(0)) waiter.refuse(this.overloaded(waiter.tabId));
  }
}
export class WaitRegistry {
  private tabWaitCounts = new Map<string, number>();
  private globalWaitCount = 0;
  private readonly MAX_PER_TAB = 4;
  private readonly MAX_GLOBAL = 16;
  private readonly DEFAULT_TIMEOUT_MS = 5_000;
  get defaultTimeoutMs(): number {
    return this.DEFAULT_TIMEOUT_MS;
  }
  private readonly MAX_TIMEOUT_MS: number;
  private closeAdmission?: PageCloseAdmission;

  /** `maxTimeoutMs` defaults to the production wait ceiling; a smaller value only shortens deadlines (tests). */
  constructor(options?: { maxTimeoutMs?: number }) {
    this.MAX_TIMEOUT_MS = options?.maxTimeoutMs ?? BROWSER_WAIT_MAX_TIMEOUT_MS;
  }

  /** Longest deadline this registry honours; a longer request is clamped to it. */
  get maxTimeoutMs(): number {
    return this.MAX_TIMEOUT_MS;
  }

  /** Injects the close-admission seam (see `PageCloseAdmission`); absent = previous behaviour. */
  setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
  }

  async execute<T>(
    tabId: string,
    action: (signal: AbortSignal) => Promise<T>,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    const tabCount = this.tabWaitCounts.get(tabId) || 0;
    if (tabCount >= this.MAX_PER_TAB || this.globalWaitCount >= this.MAX_GLOBAL) {
      throw new CapabilityError('CAPABILITY_OVERLOADED', `Wait registry concurrency limit exceeded on tab ${tabId}`);
    }

    // Same admission order as the passive pool: a reserved page refuses the wait before
    // it is counted, and an admitted wait is registered before it starts so a close
    // never has to infer it from a queue length.
    assertPageAdmitsWork(this.closeAdmission, tabId, 'Wait');
    const releaseAdmission = onceCloseAdmissionRelease(this.closeAdmission?.beginAdmittedOperation());

    this.tabWaitCounts.set(tabId, tabCount + 1);
    this.globalWaitCount++;

    const timeoutMs = Math.min(this.MAX_TIMEOUT_MS, Math.max(100, options?.timeoutMs ?? this.DEFAULT_TIMEOUT_MS));
    const controller = new AbortController();
    let timer: NodeJS.Timeout | null = null;
    let onParentAbort: (() => void) | null = null;

    try {
      if (options?.signal?.aborted) {
        throw (options.signal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted before starting'));
      }
      onParentAbort = () => controller.abort(options?.signal?.reason);
      if (options?.signal) {
        options.signal.addEventListener('abort', onParentAbort, { once: true });
      }

      // `details.deadline` tells this deadline apart from the viewport timers that share the code.
      timer = setTimeout(() => {
        controller.abort(new CapabilityError('LEASE_EXPIRED', `Wait execution exceeded ${timeoutMs}ms deadline`, { deadline: 'wait', timeoutMs }));
      }, timeoutMs);

      return await action(controller.signal);
    } finally {
      releaseAdmission();
      if (timer) clearTimeout(timer);
      if (options?.signal && onParentAbort) {
        options.signal.removeEventListener('abort', onParentAbort);
      }
      const updated = (this.tabWaitCounts.get(tabId) || 1) - 1;
      if (updated <= 0) this.tabWaitCounts.delete(tabId);
      else this.tabWaitCounts.set(tabId, updated);
      this.globalWaitCount = Math.max(0, this.globalWaitCount - 1);
    }
  }

  getActiveTabCount(tabId: string): number {
    return this.tabWaitCounts.get(tabId) || 0;
  }

  getGlobalActiveCount(): number {
    return this.globalWaitCount;
  }

  clear(): void {
    this.tabWaitCounts.clear();
    this.globalWaitCount = 0;
  }
}

/**
 * Default admission bound for the viewport gate. This is the INNER bound of the
 * capability policy it admits: every viewport-gated capability registers a
 * 30_000 ms tool-policy budget (`makeBrowserPolicy` default), so a lock that
 * abandons earlier strands an action the policy still considers live — the
 * caller reports "outcome unknown" for a command that was never allowed to
 * finish. The lock therefore defaults to the same budget the policy advertises;
 * it is deliberately not smaller, and the per-step wait clamp inside a sequence
 * (not this bound) is what keeps one wait from starving the rest of a sequence.
 */
export const VIEWPORT_GATE_ADMISSION_BUDGET_MS = 30_000;

interface PoisonRecord {
  reason: string;
  at: number;
  /** Tab the fence covers; absent for a gate-wide fence. */
  tabId?: string;
  /** Tab the abandoned action ran against (what the recovery evidence is read from). */
  actionTabId?: string;
  generationAtPoison?: number;
  abandoned?: Promise<unknown>;
  abandonedSettled: boolean;
}

export class ViewportGate {
  private isLocked = false;
  // Phase 2 (step 9): poison state is scoped by target so an unacknowledged cancel on
  // one tab/session cannot poison unrelated tabs (the over-global cross-session
  // contamination invariant). Tabs listed here are rejected for new acquisitions until
  // their record is lifted on evidence; the global record is the fallback for
  // abstraction-less poisons.
  private poisonedTabs = new Map<string, PoisonRecord>();
  private globalPoison: PoisonRecord | null = null;
  private generationProbe: ((tabId?: string) => number | undefined) | null = null;
  private recoveryHandler: ((tabId: string) => Promise<boolean>) | null = null;
  private readonly recoveries = new Map<string, Promise<boolean>>();
  private preemptionEpoch = 1;
  private activeAbortController: AbortController | null = null;
  private activeTabId: string | null = null;
  private lastPreemptScopeTabId: string | null = null;
  private lastPreemptScoped = false;
  // Epoch of the preemption that actually targeted the active lock. Distinguishes
  // "no preemption" (ordinary lease timeout -> poison only the lock's own tab) from
  // an unscoped human preemption (-> global poison); both leave lastPreemptScoped=false.
  private lastPreemptEpoch = 0;
  private onCancelCallback: ((tabId?: string) => Promise<boolean>) | null = null;
  private closeAdmission?: PageCloseAdmission;
  private queue: Array<{
    tabId?: string;
    epoch: number;
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  public setCancellationHandler(callback: (tabId?: string) => Promise<boolean>): void {
    this.onCancelCallback = callback;
  }

  /**
   * Injects the close-admission seam (see `PageCloseAdmission`). The gate is one of the
   * port's admission paths: every action it holds (agent actions, sequences, traces) runs
   * against a page, so it consults admission before running one and registers it while it
   * runs. Absent = previous behaviour.
   */
  public setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
  }

  public resetPoisonState(tabId?: string): void {
    if (tabId) {
      this.poisonedTabs.delete(tabId);
    } else {
      this.globalPoison = null;
      this.poisonedTabs.clear();
    }
  }

  /** Reads the live document generation of a tab; used as evidence that a poisoned page was replaced. */
  public setGenerationProbe(probe: ((tabId?: string) => number | undefined) | null): void {
    this.generationProbe = probe;
  }

  /**
   * Bounded host recovery for a poisoned tab (drain the CDP queue, then prove the page answers).
   * Resolves true only when the host verified the tab is usable again.
   */
  public setRecoveryHandler(handler: ((tabId: string) => Promise<boolean>) | null): void {
    this.recoveryHandler = handler;
  }

  /**
   * Fences a tab (or, with no tab, the whole gate) after a cancelled action was never
   * acknowledged. The record keeps the evidence needed to lift the fence later: the document
   * generation at poison time and the abandoned action itself. A fence is never lifted
   * without one of those proofs (see `recordRecovered`).
   */
  public poison(reason: string, tabId?: string, abandoned?: Promise<unknown>, actionTabId?: string): void {
    const evidenceTabId = actionTabId ?? tabId;
    let generationAtPoison: number | undefined;
    if (evidenceTabId && this.generationProbe) {
      try {
        const probed = this.generationProbe(evidenceTabId);
        if (typeof probed === 'number') generationAtPoison = probed;
      } catch {
        generationAtPoison = undefined;
      }
    }
    const previous = tabId ? this.poisonedTabs.get(tabId) : this.globalPoison;
    // A fence replacing one whose abandoned action is still running keeps waiting for both.
    let pending: Promise<unknown> | undefined = abandoned;
    if (previous && previous.abandoned && !previous.abandonedSettled) {
      pending = abandoned ? Promise.allSettled([previous.abandoned, abandoned]) : previous.abandoned;
    }
    const record: PoisonRecord = {
      reason,
      at: Date.now(),
      ...(tabId ? { tabId } : {}),
      ...(evidenceTabId ? { actionTabId: evidenceTabId } : {}),
      ...(generationAtPoison !== undefined ? { generationAtPoison } : {}),
      ...(pending ? { abandoned: pending } : {}),
      abandonedSettled: false,
    };
    if (pending) {
      const markSettled = () => { record.abandonedSettled = true; };
      pending.then(markSettled, markSettled);
    }
    if (tabId) {
      this.poisonedTabs.set(tabId, record);
      // Only entries targeting this tab are poisoned; others keep their slot.
      for (let i = this.queue.length - 1; i >= 0; i--) {
        const entry = this.queue[i];
        if (entry && entry.tabId === tabId) {
          this.queue.splice(i, 1);
          clearTimeout(entry.timer);
          entry.reject(this.poisonRefusal(record, reason));
        }
      }
      return;
    }
    this.globalPoison = record;
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!;
      clearTimeout(entry.timer);
      entry.reject(this.poisonRefusal(record, reason));
    }
  }

  private hasPoisonFor(lockTabId?: string): boolean {
    return this.globalPoison !== null || (lockTabId !== undefined && this.poisonedTabs.has(lockTabId));
  }

  private poisonRefusal(record: PoisonRecord, message?: string): CapabilityError {
    const scope = record.tabId ? `tab '${record.tabId}'` : 'the gate';
    return new CapabilityError(
      'TARGET_STALE',
      message ?? `ViewportGate is poisoned for ${scope} since ${new Date(record.at).toISOString()} (${record.reason}); the cancelled action was never acknowledged.`,
      {
        ...(record.tabId ? { tabId: record.tabId } : {}),
        poisonedAt: record.at,
        reason: record.reason,
        canRebind: true,
        cause: 'poisoned',
        recovery: 'anti.browser.reload or anti.browser.rebind_target (either changes the document generation), then retry',
      }
    );
  }

  /** Throws the refusal for the first fence that still holds after its recovery evidence is checked. */
  private async assertNotPoisoned(lockTabId?: string): Promise<void> {
    const global = this.globalPoison;
    if (global && !(await this.recordRecovered(global))) throw this.poisonRefusal(global);
    const scoped = lockTabId !== undefined ? this.poisonedTabs.get(lockTabId) : undefined;
    if (scoped && !(await this.recordRecovered(scoped))) throw this.poisonRefusal(scoped);
  }

  /**
   * Lifts a fence only on evidence that the abandoned action can no longer act:
   * the abandoned action settled, the document generation changed (navigate, reload and
   * rebind all bump it), or the host drained the target and proved the page answers.
   * Anything else keeps the fence.
   */
  private async recordRecovered(record: PoisonRecord): Promise<boolean> {
    const lift = (): boolean => {
      if (record.tabId !== undefined) {
        if (this.poisonedTabs.get(record.tabId) === record) this.poisonedTabs.delete(record.tabId);
      } else if (this.globalPoison === record) {
        this.globalPoison = null;
      }
      return true;
    };
    if (record.abandonedSettled) return lift();
    const evidenceTabId = record.actionTabId;
    if (evidenceTabId && record.generationAtPoison !== undefined && this.generationProbe) {
      let live: number | undefined;
      try {
        live = this.generationProbe(evidenceTabId);
      } catch {
        live = undefined;
      }
      if (typeof live === 'number' && live !== record.generationAtPoison) return lift();
    }
    if (evidenceTabId && this.recoveryHandler && (await this.runRecovery(evidenceTabId))) return lift();
    return false;
  }

  /** At most one recovery runs per tab; concurrent callers share its outcome. */
  private runRecovery(tabId: string): Promise<boolean> {
    const inFlight = this.recoveries.get(tabId);
    if (inFlight) return inFlight;
    const handler = this.recoveryHandler;
    if (!handler) return Promise.resolve(false);
    const run = (async () => {
      try {
        return (await handler(tabId)) === true;
      } catch {
        return false;
      } finally {
        this.recoveries.delete(tabId);
      }
    })();
    this.recoveries.set(tabId, run);
    return run;
  }

  public preemptActiveAgent(reason = 'Physical human user input preempted agent action', tabId?: string): void {
    this.preemptionEpoch++;
    if (this.activeAbortController) {
      if (tabId && this.activeTabId && tabId !== this.activeTabId) {
        return; // User input on a different tab does not preempt this tab's active agent
      }
      // Record the preemption scope so an unacknowledged cancel poisons only that tab
      // (per-target) when the preemption was scoped, or globally when it was a
      // user-intervention without a tab (existing global-drain semantics).
      this.lastPreemptScopeTabId = tabId || null;
      this.lastPreemptScoped = Boolean(tabId);
      this.lastPreemptEpoch = this.preemptionEpoch;
      this.activeAbortController.abort(new CapabilityError('PREEMPTED_BY_USER', reason));
    }
  }
  async withLock<T>(
    action: (signal: AbortSignal) => Promise<T>,
    options: ViewportLockOptions = {}
  ): Promise<T> {
    const lockTabId = options.tabId?.trim() || undefined;
    if (this.hasPoisonFor(lockTabId)) await this.assertNotPoisoned(lockTabId);
    // Close admission, before the caller joins the queue: a page inside its reservation
    // window (or an application that is quitting) admits no new work, so this action has to
    // be refused now rather than after it waited for the lock it would then hold over a
    // page that is being destroyed.
    if (lockTabId) assertPageAdmitsWork(this.closeAdmission, lockTabId, 'Viewport action');
    else assertApplicationAdmitsWork(this.closeAdmission, 'Viewport action');
    const timeoutMs = options.timeoutMs ?? VIEWPORT_GATE_ADMISSION_BUDGET_MS;
    const controller = new AbortController();

    if (options.signal?.aborted) {
      controller.abort(options.signal.reason);
    }

    const onParentAbort = () => controller.abort(options.signal?.reason);
    if (options.signal && !options.signal.aborted) {
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    // 1. Acquire Lock (Queued FIFO)
    const release = await this.acquire(lockTabId, timeoutMs, controller.signal);

    // 2. Recheck poison immediately after acquisition before executing action
    if (this.hasPoisonFor(lockTabId)) {
      try {
        await this.assertNotPoisoned(lockTabId);
      } catch (err) {
        release();
        options.signal?.removeEventListener('abort', onParentAbort);
        throw err;
      }
    }

    // 2a. Close admission again, now that the lock is held: the page may have been reserved
    //     for close while this caller waited, and the action is about to run against it.
    //     The registration that follows is what makes the action visible to a close
    //     measuring this page — a gate holder is real work, not a queue length — and it
    //     happens after the check, with no await in between, so the pair is atomic under
    //     the JS model. A refusal releases the lock before it throws.
    let releaseAdmission: () => void;
    try {
      releaseAdmission = admitPageOperation(this.closeAdmission, lockTabId, 'Viewport action');
    } catch (err) {
      release();
      throw err;
    }

    // 2b. This caller now owns the lock: capture the preemption epoch and clear any
    // scope recorded by an earlier action. Resetting before acquisition would let a
    // queued caller corrupt the active holder's cancellation classification.
    const preemptEpochAtStart = this.preemptionEpoch;
    this.lastPreemptScopeTabId = null;
    this.lastPreemptScoped = false;

    // 3. Assign activeAbortController and activeTabId ONLY AFTER lock is acquired!
    this.activeAbortController = controller;
    this.activeTabId = options.tabId ?? null;

    let executionTimer: NodeJS.Timeout | null = null;
    let cancelHandled = false;
    let actionPromise: Promise<T> | null = null;
    const cancelExecutionHolder: { promise: Promise<unknown> | null } = { promise: null };

    const cancelPromise = new Promise<never>((_, reject) => {
      const triggerCancel = async (err: Error) => {
        if (cancelHandled) return;
        cancelHandled = true;
        // A real preemption during this lock keeps its recorded scope (global when the
        // human input was not tab-attributed). An ordinary lease timeout with no
        // preemption fences only the lock's own tab instead of the whole gate.
        const poisonScope = this.lastPreemptEpoch > preemptEpochAtStart
          ? (this.lastPreemptScoped ? (this.lastPreemptScopeTabId || undefined) : undefined)
          : lockTabId;
        let ack = true;
        if (this.onCancelCallback && this.activeTabId) {
          try {
            ack = await this.onCancelCallback(this.activeTabId);
          } catch {
            ack = false;
          }
        }
        if (!ack) {
          this.poison('ViewportGate poisoned due to unacknowledged action cancellation', poisonScope, actionPromise ?? undefined, lockTabId);
          reject(err);
          return;
        }
        if (actionPromise) {
          let settled = false;
          const waitAction = actionPromise.then(() => { settled = true; }, () => { settled = true; });
          await Promise.race([
            waitAction,
            new Promise((r) => setTimeout(r, 500))
          ]);
          if (!settled) {
            this.poison('ViewportGate poisoned: action failed to settle after cancellation acknowledgement', poisonScope, actionPromise, lockTabId);
          }
        }
        reject(err);
      };

      const startCancel = (err: Error) => {
        cancelExecutionHolder.promise = triggerCancel(err);
      };

      if (controller.signal.aborted) {
        startCancel(controller.signal.reason || new CapabilityError('PREEMPTED_BY_USER', 'Preempted by user'));
      } else {
        controller.signal.addEventListener('abort', () => {
          startCancel(controller.signal.reason || new CapabilityError('PREEMPTED_BY_USER', 'Preempted by user'));
        }, { once: true });
      }

      executionTimer = setTimeout(() => {
        controller.abort(new CapabilityError('LEASE_EXPIRED', `Viewport action execution exceeded ${timeoutMs}ms deadline`));
      }, timeoutMs);
    });

    try {
      actionPromise = action(controller.signal);
      const result = await Promise.race([
        actionPromise,
        cancelPromise
      ]);
      if (controller.signal.aborted) {
        throw (controller.signal.reason || new CapabilityError('PREEMPTED_BY_USER', 'Preempted by user'));
      }
      return result;
    } finally {
      if (cancelExecutionHolder.promise) {
        await cancelExecutionHolder.promise.catch(() => {});
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onParentAbort);
      }
      if (executionTimer) clearTimeout(executionTimer);
      releaseAdmission();
      this.activeAbortController = null;
      this.activeTabId = null;
      this.lastPreemptScoped = false;
      this.lastPreemptScopeTabId = null;
      release();
    }
  }

  private acquire(tabId: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new CapabilityError('TARGET_STALE', 'Viewport action aborted before lock acquisition', staleDetails('closing')));
    }

    if (!this.isLocked) {
      this.isLocked = true;
      let releaseCalled = false;
      const safeRelease = () => {
        if (releaseCalled) return;
        releaseCalled = true;
        this.releaseNext();
      };
      return Promise.resolve(safeRelease);
    }

    return new Promise<() => void>((resolve, reject) => {
      let timer: NodeJS.Timeout;

      const onAbort = () => {
        clearTimeout(timer);
        this.removeFromQueue(entry);
        reject(new CapabilityError('TARGET_STALE', 'Viewport lock acquisition aborted', staleDetails('closing')));
      };

      const onTimeout = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        this.removeFromQueue(entry);
        reject(new CapabilityError('LEASE_EXPIRED', `Viewport lock acquisition timeout after ${timeoutMs}ms`));
      };

      timer = setTimeout(onTimeout, timeoutMs);

      const entry = {
        tabId,
        epoch: this.preemptionEpoch,
        resolve: (releaseFn: () => void) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(releaseFn);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  private releaseNext(): void {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      clearTimeout(next.timer);
      let releaseCalled = false;
      const safeRelease = () => {
        if (releaseCalled) return;
        releaseCalled = true;
        this.releaseNext();
      };
      next.resolve(safeRelease);
    } else {
      this.isLocked = false;
    }
  }


  private removeFromQueue(entry: typeof this.queue[number]): void {
    const index = this.queue.indexOf(entry);
    if (index !== -1) {
      this.queue.splice(index, 1);
    }
  }

  public cleanupTab(tabId: string): void {
    if (this.activeTabId === tabId && this.activeAbortController) {
      this.activeAbortController.abort(new CapabilityError('TARGET_STALE', `Target tab '${tabId}' was closed during active viewport lock`, staleDetails('closing', { tabId })));
    }
    const toCancel = this.queue.filter(item => item.tabId === tabId);
    for (const entry of toCancel) {
      this.removeFromQueue(entry);
      entry.reject(new CapabilityError('TARGET_STALE', `Target tab '${tabId}' was closed while awaiting viewport lock`, staleDetails('closing', { tabId })));
    }
    // Phase 2 (step 9): drop per-target poison so a destroyed tab no longer rejects
    // new acquisitions for the same physical tabId after recreation.
    this.poisonedTabs.delete(tabId);
    this.recoveries.delete(tabId);
  }

  /** Phase 2 (step 9) contract alias: release per-target lock/poison state on tab destruction. */
  public releaseForTab(tabId: string): void {
    this.cleanupTab(tabId);
  }

  public isBusy(): boolean {
    return this.isLocked || this.queue.length > 0 || this.poisonedTabs.size > 0;
  }

  public getQueueLength(): number {
    return this.queue.length;
  }
}
export type InteractionExecutionMode = 'trusted_cdp' | 'programmatic_dom' | 'unknown' | 'none';

/**
 * Resolves verified execution mode from host action result.
 * Derives execution tier from data.executionTier (cdp_trusted -> trusted_cdp, isolated_synthetic -> programmatic_dom).
 * Keeps direct agent* mocks or unconfirmed tiers classified honestly as 'unknown'.
 */
export function resolveInteractionMode(rawRes: unknown, fallbackMode: InteractionExecutionMode = 'unknown'): InteractionExecutionMode {
  if (rawRes && typeof rawRes === 'object' && !Array.isArray(rawRes)) {
    const obj = rawRes as Record<string, unknown>;
    const dataObj = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data) ? (obj.data as Record<string, unknown>) : undefined;
    const tier = obj.executionTier || obj.tier || dataObj?.executionTier || dataObj?.tier;
    if (tier === 'cdp_trusted' || tier === 'trusted_cdp') {
      return 'trusted_cdp';
    }
    if (tier === 'isolated_synthetic' || tier === 'programmatic_dom') {
      return 'programmatic_dom';
    }
  }
  return fallbackMode;
}

/**
 * Strict fail-closed normalizer for agent interaction results.
 * Only boolean true or explicit { [actionKey]: true } is accepted as success.
 * Objects like {}, { [actionKey]: undefined/null/false }, primitives, null, and undefined are fail-closed (false).
 */
export const DEFAULT_STOREFRONT_WIDGETS: readonly string[] = Object.freeze([
  ...PLATFORM_PREVIEW_CHROME_SELECTORS,
  '[id*="haravan-notification"]',
  '#haravan-preview-bar',
  '.shopify-preview-bar',
  '#shopify-preview-bar',
  '#fake-order-popup',
  '[id*="fake-order"]',
  '#notice-cart',
  '[id*="notice-cart"]',
  '.zalo-chat-widget',
  '#fb-root',
  '#subiz',
  '#tawk-bubble-container',
  '[class*="zalo-chat"]',
  '.chat-widget',
  '[class*="chat-widget"]',
  '[id*="chat-widget"]',
  '.hotline-phone_ring',
  '.icon-contact',
  '.contact-box',
  '.phone-ring',
  '.call-mobile',
  '.quick-call-button',
  '.loomline_addthis_contact__icons',
  '.grecaptcha-badge',
  '#toast-container',
  // Auto-placed Ads & Third-party Fixed Banners (prevents >10% height drift)
  'ins.adsbygoogle',
  '.google-auto-placed',
  'iframe[src*="doubleclick"]',
  // Cookie-consent Banners
  '#onetrust-banner-sdk',
  '.cookie-notice',
  '.cookie-banner',
  '.cky-consent-container',
  '.cc-main',
  // FB Messenger Dialogs & Overlays
  'div[class*="fb_dialog"]',
]);

/**
 * Server-side budget partition for the compare transaction. The registered
 * policy timeout is `EXECUTION + CANCELLATION_ACK`: the transport aborts the
 * handler at the execution deadline and awaits owned-resource cleanup inside
 * the reserved grace. The port mirrors the same partition locally so direct
 * callers (no transport signal) are bounded identically.
 */
export const VISUAL_COMPARE_EXECUTION_BUDGET_MS = 150_000;
export const VISUAL_COMPARE_CANCELLATION_ACK_MS = 30_000;
/** Cleanup budget inside the reserved grace (leaves margin for receipt writes). */
export const VISUAL_COMPARE_CLEANUP_BUDGET_MS = 25_000;
/**
 * Whether a measured viewport dimension is the requested one. Chromium rounds a fractional layout
 * size per axis, so 768x1024 measures 769x1026 and 769x1000 measures 771x1002 on a healthy tab.
 * The tolerance is a fixed 2px: above rounding, far below the gap between real device sizes.
 */
export function viewportDimensionMatches(observed: number, requested: number): boolean {
  return Math.abs(observed - requested) <= 2;
}

/** True for the wait registry's own deadline (the `LEASE_EXPIRED` it raises with `details.deadline: 'wait'`). */
function isWaitDeadlineError(err: unknown): boolean {
  return err instanceof CapabilityError && err.code === 'LEASE_EXPIRED' && err.details?.deadline === 'wait';
}

/**
 * Longest observation a single wait may run (`browser.wait`,
 * the `WaitRegistry` cap, and the ceiling any condition — including
 * `images-settled` — may ask for).
 */
export const BROWSER_WAIT_MAX_TIMEOUT_MS = 30_000;
/**
 * Invocation budget the wait capabilities declare in their effect policy. The
 * transport aborts the handler at `policy.timeoutMs - cancellationAckTimeoutMs`
 * (`makeBrowserPolicy` reserves 5s of acknowledgement), so the policy is
 * `MAX + margin + ACK`: a wait asked for the cap is answered by its own timer,
 * never by the transport abort.
 */
export const BROWSER_WAIT_INVOCATION_BUDGET_MS = BROWSER_WAIT_MAX_TIMEOUT_MS + 2_000 + 5_000;
/**
 * Largest caller-declared in-page eval budget. A request above it is refused
 * with the real bound named; the in-page guard — not the invocation being
 * killed mid-eval — produces the typed answer for anything at or below it.
 */
export const BROWSER_EVAL_MAX_TIMEOUT_MS = 29_000;
/**
 * Invocation budget the eval capabilities declare by default through
 * `makeBrowserPolicy`: `MAX + margin + ACK`, so the execution deadline the
 * transport enforces (`timeoutMs - ack`) stays above the largest honored ask.
 */
export const BROWSER_EVAL_INVOCATION_BUDGET_MS = BROWSER_EVAL_MAX_TIMEOUT_MS + 1_000 + 5_000;
/** Hard ceiling for a caller-declared eval budget, independent of policy. */
export const BROWSER_EVAL_TIMEOUT_CEILING_MS = 120_000;
export const FULL_PAGE_CAPTURE_EXECUTION_BUDGET_MS = 70_000;
export const FULL_PAGE_CAPTURE_CANCELLATION_ACK_MS = 20_000;
export const FULL_PAGE_CAPTURE_CLEANUP_BUDGET_MS = 15_000;
/**
 * Bound for proving a viewport write took effect: the tab must measure the
 * requested size within this window, or the write is reported as not applied
 * instead of being returned as success with unverified geometry.
 */
export const VIEWPORT_CONFIRM_BOUND_MS = 3_000;
/** How many counted ids a quota refusal carries — enough to diagnose, bounded. */
const SESSION_TAB_QUOTA_SAMPLE_MAX = 8;
/**
 * Viewport-capture budget. The host command bound must sit inside the policy
 * cancellation grace: a transport cancel that arrives while CDP still admits the
 * command orphans it and drains the target. The number is the innermost layer of
 * the request deadline chain (`src/shared/deadline-chain.ts`), which owns it so
 * this capture bound can never drift out of the chain that composes it.
 */
export const VIEWPORT_CAPTURE_EXECUTION_BUDGET_MS = DEADLINES.cdpCaptureMs;
export const VIEWPORT_CAPTURE_CANCELLATION_ACK_MS = 5_000;
/**
 * Reference capture budget: the materialization walk, the settle barrier and two
 * artifact writes, all inside one response bound.
 */
export const REFERENCE_CAPTURE_EXECUTION_BUDGET_MS = 90_000;
export const REFERENCE_CAPTURE_CANCELLATION_ACK_MS = 20_000;

export function isStrictActionSuccess(rawRes: unknown, actionKey: string): boolean {
  if (rawRes === true) return true;
  if (rawRes && typeof rawRes === 'object' && !Array.isArray(rawRes)) {
    return (rawRes as Record<string, unknown>)[actionKey] === true;
  }
  return false;
}

/** Failure text a host reports for an action that did not execute: `error` first, then `reason`, strings only. */
function actionFailureText(res: unknown): string | undefined {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return undefined;
  const { error, reason } = res as { error?: unknown; reason?: unknown };
  if (typeof error === 'string') return error;
  if (typeof reason === 'string') return reason;
  return undefined;
}

interface VisualCompareParams {
  baselineScreenshotRef?: string;
  baselineRef?: string;
  comparisonTabId?: string;
  tolerance?: number;
  selector?: string;
  clipRect?: { x: number; y: number; width: number; height: number };
  maskSelectors?: string[];
  /** Additive: selectors that MAY match zero elements without failing the compare */
  maskOptionalSelectors?: string[];
  ignoreSelectors?: string[];
  freezeMedia?: boolean;
  isolateTrackers?: boolean;
  normalizeScroll?: boolean;
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  fullPage?: boolean;
  /**
   * Apply the implicit optional mask set (DEFAULT_STOREFRONT_WIDGETS plus the
   * broad `iframe[id]` selector). Default true. Final fidelity runs pass false
   * so generic selectors cannot hide first-party content behind a low pixel diff.
   */
  useDefaultWidgetMasks?: boolean;
  /** Evidence-run artifact lease token; required to stage while the run holds an exclusive lease. */
  leaseToken?: string;
  trackedSelectors?: string[];
  /** Maximum acceptable height delta ratio (0.0 to 1.0) before triggering STRUCTURAL_TRUNCATION_DETECTED. Default is 0.10 (10%). */
  heightTolerance?: number;
  /** When true, bypasses the hard STRUCTURAL_TRUNCATION failure gate and proceeds to section/pixel diff evaluation */
  allowHeightDrift?: boolean;
  maxGeometryDeltaPx?: number;
  maxGeometryDeltaXPx?: number;
  maxGeometryDeltaYPx?: number;
  expectedUrl?: string | null;
  expectedTargetUrl?: string | null;
  expectedBaselineUrl?: string | null;
}

/** Bounded visual-compare capture outcome: either settles with a result or asks for another attempt. */
type VisualCompareAttemptOutcome =
  | { settle: true; result: Record<string, unknown> }
  | { settle: false; resampleCount: number };

/** Per-side CSS geometry sampled inside the strict capture window. */
interface CssMetrics {
  vw: number;
  vh: number;
  dh: number;
  sx: number;
  sy: number;
}

/**
 * Mask-projection geometry for one compare side, in CSS pixels. `documentHeight`
 * is 0 when the document height was never measured; the capture-space builder
 * reads that as unknown and falls back to the x scale, which is the scale a
 * full-page capture rasterizes the document with.
 */
export interface ProjectionViewport {
  width: number;
  height: number;
  documentHeight: number;
}

/**
 * A surfaced measurement, or undefined: this codebase reports an unmeasured
 * value as 0 (a degenerate viewport, a document height that was never read), so
 * only a positive finite number counts as a reading.
 */
function measuredPx(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Resolve one side's projection viewport from measurements that exist for that
 * side — the live `readSideMetrics()` reading, or the capture envelope's measured
 * CSS viewport. A side with neither resolves to null and its masks then fail
 * closed through the mask ledger (MASK_RESOLUTION_FAILED); nothing here invents a
 * size, because a mask placed in a space no surface ever had both reports
 * regressions that are not there and hides the ones that are.
 *
 * `peerViewport` counts as a measurement of the same viewport only when the pair
 * already passed the same-viewport gate — checkCaptureStateCompatibility() for a
 * comparison tab, BaselineAuthority.verifyCaptureCompatibility() for a promoted
 * baseline — so callers pass it only after that gate admitted the pair.
 *
 * The raster dimensions are deliberately not a source: they are device pixels,
 * and the raster-to-CSS scale is exactly the quantity a missing CSS viewport
 * leaves unmeasured.
 */
export function resolveProjectionViewport(args: {
  metrics: CssMetrics | null;
  envelopeViewport?: { width?: number; height?: number } | null;
  peerViewport?: { width?: number; height?: number } | null;
}): ProjectionViewport | null {
  const width = measuredPx(args.metrics?.vw) ?? measuredPx(args.envelopeViewport?.width) ?? measuredPx(args.peerViewport?.width);
  const height = measuredPx(args.metrics?.vh) ?? measuredPx(args.envelopeViewport?.height) ?? measuredPx(args.peerViewport?.height);
  if (width === undefined || height === undefined) return null;
  return { width, height, documentHeight: measuredPx(args.metrics?.dh) ?? 0 };
}

/** Bounds for every resource-holding await inside the compare transaction. */
const EVAL_BOUND_MS = 10_000;
const SETTLE_BOUND_MS = 25_000;
const MASK_BOUND_MS = 15_000;
const NORMALIZATION_BOUND_MS = 15_000;
const NORMALIZATION_RESTORE_BOUND_MS = 15_000;
const STAGE_BOUND_MS = 30_000;
const TARGET_RECOVERY_BUDGET_MS = 25_000;
/**
 * How long a successful render-surface reading of a tab stands in for a fresh probe before an
 * evaluation. Each probe is a CDP round trip (and an attach for a background tab), and a burst of
 * evaluations on one tab would otherwise pay it every time.
 */
const EVAL_SURFACE_CACHE_MS = 4_000;

/**
 * What an evaluation hands back: the value, whether the in-page serializer cut it, and
 * `surface.probeTimedOut` when the tab never answered its render-surface probe.
 */
export interface CheckedEvalResult {
  value: unknown;
  truncated: boolean;
  truncatedReasons: EvalTruncationReason[];
  surface?: { probeTimedOut: true };
  /** Present when the caller asked for a budget above the invocation ceiling: the applied one. */
  clampedTimeout?: { requestedTimeoutMs: number; appliedTimeoutMs: number };
}
/** Upper bound a caller may request for a navigation wait, whatever `timeoutMs` it passes. */
const NAVIGATE_TIMEOUT_CEILING_MS = 60_000;
/** Bound for the one evaluation that reads a timed-out navigation's live document. */
const DOCUMENT_STATE_PROBE_BOUND_MS = 4_000;
/** How long a tab created for a local file may take to leave its own blank document. */
const LOCAL_FILE_TAB_SETTLE_BOUND_MS = 5_000;

/**
 * Whether two URLs name the same document. The fragment is ignored (it does not fetch a new
 * document), a trailing slash is not, so "still on the old URL" and "committed here" stay
 * distinguishable.
 */
function sameDocumentUrl(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    try {
      const parsed = new URL(value);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
    } catch {
      return value.trim().replace(/\/$/, '');
    }
  };
  return normalize(left) === normalize(right);
}

const TRACKING_QUERY_PARAM_RE = /^(?:utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|si|srsltid|_ga|_gl)$/i;

function sameDocumentIgnoringTrackingQuery(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    if (a.protocol !== b.protocol || a.host !== b.host) return false;
    if (a.pathname.replace(/\/$/, '') !== b.pathname.replace(/\/$/, '')) return false;
    const stripTracking = (u: URL): string => {
      const entries = Array.from(u.searchParams.entries())
        .filter(([k]) => !TRACKING_QUERY_PARAM_RE.test(k))
        .sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
      return entries.map(([k, v]) => `${k}=${v}`).join('&');
    };
    return stripTracking(a) === stripTracking(b);
  } catch {
    return false;
  }
}
const REVERSIBLE_DOM_TXN_GLOBAL = '__antifan_compare_txn__';
/**
 * Per-document record of the last hydration cascade that ran to completion:
 * the document height it walked. A window global dies with its document, so the
 * record can never describe a page after navigation or reload.
 */
const HYDRATION_CASCADE_GLOBAL = '__antifan_hydration_cascade__';

export type TargetRecoveryOutcome = 'command-settled' | 'drain-reset' | 'drain-failed' | 'unsupported';

/** Typed recovery receipt for a quarantined target. */
export interface TargetRecoveryReceipt {
  tabId: string;
  paneId: 'desktop' | 'mobile';
  outcome: TargetRecoveryOutcome;
  ok: boolean;
  drained: boolean;
  resetPerformed: boolean;
  elapsedMs: number;
  error?: string;
  recoveredAt: number;
  /**
   * Geometry outcome for a capture that moved the layout viewport. Present only
   * when the recovery was asked to restore one, and part of `ok`: a target whose
   * viewport could not be restored stays quarantined.
   */
  viewportTransaction?: CaptureViewportTransaction;
}

interface TargetQuarantineEntry {
  tabId: string;
  paneId: 'desktop' | 'mobile';
  pairKey: string;
  since: number;
  reason: string;
  recovery: TargetRecoveryReceipt | undefined;
  pending: Promise<void>;
}

/**
 * Per-invocation transaction state: ownership flags plus a unique token so
 * ordinary and forced cleanup can never release another invocation's resources
 * or let a stale continuation touch tab/CDP state.
 */
interface CompareTransaction {
  token: string;
  lockKeys: string[];
  tabId: string;
  compTabTarget: string | null;
  paneId: 'desktop' | 'mobile';
  budget: CompareBudget;
  domTransactions: Map<string, string>;
  /** Tabs where THIS transaction's normalizeScroll inject created the style. */
  normalizationOwned: Set<string>;
  /** Per-tab hydration-cascade completion reported by the normalization apply. */
  scrollCascade: Map<string, boolean>;
  leaseToken?: string;
  continuationValid: boolean;
  quarantined: boolean;
  acquiredPairLock?: boolean;
  stagedTarget?: ArtifactRef | string;
  stagedBaseline?: string;
}

function targetKey(tabId: string, paneId: 'desktop' | 'mobile'): string {
  return `${tabId}::${paneId}`;
}

function pairKeyOf(keys: string[]): string {
  return [...keys].sort().join('|');
}

function abortError(message: string): Error {
  const err = new Error(message);
  (err as { code?: string; name?: string }).code = 'ABORTED';
  (err as { code?: string; name?: string }).name = 'AbortError';
  return err;
}

function timeoutError(message: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = 'EXECUTION_TIMEOUT';
  return err;
}

/**
 * True when a capture failure means the target may still hold an in-flight CDP
 * command (timeout after dispatch, or an already-draining target).
 */
function isTargetDrainFailure(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof CaptureError) return err.code === 'CAPTURE_TIMEOUT' || err.code === 'TARGET_BUSY_DRAINING';
  const typed = err as { code?: string; message?: string };
  if (typed.code === 'CAPTURE_TIMEOUT' || typed.code === 'TARGET_BUSY_DRAINING' || typed.code === 'EXECUTION_TIMEOUT') return true;
  const message = typed.message || (err instanceof Error ? err.message : String(err));
  return /TARGET_BUSY_DRAINING/.test(message) || /timed out after \d+ms/i.test(message);
}

/**
 * True when a capture failed because the tab's layout viewport could not be
 * returned to where the capture found it. That is a state hazard, not a busy
 * transport: it must not be folded into the drain/timeout classifier.
 */
function isViewportRestoreFailure(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof CaptureError) return err.code === 'CAPTURE_VIEWPORT_NOT_RESTORED';
  const typed = err as { code?: string; message?: string };
  if (typed.code === 'CAPTURE_VIEWPORT_NOT_RESTORED') return true;
  return /CAPTURE_VIEWPORT_NOT_RESTORED/.test(typed.message || (err instanceof Error ? err.message : ''));
}

/** Resolve `work` or the bounded fallback; late settlements stay observed. */
async function raceWithTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  work.catch(() => {});
  const gate = Promise.withResolvers<T>();
  const timer = setTimeout(() => gate.resolve(onTimeout()), Math.max(1, ms));
  work.then(
    (value) => {
      clearTimeout(timer);
      gate.resolve(value);
    },
    () => {
      clearTimeout(timer);
      gate.resolve(onTimeout());
    }
  );
  return gate.promise;
}

/**
 * Bound for the CAPTURE_TIMEOUT diagnosis probe: one CDP round-trip, small enough
 * that explaining a failure can never itself become the delay the caller waits on.
 */
const CAPTURE_TIMEOUT_PROBE_BOUND_MS = 1_200;
/** Longest location fragment embedded in a diagnosis message. */
const CAPTURE_TIMEOUT_LOCATION_MAX_CHARS = 160;
/**
 * How long a capture waits for its own media freeze to confirm. The freeze is a
 * local operation on an answering renderer; past this it is treated as pending
 * (still worth releasing) rather than allowed to consume the capture's budget.
 */
const MEDIA_FREEZE_BOUND_MS = 4_000;

/**
 * Read-only DOM census for a capture that never settled on the compositor.
 *
 * Counts the conditions that keep `Page.captureScreenshot` from producing a
 * stable frame — media that is actually playing (`paused === false`), endless
 * animations classified by their real constructor (`CSSAnimation` vs the WAAPI
 * `Animation` class `Element.animate` produces), and SVG SMIL — and reports a
 * count per media tag. It also runs a 350ms requestAnimationFrame census:
 * a window presenter that stopped issuing BeginFrames leaves this flag false
 * while the page's own `visibilityState` still reports "visible", which
 * separates "page never stopped moving" from "window stopped producing
 * frames" — the two causes need opposite remedies. It never reads element
 * text, never touches storage or the network, and returns counts only.
 */
const CAPTURE_TIMEOUT_PROBE_EXPRESSION = `(() => {
  const { promise, resolve } = Promise.withResolvers();
  let rafFired = false;
  try {
    requestAnimationFrame(() => { rafFired = true; });
  } catch {}
  setTimeout(() => {
    const media = Array.from(document.querySelectorAll('video, audio'));
    let playing = 0;
    let buffered = 0;
    const tags = {};
    for (const el of media) {
      if (el.paused === false) {
        playing++;
        const tag = el.tagName ? String(el.tagName).toLowerCase() : 'media';
        tags[tag] = (tags[tag] || 0) + 1;
      }
      if (el.paused === true && el.readyState > 2) {
        buffered++;
      }
    }
    let infiniteAnimations = 0;
    const infiniteAnimationsByClass = {};
    try {
      const animations = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
      for (const animation of animations) {
        let iterations = 1;
        try {
          const effect = animation.effect;
          const timing = effect && typeof effect.getTiming === 'function' ? effect.getTiming() : null;
          if (timing && typeof timing.iterations === 'number') iterations = timing.iterations;
        } catch {}
        if (animation.playState === 'paused' || animation.playState === 'idle') continue;
        if (iterations === Infinity) {
          infiniteAnimations++;
          const cls = animation && animation.constructor && animation.constructor.name ? String(animation.constructor.name) : 'Animation';
          infiniteAnimationsByClass[cls] = (infiniteAnimationsByClass[cls] || 0) + 1;
        }
      }
    } catch {}
    let smil = 0;
    try {
      for (const s of Array.from(document.querySelectorAll('svg'))) {
        const paused = typeof s.animationsPaused === 'function' ? s.animationsPaused() : false;
        if (!paused && s.querySelector('animate, animateTransform, animateMotion, set')) smil++;
      }
    } catch {}
    resolve({ playing, buffered, tags, infiniteAnimations, infiniteAnimationsByClass, smil, rafFired });
  }, 350);
  return promise;
})()`;

/**
 * What the injected media.freeze script reports back: the per-class census it
 * measured at freeze time plus the animation handles it paused (and, on the
 * release path, restored). The handles themselves stay in-page — only counts
 * and class names cross evalJs — so this receipt is the only evidence a capture
 * has of what was actually frozen.
 */
export interface MediaFreezeReceipt {
  frozen: boolean;
  mediaCount: number;
  counts: { media: number; css: number; waapi: number; smil: number };
  classes: string[];
  animations: Array<{ class: string; target: string }>;
  pausedHandles: number;
  restoredHandles: number;
}

/**
 * Least-revealing location label for a diagnosis: origin plus path with query and
 * hash dropped (they carry tokens, addresses and search terms), truncated hard.
 * Never throws, including on a string that is not a URL.
 */
function diagnosticTabLocation(rawUrl: string | undefined): { host: string | null; label: string | null } {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return { host: null, label: null };
  const truncate = (value: string): string | null => {
    if (value.length === 0) return null;
    return value.length > CAPTURE_TIMEOUT_LOCATION_MAX_CHARS
      ? `${value.slice(0, CAPTURE_TIMEOUT_LOCATION_MAX_CHARS)}...`
      : value;
  };
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { host: parsed.hostname || null, label: truncate(`${parsed.origin}${parsed.pathname}`) };
    }
    return { host: null, label: truncate(parsed.protocol.replace(':', '')) };
  } catch {
    const pathOnly = rawUrl.split('?')[0]?.split('#')[0] ?? '';
    return { host: null, label: truncate(pathOnly) };
  }
}

/** `video` / `video x2` summary for the media the probe counted. */
function describeMediaTags(tags: Record<string, number>): string {
  const entries = Object.entries(tags)
    .filter(([, count]) => count > 0)
    .sort((left, right) => right[1] - left[1]);
  if (entries.length === 0) return 'media';
  return entries.map(([tag, count]) => (count > 1 ? `${tag} x${count}` : tag)).join(', ');
}

/**
 * Project a promoted baseline's capture-state mini into a full capture receipt.
 * New manifests preserve capture mode and CSS capture dimensions; historical
 * manifests retain their geometry-derived receipt projection.
 */
function baselineCaptureReceipt(
  mini: {
    backend: string;
    dpr: number;
    zoom: number;
    cssViewport: { width: number; height: number };
    rasterSize?: { width: number; height: number };
    capturePolicy?: string;
    captureMode?: VerificationCaptureReceipt['captureMode'];
    cssCaptureSize?: { width: number; height: number };
  },
  promotedAt: number,
  bytes: Buffer
): VerificationCaptureReceipt {
  const dpr = Number(mini.dpr) || 1;
  const zoom = Number(mini.zoom) || 1;
  const scale = dpr * zoom;
  const rasterSize = mini.rasterSize || readPngDimensions(bytes) || {
    width: Math.round(mini.cssViewport.width * dpr),
    height: Math.round(mini.cssViewport.height * dpr),
  };
  const cssCaptureSize = mini.cssCaptureSize || (scale > 0
    ? { width: Math.round(rasterSize.width / scale), height: Math.round(rasterSize.height / scale) }
    : { ...mini.cssViewport });
  const captureMode = mini.captureMode || (cssCaptureSize.width !== mini.cssViewport.width || cssCaptureSize.height !== mini.cssViewport.height
    ? ('clip' as const)
    : ('viewport' as const));
  return {
    backend: mini.backend,
    dpr,
    zoom,
    cssViewport: mini.cssViewport,
    cssCaptureSize,
    captureMode,
    rasterSize,
    timestamp: promotedAt,
    // Provenance the manifest persisted: absent on a pre-identity baseline, which
    // is exactly what the compare gate refuses against a stamped receipt.
    ...(mini.capturePolicy ? { capturePolicy: mini.capturePolicy } : {}),
  };
}

/**
 * Execution/cleanup budget for one compare invocation. `run` races every
 * resource-holding await against the remaining execution budget and the caller
 * signal; `cleanup` spends only the reserved grace so owned resources are
 * always released before the invocation terminalizes.
 */
class CompareBudget {
  public readonly signal: AbortSignal | undefined;
  public readonly cleanupBudgetMs: number;
  private readonly executionBudgetMs: number;
  private readonly startedAt = Date.now();

  constructor(options: { signal?: AbortSignal; executionBudgetMs: number; cleanupBudgetMs: number }) {
    this.signal = options.signal;
    this.executionBudgetMs = Math.max(1, options.executionBudgetMs);
    this.cleanupBudgetMs = Math.max(1, options.cleanupBudgetMs);
  }

  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.executionBudgetMs - this.elapsedMs);
  }

  throwIfAborted(phase: string): void {
    if (this.signal?.aborted) throw abortError(`Visual compare was cancelled during ${phase}`);
    if (this.remainingMs <= 0) {
      throw timeoutError(`Visual compare exceeded its ${this.executionBudgetMs}ms execution budget during ${phase}`);
    }
  }

  async run<T>(phase: string, work: () => Promise<T>, boundMs?: number): Promise<T> {
    this.throwIfAborted(phase);
    const bound = Math.max(1, Math.min(boundMs ?? this.remainingMs, this.remainingMs));
    return this.raceBound(phase, work, bound, true);
  }

  async sleep(ms: number, phase: string): Promise<void> {
    this.throwIfAborted(phase);
    const bound = Math.max(1, ms);
    const gate = Promise.withResolvers<void>();
    const timer = setTimeout(() => gate.resolve(), bound);
    try {
      await this.raceBound(phase, async () => {
        await gate.promise;
      }, bound, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async cleanup<T>(phase: string, work: () => Promise<T>, boundMs: number): Promise<T | undefined> {
    try {
      const bound = Math.max(1, Math.min(boundMs, this.cleanupBudgetMs));
      return await this.raceBound(phase, work, bound, false);
    } catch {
      return undefined;
    }
  }

  private async raceBound<T>(phase: string, work: () => Promise<T>, boundMs: number, honorSignal: boolean): Promise<T> {
    let started: Promise<T>;
    try {
      started = work();
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    started.catch(() => {});
    const gate = Promise.withResolvers<T>();
    const timer = setTimeout(
      () => gate.reject(timeoutError(`Visual compare ${phase} exceeded its ${boundMs}ms bound`)),
      Math.max(1, boundMs)
    );
    let onAbort: (() => void) | undefined;
    if (honorSignal && this.signal) {
      const signal = this.signal;
      if (signal.aborted) {
        clearTimeout(timer);
        throw abortError(`Visual compare was cancelled during ${phase}`);
      }
      onAbort = () => gate.reject(abortError(`Visual compare was cancelled during ${phase}`));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    started.then(
      (value) => gate.resolve(value),
      (err) => gate.reject(err)
    );
    try {
      return await gate.promise;
    } finally {
      clearTimeout(timer);
      if (onAbort && this.signal) this.signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Reversible normalization: records the previous value of every attribute it
 * touches and never removes a page node or installs a permanent style setter.
 * Carousel tracks are neutralized with inline styles only, which the restore
 * script replays from the record.
 *
 * The hydration cascade (step 3) dwells between scroll steps so IntersectionObserver
 * callbacks can fire. It cannot use setTimeout for that dwell: compare runs on
 * background tabs, where timers are clamped to >=1s, so a ~25-step page would
 * exceed the 15s NORMALIZATION_BOUND_MS before any capture ran. A MessageChannel
 * postMessage yield is not timer-throttled, so the dwell stays wall-clock short,
 * and a hard deadline caps the whole cascade inside the outer bound.
 *
 * A cascade that ran to completion is recorded on the document (see
 * HYDRATION_CASCADE_GLOBAL); a later apply on the same document at the same
 * height reuses it instead of walking again. A truncated walk is never recorded.
 */
export const NORMALIZATION_SCROLL_CASCADE_BUDGET_MS = 10_000;
export const OWNED_DOM_WRITE_BEGIN_EVENT = '__antifan:owned-dom-write-begin';
export const OWNED_DOM_WRITE_END_EVENT = '__antifan:owned-dom-write-end';
export const DOM_MUTATION_FLUSH_EVENT = '__antifan:dom-mutation-flush';
const SCROLL_CASCADE_DWELL_MS = 60;
const SCROLL_CASCADE_STEP_PX = 800;

export function buildReversibleNormalizationApplyScript(
  txnId: string,
  cascadeBudgetMs: number = NORMALIZATION_SCROLL_CASCADE_BUDGET_MS,
  ownedWriteTokens?: readonly [string, string] | string
): string {
  const tokenA = Array.isArray(ownedWriteTokens) ? ownedWriteTokens[0] : typeof ownedWriteTokens === 'string' ? ownedWriteTokens : null;
  const tokenB = Array.isArray(ownedWriteTokens) ? ownedWriteTokens[1] : typeof ownedWriteTokens === 'string' ? ownedWriteTokens : null;
  return `(async () => {
    const TXN = ${JSON.stringify(txnId)};
    const registry = (window.${REVERSIBLE_DOM_TXN_GLOBAL} = window.${REVERSIBLE_DOM_TXN_GLOBAL} || {});
    if (registry[TXN]) return { applied: true, alreadyApplied: true, recorded: registry[TXN].length };
    const records = [];
    const record = (el, attr) => {
      if (el && typeof el.getAttribute === 'function') records.push({ el, attr, prev: el.getAttribute(attr) });
    };
    const dispatchOwnedEvent = (name) => {
      try {
        if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof Event === 'function') {
          document.dispatchEvent(new Event(name));
        }
      } catch {}
    };
    // Synchronous DOM writes owned by AntiFan are bracketed with a per-bracket
    // single-use nonce granted via isolated-world IPC so main-world page code cannot
    // forge or replay the boundary.
    const withOwnedDomWrite = (token, fn) => {
      if (!token) { fn(); return; }
      dispatchOwnedEvent(${JSON.stringify(OWNED_DOM_WRITE_BEGIN_EVENT)} + ':' + token);
      try { fn(); } finally { dispatchOwnedEvent(${JSON.stringify(OWNED_DOM_WRITE_END_EVENT)} + ':' + token); }
    };
    // MessageChannel yields are not subject to background-tab timer clamping, so
    // the dwell between scroll steps stays wall-clock short where setTimeout
    // would be clamped to >=1s and blow the normalization bound on tall pages.
    // The ports are closed when the script finishes: an open channel would keep
    // the page's event loop referenced for no reason.
    const channel = new MessageChannel();
    const pending = [];
    channel.port1.onmessage = () => { const r = pending.shift(); if (r) r(); };
    const yieldTask = () => new Promise((r) => { pending.push(r); channel.port2.postMessage(0); });
    const dwell = async (ms, deadline) => {
      const end = Date.now() + ms;
      do { await yieldTask(); } while (Date.now() < end && Date.now() < deadline);
    };
    let scrollCascadeComplete = true;
    let scrollCascadeReused = false;
    try {
      withOwnedDomWrite(${JSON.stringify(tokenA)}, () => {
        // 1. Dismiss visible backdrop / modal / popups with inline display only.
        //    Skip elements that are already display:none so static hidden Bootstrap
        //    modals are never mutated at all.
        const popups = document.querySelectorAll('.modal, .modal-backdrop, .modal-coupon--backdrop, .fancybox-overlay, .popup-content, #fake-order-popup, #haravan-notification, .loomline-modal-backdrop, [class*="modal-backdrop"]');
        for (let i = 0; i < popups.length; i++) {
          const el = popups[i];
          let alreadyHidden = false;
          try {
            if (typeof window.getComputedStyle === 'function') {
              const cs = window.getComputedStyle(el);
              if (cs && cs.display === 'none') alreadyHidden = true;
            }
          } catch {}
          if (alreadyHidden) continue;
          record(el, 'style');
          try { el.style.setProperty('display', 'none', 'important'); } catch {}
        }
        // 2. Body/document scroll-lock classes and inline overrides.
        const lockClasses = ['modal-open', 'mainBody-modalshow', 'layoutProduct_scroll'];
        const roots = [document.body, document.documentElement];
        for (let i = 0; i < roots.length; i++) {
          const el = roots[i];
          if (!el) continue;
          const hasLockClass = Boolean(el.classList && lockClasses.some((c) => el.classList.contains(c)));
          const hasInlineLock = Boolean(el.style && typeof el.style.getPropertyValue === 'function' && (el.style.getPropertyValue('overflow') || el.style.getPropertyValue('position')));
          if (hasLockClass) {
            record(el, 'class');
            try { el.classList.remove('modal-open', 'mainBody-modalshow', 'layoutProduct_scroll'); } catch {}
          }
          if (hasInlineLock) {
            record(el, 'style');
            try {
              el.style.removeProperty('overflow');
              el.style.removeProperty('position');
            } catch {}
          }
        }
      });
      // 3. Cascade scroll for lazy/Livewire hydration, then return to origin.
      //    Runs outside withOwnedDomWrite so real hydration mutations remain visible.
      //    The deadline keeps a pathological document inside the outer
      //    normalization bound; a truncated pass is reported, not hidden.
      try {
        const scrollH = Math.max(
          document.documentElement ? document.documentElement.scrollHeight : 0,
          document.body ? document.body.scrollHeight : 0
        );
        const prior = window.${HYDRATION_CASCADE_GLOBAL};
        // Content the cascade revealed stays revealed for the life of the
        // document, so a second walk over a document of the same height loads
        // nothing new. A height change (infinite scroll, content the last walk
        // appended past its end) means unvisited content: walk again.
        if (prior && prior.scrollH === scrollH) {
          scrollCascadeReused = true;
        } else if (scrollH > window.innerHeight) {
          const cascadeDeadline = Date.now() + ${JSON.stringify(cascadeBudgetMs)};
          for (let y = 0; y <= scrollH; y += ${SCROLL_CASCADE_STEP_PX}) {
            if (Date.now() >= cascadeDeadline) { scrollCascadeComplete = false; break; }
            window.scrollTo({ top: y, left: 0, behavior: 'instant' });
            await dwell(${SCROLL_CASCADE_DWELL_MS}, cascadeDeadline);
          }
          if (scrollCascadeComplete) window.${HYDRATION_CASCADE_GLOBAL} = { scrollH };
        }
        window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
        if (document.documentElement) { document.documentElement.scrollTop = 0; document.documentElement.scrollLeft = 0; }
        if (document.body) { document.body.scrollTop = 0; document.body.scrollLeft = 0; }
      } catch {}
      withOwnedDomWrite(${JSON.stringify(tokenB)}, () => {
        // 4. Carousel/slider tracks: inline transform/transition only.
        const carouselClasses = ['s-content', 'swiper-wrapper', 'slick-track', 'owl-stage', 'flickity-slider', 'carousel-inner'];
        for (let c = 0; c < carouselClasses.length; c++) {
          const els = document.getElementsByClassName(carouselClasses[c]);
          for (let i = 0; i < els.length; i++) {
            const el = els[i];
            if (!el || !el.style) continue;
            record(el, 'style');
            try {
              el.style.setProperty('transform', 'matrix(1, 0, 0, 1, 0, 0)', 'important');
              el.style.setProperty('transition', 'none', 'important');
            } catch {}
          }
        }
        // 5. Pagination dots: active-state normalization (class/aria only).
        const dotClasses = ['slider-dots', 'nav-dots', 'slick-dots', 'swiper-pagination', 'carousel-indicators', 'dots'];
        for (let c = 0; c < dotClasses.length; c++) {
          const containers = document.getElementsByClassName(dotClasses[c]);
          for (let i = 0; i < containers.length; i++) {
            const dots = Array.from(containers[i].children || []);
            for (let d = 0; d < dots.length; d++) {
              const dot = dots[d];
              record(dot, 'class');
              record(dot, 'aria-selected');
              try {
                if (d === 0) {
                  dot.classList.add('active');
                  if (dot.getAttribute('aria-selected') !== null) dot.setAttribute('aria-selected', 'true');
                } else {
                  dot.classList.remove('active');
                  if (dot.getAttribute('aria-selected') !== null) dot.setAttribute('aria-selected', 'false');
                }
              } catch {}
            }
          }
        }
      });
    } catch {}
    try { channel.port1.close(); channel.port2.close(); } catch {}
    registry[TXN] = records;
    return { applied: true, recorded: records.length, scrollCascadeComplete, scrollCascadeReused };
  })()`;
}

/** Replay this transaction's normalization records in reverse order. */
export function buildReversibleNormalizationRestoreScript(txnId: string, ownedWriteToken?: string): string {
  const token = typeof ownedWriteToken === 'string' && ownedWriteToken.trim() ? ownedWriteToken.trim() : null;
  return `(() => {
    const TXN = ${JSON.stringify(txnId)};
    const registry = window.${REVERSIBLE_DOM_TXN_GLOBAL};
    const records = registry ? registry[TXN] : undefined;
    if (!records) return { restored: true, alreadyRestored: true, failed: 0 };
    const dispatchOwnedEvent = (name) => {
      try {
        if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof Event === 'function') {
          document.dispatchEvent(new Event(name));
        }
      } catch {}
    };
    const token = ${JSON.stringify(token)};
    let failed = 0;
    if (token) dispatchOwnedEvent(${JSON.stringify(OWNED_DOM_WRITE_BEGIN_EVENT)} + ':' + token);
    try {
      for (let i = records.length - 1; i >= 0; i--) {
        const r = records[i];
        try {
          if (!r || !r.el || typeof r.el.setAttribute !== 'function') continue;
          if (r.prev === null || r.prev === undefined) r.el.removeAttribute(r.attr);
          else r.el.setAttribute(r.attr, r.prev);
        } catch { failed++; }
      }
    } finally {
      if (token) dispatchOwnedEvent(${JSON.stringify(OWNED_DOM_WRITE_END_EVENT)} + ':' + token);
    }
    if (failed === 0) delete registry[TXN];
    return { restored: true, alreadyRestored: false, failed };
  })()`;
}

/**
 * Structural inventory of one tab's document, as the renderer's own reading
 * reported it. `viewportHeight` is that reading verbatim: `0` means the
 * renderer reported no viewport (or reported none at all), never a plausible
 * substitute — a fabricated height made an unrendered tab indistinguishable
 * from a measured one in everything downstream of this payload.
 */
interface PageInventoryResult {
  scrollHeight: number;
  viewportHeight: number;
  sections: Array<{ index: number; id?: string; tag: string; selector: string; y: number; height: number; group: string; heading?: string }>;
  tabId: string;
}

/** A spec-gate side whose document could not be measured, with the port's typed cause. */
interface UnmeasuredInventory {
  side: 'spec' | 'target';
  tabId: string;
  code: string;
  message: string;
  /** The probe's own details: observed geometry, readyState, classified cause. */
  surface?: Record<string, unknown>;
}

type GateInventoryOutcome =
  | { ok: true; inventory: PageInventoryResult }
  | { ok: false; failure: UnmeasuredInventory };

/**
 * What one navigation measured, before it is bound to the caller's authority record. A caller
 * that has just minted a tab holds its id and nothing else (an agent whose bound tab was closed
 * opens a replacement), so the measurement is reported apart from the target it is stamped on.
 */
interface NavigationTabOutcome {
  navigated: boolean;
  loadState?: NavigationLoadState;
  documentGeneration?: number;
  committedUrl?: string;
  redirectChain?: string[];
  timedOut?: boolean;
  readyState?: string;
  dialog?: JsDialogDescription;
}

/** Arguments of one tab creation, shared by the plain and the local-document path. */
export interface OpenTabOptions {
  url?: string;
  activate?: boolean;
  ephemeral?: boolean;
  cookieJar?: string;
  userFacing?: boolean;
  devicePresetId?: string;
  mobile?: boolean;
  projectId?: string;
  bind?: boolean;
}

export class BrowserControlPort {
  public readonly passivePool = new PassiveExecutionPool();
  public readonly waitRegistry = new WaitRegistry();
  public readonly viewportGate = new ViewportGate();
  /** The close-admission seam this port's pools, waits and viewport gate consult. */
  private closeAdmission?: PageCloseAdmission;
  /** Hosts that already answered a tab of a session partition with a verification page; navigating there again fails fast. */
  private readonly antiBotLatch = new AntiBotLatch();
  /** Joint mutual exclusion for visualCompare tab pairs (passivePool keeps capacity accounting) */
  private readonly comparePairLock = new MultiKeyLock();
  /** Targets holding a timed-out in-flight CDP command until their recovery receipt lands. */
  private readonly targetQuarantine = new Map<string, TargetQuarantineEntry>();
  /** Single-flight coalescing map for concurrent in-flight render-surface probes per tab/pane. */
  private readonly inflightRenderSurfaceProbes = new Map<string, Promise<RenderSurfaceSnapshot>>();
  /**
   * Tabs whose media a capture in flight has frozen, and how many captures hold
   * that freeze. Ownership is counted per tab rather than per call so a nested or
   * concurrent capture on the same tab joins the freeze an outer capture took and
   * cannot unfreeze media that capture is still rasterizing. `ready` is shared so
   * a concurrent capture does not report an empty census merely because the first
   * freeze command has not settled yet.
   */
  private readonly mediaFreezeOwners = new Map<string, {
    count: number;
    freeze: MediaFreezeReceipt | null;
    ready: Promise<MediaFreezeReceipt | null>;
  }>();
  /**
   * Last geometry this session verified per tab. The surface probe reads
   * innerWidth/innerHeight, so a zero reading means the tab's view lost its
   * bounds; the verified geometry is the only size a bounded re-apply may restore.
   */
  private readonly verifiedTabGeometry = new Map<string, { width: number; height: number; mobile?: boolean }>();
  /** Per tab and pane: when a successful render-surface reading stops standing in for a probe before an evaluation. */
  private readonly evalSurfaceMeasuredUntil = new Map<string, number>();
  /**
   * Overlay verdicts reused across state-matrix runs that opt in (reuseCached). One store per
   * pane: the mobile pane emulates touch and a mobile UA, which can change how an overlay behaves.
   */
  private readonly stateMatrixCaches: Record<'desktop' | 'mobile', StateMatrixResultCache> = {
    desktop: new StateMatrixResultCache(),
    mobile: new StateMatrixResultCache(),
  };
  public readonly baselineAuthority: BaselineAuthority;
  private readonly host: BrowserHostPort;
  constructor(
    host: BrowserHostPort | (BrowserHostPort & Record<string, unknown>),
    public readonly artifacts?: BrowserArtifactSink,
    public readonly connectors?: AppConnectors,
  ) {
    this.host = host as BrowserHostPort;
    this.baselineAuthority = new BaselineAuthority({ artifactStore: this.artifacts as any });
    this.viewportGate.setCancellationHandler(async (tabId) => {
      if (this.host.agentClear) {
        try {
          return await this.host.agentClear(tabId);
        } catch {
          return false;
        }
      }
      return true;
    });
    this.viewportGate.setGenerationProbe((tabId) => (tabId ? this.host.getDocumentGeneration?.(tabId) : undefined));
    this.viewportGate.setRecoveryHandler(async (tabId) => {
      if (typeof this.host.drainTarget !== 'function' || typeof this.host.readRenderSurface !== 'function') return false;
      const drained = await this.host.drainTarget(tabId, undefined, TARGET_RECOVERY_BUDGET_MS);
      if (!drained || !drained.ok || !drained.drained) return false;
      // Drained is not enough on its own: the page must also answer a bounded probe.
      await this.host.readRenderSurface(tabId, undefined, RENDER_SURFACE_PROBE_BOUND_MS);
      return true;
    });
  }
  /**
   * Injects the close-admission seam (see `PageCloseAdmission`) into this port's
   * in-flight accounting and admission paths. The background pools and the wait registry
   * then refuse work on a reserved page and register every admitted operation, and the
   * viewport gate — the port's other admission path, used by agent actions, sequences and
   * traces — refuses an application that is quitting or a page reserved for close and
   * registers what it runs, so a close measures the port's real work instead of guessing.
   * Absent = previous behaviour.
   */
  setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
    this.passivePool.setCloseAdmission(admission);
    this.waitRegistry.setCloseAdmission(admission);
    this.viewportGate.setCloseAdmission(admission);
  }

  /**
   * Stages through the sink's async path when it has one: capture buffers reach
   * several megabytes, and the synchronous store write blocks the main thread.
   */
  private async stageArtifact(input: BrowserArtifactStageInput): Promise<ArtifactRef> {
    if (!this.artifacts) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'artifact sink unavailable');
    return this.artifacts.stageAsync ? this.artifacts.stageAsync(input) : this.artifacts.stage(input);
  }
  /**
   * Fail-closed check for the caller-declared `projectId` scope selector.
   *
   * The selector only ever *narrows or confirms* the caller's authenticated
   * scope — it can never mint authority over a foreign project. A call with no
   * authenticated scope (unbound target) has nothing to compare the selector
   * against, so it is refused rather than silently ignored; a selector that
   * names another project is refused before any enumeration or allocation runs.
   */
  private assertProjectSelectorWithinScope(projectId: string | undefined, target: BrowserTarget | undefined, authenticatedProjectId?: string): void {
    const selector = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : undefined;
    if (selector === undefined) return;
    // The authenticated scope is the attachment's own project/workspace — carried
    // by the dispatch context even when no tab is bound, so a stale or absent
    // browserTarget can never strip the caller's scope into an 'unbound' verdict.
    const authenticated = authenticatedProjectId || target?.projectId;
    if (!authenticated) {
      throw new CapabilityError(
        'POLICY_DENIED',
        `projectId selector '${selector}' cannot be honored: this call carries no authenticated project scope, so there is no scope to confirm it against. A selector can only restate the session's own project, never acquire one.`,
        { selectorProjectId: selector, recovery: 'Omit the projectId selector, or run from a terminal assigned to a project so the call carries an authenticated project scope.' }
      );
    }
    if (selector !== authenticated) {
      throw new CapabilityError(
        'PROJECT_MISMATCH',
        `projectId selector '${selector}' does not match this session's authenticated project '${authenticated}'. A scope selector can only equal the authenticated project; it can never widen authority into a foreign project.`,
        { selectorProjectId: selector, authenticatedProjectId: authenticated }
      );
    }
  }
  /**
   * The tab rows this session may see, optionally narrowed: `urlContains` keeps rows whose URL
   * contains the text (case-insensitive), `limit` caps how many come back, and `fields` projects
   * each row to the named columns (`id` is always kept so a row stays addressable).
   */
  listTabs(context: { target?: BrowserTarget; scope?: 'project' | 'session' | 'global'; affiliatedOnly?: boolean; projectId?: string; authenticatedProjectId?: string; authenticatedWorkspaceId?: string; originTerminalSessionId?: string; fields?: string[]; limit?: number; urlContains?: string }): unknown[] {
    const { fields, limit, urlContains } = context;
    if (fields !== undefined) {
      if (!Array.isArray(fields) || fields.some((f) => typeof f !== 'string' || !f.trim())) {
        throw new CapabilityError('INVALID_ARGUMENT', `fields must be an array of tab field names; valid fields are ${LIST_TAB_FIELDS.join(', ')}`, { validFields: LIST_TAB_FIELDS });
      }
      const unknown = fields.filter((f) => !LIST_TAB_FIELDS.includes(f.trim()));
      if (unknown.length > 0) {
        throw new CapabilityError('INVALID_ARGUMENT', `Unknown tab field(s) ${unknown.map((f) => JSON.stringify(f)).join(', ')}; valid fields are ${LIST_TAB_FIELDS.join(', ')}`, { unknownFields: unknown, validFields: LIST_TAB_FIELDS });
      }
    }
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
      throw new CapabilityError('INVALID_ARGUMENT', `limit must be a positive integer, got ${JSON.stringify(limit)}`, { limit });
    }
    if (urlContains !== undefined && typeof urlContains !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'urlContains must be a string');
    }
    let rows = this.listTabRows(context, !fields?.length || fields.some(f => f.trim() === 'storefrontMatch'));
    const needle = typeof urlContains === 'string' ? urlContains.trim().toLowerCase() : '';
    if (needle) rows = rows.filter((row) => isTabRecord(row) && typeof row.url === 'string' && row.url.toLowerCase().includes(needle));
    if (limit !== undefined) rows = rows.slice(0, limit);
    if (this.host.getProjectName && (!fields?.length || fields.includes('projectName'))) {
      for (const row of rows) {
        if (!isTabRecord(row) || !row.projectId) continue;
        const name = this.host.getProjectName(row.projectId);
        if (name) row.projectName = name;
      }
    }
    if (fields !== undefined && fields.length > 0) {
      const keep = new Set<string>(['id', ...fields.map((f) => f.trim())]);
      rows = rows.map((row) => (row && typeof row === 'object'
        ? Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([key]) => keep.has(key)))
        : row));
    }
    return rows;
  }

  // Report only the caller's site, never another worker's tab, project or URL.
  sharedProfileDomain(tabId: string, heldByAnother: (id: string) => boolean): string | undefined {
    const rows = this.host.getTabList().filter(isTabRecord);
    const current = rows.find(row => row.id === tabId);
    if (!current?.partition || current.ephemeral || !/^https?:\/\//i.test(current.url)) return;
    const domain = getDomain(current.url, { allowPrivateDomains: true });
    if (!domain) return;
    for (const row of rows) {
      if (row.id === tabId || row.ephemeral || row.hibernated || row.crashed || row.partition !== current.partition) continue;
      if (/^https?:\/\//i.test(row.url) && getDomain(row.url, { allowPrivateDomains: true }) === domain && heldByAnother(row.id)) return domain;
    }
    return undefined;
  }

  private listTabRows(context: { target?: BrowserTarget; scope?: 'project' | 'session' | 'global'; affiliatedOnly?: boolean; projectId?: string; authenticatedProjectId?: string; authenticatedWorkspaceId?: string; originTerminalSessionId?: string }, includeStorefront = true): unknown[] {
    if (context.target) assertTarget(context.target);
    const boundTabId = context.target?.tabId;
    // The authenticated scope is forwarded on the dispatch context, so a session
    // whose attachment carries a project but no bound tab still gets its project
    // scope — never an artificial target, never the raw foreign strip.
    const scopeProjectId = context.authenticatedProjectId || context.target?.projectId;
    const scopeWorkspaceId = context.authenticatedWorkspaceId || context.target?.workspaceId;
    // Selector check precedes enumeration: a foreign or unauthenticated selector
    // is refused before the strip is read, and it never widens authority.
    this.assertProjectSelectorWithinScope(context.projectId, context.target, scopeProjectId);
    // A caller with neither a bound tab nor an authenticated scope has nothing
    // to measure against: sessionRecords and ownedIds stay empty, so the flow
    // below answers [] instead of leaking the user's strip anonymously.
    const sessionRecords = boundTabId && this.host.getSessionTabList ? this.host.getSessionTabList(boundTabId) : undefined;
    // Copy before adding the bound id: the host returns its live pool set and a
    // mutation here would leak into the adoption cap's own accounting.
    const ownedIds = new Set<string>(boundTabId && this.host.getManagedTabIds ? this.host.getManagedTabIds(boundTabId) : []);
    if (boundTabId) ownedIds.add(boundTabId);
    // `affiliated` answers whether a row measures into this session's authority:
    // session-owned tabs qualify by ownership (agent-plane tabs carry no capsule
    // affiliation), everything else by measured project+workspace. A host without
    // resolveTabAffiliation cannot measure, so unowned rows report false rather
    // than an affiliation nobody verified.
    const leaderDrives = (tabId: string): boolean => {
      const origin = context.originTerminalSessionId;
      if (!origin || !this.host.leaderDrivesTab) return false;
      try { return this.host.leaderDrivesTab(origin, tabId) === true; } catch { return false; }
    };
    const affiliatedOf = (tab: { id: string }): boolean => {
      if (ownedIds.has(tab.id) || leaderDrives(tab.id)) return true;
      if (!this.host.resolveTabAffiliation || !scopeProjectId || !scopeWorkspaceId) return false;
      const aff = this.host.resolveTabAffiliation(tab.id);
      return aff?.projectId === scopeProjectId && aff?.workspaceId === scopeWorkspaceId;
    };
    // Rows are marked, not filtered: the caller still sees every tab and learns which ones are the storefront.
    const storefrontOrigin = includeStorefront
      ? this.host.getProjectStorefrontOrigin?.({ projectId: scopeProjectId, workspaceId: scopeWorkspaceId, boundTabId })
      : undefined;
    if (context.scope !== 'session') {
      const strip = this.host.getTabList().filter(isTabRecord);
      const scoped = context.scope !== 'global' || context.affiliatedOnly === true;
      let rows = scoped ? strip.filter(affiliatedOf) : strip;
      // Session-owned rows the projected strip drops (ephemeral agent
      // tabs) are topped up wholesale, not only the bound row: a tab this
      // session just created is already inside its authority, and the listing
      // that proves it must not wait for a rebind.
      if (sessionRecords && sessionRecords.length > 0) {
        const listed = new Set(rows.map((tab) => tab.id));
        rows = rows.concat(sessionRecords.filter(isTabRecord).filter((tab) => !listed.has(tab.id)));
      }
      return rows.map((tab) => ({
        ...withoutInlineFavicon(tab),
        affiliated: scoped || affiliatedOf(tab),
        ...(storefrontHostMatches(tab.url, storefrontOrigin) ? { storefrontMatch: true } : {}),
        isBoundTab: tab.id === boundTabId,
        isPrimaryTab: tab.id === boundTabId,
      }));
    }
    const records = sessionRecords ?? this.host.getTabList().filter(tab => isTabRecord(tab) && ownedIds.has(tab.id));
    // A session that owns nothing lists nothing: leaking the user's strip here would
    // invite operations this session is not allowed to perform. Callers that want
    // the whole window ask for it explicitly (all: true).
    return records.filter(isTabRecord).map((tab) => ({
      ...withoutInlineFavicon(tab),
      affiliated: affiliatedOf(tab),
      ...(storefrontHostMatches(tab.url, storefrontOrigin) ? { storefrontMatch: true } : {}),
      isBoundTab: tab.id === boundTabId,
      isPrimaryTab: tab.id === boundTabId,
    }));
  }

  /** `listTabs` plus the tab a session that lost its bound tab can rebind to without asking (see {@link resolveAutoBindCandidate}). */
  listTabsWithBinding(context: Parameters<BrowserControlPort['listTabs']>[0]): { tabs: unknown[]; autoBindCandidate?: string } {
    const tabs = this.listTabs(context);
    const autoBindCandidate = this.resolveAutoBindCandidate(context);
    return { tabs, ...(autoBindCandidate ? { autoBindCandidate } : {}) };
  }

  /**
   * The single in-scope tab on the project's storefront host, named only while the session's bound
   * tab is gone. No match, several matches, an unknown storefront or a live bound tab answer undefined:
   * the caller then rebinds explicitly instead of landing on a guess.
   */
  resolveAutoBindCandidate(context: Parameters<BrowserControlPort['listTabs']>[0]): string | undefined {
    const boundTabId = context.target?.tabId?.trim();
    const boundAlive = Boolean(boundTabId) && (this.host.hasTab
      ? this.host.hasTab(boundTabId)
      : (this.host.getTabList() || []).some((tab) => isTabRecord(tab) && tab.id === boundTabId));
    if (boundAlive || !this.host.getProjectStorefrontOrigin) return undefined;
    let rows: unknown[];
    try {
      rows = this.listTabRows({ ...context, scope: 'project', affiliatedOnly: false });
    } catch {
      return undefined;
    }
    return pickAutoBindCandidate(
      rows.filter(isTabRecord).map((row) => {
        const storefrontMatch = 'storefrontMatch' in row && row.storefrontMatch === true;
        const affiliated = 'affiliated' in row && row.affiliated === true;
        return { id: row.id, storefrontMatch: storefrontMatch && affiliated };
      }),
      false
    );
  }

  /**
   * Single-tab read with the same authority contract as `listTabs`: the id is
   * resolved through the standard seam (failover included), the row is emitted
   * in the listTabs shape, and a tab that exists but measures outside this
   * session's project/workspace scope is refused rather than described.
   */
  getTab(
    target: BrowserTarget | undefined,
    requestedTabId: string | undefined,
    context?: { projectId?: string; authenticatedProjectId?: string; authenticatedWorkspaceId?: string; originTerminalSessionId?: string }
  ): Record<string, unknown> {
    if (target) assertTarget(target);
    this.assertProjectSelectorWithinScope(context?.projectId, target, context?.authenticatedProjectId);
    const cleanId = typeof requestedTabId === 'string' ? requestedTabId.trim() : '';
    if (cleanId) {
      const stripHit = (this.host.getTabList?.() || []).filter(isTabRecord).find((row) => row.id === cleanId);
    }
    // An omitted id resolves the session's own bound tab through the same seam
    // every read uses, so an empty selector never escapes scope checks.
    const tabId = this.resolveTargetTab(target, cleanId.length > 0 ? cleanId : undefined, 'read');

    const boundTabId = target?.tabId;
    const scopeProjectId = context?.authenticatedProjectId || target?.projectId;
    const scopeWorkspaceId = context?.authenticatedWorkspaceId || target?.workspaceId;
    const ownedIds = new Set<string>(boundTabId && this.host.getManagedTabIds ? this.host.getManagedTabIds(boundTabId) : []);
    if (boundTabId) ownedIds.add(boundTabId);
    // Same measure listTabs applies to strip rows: session ownership always
    // qualifies, capsule rows need the authenticated project+workspace.
    const leaderDrivesRequested = Boolean(context?.originTerminalSessionId) && Boolean(this.host.leaderDrivesTab) && (() => {
      try { return this.host.leaderDrivesTab!(context!.originTerminalSessionId as string, tabId) === true; } catch { return false; }
    })();
    const inScope = ownedIds.has(tabId) || leaderDrivesRequested || (
      Boolean(this.host.resolveTabAffiliation) &&
      Boolean(scopeProjectId) &&
      Boolean(scopeWorkspaceId) &&
      (() => {
        const aff = this.host.resolveTabAffiliation!(tabId);
        return aff?.projectId === scopeProjectId && aff?.workspaceId === scopeWorkspaceId;
      })()
    );
    if (!inScope) {
      throw new CapabilityError(
        'POLICY_DENIED',
        `Tab '${tabId}' is outside this session's project/workspace scope; use anti.browser.tabs.list for the tabs this session may address. ${SHARE_TAB_GUIDANCE}`,
        { tabId, recovery: 'anti.browser.tabs.list', shareRecovery: SHARE_TAB_GUIDANCE, ...this.tabRefusalGuide(boundTabId) }
      );
    }
    const tab = this.tabRecord(tabId, boundTabId);
    if (!tab) {
      throw new CapabilityError('TARGET_STALE', `Tab '${tabId}' exists but no tab record is available for it`, staleDetails('tab-gone', { tabId }));
    }
    return {
      ...withoutInlineFavicon(tab),
      affiliated: true,
      isBoundTab: tab.id === boundTabId,
      isPrimaryTab: tab.id === boundTabId,
    };
  }

  /**
   * Why the session may not drive a tab: the unowned/foreign cause plus, when the host can say,
   * the owner relation and a bounded sample of the tabs the session does manage.
   */
  private tabMismatchDetails(boundTabId: string, requestedTabId: string, base: Record<string, unknown>): Record<string, unknown> {
    let ownership: Record<string, unknown> | undefined;
    try {
      ownership = this.host.describeTabOwnership?.(boundTabId, requestedTabId);
    } catch {
      ownership = undefined;
    }
    let managed: Set<string> | undefined;
    try {
      managed = this.host.getManagedTabIds?.(boundTabId);
    } catch {
      managed = undefined;
    }
    return {
      ...base,
      cause: 'not-in-session-pool',
      ...(managed ? { managedTabIds: [...managed].slice(0, 5), managedTotal: managed.size } : {}),
      ...(ownership ? { ownership } : {}),
      usableTabs: this.usableTabs(boundTabId),
      shareRecovery: SHARE_TAB_GUIDANCE,
    };
  }

  /**
   * The tabs this session may address, bound tab first, bounded: what a refusal about the wrong
   * tab has to show so the caller can pick a right one instead of guessing.
   */
  private usableTabs(boundTabId: string): UsableTab[] {
    return listUsableTabs(boundTabId, {
      managedTabIds: (bound) => this.host.getManagedTabIds?.(bound) ?? [],
      isLive: (id) => this.isTabLive(id),
      isAllowed: (bound, id) => (this.host.isTabAllowed ? this.host.isTabAllowed(bound, id) : true),
      urlOf: (id) => this.safeTabUrl(id),
    }, SESSION_TAB_QUOTA_SAMPLE_MAX);
  }

  /** Sentence naming the usable tabs and the call that opens one of the session's own. */
  private usableTabsNote(boundTabId: string): string {
    return describeUsableTabs(this.usableTabs(boundTabId));
  }

  private safeTabUrl(tabId: string): string | undefined {
    try {
      return this.host.getTabUrl?.(tabId) || undefined;
    } catch {
      return undefined;
    }
  }

  /** Session partition a tab runs in; a tab without an explicit partition shares `default`. */
  private tabPartition(tabId: string | undefined): string {
    if (!tabId) return DEFAULT_ANTI_BOT_PARTITION;
    try {
      // Ephemeral tabs are absent from the strip list; the session records carry them.
      const rows = [...(this.host.getSessionTabList?.(tabId) ?? []), ...(this.host.getTabList?.() ?? [])];
      const row = rows.filter(isTabRecord).find((tab) => tab.id === tabId);
      return typeof row?.partition === 'string' && row.partition ? row.partition : DEFAULT_ANTI_BOT_PARTITION;
    } catch {
      return DEFAULT_ANTI_BOT_PARTITION;
    }
  }

  /**
   * ANTI_BOT_CHALLENGE when `url` is a verification page the caller did not itself ask for;
   * the refusal also latches the host for the tab's partition so the next attempt fails fast.
   */
  private refuseAntiBot(url: string | undefined, tabId: string, requestedUrl?: string): CapabilityError | undefined {
    const refusal = antiBotRefusal(url, tabId, requestedUrl);
    const challenge = refusal ? classifyAntiBotUrl(url) : undefined;
    if (challenge) this.antiBotLatch.set(this.tabPartition(tabId), challenge, tabId);
    return refusal;
  }

  /**
   * Fails fast, without touching the host, when `url`'s host already served this partition a
   * verification page. The latch lifts when the tab that met the challenge now shows an ordinary
   * page on that host (the user cleared it by hand). `partitionTabId` names the tab whose
   * partition the navigation runs in; a request for a challenge page itself is never latched.
   */
  private assertAntiBotNotLatched(partitionTabId: string | undefined, url: string | undefined, tabId?: string): void {
    if (!isWebUrl(url) || classifyAntiBotUrl(url)) return;
    const partition = this.tabPartition(partitionTabId);
    const hit = this.antiBotLatch.check(partition, url);
    if (!hit) return;
    if (hit.tabIds.some((id) => isOrdinaryPageOnHost(this.safeTabUrl(id), hit.challenge.host))) {
      this.antiBotLatch.clear(partition, url);
      return;
    }
    throw antiBotChallengeError(hit.challenge, { ...(tabId ? { tabId } : {}), latched: true, retryAfterMs: hit.retryAfterMs });
  }

  /**
   * Converts the host's drain refusal into the wire error, keeping the host's `retryAfterMs`
   * and naming a recovery that does not rely on the blocked CDP queue.
   */
  private drainRefusal(err: unknown, tabId: string, paneId: 'desktop' | 'mobile' | undefined, operation: string): CapabilityError {
    const hostDetails: unknown = err instanceof Error && 'details' in err ? err.details : undefined;
    const details: Record<string, unknown> = hostDetails && typeof hostDetails === 'object' && !Array.isArray(hostDetails) ? Object.fromEntries(Object.entries(hostDetails)) : {};
    const retryAfterMs = typeof details.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) ? Math.max(0, Math.round(details.retryAfterMs)) : undefined;
    const recovery = typeof details.recovery === 'string' && details.recovery
      ? details.recovery
      : `${retryAfterMs !== undefined ? `Wait ${retryAfterMs}ms, then` : 'Wait a few seconds, then'} retry ${operation}. If the tab keeps refusing, close it with anti.browser.tabs.close and open a fresh one with anti.browser.tabs.create (closing does not use the blocked command queue).`;
    const message = err instanceof Error ? err.message : String(err);
    return new CapabilityError('TARGET_BUSY_DRAINING', message, {
      ...details,
      tabId,
      ...(paneId ? { paneId } : {}),
      operation,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      recovery,
    });
  }

  /**
   * A call that addresses no semantic `@eN` ref (a CSS selector, bare coordinates, a key press) resolves
   * against the live page when it runs, so the generation the caller observed has nothing to be stale
   * against: it is rebased onto the live generation of the tab it will hit and reports the rebase.
   * A call that names an `@eN` ref in any ref-carrying field keeps the full fence, because that ref
   * only exists on the document that minted it.
   */
  private rebaseUnlessSemanticRef(
    target: BrowserTarget | undefined,
    args: { tabId?: string }
  ): { target: BrowserTarget | undefined } & DocumentGenerationRebase {
    if (!target || !this.host.getDocumentGeneration || carriesSemanticRef(args)) return { target };
    const explicit = args.tabId?.trim();
    const candidate = explicit ? (this.host.resolveTargetTabId?.(explicit) ?? explicit) : target.tabId;
    if (!candidate) return { target };
    const live = this.host.getDocumentGeneration(candidate);
    if (typeof live !== 'number' || !Number.isFinite(live) || live < 1 || live === target.documentGeneration) return { target };
    // A drifted generation on a verification page is the challenge, not a page that merely changed: never rebase past it.
    const challenge = this.refuseAntiBot(this.safeTabUrl(candidate), candidate);
    if (challenge) throw challenge;
    return { target: { ...target, documentGeneration: live }, documentGenerationRebased: { from: target.documentGeneration, to: live } };
  }

  private withRebase<T extends object>(result: T, fenced: DocumentGenerationRebase): T & DocumentGenerationRebase {
    return fenced.documentGenerationRebased ? { ...result, documentGenerationRebased: fenced.documentGenerationRebased } : result;
  }

  async listProjects(query?: ProjectListQuery): Promise<ProjectListResult> {
    if (typeof this.host.listProjects !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'listProjects is not supported by host');
    }
    return await this.host.listProjects(query);
  }

  /**
   * Makes sure a session that has not bound a tab yet still has a window to create its first tab
   * in. A request for a real http(s) page is web work: the project's window is opened (or the
   * hidden one holding the bound tab surfaced) without taking focus. A blank tab is bookkeeping,
   * not a reason to put a window on screen, so it opens the window hidden or leaves it alone.
   * A session already bound to a tab has a host by definition, and a call with no known project
   * has nothing to open.
   */
  private resolveEffectiveProjectId(
    authenticatedProjectId: string | undefined,
    targetProjectId: string | undefined,
    requestedProjectId: string | undefined,
  ): string | undefined {
    const asRealProject = (id: string | undefined): string | undefined => {
      const clean = typeof id === 'string' ? id.trim() : '';
      return clean && clean !== CONTROL_PLANE_DEFAULT_PROJECT_ID && clean !== 'default-project' ? clean : undefined;
    };
    // A session bound to a real project keeps its authenticated scope (never widens to a foreign project).
    const scoped = asRealProject(authenticatedProjectId) ?? asRealProject(targetProjectId);
    if (scoped) return scoped;
    const requested = typeof requestedProjectId === 'string' ? requestedProjectId.trim() : '';
    return requested || undefined;
  }

  async ensureHostForNewTab(context?: {
    target?: BrowserTarget;
    authenticatedProjectId?: string;
    requestedProjectId?: string;
    workspacePath?: unknown;
    url?: string;
    attachmentId?: string;
  }): Promise<string | undefined> {
    const visible = isWebUrl(context?.url);
    const boundTabId = context?.target?.tabId;
    if (boundTabId) {
      if (visible) this.host.surfaceTabWindow?.(boundTabId);
      return undefined;
    }

    let projectId = this.resolveEffectiveProjectId(context?.authenticatedProjectId, context?.target?.projectId, undefined);
    if (!projectId) {
      const requested = typeof context?.requestedProjectId === 'string' ? context.requestedProjectId.trim() : '';
      if (requested) {
        projectId = requested;
      } else if (context?.workspacePath !== undefined) {
        const rawPath = typeof context.workspacePath === 'string' ? context.workspacePath.trim() : '';
        if (!rawPath) {
          throw new CapabilityError(
            'INVALID_ARGUMENT',
            'anti.browser.tabs.create: workspacePath must be a non-empty existing directory path',
            { workspacePath: context.workspacePath },
          );
        }
        const resolved = typeof this.host.resolveProjectForWorkspace === 'function'
          ? await this.host.resolveProjectForWorkspace(rawPath)
          : null;
        if (!resolved || !resolved.projectId) {
          throw new CapabilityError(
            'INVALID_ARGUMENT',
            `anti.browser.tabs.create: workspacePath '${rawPath}' does not exist or is not a directory`,
            { workspacePath: rawPath },
          );
        }
        projectId = resolved.projectId;
      } else if (visible && typeof this.host.resolveProjectForUrl === 'function') {
        const matched = await this.host.resolveProjectForUrl(context!.url!.trim());
        if (typeof matched === 'string' && matched.trim() && matched !== CONTROL_PLANE_DEFAULT_PROJECT_ID && matched !== 'default-project') {
          projectId = matched.trim();
        }
      }
    }

    if (!projectId) return undefined;
    if (typeof this.host.ensureProjectTabHost === 'function') {
      await this.host.ensureProjectTabHost(projectId, { visible });
    }
    return projectId;
  }

  async navigate(target: BrowserTarget, url: string, explicitTabId?: string, options?: NavigationOptions): Promise<{ navigated: boolean; target: BrowserTarget; loadState?: NavigationLoadState; committedUrl?: string; redirectChain?: string[]; dialog?: JsDialogDescription; timedOut?: boolean; readyState?: string }> {
    const tabId = this.resolveTargetTab(target, explicitTabId, 'read');
    const outcome = await this.navigateTab(tabId, url, options);
    // A `beforeunload` prompt holds the navigation until it is answered; the caller gets the prompt.
    if (outcome.dialog) return { navigated: false, target, dialog: outcome.dialog };
    // The returned target IS the authority contract callers feed into the next call and into
    // target assertions, so it must describe the SETTLED tab. Only `documentGeneration` used to
    // be re-stamped after the load completed, which left `url` as whatever the authority record
    // was bound with — a fossil the navigation had just invalidated. Re-read the settled URL
    // from the tab this call actually navigated (the same authorized tabId, never an ambient
    // target). When the live read is unavailable, omit `url` rather than assert a value this
    // call cannot stand behind.
    const settledTarget: BrowserTarget = { ...target, tabId, documentGeneration: outcome.documentGeneration ?? target.documentGeneration };
    if (outcome.committedUrl) settledTarget.url = outcome.committedUrl;
    else delete settledTarget.url;
    return {
      navigated: outcome.navigated,
      target: settledTarget,
      loadState: outcome.loadState,
      ...(outcome.committedUrl ? { committedUrl: outcome.committedUrl } : {}),
      ...(outcome.redirectChain ? { redirectChain: outcome.redirectChain } : {}),
      ...(outcome.timedOut ? { timedOut: true as const } : {}),
      ...(outcome.readyState ? { readyState: outcome.readyState } : {}),
    };
  }

  /**
   * The navigation itself, addressed to a tab id the caller already resolved. It answers what the
   * tab measured and nothing about the caller's authority record, because a caller that has just
   * created a tab holds only its id (an agent replacing a closed bound tab); `navigate` stamps the
   * caller's target around this outcome, and a create path reports the tab and its settled URL.
   */
  private async navigateTab(tabId: string, url: string, options?: NavigationOptions): Promise<NavigationTabOutcome> {
    const navigationUrl = typeof url === 'string' ? url.trim() : '';
    // about:blank is the clean-slate reset with no origin. A `file:` document is admitted only
    // when it is an existing regular file inside the session's workspace; javascript:, data:
    // and every other about: page stay refused.
    let admittedLocalFilePath: string | undefined;
    let resolvedNavigationUrl = navigationUrl;
    if (isLocalFileNavigationUrl(navigationUrl)) {
      const admitted = await this.admitLocalFileNavigation(navigationUrl, options?.localFileRoot);
      admittedLocalFilePath = admitted.path;
      resolvedNavigationUrl = admitted.fileUrl;
    } else if (!(navigationUrl === 'about:blank' || /^https?:\/\//i.test(navigationUrl))) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Navigation requires an http(s) URL or about:blank; a local page must be a file: URL inside the workspace root, and a file outside it must ${LOCAL_FILE_SERVE_HINT}`,
        { requestedUrl: navigationUrl, accepted: ['http(s)://', 'about:blank', 'file: inside the workspace root'], localFileServeHint: LOCAL_FILE_SERVE_HINT }
      );
    }
    // Navigating to a real document is web work: a window that holds the tab off-screen is shown.
    if (isWebUrl(resolvedNavigationUrl) || admittedLocalFilePath) this.host.surfaceTabWindow?.(tabId);
    const requestedTimeoutMs = options?.timeoutMs;
    const navigationTimeoutMs = typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
      ? Math.min(Math.floor(requestedTimeoutMs), NAVIGATE_TIMEOUT_CEILING_MS)
      : undefined;
    const waitForQuiet = options?.waitUntil === 'dom-stable';
    const waitUntil = options?.waitUntil === 'dom-stable' || (!options?.waitUntil && options?.waitForSelector)
      ? 'domcontentloaded' : options?.waitUntil;
    const deadline = Date.now() + (navigationTimeoutMs ?? 20_000);
    if (waitUntil !== undefined && !NAVIGATION_WAIT_UNTIL_LOAD_STATE[waitUntil]) {
      throw new CapabilityError('INVALID_ARGUMENT', `waitUntil must be one of ${Object.keys(NAVIGATION_WAIT_UNTIL_LOAD_STATE).join(', ')}, got ${JSON.stringify(waitUntil)}`, { validWaitUntil: Object.keys(NAVIGATION_WAIT_UNTIL_LOAD_STATE) });
    }
    this.assertAntiBotNotLatched(tabId, resolvedNavigationUrl, tabId);
    const urlBefore = this.safeTabUrl(tabId);
    // The default (`load`) keeps the plain timeout argument: only an explicit earlier `waitUntil` needs the host's lifecycle waiter.
    const hostWaitBase = waitUntil !== undefined && waitUntil !== 'load' ? { timeoutMs: navigationTimeoutMs, waitUntil } : navigationTimeoutMs;
    const hostWait = admittedLocalFilePath
      ? { ...(typeof hostWaitBase === 'number' ? { timeoutMs: hostWaitBase } : hostWaitBase), admittedLocalFilePath }
      : hostWaitBase;
    const navigation = Promise.resolve(typeof this.host.navigateAndWait === 'function'
      ? this.host.navigateAndWait(tabId, resolvedNavigationUrl, hostWait)
      : this.host.navigate(tabId, resolvedNavigationUrl));
    const settled = await this.untilJsDialog(tabId, undefined, navigation);
    // A `beforeunload` prompt holds the navigation until it is answered; the caller gets the prompt.
    if ('dialog' in settled) return { navigated: false, dialog: settled.dialog };
    const navigated = settled.value;
    if (!navigated) {
      const failure = typeof this.host.getLastNavigationFailure === 'function'
        ? this.host.getLastNavigationFailure(tabId)
        : undefined;
      const failureCause = failure?.cause || (failure?.timedOut ? 'NAVIGATION_TIMEOUT' : 'TARGET_STALE');
      const message = failure?.message || 'Navigation failed or timed out before a load-complete document was available';
      // The recorded cause IS the error code: NAVIGATION_* / LOAD_FAILED are
      // wire codes produced by the host's navigation waiter, not stale-target
      // detections. Capability codes serialize as arbitrary strings (cf. the
      // 'X as unknown as CapabilityErrorCode' convention in native-tab-host),
      // so they travel unmodified through the union type. Reporting a
      // navigation timeout as TARGET_STALE sent clients down the rebind path
      // for a tab that was still alive. TARGET_STALE remains only for the
      // no-record path, where the host could not classify the miss at all.
      const liveUrl = await this.getLiveTabUrl(tabId).catch(() => '');
      const challenge = this.refuseAntiBot(liveUrl, tabId, resolvedNavigationUrl);
      if (challenge) throw challenge;
      // A load waiter that timed out on a document that had already committed is not a failed
      // navigation: agent-facing callers get the state the tab reached so a usable page is not
      // thrown away, while internal callers (no `softTimeout`) keep the typed refusal.
      if (options?.softTimeout && (failureCause === 'NAVIGATION_TIMEOUT' || failureCause === 'NAVIGATION_START_TIMEOUT')) {
        const soft = await this.softNavigationOutcome(tabId, resolvedNavigationUrl, urlBefore, 1, failureCause);
        if (soft) return soft;
      }
      const details = failureCause === 'TARGET_STALE'
        ? staleDetails(liveUrl && liveUrl !== urlBefore ? 'navigated-away' : 'tab-gone', { tabId })
        : { ...navigationOutcomeDetails(urlBefore, liveUrl, tabId), ...(failure?.timedOut ? { loadState: 'timeout' as const } : {}), ...(liveUrl && liveUrl !== urlBefore ? { committedUrl: liveUrl } : {}) };
      throw new CapabilityError(failureCause as CapabilityErrorCode, `[${failureCause}] ${message}`, details);
    }
    const docGen = typeof this.host.getSemanticDocumentGeneration === 'function'
      ? this.host.getSemanticDocumentGeneration(tabId)
      : (this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : 1);
    // Re-read the settled URL from the tab this call actually navigated (the same authorized
    // tabId, never an ambient target). When the live read is unavailable, report no URL rather
    // than assert a value this call cannot stand behind.
    const settledUrl = await this.getLiveTabUrl(tabId).catch(() => '');
    // The site served a verification page instead of the requested document: say so, once.
    const challenge = this.refuseAntiBot(settledUrl, tabId, resolvedNavigationUrl);
    if (challenge) throw challenge;
    if (options?.waitForSelector || waitForQuiet) {
      const waitFor = async (params: BrowserWaitParams) => {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          const result = await this.waitOnTab(tabId, { documentGeneration: docGen }, { ...params, timeoutMs: remaining }, 'desktop', options?.signal);
          if (result.satisfied && Date.now() <= deadline) return;
        }
        throw new CapabilityError('LEASE_EXPIRED', 'Navigation did not reach ' + params.condition, { deadline: 'wait', tabId, ...params });
      };
      if (options?.waitForSelector) await waitFor({ condition: 'selector', selector: options.waitForSelector });
      if (waitForQuiet) await waitFor({ condition: 'dom-stable' });
    }
    const redirectChain = this.getTabRedirectChain(tabId);
    return {
      navigated: true,
      documentGeneration: docGen,
      loadState: NAVIGATION_WAIT_UNTIL_LOAD_STATE[waitUntil ?? 'load'],
      ...(settledUrl ? { committedUrl: settledUrl } : {}),
      ...(redirectChain.length > 1 ? { redirectChain } : {}),
    };
  }

  /**
   * Confines a `file:` navigation to the session's workspace: the URL must name an existing
   * regular file, no segment on the way may be a reparse point, and the real path must sit under
   * the root. The host is handed the canonical path, never a caller-spelled one.
   */
  private async admitLocalFileNavigation(url: string, root: string | undefined): Promise<{ path: string; fileUrl: string }> {
    const refuse = (reason: string, details: Record<string, unknown> = {}): CapabilityError =>
      new CapabilityError(
        'INVALID_ARGUMENT',
        `file: navigation is limited to an existing regular file inside the workspace root: ${reason}. A file outside the workspace must ${LOCAL_FILE_SERVE_HINT}`,
        { requestedUrl: url, ...(root ? { root } : {}), failedCheck: 'localFileNavigation', localFileServeHint: LOCAL_FILE_SERVE_HINT, ...details }
      );
    if (!root || !root.trim()) throw refuse('this session has no workspace root to confine it to');
    let target: string;
    try {
      target = fileURLToPath(url.trim());
    } catch {
      throw refuse('the URL does not name a local file path');
    }
    let isFile = false;
    try {
      isFile = (await fs.stat(target)).isFile();
    } catch {
      throw refuse(`'${target}' does not exist or is not readable`, { path: target });
    }
    if (!isFile) throw refuse(`'${target}' is not a regular file`, { path: target });
    try {
      // Both checks run on the caller's spelling, before any canonicalisation: a junction that
      // resolves back inside the root is still a path a local document must not be loaded through.
      assertNoReparseTraversal(root, target);
      assertWorkspaceContained(root, target);
    } catch (err) {
      if (err instanceof CapabilityError && err.code === 'OUTSIDE_WORKSPACE') throw refuse(err.message, { path: target, cause: 'OUTSIDE_WORKSPACE' });
      throw err;
    }
    const resolved = path.resolve(target);
    assertPathNotLegacyPrivate(resolved);
    return { path: resolved, fileUrl: pathToFileURL(resolved).href };
  }

  /**
   * The tab's live document facts, read with one bounded evaluation: the URL it is on, how far
   * its load got, and whether Chromium is showing an error interstitial. Undefined when the tab
   * cannot answer, so a caller never reads silence as success.
   */
  private async readDocumentState(tabId: string): Promise<{ url: string; readyState: string; errorPage: boolean } | undefined> {
    if (typeof this.host.evalJs !== 'function') return undefined;
    const raw = await raceWithTimeout(
      Promise.resolve(this.host.evalJs(
        '({ url: document.location.href, readyState: document.readyState, errorPage: document.location.protocol === "chrome-error:" })',
        tabId
      )).catch(() => null),
      DOCUMENT_STATE_PROBE_BOUND_MS,
      () => null
    );
    if (!raw || typeof raw !== 'object') return undefined;
    const record = raw as Record<string, unknown>;
    if (typeof record.url !== 'string' || !record.url) return undefined;
    return { url: record.url, readyState: typeof record.readyState === 'string' ? record.readyState : '', errorPage: record.errorPage === true };
  }

  /**
   * A navigation whose load waiter timed out but whose document did commit to the requested URL
   * and is at least `interactive` answered: the page is usable. Anything short of that — no
   * commit, an error interstitial, a different document — stays undefined so the caller's typed
   * refusal is what the throw path reports.
   */
  private async softNavigationOutcome(
    tabId: string,
    requestedUrl: string,
    urlBefore: string | undefined,
    fallbackDocumentGeneration: number,
    failureCause?: string
  ): Promise<NavigationTabOutcome | undefined> {
    const state = await this.readDocumentState(tabId);
    if (!state || state.errorPage) return undefined;
    if (state.readyState !== 'interactive' && state.readyState !== 'complete') return undefined;
    if (/^chrome-error:/i.test(state.url)) return undefined;
    if (/^about:blank$/i.test(state.url) && !/^about:blank$/i.test(requestedUrl.trim())) return undefined;
    // If the tab never left the previous document while a different URL was requested,
    // never report a timed-out navigation as succeeded.
    if (urlBefore && sameDocumentUrl(state.url, urlBefore) && !sameDocumentUrl(requestedUrl, urlBefore)) {
      return undefined;
    }
    const chain = this.getTabRedirectChain(tabId);
    const tail = chain.length > 0 ? chain[chain.length - 1] : '';
    const tailMatchesNewTarget = Boolean(
      tail &&
      (!urlBefore || !sameDocumentUrl(tail, urlBefore) || sameDocumentUrl(requestedUrl, urlBefore)) &&
      (sameDocumentUrl(state.url, tail) || sameDocumentIgnoringTrackingQuery(state.url, tail))
    );
    const matchesTarget =
      sameDocumentUrl(state.url, requestedUrl) ||
      sameDocumentIgnoringTrackingQuery(state.url, requestedUrl) ||
      tailMatchesNewTarget;
    const leftPreviousDocument = Boolean(
      failureCause !== 'NAVIGATION_START_TIMEOUT' &&
      urlBefore &&
      !sameDocumentUrl(state.url, urlBefore) &&
      /^https?:/i.test(state.url)
    );
    if (!matchesTarget && !leftPreviousDocument) return undefined;
    const challenge = this.refuseAntiBot(state.url, tabId, requestedUrl);
    if (challenge) throw challenge;
    const docGen = typeof this.host.getSemanticDocumentGeneration === 'function'
      ? this.host.getSemanticDocumentGeneration(tabId)
      : (this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : fallbackDocumentGeneration);
    return {
      navigated: true,
      documentGeneration: docGen,
      loadState: 'timeout',
      timedOut: true,
      readyState: state.readyState,
      committedUrl: state.url,
      ...(chain.length > 1 ? { redirectChain: chain } : {}),
    };
  }

  /**
   * The reload counterpart: the host recorded *its own* timeout for this reload (a record from
   * before the call is not evidence about it) and the same document is at least `interactive`.
   */
  private async softReloadOutcome(
    tabId: string,
    urlBefore: string | undefined,
    failureBefore: { cause: string; message: string; timedOut: boolean } | undefined,
    target: BrowserTarget
  ): Promise<{ reloaded: true; target: BrowserTarget; urlBefore: string; urlAfter: string; redirected: boolean; timedOut: true; readyState: string } | undefined> {
    if (!urlBefore) return undefined;
    const failure = this.host.getLastNavigationFailure?.(tabId);
    if (!failure || failure === failureBefore || failure.timedOut !== true) return undefined;
    const state = await this.readDocumentState(tabId);
    if (!state || state.errorPage) return undefined;
    if (state.readyState !== 'interactive' && state.readyState !== 'complete') return undefined;
    const chain = this.getTabRedirectChain(tabId);
    const tail = chain.length > 0 ? chain[chain.length - 1] : '';
    if (!sameDocumentUrl(state.url, urlBefore) && !(tail && sameDocumentUrl(state.url, tail))) return undefined;
    const docGen = typeof this.host.getSemanticDocumentGeneration === 'function'
      ? this.host.getSemanticDocumentGeneration(tabId)
      : (this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1));
    return {
      reloaded: true,
      target: { ...target, tabId, documentGeneration: docGen, url: state.url },
      urlBefore,
      urlAfter: state.url,
      redirected: !sameDocumentUrl(state.url, urlBefore),
      timedOut: true,
      readyState: state.readyState,
    };
  }


  private closableTabIds(boundTabId: string, counted?: Iterable<string>): string[] {
    const candidates = new Set<string>(counted ?? []);
    for (const row of this.host.getTabList?.() ?? []) {
      if (isTabRecord(row)) candidates.add(row.id);
    }
    const closable: string[] = [];
    for (const id of candidates) {
      if (id === boundTabId) continue;
      if (this.host.isTabAllowed && !this.host.isTabAllowed(boundTabId, id)) continue;
      closable.push(id);
      if (closable.length >= SESSION_TAB_QUOTA_SAMPLE_MAX) break;
    }
    return closable;
  }

  /**
   * Settles with `work`'s value, or with the JavaScript dialog the tab opens first. The work itself
   * keeps running behind the dialog and resumes once it is answered; only the caller stops waiting.
   */
  private async untilJsDialog<T>(tabId: string, paneId: 'desktop' | 'mobile' | undefined, work: Promise<T>): Promise<{ value: T } | { dialog: JsDialogDescription }> {
    const host = this.host;
    if (typeof host.getOpenJsDialog !== 'function') return { value: await work };
    const { promise: dialogSeen, resolve } = Promise.withResolvers<{ dialog: JsDialogDescription }>();
    let timer: NodeJS.Timeout | undefined;
    const poll = (): void => {
      const dialog = host.getOpenJsDialog!(tabId, paneId);
      if (dialog) resolve({ dialog });
      else timer = setTimeout(poll, 100);
    };
    poll();
    try {
      return await Promise.race([work.then((value) => ({ value })), dialogSeen]);
    } finally {
      clearTimeout(timer);
    }
  }

  public async getLiveTabUrl(tabId: string): Promise<string> {
    const liveUrl = this.safeTabUrl(tabId);
    if (liveUrl) return liveUrl;
    const matchUrl = (tabs: unknown): string | undefined => {
      if (!Array.isArray(tabs)) return undefined;
      // Bind the found row to an explicit `Record<string, unknown> | undefined` instead of letting
      // `Array.prototype.find` on an `unknown`-narrowed array infer a widened element type: reading
      // `.url` off that shape yields `{} | undefined`, which cannot satisfy this function's
      // `string | undefined` return. Validate the value to a non-empty string before returning it.
      const match = (tabs as unknown[]).find(
        (t: unknown) => !!t && typeof t === 'object' && (t as Record<string, unknown>).id === tabId,
      ) as Record<string, unknown> | undefined;
      const url = match?.url;
      return typeof url === 'string' && url.length > 0 ? url : undefined;
    };
    try {
      const fromStrip = matchUrl(typeof this.host.getTabList === 'function' ? this.host.getTabList() : []);
      if (fromStrip) return fromStrip;
    } catch {}
    try {
      // `getTabList` projects the user's tab strip and deliberately excludes the
      // ephemeral tabs the agent plane creates — which is exactly what a session's
      // dedicated agent tab is (see resolveTargetTab's auto-provision branch). Consult the
      // session-scoped record before falling back to an in-page read, or a target
      // reports no URL at all.
      const fromSession = typeof this.host.getSessionTabList === 'function' ? matchUrl(this.host.getSessionTabList(tabId)) : undefined;
      if (fromSession) return fromSession;
    } catch {}
    try {
      if (typeof this.host.evalJs === 'function') {
        const live = await this.host.evalJs('window.location.href', tabId);
        if (typeof live === 'string' && live) return live;
      }
    } catch {}
    return '';
  }

  public getTabRedirectChain(tabId: string): string[] {
    if (typeof this.host.getRedirectChain === 'function') {
      const chain = this.host.getRedirectChain(tabId);
      if (Array.isArray(chain)) return chain;
    }
    return [];
  }

  async reload(target: BrowserTarget, explicitTabId?: string, options?: { ownedReloadToken?: string; timeoutMs?: number; softTimeout?: boolean }): Promise<{ reloaded: boolean; target: BrowserTarget; urlBefore?: string; urlAfter?: string; redirected?: boolean; timedOut?: boolean; readyState?: string }> {
    const tabId = this.resolveTargetTab(target, explicitTabId, 'read');
    // Read before the reload so a timeout record left by an earlier navigation is never read as
    // this reload's own failure.
    const failureBefore = this.host.getLastNavigationFailure?.(tabId);
    const urlBefore = await this.getLiveTabUrl(tabId) || undefined;

    const reloaded = typeof this.host.reloadAndWait === 'function'
      ? await this.host.reloadAndWait(tabId, options?.timeoutMs, options)
      : await this.host.reload(tabId, options);
    if (!reloaded) {
      const liveUrl = await this.getLiveTabUrl(tabId).catch(() => '');
      const challenge = this.refuseAntiBot(liveUrl, tabId, urlBefore);
      if (challenge) throw challenge;
      // A load waiter that timed out on the same document that came back at least interactive is
      // a usable page, not a failed reload; internal callers keep the typed refusal.
      if (options?.softTimeout) {
        const soft = await this.softReloadOutcome(tabId, urlBefore, failureBefore, target);
        if (soft) return soft;
      }
      throw new CapabilityError(
        'TARGET_STALE',
        'Reload failed or timed out before a load-complete document was available',
        staleDetails(liveUrl && urlBefore && liveUrl !== urlBefore ? 'navigated-away' : 'tab-gone', {
          tabId,
          canRebind: true,
          recovery: 'anti.browser.rebind_target',
        })
      );
    }

    const urlAfter = await this.getLiveTabUrl(tabId) || undefined;
    const reloadChallenge = this.refuseAntiBot(urlAfter, tabId, urlBefore);
    if (reloadChallenge) throw reloadChallenge;

    const docGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1);
    const redirected = (urlBefore && urlAfter && urlBefore !== urlAfter) ? true : false;
    // Same contract as navigate: the returned target must describe the settled tab, not the
    // binding we were handed. `urlAfter` is already read live above; when it could not be read,
    // omit `url` instead of echoing the pre-reload URL.
    const settledTarget: BrowserTarget = { ...target, tabId, documentGeneration: docGen };
    if (urlAfter) settledTarget.url = urlAfter;
    else delete settledTarget.url;
    return {
      reloaded: true,
      target: settledTarget,
      ...(urlBefore ? { urlBefore } : {}),
      ...(urlAfter ? { urlAfter } : {}),
      ...(urlBefore && urlAfter ? { redirected } : {}),
    };
  }

  /**
   * Explicit opt-in capability: reloads an isolated offline/local clone tab inside
   * a strict Zero-External-Network Denial transaction (CDP Fetch.requestPaused).
   * Does NOT affect generic remote storefront reload or normal theme.qa_validate.
   */
  async reloadZeroNetwork(
    target: BrowserTarget,
    explicitTabId?: string
  ): Promise<{
    reloaded: boolean;
    target: BrowserTarget;
    blockedUrls: string[];
    blockedCount: number;
    verifiedOffline: boolean;
  }> {
    const tabId = this.resolveTargetTab(target, explicitTabId, 'lifecycle');

    // Local-origin guard: verify current tab URL is an allowed local origin before executing zero-network reload
    let currentUrl: string | undefined;
    try {
      const tabs = typeof this.host.getTabList === 'function' ? this.host.getTabList() : [];
      const match = Array.isArray(tabs) ? tabs.find((t: any) => t && typeof t === 'object' && t.id === tabId) : undefined;
      if (match && typeof (match as any).url === 'string') {
        currentUrl = (match as any).url;
      } else if (typeof this.host.evalJs === 'function') {
        currentUrl = String(await this.host.evalJs('window.location.href', tabId) || '') || undefined;
      }
    } catch {}

    if (!currentUrl) {
      throw new CapabilityError('INVALID_ARGUMENT', `Unable to determine current URL for zero-network reload on tab "${tabId}"`);
    }

    const urlClassification = classifyNetworkUrl(currentUrl);
    if (urlClassification.action !== 'allow') {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Zero-network reload is restricted to verified local origins (localhost, 127.0.0.1, file). Target tab URL "${currentUrl}" is an external domain.`
      );
    }

    const dbg = typeof this.host.getTabDebugger === 'function' ? this.host.getTabDebugger(tabId) : undefined;
    if (!dbg) {
      throw new CapabilityError(
        'CAPABILITY_NOT_FOUND',
        `CDP Debugger interface is not available for zero-network reload on tab "${tabId}"`
      );
    }

    const { result, blockedUrls } = await withZeroNetworkDenialTransaction(dbg, async () => {
      const reloaded = typeof this.host.reloadAndWait === 'function'
        ? await this.host.reloadAndWait(tabId)
        : await this.host.reload(tabId);
      if (!reloaded) {
        throw new CapabilityError('TARGET_STALE', 'Zero-network reload failed before a load-complete document was available', staleDetails('tab-gone', { tabId }));
      }
      return reloaded;
    });

    const docGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1);

    // Same contract as navigate: report the settled tab, not the binding we were handed, and
    // omit `url` when the live read cannot back it.
    const settledUrl = await this.getLiveTabUrl(tabId).catch(() => '');
    const settledTarget: BrowserTarget = { ...target, tabId, documentGeneration: docGen };
    if (settledUrl) settledTarget.url = settledUrl;
    else delete settledTarget.url;

    return {
      reloaded: result,
      target: settledTarget,
      blockedUrls,
      blockedCount: blockedUrls.length,
      verifiedOffline: blockedUrls.length === 0,
    };
  }

  async dom(target: BrowserTarget, runId: string, attemptId: string, selector?: string, explicitTabId?: string, paneId?: 'desktop' | 'mobile'): Promise<ArtifactRef | string> {
    const tabId = this.resolveTargetTab(target, explicitTabId);
    return this.passivePool.execute(tabId, async () => {
      const html = await this.host.getDom(selector, tabId, paneId);
      return this.artifacts ? await this.stageArtifact({ kind: 'dom', mime: 'text/html', data: html, runId, attemptId, projectId: target.projectId, workspaceId: target.workspaceId, maxBytes: 8 * 1024 * 1024 }) : limit(html, 8 * 1024 * 1024);
    }, { tier: 'lightweight' });
  }
  async dumpDom(
    target: BrowserTarget,
    outputPath: string,
    options?: { selector?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; clean?: boolean; stripLivewire?: boolean; materialize?: boolean; materializeDataSrc?: boolean }
  ): Promise<{ path: string; byteCount: number; nodeCount: number; tabId: string }> {
    const tabId = this.resolveTargetTab(target, options?.tabId);
    return this.passivePool.execute(tabId, async () => {
      if (options?.materialize !== false) {
        let materialization: { materialized?: boolean; unmaterialized?: number; imagesStillPending?: number } | null;
        try {
          materialization = (await this.host.evalJs(buildReferenceMaterializationScript({ materializeDataSrc: options?.materializeDataSrc === true }), tabId, options?.paneId, false, REFERENCE_MATERIALIZATION_BOUND_MS)) as typeof materialization;
        } catch (error) {
          throw new CapabilityError('REFERENCE_MATERIALIZATION_INCOMPLETE', `DOM export materialization failed on tab '${tabId}': ${error instanceof Error ? error.message : String(error)}`, { tabId, cause: 'eval-failed' });
        }
        if (!materialization || typeof materialization !== 'object' || materialization.materialized !== true) {
          // A loader that only swaps data-src on user interaction leaves the walk
          // with unmaterialized images it cannot fix by scrolling; name the count
          // and the opt-in that swaps them, so the retry is one call away.
          const unmaterialized = materialization?.unmaterialized ?? 'unmeasured';
          const pending = materialization?.imagesStillPending ?? 'unmeasured';
          const remedy = options?.materializeDataSrc === true
            ? 'images are still pending after the data-src swap; wait for the page or retry'
            : 'retry with materializeDataSrc:true to swap data-src/data-srcset into live sources before exporting';
          throw new CapabilityError('REFERENCE_MATERIALIZATION_INCOMPLETE', `DOM export materialization did not complete on tab '${tabId}' (unmaterialized=${unmaterialized}, pending=${pending}); no file was written. Remedy: ${remedy}`, { tabId, cause: 'walk-empty', unmaterialized: materialization?.unmaterialized, imagesStillPending: materialization?.imagesStillPending });
        }
      }
      const shouldClean = options?.clean !== false || options?.stripLivewire === true;
      let rawResult: unknown;
      if (shouldClean) {
        const script = buildTreeWalkerSanitizerScript({
          selector: options?.selector,
          stripLivewire: options?.stripLivewire !== false,
        });
        rawResult = await this.host.evalJs(script, tabId, options?.paneId);
      } else {
        rawResult = await this.host.getDom(options?.selector, tabId, options?.paneId);
      }

      if (rawResult && typeof rawResult === 'object' && '__error' in rawResult) {
        const errorObj = rawResult;
        const errMsg = 'message' in errorObj && typeof errorObj.message === 'string' ? errorObj.message : 'Evaluation error';
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `DOM dump script execution failed: ${errMsg}`
        );
      }
      const html = typeof rawResult === 'string' ? rawResult : '';
      const absolutePath = path.isAbsolute(outputPath)
        ? outputPath
        : path.resolve(outputPath);

      const targetDir = path.dirname(absolutePath);
      await fs.mkdir(targetDir, { recursive: true });

      const tempPath = path.join(targetDir, `.antifan-${crypto.randomUUID()}.tmp`);
      const buffer = Buffer.from(html, 'utf8');
      await fs.writeFile(tempPath, buffer);

      try {
        let renamed = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await fs.rename(tempPath, absolutePath);
            renamed = true;
            break;
          } catch (err: unknown) {
            const isLocked = err && typeof err === 'object' && 'code' in err && (err.code === 'EPERM' || err.code === 'EBUSY');
            if (attempt === 2 || !isLocked) {
              break;
            }
            await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          }
        }

        if (!renamed) {
          await fs.writeFile(absolutePath, buffer);
        }
      } finally {
        await fs.unlink(tempPath).catch(() => {});
      }

      const nodeCount = (html.match(/<[a-zA-Z0-9-]+/g) || []).length;
      return {
        path: outputPath,
        byteCount: buffer.length,
        nodeCount,
        tabId,
      };
    });
  }

  /**
   * Canonical reference capture: bring a live page into the state a comparison
   * will actually rasterize (lazily-mounted content materialized, then settled),
   * then stage the settled DOM and, on request, a viewport screenshot. A DOM
   * staged before this call describes a page the comparator never sees.
   */
  async referenceCapture(
    target: BrowserTarget,
    runId: string,
    attemptId: string,
    params: { tabId?: string; paneId?: 'desktop' | 'mobile'; selector?: string; screenshot?: boolean; format?: 'png' | 'jpeg'; quality?: number; materializeDataSrc?: boolean } = {},
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const tabId = this.resolveTargetTab(target, params.tabId);
    const effectivePane = params.paneId || 'desktop';
    // One pool slot at a time: the pool counts concurrent operations per tab and
    // refuses above its ceiling, so a reference capture must not hold a slot
    // while calling primitives that take their own.
    const materializationProbe = await this.passivePool.execute(tabId, async () => {
      await this.assertRenderSurface(tabId, effectivePane, 'anti.reference.capture');
      // The walk declares its own budget, so the in-page execution guard has to
      // be told about it: a caller-side race alone would report a bound the
      // script was never allowed to reach.
      const probe = await raceWithTimeout(
        this.host.evalJs(buildReferenceMaterializationScript({ materializeDataSrc: params.materializeDataSrc === true }), tabId, params.paneId, false, REFERENCE_MATERIALIZATION_BOUND_MS)
          .then((raw) => ({ walked: raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null, evalError: undefined as string | undefined }))
          .catch((err: unknown) => ({ walked: null, evalError: err instanceof Error ? err.message : String(err) })),
        REFERENCE_MATERIALIZATION_BOUND_MS,
        () => null
      );
      return probe;
    });
    if (!materializationProbe) {
      throw new CapabilityError('REFERENCE_MATERIALIZATION_INCOMPLETE', `Materialization walk did not complete on tab '${tabId}' within ${REFERENCE_MATERIALIZATION_BOUND_MS}ms; a DOM staged from this tab would describe an unmounted page`, {
        tabId,
        paneId: effectivePane,
        cause: 'walk-timeout',
      });
    }
    if (!materializationProbe.walked) {
      throw new CapabilityError('REFERENCE_MATERIALIZATION_INCOMPLETE', `Materialization walk on tab '${tabId}' returned no result${materializationProbe.evalError ? `: ${materializationProbe.evalError}` : ''}; a DOM staged from this tab would describe an unmounted page`, {
        tabId,
        paneId: effectivePane,
        cause: materializationProbe.evalError ? 'eval-failed' : 'walk-empty',
        ...(materializationProbe.evalError ? { evalError: materializationProbe.evalError } : {}),
      });
    }
    const materialization = materializationProbe.walked;
    const reportedHref = typeof materialization.href === 'string' && materialization.href.length > 0 ? materialization.href : undefined;
    if (!reportedHref) {
      // The page is the only authority on its own identity: the strip-only tab
      // list cannot see ephemeral agent tabs, and a reference whose origin is
      // unknown cannot be compared against anything.
      throw new CapabilityError('REFERENCE_MATERIALIZATION_INCOMPLETE', `Materialization on tab '${tabId}' returned no document identity (location.href); refusing to stage a reference that cannot name its own source`, {
        tabId,
        paneId: effectivePane,
        cause: 'identity-unavailable',
      });
    }
    const settle = await this.settleCapture(tabId, effectivePane, undefined, { signal });
    if (settle.settleComplete !== true) {
      throw new CapabilityError('SETTLE_INCOMPLETE', `Reference settle barrier did not complete on tab '${tabId}' (gates: network=${settle.gates.network}, fonts=${settle.gates.fonts}, images=${settle.gates.images}, dom=${settle.gates.dom}); no reference was staged`, {
        tabId,
        paneId: effectivePane,
        gates: settle.gates,
        inflight: this.getInflightDiagnostics(tabId, effectivePane),
      });
    }
    // The staged DOM is only meaningful if this tab still describes a laid-out
    // document at the moment the reference is handed back, so this runs before
    // anything is staged: a collapsed surface must not leave an artefact behind.
    const settledSurface = await this.passivePool.execute(tabId, () => this.assertRenderSurface(tabId, effectivePane, 'anti.reference.capture'));
    const domRef = await this.dom(target, runId, attemptId, params.selector, tabId, params.paneId);
    const screenshotEnvelope = params.screenshot === false
      ? null
      : await this.screenshot(target, runId, attemptId, tabId, params.paneId, { format: params.format || 'png', quality: params.quality });
    return {
      ok: true,
      tabId,
      paneId: effectivePane,
      url: reportedHref,
      surface: settledSurface ?? null,
      materialization,
      settleComplete: settle.settleComplete,
      settle,
      domRef,
      screenshotRef: screenshotEnvelope ? screenshotEnvelope.artifactRef : null,
      screenshotReceipt: screenshotEnvelope ? screenshotEnvelope.receipt : null,
    };
  }

  /** A probe failure that is the CDP/compositor outliving its bound, not a surface that is absent. */
  private isRenderSurfaceTimeout(err: unknown): boolean {
    const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
    if (code === 'CAPTURE_TIMEOUT' || code === 'RENDER_SURFACE_TIMEOUT') return true;
    return err instanceof Error && /timed out after \d+ms/i.test(err.message);
  }

  /**
   * Bounded render-surface probe that is retried once, with a longer bound, when it times out; any
   * other failure is final. The first probe is short so an absent surface fails fast; a heavy page
   * that was merely slow gets the retry window to answer.
   */
  private async readRenderSurfaceRetryingTimeout(tabId: string, paneId: 'desktop' | 'mobile' | undefined, retryOnTimeout = true): Promise<RenderSurfaceSnapshot> {
    const probe = this.host.readRenderSurface;
    if (typeof probe !== 'function') throw new CapabilityError('CAPABILITY_NOT_FOUND', 'readRenderSurface is not supported by host');
    const key = `${tabId}:${paneId ?? 'desktop'}:${retryOnTimeout ? 1 : 0}`;
    const existing = this.inflightRenderSurfaceProbes.get(key);
    if (existing) return existing;
    const run = (async (): Promise<RenderSurfaceSnapshot> => {
      try {
        return await probe.call(this.host, tabId, paneId, RENDER_SURFACE_PROBE_BOUND_MS);
      } catch (err) {
        if (!retryOnTimeout || !this.isRenderSurfaceTimeout(err)) throw err;
        try {
          return await probe.call(this.host, tabId, paneId, RENDER_SURFACE_PROBE_RETRY_BOUND_MS);
        } catch (retryErr) {
          // The first probe's own hung Runtime.evaluate still holds the target's queue, so the
          // retry is refused as draining. That is the same hang, not another command's drain:
          // report the timeout so the caller sees PROBE_TIMEOUT rather than a busy target.
          if (retryErr instanceof Error && 'code' in retryErr && retryErr.code === 'TARGET_BUSY_DRAINING') throw err;
          throw retryErr;
        }
      }
    })();
    this.inflightRenderSurfaceProbes.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inflightRenderSurfaceProbes.get(key) === run) {
        this.inflightRenderSurfaceProbes.delete(key);
      }
    }
  }

  /**
   * Refuses to start bounded render work on a tab whose renderer has no laid-out
   * surface. Fail-closed by design: a 0x0 surface never completes a raster, so
   * the capability would consume its whole bound before the caller learned the
   * tab cannot render. Returns the measured surface so a caller can reuse it as
   * its pre-capture baseline.
   *
   * A caller that passes `tolerance` runs work with its own watchdog (an evaluation): the probe is
   * attempted once, and one that outlives its bound no longer refuses the call - it sets
   * `tolerance.probeTimedOut` and returns no reading. A probe that answered with no surface, or
   * could not run at all, still refuses.
   */
  private async assertRenderSurface(
    tabId: string,
    paneId: 'desktop' | 'mobile' | undefined,
    operation: string,
    allowDegraded = false,
    tolerance?: { probeTimedOut: boolean }
  ): Promise<RenderSurfaceSnapshot | undefined> {
    if (typeof this.host.readRenderSurface !== 'function') return undefined;
    let snapshot: RenderSurfaceSnapshot | undefined;
    try {
      snapshot = await this.readRenderSurfaceRetryingTimeout(tabId, paneId, tolerance === undefined);
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
      if (code === 'TARGET_BUSY_DRAINING') {
        // A caller that accepts a degraded surface goes on: the next CDP command raises the drain
        // refusal itself, carrying its own retryAfterMs.
        if (allowDegraded) return undefined;
        throw this.drainRefusal(err, tabId, paneId, operation);
      }
      if (tolerance && this.isRenderSurfaceTimeout(err)) {
        tolerance.probeTimedOut = true;
        return undefined;
      }
      if (allowDegraded) return undefined;
      // A probe that outlived its bound twice is a hung renderer the caller may retry; a probe
      // that answered with no geometry (or could not run) means the tab has no surface. Same
      // code, different remedy, so the cause says which.
      const timedOut = this.isRenderSurfaceTimeout(err);
      const hostWindowHidden = this.isHostWindowHidden(tabId);
      const remedy = hostWindowHidden ? renderSurfaceRemedy({ cause: 'window-not-presented', hostWindowHidden: true }) : undefined;
      throw new CapabilityError(
        'NO_RENDER_SURFACE',
        `${operation} cannot run on tab '${tabId}': the render surface could not be measured (${err instanceof Error ? err.message : String(err)})` + (remedy ? `. ${remedy.text}` : ''),
        {
          tabId,
          paneId,
          operation,
          cause: timedOut ? 'PROBE_TIMEOUT' : 'ABSENT_SURFACE',
          retryable: timedOut || hostWindowHidden,
          probeTimedOut: timedOut,
          probeBoundsMs: timedOut ? [RENDER_SURFACE_PROBE_BOUND_MS, RENDER_SURFACE_PROBE_RETRY_BOUND_MS] : [RENDER_SURFACE_PROBE_BOUND_MS],
          probeCause: classifyRenderSurfaceCause(undefined),
          hostWindowHidden,
          ...(remedy ? { steps: remedy.steps, remedy: { tool: 'anti.browser.tabs.activate', args: { tabId, restoreWindow: true }, then: 'retry' } } : {}),
        }
      );
    }
    if (snapshot && (!Number.isFinite(snapshot.vw) || !Number.isFinite(snapshot.vh) || snapshot.vw < 1 || snapshot.vh < 1)) {
      if (allowDegraded) return snapshot;
      const healed = await this.reapplyVerifiedGeometry(tabId, paneId, snapshot);
      if (healed) return healed;
      const known = this.verifiedTabGeometry.get(tabId);
      const surfaceCause = classifyRenderSurfaceCause(snapshot);
      const hostWindowHidden = this.isHostWindowHidden(tabId);
      const remedy = renderSurfaceRemedy({ cause: surfaceCause, hostWindowHidden });
      throw new CapabilityError(
        'NO_RENDER_SURFACE',
        `${operation} cannot run on tab '${tabId}' pane '${paneId ?? 'desktop'}': the tab reports no laid-out surface (${snapshot.vw}x${snapshot.vh} CSS px, readyState '${snapshot.readyState}', hidden ${snapshot.hidden}, cause ${surfaceCause})` +
          (known ? `, and re-applying its verified ${known.width}x${known.height} geometry did not restore one` : '') +
          `. ${remedy.text}`,
        {
          tabId,
          paneId,
          operation,
          observedWidth: snapshot.vw,
          observedHeight: snapshot.vh,
          readyState: snapshot.readyState,
          documentHidden: snapshot.hidden,
          cause: surfaceCause,
          hostWindowHidden: remedy.hostWindowHidden,
          retryable: remedy.retryable,
          steps: remedy.steps,
          // The one call that fixes a background or hidden surface, with the arguments it needs:
          // a caller reading details does not have to translate a step name into a request.
          remedy: { tool: 'anti.browser.tabs.activate', args: { tabId, ...(remedy.hostWindowHidden ? { restoreWindow: true } : {}) }, then: 'retry' },
          ...(known ? { verifiedGeometry: known } : {}),
          activationCandidates: this.activationCandidates(tabId),
        }
      );
    }
    return snapshot;
  }

  /** Whether the window holding the tab is hidden or minimized; false when the host cannot tell. */
  private isHostWindowHidden(tabId: string): boolean {
    try {
      return this.host.getHostWindowPresentation?.(tabId)?.hostWindowHidden === true;
    } catch {
      return false;
    }
  }

  /**
   * Bounded geometry assertion for a tab whose surface measured zero. Re-applies
   * the geometry this session already verified for that tab, then re-probes once:
   * only a measured surface is returned, so a healed view is never assumed.
   */
  private async reapplyVerifiedGeometry(
    tabId: string,
    paneId: 'desktop' | 'mobile' | undefined,
    snapshot: RenderSurfaceSnapshot
  ): Promise<RenderSurfaceSnapshot | undefined> {
    const known = this.verifiedTabGeometry.get(tabId);
    if (!known || typeof this.host.setViewportSize !== 'function' || typeof this.host.readRenderSurface !== 'function') return undefined;

    // Gate re-application on the tab not having positively left custom mode: only a
    // reported preset that is not `custom-<w>x<h>` (e.g. the user picked a real device
    // preset or Responsive) invalidates the cached geometry. A host that reports no
    // preset id keeps the legacy heal instead of losing the recovery path.
    const sessionRecords = this.host.getSessionTabList ? this.host.getSessionTabList(tabId) : [];
    const records = sessionRecords.length > 0 ? sessionRecords : (this.host.getTabList ? this.host.getTabList() : []);
    const tab = (records || []).find((t: unknown) => isTabRecord(t) && t.id === tabId) as (AntiFanTab & { customViewport?: { width: number; height: number; mobile?: boolean }; attached?: boolean }) | undefined;
    const presetId = tab?.devicePresetId;
    const isCustom = typeof presetId !== 'string' || presetId.length === 0 || /^custom-\d+x\d+$/.test(presetId);
    if (!isCustom) {
      this.verifiedTabGeometry.delete(tabId);
      return undefined;
    }
    try {
      await this.host.setViewportSize({ width: known.width, height: known.height, mobile: known.mobile, tabId });
      const healed = await this.host.readRenderSurface(tabId, paneId, RENDER_SURFACE_PROBE_BOUND_MS);
      if (healed && Number.isFinite(healed.vw) && Number.isFinite(healed.vh) && healed.vw >= 1 && healed.vh >= 1) {
        console.warn(`[browser-port] Tab ${tabId} measured ${snapshot.vw}x${snapshot.vh}; re-applied verified ${known.width}x${known.height} geometry`);
        return healed;
      }
    } catch {
      // An unmeasurable tab stays unmeasurable: fall through to the refusal.
    }
    return undefined;
  }

  /**
   * Tabs this session may activate instead of the one that just failed. Prefers
   * the session's own records, so the answer is never an unexplained empty list.
   */
  private activationCandidates(boundTabId: string): string[] {
    const sessionRecords = this.host.getSessionTabList ? this.host.getSessionTabList(boundTabId) : [];
    const records = sessionRecords.length > 0 ? sessionRecords : this.host.getTabList ? this.host.getTabList() : [];
    const ids = new Set<string>();
    for (const tab of records) {
      const id = (tab as { id?: unknown } | null)?.id;
      if (typeof id === 'string' && id.length > 0 && id !== boundTabId) ids.add(id);
    }
    return [...ids];
  }

  /**
   * Activation is a claim about the window's active tab: a switch that did not
   * happen is a typed refusal naming why plus the tabs this session may activate
   * instead. A silent `switched: false` is what let a caller retry a tab that can
   * never activate.
   */
  private requireActivatedTab(targetId: string, boundTabId?: string): { switched: boolean; tabId: string } {
    if (this.host.trySwitchTab) {
      const result = this.host.trySwitchTab(targetId, { plane: 'agent' });
      if (result.ok) return { switched: true, tabId: result.tabId };
      if (result.reason === 'ACTIVATION_DEFERRED_USER_INPUT') {
        const retryAfterMs = result.retryAfterMs ?? 0;
        throw new CapabilityError(
          'ACTIVATION_DEFERRED_USER_INPUT',
          `Tab '${targetId}' not activated: user is typing; activation is presentation, not compositor repair — capture or anti.browser.reload the target instead, or retry after ${retryAfterMs}ms.`,
          { tabId: targetId, retryAfterMs, retryable: true }
        );
      }
      if (result.reason === 'TARGET_MISSING') {
        throw new CapabilityError(
          'TARGET_STALE',
          `Tab '${targetId}' cannot be activated: it does not exist. Rebind the session to a live tab, then retry.`,
          { cause: 'tab-gone', tabId: targetId, ...(boundTabId ? { boundTabId } : {}) }
        );
      }
      // TARGET_NOT_ACTIVATABLE falls through to the typed refusal below, which
      // names the session's candidates.
    } else if (this.host.switchTab && this.host.switchTab(targetId, { plane: 'agent' })) {
      return { switched: true, tabId: targetId };
    }
    const candidates = this.activationCandidates(boundTabId ?? targetId);
    throw new CapabilityError(
      'TARGET_NOT_ACTIVATABLE',
      `Tab '${targetId}' did not become the active tab.` +
        (candidates.length > 0 ? ` Activate one of: ${candidates.join(', ')}.` : ' No other tab in this session can be activated.'),
      { tabId: targetId, ...(boundTabId ? { boundTabId } : {}), activationCandidates: candidates }
    );
  }
  /**
   * Best-effort media freeze for one bounded capture, owned per tab.
   *
   * A capture that rasterizes while a video plays never gets a stable frame: the
   * compositor keeps producing new ones, so `Page.captureScreenshot` waits out its
   * whole bound and the target is left draining. Freezing the media first is what
   * makes the capture deterministic, and it must be released on EVERY exit path.
   *
   * Ownership is per tab, not per call: a nested or concurrent capture on the same
   * tab joins the freeze an outer capture already took, and only the last owner
   * releases it, so no capture can be un-frozen out from under another one.
   *
   * Returns the release function this call must run from its `finally` plus the
   * freeze-time census the capture receipt reports, or null when this call owns
   * nothing to release (host cannot evaluate in a page, the freeze failed, or an
   * outer capture holds the freeze). A freeze that cannot be taken is a
   * diagnostic, never a capture failure.
   */
  private async acquireMediaFreeze(
    target: BrowserTarget,
    tabId: string,
    paneId: 'desktop' | 'mobile' | undefined
  ): Promise<{ release: () => Promise<void>; freeze: MediaFreezeReceipt | null } | null> {
    // Feature-detect the capability the freeze needs rather than assuming it: a
    // host that cannot evaluate in the page cannot freeze or unfreeze anything.
    if (typeof this.host.evalJs !== 'function') return null;
    const held = this.mediaFreezeOwners.get(tabId);
    const owner: {
      count: number;
      freeze: MediaFreezeReceipt | null;
      ready: Promise<MediaFreezeReceipt | null>;
    } = held ?? { count: 0, freeze: null, ready: Promise.resolve(null) };
    owner.count += 1;
    this.mediaFreezeOwners.set(tabId, owner);
    const release = async (): Promise<void> => {
      const current = this.mediaFreezeOwners.get(tabId);
      if (current && current.count > 1) {
        current.count -= 1;
        return;
      }
      // Last owner. Ownership is cleared whether or not the host confirms the
      // release: a failed unfreeze must not pin the count forever, because that
      // would make every later capture on this tab believe an owner still exists
      // and skip the unfreeze that restores the page. The next capture re-freezes
      // and releases the page itself, and the injected freeze also self-expires.
      this.mediaFreezeOwners.delete(tabId);
      // The release is bounded and swallows every outcome: it runs while the
      // capture's own result or error is already determined, so it must neither
      // throw nor hold that answer behind a renderer that stopped answering.
      try {
        const outcome = await raceWithTimeout<{ confirmed: boolean; reason?: string }>(
          this.freezeMedia(target, { freeze: false, normalizeSliders: false }, tabId, paneId).then(
            (res) => {
              // The receipt the caller projects is the same object this release
              // updates: restoredHandles is only honest once the resume actually
              // ran, which is here — after the raster, before the receipt is read.
              if (owner.freeze) owner.freeze.restoredHandles = res.restoredHandles;
              else owner.freeze = res;
              return { confirmed: true };
            },
            (err: unknown) => ({ confirmed: false, reason: err instanceof Error ? err.message : String(err) })
          ),
          MEDIA_FREEZE_BOUND_MS,
          () => ({ confirmed: false, reason: `no confirmation within ${MEDIA_FREEZE_BOUND_MS}ms` })
        );
        if (!outcome.confirmed) {
          console.warn(`[browser-port] Media unfreeze on tab ${tabId} did not confirm: ${outcome.reason ?? 'unknown reason'}`);
        }
      } catch (err) {
        console.warn(`[browser-port] Media unfreeze on tab ${tabId} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (held) {
      // Join the in-flight freeze instead of projecting the record before its
      // census arrives. Keep this wait bounded: an unresponsive target must not
      // turn a capture into an unbounded wait or fabricate a frozen result.
      const joinedFreeze = await raceWithTimeout(owner.ready, MEDIA_FREEZE_BOUND_MS, () => null);
      return { release, freeze: joinedFreeze ?? owner.freeze };
    }
    // The freeze is a local operation (pause media, inject one stylesheet), so it
    // answers in milliseconds or the target is not answering at all. The wait is
    // bounded anyway: this step runs inside the same request budget as the capture
    // it precedes, and it must never consume the capture's own bound.
    const freezePromise = this.freezeMedia(target, { freeze: true, normalizeSliders: true }, tabId, paneId).then(
      (res) => {
        owner.freeze = res;
        return res;
      },
      () => null
    );
    owner.ready = freezePromise;
    let attempt: 'applied' | 'failed' | 'pending';
    try {
      attempt = await raceWithTimeout<'applied' | 'failed' | 'pending'>(
        freezePromise.then((res) => res ? 'applied' as const : 'failed' as const),
        MEDIA_FREEZE_BOUND_MS,
        () => 'pending' as const
      );
    } catch {
      attempt = 'failed';
    }
    if (attempt === 'failed') {
      this.mediaFreezeOwners.delete(tabId);
      console.warn(`[browser-port] Media freeze before capture on tab ${tabId} failed`);
      return null;
    }
    // `pending` still owns the release: the freeze may land late, and the release
    // is dispatched after it on the same target, so FIFO CDP ordering restores
    // the page instead of leaving it frozen. Un-freezing an unfrozen page is a no-op.
    if (attempt === 'pending') {
      console.warn(`[browser-port] Media freeze on tab ${tabId} did not confirm within ${MEDIA_FREEZE_BOUND_MS}ms; capture continues`);
    }
    return { release, freeze: owner.freeze };
  }

  /**
   * Enrich a capture failure with the likely reason it never settled.
   *
   * A capture that times out on the compositor is almost always waiting for a
   * frame that never becomes stable — a playing video, or an animation that never
   * ends. The probe is bounded and read-only, and every failure to observe
   * (unavailable capability, draining target, probe timeout, refused evaluation,
   * nothing to report) returns the ORIGINAL error unchanged: a diagnostic must
   * never replace the failure it explains, and never changes the `code` callers
   * branch on (`CAPTURE_TIMEOUT`, `isTargetDrainFailure`).
   */
  private async captureFailureWithDiagnosis(
    err: unknown,
    tabId: string,
    paneId: 'desktop' | 'mobile' | undefined
  ): Promise<unknown> {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code !== 'CAPTURE_TIMEOUT') return err;

    let rawUrl: string | undefined;
    try {
      rawUrl = this.host.getTabUrl ? this.host.getTabUrl(tabId) : undefined;
    } catch {
      rawUrl = undefined;
    }
    const location = diagnosticTabLocation(rawUrl);

    let probed = false;
    let rafStalled = false;
    let playing = 0;
    let buffered = 0;
    let infiniteAnimations = 0;
    let smil = 0;
    const mediaTags: Record<string, number> = {};
    const animationClasses: Record<string, number> = {};
    try {
      if (typeof this.host.evalJs === 'function') {
        const sample = await raceWithTimeout<unknown>(
          (async () => this.host.evalJs(CAPTURE_TIMEOUT_PROBE_EXPRESSION, tabId, paneId, false, CAPTURE_TIMEOUT_PROBE_BOUND_MS))().catch(() => null),
          CAPTURE_TIMEOUT_PROBE_BOUND_MS,
          () => null
        );
        if (sample && typeof sample === 'object') {
          probed = true;
          const census = sample as { playing?: unknown; buffered?: unknown; tags?: unknown; infiniteAnimations?: unknown; infiniteAnimationsByClass?: unknown; smil?: unknown; rafFired?: unknown };
          if (census.rafFired === false) rafStalled = true;
          if (typeof census.playing === 'number' && Number.isFinite(census.playing) && census.playing > 0) {
            playing = Math.floor(census.playing);
          }
          if (typeof census.buffered === 'number' && Number.isFinite(census.buffered) && census.buffered > 0) {
            buffered = Math.floor(census.buffered);
          }
          if (census.tags && typeof census.tags === 'object' && !Array.isArray(census.tags)) {
            for (const [tag, count] of Object.entries(census.tags as Record<string, unknown>)) {
              if (typeof count === 'number' && Number.isFinite(count) && count > 0) mediaTags[tag] = Math.floor(count);
            }
          }
          if (typeof census.infiniteAnimations === 'number' && Number.isFinite(census.infiniteAnimations) && census.infiniteAnimations > 0) {
            infiniteAnimations = Math.floor(census.infiniteAnimations);
          }
          if (census.infiniteAnimationsByClass && typeof census.infiniteAnimationsByClass === 'object' && !Array.isArray(census.infiniteAnimationsByClass)) {
            for (const [cls, count] of Object.entries(census.infiniteAnimationsByClass as Record<string, unknown>)) {
              if (typeof count === 'number' && Number.isFinite(count) && count > 0) animationClasses[cls] = Math.floor(count);
            }
          }
          if (typeof census.smil === 'number' && Number.isFinite(census.smil) && census.smil > 0) {
            smil = Math.floor(census.smil);
          }
        }
      }
    } catch {
      probed = false;
    }

    const observed: string[] = [];
    if (playing > 0) {
      const hostSuffix = location.host ? `@${location.host}` : '';
      observed.push(`${playing} playing media element(s) (${describeMediaTags(mediaTags)}${hostSuffix})`);
    }
    const classEntries = Object.entries(animationClasses).sort((left, right) => right[1] - left[1]);
    for (const [cls, count] of classEntries) {
      // The class name is the constructor the census measured: `Animation` is the
      // WAAPI class Element.animate produces, `CSSAnimation` a stylesheet-driven
      // one. Naming the wrong class sends the agent after a remedy that cannot
      // pause what is actually running.
      const label = cls === 'Animation' ? 'WAAPI' : cls === 'CSSAnimation' ? 'CSS' : cls;
      observed.push(`${count} infinite ${label} animation(s)`);
    }
    let surfaceStatus: string | undefined;
    if (rafStalled) {
      // Measured on this app: a window presenter that stopped issuing BeginFrames
      // keeps reporting a visible, restored window while the renderer still
      // answers, and no amount of media freezing produces the frame the raster
      // waits for. Only a presentation change (focus, move) restarts production.
      surfaceStatus = 'the window compositor produced no frame while the page still answered (requestAnimationFrame stalled with visibilityState visible)';
    }
    if (surfaceStatus === undefined && observed.length === 0) {
      if (typeof this.host.hasTab === 'function' && !this.host.hasTab(tabId)) {
        surfaceStatus = 'tab is not attached';
      } else if (typeof this.host.readRenderSurface === 'function') {
        try {
          const surface = await raceWithTimeout<RenderSurfaceSnapshot | null>(
            this.host.readRenderSurface(tabId, paneId, RENDER_SURFACE_PROBE_BOUND_MS).catch(() => null),
            RENDER_SURFACE_PROBE_BOUND_MS,
            () => null
          );
          if (surface && (!Number.isFinite(surface.vw) || !Number.isFinite(surface.vh) || surface.vw < 1 || surface.vh < 1)) {
            surfaceStatus = `tab reports no laid-out surface (${surface.vw}x${surface.vh} CSS px, cause ${classifyRenderSurfaceCause(surface)})`;
          }
        } catch {}
      }
    }

    // The remedy is branched on the census that was just taken: it names the
    // dominant class actually running, and a page with no observed animation
    // class gets no animation remedy at all. A stalled frame census dominates:
    // with the presenter issuing no BeginFrames, no media freeze can produce the
    // frame the raster waits for, so the freeze remedies are withheld in favor of
    // the one remedy that restarts frame production.
    const remedyParts: string[] = [];
    if (!rafStalled) {
      if (playing > 0) remedyParts.push('pause the playing media');
      if (classEntries.length > 0) {
        const dominantClass = classEntries[0]?.[0] ?? 'Animation';
        remedyParts.push(
          dominantClass === 'Animation'
            ? 'pause the running WAAPI animation(s) (Element.animate)'
            : dominantClass === 'CSSAnimation'
              ? 'pause the running CSS animation(s)'
              : `pause the running ${dominantClass} animation(s)`
        );
      }
      if (smil > 0 && classEntries.length === 0) remedyParts.push('pause the SVG SMIL animation(s)');
    }
    const remedy = rafStalled
      ? 'focus or move the AntiFan window once to restart frame production, or restart the app, then retry'
      : remedyParts.length > 0
        ? `anti.media.freeze(tabId) to ${remedyParts.join(' and ')}, then retry`
        : 'retry the capture; the probe observed no playing media and no running animation class to freeze';

    const original = err instanceof Error ? err.message : String(err);
    // Never claim the probe *saw* nothing when it never ran: an unobserved tab is
    // reported as unobserved, because a draining target refuses the probe and that
    // absence is itself the reason the tab may still be unusable.
    const surfaceClause = surfaceStatus ? ` (${surfaceStatus})` : ' (possibly no compositor surface)';
    const observedClause = observed.length > 0
      ? `tab has ${observed.join(', ')}`
      : probed
        ? `the probe observed no playing media and no endless animation${surfaceClause}`
        : `the probe could not observe the tab (it may still be draining a timed-out CDP command)${surfaceClause}`;
    const locationClause = location.label ? ` on '${location.label}'` : '';
    const frameClause = rafStalled ? ' — the window compositor produced no frame while the page still answered' : '';
    const message = `${original} | CAPTURE_TIMEOUT: capture did not settle: ${observedClause}${locationClause}${frameClause}. Remedy: ${remedy}.`;

    const inherited = err && typeof err === 'object' && 'details' in err && (err as { details?: unknown }).details
      && typeof (err as { details?: unknown }).details === 'object'
      ? (err as { details: Record<string, unknown> }).details
      : {};
    return new CaptureError('CAPTURE_TIMEOUT', message, {
      ...inherited,
      code: 'CAPTURE_TIMEOUT',
      diagnosis: {
        probe: probed ? 'observed' : 'unavailable',
        frameProduction: rafStalled ? 'stalled' : probed ? 'alive' : 'unavailable',
        playingMedia: playing,
        bufferedMedia: buffered,
        mediaTags,
        infiniteAnimations,
        infiniteAnimationsByClass: animationClasses,
        smil,
        tabLocation: location.label,
        remedy,
        ...(surfaceStatus ? { surfaceStatus } : {}),
      },
    });
  }

  /**
   * Canonical viewport/clip evidence capture. Uses the same verification capture
   * primitive as full-page evidence so every screenshot capability returns an
   * ArtifactRef plus a receipt that names the mode, backend, CSS/raster geometry,
   * DPR, and zoom. The host owns target activation and restore internally.
   */
  async screenshot(
    target: BrowserTarget,
    runId: string,
    attemptId: string,
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    options?: {
      format?: 'png' | 'jpeg';
      quality?: number;
      fullPage?: boolean;
      skipQuiescence?: boolean;
      maxWidth?: number;
      saveTo?: string;
      nativeImage?: ScreenshotNativeImageApi;
    }
  ): Promise<EvidenceCaptureEnvelope> {
    if (options?.fullPage === true) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        'browser.screenshot is viewport-only and rejects fullPage: true; use anti.screenshot.full_page for canonical full-page evidence'
      );
    }
    if (typeof this.host.captureVerificationScreenshot !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', "Host does not implement required 'captureVerificationScreenshot' canonical CDP interface");
    }
    const tabId = this.resolveTargetTab(target, explicitTabId);
    const explicitFormat: 'png' | 'jpeg' | undefined = options?.format === 'jpeg' ? 'jpeg' : options?.format === 'png' ? 'png' : undefined;
    const captureFormat: 'png' | 'jpeg' = explicitFormat === 'jpeg' ? 'jpeg' : 'png';
    return this.passivePool.execute(tabId, async () => {
      await this.assertRenderSurface(tabId, paneId, 'anti.screenshot.viewport');
      // Freeze immediately before the raster so the compositor has a stable frame
      // to capture; the release runs in the `finally` below and therefore also
      // when the capture throws or dies at its bound.
      const mediaFreeze = await this.acquireMediaFreeze(target, tabId, paneId);
      let envelope: VerificationCaptureEnvelope;
      try {
        try {
          envelope = await this.host.captureVerificationScreenshot!(undefined, tabId, paneId, {
            format: captureFormat,
            quality: options?.quality,
            fullPage: false,
            ...(options?.skipQuiescence === true ? { skipQuiescence: true } : {}),
            // Inside the policy cancellation grace, so a transport cancel can never
            // orphan a CDP command that is still allowed to run.
            timeoutMs: VIEWPORT_CAPTURE_EXECUTION_BUDGET_MS,
          });
        } catch (err) {
          // A timeout explains itself with what the tab was doing to the
          // compositor, or is rethrown untouched.
          throw await this.captureFailureWithDiagnosis(err, tabId, paneId);
        }
      } finally {
        // The page is restored on every exit path — success, typed failure, or a
        // throw from the diagnosis itself. `mediaFreeze.release` swallows its own
        // errors, and this guard makes sure even an unexpected throw from it can
        // never mask the capture's own result or error.
        if (mediaFreeze) {
          try {
            await mediaFreeze.release();
          } catch (err) {
            console.warn(`[browser-port] Media unfreeze on tab ${tabId} threw during release: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (!envelope || typeof envelope.data !== 'string' || envelope.data.length === 0) {
        throw new CapabilityError('TARGET_STALE', `Failed to capture non-empty viewport screenshot on tab '${tabId}' (document may still be rendering or target unavailable)`, staleDetails('tab-gone', { tabId }));
      }
      if (mediaFreeze) {
        // Derived after the release ran so restoredHandles is the measured count,
        // not a pre-release zero; isMediaFrozen is computed from the counts, never
        // asserted.
        envelope.mediaFreeze = deriveCaptureFreezeMeasurement(mediaFreeze.freeze);
      }
      const rawBuffer = Buffer.from(envelope.data, 'base64');
      if (rawBuffer.length === 0) {
        throw new CapabilityError('TARGET_STALE', `Failed to decode non-empty viewport screenshot buffer on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
      }
      const deliveredFromHost: 'png' | 'jpeg' = envelope.format === 'jpeg' ? 'jpeg' : captureFormat;
      const optimized = optimizeScreenshotBuffer(rawBuffer, {
        requestedFormat: explicitFormat,
        currentFormat: deliveredFromHost,
        quality: options?.quality,
        maxWidth: options?.maxWidth,
        saveTo: options?.saveTo,
        nativeImage: options?.nativeImage,
      });
      const buffer = optimized.buffer;
      const mime = optimized.mimeType;
      if (optimized.format !== envelope.format) {
        envelope.format = optimized.format;
      }
      if (optimized.resized && optimized.width && optimized.height) {
        envelope.rasterSize = { width: optimized.width, height: optimized.height };
      }
      if (optimized.fallbackReason && !envelope.fallbackReason) {
        envelope.fallbackReason = optimized.fallbackReason;
      }
      const receipt = verificationCaptureReceipt(envelope);
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const inlineData = buffer === rawBuffer ? envelope.data : buffer.toString('base64');
      const artifactRef = this.artifacts
        ? await this.stageArtifact({
            kind: 'screenshot',
            mime,
            data: buffer,
            runId,
            attemptId,
            projectId: target.projectId,
            workspaceId: target.workspaceId,
            maxBytes: 8 * 1024 * 1024,
            overflowMode: 'reject',
          })
        : limit(inlineData, 8 * 1024 * 1024);
      return { ok: true, artifactRef, receipt, sha256, byteLength: buffer.length };
    });
  }
  /**
   * Canonical full-page evidence capture: one bounded CDP full-page screenshot
   * staged through the canonical artifact path, with the evidence lease token
   * echoed when the run is leased. Never a partial success.
   */
  async screenshotFullPage(
    target: BrowserTarget,
    runId: string,
    attemptId: string,
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    options?: { leaseToken?: string; signal?: AbortSignal; timeoutMs?: number; expectedUrl?: string | null; materializeDataSrc?: boolean; format?: 'png' | 'jpeg'; quality?: number; saveTo?: string; maxWidth?: number; nativeImage?: ScreenshotNativeImageApi }
  ): Promise<Record<string, unknown>> {
    if (typeof this.host.captureVerificationScreenshot !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', "Host does not implement required 'captureVerificationScreenshot' canonical CDP interface");
    }
    const tabId = this.resolveTargetTab(target, explicitTabId);
    const effectivePane = paneId || 'desktop';
    // Preflight before the capture budget exists, and keep the measured surface as
    // the baseline the post-failure restore has to return the tab to.
    const surfaceBefore = await this.assertRenderSurface(tabId, effectivePane, 'anti.screenshot.full_page');
    const executionBudgetMs = options?.timeoutMs ?? FULL_PAGE_CAPTURE_EXECUTION_BUDGET_MS;
    const budget = new CompareBudget({
      signal: options?.signal,
      executionBudgetMs,
      cleanupBudgetMs: FULL_PAGE_CAPTURE_CLEANUP_BUDGET_MS,
    });
    return budget.run(
      'full-page capture',
      () =>
        this.passivePool.execute(tabId, async () => {
          try {
            // Opt-in, same as promote_baseline: a loader that only swaps data-src on
            // user interaction fails the imagesSettled gate forever; the walk swaps
            // the lazy sources first so the raster shows the page's images. Default
            // false — a capture must not mutate a page the caller only asked to see.
            if (options?.materializeDataSrc === true) {
              const materialization = (await this.host.evalJs(
                buildReferenceMaterializationScript({ materializeDataSrc: true }),
                tabId,
                effectivePane,
                false,
                REFERENCE_MATERIALIZATION_BOUND_MS
              )) as { materialized?: boolean; unmaterialized?: number; imagesStillPending?: number } | null;
              if (!materialization || materialization.materialized !== true) {
                throw new CapabilityError(
                  'REFERENCE_MATERIALIZATION_INCOMPLETE',
                  `Full-page materialization did not finish on tab '${tabId}': unmaterialized=${materialization?.unmaterialized ?? 'unmeasured'}, pending=${materialization?.imagesStillPending ?? 'unmeasured'}. Wait for the page or capture the viewport instead.`,
                  { tabId, paneId: effectivePane, unmaterialized: materialization?.unmaterialized, imagesStillPending: materialization?.imagesStillPending }
                );
              }
            }
            return await this.captureFullPageEnvelope({ target, tabId, effectivePane, runId, attemptId, budget, leaseToken: options?.leaseToken, expectedUrl: options?.expectedUrl, format: options?.format, quality: options?.quality, saveTo: options?.saveTo, maxWidth: options?.maxWidth, nativeImage: options?.nativeImage });
          } catch (err) {
            if (isViewportRestoreFailure(err)) {
              // The capture left the layout viewport where it could not prove it
              // restored it. Recovery gets the baseline so the target is released
              // only if a post-drain restore actually succeeds; the bytes are
              // never returned either way, because their geometry is unproven.
              const reason = err instanceof Error ? err.message : String(err);
              const details = err instanceof CaptureError ? err.details : undefined;
              const entry = this.quarantineTargetEntry({
                tabId,
                paneId: effectivePane,
                reason,
                restoreGeometry: surfaceBefore
                  ? { width: surfaceBefore.vw, height: surfaceBefore.vh, scrollX: surfaceBefore.scrollX, scrollY: surfaceBefore.scrollY }
                  : undefined,
              });
              const receipt = await this.awaitQuarantineReceipt(entry, Math.min(12_000, FULL_PAGE_CAPTURE_CLEANUP_BUDGET_MS));
              const settled = receipt ?? entry.recovery;
              throw new CapabilityError('CAPTURE_VIEWPORT_NOT_RESTORED', reason, {
                tabId,
                paneId: effectivePane,
                quarantined: settled?.ok !== true,
                ...(details ?? {}),
                recovery: settled,
              });
            }
            // A dispatched Page.captureScreenshot that never settles keeps the
            // target quarantined until a typed recovery receipt lands. The
            // recovery drains the transport and then proves the capture geometry
            // was restored, so a poisoned viewport cannot be handed back as usable.
            if (isTargetDrainFailure(err)) {
              const reason = `Page.captureScreenshot did not settle within its bound on full-page tab '${tabId}'`;
              const entry = this.quarantineTargetEntry({
                tabId,
                paneId: effectivePane,
                reason,
                restoreGeometry: surfaceBefore
                  ? { width: surfaceBefore.vw, height: surfaceBefore.vh, scrollX: surfaceBefore.scrollX, scrollY: surfaceBefore.scrollY }
                  : undefined,
              });
              const receipt = await this.awaitQuarantineReceipt(entry, Math.min(12_000, FULL_PAGE_CAPTURE_CLEANUP_BUDGET_MS));
              const transaction = receipt?.viewportTransaction ?? entry.recovery?.viewportTransaction;
              if (transaction && !transaction.restored) {
                const message = `Full-page capture on tab '${tabId}' left the layout viewport at ${transaction.after ? `${transaction.after.width}x${transaction.after.height}` : 'an unmeasurable size'} (expected ${surfaceBefore ? `${surfaceBefore.vw}x${surfaceBefore.vh}` : 'unknown'})`;
                throw new CapabilityError('CAPTURE_VIEWPORT_NOT_RESTORED', message, {
                  tabId,
                  paneId: effectivePane,
                  quarantined: true,
                  expectedWidth: surfaceBefore?.vw,
                  expectedHeight: surfaceBefore?.vh,
                  observedWidth: transaction.after?.width,
                  observedHeight: transaction.after?.height,
                  attempts: transaction.attempts,
                  causeCapture: { code: 'TARGET_BUSY_DRAINING', message: reason },
                  recovery: receipt ?? entry.recovery,
                });
              }
              throw new CapabilityError('TARGET_BUSY_DRAINING', reason, {
                tabId,
                paneId: effectivePane,
                quarantined: (receipt ?? entry.recovery)?.ok !== true,
                recovery: receipt ?? entry.recovery,
                ...(transaction ? { viewportTransaction: transaction } : {}),
              });
            }
            throw err;
          }
        }),
      executionBudgetMs
    ).catch(async (err: unknown) => {
      const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
      if (code !== 'EXECUTION_TIMEOUT') throw err;
      // The execution budget can abandon a capture whose CDP command is still in
      // flight, and the inner classification never runs when it does. The target
      // still needs the recovery a settled failure gets: without the drain, the
      // next probe on this tab meets a renderer that cannot answer.
      const reason = `Full-page capture on tab '${tabId}' did not settle inside its execution budget and was abandoned`;
      const entry = this.quarantineTargetEntry({
        tabId,
        paneId: effectivePane,
        reason,
        restoreGeometry: surfaceBefore
          ? { width: surfaceBefore.vw, height: surfaceBefore.vh, scrollX: surfaceBefore.scrollX, scrollY: surfaceBefore.scrollY }
          : undefined,
      });
      const receipt = await this.awaitQuarantineReceipt(entry, Math.min(12_000, FULL_PAGE_CAPTURE_CLEANUP_BUDGET_MS));
      const settled = receipt ?? entry.recovery;
      const transaction = settled?.viewportTransaction;
      if (transaction && !transaction.restored) {
        throw new CapabilityError('CAPTURE_VIEWPORT_NOT_RESTORED', `Full-page capture on tab '${tabId}' was abandoned by its budget and left the layout viewport at ${transaction.after ? `${transaction.after.width}x${transaction.after.height}` : 'an unmeasurable size'}`, {
          tabId,
          paneId: effectivePane,
          quarantined: true,
          expectedWidth: surfaceBefore?.vw,
          expectedHeight: surfaceBefore?.vh,
          observedWidth: transaction.after?.width,
          observedHeight: transaction.after?.height,
          attempts: transaction.attempts,
          causeCapture: { code: 'EXECUTION_TIMEOUT', message: err instanceof Error ? err.message : String(err) },
          recovery: settled,
        });
      }
      throw new CapabilityError('TARGET_BUSY_DRAINING', reason, {
        tabId,
        paneId: effectivePane,
        quarantined: settled?.ok !== true,
        causeCapture: { code: 'EXECUTION_TIMEOUT', message: err instanceof Error ? err.message : String(err) },
        recovery: settled,
      });
    });
  }

  /**
   * Geometry restore inside target recovery: run after the transport drain, the
   * only point where CDP commands are admissible again. Absent a host seam the
   * capture geometry is untracked, which is reported as not restored.
   */
  private async restoreGeometryForRecovery(
    tabId: string,
    paneId: 'desktop' | 'mobile',
    restoreGeometry: { width: number; height: number; scrollX: number; scrollY: number } | undefined
  ): Promise<CaptureViewportTransaction | undefined> {
    if (!restoreGeometry) return undefined;
    const before = { ...restoreGeometry };
    if (typeof this.host.reapplyTabGeometry !== 'function') {
      return { before, after: null, restored: false, attempts: 0 };
    }
    try {
      return await this.host.reapplyTabGeometry(tabId, paneId, restoreGeometry);
    } catch {
      return { before, after: null, restored: false, attempts: 1 };
    }
  }

  private async captureFullPageEnvelope(args: {
    target: BrowserTarget;
    tabId: string;
    effectivePane: 'desktop' | 'mobile';
    runId: string;
    attemptId: string;
    budget: CompareBudget;
    leaseToken?: string;
    expectedUrl?: string | null;
    format?: 'png' | 'jpeg';
    quality?: number;
    saveTo?: string;
    maxWidth?: number;
    nativeImage?: ScreenshotNativeImageApi;
  }): Promise<Record<string, unknown>> {
    const { target, tabId, effectivePane, runId, attemptId, budget, leaseToken, expectedUrl } = args;
    const saveToForcesPng = args.format === undefined && typeof args.saveTo === 'string' && /\.png$/i.test(args.saveTo.trim());
    const requestedFormat = args.format === 'jpeg' ? 'jpeg' : (args.format === 'png' || saveToForcesPng) ? 'png' : undefined;
    const observedUrl = await this.getLiveTabUrl(tabId);
    const redirectChain = this.getTabRedirectChain(tabId);
    const routeCheck = checkRouteIdentity(expectedUrl, observedUrl, redirectChain);
    if (!routeCheck.ok) {
      throw new CapabilityError(
        routeCheck.status,
        `Route identity assertion failed for full-page capture on tab '${tabId}': ${routeCheck.reason || routeCheck.status} (requested: ${routeCheck.requestedUrl || 'none'}, observed: ${routeCheck.observedUrl}, redirects: ${redirectChain.join(' -> ') || 'none'})`
      );
    }
    const bound = Math.max(1, Math.min(budget.remainingMs, FULL_PAGE_CAPTURE_EXECUTION_BUDGET_MS, 60_000));
    // Same freeze primitive as the viewport capture: a full-page raster on an
    // animated page waits out its bound for a stable frame exactly the same way,
    // so the freeze is scoped to this capture window and released in the
    // `finally` on every exit path — success, typed failure, or a throw.
    const mediaFreeze = await this.acquireMediaFreeze(target, tabId, effectivePane);
    let envelope: VerificationCaptureEnvelope | undefined;
    try {
      envelope = await budget.run(
        'Page.captureScreenshot(full-page)',
        () =>
          this.host.captureVerificationScreenshot!(undefined, tabId, effectivePane, {
            format: requestedFormat,
            quality: args.quality,
            fullPage: true,
            maxBytes: FULL_PAGE_ARTIFACT_MAX_BYTES,
            timeoutMs: bound,
            ...(requestedFormat === undefined ? { autoJpegAboveDevicePx: FULL_PAGE_AUTO_JPEG_DEVICE_PX } : {}),
          }),
        bound + 3_000
      );
    } finally {
      if (mediaFreeze) {
        try {
          await mediaFreeze.release();
        } catch (err) {
          console.warn(`[browser-port] Media unfreeze on tab ${tabId} threw during release: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (envelope) {
      envelope.expectedUrl = expectedUrl ?? null;
      envelope.expectationMarker = routeCheck.status === 'URL_EXPECTATION_MISSING' ? 'URL_EXPECTATION_MISSING' : undefined;
      envelope.missingExpectation = routeCheck.status === 'URL_EXPECTATION_MISSING' ? true : undefined;
      envelope.routeAssertion = routeCheck;
      if (mediaFreeze) {
        // Derived after the release ran so restoredHandles is the measured count,
        // not a pre-release zero; isMediaFrozen is computed from the counts, never
        // asserted.
        envelope.mediaFreeze = deriveCaptureFreezeMeasurement(mediaFreeze.freeze);
      }
    }
    // The capture moves the layout viewport and must put it back. An envelope
    // that admits it could not (or was not allowed to because the transport was
    // draining) is not evidence: the tab's geometry is unproven, so the capture
    // fails closed instead of returning bytes whose geometry nobody can vouch for.
    const transaction = envelope?.viewportTransaction;
    if (transaction && !transaction.restored) {
      const deferredNote = transaction.deferred === true ? ' (restore deferred: transport was draining)' : '';
      throw new CaptureError(
        'CAPTURE_VIEWPORT_NOT_RESTORED',
        `Full-page capture on tab '${tabId}' moved the layout viewport and did not restore it${deferredNote}`,
        {
          tabId,
          paneId: effectivePane,
          expectedWidth: transaction.before?.width,
          expectedHeight: transaction.before?.height,
          observedWidth: transaction.after?.width,
          observedHeight: transaction.after?.height,
          attempts: transaction.attempts,
          cause: 'capture-restore-unproven',
        }
      );
    }
    if (!envelope || !envelope.data || envelope.data.length === 0) {
      throw new CapabilityError('TARGET_STALE', `Failed to capture non-empty full-page verification screenshot on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
    }
    if (envelope.captureMode !== 'full-page') {
      throw new CapabilityError('INTEGRITY_COMPROMISED', `Full-page capture reported mode '${envelope.captureMode}' on tab '${tabId}'`);
    }
    const rawBytes = Buffer.from(envelope.data, 'base64');
    if (rawBytes.length === 0) {
      throw new CapabilityError('TARGET_STALE', `Failed to decode non-empty full-page screenshot buffer on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
    }
    // The host may deliver JPEG (requested, or PNG over the ceiling): the staged type is the delivered encoding.
    const deliveredFromHost: 'png' | 'jpeg' = envelope.format === 'jpeg' ? 'jpeg' : 'png';
    const optimized = optimizeScreenshotBuffer(rawBytes, {
      requestedFormat: args.format,
      currentFormat: deliveredFromHost,
      quality: args.quality,
      maxWidth: args.maxWidth,
      saveTo: args.saveTo,
      nativeImage: args.nativeImage,
    });
    const bytes = optimized.buffer;
    const mime = optimized.mimeType;
    if (optimized.format !== envelope.format) {
      envelope.format = optimized.format;
    }
    if (optimized.resized && optimized.width && optimized.height) {
      envelope.rasterSize = { width: optimized.width, height: optimized.height };
    }
    if (optimized.fallbackReason && !envelope.fallbackReason) {
      envelope.fallbackReason = optimized.fallbackReason;
    }
    const receipt = verificationCaptureReceipt(envelope);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const inlineData = bytes === rawBytes ? envelope.data : bytes.toString('base64');
    const artifactRef = this.artifacts
      ? await budget.run(
          'stage full-page',
          () =>
            this.stageArtifact({
              kind: 'screenshot',
              mime,
              data: bytes,
              runId,
              attemptId,
              projectId: target.projectId,
              workspaceId: target.workspaceId,
              maxBytes: FULL_PAGE_ARTIFACT_MAX_BYTES,
              leaseToken,
              overflowMode: 'reject',
            }),
          STAGE_BOUND_MS
        )
      : limit(inlineData, FULL_PAGE_ARTIFACT_MAX_BYTES);
    return {
      ok: true,
      artifactRef,
      receipt,
      sha256,
      byteLength: bytes.length,
      routeAssertion: routeCheck,
      ...(expectedUrl !== undefined ? { expectedUrl } : {}),
      ...(routeCheck.status === 'URL_EXPECTATION_MISSING' ? { expectationMarker: 'URL_EXPECTATION_MISSING', missingExpectation: true } : {}),
      ...(leaseToken ? { leaseToken } : {}),
    };
  }
  async eval(target: BrowserTarget, expression: string, explicitTabId?: string, paneId?: 'desktop' | 'mobile', options?: { requireRenderSurface?: boolean; allowDegradedSurface?: boolean; timeoutMs?: number }): Promise<unknown> {
    return (await this.evalWithSurface(target, expression, explicitTabId, paneId, options)).value;
  }

  /**
   * `eval` plus what its surface gate learned. The gate probes the tab once, remembers a successful
   * reading for a few seconds, and treats a probe that outlived its bound as unknown rather than
   * absent: the evaluation has a watchdog of its own, so it runs and the result says
   * `surface.probeTimedOut`. A reading of no surface still refuses, and is never remembered.
   */
  private async evalWithSurface(
    target: BrowserTarget,
    expression: string,
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    options?: { requireRenderSurface?: boolean; allowDegradedSurface?: boolean; timeoutMs?: number }
  ): Promise<{ value: unknown; surface?: { probeTimedOut: true }; clampedTimeout?: { requestedTimeoutMs: number; appliedTimeoutMs: number } }> {
    if (!expression.trim()) throw new CapabilityError('INVALID_ARGUMENT', 'JavaScript expression is required');
    // A caller-declared budget must fit under the capability's invocation budget so the in-page
    // guard — not the platform's execution timeout — produces the typed answer. A larger ask is
    // clamped to that ceiling and reported as clamped, the same convention browser.wait uses for
    // its own ceiling; the caller still learns the wait was shorter than it asked for, instead of
    // losing the whole call over a number it can only guess.
    const budget = options?.timeoutMs === undefined
      ? undefined
      : (() => {
          if (typeof options.timeoutMs !== 'number' || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
            throw new CapabilityError('INVALID_ARGUMENT', `timeoutMs must be a positive finite number of milliseconds, got ${JSON.stringify(options.timeoutMs)}`);
          }
          const effectiveMaxMs = Math.min(BROWSER_EVAL_TIMEOUT_CEILING_MS, BROWSER_EVAL_MAX_TIMEOUT_MS);
          const requested = Math.round(options.timeoutMs);
          const applied = Math.min(requested, effectiveMaxMs);
          return {
            budgetMs: applied,
            ...(requested > effectiveMaxMs ? { clampedTimeout: { requestedTimeoutMs: requested, appliedTimeoutMs: applied } } : {}),
          };
        })();
    const evalBudgetMs = budget?.budgetMs;
    const tabId = this.resolveTargetTab(target, explicitTabId);
    return this.passivePool.execute(tabId, async () => {
      let surface: { probeTimedOut: true } | undefined;
      if (options?.requireRenderSurface === true) {
        const cacheKey = `${tabId}:${paneId ?? 'desktop'}`;
        const now = Date.now();
        if ((this.evalSurfaceMeasuredUntil.get(cacheKey) ?? 0) <= now) {
          const tolerance = { probeTimedOut: false };
          const reading = await this.assertRenderSurface(tabId, paneId, 'anti.browser.evaluate', options.allowDegradedSurface === true, tolerance);
          if (tolerance.probeTimedOut) {
            surface = { probeTimedOut: true };
          } else if (reading && reading.vw >= 1 && reading.vh >= 1) {
            for (const [key, until] of this.evalSurfaceMeasuredUntil) if (until <= now) this.evalSurfaceMeasuredUntil.delete(key);
            this.evalSurfaceMeasuredUntil.set(cacheKey, now + EVAL_SURFACE_CACHE_MS);
          }
        }
      }
      let value: unknown;
      try {
        value = await this.host.evalJs(expression, tabId, paneId, false, evalBudgetMs);
      } finally {
        this.host.noteVisualActivity?.(tabId);
      }
      return {
        value,
        ...(surface ? { surface } : {}),
        ...(budget?.clampedTimeout ? { clampedTimeout: budget.clampedTimeout } : {}),
      };
    }, { tier: 'lightweight' });
  }

  /**
   * `eval` plus a statement of whether the value is whole. The in-page serializer stops at a fixed
   * depth and keeps a prefix of a DOM element's markup; a value carrying either trace is reported
   * with `truncated: true` and the reasons, so a caller never mistakes a cut answer for a full one.
   */
  async evalChecked(
    target: BrowserTarget,
    expression: string,
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    options?: { requireRenderSurface?: boolean; allowDegradedSurface?: boolean; timeoutMs?: number }
  ): Promise<CheckedEvalResult> {
    const { value, surface, clampedTimeout } = await this.evalWithSurface(target, expression, explicitTabId, paneId, options);
    const truncatedReasons = findEvalTruncation(value);
    return {
      value,
      truncated: truncatedReasons.length > 0,
      truncatedReasons,
      ...(surface ? { surface } : {}),
      ...(clampedTimeout ? { clampedTimeout } : {}),
    };
  }

  async evalInFrame(target: BrowserTarget, expression: string, frame: ChildFrameSelector, explicitTabId?: string, paneId?: 'desktop' | 'mobile'): Promise<unknown> {
    const tabId = this.resolveTargetTab(target, explicitTabId);
    if (!expression.trim()) throw new CapabilityError('INVALID_ARGUMENT', 'JavaScript expression is required');
    const childFrame = normalizeChildFrameSelector(frame);
    if (typeof this.host.evalJsInFrame !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Frame-targeted evaluation is not supported by this host');
    }
    return this.passivePool.execute(
      tabId,
      async () => {
        try {
          return await this.host.evalJsInFrame!(expression, childFrame, tabId, paneId);
        } finally {
          this.host.noteVisualActivity?.(tabId);
        }
      },
      { tier: 'lightweight' }
    );
  }

  async observe(
    target: BrowserTarget,
    runId: string,
    attemptId: string,
    params: BrowserObserveParams = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<BrowserObserveResult> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';

    const requested = params.components && params.components.length > 0
      ? params.components
      : ['snapshot'];

    if (requested.length > 4) {
      throw new CapabilityError('INVALID_ARGUMENT', 'At most 4 observation components can be requested');
    }

    return this.passivePool.execute(tabId, async () => {
      const readIdentity = (): ObservationIdentity => ({
        browserEpoch: this.host.getBrowserEpoch ? this.host.getBrowserEpoch() : target.browserEpoch,
        documentGeneration: this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1),
        mutationRevision: this.host.getMutationRevision ? this.host.getMutationRevision(tabId) : 1,
      });
      const initialIdentity = readIdentity();
      const assertCoherent = (): void => {
        const current = readIdentity();
        if (current.browserEpoch !== initialIdentity.browserEpoch || current.documentGeneration !== initialIdentity.documentGeneration) {
          throw new CapabilityError('TARGET_STALE', 'Browser or document identity changed during observation', staleDetails('dom-drift', { tabId }));
        }
        if (!sameObservationIdentity(current, initialIdentity)) {
          throw new CapabilityError('INTEGRITY_COMPROMISED', 'DOM mutation revision changed during observation');
        }
      };
      const startAll = Date.now();
      const perComponent: Record<string, { start: number; end: number }> = {};
      const sequence: number[] = [];
      const buffered: {
        dom?: string;
        screenshot?: Buffer;
        snapshot?: string;
        diagnostics?: { console: unknown[]; failures: unknown[] };
      } = {};

      for (let i = 0; i < requested.length; i++) {
        const comp = requested[i]!;
        sequence.push(i + 1);
        const compStart = Date.now();

        if (comp === 'dom') {
          buffered.dom = await this.host.getDom(params.selector, tabId, effectivePane);
        } else if (comp === 'screenshot') {
          const base64 = await this.host.captureScreenshot(undefined, tabId, effectivePane);
          if (!base64 || base64.length === 0) {
            throw new CapabilityError('TARGET_STALE', `Failed to capture non-empty screenshot component for observe on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
          }
          buffered.screenshot = Buffer.from(base64, 'base64');
          if (buffered.screenshot.length === 0) {
            throw new CapabilityError('TARGET_STALE', `Failed to decode screenshot component for observe on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
          }
        } else if (comp === 'snapshot') {
          const snapshotText = this.host.agentSnapshot ? await this.host.agentSnapshot(tabId, effectivePane) : '';
          buffered.snapshot = limit(snapshotText, 128 * 1024);
        } else if (comp === 'diagnostics') {
          buffered.diagnostics = this.host.getDiagnostics ? this.host.getDiagnostics(tabId) : { console: [], failures: [] };
        }

        perComponent[comp] = { start: compStart, end: Date.now() };
        assertCoherent();
      }

      assertCoherent();
      const resultComponents: BrowserObserveResult['components'] = {};
      if (buffered.dom !== undefined) {
        resultComponents.dom = this.artifacts
          ? await this.stageArtifact({ kind: 'dom', mime: 'text/html', data: buffered.dom, runId, attemptId, projectId: target.projectId, workspaceId: target.workspaceId, maxBytes: 8 * 1024 * 1024 })
          : limit(buffered.dom, 512 * 1024);
      }
      if (buffered.screenshot !== undefined) {
        resultComponents.screenshot = this.artifacts
          ? await this.stageArtifact({ kind: 'screenshot', mime: 'image/png', data: buffered.screenshot, runId, attemptId, projectId: target.projectId, workspaceId: target.workspaceId, maxBytes: 8 * 1024 * 1024 })
          : limit(buffered.screenshot.toString('base64'), 512 * 1024);
      }
      if (buffered.snapshot !== undefined) resultComponents.snapshot = buffered.snapshot;
      if (buffered.diagnostics !== undefined) resultComponents.diagnostics = buffered.diagnostics;

      const endAll = Date.now();
      return {
        target: {
          tabId,
          paneId: effectivePane,
          browserEpoch: initialIdentity.browserEpoch,
          documentGeneration: initialIdentity.documentGeneration,
          mutationRevision: initialIdentity.mutationRevision,
        },
        components: resultComponents,
        metadata: {
          timestamps: { start: startAll, end: endAll, perComponent },
          driftMs: endAll - startAll,
          sequence,
        },
      };
    });
  }

  async wait(
    target: BrowserTarget,
    params: BrowserWaitParams,
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    signal?: AbortSignal
  ): Promise<BrowserWaitResult> {
    const effectiveCondition = params?.condition || params?.type;
    if (!params || !effectiveCondition) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Wait condition is required');
    }
    params = { ...params, condition: effectiveCondition };
    if (params.condition === 'timeout') {
      const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
      const delayMs = Math.min(Math.max(typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) ? params.timeoutMs : 1000, 0), this.waitRegistry.maxTimeoutMs);
      const sleepStartedAt = Date.now();
      return this.waitRegistry.execute(tabId, async (waitSignal) => {
        const startTime = Date.now();
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
        };
        if (waitSignal.aborted) {
          onAbort();
        } else {
          waitSignal.addEventListener('abort', onAbort, { once: true });
        }
        try {
          await promise;
        } finally {
          waitSignal.removeEventListener('abort', onAbort);
        }
        // A requested delay above the ceiling was cut short: report that instead of a plain success.
        return this.clampedWaitResult(params, 'timeout', startTime) ?? {
          satisfied: true,
          condition: 'timeout',
          durationMs: Date.now() - startTime,
        };
      }, { timeoutMs: delayMs + 2000, signal }).catch((err: unknown) => {
        const clamped = this.clampedWaitResult(params, 'timeout', sleepStartedAt, err);
        if (clamped) {
          // A sleep for the ceiling itself races the registry deadline that guards it: the full delay elapsed, so it is a success.
          if (clamped.clamped !== true) return { satisfied: true, condition: 'timeout', durationMs: Date.now() - sleepStartedAt };
          return clamped;
        }
        throw err;
      });
    }
    if (params.condition === 'images-settled') {
      if (typeof params.timeoutMs === 'number' && !Number.isFinite(params.timeoutMs)) {
        throw new CapabilityError('INVALID_ARGUMENT', 'timeoutMs must be a finite number of milliseconds');
      }
      // A timeout above the longest wait the registry honours never reaches the
      // caller: rather than let the registry clamp silently, refuse explicitly
      // and name the effective ceiling so the caller re-issues inside it.
      if (typeof params.timeoutMs === 'number' && params.timeoutMs > BROWSER_WAIT_MAX_TIMEOUT_MS) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `timeoutMs ${params.timeoutMs} exceeds the allowed budget for this capability: a wait is bounded at ${BROWSER_WAIT_MAX_TIMEOUT_MS}ms, so an images-settled wait cannot observe longer than that`,
          { requestedTimeoutMs: params.timeoutMs, effectiveMaxTimeoutMs: BROWSER_WAIT_MAX_TIMEOUT_MS }
        );
      }
    }
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';
    return this.waitOnTab(tabId, target, params, effectivePane, signal);
  }

  private waitOnTab(tabId: string, target: Pick<BrowserTarget, 'documentGeneration'>, params: BrowserWaitParams,
    effectivePane: 'desktop' | 'mobile', signal?: AbortSignal): Promise<BrowserWaitResult> {

    const waitStartedAt = Date.now();
    return this.waitRegistry.execute(tabId, async (waitSignal) => {
      if (waitSignal.aborted) {
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }
      const startTime = Date.now();

      if (params.condition === 'network_idle' || params.condition === 'network') {
        if (this.host.getNetworkTracker) {
          const tracker = this.host.getNetworkTracker();
          if (tracker && typeof tracker.isAttached === 'function' && !tracker.isAttached(tabId, effectivePane)) {
            if (typeof tracker.ensureAttached === 'function') {
              await tracker.ensureAttached(tabId, effectivePane);
            }
          }
          if (tracker && typeof tracker.isAttached === 'function' && !tracker.isAttached(tabId, effectivePane)) {
            throw new CapabilityError('TARGET_STALE', `FirstPartyNetworkTracker is not attached for target "${tabId}:${effectivePane}"`, staleDetails('tab-gone', { tabId }));
          }
          if (tracker && typeof tracker.awaitQuiescence === 'function') {
            const res = await tracker.awaitQuiescence(
              tabId,
              effectivePane,
              { idleWindowMs: params.idleWindowMs ?? 500, maxCeilingMs: params.timeoutMs ?? 5000, requireAttached: true },
              waitSignal
            );
            return {
              satisfied: res.settled && !res.timedOut,
              condition: params.condition,
              durationMs: res.durationMs,
              details: { timedOut: res.timedOut },
            };
          }
        }
      }

      // The images probe is port-owned: the pre-capture sample counts pending,
      // unmaterialized (lazy-source) and broken rasters, and every count must
      // reach zero before the wait is satisfied — a srcless or broken image is
      // never tolerated as settled.
      if (params.condition === 'images-settled') {
        const sampleExpr = buildPreCaptureSampleExpr({ fullPage: false });
        let lastSample: Record<string, unknown> | null = null;
        let lastProbeError: string | undefined;
        while (!waitSignal.aborted) {
          if (typeof this.host.evalJs === 'function') {
            try {
              const raw = await this.host.evalJs(sampleExpr, tabId, effectivePane);
              const sample = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
              if (sample) {
                lastSample = sample;
                lastProbeError = undefined;
                const pending = typeof sample.pendingImages === 'number' ? sample.pendingImages : 0;
                // A sample without a srcless count predates the materialization
                // probe; treating it as zero would silently tolerate images the
                // page never materialized, so the count must be measured.
                const srcless = typeof sample.srclessImages === 'number' ? sample.srclessImages : null;
                const broken = Array.isArray(sample.brokenImages) ? sample.brokenImages.length : 0;
                if (pending === 0 && srcless === 0 && broken === 0) {
                  return {
                    satisfied: true,
                    condition: params.condition,
                    durationMs: Date.now() - startTime,
                    details: { imageCount: typeof sample.imageCount === 'number' ? sample.imageCount : undefined },
                  };
                }
              }
            } catch (err) {
              // Same contract as the actionability probe: an eval failure is
              // not-yet-satisfied, and the wait polls again.
              lastProbeError = err instanceof Error ? err.message : String(err);
            }
          }
          await delayWithSignal(50, waitSignal);
        }
        throw (waitSignal.reason || new CapabilityError(
          'WAIT_ABORTED',
          'Wait was aborted',
          { lastSample, lastProbeError }
        ));
      }
      if (this.host.wait) {
        return await this.host.wait({ ...params, tabId, paneId: effectivePane }, waitSignal);
      }

      if (params.condition === 'document_loaded') {
        const docGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1);
        return {
          satisfied: true,
          condition: 'document_loaded',
          durationMs: Date.now() - startTime,
          details: { documentGeneration: docGen },
        };
      }

      if (params.condition === 'generation') {
        const baselineGen = this.host.getDocumentGeneration
          ? this.host.getDocumentGeneration(tabId)
          : (target.documentGeneration || 1);
        while (!waitSignal.aborted) {
          const currentGen = this.host.getDocumentGeneration
            ? this.host.getDocumentGeneration(tabId)
            : (target.documentGeneration || 1);
          const satisfied = typeof params.minGeneration === 'number'
            ? currentGen >= params.minGeneration
            : currentGen > baselineGen;
          if (satisfied) {
            return {
              satisfied: true,
              condition: params.condition,
              durationMs: Date.now() - startTime,
              details: {
                baselineGeneration: baselineGen,
                currentGeneration: currentGen,
                minGeneration: params.minGeneration,
              },
            };
          }
          await delayWithSignal(50, waitSignal);
        }
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }

      if (params.condition === 'navigation') {
        const startGen = typeof this.host.getSemanticDocumentGeneration === 'function'
          ? this.host.getSemanticDocumentGeneration(tabId, effectivePane)
          : (this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1));
        const expectedPattern = params.urlPattern || params.url;

        while (!waitSignal.aborted) {
          if (typeof this.host.getLastNavigationFailure === 'function') {
            const failure = this.host.getLastNavigationFailure(tabId);
            if (failure) {
              const failureCause = failure.cause || (failure.timedOut ? 'NAVIGATION_TIMEOUT' : 'TARGET_STALE');
              const message = failure.message || 'Navigation failed or timed out before a load-complete document was available';
              // Same contract as navigate(): the recorded cause IS the wire code —
              // a navigation timeout is not a stale target.
              const liveUrl = await this.getLiveTabUrl(tabId).catch(() => '');
              const challenge = this.refuseAntiBot(liveUrl, tabId);
              if (challenge) throw challenge;
              throw new CapabilityError(
                failureCause as CapabilityErrorCode,
                `[${failureCause}] ${message}`,
                failureCause === 'TARGET_STALE'
                  ? staleDetails('navigated-away', { tabId })
                  : navigationOutcomeDetails(undefined, liveUrl, tabId)
              );
            }
          }

          const currentGen = typeof this.host.getSemanticDocumentGeneration === 'function'
            ? this.host.getSemanticDocumentGeneration(tabId, effectivePane)
            : (this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : (target.documentGeneration || 1));

          const currentUrl = await this.getLiveTabUrl(tabId).catch(() => '');

          const genSatisfied = typeof params.minGeneration === 'number'
            ? currentGen >= params.minGeneration
            : currentGen > startGen;

          const urlSatisfied = expectedPattern ? matchesUrlPattern(currentUrl, expectedPattern) : true;

          if (genSatisfied && urlSatisfied) {
            return {
              satisfied: true,
              condition: params.condition,
              durationMs: Date.now() - startTime,
              details: {
                startGeneration: startGen,
                documentGeneration: currentGen,
                url: currentUrl,
              },
            };
          }

          await delayWithSignal(50, waitSignal);
        }
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }

      if (
        params.condition === 'actionability' ||
        ((params.condition === 'selector' || params.condition === 'ref') && params.state === 'actionable')
      ) {
        const targetSelector = params.selector;
        const targetRef = params.ref;
        if (!targetSelector && !targetRef) {
          throw new CapabilityError('INVALID_ARGUMENT', 'actionability condition requires selector or ref');
        }
        // Resolved once: the registry descriptor names the element the snapshot described.
        const targetLocator = this.refLocator(tabId, effectivePane, targetRef, false);

        while (!waitSignal.aborted) {
          let checkResult: { actionable: boolean; reason?: string; rect?: { x: number; y: number; width: number; height: number } } | null = null;
          if (typeof this.host.evalJs === 'function') {
            try {
              const raw = await this.host.evalJs(
                buildActionabilityCheckScript(targetSelector, targetRef, targetLocator),
                tabId,
                effectivePane
              );
              if (raw === true) {
                checkResult = { actionable: true };
              } else if (raw && typeof raw === 'object' && 'actionable' in raw) {
                checkResult = raw as { actionable: boolean; reason?: string; rect?: { x: number; y: number; width: number; height: number } };
              }
            } catch {
              // Ignore eval error and retry
            }
          }

          if (checkResult === null && typeof this.host.getDom === 'function') {
            try {
              const dom = await this.host.getDom(targetSelector, tabId, effectivePane);
              if (dom && dom.length > 0) {
                checkResult = { actionable: true };
              }
            } catch {}
          }

          if (checkResult?.actionable === true) {
            return {
              satisfied: true,
              condition: params.condition,
              durationMs: Date.now() - startTime,
              details: {
                selector: targetSelector,
                ref: targetRef,
                rect: checkResult.rect,
              },
            };
          }

          await delayWithSignal(50, waitSignal);
        }
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }

      if (params.condition === 'url' || params.condition === 'url_match') {
        const pattern = params.urlPattern || params.url || '';
        while (!waitSignal.aborted) {
          const currentUrl = await this.getLiveTabUrl(tabId).catch(() => '');
          if (matchesUrlPattern(currentUrl, pattern)) {
            return {
              satisfied: true,
              condition: params.condition,
              durationMs: Date.now() - startTime,
              details: { url: currentUrl, pattern },
            };
          }
          await delayWithSignal(50, waitSignal);
        }
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }

      if (params.condition === 'dom-stable' || params.condition === 'dom_stable') {
        const idleWindowMs = params.idleWindowMs ?? 500;
        let initialRevision = typeof this.host.getMutationRevision === 'function' ? this.host.getMutationRevision(tabId) : 1;
        const readLastMutationAt = (): number | undefined => {
          if (typeof this.host.getLastMutationAt !== 'function') return undefined;
          const ts = this.host.getLastMutationAt(tabId);
          return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined;
        };
        const initialLastMutationAt = readLastMutationAt();
        let quietSince = initialLastMutationAt !== undefined ? Math.min(Date.now(), initialLastMutationAt) : Date.now();
        if (initialLastMutationAt !== undefined && Date.now() - quietSince >= idleWindowMs) {
          return {
            satisfied: true,
            condition: params.condition,
            durationMs: Date.now() - startTime,
            details: { mutationRevision: initialRevision, idleWindowMs },
          };
        }
        while (!waitSignal.aborted) {
          const remaining = Math.max(0, idleWindowMs - (Date.now() - quietSince));
          if (remaining === 0) {
            return {
              satisfied: true,
              condition: params.condition,
              durationMs: Date.now() - startTime,
              details: { mutationRevision: initialRevision, idleWindowMs },
            };
          }
          await delayWithSignal(Math.min(50, remaining), waitSignal);
          const currentRevision = typeof this.host.getMutationRevision === 'function' ? this.host.getMutationRevision(tabId) : 1;
          const currentLastMutationAt = readLastMutationAt();
          if (currentRevision !== initialRevision) {
            initialRevision = currentRevision;
            quietSince = currentLastMutationAt !== undefined
              ? Math.min(Date.now(), Math.max(quietSince, currentLastMutationAt))
              : Date.now();
            continue;
          }
          if (currentLastMutationAt !== undefined && currentLastMutationAt > quietSince) {
            quietSince = Math.min(Date.now(), currentLastMutationAt);
          }
        }
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }

      if (params.condition === 'selector' && params.selector) {
        const sel = params.selector;
        const expectedState = params.state || 'attached';

        while (!waitSignal.aborted) {
          let found = false;
          if (typeof this.host.getDom === 'function') {
            const dom = await this.host.getDom(sel, tabId, effectivePane).catch(() => '');
            found = Boolean(dom && dom.length > 0);
          } else if (typeof this.host.evalJs === 'function') {
            const evalFound = await this.host.evalJs(`Boolean(document.querySelector(${JSON.stringify(sel)}))`, tabId, effectivePane).catch(() => false);
            found = Boolean(evalFound);
          }

          let stateMatches = false;
          if (expectedState === 'attached') {
            stateMatches = found;
          } else if (expectedState === 'detached') {
            stateMatches = !found;
          } else if (expectedState === 'visible' || expectedState === 'hidden') {
            if (!found) {
              stateMatches = expectedState === 'hidden';
            } else if (typeof this.host.evalJs === 'function') {
              const visible = await this.host.evalJs(`(() => {
                const el = document.querySelector(${JSON.stringify(sel)});
                if (!el) return false;
                const s = window.getComputedStyle ? window.getComputedStyle(el) : el.style || {};
                return s.display !== 'none' && s.visibility !== 'hidden' && parseFloat(s.opacity || '1') > 0;
              })()`, tabId, effectivePane).catch(() => false);
              stateMatches = expectedState === 'visible' ? Boolean(visible) : !visible;
            } else {
              stateMatches = expectedState === 'visible' ? found : !found;
            }
          }

          if (stateMatches) {
            return {
              satisfied: true,
              condition: 'selector',
              durationMs: Date.now() - startTime,
              details: { selector: sel, state: expectedState },
            };
          }

          await delayWithSignal(50, waitSignal);
        }
        throw (waitSignal.reason || new CapabilityError('WAIT_ABORTED', 'Wait was aborted'));
      }

      return {
        satisfied: true,
        condition: params.condition,
        durationMs: Date.now() - startTime,
      };
    }, { timeoutMs: params.timeoutMs, signal }).catch((err: unknown) => {
      const clamped = this.clampedWaitResult(params, String(params.condition), waitStartedAt, err);
      if (clamped) return clamped;
      throw err;
    });
  }

  /**
   * The result a wait resolves with when it ends on the wait registry's own deadline: not an error, the
   * caller simply calls wait again. `clamped` is set only when the caller asked for more than the ceiling.
   * Without `err` (a sleep that finished) only a request above the ceiling qualifies; with `err` only the
   * registry's own deadline qualifies, whatever value the caller asked for, so a wait for exactly the
   * ceiling (or any shorter one) answers the same way instead of dying with LEASE_EXPIRED.
   */
  private clampedWaitResult(params: BrowserWaitParams, condition: string, startedAt: number, err?: unknown): BrowserWaitResult | null {
    const max = this.waitRegistry.maxTimeoutMs;
    const asked = typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) ? params.timeoutMs : undefined;
    if (err === undefined) {
      if (asked === undefined || asked <= max) return null;
    } else if (!isWaitDeadlineError(err)) {
      return null;
    }
    const requested = asked ?? Math.min(max, this.waitRegistry.defaultTimeoutMs);
    const clamped = requested > max;
    const ranMs = Math.min(requested, max);
    return {
      satisfied: false,
      timedOut: true,
      ...(clamped ? { clamped: true } : {}),
      requestedTimeoutMs: requested,
      maxTimeoutMs: max,
      condition,
      durationMs: Date.now() - startedAt,
      message: clamped
        ? `The condition was not met within the ${max}ms ceiling of one wait (requested ${requested}ms). Call wait again for the remaining time.`
        : `The condition was not met within the requested ${ranMs}ms. This is a timeout answer, not a failure: call wait again, or check the page state.`,
    };
  }

  /**
   * Refuse a creation whose anchor tab no longer exists, so nothing is allocated for a
   * session that has nothing to adopt into.
   *
   * An anchor that no longer exists cannot adopt anything: `adoptChildTab` refuses an
   * identifier that is not a live tab, and reporting that refusal as a quota breach sends
   * the caller hunting for tabs to close while its own managed set holds one id (measured:
   * a session whose bound tab was closed mid-session received "browser tab quota reached"
   * with 1 counted tab). The two failures have different recoveries, so they are reported
   * apart: a dead anchor is rebound, a full session closes a tab.
   *
   * This is the liveness seam `openTab` reads before it allocates, defined once so the
   * refusal cannot depend on *when* the anchor was lost: allocation is not instantaneous,
   * and an anchor can be closed between the gate's read and the adopt call.
   */
  private assertAnchorTabLive(boundTabId: string | undefined): void {
    if (boundTabId && this.host.hasTab && !this.host.hasTab(boundTabId)) {
      throw new CapabilityError('TARGET_STALE', `Cannot open a tab for session '${boundTabId}': the session's anchor tab no longer exists, so a new tab has nothing to be adopted into. Rebind the session to a live tab (anti.browser.rebind_target), then retry.`, {
        cause: 'tab-gone',
        boundTabId,
        recovery: 'anti.browser.rebind_target',
      });
    }
  }

  /**
   * Verify - and return - the capsule that authorizes a routed creation, read from the
   * anchor tab's own measured affiliation, never from the globally active capsule.
   *
   * The same definition serves the pre-allocation gate and the post-adoption re-read, so a
   * routed creation that could not be adopted is classified against the affiliation the
   * anchor holds NOW rather than the one it held when the child was allocated.
   */
  private verifyRoutedAnchorCapsule(boundTabId: string | undefined, target: BrowserTarget | undefined): { capsuleId?: string; projectId?: string } {
    if (!(target && target.projectId && target.workspaceId)) return {};
    if (!boundTabId) {
      // A routed request without a bound anchor cannot verify where the child
      // belongs. Returning undefined would let host.createTab fall back to the
      // window's active capsule — minting the tab in whatever project the user
      // last opened. Fail closed instead.
      throw new CapabilityError(
        'TARGET_REQUIRED',
        `Cannot open a routed tab for project '${target.projectId}': this session is not bound to an anchor tab. Rebind the session to a live tab in the target capsule (anti.browser.rebind_target), then retry.`,
        { targetProjectId: target.projectId, targetWorkspaceId: target.workspaceId, recovery: 'anti.browser.rebind_target' }
      );
    }
    if (!this.host.resolveTabAffiliation) {
      throw new CapabilityError(
        'CAPABILITY_NOT_FOUND',
        `Cannot verify affiliation for anchor tab '${boundTabId}': host does not implement resolveTabAffiliation. A routed tab (project: '${target.projectId}', workspace: '${target.workspaceId}') cannot be created without verified affiliation. Implement resolveTabAffiliation on the host or rebind to an unrouted session.`,
        {
          boundTabId,
          targetProjectId: target.projectId,
          targetWorkspaceId: target.workspaceId,
          recovery: 'implement resolveTabAffiliation on host or use unrouted target',
        }
      );
    }
    const affiliation = this.host.resolveTabAffiliation(boundTabId);
    if (!affiliation) {
      throw new CapabilityError(
        'TARGET_STALE',
        `Cannot open a routed tab for session '${boundTabId}': the anchor tab is not owned by any capsule (measured affiliation: undefined). A routed tab requires a verified capsule affiliation matching project '${target.projectId}' and workspace '${target.workspaceId}'. Rebind the session to a live tab owned by an active capsule (anti.browser.rebind_target), then retry.`,
        {
          cause: 'unowned',
          boundTabId,
          targetProjectId: target.projectId,
          targetWorkspaceId: target.workspaceId,
          recovery: 'anti.browser.rebind_target',
        }
      );
    }
    if (!affiliation.projectId || !affiliation.workspaceId) {
      // An unassigned anchor capsule is the absence of an affiliation, not a conflicting one,
      // and the child is still pinned to the anchor's own capsule below - so nothing here
      // inherits the globally active capsule. Refusing instead stranded every session whose
      // anchor tab lives in a capsule no project claims (measured: `anti.browser.tabs.create`
      // refused with POLICY_DENIED for an automation tab in an unassigned capsule while the
      // authority still carried the boot project/workspace).
      //
      // The pin is what makes proceeding safe, so a capsule that cannot be named still
      // refuses: an unnamed capsule would let `createTab` fall back to the window's or the
      // active capsule, which is exactly the inheritance this gate exists to prevent.
      if (!affiliation.capsuleId) {
        throw new CapabilityError(
          'POLICY_DENIED',
          `Cannot open a routed tab for session '${boundTabId}': the anchor tab's capsule is Unassigned (measured project: 'none', workspace: 'none') and names no capsule to pin the new tab to, so the creation could only inherit the active capsule. Rebind the session to a tab in an assigned capsule (anti.browser.rebind_target), then retry.`,
          {
            boundTabId,
            measuredProjectId: affiliation.projectId,
            measuredWorkspaceId: affiliation.workspaceId,
            targetProjectId: target.projectId,
            targetWorkspaceId: target.workspaceId,
            state: 'Unassigned',
            recovery: 'anti.browser.rebind_target',
          }
        );
      }
      console.warn(
        `[browser-control-port] Opening a tab for session '${boundTabId}' in unassigned capsule ` +
        `'${affiliation.capsuleId}': the anchor tab's capsule claims no project/workspace, while the request names ` +
        `project '${target.projectId}', workspace '${target.workspaceId}'. The tab is pinned to the anchor's own ` +
        'capsule and does not inherit the active capsule; open the project/workspace explicitly to route it there.'
      );
      return { capsuleId: affiliation.capsuleId };
    }
    if (affiliation.projectId !== target.projectId || affiliation.workspaceId !== target.workspaceId) {
      throw new CapabilityError(
        'POLICY_DENIED',
        `Cannot open a routed tab for session '${boundTabId}': anchor tab affiliation (project: '${affiliation.projectId}', workspace: '${affiliation.workspaceId}') conflicts with requested target (project: '${target.projectId}', workspace: '${target.workspaceId}'). A tab creation cannot bridge across different project/workspace affiliations. Rebind to a session matching the target project and workspace, then retry.`,
        {
          boundTabId,
          capsuleId: affiliation.capsuleId,
          measuredProjectId: affiliation.projectId,
          measuredWorkspaceId: affiliation.workspaceId,
          targetProjectId: target.projectId,
          targetWorkspaceId: target.workspaceId,
          recovery: 'rebind to a session matching target project and workspace',
        }
      );
    }
    return { capsuleId: affiliation.capsuleId, projectId: affiliation.projectId };
  }

  openTab(options: OpenTabOptions = {}, context?: { target?: BrowserTarget; authenticatedProjectId?: string; originTerminalSessionId?: string; attachmentId?: string }): { tabId: string } {
    if (!this.host.createTab) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'createTab is not supported by host');
    if (options.cookieJar !== undefined) {
      assertPartitionNotLegacyPrivate(options.cookieJar, { cookieJar: options.cookieJar });
    }
    const boundTabId = context?.target?.tabId;
    // The projectId selector is validated before any allocation: it may only
    // restate the session's authenticated project — a foreign or unbound
    // selector is refused here, before an anchor is probed or a tab exists.
    // It selects nothing beyond the authority the target already carries.
    this.assertProjectSelectorWithinScope(options.projectId, context?.target, context?.authenticatedProjectId);
    // A verification page the target host already served this session's partition: do not open
    // another tab to feed the detector. An ephemeral tab and a named-jar tab get a partition of
    // their own, so the bound tab's latch does not describe them (a later navigate in the new
    // tab is latched against its own partition).
    if (options.ephemeral !== true && !options.cookieJar) this.assertAntiBotNotLatched(boundTabId, options.url, boundTabId);
    this.assertAnchorTabLive(boundTabId);
    if (boundTabId && this.host.getManagedTabIds) {
      // The same pruning source the adopt path counts: a closed tab can never be
      // counted here and ignored there.
      const currentTabs = this.host.getManagedTabIds(boundTabId);
      if (currentTabs && currentTabs.size >= SESSION_TAB_LIMIT) {
        const closableTabIds = this.closableTabIds(boundTabId, currentTabs);
        const ownedByThisAgent = [...currentTabs].slice(0, SESSION_TAB_LIMIT).map((id) => {
          const url = this.safeTabUrl(id);
          return { id, ...(url ? { url } : {}), closable: closableTabIds.includes(id) };
        });
        const ownedList = ownedByThisAgent.map((tab) => (tab.url ? `${tab.id} (${tab.url})` : tab.id)).join(', ');
        throw new CapabilityError('POLICY_DENIED', `Browser tab limit reached (${currentTabs.size}/${SESSION_TAB_LIMIT} tabs in this session). Close a tab this session owns${closableTabIds.length > 0 ? ` (closable: ${closableTabIds.join(', ')})` : ''}, then retry. Tabs counted: ${ownedList}.`, {
          ownedByThisAgent,
          tabId: boundTabId,
          used: currentTabs.size,
          limit: SESSION_TAB_LIMIT,
          countedTabIds: [...currentTabs].slice(0, SESSION_TAB_QUOTA_SAMPLE_MAX),
          closableTabIds,
          recovery: 'anti.browser.tabs.close {tabId} on a tab this session owns, then retry anti.browser.tabs.create',
        });
      }
    }
    const target = context?.target;
    const routed = Boolean(target && target.projectId && target.workspaceId);
    // Phase 2: routed tab creation must be authorized by the anchor tab's own
    // verified affiliation and must never inherit the globally active capsule.
    const verified = this.verifyRoutedAnchorCapsule(boundTabId, target);
    // A named jar is durable, an ephemeral tab is not: refused here as well because the port is
    // also reached by in-process callers that never pass through the capability boundary.
    if (options.cookieJar !== undefined && options.ephemeral === true) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        'options.cookieJar cannot be combined with options.ephemeral=true: an ephemeral tab has no durable jar to join',
        { cookieJar: options.cookieJar, ephemeral: options.ephemeral }
      );
    }
    // When userFacing is true, tab opens directly on the visible user plane (non-ephemeral, plane: 'user').
    if (options.userFacing === true && options.ephemeral === true) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        'options.userFacing=true cannot be combined with contradictory options.ephemeral=true',
        { userFacing: options.userFacing, ephemeral: options.ephemeral }
      );
    }
    const wantsUserPlane = options.userFacing === true;
    const isEphemeral = wantsUserPlane ? false : options.ephemeral;
    const plane = wantsUserPlane ? ('user' as const) : ('agent' as const);

    const unroutedProjectId = routed
      ? undefined
      : this.resolveEffectiveProjectId(context?.authenticatedProjectId, context?.target?.projectId, options.projectId);
    const createOptions = (routed && target && target.projectId && target.workspaceId)
      ? {
          ephemeral: isEphemeral,
          ...(options.cookieJar ? { cookieJar: options.cookieJar } : {}),
          devicePresetId: options.devicePresetId,
          mobile: options.mobile,
          ...(verified.capsuleId ? { capsuleId: verified.capsuleId } : {}),
          // The capsule's own project, so the host stamps the child under it rather than
          // under whichever project the anchor's window happens to be presenting.
          // An Unassigned anchor capsule leaves `verified.projectId` unset on purpose:
          // never fall back to `target.projectId` and stamp a project onto an Unassigned tab.
          ...(verified.projectId ? { projectId: verified.projectId } : {}),
          ...(boundTabId ? { anchorTabId: boundTabId } : {}),
          ...(context?.originTerminalSessionId ? { createdByTerminalId: context.originTerminalSessionId } : {}),
          plane,
        }
      : {
          ephemeral: isEphemeral,
          ...(options.cookieJar ? { cookieJar: options.cookieJar } : {}),
          devicePresetId: options.devicePresetId,
          mobile: options.mobile,
          // `anchorTabId` params are validated transport-side and arrive via the
          // bound target on the routed branch; the unrouted branch must not
          // forward a raw caller-supplied anchor past authority checks.
          ...(unroutedProjectId ? { projectId: unroutedProjectId } : {}),
          ...(context?.originTerminalSessionId ? { createdByTerminalId: context.originTerminalSessionId } : {}),
          plane,
        };
    const tabId = this.host.createTab(options.url || 'about:blank', options.activate ?? false, createOptions);
    if (boundTabId && this.host.adoptChildTab) {
      // A tab this session cannot own is a tab it can never list, address or
      // close: close it and fail instead of handing back a leak.
      // If the anchor died between assertAnchorTabLive and here, the adopt call
      // throws TARGET_STALE before it can answer false — close the fresh child
      // first so the race cannot leak an ownerless agent tab.
      let adopted: boolean;
      try {
        adopted = this.host.adoptChildTab(boundTabId, tabId);
      } catch (adoptErr) {
        try { this.host.closeTab?.(tabId, 'agent-adopt-failed'); } catch {}
        throw adoptErr;
      }
      if (adopted === false) {
        this.host.closeTab?.(tabId, 'agent-adopt-failed');
        // `adopted === false` does not say why: a closed anchor, an anchor that lost the
        // requested affiliation and a pool that refused the tab all produce the same value,
        // and the gate that read the anchor as live ran before the child was allocated.
        // Re-read the anchor through that gate's own seams and classify on the fresh reading,
        // so the caller gets the recovery that actually applies - rebind a dead or
        // unauthorized anchor, close a tab only when the anchor can genuinely still adopt.
        // Both reads are synchronous, so this adds no await in which the anchor could change
        // again, and the classification cannot drift from the gate's vocabulary.
        this.assertAnchorTabLive(boundTabId);
        this.verifyRoutedAnchorCapsule(boundTabId, target);
        // Re-read the same pruned source the gate and the adopt path count, so
        // the refusal reports the set the host actually refused on.
        // Report the state that was measured, never the limit by default. The gate above
        // already refuses a counted set that reaches the limit, so this branch is the
        // safety net for a host that says no for any other reason: naming a quota that was
        // not reached there hides the real recovery.
        const counted = this.host.getManagedTabIds ? this.host.getManagedTabIds(boundTabId) : undefined;
        const used = counted ? counted.size : undefined;
        const countedTabIds = counted ? [...counted].slice(0, SESSION_TAB_QUOTA_SAMPLE_MAX) : [];
        if (used !== undefined && used >= SESSION_TAB_LIMIT) {
          throw new CapabilityError('POLICY_DENIED', `Browser tab '${tabId}' could not be adopted into session '${boundTabId}' (browser tab quota reached, ${used}/${SESSION_TAB_LIMIT}); the tab was closed instead of leaking outside the session`, {
            tabId,
            boundTabId,
            used,
            limit: SESSION_TAB_LIMIT,
            countedTabIds,
            closableTabIds: this.closableTabIds(boundTabId, counted),
            recovery: 'anti.browser.tabs.close {tabId} on a tab this session owns, then retry anti.browser.tabs.create',
          });
        }
        throw new CapabilityError('SESSION_STALE', `Browser tab '${tabId}' could not be adopted into session '${boundTabId}' although its anchor is live (${used ?? 'unknown'} of ${SESSION_TAB_LIMIT} counted tabs); the tab was closed instead of leaking outside the session`, {
          tabId,
          boundTabId,
          used,
          limit: SESSION_TAB_LIMIT,
          countedTabIds,
        });
      }
    }
    return { tabId };
  }

  /**
   * Open blank before navigation so a wait cannot accidentally match the initial document.
   * For local documents the same navigation path ensures workspace admission
   * (`admitLocalFileNavigation`: an existing regular file, no reparse traversal, inside the
   * caller's root) guards tab creation exactly as it guards a navigation, with the same refusal
   * text and loopback serve hint. The host's capsule-preview shortcut stays what it is — the
   * app's own UI affordance — because the blank creation never names a file to it.
   *
   * A refusal closes the tab this call just created: the caller asked for a document the session
   * may not reach, so leaving an empty agent tab behind would be a leak, not a partial success.
   */
  async openTabAndWait(
    options: OpenTabOptions & { url: string },
    context: Parameters<BrowserControlPort['openTab']>[1],
    navigation: NavigationOptions
  ): Promise<{ tabId: string; url?: string; navigated: boolean; dialog?: JsDialogDescription }> {
    const opened = this.openTab({ ...options, url: 'about:blank' }, context);
    let outcome: NavigationTabOutcome;
    try {
      outcome = await this.navigateTab(opened.tabId, options.url, navigation);
    } catch (error) {
      try { this.host.closeTab?.(opened.tabId, 'agent-open-refused'); } catch {}
      throw error;
    }
    if (outcome.dialog) return { tabId: opened.tabId, navigated: false, dialog: outcome.dialog };
    if (!outcome.navigated) return { tabId: opened.tabId, navigated: false, ...(outcome.committedUrl ? { url: outcome.committedUrl } : {}) };
    if (!isLocalDocumentTarget(options.url)) {
      return { tabId: opened.tabId, navigated: !outcome.timedOut, ...(outcome.committedUrl ? { url: outcome.committedUrl } : {}) };
    }
    // A tab created a moment ago is still finishing its own blank document, and the host's load
    // waiter can answer for that one (measured on the live app: `navigated:true, url:about:blank`
    // while the file committed milliseconds later). The row names the file only once the page
    // itself reports it; a tab that never leaves the blank document did not navigate.
    let settledUrl = outcome.committedUrl;
    const settleDeadline = Date.now() + LOCAL_FILE_TAB_SETTLE_BOUND_MS;
    while (!isLocalFileNavigationUrl(settledUrl) && Date.now() < settleDeadline) {
      const state = await this.readDocumentState(opened.tabId);
      if (state && !state.errorPage && state.readyState !== 'loading' && isLocalFileNavigationUrl(state.url)) {
        settledUrl = state.url;
        break;
      }
      const pause = Promise.withResolvers<void>();
      setTimeout(pause.resolve, 50);
      await pause.promise;
    }
    return { tabId: opened.tabId, navigated: isLocalFileNavigationUrl(settledUrl), ...(settledUrl ? { url: settledUrl } : {}) };
  }

  setAutomationTarget(tabId: string, context?: { creatorTabId?: string }): { success: boolean; tabId: string } {
    const cleanId = tabId && typeof tabId === 'string' ? tabId.trim() : '';
    if (!cleanId) throw new CapabilityError('INVALID_ARGUMENT', 'tabId is required');
    if (!this.host.setAutomationTabId || !this.host.getTabList) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'setAutomationTabId is not supported by host');
    }
    if (!this.isTabLive(cleanId)) {
      throw new CapabilityError('INVALID_ARGUMENT', `Tab with id '${cleanId}' not found`);
    }
    const boundId = this.host.getAutomationTabId ? this.host.getAutomationTabId() : null;
    if (boundId && boundId.trim() && boundId.trim() !== cleanId) {
      const liveBoundId = this.host.resolveTargetTabId ? this.host.resolveTargetTabId(boundId) : boundId;
      if (!liveBoundId) {
        // Binding is stale: claiming a listed tab would be the hijack this gate
        // exists to stop, so recovery must go through the explicit rebind path.
        throw new CapabilityError('TARGET_STALE', `Bound tab '${boundId.trim()}' no longer exists. Rebind via anti.browser.rebind_target.`, staleDetails('tab-gone', { boundTabId: boundId.trim(), canRebind: true, recovery: 'anti.browser.rebind_target' }));
      }
      const authorizedByCreator = typeof context?.creatorTabId === 'string' && context.creatorTabId.trim() === cleanId;
      const allowed = authorizedByCreator || (this.host.isTabAllowed ? this.host.isTabAllowed(liveBoundId.trim(), cleanId) : false);
      if (!allowed) {
        throw new CapabilityError(
          'TARGET_MISMATCH',
          `Cannot retarget to tab "${cleanId}". This session is isolated to tab "${liveBoundId.trim()}" and its managed tabs. ${this.usableTabsNote(liveBoundId.trim())} ${SHARE_TAB_GUIDANCE}`,
          {
            ...this.tabMismatchDetails(liveBoundId.trim(), cleanId, {}),
            tabId: cleanId,
            boundTabId: liveBoundId.trim(),
            recovery: 'anti.browser.tabs.list shows the tabs this session may retarget to',
          }
        );
      }
    }
    // Boundary lock (F6): TARGET_MISMATCH is terminal for cross-project
    // surfaces. file_read / file_write / eval against tabs outside this
    // session's authority stay refused — a subagent session cannot read,
    // mutate, or evaluate background tabs belonging to another project
    // capsule, and no fallback path below may soften that.
    this.host.setAutomationTabId(cleanId);
    return { success: true, tabId: cleanId };
  }

  /** Public liveness check for QA target pre-flight and stale recovery. */
  public isTabAlive(tabId?: string | null): boolean {
    return this.isTabLive(tabId);
  }

  /**
   * Resolves authorized live alternative tabs for a stale QA target without widening
   * project/workspace/session isolation. Candidates are drawn strictly from host failover,
   * auto-bind, usableTabs, and project-affiliated rows, then ordered so a same-URL or
   * same-capsule replacement can be safely auto-rebound once, or surfaced on refusal for
   * `anti.browser.rebind_target`.
   */
  public findQaRebindCandidates(
    target: BrowserTarget,
    options?: { expectedUrl?: string; fallbackUrl?: string }
  ): {
    sameUrlTabId?: string;
    failoverTabId?: string;
    sameCapsuleTabId?: string;
    candidates: Array<{ tabId: string; url?: string; matchKind: 'same-url' | 'failover' | 'same-capsule' | 'usable' }>;
  } {
    const boundTabId = target?.tabId?.trim() || '';
    const normalizeUrl = (raw?: string): string | undefined => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      if (!trimmed || trimmed === 'about:blank') return undefined;
      try {
        const parsed = new URL(trimmed);
        if (parsed.origin === 'null') return undefined;
        return `${parsed.origin}${parsed.pathname}${parsed.search}`;
      } catch {
        const hashIdx = trimmed.indexOf('#');
        return hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
      }
    };
    const originOf = (raw?: string): string | undefined => {
      if (typeof raw !== 'string' || !raw.trim()) return undefined;
      try {
        const parsed = new URL(raw.trim());
        return parsed.origin === 'null' ? undefined : parsed.origin;
      } catch {
        return undefined;
      }
    };

    const targetUrlNorm = normalizeUrl(options?.expectedUrl) ?? normalizeUrl(options?.fallbackUrl) ?? normalizeUrl(target?.url);
    const targetOrigin = originOf(options?.expectedUrl) ?? originOf(options?.fallbackUrl) ?? originOf(target?.url);

    const failoverRaw = boundTabId ? this.resolveFailoverTargetTab(boundTabId) : undefined;
    const failoverTabId = failoverRaw && failoverRaw !== boundTabId && this.isTabLive(failoverRaw) ? failoverRaw : undefined;

    let autoBindId: string | undefined;
    try {
      const candidate = this.resolveAutoBindCandidate({ target });
      if (candidate && candidate !== boundTabId && this.isTabLive(candidate)) autoBindId = candidate;
    } catch {
      autoBindId = undefined;
    }

    const byId = new Map<string, { url?: string; affiliated: boolean; storefrontMatch: boolean }>();
    const addCandidate = (id: string, url?: string, affiliated = false, storefrontMatch = false): void => {
      const clean = id.trim();
      if (!clean || clean === boundTabId || !this.isTabLive(clean)) return;
      const resolvedUrl = (typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined) ?? this.safeTabUrl(clean);
      const prev = byId.get(clean);
      if (!prev) {
        byId.set(clean, { url: resolvedUrl, affiliated, storefrontMatch });
      } else {
        if (!prev.url && resolvedUrl) prev.url = resolvedUrl;
        if (affiliated) prev.affiliated = true;
        if (storefrontMatch) prev.storefrontMatch = true;
      }
    };

    if (failoverTabId) addCandidate(failoverTabId, undefined, true, false);
    if (autoBindId) addCandidate(autoBindId, undefined, true, true);
    if (boundTabId) {
      try {
        for (const u of this.usableTabs(boundTabId)) {
          addCandidate(u.id, u.url, true, false);
        }
      } catch {}
    }
    try {
      const rows = this.listTabs({ target, scope: 'project', affiliatedOnly: true });
      for (const row of rows) {
        if (!isTabRecord(row)) continue;
        const rec = row as unknown as Record<string, unknown>;
        if (rec.affiliated === false) continue;
        addCandidate(row.id, typeof row.url === 'string' ? row.url : undefined, true, rec.storefrontMatch === true);
      }
    } catch {}

    let sameUrlTabId: string | undefined;
    if (targetUrlNorm) {
      for (const [id, info] of byId.entries()) {
        if (normalizeUrl(info.url) === targetUrlNorm) {
          sameUrlTabId = id;
          break;
        }
      }
    }

    let sameCapsuleTabId: string | undefined = autoBindId;
    if (!sameCapsuleTabId) {
      const affiliatedLive = Array.from(byId.entries()).filter(([, info]) => info.affiliated);
      if (targetOrigin) {
        const sameOriginTabs = affiliatedLive.filter(([, info]) => originOf(info.url) === targetOrigin);
        if (sameOriginTabs.length === 1) {
          sameCapsuleTabId = sameOriginTabs[0]![0];
        }
      } else if (affiliatedLive.length === 1) {
        sameCapsuleTabId = affiliatedLive[0]![0];
      }
    }

    const ordered: Array<{ tabId: string; url?: string; matchKind: 'same-url' | 'failover' | 'same-capsule' | 'usable' }> = [];
    const emitted = new Set<string>();
    const pushIfNew = (tabId: string | undefined, matchKind: 'same-url' | 'failover' | 'same-capsule' | 'usable'): void => {
      if (!tabId || emitted.has(tabId)) return;
      const info = byId.get(tabId);
      if (!info) return;
      emitted.add(tabId);
      ordered.push({ tabId, ...(info.url ? { url: info.url } : {}), matchKind });
    };

    pushIfNew(sameUrlTabId, 'same-url');
    pushIfNew(failoverTabId, 'failover');
    pushIfNew(sameCapsuleTabId, 'same-capsule');
    for (const tabId of byId.keys()) {
      if (ordered.length >= 8) break;
      pushIfNew(tabId, 'usable');
    }

    return {
      ...(sameUrlTabId ? { sameUrlTabId } : {}),
      ...(failoverTabId ? { failoverTabId } : {}),
      ...(sameCapsuleTabId ? { sameCapsuleTabId } : {}),
      candidates: ordered,
    };
  }

  /** Public failover lookup for QA auto-recovery: names a live replacement tab
   * the host already associates with the stale one, or undefined. Read-only —
   * authority/rebind still go through rebindTarget(). */
  public resolveFailoverTargetTab(staleTabId: string): string | undefined {
    if (!this.host.getFailoverTargetTab) return undefined;
    const candidate = this.host.getFailoverTargetTab(staleTabId);
    if (typeof candidate !== 'string' || candidate.trim().length === 0) return undefined;
    return this.isTabLive(candidate.trim()) ? candidate.trim() : undefined;
  }
  rebindTarget(options: { tabId?: string } = {}, target?: BrowserTarget, context?: { creatorTabId?: string }): { success: boolean; tabId: string; documentGeneration: number; browserEpoch: number; url?: string; title?: string } {
    let effectiveTabId = options.tabId && typeof options.tabId === 'string' ? options.tabId.trim() : (target?.tabId ? target.tabId.trim() : '');
    if (effectiveTabId === 'auto') {
      const candidate = this.resolveAutoBindCandidate({ target });
      if (!candidate) {
        throw new CapabilityError('TARGET_REQUIRED', `Cannot auto-bind: the bound tab is still live, or no single tab on this project's storefront host exists. List tabs with anti.browser.tabs.list and pass the tabId to rebind to. ${SHARE_TAB_GUIDANCE}`);
      }
      effectiveTabId = candidate;
    }
    if (typeof this.host.getTabList === 'function') {
      if (!effectiveTabId) {
        // Never default to tabs[0]: an implicit pick can name a user tab.
        throw new CapabilityError('TARGET_REQUIRED', 'Browser target tabId is required to rebind');
      }
      if (!this.isTabLive(effectiveTabId)) {
        throw new CapabilityError('TARGET_STALE', `Target tab '${effectiveTabId}' no longer exists`, {
          cause: 'tab-gone',
          tabId: effectiveTabId,
          canRebind: false,
        });
      }
      // Rebind is the recovery path, but it may only move within tabs this
      // session owns — same isolation rule as every other mutation.
      const priorBoundId = this.host.getAutomationTabId ? this.host.getAutomationTabId() : null;
      if (priorBoundId && priorBoundId.trim() && priorBoundId.trim() !== effectiveTabId) {
        const managed = this.host.getManagedTabIds ? this.host.getManagedTabIds(priorBoundId.trim()) : null;
        const ownedBySession = managed ? managed.has(effectiveTabId) : false;
        const livePrior = this.host.resolveTargetTabId ? this.host.resolveTargetTabId(priorBoundId) : null;
        // A tab this attachment created stays within its authority after the binding left the pool
        // that owns it; the surface layer names it by canonical id (see closeTab).
        const authorizedByCreator = typeof context?.creatorTabId === 'string' && context.creatorTabId.trim() === effectiveTabId;
        const allowed = authorizedByCreator || ownedBySession ||
          (livePrior && this.host.isTabAllowed ? this.host.isTabAllowed(livePrior.trim(), effectiveTabId) : false);
        // Explicit-rebind adoption: a tab that measures into the attachment's own
        // project/workspace stays inside its authority even when another session
        // manages it. Measured against target (authoritative scope), not the
        // prior tab, so a bound tab without capsule affiliation cannot grant.
        const measuredRequested = this.host.resolveTabAffiliation
          ? this.host.resolveTabAffiliation(effectiveTabId)
          : undefined;
        const sameProjectScope = Boolean(
          !allowed &&
          target?.projectId && target?.workspaceId &&
          measuredRequested?.projectId === target.projectId &&
          measuredRequested?.workspaceId === target.workspaceId
        );
        // A tab the user shared with this project's agents: the grant must be live, name
        // this session's project, and agree with whatever the tab measures. Reaches only
        // this explicit rebind, never session ownership. A host that does not answer the
        // seam is read through the process-wide registry, as the catalogue's retarget check is.
        const shareGrant = !allowed && !sameProjectScope
          ? (this.host.getTabShareGrant ? this.host.getTabShareGrant(effectiveTabId) : tabShareGrants.get(effectiveTabId))
          : undefined;
        const sharedByUser = Boolean(
          shareGrant &&
          shareGrant.expiresAt > Date.now() &&
          target?.projectId &&
          (isAllProjectsGrant(shareGrant)
            ? sameShareMeasurement(shareGrant.measured, measuredRequested)
            : shareGrant.projectId === target.projectId &&
              (measuredRequested?.projectId === undefined || measuredRequested.projectId === target.projectId) &&
              (measuredRequested?.workspaceId === undefined || measuredRequested.workspaceId === target.workspaceId))
        );
        if (!allowed && !sameProjectScope && !sharedByUser) {
          throw new CapabilityError(
            'TARGET_MISMATCH',
            `Cannot rebind to tab "${effectiveTabId}". This session is isolated to tab "${priorBoundId.trim()}" and its managed tabs. ${this.usableTabsNote(priorBoundId.trim())} ${SHARE_TAB_GUIDANCE}`,
            {
              ...this.tabMismatchDetails(priorBoundId.trim(), effectiveTabId, {}),
              boundTabId: priorBoundId.trim(),
              recovery: 'anti.browser.tabs.list shows the tabs this session may rebind to',
            }
          );
        }
      }
      const rawLiveDocGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(effectiveTabId) : target?.documentGeneration;
      const liveDocGen = typeof rawLiveDocGen === 'number' && Number.isFinite(rawLiveDocGen) && rawLiveDocGen > 0
        ? Math.floor(rawLiveDocGen)
        : (typeof target?.documentGeneration === 'number' && target.documentGeneration > 0 ? target.documentGeneration : 1);
      const epoch = typeof target?.browserEpoch === 'number' && Number.isFinite(target.browserEpoch) && target.browserEpoch > 0
        ? Math.floor(target.browserEpoch)
        : 1;
      const record = this.tabRecord(effectiveTabId, target?.tabId);
      return {
        success: true,
        tabId: effectiveTabId,
        documentGeneration: liveDocGen,
        browserEpoch: epoch,
        url: record?.url,
        title: record?.title,
      };
    }
    if (!effectiveTabId) {
      throw new CapabilityError('TARGET_REQUIRED', 'Browser target tabId is required to rebind');
    }
    const rawLiveDocGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(effectiveTabId) : target?.documentGeneration;
    const liveDocGen = typeof rawLiveDocGen === 'number' && Number.isFinite(rawLiveDocGen) && rawLiveDocGen > 0
      ? Math.floor(rawLiveDocGen)
      : (typeof target?.documentGeneration === 'number' && target.documentGeneration > 0 ? target.documentGeneration : 1);
    const epoch = typeof target?.browserEpoch === 'number' && Number.isFinite(target.browserEpoch) && target.browserEpoch > 0
      ? Math.floor(target.browserEpoch)
      : 1;
    return {
      success: true,
      tabId: effectiveTabId,
      documentGeneration: liveDocGen,
      browserEpoch: epoch,
    };
  }
  /**
   * `creatorTabId` is set by the surface layer to the canonical id of a tab this very attachment
   * created (its own ledger, consulted before the call): a creator may always close what it opened,
   * even after a rebind moved its bound tab out of the pool that owns the tab. It waives only the
   * same-pool check below, and only when the tab this call resolves to (`#N` aliases resolved
   * against this port's own list) is exactly that id; liveness and the idempotent already-gone
   * answer are unchanged.
   */
  closeTab(tabId: string, context?: { target?: BrowserTarget; creatorTabId?: string }): { closed: boolean; tabId: string; failoverTabId?: string; alreadyGone?: boolean } {
    if (!this.host.closeTab) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'closeTab is not supported by host');
    let targetId = tabId;
    if (typeof tabId === 'string' && tabId.startsWith('#')) {
      const list = (this.host.getTabList ? this.host.getTabList() : []).filter(isTabRecord);
      if (tabId.startsWith('#')) {
        const num = parseInt(tabId.slice(1), 10);
        const matchedTab = Number.isFinite(num) && num >= 1 && num <= list.length ? list[num - 1] : undefined;
        if (matchedTab?.id) {
          targetId = matchedTab.id;
        }
      }
    }
    // A tab that no longer exists cannot be closed again: report it as already gone
    // BEFORE the authority check, so a repeated close is idempotent. A tab that still
    // exists but is outside this session's authority is still refused below.
    if (typeof targetId === 'string' && targetId.trim().length > 0 && !targetId.trim().startsWith('#')) {
      const trimmedId = targetId.trim();
      const hostHasTab = typeof this.host.hasTab === 'function' ? this.host.hasTab(trimmedId) : undefined;
      const listed = typeof this.host.getTabList === 'function'
        ? this.host.getTabList().filter(isTabRecord).some((tab) => tab.id === trimmedId)
        : undefined;
      const knownAbsent = hostHasTab === false ? listed !== true : (hostHasTab === undefined && listed === false);
      if (knownAbsent) {
        this.verifiedTabGeometry.delete(trimmedId);
        return { closed: false, tabId: trimmedId, alreadyGone: true };
      }
    }
    const rawBoundId = context?.target?.tabId;
    let boundId = rawBoundId;
    if (rawBoundId && this.host.hasTab && !this.host.hasTab(rawBoundId) && this.host.getFailoverTargetTab) {
      const failover = this.host.getFailoverTargetTab(rawBoundId);
      if (failover && typeof failover === 'string' && failover.trim().length > 0) {
        boundId = failover.trim();
      }
    }

    const creatorTabId = typeof context?.creatorTabId === 'string' ? context.creatorTabId.trim() : '';
    const authorizedByCreator = creatorTabId.length > 0 && targetId.trim() === creatorTabId;
    if (boundId && targetId.trim() !== boundId.trim() && !authorizedByCreator) {
      const isAllowed = this.host.isTabAllowed ? this.host.isTabAllowed(boundId.trim(), targetId.trim()) : false;
      if (!isAllowed) {
        throw new CapabilityError('TARGET_MISMATCH', `Cannot close tab "${targetId}". This session is isolated to tab "${boundId}" and its managed tabs. ${this.usableTabsNote(boundId.trim())} ${SHARE_TAB_GUIDANCE}`, {
          ...this.tabMismatchDetails(boundId.trim(), targetId.trim(), {}),
          tabId: targetId,
          boundTabId: boundId,
          recovery: 'anti.browser.tabs.list shows the tabs this session may close',
        });
      }
    }
    const closed = Boolean(this.host.closeTab(targetId, 'mcp-tool'));
    if (closed) {
      this.verifiedTabGeometry.delete(targetId);
    } else {
      const stillExists = typeof this.host.hasTab === 'function' ? this.host.hasTab(targetId) : true;
      if (!stillExists) {
        this.verifiedTabGeometry.delete(targetId);
        return { closed: false, tabId: targetId, alreadyGone: true };
      }
    }
    let failoverTabId: string | undefined;
    if (closed && rawBoundId && targetId.trim() === rawBoundId.trim() && this.host.getFailoverTargetTab) {
      const candidate = this.host.getFailoverTargetTab(targetId);
      if (
        candidate &&
        typeof candidate === 'string' &&
        candidate.trim().length > 0 &&
        (!this.host.hasTab || this.host.hasTab(candidate.trim()))
      ) {
        failoverTabId = candidate.trim();
      }
    }
    return { closed, tabId: targetId, failoverTabId };
  }

  switchTab(
    tabId: string,
    context: {
      target: BrowserTarget;
      attachmentId?: string;
      runId?: string;
      attemptId?: string;
      isAgent?: boolean;
      plane?: 'agent' | 'user' | string;
      [key: string]: unknown;
    }
  ): SwitchTabOutcome {
    if (!this.host.switchTab && !this.host.trySwitchTab) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'switchTab is not supported by host');
    if (!context || !context.target) {
      throw new CapabilityError('TARGET_REQUIRED', `Browser target is required to switch tab. ${SHARE_TAB_GUIDANCE}`);
    }
    assertTarget(context.target);

    const targetRecord = typeof context.target === 'object' && context.target !== null ? (context.target as unknown as Record<string, unknown>) : undefined;
    const isAgentPlane = Boolean(
      context.attachmentId ||
      context.isAgent ||
      context.plane === 'agent' ||
      context['experimentId'] ||
      context['experiment'] ||
      (targetRecord && (
        targetRecord['isAgent'] ||
        targetRecord['plane'] === 'agent'
      ))
    );
    if (!tabId || typeof tabId !== 'string') {
      throw new CapabilityError('TARGET_MISMATCH', 'Cannot switch tab: tabId must be a non-empty string');
    }
    const rawId = tabId.trim();
    if (rawId.length === 0) {
      throw new CapabilityError('TARGET_MISMATCH', 'Cannot switch tab: tabId must be a non-empty string');
    }
    let targetId: string | undefined;
    if (this.host.resolveTargetTabId) {
      targetId = this.host.resolveTargetTabId(rawId);
    } else {
      if (rawId.startsWith('#')) {
        const list = (this.host.getTabList ? this.host.getTabList() : []).filter(isTabRecord);
        if (/^#\d+$/.test(rawId)) {
          const num = parseInt(rawId.slice(1), 10);
          const matchedTab = Number.isFinite(num) && num >= 1 && num <= list.length ? list[num - 1] : undefined;
          if (matchedTab?.id) {
            targetId = matchedTab.id;
          }
        }
      } else {
        const tabExists = this.host.hasTab
          ? this.host.hasTab(rawId)
          : Boolean(this.host.getTabList?.().some((tab: any) => tab?.id === rawId));
        if (tabExists) {
          targetId = rawId;
        }
      }
    }

    if (!targetId) {
      // A `#N` index names a position, not a tab: an out-of-range index never existed, so it is a
      // mismatch with the current list rather than a tab that went away.
      if (/^#\d+$/.test(rawId)) {
        throw new CapabilityError('TARGET_MISMATCH', `Cannot switch tab: '${rawId}' does not match any tab in this window`, {
          tabId: rawId,
          recovery: 'anti.browser.tabs.list, then pass a listed tabId or a #N index within the list',
        });
      }
      throw this.tabGoneError(tabId, 'anti.browser.tabs.list', context.target.tabId);
    }

    if (isAgentPlane) {
      // Owner decision (local single-user app): the agent plane may activate any
      // live, canonical tab this window has. No approval gate; the target already
      // resolved to a real tab id above and the transport rebinds the attachment
      // to it after the switch. Restoring the host window is a stronger act than
      // activating a tab: it only applies to a tab this session is bound to or
      // may retarget, so a foreign project's window is never presented.
      const boundForRestore = context.target.tabId.trim();
      const mayRestore = targetId.trim() === boundForRestore ||
        (this.host.isTabAllowed ? this.host.isTabAllowed(boundForRestore, targetId.trim()) === true : false);
      return this.withWindowPresentation(this.requireActivatedTab(targetId, context.target.tabId), context.restoreWindow === true, mayRestore);
    }

    const boundId = context.target.tabId;
    if (targetId.trim() !== boundId.trim()) {
      const isAllowed = this.host.isTabAllowed ? this.host.isTabAllowed(boundId, targetId) : false;
      if (!isAllowed) {
        throw new CapabilityError(
          'TARGET_MISMATCH',
          `Cannot switch to tab '${tabId}'. This session is isolated to tab '${boundId}'. ${this.usableTabsNote(boundId)} ${SHARE_TAB_GUIDANCE}`,
          {
            ...this.tabMismatchDetails(boundId, targetId, {}),
            tabId,
            boundTabId: boundId,
            recovery: 'anti.browser.tabs.list shows the tabs this session may switch to',
          }
        );
      }
    }

    return this.withWindowPresentation(this.requireActivatedTab(targetId, context.target.tabId), context.restoreWindow === true, true);
  }

  /**
   * Reports whether the activated tab's window is composited. `restoreWindow` presents a hidden or
   * minimized window without focus, but only when the caller may drive that tab; otherwise the
   * window stays as it is and the result names the refusal. A host that cannot describe window
   * presentation yields the plain activation result.
   */
  private withWindowPresentation(activated: { switched: boolean; tabId: string }, restoreRequested: boolean, mayRestore: boolean): SwitchTabOutcome {
    let presentation: HostWindowPresentation | undefined;
    let restoreRefused: SwitchTabOutcome['restoreRefused'];
    if (restoreRequested && !mayRestore) {
      restoreRefused = 'TAB_NOT_IN_SESSION';
    } else if (restoreRequested && this.host.restoreHostWindowUnfocused) {
      try {
        presentation = this.host.restoreHostWindowUnfocused(activated.tabId).presentation;
      } catch {
        presentation = undefined;
      }
    }
    if (!presentation) presentation = this.readHostWindowPresentation(activated.tabId);
    if (!presentation) return restoreRefused ? { ...activated, restoreRefused } : activated;
    return {
      ...activated,
      rendered: !presentation.hostWindowHidden,
      hostWindowHidden: presentation.hostWindowHidden,
      ...(restoreRefused ? { restoreRefused } : {}),
    };
  }

  diagnostics(tabId?: string, level?: number | string): { console: unknown[]; failures: unknown[] } {
    if (!this.host.getDiagnostics) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'getDiagnostics is not supported by host');
    return this.host.getDiagnostics(tabId, level);
  }

  async responsiveCheck(params?: ResponsiveCheckParams | string, target?: BrowserTarget): Promise<Record<string, unknown>> {
    if (!this.host.runResponsiveCheck) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'runResponsiveCheck is not supported by host');
    const opts = typeof params === 'string' ? { tabId: params } : (params || {});
    if ((opts as ResponsiveCheckParams).viewports !== undefined) assertSweepViewports((opts as ResponsiveCheckParams).viewports);
    const effectiveTabId = this.resolveTargetTab(target, opts.tabId);
    return this.host.runResponsiveCheck({ ...opts, tabId: effectiveTabId });
  }

  async agentTrajectory(args: { steps: Array<Record<string, unknown>>; speed?: 'fast' | 'natural' | 'slow'; smoothScroll?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.host.agentTrajectory) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentTrajectory is not supported by host');
    const tabId = this.resolveTargetTab(target, args.tabId, 'write');
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(target, tabId);
      return (await this.host.agentTrajectory!({ ...args, tabId })) as Record<string, unknown>;
    }, { tabId, signal });
  }

  /**
   * Runs an agent action through the receipt-bearing dispatch path and turns a
   * fail-closed obstruction refusal into a typed error.
   *
   * The convenience host methods (`agentClick`, `agentType`, `agentHover`)
   * answer a bare boolean, which cannot express *why* a click was refused: an
   * element covered by a newsletter overlay and an element that simply is not
   * there both come back `false`. Routing through `dispatchAgentAction` is the
   * same execution path those methods use internally, so behaviour is
   * unchanged except that an obstructed action now reaches the caller as
   * TARGET_OBSCURED with the covering element attached.
   */
  private async runAgentAction(
    action: 'click' | 'type' | 'hover',
    params: Record<string, unknown>,
    tabId: string,
    fallback?: () => Promise<boolean>
  ): Promise<{ success: boolean; data?: unknown; executionTier?: 'cdp_trusted' | 'isolated_synthetic'; hoverActive?: boolean; reason?: string }> {
    if (!this.host.dispatchAgentAction) {
      if (!fallback) throw new CapabilityError('CAPABILITY_NOT_FOUND', `Agent action '${action}' is not supported by host`);
      const fallbackSuccess = await fallback();
      return { success: fallbackSuccess, executionTier: 'cdp_trusted', hoverActive: fallbackSuccess };
    }

    const res = await this.host.dispatchAgentAction(action, params);
    const data = res?.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : undefined;
    const executionTier: 'cdp_trusted' | 'isolated_synthetic' =
      data?.executionTier === 'isolated_synthetic' ? 'isolated_synthetic' : 'cdp_trusted';
    const hoverActive =
      typeof data?.hoverActive === 'boolean'
        ? data.hoverActive
        : (executionTier === 'cdp_trusted' && Boolean(res?.success));
    if (res?.success) return { success: true, data: res.data, executionTier, hoverActive };

    const dataCode = data && typeof data.code === 'string' ? data.code : undefined;
    const topCode =
      res && typeof res === 'object' && 'code' in res && typeof res.code === 'string'
        ? res.code
        : undefined;
    const code = dataCode ?? topCode;
    const metadata = data && data.metadata && typeof data.metadata === 'object' ? (data.metadata as Record<string, unknown>) : {};
    // A locator that matched nothing, or several elements, names the elements it did find.
    const candidates = data && Array.isArray(data.candidates)
      ? { matchCount: data.matchCount, candidates: data.candidates, ...(data.truncated === true ? { truncated: true } : {}) }
      : {};
    if (code === 'TARGET_OBSCURED') {
      throw new CapabilityError('TARGET_OBSCURED', res?.reason || 'Action target is covered by another element', { ...metadata, tabId });
    }
    if (code) {
      const capabilityCode = code as CapabilityError['code'];
      throw new CapabilityError(capabilityCode, res?.reason || `Agent action '${action}' failed`, { ...metadata, ...candidates, tabId });
    }
    return { success: false, data: res?.data, executionTier, hoverActive, reason: res?.reason };
  }

  async agentMove(args: { selector?: string; ref?: string; locator?: Record<string, unknown>; x?: number; y?: number; label?: string; force?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ moved: boolean } & ActionOutcomeFields & DocumentGenerationRebase> {
    if (!this.host.agentMove && !this.host.dispatchAgentAction) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentMove is not supported by host');
    assertLocatorArguments(args);
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      const outcome = await this.runAgentAction('hover', { ...args, tabId }, tabId, () => this.host.agentMove!({ ...args, tabId }));
      return this.withRebase({ moved: outcome.success, ...actionOutcomeFields(outcome.data) }, fenced);
    }, { tabId, signal });
  }

  async agentClick(args: { selector?: string; ref?: string; locator?: Record<string, unknown>; x?: number; y?: number; label?: string; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; expectNavigation?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ clicked: boolean; reason?: string; dialog?: JsDialogDescription; documentGenerationRebased?: { from: number; to: number } } & ActionOutcomeFields> {
    if (!this.host.agentClick && !this.host.dispatchAgentAction) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentClick is not supported by host');
    assertLocatorArguments(args);
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      const outcome = await this.runAgentAction('click', { ...args, tabId }, tabId, () => this.host.agentClick!({ ...args, tabId }));
      if (outcome.success) {
        this.bumpMutationRevision(tabId);
      }
      const base = outcome.success || !outcome.reason ? { clicked: outcome.success } : { clicked: false, reason: outcome.reason };
      const navigation = actionOutcomeFields(outcome.data);
      const result = this.withRebase({ ...base, ...navigation }, fenced);
      // A click that opened `alert`/`confirm`/`prompt` returns the dialog it is waiting on.
      const dialog = this.host.getOpenJsDialog?.(tabId, args.paneId);
      return dialog ? { ...result, dialog } : result;
    }, { tabId, signal });
  }

  async agentType(args: { selector?: string; ref?: string; locator?: Record<string, unknown>; x?: number; y?: number; text?: string; secret?: boolean; fromEnv?: string; clear?: boolean; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; expectNavigation?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ typed: boolean; verified?: boolean | null; readBack?: string; readBackTruncated?: boolean; hint?: string; dialog?: JsDialogDescription } & ActionOutcomeFields & DocumentGenerationRebase> {
    if (!this.host.agentType && !this.host.dispatchAgentAction) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentType is not supported by host');
    // Resolved before any admission so a bad or missing secret fails without touching the page.
    const { text, secret } = resolveTypedText(args);
    assertLocatorArguments(args);
    // Argument shape is decided before a tab is resolved: a call that names no field is a caller
    // mistake, and it should not need a live tab (or create one) to learn that.
    const named = [args.ref, args.selector, args.locator].filter((value) => value !== undefined && value !== '').length;
    const point = pointArgumentsOf(args);
    if (named === 0 && !point) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        'agentType needs the field to type into: pass ref, selector or locator, or x and y to type into the element a click at that point focuses',
        { validForms: ['ref', 'selector', 'locator', 'x + y'] }
      );
    }
    if (named > 0 && point) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Pass either ref/selector/locator or x and y, not both', { hasTarget: true, hasPoint: true });
    }
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      // The resolved value travels to the host and nowhere else; the variable name is not forwarded.
      const { fromEnv: _fromEnv, ...forwarded } = args;
      let clicked = false;
      if (point && named === 0) {
        // A trusted click at the point is what puts the cursor in the field: typing into an
        // arbitrary element only works when the page's own focus handling ran first.
        const clickOutcome = await this.runAgentAction('click', { x: point.x, y: point.y, trusted: true, tabId, ...(args.paneId ? { paneId: args.paneId } : {}) }, tabId);
        clicked = clickOutcome.success;
        if (clicked) this.bumpMutationRevision(tabId);
      }
      const hostArgs = {
        ...forwarded,
        text,
        ...(point ? { x: point.x, y: point.y, trusted: true } : {}),
        ...(secret ? { secret: true } : {}),
        tabId,
      };
      const outcome = await this.runAgentAction('type', hostArgs, tabId, () => this.host.agentType!(hostArgs));
      if (outcome.success) {
        this.bumpMutationRevision(tabId);
      }
      const dialog = this.host.getOpenJsDialog?.(tabId, args.paneId);
      return this.withRebase({
        typed: outcome.success,
        ...(clicked ? { clickedAt: { x: point!.x, y: point!.y } } : {}),
        ...typedReadBackFields(outcome.data, secret),
        ...actionOutcomeFields(outcome.data),
        ...(dialog ? { dialog } : {}),
      }, fenced);
    }, { tabId, signal });
  }

  /**
   * Puts a checkbox, radio, switch or toggle into a desired state: reads it, clicks only when it
   * differs and reads it back. A state that does not take after the click is returned with
   * `applied: false` and the observed state rather than thrown, so the caller sees what the page
   * actually holds.
   */
  async setControl(
    args: { ref?: string; selector?: string; locator?: Record<string, unknown>; state?: boolean | string; trusted?: boolean; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' },
    target?: BrowserTarget,
    signal?: AbortSignal
  ): Promise<{ applied: boolean; changed: boolean; desired: boolean; before?: unknown; observed?: unknown; reason?: string; locator?: unknown } & DocumentGenerationRebase> {
    if (!this.host.setControl) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'setControl is not supported by host');
    if (!args || args.state === undefined) {
      throw new CapabilityError('INVALID_ARGUMENT', 'state is required: true or false (or on / off, checked / unchecked)');
    }
    const desired = parseControlStateInput(args.state);
    const named = [args.ref, args.selector, args.locator].filter((value) => value !== undefined && value !== '').length;
    if (named !== 1) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Pass exactly one of ref, selector or locator to name the control');
    }
    assertLocatorArguments(args);
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      const res = await this.host.setControl!({
        ...(args.ref ? { ref: args.ref } : {}),
        ...(args.selector ? { selector: args.selector } : {}),
        ...(args.locator ? { locator: args.locator } : {}),
        state: desired,
        ...(args.trusted !== undefined ? { trusted: args.trusted } : {}),
        ...(args.force !== undefined ? { force: args.force } : {}),
        ...(args.actionTimeoutMs !== undefined ? { actionTimeoutMs: args.actionTimeoutMs } : {}),
        tabId,
        ...(args.paneId ? { paneId: args.paneId } : {}),
      });
      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const readBackMismatch = !res.success && data.applied === false && data.observed !== undefined;
      if (!res.success && !readBackMismatch) {
        throw new CapabilityError((res.code as CapabilityError['code'] | undefined) ?? 'ELEMENT_NOT_ACTIONABLE', res.reason || 'set_control failed', { ...data, tabId });
      }
      if (data.changed === true) this.bumpMutationRevision(tabId);
      return this.withRebase({
        applied: data.applied === true,
        changed: data.changed === true,
        desired,
        before: data.previous,
        observed: data.observed,
        ...(readBackMismatch && res.reason ? { reason: res.reason } : {}),
        ...(data.locator !== undefined ? { locator: data.locator } : {}),
      }, fenced);
    }, { tabId, signal });
  }

  /**
   * The tab's recorded network requests. The log is kept per tab by the host, outlives navigations
   * and never holds bodies; headers are the allowlisted few. `attachedAt` states how far back the
   * log reaches, because a request made before the host started recording is simply absent.
   */
  async inspectNetwork(
    args: { tabId?: string; paneId?: 'desktop' | 'mobile'; urlPattern?: string; method?: string; status?: number | string; resourceType?: string; sinceSeq?: number; limit?: number; includeHeaders?: boolean; includeBodies?: boolean } = {},
    target?: BrowserTarget
  ): Promise<NetworkLogResult & { tabId: string; paneId: 'desktop' | 'mobile'; note?: string }> {
    if (!this.host.getNetworkLog) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'getNetworkLog is not supported by host');
    const tabId = this.resolveTargetTab(target, args.tabId, 'read', args as Record<string, unknown>);
    const paneId = args.paneId === 'mobile' ? 'mobile' : 'desktop';
    const { tabId: _tabId, paneId: _paneId, ...filters } = args;
    const result = await this.host.getNetworkLog(tabId, { ...filters, paneId });
    return {
      tabId,
      paneId,
      ...result,
      ...(result.attachedAt === undefined
        ? { note: 'No requests have been recorded for this tab yet; recording starts when the tab is first inspected, so earlier requests are not available.' }
        : {}),
    };
  }

  /**
   * Read or answer the JavaScript dialog (`alert` / `confirm` / `beforeunload`) the
   * target tab shows. A tab with an open dialog refuses every other operation with DIALOG_OPEN, so
   * this is the one call that reaches it; it takes no viewport lock, since the work holding that
   * lock may be the very click the dialog froze.
   */
  async jsDialog(
    args: { action: 'get' | 'read' | 'accept' | 'dismiss'; tabId?: string; paneId?: 'desktop' | 'mobile' },
    target?: BrowserTarget
  ): Promise<{ tabId: string; open: boolean; dialog?: JsDialogDescription } | JsDialogAnswer> {
    if (!this.host.getOpenJsDialog || !this.host.answerJsDialog) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'JavaScript dialog handling is not supported by host');
    }
    const action = args.action === 'read' ? 'get' : args.action;
    if (action !== 'get' && action !== 'accept' && action !== 'dismiss') {
      throw new CapabilityError('INVALID_ARGUMENT', "action must be 'get' (alias 'read'), 'accept' or 'dismiss'");
    }
    const tabId = this.resolveTargetTab(target, args.tabId, action === 'get' ? 'read' : 'write', args as Record<string, unknown>);
    if (action === 'get') {
      const dialog = this.host.getOpenJsDialog(tabId, args.paneId);
      return dialog ? { tabId, open: true, dialog } : { tabId, open: false };
    }
    const answer = await this.host.answerJsDialog(tabId, args.paneId, action === 'accept');
    this.bumpMutationRevision(tabId);
    return answer;
  }

  async keyboardPress(args: { key: string; modifiers?: string[]; tabId?: string }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ success: boolean; key: string; modifiers: string[] } & DocumentGenerationRebase> {
    if (!this.host.sendKeyboardPress) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'sendKeyboardPress is not supported by host');
    if (!args || typeof args.key !== 'string' || args.key.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'key must be a non-empty string');
    }
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const effectiveTabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, effectiveTabId);
      try {
        const pressResult = await this.host.sendKeyboardPress!({ ...args, tabId: effectiveTabId });
        if (pressResult && pressResult.success) {
          this.bumpMutationRevision(effectiveTabId);
        }
        return this.withRebase(pressResult, fenced);
      } catch (err: unknown) {
        if (err instanceof CapabilityError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('Tab not found')) {
          throw new CapabilityError('CAPABILITY_NOT_FOUND', msg);
        }
        throw new CapabilityError('INVALID_ARGUMENT', msg);
      }
    }, { tabId: effectiveTabId, signal });
  }
  async agentScroll(args: { deltaY?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ scrolled: boolean } & DocumentGenerationRebase> {
    if (!this.host.agentScroll) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentScroll is not supported by host');
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      const scrolled = await this.host.agentScroll!({ ...args, tabId });
      return this.withRebase({ scrolled }, fenced);
    }, { tabId, signal });
  }
  async agentHover(
    args: { selector?: string; ref?: string; locator?: Record<string, unknown>; x?: number; y?: number; label?: string; force?: boolean; actionTimeoutMs?: number; tabId?: string; paneId?: 'desktop' | 'mobile' },
    target?: BrowserTarget,
    signal?: AbortSignal
  ): Promise<DocumentGenerationRebase & ActionOutcomeFields & {
    hovered: boolean;
    success: boolean;
    executionTier: 'cdp_trusted' | 'isolated_synthetic';
    hoverActive: boolean;
    hint?: string;
  }> {
    if (!this.host.agentHover && !this.host.dispatchAgentAction) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentHover is not supported by host');
    assertLocatorArguments(args);
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      const outcome = await this.runAgentAction('hover', { ...args, tabId }, tabId, () => this.host.agentHover!({ ...args, tabId }));
      const executionTier: 'cdp_trusted' | 'isolated_synthetic' =
        outcome.executionTier || (outcome.success ? 'cdp_trusted' : 'isolated_synthetic');
      const hoverActive =
        typeof outcome.hoverActive === 'boolean'
          ? outcome.hoverActive
          : (executionTier === 'cdp_trusted' && outcome.success);
      const isSyntheticInactive = executionTier === 'isolated_synthetic' && !hoverActive;
      const hovered = isSyntheticInactive ? false : (outcome.success && hoverActive);
      return this.withRebase({
        hovered,
        success: hovered,
        executionTier,
        hoverActive,
        ...(isSyntheticInactive
          ? { hint: 'Synthetic hover dispatched events but CSS :hover is inactive. Use anti.trace.interaction for trusted CDP hover.' }
          : {}),
        ...actionOutcomeFields(outcome.data),
      }, fenced);
    }, { tabId, signal });
  }

  async agentHighlight(args: { selector?: string; ref?: string; label?: string; color?: string; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ highlighted: boolean } & DocumentGenerationRebase> {
    if (!this.host.agentHighlight) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentHighlight is not supported by host');
    const fenced = this.rebaseUnlessSemanticRef(target, args);
    const tabId = this.resolveTargetTab(fenced.target, args.tabId, 'write', args as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, tabId);
      return this.withRebase({ highlighted: await this.host.agentHighlight!({ ...args, tabId }) }, fenced);
    }, { tabId, signal });
  }
  async agentClear(options?: { tabId?: string; paneId?: 'desktop' | 'mobile' } | string, target?: BrowserTarget): Promise<{ cleared: boolean }> {
    if (!this.host.agentClear) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentClear is not supported by host');
    const tabId = typeof options === 'string' ? options : options?.tabId;
    const paneId = typeof options === 'object' ? options?.paneId : undefined;
    const effectiveTabId = this.resolveTargetTab(target, tabId, 'read', typeof options === 'object' && options ? options as Record<string, unknown> : undefined);
    return { cleared: await this.host.agentClear(effectiveTabId, paneId) };
  }

  async agentSnapshot(options?: { tabId?: string; paneId?: 'desktop' | 'mobile'; selector?: string; viewportOnly?: boolean } | string, target?: BrowserTarget): Promise<{ snapshot: string }> {
    if (!this.host.agentSnapshot) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentSnapshot is not supported by host');
    const tabId = typeof options === 'string' ? options : options?.tabId;
    const paneId = typeof options === 'object' ? options?.paneId : undefined;
    const selector = typeof options === 'object' ? options?.selector : undefined;
    const viewportOnly = typeof options === 'object' ? options?.viewportOnly : undefined;
    const effectiveTabId = this.resolveTargetTab(target, tabId, 'read', typeof options === 'object' && options ? options as Record<string, unknown> : undefined);
    return { snapshot: await this.host.agentSnapshot(effectiveTabId, paneId, selector, viewportOnly) };
  }
  async agentFind(params: { text?: string; regex?: string; tabId?: string; paneId?: 'desktop' | 'mobile'; maxMatches?: number }, target?: BrowserTarget): Promise<unknown> {
    if (!this.host.agentFind) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentFind is not supported by host');
    const effectiveTabId = this.resolveTargetTab(target, params.tabId, 'read', params as Record<string, unknown>);
    return await this.host.agentFind({ ...params, tabId: effectiveTabId });
  }
  async sequence(args: { actions: Array<Record<string, unknown>>; tabId?: string; paneId?: 'desktop' | 'mobile'; stopOnError?: boolean }, target?: BrowserTarget, signal?: AbortSignal): Promise<unknown> {
    if (!this.host.executeActionSequence) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'executeActionSequence is not supported by host');
    if (!args || !Array.isArray(args.actions) || args.actions.length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'actions must be a non-empty array');
    }
    // Reject a malformed step before any dispatch: the host would otherwise run the steps before it
    // and only then stop on the first one it cannot execute.
    args.actions.forEach((step, stepIndex) => {
      const type = step && typeof step === 'object' && !Array.isArray(step) ? (step as Record<string, unknown>).type : undefined;
      if (typeof type !== 'string' || !SEQUENCE_STEP_TYPES.includes(type)) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `actions[${stepIndex}] ${typeof type === 'string' ? `has unsupported type ${JSON.stringify(type)}` : 'is missing a string "type"'}; every step needs one of: ${SEQUENCE_STEP_TYPES.join(', ')}`,
          { stepIndex, validTypes: [...SEQUENCE_STEP_TYPES], ...(typeof type === 'string' ? { receivedType: type } : {}) }
        );
      }
    });
    // Only a step that names a semantic `@eN` ref depends on the generation the caller observed
    // (a selector, coordinates, a key press, a wait or a screenshot resolve on the live page).
    const dependsOnPriorDocument = sequenceDependsOnPriorDocument(args.actions);
    // A sequence with no such step is rebased onto the live generation BEFORE both generation
    // fences. Tab existence, tab/epoch identity and `isTabAllowed` still run on the rebased
    // target, and only the bound tab is rebased: an explicit other tab keeps its own check.
    let fencedTarget = target;
    let documentGenerationRebased: { from: number; to: number } | undefined;
    const boundTabId = target?.tabId?.trim();
    if (!dependsOnPriorDocument && target && boundTabId) {
      const explicitTabId = args.tabId?.trim();
      const candidateTabId = explicitTabId ? (this.host.resolveTargetTabId?.(explicitTabId) ?? explicitTabId) : boundTabId;
      if (candidateTabId === boundTabId) {
        const liveGeneration = this.host.getDocumentGeneration?.(boundTabId);
        if (typeof liveGeneration === 'number') {
          if (liveGeneration !== target.documentGeneration) {
            // A sequence that opens with a navigation leaves the page on purpose; anything else acts on the page that drifted.
            const firstType = (args.actions[0] as { type?: unknown } | undefined)?.type;
            if (firstType !== 'navigate') {
              const challenge = this.refuseAntiBot(this.safeTabUrl(boundTabId), boundTabId);
              if (challenge) throw challenge;
            }
            documentGenerationRebased = { from: target.documentGeneration, to: liveGeneration };
          }
          fencedTarget = { ...target, documentGeneration: liveGeneration };
        }
      }
    }
    // The lock deadline must outlive the slowest navigation and waitCondition steps the caller asked for.
    const navigationBudgetMs = args.actions.reduce((sum, step) => {
      if (!step) return sum;
      if (step.type === 'navigate') {
        const requested = typeof step.timeoutMs === 'number' && Number.isFinite(step.timeoutMs) ? step.timeoutMs : 0;
        return sum + Math.min(Math.max(requested, 0), NAVIGATE_TIMEOUT_CEILING_MS);
      }
      if (step.type === 'waitCondition') {
        const requested = typeof step.timeoutMs === 'number' && Number.isFinite(step.timeoutMs) ? step.timeoutMs : 3_000;
        return sum + Math.min(Math.max(requested, 0), 15_000);
      }
      return sum;
    }, 0);
    const lockTimeoutMs = navigationBudgetMs > 0 ? Math.max(VIEWPORT_GATE_ADMISSION_BUDGET_MS, navigationBudgetMs + 10_000) : undefined;
    try {
      const effectiveTabId = this.resolveTargetTab(fencedTarget, args.tabId, 'write', args as Record<string, unknown>);
      return await this.viewportGate.withLock(async () => {
        this.revalidateTargetInsideLock(fencedTarget, effectiveTabId);
        const stageScreenshotArtifact = this.artifacts
          ? async (input: { data: Buffer; mime: 'image/png' | 'image/jpeg'; tabId: string; paneId: 'desktop' | 'mobile' }) =>
              this.stageArtifact({
                kind: 'screenshot',
                mime: input.mime,
                data: input.data,
                runId: fencedTarget?.runtimeId || 'sequence-run',
                attemptId: `sequence-${Date.now()}`,
                projectId: fencedTarget?.projectId || CONTROL_PLANE_DEFAULT_PROJECT_ID,
                workspaceId: fencedTarget?.workspaceId || 'workspace-unbound',
                maxBytes: 8 * 1024 * 1024,
                overflowMode: 'reject',
              })
          : undefined;
        let result = await this.host.executeActionSequence!({
          ...args,
          tabId: effectiveTabId,
          ...(stageScreenshotArtifact ? { stageScreenshotArtifact } : {}),
        });
        if (
          stageScreenshotArtifact &&
          result &&
          typeof result === 'object' &&
          !Array.isArray(result) &&
          typeof (result as Record<string, unknown>).finalScreenshot === 'string' &&
          ((result as Record<string, unknown>).finalScreenshot as string).length > 0
        ) {
          const rawShot = (result as Record<string, unknown>).finalScreenshot as string;
          const shotBuf = Buffer.from(rawShot, 'base64');
          if (shotBuf.length > 0) {
            const shotMime: 'image/png' | 'image/jpeg' =
              shotBuf.length >= 4 && shotBuf[0] === 0x89 && shotBuf[1] === 0x50 && shotBuf[2] === 0x4e && shotBuf[3] === 0x47
                ? 'image/png'
                : 'image/jpeg';
            try {
              const staged = await stageScreenshotArtifact({
                data: shotBuf,
                mime: shotMime,
                tabId: effectiveTabId,
                paneId: args.paneId || 'desktop',
              });
              if (staged && typeof staged === 'object' && 'id' in staged && typeof staged.id === 'string') {
                result = {
                  ...(result as Record<string, unknown>),
                  finalScreenshot: {
                    _type: 'ArtifactRef',
                    artifactId: staged.id,
                    id: staged.id,
                    mimeType: shotMime,
                    mime: shotMime,
                    byteLength: staged.byteLength,
                    sha256: staged.sha256,
                    ...(staged.path ? { path: staged.path } : {}),
                  },
                };
              }
            } catch {
              // Keep host result intact if fallback staging fails.
            }
          }
        }
        const liveDocumentGeneration = this.host.getDocumentGeneration?.(effectiveTabId);
        if (typeof liveDocumentGeneration === 'number' && result && typeof result === 'object' && !Array.isArray(result)) {
          return { ...(result as Record<string, unknown>), liveDocumentGeneration, ...(documentGenerationRebased ? { documentGenerationRebased } : {}) };
        }
        return result;
      }, { tabId: effectiveTabId, signal, ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}) });
    } catch (err) {
      throw dependsOnPriorDocument ? annotateSequenceStaleDocument(err) : err;
    }
  }

  async uploadFileInput(params: { refOrSelector: string; filePaths: string[]; workspaceRoot?: string; workspaceRootAuthoritative?: boolean; viaFileChooser?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ success: boolean; uploadedCount: number; reason?: string } & DocumentGenerationRebase> {
    if (!this.host.uploadFileInput) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'uploadFileInput is not supported by host');
    const fenced = this.rebaseUnlessSemanticRef(target, params);
    const effectiveTabId = this.resolveTargetTab(fenced.target, params.tabId, 'write', params as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, effectiveTabId);
      return this.withRebase(await this.host.uploadFileInput!({ ...params, tabId: effectiveTabId }), fenced);
    }, { tabId: effectiveTabId, signal });
  }

  async dropFiles(params: { refOrSelector: string; filePaths: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ success: boolean; droppedCount: number; reason?: string } & DocumentGenerationRebase> {
    if (!this.host.dropFiles) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'dropFiles is not supported by host');
    const fenced = this.rebaseUnlessSemanticRef(target, params);
    const effectiveTabId = this.resolveTargetTab(fenced.target, params.tabId, 'write', params as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, effectiveTabId);
      return this.withRebase(await this.host.dropFiles!({ ...params, tabId: effectiveTabId }), fenced);
    }, { tabId: effectiveTabId, signal });
  }

  async agentDrag(params: {
    fromRef?: string;
    fromSelector?: string;
    fromX?: number;
    fromY?: number;
    toRef?: string;
    toSelector?: string;
    toX?: number;
    toY?: number;
    steps?: number;
    force?: boolean;
    tabId?: string;
    paneId?: 'desktop' | 'mobile';
  }, target?: BrowserTarget, signal?: AbortSignal): Promise<{ success: boolean; reason?: string; data?: unknown } & DocumentGenerationRebase> {
    if (!this.host.agentDrag) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'agentDrag is not supported by host');
    const fenced = this.rebaseUnlessSemanticRef(target, params);
    const effectiveTabId = this.resolveTargetTab(fenced.target, params.tabId, 'write', params as Record<string, unknown>);
    return this.viewportGate.withLock(async () => {
      this.revalidateTargetInsideLock(fenced.target, effectiveTabId);
      const result = await this.host.agentDrag!({ ...params, tabId: effectiveTabId });
      if (result.success) {
        this.bumpMutationRevision(effectiveTabId);
      }
      return this.withRebase(result, fenced);
    }, { tabId: effectiveTabId, signal });
  }

  /**
   * Applies or releases ephemeral third-party tracker isolation. Deliberately
   * outside the viewport gate: the QA workflow must open the window *before* it
   * reloads the tab, and a configuration change on the CDP session moves no
   * layout, so serializing it behind the viewport lock would only deadlock the
   * reload it exists to precede.
   */
  async setTrackerIsolation(target: BrowserTarget, active: boolean, paneId: 'desktop' | 'mobile' = 'desktop'): Promise<{ active: boolean; reason?: string }> {
    if (!this.host.setTrackerIsolation) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'setTrackerIsolation is not supported by host');
    const effectiveTabId = this.resolveTargetTab(target, undefined, active ? 'write' : 'read');
    return this.host.setTrackerIsolation(effectiveTabId, paneId, active);
  }

  private revalidateTargetInsideLock(target?: BrowserTarget, tabId?: string): void {
    if (!target) return;
    if (tabId && !this.isTabLive(tabId)) {
      throw new CapabilityError('TARGET_STALE', `Target tab '${tabId}' no longer exists`, {
        cause: 'tab-gone',
        tabId,
        canRebind: false,
        recovery: 'anti.browser.tabs.list, then anti.browser.rebind_target to a live tab',
      });
    }
    const liveDocGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : target.documentGeneration;
    if (typeof target.documentGeneration === 'number' && typeof liveDocGen === 'number' && target.documentGeneration !== liveDocGen) {
      throw new CapabilityError(
        'TARGET_STALE',
        `Browser target document generation (${target.documentGeneration}) is stale compared to live document generation (${liveDocGen}) after acquiring viewport lock`,
        {
          cause: 'dom-drift',
          tabId: tabId || target.tabId,
          targetDocumentGeneration: target.documentGeneration,
          liveDocumentGeneration: liveDocGen,
          canRebind: true,
          recovery: 'anti.inspect.snapshot, then repeat the action with the new refs',
        }
      );
    }
    const targetToCheck = target && tabId && target.tabId !== tabId ? { ...target, tabId } : target;
    if (this.host.isCurrentTarget && !this.host.isCurrentTarget(targetToCheck)) {
      throw new CapabilityError('TARGET_STALE', 'Browser target no longer matches current tab document after acquiring viewport lock', {
        cause: 'dom-drift',
        tabId: targetToCheck.tabId,
        targetDocumentGeneration: target.documentGeneration,
        liveDocumentGeneration: liveDocGen,
        canRebind: true,
        recovery: 'anti.inspect.snapshot, then repeat the action with the new refs',
      });
    }
  }
  async setViewport(options: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number; tabId?: string; reload?: boolean; zoomFactor?: number; hideScrollbar?: boolean }, target?: BrowserTarget): Promise<{ success: boolean; width: number; height: number; mobile?: boolean; presetId: string; reloaded?: boolean; observedWidth?: number; observedHeight?: number; clientWidth?: number; scrollbarsHidden?: boolean; verified?: boolean; zoomFactor: number | null; zoomApplied: boolean; layoutOverflowWidth?: number; layoutOverflowHeight?: number }> {
    if (!this.host.setViewportSize) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'setViewportSize is not supported by host');
    if (typeof options.width !== 'number' || options.width <= 0 || typeof options.height !== 'number' || options.height <= 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'width and height must be positive numbers');
    }
    const requestedZoom = options.zoomFactor;
    if (requestedZoom !== undefined && (typeof requestedZoom !== 'number' || !Number.isFinite(requestedZoom) || requestedZoom < 0.25 || requestedZoom > 5.0)) {
      throw new CapabilityError('INVALID_ARGUMENT', 'zoomFactor must be a number between 0.25 and 5.0');
    }
    if (options.hideScrollbar !== undefined && typeof options.hideScrollbar !== 'boolean') {
      throw new CapabilityError('INVALID_ARGUMENT', 'hideScrollbar must be a boolean');
    }
    const effectiveTabId = this.resolveTargetTab(target, options.tabId);
    // A persisted tab zoom is this host's *viewport-preview* scale, not a page
    // zoom: the host folds it into the emulated view scale for a tab that renders
    // at its requested size, so a tab left at 1.3 draws and rasterizes 1.3x the
    // geometry a caller asked for (a 1440x900 request was reported as 1872x1170).
    // A viewport write is a measurement, so this call pins the zoom it measured at
    // 1.0 unless the caller asked for something else, instead of inheriting the
    // preview state of whoever last touched the tab, and echoes what it pinned.
    const zoomTarget = requestedZoom ?? 1.0;
    let zoomApplied = false;
    if (typeof this.host.setZoom === 'function') {
      try {
        zoomApplied = this.host.setZoom(effectiveTabId, zoomTarget) === true;
      } catch {
        zoomApplied = false;
      }
    }
    const hostResult = await this.host.setViewportSize({
      width: options.width,
      height: options.height,
      // Passed exactly as the caller gave them: an omitted field stays absent for
      // the host rather than becoming an explicit `undefined`.
      ...(options.mobile !== undefined ? { mobile: options.mobile } : {}),
      ...(options.deviceScaleFactor !== undefined ? { deviceScaleFactor: options.deviceScaleFactor } : {}),
      tabId: effectiveTabId,
      ...(options.reload !== undefined ? { reload: options.reload } : {}),
      ...(options.hideScrollbar !== undefined ? { hideScrollbar: options.hideScrollbar } : {}),
    });
    const isStructured = typeof hostResult === 'object' && hostResult !== null;
    const ok = isStructured ? hostResult.success === true : Boolean(hostResult);
    if (!ok) throw new CapabilityError('CAPABILITY_NOT_FOUND', `Failed to set viewport on tab ${effectiveTabId}`);
    let reloaded: boolean | undefined;
    if (options.reload) {
      if (isStructured) {
        if (hostResult.reloaded !== true) {
          throw new CapabilityError('CAPABILITY_NOT_FOUND', `Failed to reload tab ${effectiveTabId} after viewport resize`);
        }
        reloaded = true;
      } else {
        reloaded = true;
      }
    } else if (options.reload !== undefined) {
      reloaded = false;
    }
    // A viewport write is a claim about measured geometry: it is only reported as
    // applied once the tab measures the requested size, within the same bound.
    // Every probe is bounded by the remaining window, so the loop can never
    // outlive the confirmation budget. There is no unverified success path: a
    // host that cannot answer the geometry probe fails like any other tab.
    const deadline = Date.now() + VIEWPORT_CONFIRM_BOUND_MS;
    const isMobile = options.mobile ?? (options.width < 768);
    type ObservedMeasurement = {
      vw: number;
      /** Scrollbar-excluded content width (`documentElement.clientWidth`), when the probe reported it. */
      clientWidth?: number;
      vh: number;
      visualViewportWidth?: number;
      visualViewportHeight?: number;
      screenWidth?: number;
      screenHeight?: number;
    };
    const mismatched = (m: ObservedMeasurement): boolean => {
      if (m.vw < 1 || m.vh < 1) return true;
      const vwMatch = viewportDimensionMatches(m.vw, options.width) && viewportDimensionMatches(m.vh, options.height);
      if (vwMatch) return false;
      if (isMobile) {
        const vvMatch = (m.visualViewportWidth ?? 0) >= 1 && (m.visualViewportHeight ?? 0) >= 1 &&
          viewportDimensionMatches(m.visualViewportWidth ?? 0, options.width) &&
          viewportDimensionMatches(m.visualViewportHeight ?? 0, options.height);
        if (vvMatch) return false;
        const screenMatch = (m.screenWidth ?? 0) >= 1 && (m.screenHeight ?? 0) >= 1 &&
          viewportDimensionMatches(m.screenWidth ?? 0, options.width) &&
          viewportDimensionMatches(m.screenHeight ?? 0, options.height);
        if (screenMatch) return false;
      }
      return true;
    };
    const probe = async (): Promise<ObservedMeasurement | null> => {
      const remaining = Math.max(1, deadline - Date.now());
      return raceWithTimeout(
        (async (): Promise<ObservedMeasurement | null> => {
          if (typeof this.host.readRenderSurface === 'function') {
            const surface = await this.host.readRenderSurface(effectiveTabId, undefined, remaining);
            if (surface && Number.isFinite(surface.vw) && Number.isFinite(surface.vh)) {
              return {
                vw: surface.vw,
                vh: surface.vh,
                clientWidth: typeof surface.layoutWidth === 'number' && surface.layoutWidth > 0 ? surface.layoutWidth : undefined,
                visualViewportWidth: surface.visualViewportWidth,
                visualViewportHeight: surface.visualViewportHeight,
                screenWidth: surface.screenWidth,
                screenHeight: surface.screenHeight,
              };
            }
          }
          if (typeof this.host.evalJs !== 'function') return null;
          // Layout-anchored only: a device-emulated tab reports a widget size in
          // window.innerWidth/innerHeight that is not the viewport it laid out.
          const metrics = (await this.host.evalJs(
            '({ innerWidth: (document.documentElement && document.documentElement.clientWidth) || 0, innerHeight: (document.documentElement && document.documentElement.clientHeight) || 0, visualViewportWidth: (window.visualViewport && Math.round(window.visualViewport.width * (window.visualViewport.scale || 1))) || 0, visualViewportHeight: (window.visualViewport && Math.round(window.visualViewport.height * (window.visualViewport.scale || 1))) || 0, screenWidth: (window.screen && Math.round(window.screen.width)) || 0, screenHeight: (window.screen && Math.round(window.screen.height)) || 0 })',
            effectiveTabId
          )) as { innerWidth?: number; innerHeight?: number; visualViewportWidth?: number; visualViewportHeight?: number; screenWidth?: number; screenHeight?: number } | null;
          if (!metrics || typeof metrics.innerWidth !== 'number' || typeof metrics.innerHeight !== 'number') return null;
          return {
            vw: metrics.innerWidth,
            vh: metrics.innerHeight,
            clientWidth: metrics.innerWidth > 0 ? metrics.innerWidth : undefined,
            visualViewportWidth: typeof metrics.visualViewportWidth === 'number' ? metrics.visualViewportWidth : undefined,
            visualViewportHeight: typeof metrics.visualViewportHeight === 'number' ? metrics.visualViewportHeight : undefined,
            screenWidth: typeof metrics.screenWidth === 'number' ? metrics.screenWidth : undefined,
            screenHeight: typeof metrics.screenHeight === 'number' ? metrics.screenHeight : undefined,
          };
        })().catch(() => null),
        remaining,
        () => null
      );
    };
    let observed: ObservedMeasurement | null = null;
    for (;;) {
      const attempt = await probe();
      if (attempt) observed = attempt;
      if (attempt && !mismatched(attempt)) break;
      if (Date.now() >= deadline) break;
      const tick = Promise.withResolvers<void>();
      setTimeout(tick.resolve, Math.max(1, Math.min(100, deadline - Date.now())));
      await tick.promise;
    }
    if (!observed) {
      throw new CapabilityError('VIEWPORT_NOT_APPLIED', `Could not measure tab '${effectiveTabId}' after requesting ${options.width}x${options.height}`, {
        tabId: effectiveTabId,
        expectedWidth: options.width,
        expectedHeight: options.height,
        cause: 'unmeasurable',
      });
    }
    if (observed && mismatched(observed)) {
      // The measured size is what the page actually laid out at; the nearest device preset is the
      // size the same request can reach, so the refusal names both instead of only failing.
      const suggested = this.nearestDevicePreset(observed.vw, observed.vh);
      throw new CapabilityError('VIEWPORT_NOT_APPLIED', `Tab '${effectiveTabId}' measures ${observed.vw}x${observed.vh} after requesting ${options.width}x${options.height}` + (suggested ? `; anti.browser.set_device_preset {presetId:"${suggested.id}"} applies ${suggested.width}x${suggested.height}` : ''), {
        tabId: effectiveTabId,
        expectedWidth: options.width,
        expectedHeight: options.height,
        observedWidth: observed.vw,
        observedHeight: observed.vh,
        ...(observed.clientWidth !== undefined ? { clientWidth: observed.clientWidth } : {}),
        cause: observed.vw < 1 || observed.vh < 1 ? 'zero-viewport' : 'geometry-mismatch',
        ...(suggested
          ? {
              suggestedPreset: { id: suggested.id, width: suggested.width, height: suggested.height },
              remedy: { tool: 'anti.browser.set_device_preset', args: { tabId: effectiveTabId, presetId: suggested.id }, then: 'retry anti.browser.set_viewport when a different size is genuinely required' },
            }
          : { remedy: { tool: 'anti.browser.set_viewport', args: { tabId: effectiveTabId, width: observed.vw, height: observed.vh }, then: 'retry with the size the tab reports, or capture at the measured size' } }),
      });
    }
    if (observed) this.verifiedTabGeometry.set(effectiveTabId, { width: options.width, height: options.height, mobile: isMobile });
    // A mobile page wider than its viewport lays out at its scroll width, so the
    // emulation was confirmed through visualViewport/screen instead: report the
    // confirmed viewport, and the layout size separately so the overflow stays visible.
    const layoutMatched = viewportDimensionMatches(observed.vw, options.width) && viewportDimensionMatches(observed.vh, options.height);
    return {
      success: ok,
      width: options.width,
      height: options.height,
      mobile: isMobile,
      presetId: `custom-${options.width}x${options.height}`,
      ...(options.reload !== undefined ? { reloaded } : {}),
      ...(layoutMatched
        ? { observedWidth: observed.vw, observedHeight: observed.vh }
        : { observedWidth: options.width, observedHeight: options.height }),
      // The content width left after the scrollbar gutter, so a 15px difference from `observedWidth` is visible rather than a surprise.
      ...(observed.clientWidth !== undefined ? { clientWidth: observed.clientWidth } : {}),
      ...((): { scrollbarsHidden?: boolean } => {
        const hidden = options.hideScrollbar ?? (this.host.isScrollbarsHidden?.(effectiveTabId) === true ? true : undefined);
        return hidden === undefined ? {} : { scrollbarsHidden: hidden };
      })(),
      ...(!layoutMatched && observed.vw > options.width + 1 ? { layoutOverflowWidth: observed.vw } : {}),
      ...(!layoutMatched && observed.vh > options.height + 1 ? { layoutOverflowHeight: observed.vh } : {}),
      verified: Boolean(observed),
      // The zoom this call put in effect, echoed so a caller can detect a
      // mismatch. `null` means the host cannot apply zoom, so the scale the
      // geometry above was rendered at is unknown and must not be trusted.
      zoomFactor: zoomApplied ? zoomTarget : null,
      zoomApplied,
    };
  }
  /**
   * The device preset closest to a measured size, so a refusal can name a size the same tab can
   * actually reach. Width dominates: a cheaper height-only match is a different breakpoint.
   */
  private nearestDevicePreset(width: number, height: number): { id: string; width: number; height: number } | undefined {
    const presets = (this.host.getDevicePresets?.() ?? []) as Array<Record<string, unknown>>;
    let best: { id: string; width: number; height: number; score: number } | undefined;
    for (const preset of presets) {
      const id = typeof preset.id === 'string' ? preset.id : '';
      const candidateWidth = typeof preset.width === 'number' ? preset.width : undefined;
      const candidateHeight = typeof preset.height === 'number' ? preset.height : undefined;
      if (!id || candidateWidth === undefined || candidateHeight === undefined || candidateWidth < 1 || candidateHeight < 1) continue;
      const score = Math.abs(candidateWidth - width) * 1000 + Math.abs(candidateHeight - height);
      if (!best || score < best.score) best = { id, width: candidateWidth, height: candidateHeight, score };
    }
    return best ? { id: best.id, width: best.width, height: best.height } : undefined;
  }

  private readHostWindowPresentation(tabId: string): HostWindowPresentation | undefined {
    try {
      return this.host.getHostWindowPresentation?.(tabId);
    } catch {
      return undefined;
    }
  }

  async getViewport(
    options: { tabId?: string } = {},
    target?: BrowserTarget
  ): Promise<{
    tabId: string;
    presetId?: string;
    customViewport: { width: number; height: number; mobile?: boolean } | null;
    width: number;
    height: number;
    dpr: number;
    /** CSS width the host asked this tab's layout for, or null when the tab is fluid (no emulation requested). */
    requestedWidth: number | null;
    /** CSS width the live layout actually reports (0 when the tab has no laid-out surface). */
    observedWidth: number;
    /** The request and the live layout disagree by more than a couple of pixels. */
    mismatch: boolean;
    attached: boolean;
    active: boolean;
    cause?: string;
    probeError?: { code: string; message: string };
    detached?: boolean;
    /** The window holding the tab is hidden or minimized (absent when the host cannot tell). */
    hostWindowHidden?: boolean;
    windowPresentation?: HostWindowPresentation;
    /** What to do about a tab with no surface; present only when the surface is missing. */
    remedy?: string;
    retryable?: boolean;
  }> {
    const effectiveTabId = this.resolveTargetTab(target, options.tabId);
    const sessionRecords = this.host.getSessionTabList ? this.host.getSessionTabList(effectiveTabId) : [];
    const records = sessionRecords.length > 0 ? sessionRecords : (this.host.getTabList ? this.host.getTabList() : []);
    const tab = (records || []).find((t: unknown) => isTabRecord(t) && t.id === effectiveTabId) as (AntiFanTab & { customViewport?: { width: number; height: number; mobile?: boolean }; attached?: boolean }) | undefined;
    const activeTabId = this.host.getActiveTabId ? this.host.getActiveTabId() : undefined;
    const isActive = Boolean(activeTabId && activeTabId === effectiveTabId);
    const isAttached = Boolean(tab?.attached ?? isActive);
    const presetId = tab?.devicePresetId ?? undefined;
    const customViewport = tab?.customViewport ?? null;
    const requestedWidth = requestedViewportWidth(tab);

    let surface: RenderSurfaceSnapshot | undefined;
    // A probe that threw is not the same finding as a tab with no surface: the
    // discriminator (busy pool, CDP timeout, missing target) decides whether a
    // caller should wait or stop, so it is reported instead of discarded.
    let probeError: { code: string; message: string } | undefined;
    if (typeof this.host.readRenderSurface === 'function') {
      try {
        surface = await this.readRenderSurfaceRetryingTimeout(effectiveTabId, undefined);
      } catch (err) {
        probeError = {
          code: err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : 'PROBE_FAILED',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (surface && Number.isFinite(surface.vw) && Number.isFinite(surface.vh) && surface.vw >= 1 && surface.vh >= 1) {
      const windowPresentation = this.readHostWindowPresentation(effectiveTabId);
      return {
        tabId: effectiveTabId,
        presetId,
        customViewport,
        width: surface.vw,
        height: surface.vh,
        dpr: surface.dpr || 1,
        requestedWidth,
        observedWidth: surface.vw,
        mismatch: viewportWidthMismatch(requestedWidth, surface.vw),
        attached: isAttached,
        active: isActive,
        ...(windowPresentation ? { hostWindowHidden: windowPresentation.hostWindowHidden, windowPresentation } : {}),
      };
    }

    const cause = classifyRenderSurfaceCause(surface);
    const windowPresentation = this.readHostWindowPresentation(effectiveTabId);
    const hostWindowHidden = windowPresentation?.hostWindowHidden === true;
    const remedy = renderSurfaceRemedy({ cause, hostWindowHidden });
    return {
      tabId: effectiveTabId,
      presetId,
      customViewport,
      width: 0,
      height: 0,
      dpr: surface?.dpr || 1,
      requestedWidth,
      observedWidth: 0,
      mismatch: false,
      attached: isAttached,
      active: isActive,
      cause: cause || 'The tab has no attached laid-out surface',
      ...(probeError ? { probeError } : {}),
      detached: !isAttached,
      ...(windowPresentation ? { hostWindowHidden, windowPresentation } : {}),
      remedy: remedy.text,
      retryable: remedy.retryable,
    };
  }

  setDevicePreset(options: { presetId: string; tabId?: string; reload?: boolean }, target?: BrowserTarget): { success: boolean; presetId: string } {
    if (!this.host.setDevicePreset) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'setDevicePreset is not supported by host');
    if (!options.presetId || typeof options.presetId !== 'string') {
      throw new CapabilityError('INVALID_ARGUMENT', 'presetId is required and must be a string');
    }
    const effectiveTabId = this.resolveTargetTab(target, options.tabId);
    const ok = this.host.setDevicePreset(effectiveTabId, options.presetId, { reload: options.reload });
    if (!ok) throw new CapabilityError('CAPABILITY_NOT_FOUND', `Failed to set device preset ${options.presetId} on tab ${effectiveTabId}`);
    return { success: ok, presetId: options.presetId };
  }

  listDevicePresets(): unknown[] {
    if (!this.host.getDevicePresets) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'getDevicePresets is not supported by host');
    return this.host.getDevicePresets();
  }

  setZoom(options: { zoomFactor: number; tabId?: string }, target?: BrowserTarget): { success: boolean; zoomFactor: number } {
    if (!this.host.setZoom) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'setZoom is not supported by host');
    if (typeof options.zoomFactor !== 'number' || !Number.isFinite(options.zoomFactor) || options.zoomFactor < 0.25 || options.zoomFactor > 5.0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'zoomFactor must be a number between 0.25 and 5.0');
    }
    const effectiveTabId = this.resolveTargetTab(target, options.tabId);
    const ok = this.host.setZoom(effectiveTabId, options.zoomFactor);
    if (!ok) throw new CapabilityError('CAPABILITY_NOT_FOUND', `Failed to set zoom on tab ${effectiveTabId}`);
    return { success: ok, zoomFactor: options.zoomFactor };
  }

  toggleInspect(): { inspecting: boolean } {
    const fn = this.host.toggleInspect;
    if (!fn) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'toggleInspect is not supported by host');
    return { inspecting: fn() };
  }
  toggleSplitReview(options?: { tabId?: string; enabled?: boolean }, target?: BrowserTarget): { success: boolean; splitMode: boolean } {
    const fn = this.host.toggleSplitReview;
    if (!fn) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'toggleSplitReview is not supported by host');
    const effectiveTabId = this.resolveTargetTab(target, options?.tabId);
    const splitMode = fn(effectiveTabId, options?.enabled);
    return { success: true, splitMode };
  }
  clearAllAgentWorking(): { cleared: boolean } {
    if (this.host.clearAllAgentWorking) this.host.clearAllAgentWorking();
    return { cleared: true };
  }
  async inspectStyles(
    target: BrowserTarget,
    params: { selector?: string; ref?: string; properties?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<Record<string, unknown>> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';

    if (!this.host.inspectStyles) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'inspectStyles is not supported by host');
    }

    return this.passivePool.execute(tabId, async () => {
      return this.host.inspectStyles!({ ...params, tabId, paneId: effectivePane });
    }, { tier: 'lightweight' });
  }

  async inspectRegion(
    target: BrowserTarget,
    params: { x?: number; y?: number; width?: number; height?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<Record<string, unknown>> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';

    if (!this.host.inspectRegion) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'inspectRegion is not supported by host');
    }

    return this.passivePool.execute(tabId, async () => {
      return this.host.inspectRegion!({ ...params, tabId, paneId: effectivePane });
    }, { tier: 'lightweight' });
  }

  async inspectFont(
    target: BrowserTarget,
    params: { selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<Record<string, unknown>> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';

    if (!this.host.inspectFont) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'inspectFont is not supported by host');
    }

    return this.passivePool.execute(tabId, async () => {
      return this.host.inspectFont!({ ...params, tabId, paneId: effectivePane });
    }, { tier: 'lightweight' });
  }

  async getLighthouseTabContext(
    target: BrowserTarget,
    explicitTabId?: string
  ): Promise<{ tabId: string; url: string; cookies: Array<{ name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; session?: boolean; expirationDate?: number; sameSite?: string }> }> {
    const tabId = this.resolveTargetTab(target, explicitTabId);
    if (!this.host.getLighthouseTabContext) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'getLighthouseTabContext is not supported by host');
    }
    const ctx = await this.host.getLighthouseTabContext(tabId);
    return { tabId, ...ctx };
  }

  async getMatchedStylesForNode(
    target: BrowserTarget,
    params: { nodeId?: number; selector?: string; ref?: string; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<Record<string, unknown> | null> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';

    if (!this.host.getMatchedStylesForNode) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'getMatchedStylesForNode is not supported by host');
    }

    return this.passivePool.execute(tabId, async () => {
      return this.host.getMatchedStylesForNode!({ ...params, tabId, paneId: effectivePane });
    }, { tier: 'lightweight' });
  }

  /**
   * Where a snapshot ref points: the registry descriptor a page script walks to reach the element.
   * Null when the host keeps no registry (the caller then falls back to stamped refs); the
   * registry's REF_STALE / REF_NOT_FOUND propagate.
   */
  semanticRefDescriptor(
    target: BrowserTarget,
    ref: string,
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): { path: unknown[]; fingerprint?: { tag?: string; id?: string }; id?: string } | null {
    if (typeof this.host.resolveSemanticRefDescriptor !== 'function') return null;
    const tabId = this.resolveTargetTab(target, explicitTabId);
    return this.host.resolveSemanticRefDescriptor(tabId, paneId, ref);
  }

  /**
   * The page-script locator for a snapshot ref on an already-resolved tab (see
   * buildRefLookupExpression). `strict` lets the registry's REF_STALE / REF_NOT_FOUND
   * propagate; otherwise an unresolvable ref reads as "no locator" and the lookup falls back to
   * a legacy stamp or the selector.
   */
  private refLocator(tabId: string, paneId: 'desktop' | 'mobile' | undefined, ref: string | undefined, strict: boolean): RefLocator {
    const raw = typeof ref === 'string' ? ref.trim() : '';
    if (!raw || typeof this.host.resolveSemanticRefDescriptor !== 'function') return null;
    const normalized = raw.startsWith('@') ? raw : `@${raw}`;
    if (!/^@e\d+$/.test(normalized)) {
      if (strict) throw new CapabilityError('INVALID_ARGUMENT', `ref "${raw}" is not a snapshot ref (expected @eN, e.g. @e12)`);
      return null;
    }
    try {
      const desc = this.host.resolveSemanticRefDescriptor(tabId, paneId, normalized);
      return desc ? { path: Array.isArray(desc.path) ? desc.path : [], tag: desc.fingerprint?.tag || null, id: desc.fingerprint?.id || desc.id || null } : null;
    } catch (err) {
      if (strict) throw err;
      return null;
    }
  }

  async inspectLayout(
    target: BrowserTarget,
    params: { selector?: string; selectors?: string[]; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<Record<string, unknown>> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';

    const selectors = Array.from(new Set([
      ...(params.selectors && Array.isArray(params.selectors) ? params.selectors : []),
      ...(params.selector ? [params.selector] : [])
    ])).filter((s): s is string => typeof s === 'string' && s.trim().length > 0);

    const script = `(() => {
      try {
        const parsePx = (v) => { const n = parseFloat(v); return isNaN(n) ? 0 : Math.round(n * 100) / 100; };
        const vp = {
          width: window.innerWidth,
          height: window.innerHeight,
          scrollX: window.scrollX,
          scrollY: window.scrollY
        };
        const visibleStateOf = (node, r) => {
          let effectiveOpacity = 1;
          let cur = node;
          while (cur && cur.nodeType === 1) {
            const o = parseFloat(window.getComputedStyle(cur).opacity);
            if (!isNaN(o)) effectiveOpacity *= o;
            cur = cur.parentElement;
          }
          const rendered = typeof node.checkVisibility === 'function'
            ? node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            : (r.width > 0 && r.height > 0);
          const inViewport = r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < vp.width && r.top < vp.height;
          return {
            rendered: Boolean(rendered) && r.width > 0 && r.height > 0,
            effectiveOpacity: Math.round(effectiveOpacity * 1000) / 1000,
            inViewport
          };
        };
        const targets = ${JSON.stringify(selectors)};
        const results = {};

        for (const sel of targets) {
          const nodes = Array.from(document.querySelectorAll(sel)).slice(0, 5);
          results[sel] = nodes.map((node) => {
            const cs = window.getComputedStyle(node);
            const r = node.getBoundingClientRect();
            return {
              tag: node.tagName.toLowerCase(),
              className: typeof node.className === 'string' ? node.className : '',
              textSnippet: (node.textContent || '').trim().slice(0, 80),
              rect: {
                top: Math.round(r.top * 100) / 100,
                left: Math.round(r.left * 100) / 100,
                bottom: Math.round(r.bottom * 100) / 100,
                right: Math.round(r.right * 100) / 100,
                width: Math.round(r.width * 100) / 100,
                height: Math.round(r.height * 100) / 100
              },
              boxModel: {
                padding: { top: parsePx(cs.paddingTop), right: parsePx(cs.paddingRight), bottom: parsePx(cs.paddingBottom), left: parsePx(cs.paddingLeft) },
                margin: { top: parsePx(cs.marginTop), right: parsePx(cs.marginRight), bottom: parsePx(cs.marginBottom), left: parsePx(cs.marginLeft) },
                border: { top: parsePx(cs.borderTopWidth), right: parsePx(cs.borderRightWidth), bottom: parsePx(cs.borderBottomWidth), left: parsePx(cs.borderLeftWidth) }
              },
              typography: {
                fontSize: cs.fontSize,
                fontWeight: cs.fontWeight,
                lineHeight: cs.lineHeight,
                fontFamily: cs.fontFamily,
                color: cs.color
              },
              layout: {
                display: cs.display,
                position: cs.position,
                zIndex: cs.zIndex,
                gap: cs.gap || undefined,
                overflow: cs.overflow,
                visibility: cs.visibility,
                opacity: cs.opacity,
                pointerEvents: cs.pointerEvents,
                transform: cs.transform === 'none' ? undefined : cs.transform,
                flexDirection: cs.display.includes('flex') ? cs.flexDirection : undefined,
                flexWrap: cs.display.includes('flex') ? cs.flexWrap : undefined,
                justifyContent: /flex|grid/.test(cs.display) ? cs.justifyContent : undefined,
                alignItems: /flex|grid/.test(cs.display) ? cs.alignItems : undefined,
                gridTemplateColumns: cs.display.includes('grid') ? cs.gridTemplateColumns : undefined,
                gridTemplateRows: cs.display.includes('grid') ? cs.gridTemplateRows : undefined
              },
              // A rect alone cannot say whether a closed drawer is still painted: transform,
              // opacity and visibility can hide a box that keeps its in-viewport rect.
              visibleState: visibleStateOf(node, r)
            };
          });
        }
        return { ok: true, viewport: vp, selectors: results };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    })()`;

    return this.passivePool.execute(tabId, async () => {
      const res = await this.host.evalJs(script, tabId, effectivePane);
      return res as Record<string, unknown>;
    }, { tier: 'lightweight' });
  }

  async styleOverride(
    target: BrowserTarget,
    params: { css?: string; scopeId?: string; action?: 'apply' | 'remove' | 'clear'; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<Record<string, unknown>> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';
    const action = params.action || 'apply';
    const scopeId = (params.scopeId || 'default').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    const css = params.css || '';

    const script = `(() => {
      try {
        const action = ${JSON.stringify(action)};
        const scopeId = ${JSON.stringify(scopeId)};
        const css = ${JSON.stringify(css)};
        const ATTR = 'data-antifan-override';

        if (action === 'clear') {
          const all = document.querySelectorAll('style[' + ATTR + ']');
          all.forEach(el => el.remove());
          return { ok: true, action: 'clear', count: all.length };
        }

        if (action === 'remove') {
          const el = document.querySelector('style[' + ATTR + '="' + scopeId + '"]');
          const removed = !!el;
          if (el) el.remove();
          return { ok: true, action: 'remove', scopeId, removed };
        }

        let el = document.querySelector('style[' + ATTR + '="' + scopeId + '"]');
        if (!el) {
          el = document.createElement('style');
          el.setAttribute(ATTR, scopeId);
          document.head.appendChild(el);
        }
        el.textContent = css;
        const active = Array.from(document.querySelectorAll('style[' + ATTR + ']')).map(s => s.getAttribute(ATTR));
        // Elements the override's selectors reach right now (media rules count only while they match):
        // zero means the CSS applied but styles nothing, so the caller does not read a no-op as a fix.
        const matched = new Set();
        const collect = (rules) => {
          for (const rule of Array.from(rules || [])) {
            if (rule.selectorText) {
              try { document.querySelectorAll(rule.selectorText).forEach((node) => matched.add(node)); } catch {}
            } else if (rule.cssRules) {
              if (rule.media && !window.matchMedia(rule.media.mediaText).matches) continue;
              collect(rule.cssRules);
            }
          }
        };
        try { collect(el.sheet && el.sheet.cssRules); } catch {}
        return { ok: true, action: 'apply', scopeId, activeScopes: active, byteLength: new TextEncoder().encode(css).length, url: location.href, matchedElements: matched.size };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    })()`;

    return this.passivePool.execute(tabId, async () => {
      const res = await this.host.evalJs(script, tabId, effectivePane);
      return (res && typeof res === 'object' ? { ...(res as Record<string, unknown>), tabId } : res) as Record<string, unknown>;
    });
  }

  async traceInteraction(
    target: BrowserTarget,
    runId: string,
    attemptId: string,
    params: {
      action: 'click' | 'hover' | 'focus' | 'type' | 'scroll';
      selector?: string;
      ref?: string;
      text?: string;
      clear?: boolean;
      deltaY?: number;
      settleMs?: number;
      /** Caller-chosen attribution window from the action marker; unset derives it from the settle. */
      attributionWindowMs?: number;
      tabId?: string;
      paneId?: 'desktop' | 'mobile';
      motionSpec?: {
        expectedDurationMs?: number;
        expectedEasing?: string;
        expectedProperties?: string[];
        expectedAmplitude?: { scaleDelta?: number; opacityDelta?: number };
      };
    },
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (!params || !params.action) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Trace interaction action is required');
    }
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId, 'write');
    const effectivePane = paneId || params.paneId || 'desktop';
    await this.assertRenderSurface(tabId, effectivePane, 'anti.trace.interaction');
    // A stale or unknown ref fails here rather than silently tracing document.body.
    const refLocator = this.refLocator(tabId, effectivePane, params.ref, true);

    return this.viewportGate.withLock(async (lockSignal) => {
      if (lockSignal.aborted) {
        throw (lockSignal.reason || new CapabilityError('WAIT_ABORTED', 'Trace interaction was aborted'));
      }
      this.revalidateTargetInsideLock(target, tabId);

      const startTime = Date.now();
      let beforeStyles: Record<string, unknown> = {};
      try {
        beforeStyles = await this.inspectStyles(target, { selector: params.selector, ref: params.ref, tabId, paneId: effectivePane });
      } catch {}

      // Capture Dual-Scope Before State
      const beforeState = await this.captureBehaviorScope(tabId, effectivePane, params.selector, params.ref, refLocator);

      // In-page V8 Micro-Observer (rAF loop):
      // Observes per-frame style mutations directly in the V8 runtime without IPC ping-pong.
      // Accurately tracks continuous CSS transitions, Web Animations, and JS/rAF animations.
      const observerScript = `(() => {
        try {
          let el = ${buildRefLookupExpression(refLocator, params.ref, params.selector)};
          if (!el) el = document.body;
          window.__antifanMotionSamples = [];
          window.__antifanMutations = [];
          window.__antifanMutationsTruncated = false;
          let active = true;
          let actionStartT = null;
          const armT = performance.now();
          window.__antifanMarkAction = () => {
            actionStartT = performance.now();
            return actionStartT;
          };

          const tick = () => {
            if (!active) return;
            const now = performance.now();
            const cs = window.getComputedStyle(el);
            const baseT = actionStartT !== null ? actionStartT : armT;
            window.__antifanMotionSamples.push({
              t: Math.max(0, Math.round(now - baseT)),
              transform: cs.transform || 'none',
              opacity: cs.opacity || '1',
              width: cs.width || '0px',
              height: cs.height || '0px',
            });
            if (now - armT < 2500) {
              requestAnimationFrame(tick);
            }
          };
          requestAnimationFrame(tick);

          let mo = null;
          try {
            mo = new MutationObserver((records) => {
              const now = performance.now();
              for (const r of records) {
                if (window.__antifanMutations.length >= 100) {
                  window.__antifanMutationsTruncated = true;
                  break;
                }
                const tgt = r.target;
                const isInternalNode = (node) => {
                  if (!node || node.nodeType !== 1) return false;
                  if (node.id && node.id.startsWith('__antifan_')) return true;
                  if (node.closest && node.closest('#__antifan_agent_overlay__, #__antifan_agent_cursor__, #__antifan_agent_banner__, #__antifan_agent_highlight__, #__antifan_agent_style__')) return true;
                  return false;
                };
                const shouldSkipRecord = (rec) => {
                  const t = rec.target;
                  if (t && t.id && t.id.startsWith('__antifan_')) return true;
                  if (t && t.closest && t.closest('#__antifan_agent_overlay__, #__antifan_agent_cursor__, #__antifan_agent_banner__, #__antifan_agent_highlight__, #__antifan_agent_style__')) return true;
                  if (rec.type === 'childList') {
                    const added = rec.addedNodes ? Array.from(rec.addedNodes) : [];
                    const removed = rec.removedNodes ? Array.from(rec.removedNodes) : [];
                    const totalNodes = added.length + removed.length;
                    if (totalNodes > 0) {
                      const allInternal = added.every(isInternalNode) && removed.every(isInternalNode);
                      if (allInternal) return true;
                    }
                  }
                  return false;
                };
                if (shouldSkipRecord(r)) continue;

                window.__antifanMutations.push({
                  tPage: now,
                  type: r.type,
                  targetTag: tgt && tgt.nodeName ? tgt.nodeName.toLowerCase() : '',
                  targetId: tgt && tgt.id ? tgt.id : undefined,
                  targetClass: tgt && typeof tgt.className === 'string' ? tgt.className : undefined,
                  attributeName: r.attributeName || undefined,
                  addedCount: r.addedNodes ? r.addedNodes.length : 0,
                  removedCount: r.removedNodes ? r.removedNodes.length : 0,
                });
              }
            });
            mo.observe(document.documentElement || document.body, {
              subtree: true,
              childList: true,
              attributes: true,
              characterData: true,
            });
          } catch {
            mo = null;
          }
          window.__stopAntifanMotion = () => {
            active = false;
            if (mo) {
              try { mo.disconnect(); mo = null; } catch {}
            }
            const stopT = performance.now();
            const cs = window.getComputedStyle(el);
            let animEasing = '';
            let animProps = [];
            try {
              const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
              for (const a of anims) {
                if (a.effect && typeof a.effect.getTiming === 'function') {
                  const t = a.effect.getTiming();
                  if (t && t.easing) animEasing = t.easing;
                }
                if (a.effect && typeof a.effect.getKeyframes === 'function') {
                  const kfs = a.effect.getKeyframes();
                  for (const kf of kfs) {
                    for (const k of Object.keys(kf)) {
                      if (k !== 'offset' && k !== 'computedOffset' && k !== 'easing' && !animProps.includes(k)) {
                        animProps.push(k);
                      }
                    }
                  }
                }
              }
            } catch {}
            const actionBaseT = typeof actionStartT === 'number' ? actionStartT : null;
            const normalizedMutations = (window.__antifanMutations || []).map((m) => {
              const itemPageT = typeof m.tPage === 'number' ? m.tPage : armT;
              return {
                ...m,
                t: actionBaseT !== null ? Math.round(itemPageT - actionBaseT) : Math.round(itemPageT - armT),
              };
            });
            const res = {
              samples: window.__antifanMotionSamples || [],
              mutations: normalizedMutations,
              wasTruncated: Boolean(window.__antifanMutationsTruncated),
              armT,
              actionStartT,
              markerConfirmed: typeof actionStartT === 'number',
              stopT,
              durationMs: typeof actionStartT === 'number' ? Math.max(0, Math.round(stopT - actionStartT)) : Math.max(0, Math.round(stopT - armT)),
              computedTimingFunction: cs.transitionTimingFunction || 'none',
              computedTransitionProperty: cs.transitionProperty || 'none',
              animEasing,
              animProps,
            };
            try {
              delete window.__stopAntifanMotion;
              delete window.__antifanMotionSamples;
              delete window.__antifanMutations;
              delete window.__antifanMutationsTruncated;
              delete window.__antifanMarkAction;
            } catch {}
            return res;
          };
          return {
            armed: Boolean(mo && window.__stopAntifanMotion),
            mutationObserver: Boolean(mo),
            motionObserver: true,
          };
        } catch {
          return { armed: false, mutationObserver: false, motionObserver: false };
        }
      })()`;
      let observerArmed = false;
      try {
        const armRes = (await this.host.evalJs(observerScript, tabId, effectivePane)) as any;
        observerArmed = armRes === true || (armRes && typeof armRes === 'object' && armRes.armed === true && armRes.mutationObserver === true);
      } catch {
        observerArmed = false;
      }

      let observerStopped = false;
      const stopObserver = async (): Promise<any | null> => {
        if (observerStopped) return null;
        observerStopped = true;
        if (!observerArmed) return null;
        try {
          return await this.host.evalJs('window.__stopAntifanMotion ? window.__stopAntifanMotion() : null', tabId, effectivePane);
        } catch {
          return null;
        }
      };

      let actionMarkerConfirmed = false;
      let pageActionStartT: number | null = null;
      if (observerArmed) {
        try {
          const markRes = (await this.host.evalJs(
            'window.__antifanMarkAction ? window.__antifanMarkAction() : null',
            tabId,
            effectivePane
          )) as any;
          if (typeof markRes === 'number' && Number.isFinite(markRes) && markRes >= 0) {
            actionMarkerConfirmed = true;
            pageActionStartT = markRes;
          }
        } catch {}
      }
      // Execute Action with Causality Tracking
      let actionExecuted = false;
      let actionError: string | undefined;
      let interactionMode: InteractionExecutionMode = 'none';

      if (params.action === 'click') {
        if (this.host.dispatchAgentAction) {
          try {
            const rawRes = await this.host.dispatchAgentAction('click', { selector: params.selector, ref: params.ref, trusted: true, tabId, paneId: effectivePane });
            actionExecuted = rawRes?.success === true;
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else if (this.host.agentClick) {
          try {
            const rawRes = (await this.host.agentClick({ selector: params.selector, ref: params.ref, trusted: true, tabId, paneId: effectivePane })) as any;
            actionExecuted = isStrictActionSuccess(rawRes, 'clicked');
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else {
          interactionMode = 'programmatic_dom';
          try {
            const evalRes = (await this.host.evalJs(`(() => {
              const el = ${buildRefLookupExpression(refLocator, params.ref, params.selector || 'body')};
              if (!el) return { clicked: false, error: 'Element not found' };
              el.click();
              return { clicked: true };
            })()`, tabId, effectivePane)) as any;
            actionExecuted = isStrictActionSuccess(evalRes, 'clicked');
            if (!actionExecuted) actionError = actionFailureText(evalRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
          }
        }
      } else if (params.action === 'hover') {
        if (this.host.dispatchAgentAction) {
          try {
            const rawRes = await this.host.dispatchAgentAction('hover', { selector: params.selector, ref: params.ref, tabId, paneId: effectivePane });
            actionExecuted = rawRes?.success === true;
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else if (this.host.agentHover) {
          try {
            const rawRes = (await this.host.agentHover({ selector: params.selector, ref: params.ref, tabId, paneId: effectivePane })) as any;
            actionExecuted = isStrictActionSuccess(rawRes, 'hovered');
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else {
          interactionMode = 'none';
          actionExecuted = false;
          actionError = 'agentHover is not supported by host';
        }
      } else if (params.action === 'focus') {
        interactionMode = 'programmatic_dom';
        try {
          const evalRes = (await this.host.evalJs(`(() => {
            const el = ${buildRefLookupExpression(refLocator, params.ref, params.selector || 'body')};
            if (!el) return { focused: false, error: 'Element not found' };
            el.focus();
            return { focused: true };
          })()`, tabId, effectivePane)) as any;
          actionExecuted = isStrictActionSuccess(evalRes, 'focused');
          if (!actionExecuted) actionError = actionFailureText(evalRes) ?? actionError;
        } catch (err: unknown) {
          actionExecuted = false;
          actionError = String(err);
        }
      } else if (params.action === 'type') {
        if (this.host.dispatchAgentAction) {
          try {
            const rawRes = await this.host.dispatchAgentAction('type', { selector: params.selector, ref: params.ref, text: params.text || '', clear: params.clear, trusted: true, tabId, paneId: effectivePane });
            actionExecuted = rawRes?.success === true;
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else if (this.host.agentType) {
          try {
            const rawRes = (await this.host.agentType({ selector: params.selector, ref: params.ref, text: params.text || '', trusted: true, tabId, paneId: effectivePane })) as any;
            actionExecuted = isStrictActionSuccess(rawRes, 'typed');
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else {
          interactionMode = 'none';
          actionExecuted = false;
          actionError = 'agentType is not supported by host';
        }
      } else if (params.action === 'scroll') {
        if (this.host.dispatchAgentAction) {
          try {
            const rawRes = await this.host.dispatchAgentAction('scroll', { selector: params.selector, ref: params.ref, deltaY: params.deltaY || 300, tabId, paneId: effectivePane });
            actionExecuted = rawRes?.success === true;
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else if (this.host.agentScroll) {
          try {
            const rawRes = (await this.host.agentScroll({ selector: params.selector, ref: params.ref, deltaY: params.deltaY || 300, tabId, paneId: effectivePane })) as any;
            actionExecuted = isStrictActionSuccess(rawRes, 'scrolled');
            interactionMode = resolveInteractionMode(rawRes, 'unknown');
            if (!actionExecuted) actionError = actionFailureText(rawRes) ?? actionError;
          } catch (err: unknown) {
            actionExecuted = false;
            actionError = String(err);
            interactionMode = 'none';
          }
        } else {
          interactionMode = 'none';
          actionExecuted = false;
          actionError = 'agentScroll is not supported by host';
        }
      }

      // If the base action failed to execute or dispatch, fail closed immediately.
      // Prevents ambient background mutations (e.g. carousel autoplay, clocks) from falsely certifying success.
      if (!actionExecuted) {
        await stopObserver();
        const durationMs = Date.now() - startTime;
        const isPrimaryTab = target?.tabId === tabId;
        return {
          tabId,
          isPrimaryTab,
          role: isPrimaryTab ? 'primary' : 'managed_child',
          action: params.action,
          interactionMode,
          actionSuccess: false,
          target: { selector: params.selector, ref: params.ref },
          durationMs,
          settled: true,
          verified: false,
          verdict: 'ACTION_FAILED',
          confidence: 0,
          evidence: {
            causalityViolation: true,
            error: actionError || `Underlying action '${params.action}' reported failure or target was not actionable. Ambient page mutations cannot be attributed to this interaction.`,
            observationIntegrity: {
              status: 'UNAVAILABLE',
              reason: observerArmed ? 'ACTION_ABORTED' : 'OBSERVER_SETUP_FAILED',
              details: 'Action failed before execution; observation was aborted without settle.',
              totalObserved: 0,
              bufferLimit: 100,
            },
          },
          beforeStyles,
          afterStyles: {},
          motion: undefined,
        };
      }
      this.bumpMutationRevision(tabId);
      const settleWait = Math.min(Math.max(params.settleMs || 100, 20), 2000);
      const { promise: settlePromise, resolve: settleResolve } = Promise.withResolvers<void>();
      setTimeout(settleResolve, settleWait);
      await settlePromise;

      let motionTrace: Record<string, unknown> | undefined;
      let rawMotion: any = null;
      try {
        rawMotion = await stopObserver();
        if (rawMotion && Array.isArray(rawMotion.samples) && rawMotion.samples.length > 0) {
          const samples = rawMotion.samples as Array<{ t: number; transform: string; opacity: string; width: string; height: string }>;
          let firstChangeIndex = -1;
          let lastChangeIndex = -1;
          const changedPropsSet = new Set<string>();

          for (let i = 1; i < samples.length; i++) {
            const prev = samples[i - 1];
            const cur = samples[i];
            if (!prev || !cur) continue;
            let stepDiff = false;
            if (cur.transform !== prev.transform) { stepDiff = true; changedPropsSet.add('transform'); }
            if (cur.opacity !== prev.opacity) { stepDiff = true; changedPropsSet.add('opacity'); }
            if (cur.width !== prev.width) { stepDiff = true; changedPropsSet.add('width'); }
            if (cur.height !== prev.height) { stepDiff = true; changedPropsSet.add('height'); }
            if (stepDiff) {
              if (firstChangeIndex === -1) firstChangeIndex = i;
              lastChangeIndex = i;
            }
          }

          const hasMotion = lastChangeIndex !== -1;
          const lastSample = lastChangeIndex !== -1 ? samples[lastChangeIndex] : undefined;
          const motionStartSample = firstChangeIndex > 0 ? samples[firstChangeIndex - 1] : samples[0];
          const observedDurationMs = hasMotion && lastSample && motionStartSample
            ? Math.max(0, lastSample.t - motionStartSample.t)
            : 0;

          const startSample = samples[0];
          const endSample = samples[samples.length - 1];
          const parseOpacity = (o?: string): number => {
            const n = parseFloat(o ?? '1');
            return Number.isFinite(n) ? n : 1;
          };
          const startOpacity = parseOpacity(startSample?.opacity);
          const endOpacity = parseOpacity(endSample?.opacity);
          const opacityDelta = Math.abs(endOpacity - startOpacity);

          const parseScale = (t?: string): number => {
            if (!t || t === 'none') return 1;
            const m = t.match(/matrix(?:3d)?\(([^,]+)/);
            if (m && m[1]) {
              const val = parseFloat(m[1]);
              return Number.isFinite(val) ? val : 1;
            }
            const s = t.match(/scale(?:3d)?\(([^,)]+)/);
            if (s && s[1]) {
              const val = parseFloat(s[1]);
              return Number.isFinite(val) ? val : 1;
            }
            return 1;
          };
          const startScale = parseScale(startSample?.transform);
          const endScale = parseScale(endSample?.transform);
          const scaleDelta = Math.abs(endScale - startScale);

          const observedEasing = rawMotion.animEasing || (rawMotion.computedTimingFunction !== 'none' ? rawMotion.computedTimingFunction : 'none');
          const allAnimatedProps = Array.from(new Set([...Array.from(changedPropsSet), ...(rawMotion.animProps || [])]));

          const spec = params.motionSpec;
          let overallVerdict: 'PASS' | 'WARN' | 'FAIL' | 'STATIC' = hasMotion ? 'PASS' : 'STATIC';

          // Vector 1: Temporal
          let temporalVerdict: 'PASS' | 'FAIL' = 'PASS';
          let temporalDelta = 0;
          if (spec && typeof spec.expectedDurationMs === 'number') {
            temporalDelta = Math.abs(observedDurationMs - spec.expectedDurationMs);
            temporalVerdict = temporalDelta <= 33 ? 'PASS' : 'FAIL';
            if (temporalVerdict === 'FAIL') overallVerdict = 'FAIL';
          }

          // Vector 2: Curve
          let curveVerdict: 'PASS' | 'FAIL' = 'PASS';
          if (spec && spec.expectedEasing) {
            const EASING_ALIASES: Record<string, string> = {
              'ease': 'cubic-bezier(0.25,0.1,0.25,1)',
              'linear': 'cubic-bezier(0,0,1,1)',
              'ease-in': 'cubic-bezier(0.42,0,1,1)',
              'ease-out': 'cubic-bezier(0,0,0.58,1)',
              'ease-in-out': 'cubic-bezier(0.42,0,0.58,1)',
            };
            const normalizeEasing = (e: string) => {
              const cleaned = e.replace(/\s+/g, '').toLowerCase();
              return EASING_ALIASES[cleaned] || cleaned;
            };
            curveVerdict = normalizeEasing(observedEasing) === normalizeEasing(spec.expectedEasing) ? 'PASS' : 'FAIL';
            if (curveVerdict === 'FAIL') overallVerdict = 'FAIL';
          }

          // Vector 3: Amplitude
          let amplitudeVerdict: 'PASS' | 'FAIL' = 'PASS';
          if (spec && spec.expectedAmplitude) {
            if (typeof spec.expectedAmplitude.scaleDelta === 'number') {
              const scaleErr = Math.abs(scaleDelta - spec.expectedAmplitude.scaleDelta);
              if (scaleErr > 0.05) amplitudeVerdict = 'FAIL';
            }
            if (typeof spec.expectedAmplitude.opacityDelta === 'number') {
              const opErr = Math.abs(opacityDelta - spec.expectedAmplitude.opacityDelta);
              if (opErr > 0.05) amplitudeVerdict = 'FAIL';
            }
            if (amplitudeVerdict === 'FAIL') overallVerdict = 'FAIL';
          }

          // Vector 4: Property
          let propertyVerdict: 'PASS' | 'FAIL' = 'PASS';
          if (spec && Array.isArray(spec.expectedProperties) && spec.expectedProperties.length > 0) {
            const missingProps = spec.expectedProperties.filter(p => !allAnimatedProps.includes(p));
            propertyVerdict = missingProps.length === 0 ? 'PASS' : 'FAIL';
            if (propertyVerdict === 'FAIL') overallVerdict = 'FAIL';
          }

          motionTrace = {
            verdict: overallVerdict,
            hasMotion,
            sampleCount: samples.length,
            observedDurationMs,
            observedEasing,
            animatedProperties: allAnimatedProps,
            observedAmplitude: { scaleDelta, opacityDelta },
            vectors: {
              temporal: {
                verdict: temporalVerdict,
                observedMs: observedDurationMs,
                expectedMs: spec?.expectedDurationMs,
                deadbandMs: 33,
                deltaMs: temporalDelta,
              },
              curve: {
                verdict: curveVerdict,
                observed: observedEasing,
                expected: spec?.expectedEasing,
              },
              amplitude: {
                verdict: amplitudeVerdict,
                observed: { scaleDelta, opacityDelta },
                expected: spec?.expectedAmplitude,
              },
              property: {
                verdict: propertyVerdict,
                observedProperties: allAnimatedProps,
                expectedProperties: spec?.expectedProperties,
              },
            },
          };
        }
      } catch {}

      let afterStyles: Record<string, unknown> = {};
      try {
        afterStyles = await this.inspectStyles(target, { selector: params.selector, ref: params.ref, tabId, paneId: effectivePane });
      } catch {}

      // Capture Dual-Scope After State
      const afterState = await this.captureBehaviorScope(tabId, effectivePane, params.selector, params.ref, refLocator);

      const durationMs = Date.now() - startTime;

      // Synthesize Semantic Verdict and Evidence Delta
      const evaluation = this.evaluateBehaviorEvidence(beforeState, afterState, beforeStyles, afterStyles, params.action);

      // Compute Sparse Interaction Delta (Pure Domain Function)
      const sparseDelta = computeSparseInteractionDelta(beforeState as RawBehaviorScope, afterState as RawBehaviorScope);

      // Compute Mutation Attribution (Pure Domain Function)
      let mutationAttribution = undefined;
      let observationIntegrity: ObservationIntegrity;

      if (!observerArmed) {
        observationIntegrity = {
          status: 'UNAVAILABLE',
          reason: 'OBSERVER_SETUP_FAILED',
          details: 'In-page observer setup failed or was not armed',
          totalObserved: 0,
          bufferLimit: 100,
        };
      } else if (!actionMarkerConfirmed || typeof rawMotion?.actionStartT !== 'number') {
        observationIntegrity = {
          status: 'UNAVAILABLE',
          reason: 'ACTION_MARKER_FAILED',
          details: 'Action marker was not confirmed; cannot reliably align mutation lineage to action start',
          totalObserved: Array.isArray(rawMotion?.mutations) ? rawMotion.mutations.length : 0,
          bufferLimit: 100,
        };
      } else {
        const pageActionStart = rawMotion.actionStartT;
        const pageStop = rawMotion.stopT ?? pageActionStart;
        // The window counts from the action marker, but the settle wait only starts once the
        // dispatch (cursor travel + trusted input) has returned. A window of settleMs alone
        // therefore ends before the settle does whenever the dispatch outlasts it, and every
        // mutation the action caused is dropped as out of bounds (measured 2026-11-23: settleMs
        // 180, observed span 390-490 ms under load, 5 of 5 drawer mutations dropped). A window
        // derived from settleMs covers the span that was observed; an explicit one is kept.
        const explicitWindowMs = params.attributionWindowMs;
        const observedSpanMs = Math.max(0, pageStop - pageActionStart);
        const policyWindowMs = Math.min(Math.max(explicitWindowMs || Math.max(params.settleMs || 1000, observedSpanMs), 100), 5000);
        const actionBoundary: ActionBoundary = {
          armedAt: rawMotion.armT ?? pageActionStart,
          actionStartedAt: pageActionStart,
          settledAt: pageStop,
          attributionWindowMs: policyWindowMs,
          attributionDeadline: pageActionStart + policyWindowMs,
        };
        mutationAttribution = attributeMutations(
          rawMotion.mutations || [],
          actionBoundary,
          { selector: params.selector, ref: params.ref },
          { bufferLimit: 100, wasTruncated: Boolean(rawMotion.wasTruncated) }
        );
        observationIntegrity = mutationAttribution.integrity;
      }
      // Observation Integrity Gate:
      // If observation substrate is UNAVAILABLE (e.g. observer setup failed, action marker unconfirmed, target dropped),
      // legacy heuristic evaluations MUST NOT certify completion. Fail closed to INCONCLUSIVE.
      const isObservationValid = observationIntegrity.status !== 'UNAVAILABLE';
      const finalVerified = isObservationValid ? evaluation.verified : false;
      const finalVerdict = isObservationValid ? evaluation.verdict : 'INCONCLUSIVE';
      const finalConfidence = isObservationValid ? evaluation.confidence : 0;

      const isPrimaryTab = target?.tabId === tabId;
      return {
        tabId,
        isPrimaryTab,
        role: isPrimaryTab ? 'primary' : 'managed_child',
        action: params.action,
        interactionMode,
        actionSuccess: true,
        target: { selector: params.selector, ref: params.ref },
        durationMs,
        settled: true,
        verified: finalVerified,
        verdict: finalVerdict,
        confidence: finalConfidence,
        evidence: {
          ...evaluation.evidence,
          delta: sparseDelta,
          attribution: mutationAttribution,
          observationIntegrity,
        },
        ...compactStylePairForResponse(beforeStyles, afterStyles),
        motion: motionTrace,
      };
    }, { tabId, timeoutMs: 15_000, signal });
  }

  private async captureBehaviorScope(
    tabId: string,
    effectivePane: 'desktop' | 'mobile',
    selector?: string,
    ref?: string,
    locator: RefLocator = null
  ): Promise<any | null> {
    const script = `(() => {
      try {
        const el = ${buildRefLookupExpression(locator, ref, selector)};
        let targetInfo = undefined;
        if (el) {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          targetInfo = {
            found: true,
            tagName: el.tagName ? el.tagName.toLowerCase() : '',
            classes: Array.from(el.classList || []),
            rect: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
            ariaExpanded: el.getAttribute('aria-expanded'),
            ariaHidden: el.getAttribute('aria-hidden'),
            ariaSelected: el.getAttribute('aria-selected'),
            ariaModal: el.getAttribute('aria-modal'),
            display: style.display,
            visibility: style.visibility,
            opacity: style.opacity,
            transform: style.transform,
            computedStyles: {
              color: style.color || '',
              backgroundColor: style.backgroundColor || '',
              borderColor: style.borderColor || '',
              boxShadow: style.boxShadow || '',
              transform: style.transform || '',
              opacity: style.opacity || '',
            },
            hovered: (() => { try { return el.matches(':hover'); } catch { return null; } })(),
            children: Array.from(el.children || []).slice(0, 5).map(ch => {
              const cs = window.getComputedStyle(ch);
              return {
                tagName: ch.tagName ? ch.tagName.toLowerCase() : '',
                className: typeof ch.className === 'string' ? ch.className : '',
                computedStyles: {
                  color: cs.color || '',
                  backgroundColor: cs.backgroundColor || '',
                  borderColor: cs.borderColor || '',
                  boxShadow: cs.boxShadow || '',
                  transform: cs.transform || '',
                  opacity: cs.opacity || '',
                },
              };
            }),
          };
        }

        const bodyStyle = window.getComputedStyle(document.body);
        const bodyOverflowY = bodyStyle.overflowY || '';
        const bodyOverflowX = bodyStyle.overflowX || '';
        const bodyLocked = bodyOverflowY === 'hidden' || bodyOverflowY === 'clip' || bodyStyle.position === 'fixed';

        const overlayCandidates = Array.from(document.querySelectorAll(
          '[role="dialog"], [role="menu"], [aria-modal="true"], dialog[open], .modal.show, .modal.active, .modal.is-open, .drawer.open, .drawer.active, .drawer.is-open, [data-overlay="open"], .submenu.open, .submenu.active, [class*="submenu"].active, [class*="dropdown"].active, [class*="__sub"].active, [class*="-sub"].active, [class*="menu"].active, [id*="submenu"].active, [id*="dropdown"].active, [id*="__sub"].active, [id*="-sub"].active, .active[id*="__sub"], .active[class*="__sub"], .dropdown-menu.show, .dropdown-menu.active'
        ));
        const activeOverlays = overlayCandidates.filter(node => {
          const s = window.getComputedStyle(node);
          const r = node.getBoundingClientRect();
          return s.display !== 'none' && s.visibility !== 'hidden' && parseFloat(s.opacity || '1') > 0.05 && (r.width > 0 || r.height > 0);
        }).map(node => ({
          tagName: node.tagName ? node.tagName.toLowerCase() : '',
          id: node.id || undefined,
          className: typeof node.className === 'string' ? node.className : '',
          rect: { width: Math.round(node.getBoundingClientRect().width), height: Math.round(node.getBoundingClientRect().height) },
          role: node.getAttribute('role') || undefined,
        }));

        const scrollWidth = document.documentElement.scrollWidth;
        const viewportWidth = window.innerWidth;
        const hasHorizontalOverflow = scrollWidth > (viewportWidth + 2);

        return {
          url: window.location.href,
          title: document.title,
          bodyClasses: Array.from(document.body.classList || []),
          bodyOverflowLocked: bodyLocked,
          bodyOverflowY,
          bodyOverflowX,
          target: targetInfo,
          activeOverlays,
          hasHorizontalOverflow,
          scrollWidth,
          viewportWidth,
        };
      } catch (e) {
        return null;
      }
    })()`;

    try {
      const res = await this.host.evalJs(script, tabId, effectivePane);
      if (res && typeof res === 'object') {
        return res;
      }
    } catch {
      // Host may not support evalJs or page is in transition
    }
    return null;
  }

  private evaluateBehaviorEvidence(
    before: any,
    after: any,
    beforeStyles: Record<string, unknown>,
    afterStyles: Record<string, unknown>,
    action?: string
  ): {
    verified: boolean;
    verdict: string;
    confidence: number;
    evidence: Record<string, unknown>;
  } {
    let verdict = 'NO_OBSERVABLE_EFFECT';
    let confidence = 1.0;
    let verified = false;

    const navigated = Boolean(before?.url && after?.url && before.url !== after.url);
    const addedBodyClasses = (after?.bodyClasses || []).filter((c: string) => !(before?.bodyClasses || []).includes(c));
    const removedBodyClasses = (before?.bodyClasses || []).filter((c: string) => !(after?.bodyClasses || []).includes(c));
    const bodyOverflowLocked = Boolean(!before?.bodyOverflowLocked && after?.bodyOverflowLocked);

    // Check newly appeared or expanded overlays
    const beforeOverlayIds = new Set((before?.activeOverlays || []).map((o: any) => `${o.tagName}:${o.id || o.className}`));
    const newOverlays = (after?.activeOverlays || []).filter((o: any) => !beforeOverlayIds.has(`${o.tagName}:${o.id || o.className}`));

    // Target ARIA and geometry deltas
    const targetAriaExpandedChanged = before?.target && after?.target && before.target.ariaExpanded !== after.target.ariaExpanded;
    const targetAriaSelectedChanged = before?.target && after?.target && before.target.ariaSelected !== after.target.ariaSelected;
    const targetAriaExpanded = after?.target?.ariaExpanded === 'true';
    const targetWidthDelta = (after?.target?.rect?.width || 0) - (before?.target?.rect?.width || 0);
    const targetHeightDelta = (after?.target?.rect?.height || 0) - (before?.target?.rect?.height || 0);
    const targetGrewSignificantly = targetHeightDelta > 40 || targetWidthDelta > 40;

    // A trusted click or focus moves the pointer onto the target, so its :hover rules restyle the
    // target and its children whether or not the interaction did anything. For any action but
    // hover, a restyle that coincides with the pointer arriving is the pointer's, not the action's.
    const pointerArrived = action !== 'hover' && before?.target?.hovered === false && after?.target?.hovered === true;
    const styleChanged = !pointerArrived && JSON.stringify(beforeStyles) !== JSON.stringify(afterStyles);
    const targetRestyled = !pointerArrived && (
      JSON.stringify(before?.target?.computedStyles) !== JSON.stringify(after?.target?.computedStyles) ||
      JSON.stringify(before?.target?.children) !== JSON.stringify(after?.target?.children)
    );

    if (navigated) {
      verdict = 'PAGE_NAVIGATION';
      confidence = 1.0;
      verified = true;
    } else if (
      newOverlays.some((o: any) => /drawer|sidebar|offcanvas/i.test(o.className)) ||
      addedBodyClasses.some((c: string) => /drawer|nav-open|menu-open/i.test(c))
    ) {
      verdict = 'DRAWER_EXPANDED';
      confidence = 0.95;
      verified = true;
    } else if (
      newOverlays.some((o: any) => o.role === 'dialog' || /modal|popup/i.test(o.className)) ||
      addedBodyClasses.some((c: string) => /modal/i.test(c)) ||
      (bodyOverflowLocked && newOverlays.length > 0)
    ) {
      verdict = 'MODAL_OPENED';
      confidence = 0.95;
      verified = true;
    } else if (
      (targetAriaExpandedChanged && targetAriaExpanded) ||
      newOverlays.some((o: any) => /(?:^|[\s_-])(?:submenu|dropdown|menu|sub)(?:[\s_-]|$)/i.test(o.className) || /(?:^|[\s_-])(?:submenu|dropdown|menu|sub)(?:[\s_-]|$)/i.test(o.id || '') || o.role === 'menu')
    ) {
      verdict = 'SUBMENU_EXPANDED';
      confidence = 0.92;
      verified = true;
    } else if (targetAriaSelectedChanged) {
      verdict = 'TAB_SWITCHED';
      confidence = 0.92;
      verified = true;
    } else if ((targetAriaExpandedChanged && !targetAriaExpanded) || targetGrewSignificantly) {
      verdict = 'COLLAPSIBLE_TOGGLED';
      confidence = 0.90;
      verified = true;
    } else if (
      addedBodyClasses.length > 0 ||
      removedBodyClasses.length > 0 ||
      styleChanged ||
      targetRestyled ||
      newOverlays.length > 0
    ) {
      verdict = 'IN_PAGE_MUTATION';
      confidence = 0.85;
      verified = true;
    } else {
      verdict = 'NO_OBSERVABLE_EFFECT';
      confidence = 1.0;
      verified = false;
    }

    return {
      verified,
      verdict,
      confidence,
      evidence: {
        navigated,
        urlBefore: before?.url,
        urlAfter: after?.url,
        bodyDelta: {
          classesAdded: addedBodyClasses,
          classesRemoved: removedBodyClasses,
          overflowLocked: bodyOverflowLocked,
          overflowY: after?.bodyOverflowY,
        },
        targetDelta: {
          found: after?.target?.found ?? false,
          rectDelta: { widthDelta: targetWidthDelta, heightDelta: targetHeightDelta },
          ariaExpanded: { before: before?.target?.ariaExpanded, after: after?.target?.ariaExpanded },
          ariaSelected: { before: before?.target?.ariaSelected, after: after?.target?.ariaSelected },
        },
        overlays: {
          openedCount: newOverlays.length,
          items: newOverlays,
        },
        overflowBleed: {
          detected: Boolean(after?.hasHorizontalOverflow),
          scrollWidth: after?.scrollWidth,
          viewportWidth: after?.viewportWidth,
        },
      },
    };
  }
  /**
   * Evidence for a failed settle barrier: which first-party requests were still
   * open, with their age. See `FirstPartyNetworkTracker.getInflightSnapshot`.
   *
   * Public because a `network=false` gate is also reported outside this class —
   * the Theme QA settle gate builds its own message, and without the URLs that
   * message only says a gate failed, not what it was waiting on.
   */
  public getInflightDiagnostics(tabId: string, paneId: 'desktop' | 'mobile'): InflightRequestSnapshot[] | null {
    const tracker = typeof this.host.getNetworkTracker === 'function' ? this.host.getNetworkTracker() : undefined;
    // `null` means this host cannot answer, which is not the same claim as "no
    // requests in flight" — a caller reporting a settle failure must be able to
    // tell an idle network apart from an absent tracker.
    if (!tracker || typeof tracker.getInflightSnapshot !== 'function') return null;
    return tracker.getInflightSnapshot(tabId, paneId);
  }
  /**
   * Phase 4: Composed Settle Barrier (Audit v5 §14, V-16..V-18).
   * Unconditionally verifies first-party network quiescence, document fonts,
   * in-viewport image decode, and DOM quiet (double-rAF).
   *
   * Throws CapabilityError('RESOURCE_FAILURE') if broken images are detected.
   * Emits a full VisualSettleReceipt.
   */
  public async settleCapture(
    target: BrowserTarget | string,
    paneId: 'desktop' | 'mobile' = 'desktop',
    clipRect?: { x: number; y: number; width: number; height: number },
    options: CaptureSettleOptions & { signal?: AbortSignal; requireNetworkTracker?: boolean } = {}
  ): Promise<VisualSettleReceipt> {
    const tabId = typeof target === 'string' ? target : target.tabId;
    const networkTracker = typeof this.host.getNetworkTracker === 'function' ? this.host.getNetworkTracker() : undefined;
    const predicates = createBrowserSettlePredicates(this.host, tabId, paneId, {
      clipRect,
      networkTracker,
      requireNetworkTracker: options.requireNetworkTracker,
      signal: options.signal,
      scopeSelector: options.scopeSelector,
      ignoreSelectors: options.ignoreSelectors,
      enableMediaFreeze: options.enableMediaFreeze,
    });
    const receipt = await CaptureSettleGate.evaluate(predicates, options);
    CaptureSettleGate.assertResources(receipt);
    return receipt;
  }
  /**
   * Bounded, abort-aware visual compare transaction.
   *
   * Ordering under one pair lock: normalize both sides -> settle both sides ->
   * open the before-identity/mutation windows -> capture and stage both exact
   * raw PNGs -> post-capture identity checks for both -> only then structural
   * and pixel comparison of those exact staged buffers. A definitive or
   * INCONCLUSIVE result always carries both staged artifacts; a later diff
   * failure never drops them. No terminal state is emitted while this
   * invocation still owns pair locks, pool capacity, the active tab, DOM
   * mutations, or a quarantined target.
   */
  async visualCompare(
    target: BrowserTarget,
    runId: string,
    attemptId: string,
    params: VisualCompareParams = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile',
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const sourceCount = (params.baselineRef ? 1 : 0) + (params.baselineScreenshotRef ? 1 : 0) + (params.comparisonTabId ? 1 : 0);
    if (sourceCount === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Exactly one baseline source (baselineRef, baselineScreenshotRef, or comparisonTabId) is required for visual comparison');
    }
    if (sourceCount > 1) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Conflicting baseline sources: provide exactly one of baselineRef, baselineScreenshotRef, or comparisonTabId');
    }
    if (params.baselineRef && (!target || !target.workspaceId)) {
      throw new CapabilityError('WORKSPACE_UNBOUND', 'Explicit workspace context required to resolve visual baseline');
    }
    if (typeof this.host.captureVerificationScreenshot !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', "Host does not implement required 'captureVerificationScreenshot' canonical CDP interface");
    }
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';
    const compTabTarget = params.comparisonTabId
      ? this.resolveTargetTab(target, params.comparisonTabId)
      : null;
    // Both sides of a comparison are capture surfaces: a tab with no laid-out
    // surface would compare bytes that are not the storefront.
    await this.assertRenderSurface(tabId, effectivePane, 'anti.visual.compare');
    if (compTabTarget && compTabTarget !== tabId) {
      await this.assertRenderSurface(compTabTarget, effectivePane, 'anti.visual.compare');
    }
    const lockKeys = compTabTarget && compTabTarget !== tabId ? [tabId, compTabTarget] : [tabId];
    const txn: CompareTransaction = {
      token: `vc-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      lockKeys,
      tabId,
      compTabTarget,
      paneId: effectivePane,
      budget: new CompareBudget({
        signal,
        executionBudgetMs: VISUAL_COMPARE_EXECUTION_BUDGET_MS,
        cleanupBudgetMs: VISUAL_COMPARE_CLEANUP_BUDGET_MS,
      }),
      domTransactions: new Map<string, string>(),
      normalizationOwned: new Set<string>(),
      scrollCascade: new Map<string, boolean>(),
      leaseToken: params.leaseToken,
      continuationValid: true,
      quarantined: false,
    };

    // Pool admission is itself a resource-holding await: bound it by the same
    // execution budget so a saturated pool cannot outlive the response budget.
    return txn.budget.run(
      'passive pool admission',
      () =>
        this.passivePool.execute(tabId, async () => {
          // A target holding a timed-out in-flight CDP command fails typed until
          // its recovery receipt lands; never dispatch new work into a draining target.
          this.assertTargetsUsable(txn);
          const admission = await this.acquirePairLock(txn);
        const releases: Array<() => Promise<void>> = [];
          try {
            // Re-check under the pair lock: a sibling transaction may have
            // quarantined a target while this one was queued.
            this.assertTargetsUsable(txn);
          for (const id of lockKeys) {
            if (params.isolateTrackers && !this.host.isTrackerIsolationActive?.(id, effectivePane)) {
              const toggle = this.host.setTrackerIsolation?.bind(this.host);
              if (!toggle) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Tracker isolation is not supported');
              const state = await toggle(id, effectivePane, true);
              if (!state.active) throw new CapabilityError('EXECUTION_ERROR', state.reason || 'Tracker isolation failed');
              releases.push(async () => {
                const restored = await toggle(id, effectivePane, false);
                if (restored.active) throw new CapabilityError('INTEGRITY_COMPROMISED', restored.reason || 'Tracker isolation did not restore');
              });
            }
            if (params.freezeMedia) {
              const held = await this.acquireMediaFreeze(target, id, effectivePane);
              if (held) releases.push(held.release);
              if (!held?.freeze) throw new CapabilityError('EXECUTION_ERROR', 'Media freeze was not confirmed');
            }
          }
            const rawRequired = Array.isArray(params.maskSelectors) ? params.maskSelectors : [];
            const userOptional = Array.isArray(params.maskOptionalSelectors) ? params.maskOptionalSelectors : [];
            // Auto-promote known dynamic third-party selectors to optional to prevent brittle test aborts
            const isDynamicWidget = (s: string) => /preview[-_]bar|chat|zalo|popup|notification|fb-|subiz|tawk|letschat/i.test(s);
            const requiredMasks = rawRequired.filter((s) => !isDynamicWidget(s));
            const autoPromotedOptional = rawRequired.filter((s) => isDynamicWidget(s));
            const hasUserMasks = rawRequired.length > 0 || userOptional.length > 0;
            // The implicit optional set (DEFAULT_STOREFRONT_WIDGETS plus the broad
            // `iframe[id]` selector) applies unless the caller disables it. Final
            // fidelity runs pass useDefaultWidgetMasks:false so generic selectors
            // cannot hide first-party content behind a low pixel diff.
            const defaultStorefrontWidgets = params.useDefaultWidgetMasks === false
              ? []
              : [...DEFAULT_STOREFRONT_WIDGETS, ...(hasUserMasks ? [] : ['iframe[id]'])];
            const optionalMasks = Array.from(new Set([...userOptional, ...autoPromotedOptional, ...defaultStorefrontWidgets]));
            const MAX_CAPTURE_ATTEMPTS = 2;
            let resampleCount = 0;
            for (let attempt = 1; attempt <= MAX_CAPTURE_ATTEMPTS; attempt++) {
              const outcome = await this.executeVisualCompareAttempt({
                target,
                runId,
                attemptId,
                params,
                txn,
                requiredMasks,
                optionalMasks,
                attempt,
                maxAttempts: MAX_CAPTURE_ATTEMPTS,
                resampleCount,
              });
              if (outcome.settle) return outcome.result;
              resampleCount = outcome.resampleCount;
            }
            // Every terminal branch settles inside executeVisualCompareAttempt;
            // the resample-exhausted case settles INCONCLUSIVE there. Fail closed.
            throw new CapabilityError('INTEGRITY_COMPROMISED', 'Visual comparison attempts exhausted without a definitive verdict');
          } finally {
            // The transaction is torn down exactly once; any later continuation
            // (stale admission or abandoned attempt) must not dispatch work.
            txn.continuationValid = false;
          let restoreError: unknown;
          for (const release of releases.reverse()) {
            try { await release(); } catch (error) { restoreError ??= error; }
          }
          await admission.release();
          if (restoreError) throw restoreError;
          }
        }),
      VISUAL_COMPARE_EXECUTION_BUDGET_MS
    );
  }

  /**
   * Canonically capture the current tab (or specified tabId) via CDP, stage the screenshot artifact,
   * and promote it to an authoritative, immutable visual baseline reference (Phase 6, V-22).
   */
  async promoteBaseline(
    context: CapabilityRequestContext | AuthenticatedCapabilityContext,
    params: {
      tabId?: string;
      paneId?: 'desktop' | 'mobile';
      fullPage?: boolean;
      clipRect?: { x: number; y: number; width: number; height: number };
      materializeDataSrc?: boolean;
    } = {}
  ): Promise<VisualBaselineRef> {
    if (!context.browserTarget) {
      throw new CapabilityError('TARGET_REQUIRED', 'BrowserTarget is required for baseline promotion');
    }
    const target = context.browserTarget;
    const workspaceId = target.workspaceId || context.workspaceId;
    const projectId = target.projectId || context.projectId;
    if (!workspaceId) {
      throw new CapabilityError('WORKSPACE_UNBOUND', 'Explicit workspace context required to promote baseline');
    }
    if (!projectId) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Explicit project context required to promote baseline');
    }
    if (!context.runId || !context.attemptId) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Active runId and attemptId required to promote baseline');
    }
    if (typeof this.host.captureVerificationScreenshot !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', "Host does not implement required 'captureVerificationScreenshot' canonical CDP interface");
    }
    const tabId = this.resolveTargetTab(target, params.tabId);
    const effectivePane = params.paneId || 'desktop';
    const observedUrl = this.host.getTabUrl?.(tabId);
    const documentGeneration = this.host.getDocumentGeneration?.(tabId);

    // Opt-in materialization for lazy loaders the capture's own settle gates
    // would refuse: with materializeDataSrc the walk swaps data-src/data-srcset
    // into live src/srcset before capture, so a custom-observer page (e.g.
    // Pancake data-src) can promote in one call instead of requiring a manual
    // evaluate-swap dance first. Default stays false — promotion must not
    // mutate a page the caller only asked to measure.
    if (params.materializeDataSrc === true) {
      const materialization = (await this.host.evalJs(
        buildReferenceMaterializationScript({ materializeDataSrc: true }),
        tabId,
        effectivePane,
        false,
        REFERENCE_MATERIALIZATION_BOUND_MS
      )) as { materialized?: boolean; unmaterialized?: number; imagesStillPending?: number } | null;
      if (!materialization || materialization.materialized !== true) {
        throw new CapabilityError(
          'REFERENCE_MATERIALIZATION_INCOMPLETE',
          `Promotion materialization did not finish on tab '${tabId}': unmaterialized=${materialization?.unmaterialized ?? 'unmeasured'}, pending=${materialization?.imagesStillPending ?? 'unmeasured'}. Materialize manually (swap data-src/src and drain pending images) and retry, or capture without promoting.`,
          { unmaterialized: materialization?.unmaterialized, imagesStillPending: materialization?.imagesStillPending }
        );
      }
    }

    const envelope = await this.host.captureVerificationScreenshot(params.clipRect, tabId, effectivePane, {
      format: 'png',
      fullPage: Boolean(params.fullPage),
    });
    if (!envelope || !envelope.data || envelope.data.length === 0) {
      throw new CapabilityError('TARGET_STALE', `Failed to capture non-empty verification screenshot on tab '${tabId}' for baseline promotion`, staleDetails('tab-gone', { tabId }));
    }
    if (observedUrl !== this.host.getTabUrl?.(tabId) || documentGeneration !== this.host.getDocumentGeneration?.(tabId)) {
      throw new CapabilityError('TARGET_STALE', 'Baseline route changed during capture; retry promotion on the intended route', staleDetails('navigated-away', { tabId }));
    }

    const receipt = verificationCaptureReceipt(envelope);
    const buf = Buffer.from(envelope.data, 'base64');
    if (!this.artifacts) {
      throw new CapabilityError('RESOURCE_FAILURE', 'Artifact store unavailable for staging promoted baseline');
    }

    const staged = await this.stageArtifact({
      kind: 'screenshot',
      mime: 'image/png',
      data: buf,
      runId: context.runId,
      attemptId: context.attemptId,
      projectId,
      workspaceId,
      // An oversized baseline raster must never persist truncated bytes as an
      // artifact a promote could mistake for whole: reject at stage time so the
      // caller gets ARTIFACT_TOO_LARGE and a fresh capture decision, instead of
      // a stored fragment refused only later by the truncated-flag check.
      overflowMode: 'reject',
    });

    return this.baselineAuthority.promote(staged.id, context, {
      captureReceipt: receipt,
      observedUrl,
    });
  }

  /**
   * Admission for the compare pair lock. `MultiKeyLock.acquire` is not
   * signal-aware (T1-owned, frozen), so cancellation is handled at the consumer
   * without removing queue nodes: the abandoned admission is never dropped on
   * the floor — as soon as it is granted it releases itself in reverse queue
   * order, which is safe because it touched zero tab/CDP state and owns nothing
   * else. FIFO order for other waiters is preserved and the next waiter
   * succeeds immediately after the holder releases.
   */
  private async acquirePairLock(txn: CompareTransaction): Promise<{ release: () => Promise<void> }> {
    const signal = txn.budget.signal;
    const admission = this.comparePairLock.acquire(txn.lockKeys);
    let abandoned = false;
    admission.then(
      (release) => {
        if (abandoned) void Promise.resolve(release()).catch(() => {});
      },
      () => {}
    );
    if (!signal) {
      const release = await admission;
      txn.acquiredPairLock = true;
      return {
        release: async () => {
          txn.acquiredPairLock = false;
          await release();
        },
      };
    }
    if (signal.aborted) {
      abandoned = true;
      throw abortError('Visual compare was cancelled during pair-lock admission');
    }
    let granted = false;
    const admissionGate = Promise.withResolvers<() => Promise<void>>();
    const onAbort = () => {
      if (granted) return;
      abandoned = true;
      admissionGate.reject(abortError('Visual compare was cancelled during pair-lock admission'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    admission.then(
      (grantedRelease) => {
        granted = true;
        signal.removeEventListener('abort', onAbort);
        admissionGate.resolve(grantedRelease);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        admissionGate.reject(err);
      }
    );
    let release: () => Promise<void>;
    try {
      release = await admissionGate.promise;
    } catch (err) {
      if (abandoned) {
        // The queued admission may still be granted after this rejection; the
        // abandoned handler attached above releases it in reverse queue order.
        admission.catch(() => {});
      }
      throw err;
    }
    txn.acquiredPairLock = true;
    return {
      release: async () => {
        txn.acquiredPairLock = false;
        await release();
      },
    };
  }

  /**
   * Fail typed while a target in the transaction holds a timed-out in-flight
   * CDP command. The pair recovers only through the quarantine recovery receipt.
   */
  private assertTargetsUsable(txn: CompareTransaction): void {
    for (const candidate of [txn.tabId, txn.compTabTarget]) {
      if (!candidate) continue;
      const key = targetKey(candidate, txn.paneId);
      const entry = this.targetQuarantine.get(key);
      const draining = typeof this.host.isTargetDraining === 'function' ? this.host.isTargetDraining(candidate, txn.paneId) : false;
      if (entry) {
        if (!draining && entry.recovery && entry.recovery.ok) {
          // A successful recovery receipt exists and the host no longer reports the target
          // as draining: the quarantine has served its purpose.
          this.targetQuarantine.delete(key);
          continue;
        }
        throw new CapabilityError(
          'TARGET_BUSY_DRAINING',
          `Target '${candidate}' is quarantined: ${entry.reason}; recovery ${
            entry.recovery
              ? entry.recovery.ok
                ? 'complete'
                : `failed (${entry.recovery.error || entry.recovery.outcome})`
              : 'in progress'
          }. Retry after the recovery receipt.`,
          { tabId: candidate, paneId: txn.paneId, quarantineSince: entry.since, recovery: entry.recovery }
        );
      }
      if (draining) {
        throw new CapabilityError(
          'TARGET_BUSY_DRAINING',
          `Target '${candidate}' is draining an in-flight CDP command past its bound and cannot admit new work`,
          { tabId: candidate, paneId: txn.paneId }
        );
      }
    }
  }

  /**
   * Quarantine a target whose in-flight CDP command outlived its bound and start
   * bounded recovery. Same-pair/same-target operations fail typed until the
   * recovery receipt lands; the entry is cleared only after a successful receipt.
   */
  private quarantineTarget(txn: CompareTransaction, tabId: string, reason: string): TargetQuarantineEntry {
    txn.quarantined = true;
    return this.quarantineTargetEntry({ tabId, paneId: txn.paneId, pairKey: pairKeyOf(txn.lockKeys), reason });
  }

  private quarantineTargetEntry(args: {
    tabId: string;
    paneId: 'desktop' | 'mobile';
    pairKey?: string;
    reason: string;
    /** Geometry a failed capture must be returned to before the target is usable again. */
    restoreGeometry?: { width: number; height: number; scrollX: number; scrollY: number };
  }): TargetQuarantineEntry {
    const { tabId, paneId, reason } = args;
    const key = targetKey(tabId, paneId);
    const existing = this.targetQuarantine.get(key);
    if (existing) return existing;
    const entry: TargetQuarantineEntry = {
      tabId,
      paneId,
      pairKey: args.pairKey || targetKey(tabId, paneId),
      since: Date.now(),
      reason,
      recovery: undefined,
      pending: Promise.resolve(),
    };
    this.targetQuarantine.set(key, entry);
    entry.pending = (async () => {
      const receipt = await this.runTargetRecovery(tabId, paneId, args.restoreGeometry);
      entry.recovery = receipt;
      if (receipt.ok) this.targetQuarantine.delete(key);
    })();
    entry.pending.catch(() => {});
    return entry;
  }

  /** Bounded recovery for a quarantined target: the typed receipt is authoritative. */
  private async runTargetRecovery(
    tabId: string,
    paneId: 'desktop' | 'mobile',
    restoreGeometry?: { width: number; height: number; scrollX: number; scrollY: number }
  ): Promise<TargetRecoveryReceipt> {
    const startedAt = Date.now();
    const budgetMs = TARGET_RECOVERY_BUDGET_MS;
    if (typeof this.host.drainTarget !== 'function') {
      return {
        tabId,
        paneId,
        outcome: 'unsupported',
        ok: false,
        drained: false,
        resetPerformed: false,
        elapsedMs: Date.now() - startedAt,
        error: "Host does not implement 'drainTarget' target recovery",
        recoveredAt: Date.now(),
      };
    }
    try {
      const res = await raceWithTimeout(this.host.drainTarget(tabId, paneId, budgetMs), budgetMs + 2_000, () => null);
      if (!res) {
        return {
          tabId,
          paneId,
          outcome: 'drain-failed',
          ok: false,
          drained: false,
          resetPerformed: false,
          elapsedMs: Date.now() - startedAt,
          error: `drainTarget did not settle within ${budgetMs}ms`,
          recoveredAt: Date.now(),
        };
      }
      const outcome: TargetRecoveryOutcome = res.resetPerformed ? 'drain-reset' : res.drained ? 'command-settled' : 'drain-failed';
      let ok = res.ok || res.drained;
      // A capture that moved the layout viewport is only recovered once the
      // viewport is measurably back: otherwise the target stays quarantined and
      // refuses further work instead of poisoning later evidence.
      const viewportTransaction = ok ? await this.restoreGeometryForRecovery(tabId, paneId, restoreGeometry) : undefined;
      if (viewportTransaction && !viewportTransaction.restored) ok = false;
      return {
        tabId,
        paneId,
        outcome,
        ok,
        drained: res.drained,
        resetPerformed: res.resetPerformed,
        elapsedMs: res.elapsedMs,
        error: ok
          ? undefined
          : viewportTransaction && !viewportTransaction.restored
            ? `Capture geometry was not restored (viewport ${viewportTransaction.after ? `${viewportTransaction.after.width}x${viewportTransaction.after.height}` : 'unmeasurable'} after ${viewportTransaction.attempts} attempts)`
            : `drainTarget reported ok=${res.ok} drained=${res.drained}`,
        recoveredAt: Date.now(),
        ...(viewportTransaction ? { viewportTransaction } : {}),
      };
    } catch (err) {
      return {
        tabId,
        paneId,
        outcome: 'drain-failed',
        ok: false,
        drained: false,
        resetPerformed: false,
        elapsedMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
        recoveredAt: Date.now(),
      };
    }
  }

  /** Await a quarantine entry's recovery receipt within the given bound. */
  private async awaitQuarantineReceipt(entry: TargetQuarantineEntry, timeoutMs: number): Promise<TargetRecoveryReceipt | undefined> {
    return raceWithTimeout(entry.pending.then(() => entry.recovery), Math.max(0, timeoutMs), () => entry.recovery);
  }

  /** Attach staged pair artifacts to any settled result that does not carry them yet. */
  private withStagedArtifacts(txn: CompareTransaction, body: Record<string, unknown>): Record<string, unknown> {
    if (txn.stagedTarget !== undefined && body.currentScreenshot === undefined) body.currentScreenshot = txn.stagedTarget;
    if (txn.stagedBaseline !== undefined && body.baselineScreenshot === undefined) body.baselineScreenshot = txn.stagedBaseline;
    return body;
  }

  /**
   * Reversible, owned DOM normalization. Records the previous value of every
   * attribute it touches and never removes a page node or installs a permanent
   * style setter; restoration replays the records in reverse order.
   */
  private async applyReversibleNormalization(txn: CompareTransaction, tabId: string): Promise<{ ok: boolean; recorded: number; error?: string }> {
    if (txn.domTransactions.has(tabId)) return { ok: true, recorded: 0 };
    const txnId = `${txn.token}:${tabId}`;
    let ownedTokens: [string, string] | undefined;
    try {
      if (typeof this.host.grantOwnedDomWriteTokens === 'function') {
        const candidate: [string, string] = [crypto.randomBytes(16).toString('hex'), crypto.randomBytes(16).toString('hex')];
        const granted = await txn.budget.run(
          `normalization token grant (${tabId})`,
          () => this.host.grantOwnedDomWriteTokens!(tabId, txn.paneId, candidate),
          EVAL_BOUND_MS
        ).catch(() => false);
        if (granted) ownedTokens = candidate;
      }
      const raw = await txn.budget.run(
        `normalization apply (${tabId})`,
        () => this.host.evalJs(buildReversibleNormalizationApplyScript(txnId, NORMALIZATION_SCROLL_CASCADE_BUDGET_MS, ownedTokens), tabId, txn.paneId),
        NORMALIZATION_BOUND_MS
      );
      const applyResult = raw && typeof raw === 'object' ? (raw as { recorded?: unknown; scrollCascadeComplete?: unknown }) : null;
      const recorded = typeof applyResult?.recorded === 'number' ? applyResult.recorded : 0;
      // A truncated hydration cascade is a measurement-quality fact, not a
      // normalization failure: the settle barrier still gates what loaded.
      if (typeof applyResult?.scrollCascadeComplete === 'boolean') {
        txn.scrollCascade.set(tabId, applyResult.scrollCascadeComplete);
      }
      txn.domTransactions.set(tabId, txnId);
      return { ok: true, recorded };
    } catch (err) {
      return { ok: false, recorded: 0, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (ownedTokens && typeof this.host.revokeOwnedDomWriteTokens === 'function') {
        await txn.budget.cleanup(
          `normalization token revoke (${tabId})`,
          () => this.host.revokeOwnedDomWriteTokens!(tabId, txn.paneId, ownedTokens!),
          1_000
        );
      }
    }
  }

  /**
   * Restore this transaction's owned normalization. Runs at most once per tab
   * and only touches records created by this invocation token.
   */
  private async restoreReversibleNormalization(txn: CompareTransaction, tabId: string): Promise<{ ok: boolean; error?: string }> {
    const txnId = txn.domTransactions.get(tabId);
    if (!txnId) return { ok: true };
    txn.domTransactions.delete(tabId);
    let result: { ok: boolean; error?: string } = { ok: false, error: 'restore did not run' };
    await txn.budget.cleanup(
      `normalization restore (${tabId})`,
      async () => {
        let ownedToken: string | undefined;
        try {
          if (typeof this.host.grantOwnedDomWriteTokens === 'function') {
            const candidate = crypto.randomBytes(16).toString('hex');
            const granted = await this.host.grantOwnedDomWriteTokens(tabId, txn.paneId, [candidate], 1_000).catch(() => false);
            if (granted) ownedToken = candidate;
          }
          const raw = await this.host.evalJs(buildReversibleNormalizationRestoreScript(txnId, ownedToken), tabId, txn.paneId);
          const failed = raw && typeof raw === 'object' && typeof (raw as { failed?: unknown }).failed === 'number'
            ? (raw as { failed: number }).failed
            : 1;
          result = failed === 0 ? { ok: true } : { ok: false, error: `${failed} normalization records could not be restored` };
        } finally {
          if (ownedToken && typeof this.host.revokeOwnedDomWriteTokens === 'function') {
            await this.host.revokeOwnedDomWriteTokens(tabId, txn.paneId, [ownedToken], 1_000).catch(() => {});
          }
        }
      },
      NORMALIZATION_RESTORE_BOUND_MS
    );
    return result;
  }

  /** Snapshot scroll and normalize layout (reversible) for one side. */
  private async prepareCompareSide(
    txn: CompareTransaction,
    args: { tabId: string; params: VisualCompareParams; normalizeReceipt: NormalizationReceipt }
  ): Promise<{ ok: true; metrics: CssMetrics | null; scroll: { x: number; y: number } | null; settle: VisualSettleReceipt } | { ok: false; reason: string; settle?: VisualSettleReceipt; inflight?: Array<{ type: string; url: string; ageMs: number }> }> {
    const { tabId, params, normalizeReceipt } = args;
    const budget = txn.budget;
    // A comparison side is never foregrounded: the host attaches a background
    // target in place for the raster, so the user's active tab stays where it is.
    let scroll: { x: number; y: number } | null = null;
    if (typeof this.host.evalJs === 'function') {
      const raw = await budget.run(
        `scroll snapshot (${tabId})`,
        () => this.host.evalJs(`({ x: window.scrollX || window.pageXOffset || 0, y: window.scrollY || window.pageYOffset || 0 })`, tabId, txn.paneId),
        EVAL_BOUND_MS
      ).catch(() => null);
      if (raw && typeof raw === 'object') {
        const s = raw as { x?: unknown; y?: unknown };
        scroll = { x: Number(s.x) || 0, y: Number(s.y) || 0 };
      }
    }
    const applied = await this.applyReversibleNormalization(txn, tabId);
    if (!applied.ok) return { ok: false, reason: `Reversible normalization could not be applied on tab '${tabId}': ${applied.error}` };
    if (params.normalizeScroll) {
      const outcome = await budget.run(
        `normalizeScroll inject (${tabId})`,
        () => NormalizationTransaction.inject(this.host, tabId, txn.paneId),
        NORMALIZATION_BOUND_MS
      );
      normalizeReceipt.injected = outcome.present === true;
      // A self-compare (target === comparison) injects once for the pair; the
      // second inject sees the element this same transaction created, so it
      // reports the truthful shared ownership instead of a false asymmetry.
      // A foreign pre-existing element with the reserved id is never claimed:
      // only an inject that this transaction performed is recorded.
      if (outcome.owned) txn.normalizationOwned.add(tabId);
      normalizeReceipt.owned = outcome.owned || txn.normalizationOwned.has(tabId);
      if (!outcome.ok && outcome.error) normalizeReceipt.injectError = outcome.error;
    }
    const settle = await budget.run(
      `settle (${tabId})`,
      () => this.settleCapture(tabId, txn.paneId, params.clipRect, { signal: budget.signal, ignoreSelectors: params.ignoreSelectors }),
      SETTLE_BOUND_MS
    );
    if (!settle.settleComplete) {
      // The gate names which condition failed; these URLs name what it was
      // waiting on, so a network gate failure is diagnosable from the receipt
      // alone instead of by re-running the compare.
      const inflight = this.getInflightDiagnostics(tabId, txn.paneId) ?? [];
      const inflightNote = inflight.length > 0 ? formatInflightNote(inflight) : '';
      return {
        ok: false,
        settle,
        inflight,
        reason: `Visual capture settle barrier incomplete on tab '${tabId}' (gates: network=${settle.gates.network}, fonts=${settle.gates.fonts}, images=${settle.gates.images}, dom=${settle.gates.dom})${inflightNote}`,
      };
    }
    const metrics = await this.readSideMetrics(txn, tabId);
    return { ok: true, metrics, scroll, settle };
  }

  private async readSideMetrics(txn: CompareTransaction, tabId: string): Promise<CssMetrics | null> {
    try {
      const raw = await txn.budget.run(
        `css metrics (${tabId})`,
        () =>
          this.host.evalJs(
            `({
              vw: window.innerWidth || document.documentElement.clientWidth || 0,
              vh: window.innerHeight || document.documentElement.clientHeight || 0,
              dh: document.documentElement.scrollHeight || document.body.scrollHeight || 0,
              sx: window.scrollX || window.pageXOffset || 0,
              sy: window.scrollY || window.pageYOffset || 0,
            })`,
            tabId,
            txn.paneId
          ),
        EVAL_BOUND_MS
      );
      // Flush any pre-window debounced mutation directly through the isolated-world
      // preload IPC and await its FIFO ack right before openMutationWindow reads revision.
      if (typeof this.host.flushDomMutations === 'function') {
        await txn.budget.run(
          `mutation flush (${tabId})`,
          () => this.host.flushDomMutations!(tabId, txn.paneId, 1_500),
          EVAL_BOUND_MS
        ).catch(() => null);
      }
      const o = raw as { vw?: unknown; vh?: unknown; dh?: unknown; sx?: unknown; sy?: unknown };
      if (typeof o.vw === 'number' && Number.isFinite(o.vw) && o.vw > 0) {
        return {
          vw: o.vw,
          vh: typeof o.vh === 'number' && Number.isFinite(o.vh) ? o.vh : 0,
          dh: typeof o.dh === 'number' && Number.isFinite(o.dh) && o.dh > 0 ? o.dh : 0,
          sx: typeof o.sx === 'number' && Number.isFinite(o.sx) ? o.sx : 0,
          sy: typeof o.sy === 'number' && Number.isFinite(o.sy) ? o.sy : 0,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Resolve the capture rectangle for one side (explicit clipRect or selector). */
  private async resolveSideRect(
    txn: CompareTransaction,
    tabId: string,
    params: VisualCompareParams
  ): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
    if (params.clipRect) {
      return {
        x: Math.round(params.clipRect.x),
        y: Math.round(params.clipRect.y),
        width: Math.round(params.clipRect.width),
        height: Math.round(params.clipRect.height),
      };
    }
    if (!params.selector || typeof this.host.evalJs !== 'function') return undefined;
    try {
      const rawRect = await txn.budget.run(
        `selector rect (${tabId})`,
        () =>
          this.host.evalJs(
            `(() => {
              const el = document.querySelector(${JSON.stringify(params.selector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              const sx = window.scrollX || window.pageXOffset || 0;
              const sy = window.scrollY || window.pageYOffset || 0;
              return { x: Math.max(0, Math.round(r.x + sx)), y: Math.max(0, Math.round(r.y + sy)), width: Math.round(r.width), height: Math.round(r.height) };
            })()`,
            tabId,
            txn.paneId
          ),
        EVAL_BOUND_MS
      );
      if (rawRect && typeof rawRect === 'object' && 'width' in rawRect && 'height' in rawRect) {
        const cast = rawRect as { x: number; y: number; width: number; height: number };
        if (cast.width > 0 && cast.height > 0) return cast;
      }
    } catch {}
    return undefined;
  }

  /**
   * Capture one side through the canonical CDP path and stage the exact raw
   * PNG. A capture that does not settle quarantines the target and returns a
   * typed failure carrying the recovery receipt; no metrics are fabricated.
   */
  private async captureStageSide(
    txn: CompareTransaction,
    args: {
      side: 'target' | 'baseline';
      tabId: string;
      runId: string;
      attemptId: string;
      target: BrowserTarget;
      rect?: { x: number; y: number; width: number; height: number };
      fullPage: boolean;
      expectedUrl?: string | null;
    }
  ): Promise<
    | {
        ok: true;
        envelope: VerificationCaptureEnvelope;
        buffer: Buffer;
        receipt: VerificationCaptureReceipt;
        artifact: ArtifactRef | string | undefined;
      }
    | { ok: false; reason: string; code: string; quarantine?: TargetRecoveryReceipt }
  > {
    const { side, tabId, runId, attemptId, target, rect, fullPage, expectedUrl } = args;
    const observedUrl = await this.getLiveTabUrl(tabId);
    const redirectChain = this.getTabRedirectChain(tabId);
    const routeCheck = checkRouteIdentity(expectedUrl, observedUrl, redirectChain);
    if (!routeCheck.ok) {
      return {
        ok: false,
        code: routeCheck.status,
        reason: `Route identity assertion failed for ${side} tab '${tabId}': ${routeCheck.reason || routeCheck.status} (requested: ${routeCheck.requestedUrl || 'none'}, observed: ${routeCheck.observedUrl}, redirects: ${redirectChain.join(' -> ') || 'none'})`,
      };
    }
    const budget = txn.budget;
    const captureBound = () => Math.max(1, Math.min(budget.remainingMs, fullPage ? 60_000 : 55_000));
    let envelope: VerificationCaptureEnvelope | undefined;
    let failure: unknown;
    for (let attempt = 1; attempt <= 2 && !envelope; attempt++) {
      try {
        const bound = captureBound();
        const captured = await budget.run(
          `capture ${side} (${tabId})`,
          () =>
            this.host.captureVerificationScreenshot!(rect, tabId, txn.paneId, {
              format: 'png',
              fullPage,
              timeoutMs: bound,
            }),
          bound + 3_000
        );
        if (captured && captured.data && captured.data.length > 0) {
          envelope = captured;
          break;
        }
        failure = new CapabilityError('TARGET_STALE', `Empty verification capture payload on ${side} tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
      } catch (err) {
        failure = err;
      }
      if (isTargetDrainFailure(failure)) break;
      const code = (failure as { code?: string } | undefined)?.code;
      if (code !== 'CAPTURE_EMPTY_PAYLOAD' && code !== 'TARGET_STALE') break;
      if (attempt < 2) await budget.sleep(150, `capture retry (${side})`);
    }
    if (!envelope) {
      if (isTargetDrainFailure(failure)) {
        const reason = `Page.captureScreenshot did not settle within its bound on ${side} tab '${tabId}'`;
        const entry = this.quarantineTarget(txn, tabId, reason);
        // A fast recovery still yields a receipt on this result; a slow one
        // stays pending and the pair is released only by the receipt.
        const receipt = await this.awaitQuarantineReceipt(entry, Math.min(8_000, budget.cleanupBudgetMs));
        return { ok: false, code: 'TARGET_BUSY_DRAINING', reason, quarantine: receipt ?? entry.recovery };
      }
      throw failure instanceof Error
        ? failure
        : new CapabilityError('TARGET_STALE', `Failed to capture non-empty ${side} verification screenshot on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
    }
    envelope.expectedUrl = expectedUrl ?? null;
    envelope.expectationMarker = routeCheck.status === 'URL_EXPECTATION_MISSING' ? 'URL_EXPECTATION_MISSING' : undefined;
    envelope.missingExpectation = routeCheck.status === 'URL_EXPECTATION_MISSING' ? true : undefined;
    envelope.routeAssertion = routeCheck;
    const buffer = Buffer.from(envelope.data, 'base64');
    if (buffer.length === 0) {
      throw new CapabilityError('TARGET_STALE', `Failed to decode non-empty ${side} verification screenshot buffer on tab '${tabId}'`, staleDetails('tab-gone', { tabId }));
    }
    const receipt = verificationCaptureReceipt(envelope);
    let artifact: ArtifactRef | string | undefined;
    if (this.artifacts) {
      artifact = await budget.run(
        `stage ${side}`,
        () =>
          this.stageArtifact({
            kind: 'screenshot',
            mime: 'image/png',
            data: buffer,
            runId,
            attemptId,
            projectId: target.projectId,
            workspaceId: target.workspaceId,
            maxBytes: 8 * 1024 * 1024,
            leaseToken: txn.leaseToken,
            overflowMode: 'reject',
          }),
        STAGE_BOUND_MS
      );
    } else {
      artifact = limit(envelope.data, 8 * 1024 * 1024);
    }
    return { ok: true, envelope, buffer, receipt, artifact };
  }

  /**
   * Structural parity probe for one side, bounded by the remaining budget. The
   * bundle's viewport is the side's measured projection viewport; 0 marks a
   * viewport that was never measured, which is the honest reading for a probe
   * whose element rectangles do not depend on it.
   */
  private async resolveStructuralMetrics(
    txn: CompareTransaction,
    args: { tabId: string; params: VisualCompareParams; viewport: ProjectionViewport | null }
  ): Promise<VisualRegionBundle | undefined> {
    const { tabId, params, viewport } = args;
    if (typeof this.host.evalJs !== 'function') return undefined;
    try {
      const rootSel = params.selector || 'body';
      const hasTracked = Array.isArray(params.trackedSelectors);
      const trackedList = hasTracked
        ? params.trackedSelectors!.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined;
      const queryScript = buildStructuralQueryScript(rootSel, trackedList ?? [], PLATFORM_PREVIEW_CHROME);
      const raw = await txn.budget.run(
        `structural probe (${tabId})`,
        () => this.host.evalJs(queryScript, tabId, txn.paneId),
        EVAL_BOUND_MS
      );
      if (!Array.isArray(raw) || (raw.length === 0 && !(trackedList && trackedList.length > 0))) return undefined;
      return normalizeVisualRegions(
        raw as RawElementSensoryData[],
        { width: viewport ? viewport.width : 0, height: viewport ? viewport.height : 0 },
        1
      );
    } catch {
      return undefined;
    }
  }

  /**
   * One atomic capture attempt inside the pair transaction. Coherence gate
   * order per side: pre-inject identity (navigation span) -> reversible
   * normalization + settle -> openMutationWindow (strict DOM span) -> geometry,
   * masks, capture, stage -> post-capture check. DOM mutation in the strict span
   * returns {settle:false} (resample); navigation throws TARGET_STALE;
   * asymmetric normalization settles INCONCLUSIVE with no pixel diff.
   */
  private async executeVisualCompareAttempt(args: {
    target: BrowserTarget;
    runId: string;
    attemptId: string;
    params: VisualCompareParams;
    txn: CompareTransaction;
    requiredMasks: string[];
    optionalMasks: string[];
    attempt: number;
    maxAttempts: number;
    resampleCount: number;
  }): Promise<VisualCompareAttemptOutcome> {
    const { target, runId, attemptId, params, txn, requiredMasks, optionalMasks, attempt, maxAttempts, resampleCount } = args;
    const { tabId, compTabTarget, paneId: effectivePane } = txn;
    if (!txn.continuationValid) {
      throw new CapabilityError('TRANSACTION_CONFLICT', 'Visual compare transaction was torn down; stale continuations cannot dispatch further attempts');
    }
    // A resample re-captures the pair, so artifacts staged by the previous
    // attempt are superseded and must never be reported as this pair.
    txn.stagedTarget = undefined;
    txn.stagedBaseline = undefined;
    const settled = (body: Record<string, unknown>): VisualCompareAttemptOutcome => {
      // The hydration cascade's completion is evidence about the measured pair:
      // a truncated pass means content below the cutoff may not have loaded, so
      // the result must say so rather than read as a clean capture.
      if (txn.scrollCascade.size > 0 && body.scrollCascade === undefined) {
        body.scrollCascade = {
          target: txn.scrollCascade.get(tabId),
          comparison: compTabTarget ? txn.scrollCascade.get(compTabTarget) : undefined,
        };
      }
      return { settle: true, result: this.withStagedArtifacts(txn, body) };
    };

    const guard = new TwoSourceCoherenceGuard();
    const readIdentity = (t: string): CaptureIdentitySnapshot => ({
      browserEpoch: this.host.getBrowserEpoch ? this.host.getBrowserEpoch() : target.browserEpoch,
      documentGeneration: this.host.getDocumentGeneration ? this.host.getDocumentGeneration(t) : (target.documentGeneration || 1),
      mutationRevision: this.host.getMutationRevision ? this.host.getMutationRevision(t) : 1,
    });

    const targetNormalize: NormalizationReceipt = emptyNormalizationReceipt(Boolean(params.normalizeScroll));
    const compNormalize: NormalizationReceipt = emptyNormalizationReceipt(Boolean(params.normalizeScroll));
    const hasRequestedMasks = requiredMasks.length > 0 || optionalMasks.length > 0;
    let targetMasksResolved = !hasRequestedMasks;
    let compMasksResolved = !hasRequestedMasks;
    const currentMaskStatus = (): 'ok' | 'NOT_ATTEMPTED' => {
      if (!hasRequestedMasks) return 'ok';
      if (compTabTarget) return targetMasksResolved && compMasksResolved ? 'ok' : 'NOT_ATTEMPTED';
      return targetMasksResolved ? 'ok' : 'NOT_ATTEMPTED';
    };
    const scrolls = new Map<string, { x: number; y: number }>();
    let targetSettle: VisualSettleReceipt | undefined;
    let compSettle: VisualSettleReceipt | undefined;
    let targetCoh: CoherencePairCheck | undefined;
    let baselineCoh: CoherencePairCheck | null = null;
    let targetCapture: VerificationCaptureReceipt | undefined;
    let compCapture: VerificationCaptureReceipt | undefined;
    let captureStateCompatible = true;
    let targetMaskEntries: MaskResolutionEntry[] = [];
    let compMaskEntries: MaskResolutionEntry[] = [];

    const restoreScrolls = async (): Promise<void> => {
      for (const [scrollTabId, position] of Array.from(scrolls.entries())) {
        scrolls.delete(scrollTabId);
        await txn.budget.cleanup(
          `scroll restore (${scrollTabId})`,
          () =>
            this.host.evalJs(
              `window.scrollTo({ left: ${position.x}, top: ${position.y}, behavior: 'instant' })`,
              scrollTabId,
              txn.paneId
            ),
          EVAL_BOUND_MS
        );
      }
    };
    const restoreAllOwned = async (): Promise<{ ok: boolean; error?: string }> => {
      let ok = true;
      let error: string | undefined;
      const targetRestore = await this.restoreReversibleNormalization(txn, tabId);
      if (!targetRestore.ok) {
        ok = false;
        error = targetRestore.error;
      }
      if (compTabTarget) {
        const compRestore = await this.restoreReversibleNormalization(txn, compTabTarget);
        if (!compRestore.ok) {
          ok = false;
          error = error || compRestore.error;
        }
      }
      if (params.normalizeScroll) {
        if (targetNormalize.owned && !targetNormalize.restored) {
          await txn.budget.cleanup(
            `normalizeScroll restore (${tabId})`,
            async () => {
              const restored = await NormalizationTransaction.restore(this.host, tabId, txn.paneId, true);
              targetNormalize.restored = restored.ok;
              if (restored.error && !targetNormalize.restoreError) targetNormalize.restoreError = restored.error;
            },
            NORMALIZATION_RESTORE_BOUND_MS
          );
        }
        if (compTabTarget && compNormalize.owned && !compNormalize.restored) {
          await txn.budget.cleanup(
            `normalizeScroll restore (${compTabTarget})`,
            async () => {
              const restored = await NormalizationTransaction.restore(this.host, compTabTarget, txn.paneId, true);
              compNormalize.restored = restored.ok;
              if (restored.error && !compNormalize.restoreError) compNormalize.restoreError = restored.error;
            },
            NORMALIZATION_RESTORE_BOUND_MS
          );
        }
      }
      // Fail closed: an owned normalizeScroll style that is not verified as
      // restored is a leaked mutation, never a clean run.
      if (targetNormalize.owned && !targetNormalize.restored) {
        ok = false;
        error = error || targetNormalize.restoreError || `Owned normalizeScroll style on tab '${tabId}' could not be restored`;
      }
      if (compTabTarget && compNormalize.owned && !compNormalize.restored) {
        ok = false;
        error = error || compNormalize.restoreError || `Owned normalizeScroll style on tab '${compTabTarget}' could not be restored`;
      }
      await restoreScrolls();
      return { ok, error };
    };

    try {
      txn.budget.throwIfAborted('compare attempt');
      // Pre-inject identity BEFORE any normalization or tab switching: our own
      // style insertion legitimately moves mutationRevision, so the strict DOM
      // window opens after normalization instead.
      guard.recordPreInject('target', readIdentity(tabId));
      if (compTabTarget) guard.recordPreInject('baseline', readIdentity(compTabTarget));

      // ── Phase A: normalize + settle BOTH sides before any capture ──────────
      const targetPrep = await this.prepareCompareSide(txn, { tabId, params, normalizeReceipt: targetNormalize });
      if (!targetPrep.ok) {
        targetSettle = targetPrep.settle;
        const maskStatus = currentMaskStatus();
        const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: false });
        return settled({
          ok: false,
          status: 'INCONCLUSIVE',
          reason: targetPrep.reason,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
          maskResolution: { status: maskStatus, maskedAreaRatio: 0, optionalUnmatched: [] },
          settle: { target: targetSettle },
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: maskStatus,
            maskedAreaRatio: 0,
            settleComplete: false,
            metricSamples,
            notes: targetPrep.reason,
          }),
          metricSamples,
        });
      }
      targetSettle = targetPrep.settle;
      if (targetPrep.scroll) scrolls.set(tabId, targetPrep.scroll);
      if (compTabTarget) {
        const compPrep = await this.prepareCompareSide(txn, { tabId: compTabTarget, params, normalizeReceipt: compNormalize });
        if (!compPrep.ok) {
          compSettle = compPrep.settle;
          const maskStatus = currentMaskStatus();
          const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: false });
          return settled({
            ok: false,
            status: 'INCONCLUSIVE',
            reason: compPrep.reason,
            match: false,
            mismatchPercentage: null,
            totalPixels: 0,
            normalization: { target: targetNormalize, comparison: compNormalize },
            maskResolution: { status: maskStatus, maskedAreaRatio: 0, optionalUnmatched: [] },
            settle: { target: targetSettle, comparison: compSettle },
            receipt: createVisualEvidenceReceipt({
              match: false,
              mismatchPercentage: null,
              dimensionsMatch: false,
              captureStateCompatible: false,
              maskResolutionStatus: maskStatus,
              maskedAreaRatio: 0,
              settleComplete: false,
              metricSamples,
              notes: compPrep.reason,
            }),
            metricSamples,
          });
        }
        compSettle = compPrep.settle;
        if (compPrep.scroll) scrolls.set(compTabTarget, compPrep.scroll);
      }

      // ── Phase B: open the strict capture windows for BOTH sides ────────────
      guard.openMutationWindow('target', readIdentity(tabId));
      if (compTabTarget) guard.openMutationWindow('baseline', readIdentity(compTabTarget));

      // ── Phase C: geometry, masks, capture, stage — target side ─────────────
      const targetMetrics = targetPrep.metrics;
      const targetRect = await this.resolveSideRect(txn, tabId, params);
      if (requiredMasks.length > 0 || optionalMasks.length > 0) {
        targetMaskEntries = await txn.budget.run(
          `mask ledger (${tabId})`,
          () => MaskLedger.resolve(this.host, tabId, effectivePane, requiredMasks, optionalMasks),
          MASK_BOUND_MS
        );
      }
      targetMasksResolved = true;
      const expectedTargetUrl = params.expectedTargetUrl ?? params.expectedUrl ?? null;
      const expectedBaselineUrl = params.expectedBaselineUrl ?? null;
      const targetStaged = await this.captureStageSide(txn, {
        side: 'target',
        tabId,
        runId,
        attemptId,
        target,
        rect: targetRect,
        fullPage: Boolean(params.fullPage),
        expectedUrl: expectedTargetUrl,
      });
      if (!targetStaged.ok) {
        const maskStatus = currentMaskStatus();
        return settled({
          ok: false,
          status: 'INCONCLUSIVE',
          reason: targetStaged.reason,
          code: targetStaged.code,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
          maskResolution: { status: maskStatus, maskedAreaRatio: 0, optionalUnmatched: [] },
          settle: { target: targetSettle, comparison: compSettle },
          quarantine: targetStaged.quarantine,
          metricSamples: generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: true }),
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: maskStatus,
            maskedAreaRatio: 0,
            settleComplete: true,
            metricSamples: generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: true }),
            notes: targetStaged.reason,
          }),
        });
      }
      const curEnvelope = targetStaged.envelope;
      const curBuffer = targetStaged.buffer;
      targetCapture = targetStaged.receipt;
      txn.stagedTarget = targetStaged.artifact;
      const curArtifact = targetStaged.artifact;

      // ── Phase C: geometry, masks, capture, stage — comparison/baseline side ─
      let baselineBuffer: Buffer | null = null;
      let baselineArtifactRef = params.baselineRef || params.baselineScreenshotRef;
      let compMetrics: CssMetrics | null = null;
      let comparisonRect: { x: number; y: number; width: number; height: number } | undefined;
      if (compTabTarget) {
        compMetrics = (await this.readSideMetrics(txn, compTabTarget)) || compMetrics;
        comparisonRect = await this.resolveSideRect(txn, compTabTarget, params);
        if (requiredMasks.length > 0 || optionalMasks.length > 0) {
          compMaskEntries = await txn.budget.run(
            `mask ledger (${compTabTarget})`,
            () => MaskLedger.resolve(this.host, compTabTarget, effectivePane, requiredMasks, optionalMasks),
            MASK_BOUND_MS
          );
        }
        compMasksResolved = true;
        const compStaged = await this.captureStageSide(txn, {
          side: 'baseline',
          tabId: compTabTarget,
          runId,
          attemptId,
          target,
          rect: comparisonRect,
          fullPage: Boolean(params.fullPage),
          expectedUrl: expectedBaselineUrl,
        });
        if (!compStaged.ok) {
          const maskStatus = currentMaskStatus();
          return settled({
            ok: false,
            status: 'INCONCLUSIVE',
            reason: compStaged.reason,
            code: compStaged.code,
            match: false,
            mismatchPercentage: null,
            totalPixels: 0,
            normalization: { target: targetNormalize, comparison: compNormalize },
            maskResolution: { status: maskStatus, maskedAreaRatio: 0, optionalUnmatched: [] },
            settle: { target: targetSettle, comparison: compSettle },
            quarantine: compStaged.quarantine,
            metricSamples: generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: true }),
            receipt: createVisualEvidenceReceipt({
              match: false,
              mismatchPercentage: null,
              dimensionsMatch: false,
              captureStateCompatible: false,
              maskResolutionStatus: maskStatus,
              maskedAreaRatio: 0,
              settleComplete: true,
              metricSamples: generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: true }),
              notes: compStaged.reason,
            }),
          });
        }
        compCapture = compStaged.receipt;
        baselineBuffer = compStaged.buffer;
        txn.stagedBaseline = typeof compStaged.artifact === 'object' && compStaged.artifact && 'id' in compStaged.artifact
          ? (compStaged.artifact as ArtifactRef).id
          : typeof compStaged.artifact === 'string'
            ? compStaged.artifact
            : undefined;
        baselineArtifactRef = txn.stagedBaseline;
      }

      // ── Phase D: post-capture identity checks for BOTH sides ───────────────
      targetCoh = guard.check('target', readIdentity(tabId));
      if (compTabTarget) baselineCoh = guard.check('baseline', readIdentity(compTabTarget));
      if (targetCoh.identity !== 'COHERENT' || (baselineCoh && baselineCoh.identity !== 'COHERENT')) {
        throw new CapabilityError('TARGET_STALE', 'Browser or document identity changed during visual compare capture', staleDetails('dom-drift'));
      }
      if (targetCoh.mutation === 'RESAMPLE' || (baselineCoh && baselineCoh.mutation === 'RESAMPLE')) {
        const nextCount = resampleCount + 1;
        if (attempt < maxAttempts) {
          return { settle: false, resampleCount: nextCount };
        }
        // Name the side and the page mutations that kept the revision moving, so a caller can tell
        // a live widget (mask it) from a page that never settles, instead of a bare INCONCLUSIVE.
        const trippedSide: 'target' | 'baseline' = targetCoh.mutation === 'RESAMPLE' ? 'target' : 'baseline';
        const trippedCheck: CoherencePairCheck = trippedSide === 'target' ? targetCoh : (baselineCoh as CoherencePairCheck);
        const trippedTab = trippedSide === 'target' ? tabId : (compTabTarget as string);
        let trippedSamples: string[] = [];
        try {
          const read = this.host.getMutationSamples?.(trippedTab);
          if (Array.isArray(read)) trippedSamples = read.filter((s): s is string => typeof s === 'string').slice(-8);
        } catch {
          trippedSamples = [];
        }
        const trip = {
          side: trippedSide,
          revisionBefore: trippedCheck.postInject.mutationRevision,
          revisionAfter: trippedCheck.afterCapture.mutationRevision,
          samples: trippedSamples,
        };
        return settled({
          ok: false,
          status: 'INCONCLUSIVE',
          reason: `Capture transaction was never coherent across ${maxAttempts} attempts (resampleCount: ${nextCount})`,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
          maskResolution: { status: 'RESAMPLE_EXHAUSTED', maskedAreaRatio: 0, optionalUnmatched: [] },
          coherence: {
            identityCoherent: true,
            captureStateCompatible: false,
            resampleCount: nextCount,
            trip,
            target: coherencePairReceipt(targetCoh),
            baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
          },
          metricSamples: generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: 'RESAMPLE_EXHAUSTED', settleComplete: true }),
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: 'RESAMPLE_EXHAUSTED',
            maskedAreaRatio: 0,
            settleComplete: true,
            metricSamples: generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: 'RESAMPLE_EXHAUSTED', settleComplete: true }),
            notes: `Capture transaction was never coherent across ${maxAttempts} attempts (resampleCount: ${nextCount})`,
          }),
        });
      }
      // Asymmetric normalization cancels the pixel diff — never a numeric
      // verdict over differently normalized (incomparable) layouts.
      if (params.normalizeScroll && compTabTarget && !TwoSourceCoherenceGuard.normalizationSymmetric(targetNormalize, compNormalize)) {
        const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: 'NORMALIZATION_ASYMMETRIC', settleComplete: true });
        return settled({
          ok: false,
          status: 'INCONCLUSIVE',
          reason: `Normalization is asymmetric across the pair (target owned=${targetNormalize.owned} injectError=${targetNormalize.injectError || 'none'}; comparison owned=${compNormalize.owned} injectError=${compNormalize.injectError || 'none'}) — pixel diff cancelled`,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize, comparison: compNormalize },
          maskResolution: { status: 'NORMALIZATION_ASYMMETRIC', maskedAreaRatio: 0, optionalUnmatched: [] },
          coherence: {
            identityCoherent: targetCoh.identity === 'COHERENT' && (!baselineCoh || baselineCoh.identity === 'COHERENT'),
            captureStateCompatible: false,
            resampleCount,
            normalizationSymmetric: false,
            target: coherencePairReceipt(targetCoh),
            baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
          },
          metricSamples,
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: 'NORMALIZATION_ASYMMETRIC',
            maskedAreaRatio: 0,
            settleComplete: true,
            metricSamples,
            notes: 'Normalization is asymmetric across the pair — pixel diff cancelled',
          }),
        });
      }

      // ── Phase E: resolve the authoritative baseline buffer ─────────────────
      if (params.baselineRef) {
        if (!target.workspaceId) {
          throw new CapabilityError('WORKSPACE_UNBOUND', 'Explicit workspace context required to resolve baseline');
        }
        const { ref: baseRef, data: baseBytes } = this.baselineAuthority.resolve(params.baselineRef, {
          workspaceId: target.workspaceId,
          projectId: target.projectId,
        });
        const compat = this.baselineAuthority.verifyCaptureCompatibility(baseRef, targetCapture!);
        if (!compat.compatible) {
          if (compat.reason?.includes('Capture backend switched')) {
            throw new CapabilityError('CAPTURE_BACKEND_SWITCH', compat.reason);
          }
          captureStateCompatible = false;
          const maskStatus = currentMaskStatus();
          const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: maskStatus, settleComplete: true });
          return settled({
            ok: false,
            status: 'INCONCLUSIVE',
            reason: `Promoted baseline capture state mismatch: ${compat.reason}`,
            match: false,
            mismatchPercentage: null,
            totalPixels: 0,
            normalization: { target: targetNormalize },
            maskResolution: { status: maskStatus, maskedAreaRatio: 0, optionalUnmatched: [] },
            coherence: {
              identityCoherent: targetCoh.identity === 'COHERENT',
              captureStateCompatible: false,
              resampleCount,
              target: coherencePairReceipt(targetCoh),
            },
            captureStateCompatible: false,
            captureReceipts: {
              target: targetCapture!,
              baseline: baselineCaptureReceipt(baseRef.captureStateMini, baseRef.promotedAt, baseBytes),
            },
            receipt: createVisualEvidenceReceipt({
              match: false,
              mismatchPercentage: null,
              dimensionsMatch: false,
              captureStateCompatible: false,
              maskResolutionStatus: maskStatus,
              maskedAreaRatio: 0,
              settleComplete: true,
              metricSamples,
              notes: `Promoted baseline capture state mismatch: ${compat.reason}`,
            }),
            metricSamples,
          });
        }
        baselineBuffer = baseBytes;
        baselineArtifactRef = baseRef.id;
        txn.stagedBaseline = baseRef.id;
        compCapture = baselineCaptureReceipt(baseRef.captureStateMini, baseRef.promotedAt, baseBytes);
      } else if (params.baselineScreenshotRef) {
        // baselineScreenshotRef points at a raw staged artifact: it carries no
        // verification receipt, so the compare stays INCONCLUSIVE forever. The
        // certified path is promote_baseline (capture + promote in one call),
        // which mints a vbase_* ref the baselineRef param resolves.
        captureStateCompatible = false;
        const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: 'ok', settleComplete: true });
        return settled({
          ok: false,
          status: 'INCONCLUSIVE',
          reason: `Stored baseline comparison against '${params.baselineScreenshotRef}' is inconclusive: a staged screenshot artifact carries no baseline verification receipt. Remedy: call anti.visual.promote_baseline on the baseline tab (it captures, stages, and certifies in one call), then pass the returned 'vbase_…' ref as baselineRef to anti.visual.compare`,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize },
          maskResolution: { status: 'ok', maskedAreaRatio: 0, optionalUnmatched: [] },
          coherence: {
            identityCoherent: targetCoh.identity === 'COHERENT',
            captureStateCompatible: false,
            resampleCount,
            target: coherencePairReceipt(targetCoh),
          },
          captureStateCompatible: false,
          captureReceipts: { target: targetCapture! },
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: 'ok',
            maskedAreaRatio: 0,
            settleComplete: true,
            metricSamples,
            notes: `Stored baseline comparison against '${params.baselineScreenshotRef}' is inconclusive: a staged screenshot artifact carries no baseline verification receipt. Remedy: call anti.visual.promote_baseline on the baseline tab, then pass the returned 'vbase_…' ref as baselineRef`,
          }),
          metricSamples,
        });
      }

      if (!baselineBuffer) {
        throw new CapabilityError('INVALID_ARGUMENT', 'Failed to acquire baseline image buffer for comparison');
      }
      // Capture State Compatibility & Backend Switch Guard
      if (compCapture && compTabTarget) {
        if (curEnvelope.backend !== compCapture.backend) {
          throw new CapabilityError('CAPTURE_BACKEND_SWITCH', `Capture backend switched between target ('${curEnvelope.backend}') and baseline ('${compCapture.backend}')`);
        }
        const compat = checkCaptureStateCompatibility(targetCapture!, compCapture);
        if (!compat.compatible) {
          captureStateCompatible = false;
          const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: 'ok', settleComplete: true });
          return settled({
            ok: false,
            status: 'INCONCLUSIVE',
            reason: `Capture state mismatch: ${compat.reason}`,
            match: false,
            mismatchPercentage: null,
            totalPixels: 0,
            normalization: { target: targetNormalize, comparison: compNormalize },
            maskResolution: { status: 'ok', maskedAreaRatio: 0, optionalUnmatched: [] },
            coherence: {
              identityCoherent: targetCoh.identity === 'COHERENT' && (!baselineCoh || baselineCoh.identity === 'COHERENT'),
              captureStateCompatible: false,
              resampleCount,
              target: coherencePairReceipt(targetCoh),
              baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
            },
            captureStateCompatible: false,
            captureReceipts: { target: targetCapture!, baseline: compCapture },
            receipt: createVisualEvidenceReceipt({
              match: false,
              mismatchPercentage: null,
              dimensionsMatch: false,
              captureStateCompatible: false,
              maskResolutionStatus: 'ok',
              maskedAreaRatio: 0,
              settleComplete: true,
              metricSamples,
              notes: `Capture state mismatch: ${compat.reason}`,
            }),
            metricSamples,
          });
        }
      }

      // ── Phase F: restore every owned mutation BEFORE any verdict ───────────
      const restoreOutcome = await restoreAllOwned();
      if (!restoreOutcome.ok) {
        const metricSamples = generateVisualMetricSamples({ captureStateCompatible: false, maskResolutionStatus: 'NORMALIZATION_RESTORE_FAILED', settleComplete: true });
        return settled({
          ok: false,
          status: 'NORMALIZATION_RESTORE_FAILED',
          reason: `Owned style restore could not be verified (target: ${targetNormalize.restoreError || restoreOutcome.error || 'unknown'}, comparison: ${compNormalize.restoreError || 'n/a'})`,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
          maskResolution: { status: 'NORMALIZATION_RESTORE_FAILED', maskedAreaRatio: 0, optionalUnmatched: [] },
          captureStateCompatible: Boolean(captureStateCompatible),
          captureReceipts: targetCapture ? { target: targetCapture, baseline: compCapture } : undefined,
          coherence: {
            identityCoherent: targetCoh.identity === 'COHERENT' && (!baselineCoh || baselineCoh.identity === 'COHERENT'),
            captureStateCompatible: true,
            resampleCount,
            target: coherencePairReceipt(targetCoh),
            baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
          },
          metricSamples,
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: 'NORMALIZATION_RESTORE_FAILED',
            maskedAreaRatio: 0,
            settleComplete: true,
            metricSamples,
            notes: 'Owned reversible normalization could not be restored',
          }),
        });
      }

      // ── Phase G: structural + pixel comparison of the EXACT staged buffers ─
      const getPngDims = (buf: Buffer): { width: number; height: number } | null => {
        if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
          return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
        }
        return null;
      };
      const curDims = getPngDims(curBuffer);
      const baseDims = getPngDims(baselineBuffer);
      if (curDims && baseDims && baseDims.height > 0) {
        const heightDelta = Math.abs(curDims.height - baseDims.height) / baseDims.height;
        const effectiveHeightTolerance = typeof params.heightTolerance === 'number' && Number.isFinite(params.heightTolerance)
          ? Math.max(0.01, Math.min(1.0, params.heightTolerance))
          : 0.10;
        const allowHeightDrift = Boolean(params.allowHeightDrift);
        if (!allowHeightDrift && heightDelta > effectiveHeightTolerance) {
          const metricSamples = generateVisualMetricSamples({
            diffResult: { match: false, mismatchPercentage: null, dimensionsMatch: false },
            captureStateCompatible: Boolean(captureStateCompatible),
            maskResolutionStatus: 'ok',
            settleComplete: true,
            structural: { geometryWithinTolerance: false, deltaGeometry: Math.abs(curDims.height - baseDims.height) },
          });
          return settled({
            match: false,
            mismatchPercentage: null,
            verdict: 'STRUCTURAL_TRUNCATION_DETECTED',
            reason: `Structural height mismatch exceeds ${(effectiveHeightTolerance * 100).toFixed(0)}% tolerance (current: ${curDims.height}px, baseline: ${baseDims.height}px, delta: ${(heightDelta * 100).toFixed(1)}%). Potential DOM truncation or viewport-only capture detected. Pass allowHeightDrift: true or adjust heightTolerance to compare pages with differing article/product content counts.`,
            dimensions: {
              visual: { verdict: 'FAIL', mismatchPercentage: null, heightRatio: curDims.height / baseDims.height },
              layout: { verdict: 'FAIL', currentHeight: curDims.height, baselineHeight: baseDims.height, deltaPx: Math.abs(curDims.height - baseDims.height) },
            },
            normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
            captureStateCompatible: Boolean(captureStateCompatible),
            captureReceipts: targetCapture ? { target: targetCapture, baseline: compCapture } : undefined,
            coherence: {
              identityCoherent: targetCoh.identity === 'COHERENT' && (!baselineCoh || baselineCoh.identity === 'COHERENT'),
              captureStateCompatible: Boolean(captureStateCompatible),
              resampleCount,
              target: coherencePairReceipt(targetCoh),
              baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
            },
            receipt: createVisualEvidenceReceipt({
              match: false,
              mismatchPercentage: null,
              dimensionsMatch: false,
              captureStateCompatible: Boolean(captureStateCompatible),
              maskResolutionStatus: 'ok',
              maskedAreaRatio: 0,
              settleComplete: true,
              metricSamples,
              notes: `Structural height mismatch exceeds tolerance (current: ${curDims.height}px, baseline: ${baseDims.height}px, delta: ${(heightDelta * 100).toFixed(1)}%)`,
            }),
            metricSamples,
          });
        }
      }

      // Per-side measured spaces (captured-CSS-width denominator, per-axis scale).
      // This pair already passed the capture-state gate above, so a side that lacks
      // its own viewport reading may take the peer's verified-equal one; a side with
      // no reading at all yields no denominator, and the mask ledger fails its masks
      // closed (MASK_RESOLUTION_FAILED) instead of placing them in an invented space.
      const targetProjection = resolveProjectionViewport({
        metrics: targetMetrics,
        envelopeViewport: curEnvelope.cssViewport,
        peerViewport: compCapture?.cssViewport,
      });
      const compProjection = compTabTarget
        ? resolveProjectionViewport({
            metrics: compMetrics,
            envelopeViewport: compCapture?.cssViewport,
            peerViewport: curEnvelope.cssViewport,
          })
        : null;
      const targetSpace = curDims
        ? visualCaptureSpaceFromMeasured({
            pngWidth: curDims.width,
            pngHeight: curDims.height,
            cssViewportWidth: targetProjection ? targetProjection.width : 0,
            cssViewportHeight: targetProjection ? targetProjection.height : 0,
            cssDocumentHeight: targetProjection ? targetProjection.documentHeight : 0,
            scrollX: targetMetrics?.sx || 0,
            scrollY: targetMetrics?.sy || 0,
            fullPage: Boolean(params.fullPage),
            crop: Boolean(params.fullPage) ? undefined : targetRect,
          })
        : null;
      const targetMask = targetMaskEntries.length > 0
        ? materializeRasterMasks(targetMaskEntries, targetSpace, curDims ? curDims.width : 0, curDims ? curDims.height : 0)
        : emptyMaskLedgerResult();
      let compMask = emptyMaskLedgerResult();
      if (compTabTarget) {
        const compSpace = baseDims
          ? visualCaptureSpaceFromMeasured({
              pngWidth: baseDims.width,
              pngHeight: baseDims.height,
              cssViewportWidth: compProjection ? compProjection.width : 0,
              cssViewportHeight: compProjection ? compProjection.height : 0,
              cssDocumentHeight: compProjection ? compProjection.documentHeight : 0,
              scrollX: compMetrics?.sx || 0,
              scrollY: compMetrics?.sy || 0,
              fullPage: Boolean(params.fullPage),
              crop: Boolean(params.fullPage) ? undefined : comparisonRect,
            })
          : null;
        compMask = compMaskEntries.length > 0
          ? materializeRasterMasks(compMaskEntries, compSpace, baseDims ? baseDims.width : 0, baseDims ? baseDims.height : 0)
          : emptyMaskLedgerResult();
      }
      const maskBoxes = [...targetMask.maskBoxes, ...compMask.maskBoxes];
      const maskedAreaRatio = Math.max(targetMask.maskedAreaRatio, compMask.maskedAreaRatio);

      const tolerance = typeof params.tolerance === 'number' ? params.tolerance : 5.0;
      const diffResult = computePixelDiff(curBuffer, baselineBuffer, tolerance, maskBoxes);

      let structuralMetrics: VisualStructuralMetrics | undefined = undefined;
      const targetRegions = await this.resolveStructuralMetrics(txn, { tabId, params, viewport: targetProjection });
      if (targetRegions && compTabTarget) {
        const compRegions = await this.resolveStructuralMetrics(txn, { tabId: compTabTarget, params, viewport: compProjection });
        if (compRegions) {
          const hasTracked = Array.isArray(params.trackedSelectors);
          const trackedList = hasTracked
            ? params.trackedSelectors!.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            : undefined;
          const isMobileOrTablet = (compMetrics?.vw ?? targetMetrics?.vw ?? 1440) <= 1024;
          const effectiveMaxTolY = typeof params.maxGeometryDeltaYPx === 'number'
            ? params.maxGeometryDeltaYPx
            : typeof params.maxGeometryDeltaPx === 'number'
            ? params.maxGeometryDeltaPx
            : (isMobileOrTablet && diffResult.match ? 16 : undefined);
          const effectiveMaxTolX = typeof params.maxGeometryDeltaXPx === 'number'
            ? params.maxGeometryDeltaXPx
            : typeof params.maxGeometryDeltaPx === 'number'
            ? params.maxGeometryDeltaPx
            : undefined;
          const structRes = computeStructuralMetrics(targetRegions, compRegions, {
            trackedSelectors: trackedList,
            maxGeometryDeltaPx: params.maxGeometryDeltaPx,
            maxGeometryDeltaXPx: effectiveMaxTolX,
            maxGeometryDeltaYPx: effectiveMaxTolY,
          });
          structuralMetrics = {
            geometryWithinTolerance: structRes.geometryWithinTolerance,
            deltaGeometry: structRes.deltaGeometry,
            cardinalityMatch: structRes.cardinalityMatch,
            deltaCardinality: structRes.deltaCardinality,
            groups: structRes.groups,
          };
        }
      }
      const metricSamples = generateVisualMetricSamples({
        diffResult,
        captureStateCompatible: Boolean(captureStateCompatible),
        maskResolutionStatus: 'ok',
        settleComplete: Boolean(targetSettle?.settleComplete && (!compSettle || compSettle.settleComplete)),
        structural: structuralMetrics,
      });

      // Structural primacy: a cardinality/grid/geometry mismatch is authoritative
      // and cannot be masked away or hidden behind a low pixel diff.
      const structuralParityFailed = Boolean(
        structuralMetrics &&
          (structuralMetrics.cardinalityMatch === false || structuralMetrics.geometryWithinTolerance === false)
      );
      const structuralReason = structuralParityFailed && structuralMetrics
        ? `Structural parity mismatch (cardinalityMatch=${structuralMetrics.cardinalityMatch}, deltaCardinality=${structuralMetrics.deltaCardinality ?? 'n/a'}, geometryWithinTolerance=${structuralMetrics.geometryWithinTolerance}, deltaGeometry=${structuralMetrics.deltaGeometry ?? 'n/a'}px) — structural mismatch cannot pass through masks or a low pixel diff`
        : undefined;
      const verdictMatch = diffResult.match && !structuralParityFailed;
      const verdictNotes = structuralParityFailed
        ? structuralReason!
        : diffResult.match
          ? 'Visual comparison passed within tolerance'
          : `Visual discrepancies detected (${diffResult.mismatchPercentage}% mismatch exceeds ${tolerance}% tolerance)`;

      const missingTargetExpectation = targetCapture?.expectationMarker === 'URL_EXPECTATION_MISSING';
      const missingCompExpectation = compCapture?.expectationMarker === 'URL_EXPECTATION_MISSING';
      const hasMissingExpectation = missingTargetExpectation || missingCompExpectation;

      if (hasMissingExpectation) {
        // Fail-closed refusal. The route gate is a guard, so refusing here is correct — but the
        // refusal must be self-describing, because a caller that omits the expectation receives a
        // byte-identical INCONCLUSIVE on every retry and has no way to learn what is missing. The
        // gate therefore names the unasserted side(s) and the exact parameters that release it.
        const missingSides = [
          missingTargetExpectation ? 'target' : null,
          missingCompExpectation ? 'baseline' : null,
        ].filter((side): side is string => side !== null);
        const missingSideList = missingSides.join(' and ');
        const missingParams = [
          missingTargetExpectation ? 'expectedTargetUrl (or expectedUrl) for the target side' : null,
          missingCompExpectation ? 'expectedBaselineUrl for the baseline side' : null,
        ].filter((entry): entry is string => entry !== null);
        const expectationRemedy =
          `Missing expectation for the ${missingSideList} side(s); declare ${missingParams.join(' and ')}. ` +
          'Declaring the expected route is the only remedy: this refusal is fail-closed by design and ' +
          'repeats unchanged on retry, so no amount of re-running the compare can publish a verdict.';
        return settled({
          ok: false,
          status: 'INCONCLUSIVE',
          code: 'URL_EXPECTATION_MISSING',
          reason: `Cannot publish verdict: capture identity was not asserted against an expected route (URL_EXPECTATION_MISSING). ${expectationRemedy}`,
          match: false,
          mismatchPercentage: null,
          totalPixels: diffResult.totalPixels,
          dimensionsMatch: diffResult.dimensionsMatch,
          normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
          maskResolution: {
            status: 'ok',
            maskedAreaRatio,
            target: { maskedAreaRatio: targetMask.maskedAreaRatio },
            baseline: compTabTarget ? { maskedAreaRatio: compMask.maskedAreaRatio } : undefined,
          },
          captureStateCompatible: false,
          captureReceipts: targetCapture ? { target: targetCapture, baseline: compCapture } : undefined,
          routeAssertions: {
            target: targetCapture?.routeAssertion,
            baseline: compCapture?.routeAssertion,
          },
          settle: targetSettle ? { target: targetSettle, comparison: compSettle } : undefined,
          notes: `URL_EXPECTATION_MISSING: expected route not declared for the ${missingSideList} side(s); verdict withheld by design — declare ${missingParams.join(' and ')}`,
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: diffResult.dimensionsMatch,
            captureStateCompatible: false,
            maskResolutionStatus: 'ok',
            maskedAreaRatio,
            settleComplete: Boolean(targetSettle?.settleComplete && (!compSettle || compSettle.settleComplete)),
            metricSamples,
            expectationMarker: 'URL_EXPECTATION_MISSING',
            missingExpectation: true,
            notes: `URL_EXPECTATION_MISSING: expected route not declared for the ${missingSideList} side(s); verdict withheld by design — declare ${missingParams.join(' and ')}`,
          }),
          metricSamples,
        });
      }

      // A FAIL verdict publishes where the pixels differed: the measured
      // overlay PNG is staged through the same sink and budget rules as the
      // pair captures, and the receipt names the artifact it lands under. A
      // staging failure never revokes the verdict — the diff counts above are
      // already the measured evidence.
      let diffArtifactId: string | undefined;
      if (!verdictMatch && diffResult.diffPixels > 0 && diffResult.diffOverlayPng && this.artifacts) {
        try {
          const diffRef = await this.stageArtifact({
            kind: 'screenshot',
            mime: 'image/png',
            data: diffResult.diffOverlayPng,
            runId,
            attemptId,
            projectId: target.projectId,
            workspaceId: target.workspaceId,
            maxBytes: 32 * 1024 * 1024,
            leaseToken: typeof params.leaseToken === 'string' ? params.leaseToken : undefined,
          });
          diffArtifactId = diffRef.id;
        } catch {
          diffArtifactId = undefined;
        }
      }
      const verdictReceipt = createVisualEvidenceReceipt({
        match: verdictMatch,
        mismatchPercentage: diffResult.mismatchPercentage,
        dimensionsMatch: diffResult.dimensionsMatch,
        captureStateCompatible: Boolean(captureStateCompatible),
        maskResolutionStatus: 'ok',
        maskedAreaRatio,
        settleComplete: Boolean(targetSettle?.settleComplete && (!compSettle || compSettle.settleComplete)),
        metricSamples,
        routeAssertion: targetCapture?.routeAssertion,
        notes: verdictNotes,
      });

      return settled({
        ok: verdictMatch,
        status: verdictMatch ? 'PASS' : 'FAIL',
        ...(verdictMatch ? {} : { reason: verdictNotes }),
        match: verdictMatch,
        mismatchPercentage: diffResult.mismatchPercentage,
        // The raw differing-pixel count is part of the published compare evidence: the report layer
        // cross-checks mismatchPercentage against diffPixels/totalPixels, and the canary evidence
        // writer records it per section. It is emitted only on a verdict-bearing result, never on a
        // settled non-verdict (INCONCLUSIVE), where no diff may be read as evidence.
        diffPixels: diffResult.diffPixels,
        totalPixels: diffResult.totalPixels,
        dimensionsMatch: diffResult.dimensionsMatch,
        normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
        maskResolution: {
          status: 'ok',
          maskedAreaRatio,
          optionalUnmatched: [...targetMask.optionalUnmatched, ...compMask.optionalUnmatched],
          target: {
            entries: targetMask.entries.map(maskEntryReceipt),
            maskedAreaRatio: targetMask.maskedAreaRatio,
          },
          baseline: compTabTarget
            ? {
                entries: compMask.entries.map(maskEntryReceipt),
                maskedAreaRatio: compMask.maskedAreaRatio,
              }
            : undefined,
        },
        captureStateCompatible: true,
        captureReceipts: targetCapture ? { target: targetCapture, baseline: compCapture } : undefined,
        routeAssertions: {
          target: targetCapture?.routeAssertion,
          baseline: compCapture?.routeAssertion,
        },
        coherence: {
          identityCoherent: true,
          captureStateCompatible: true,
          resampleCount,
          target: coherencePairReceipt(targetCoh),
          baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
        },
        settle: targetSettle ? { target: targetSettle, comparison: compSettle } : undefined,
        structural: structuralMetrics,
        notes: verdictNotes,
        ...(diffArtifactId !== undefined ? { diffArtifactId } : {}),
        receipt: diffArtifactId !== undefined
          ? { ...verdictReceipt, diffArtifactId }
          : verdictReceipt,
        metricSamples,
      });
    } catch (err: unknown) {
      if (err instanceof MaskResolutionError) {
        const metricSamples = generateVisualMetricSamples({
          captureStateCompatible: false,
          maskResolutionStatus: err.status,
          settleComplete: true,
        });
        return settled({
          ok: false,
          status: err.status,
          reason: err.message,
          match: false,
          mismatchPercentage: null,
          totalPixels: 0,
          normalization: { target: targetNormalize, comparison: compTabTarget ? compNormalize : undefined },
          maskResolution: { status: err.status, reason: err.message, maskedAreaRatio: err.maskedAreaRatio, entries: err.entries.map(maskEntryReceipt) },
          captureStateCompatible: Boolean(captureStateCompatible),
          captureReceipts: targetCapture ? { target: targetCapture, baseline: compCapture } : undefined,
          coherence: {
            identityCoherent: targetCoh ? targetCoh.identity === 'COHERENT' && (!baselineCoh || baselineCoh.identity === 'COHERENT') : false,
            captureStateCompatible: false,
            resampleCount,
            target: targetCoh ? coherencePairReceipt(targetCoh) : undefined,
            baseline: baselineCoh ? coherencePairReceipt(baselineCoh) : undefined,
          },
          receipt: createVisualEvidenceReceipt({
            match: false,
            mismatchPercentage: null,
            dimensionsMatch: false,
            captureStateCompatible: false,
            maskResolutionStatus: err.status,
            maskedAreaRatio: err.maskedAreaRatio,
            settleComplete: true,
            metricSamples,
            notes: err.message,
          }),
          metricSamples,
        });
      }
      if (err instanceof CapabilityError) {
        const maskStatus = currentMaskStatus();
        const metricSamples = generateVisualMetricSamples({
          captureStateCompatible: false,
          maskResolutionStatus: maskStatus,
          settleComplete: err.code !== 'RESOURCE_FAILURE',
        });
        const receipt = createVisualEvidenceReceipt({
          match: false,
          mismatchPercentage: null,
          dimensionsMatch: false,
          captureStateCompatible: false,
          maskResolutionStatus: maskStatus,
          maskedAreaRatio: 0,
          settleComplete: err.code !== 'RESOURCE_FAILURE',
          metricSamples,
          notes: err.message,
        });
        const enriched: { metricSamples?: unknown; receipt?: unknown; details?: Record<string, unknown> } = err;
        enriched.metricSamples = metricSamples;
        enriched.receipt = receipt;
        enriched.details = enriched.details
          ? { ...enriched.details, metricSamples, receipt }
          : { metricSamples, receipt };
      }
      throw err;
    } finally {
      // Restoration also runs when the attempt throws or resamples; the receipt
      // flags and consumed txn entries make every call idempotent, and only
      // resources acquired by this invocation token are touched.
      await restoreAllOwned();
    }
  }

  async freezeMedia(
    target: BrowserTarget,
    params: { freeze?: boolean; normalizeSliders?: boolean; tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<MediaFreezeReceipt & { tabId: string }> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';
    const freeze = params.freeze !== false;
    await this.assertRenderSurface(tabId, effectivePane, 'anti.media.freeze');
    return this.passivePool.execute(tabId, async () => {
      const normalizeSliders = Boolean(params.normalizeSliders);
      const script = injectedScriptStore.getScript('media.freeze', { freeze, normalizeSliders });
      const res = (await this.host.evalJs(script, tabId, effectivePane)) as Partial<MediaFreezeReceipt> | undefined;
      if (!res || typeof res !== 'object') {
        throw new CapabilityError('TARGET_STALE', `Failed to execute freezeMedia on tab ${tabId}`, staleDetails('tab-gone', { tabId }));
      }
      // The classification is what the capture receipt reports as frozen, so the
      // fields are normalized here rather than trusted: an older injected script
      // that predates the census still yields a truthful (zeroed) receipt instead
      // of an absent one.
      const rawCounts: Partial<MediaFreezeReceipt['counts']> = res.counts ?? {};
      return {
        frozen: Boolean(res.frozen),
        mediaCount: Number(res.mediaCount || 0),
        counts: {
          media: Number(rawCounts.media || 0),
          css: Number(rawCounts.css || 0),
          waapi: Number(rawCounts.waapi || 0),
          smil: Number(rawCounts.smil || 0),
        },
        classes: Array.isArray(res.classes) ? res.classes.filter((cls): cls is string => typeof cls === 'string') : [],
        animations: Array.isArray(res.animations)
          ? res.animations.filter((a): a is { class: string; target: string } => Boolean(a && typeof a === 'object' && typeof (a as { class?: unknown }).class === 'string'))
          : [],
        pausedHandles: Number(res.pausedHandles || 0),
        restoredHandles: Number(res.restoredHandles || 0),
        tabId,
      };
    });
  }
  /**
   * Contrast (WCAG AA), mobile tap-target and floating-widget measurements for the live page, plus
   * the image-frame scan (crop, distortion, low resolution against box x devicePixelRatio) in
   * `imageFrame`. Read-only toward the document: the scan scrolls to the page end for the
   * floating-widget pass and restores the original scroll position before it returns.
   */
  async visualQuality(
    target: BrowserTarget,
    params: { tabId?: string; paneId?: 'desktop' | 'mobile'; mobile?: boolean; skipPageEnd?: boolean; scopeSelector?: string; timedWidgetWaitMs?: number; allowDegradedSurface?: boolean } = {}
  ): Promise<VisualQualityScanResult & { imageFrame: ImageFrameScanResult }> {
    const tabId = this.resolveTargetTab(target, params.tabId);
    const effectivePane = params.paneId || 'desktop';
    // Same gate as page_inventory: an unrendered surface reads every rect as 0, which would
    // look like a clean page.
    await this.assertRenderSurface(tabId, effectivePane, 'anti.qa.visual_quality', params.allowDegradedSurface === true);
    const scanOptions = {
      thresholds: DEFAULT_QA_THRESHOLDS,
      mobile: params.mobile,
      skipPageEnd: params.skipPageEnd,
      scopeSelector: params.scopeSelector,
      timedWidgetWaitMs: params.timedWidgetWaitMs,
    };
    let script: string;
    try {
      script = VisualQualityScanner.getBrowserScanScript(scanOptions);
    } catch (error) {
      throw new CapabilityError('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error));
    }
    const timeoutMs = visualQualityEvalTimeoutMs(scanOptions);
    const frameScript = ImageFrameScanner.getBrowserScanScript({ scopeSelector: params.scopeSelector });
    return this.passivePool.execute(tabId, async () => {
      const quality = VisualQualityScanner.normalize(await this.host.evalJs(script, tabId, effectivePane, false, timeoutMs));
      let imageFrame: ImageFrameScanResult;
      try {
        imageFrame = ImageFrameScanner.normalize(await this.host.evalJs(frameScript, tabId, effectivePane, false));
      } catch (error) {
        imageFrame = ImageFrameScanner.normalize({ error: `IMAGE_FRAME_EVAL_FAILED: ${error instanceof Error ? error.message : String(error)}` });
      }
      return { ...quality, imageFrame };
    });
  }

  /**
   * Drive overlays (drawers, modals, dropdowns, mega menus) through open/measure/close with
   * trusted input. Every input goes through `sequence` (CDP-dispatched, actionability-checked,
   * viewport-gated per action); measurements are passive page evaluations.
   */
  async stateMatrix(
    target: BrowserTarget,
    params: StateMatrixOptions & { tabId?: string; paneId?: 'desktop' | 'mobile' } = {},
    signal?: AbortSignal
  ): Promise<StateMatrixResult> {
    if (!this.host.executeActionSequence) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'executeActionSequence is not supported by host');
    const tabId = this.resolveTargetTab(target, params.tabId, 'write', params as Record<string, unknown>);
    const paneId = params.paneId || 'desktop';
    await this.assertRenderSurface(tabId, paneId, 'anti.qa.state_matrix', false);
    const act = async (action: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = (await this.sequence({ actions: [action], tabId, paneId, stopOnError: true }, target, signal)) as
          { success?: boolean; error?: string; results?: Array<{ success?: boolean; error?: string }> } | undefined;
        const step = res?.results?.[0];
        const ok = Boolean(res?.success) && step?.success !== false;
        return ok ? { ok } : { ok, error: step?.error || res?.error || 'action failed' };
      } catch (err) {
        if (signal?.aborted) throw err;
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };
    const run = () => runStateMatrix({
      evalJs: (script) => this.host.evalJs(script, tabId, paneId),
      click: (selector) => act({ type: 'click', selector }),
      clickAt: (x, y) => act({ type: 'click', x, y }),
      hover: (selector) => act({ type: 'hover', selector }),
      hoverAt: (x, y) => act({ type: 'hover', x, y }),
      pressKey: (key) => act({ type: 'pressKey', key }),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      cache: this.stateMatrixCaches[paneId],
      signal,
    }, params);
    // The page's safe mode stops anchors and submits; a theme script can still assign `location`
    // (an account button that redirects to sign-in), so the host refuses those for the whole run.
    const navigationHold = typeof this.host.holdPageNavigation === 'function' ? this.host.holdPageNavigation(tabId, paneId) : null;
    try {
      // Open/close transitions only advance on a pane that produces frames; a background agent
      // tab would leave every drawer at its closed transform and report it as never opened.
      const result = typeof this.host.withPaintingSurface === 'function' ? await this.host.withPaintingSurface(tabId, paneId, run) : await run();
      const blocked = navigationHold ? navigationHold.release() : [];
      return blocked.length > 0 ? { ...result, blockedNavigations: [...blocked] } : result;
    } finally {
      navigationHold?.release();
    }
  }

  /**
   * Render up to five CSS candidates for one section beside the current design at up to three
   * widths, sequentially in this tab, and return per-width captures, deterministic metrics, a
   * ranking and per-width contact sheets. The candidate stylesheet is removed and the viewport
   * restored on every exit path; media stays frozen for the whole run so columns are comparable.
   */
  async compareCandidates(
    target: BrowserTarget,
    params: LayoutCandidatesOptions & { tabId?: string; paneId?: 'desktop' | 'mobile' },
    run: { runId: string; attemptId: string; signal?: AbortSignal }
  ): Promise<LayoutCandidatesResult> {
    if (typeof this.host.captureVerificationScreenshot !== 'function') {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', "Host does not implement required 'captureVerificationScreenshot' canonical CDP interface");
    }
    // Refuse malformed input before the page is touched (no freeze, no viewport change).
    try {
      normalizeCandidateOptions(params);
    } catch (err) {
      throw new CapabilityError('INVALID_ARGUMENT', err instanceof Error ? err.message : String(err));
    }
    const tabId = this.resolveTargetTab(target, params.tabId, 'write', params as unknown as Record<string, unknown>);
    const paneId = params.paneId || 'desktop';
    await this.assertRenderSurface(tabId, paneId, 'anti.layout.compare_candidates', false);
    // Every width change rewrites the tab's emulation, so the run only starts when it can put the
    // tab back exactly: preset or custom size, device scale and the preview zoom it was at.
    const restorePoint = this.viewportRestorePoint(tabId);
    if (!restorePoint) {
      throw new CapabilityError('TARGET_STALE', `compare_candidates cannot read the viewport of tab ${tabId} to restore it afterwards`, staleDetails('tab-gone', { tabId }));
    }
    const freeze = await this.acquireMediaFreeze(target, tabId, paneId);
    let freezeReleased = false;
    const releaseFreezeOnce = async (): Promise<void> => {
      if (freeze && !freezeReleased) {
        freezeReleased = true;
        await freeze.release();
      }
    };
    let lastFreezeAt = Date.now();
    try {
      return await runLayoutCandidates({
        evalJs: (script) => this.host.evalJs(script, tabId, paneId),
        setViewportWidth: async (width) => {
          await this.setViewport({ width, height: width <= 767 ? 812 : 900, mobile: width <= 767, tabId }, target);
          // The injected freeze self-expires after 60s; re-arming only after 30s avoids redundant
          // freezeMedia round-trips at every width while still keeping long runs frozen.
          if (freeze && Date.now() - lastFreezeAt > 30_000) {
            lastFreezeAt = Date.now();
            await raceWithTimeout(
              this.freezeMedia(target, { freeze: true, normalizeSliders: true }, tabId, paneId).then(() => true, () => false),
              MEDIA_FREEZE_BOUND_MS,
              () => false
            );
          }
        },
        captureClip: async (rect) => {
          const envelope = await this.host.captureVerificationScreenshot!(rect, tabId, paneId, { format: 'png', fullPage: false, timeoutMs: 20_000 });
          return envelope && envelope.data ? Buffer.from(envelope.data, 'base64') : null;
        },
        stagePng: async (png) => this.artifacts
          ? this.stageArtifact({ kind: 'screenshot', mime: 'image/png', data: png, runId: run.runId, attemptId: run.attemptId, projectId: target.projectId, workspaceId: target.workspaceId, maxBytes: 8 * 1024 * 1024, overflowMode: 'reject' })
          : { inlineBytes: png.length },
        // Six DPR-2 captures are hundreds of MB raw: compose off the event loop's critical path.
        composeSheet: async (pngs) => {
          const sheet = await composeContactSheetFromPngs(pngs, { maxWidth: 4096, maxHeight: 4096 });
          return sheet ? { png: sheet.png, downscale: sheet.factor } : null;
        },
        restoreViewport: () => this.restoreViewportPoint(restorePoint, tabId, target),
        onViewportReleased: releaseFreezeOnce,
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        throwIfCancelled: () => {
          if (run.signal?.aborted) throw abortError('compare_candidates was cancelled');
        },
      }, params);
    } finally {
      await releaseFreezeOnce();
    }
  }

  /** The tab's emulation as the host records it: preset, custom size with its device scale, zoom. */
  private viewportRestorePoint(tabId: string): {
    presetId: string;
    customViewport: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number } | null;
    zoomFactor: number;
  } | null {
    const sessionRecords = this.host.getSessionTabList ? this.host.getSessionTabList(tabId) : [];
    const records = sessionRecords.length > 0 ? sessionRecords : (this.host.getTabList ? this.host.getTabList() : []);
    const tab = (records || []).find((t: unknown) => isTabRecord(t) && t.id === tabId) as
      (AntiFanTab & { customViewport?: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number }; zoomFactor?: number }) | undefined;
    if (!tab) return null;
    const custom = tab.customViewport && tab.customViewport.width > 0 && tab.customViewport.height > 0 ? { ...tab.customViewport } : null;
    const zoom = typeof tab.zoomFactor === 'number' && Number.isFinite(tab.zoomFactor) && tab.zoomFactor > 0 ? tab.zoomFactor : 1;
    return { presetId: tab.devicePresetId || 'responsive', customViewport: custom, zoomFactor: zoom };
  }

  /**
   * Put a tab back to a recorded restore point without reloading it: the document was laid out
   * under that emulation before the run, so a reload would only discard page state. Returns
   * false (never throws) when the host refused part of it, so the run's result still returns.
   */
  private async restoreViewportPoint(
    point: NonNullable<ReturnType<BrowserControlPort['viewportRestorePoint']>>,
    tabId: string,
    target: BrowserTarget
  ): Promise<boolean> {
    try {
      const zoomFactor = Math.min(5, Math.max(0.25, point.zoomFactor));
      // A named preset is restored as that preset (a tab minted from one also carries its size
      // as a custom viewport); only a custom-WxH tab is restored by size.
      if (point.customViewport && point.presetId.startsWith('custom-')) {
        const dpr = point.customViewport.deviceScaleFactor;
        await this.setViewport({
          width: point.customViewport.width,
          height: point.customViewport.height,
          ...(point.customViewport.mobile !== undefined ? { mobile: point.customViewport.mobile } : {}),
          ...(typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? { deviceScaleFactor: dpr } : {}),
          zoomFactor,
          tabId,
        }, target);
        return true;
      }
      this.setDevicePreset({ presetId: point.presetId, tabId, reload: false }, target);
      if (typeof this.host.setZoom === 'function') this.host.setZoom(tabId, zoomFactor);
      // A preset change only re-lays out the active tab; a background agent tab would keep the
      // sweep's last override until something re-emulated it, and the caller measures right away.
      if (typeof this.host.settleTabEmulation === 'function') await this.host.settleTabEmulation(tabId);
      return true;
    } catch (err) {
      console.warn(`[browser-port] compare_candidates could not restore the viewport of tab ${tabId}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async pageInventory(
    target: BrowserTarget,
    params: { tabId?: string; paneId?: 'desktop' | 'mobile'; allowDegradedSurface?: boolean } = {},
    explicitTabId?: string,
    paneId?: 'desktop' | 'mobile'
  ): Promise<PageInventoryResult> {
    const tabId = this.resolveTargetTab(target, explicitTabId || params.tabId);
    const effectivePane = paneId || params.paneId || 'desktop';
    // An inventory of a document the renderer never laid out is not a measurement: every
    // rect reads 0, so the scan would report an empty page for a tab that is merely
    // unrendered, and the caller would have no way to tell the two apart. The gate runs
    // before the script is dispatched (the same seam the other bounded render operations
    // use), and the probe seam's own degraded run — taken when the surface cannot be
    // probed at all — stays available behind `allowDegradedSurface`. A degraded run only
    // runs the scan; it never invents numbers for it.
    await this.assertRenderSurface(tabId, effectivePane, 'anti.inspect.page_inventory', params.allowDegradedSurface === true);
    return this.passivePool.execute(tabId, async () => {
      const script = `(() => {
        const scrollHeight = Math.max(
          document.documentElement ? document.documentElement.scrollHeight : 0,
          document.body ? document.body.scrollHeight : 0,
          document.scrollingElement ? document.scrollingElement.scrollHeight : 0
        );
        const viewportHeight = window.innerHeight;
        const candidateElements = Array.from(
          document.querySelectorAll('header, [class*="header"], main > *, aside, [class*="newsletter"], footer, [class*="footer"], [id^="shopify-section-"], [data-autoplay], [data-dot], .swiper, .slick-slider, .owl-carousel, .s-wrap, [class*="slider"], [class*="carousel"]')
        );
        const seenRects = new Set();
        const rawSections = [];
        for (let i = 0; i < candidateElements.length; i++) {
          const el = candidateElements[i];
          let rect = el.getBoundingClientRect();
          // Handle display: contents where parent rect is 0 but children have geometry
          if ((rect.width === 0 || rect.height === 0) && el.children.length > 0) {
            let minTop = Infinity, maxBottom = -Infinity, maxW = 0;
            for (let c = 0; c < el.children.length; c++) {
              const cr = el.children[c].getBoundingClientRect();
              if (cr.width > 0 && cr.height > 0) {
                if (cr.top < minTop) minTop = cr.top;
                if (cr.bottom > maxBottom) maxBottom = cr.bottom;
                if (cr.width > maxW) maxW = cr.width;
              }
            }
            if (minTop !== Infinity && maxBottom !== -Infinity) {
              rect = { top: minTop, height: maxBottom - minTop, width: maxW };
            }
          }
          if (rect.width < 5 || rect.height < 5) continue;
          const absY = Math.round(rect.top + window.scrollY);
          const absH = Math.round(rect.height);
          if (absH < 20) continue;
          const key = absY + '_' + absH;
          if (seenRects.has(key)) continue;
          seenRects.add(key);
          let group = 'main-content';
          const elId = (el.id || '').toLowerCase();
          const elCls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
          if (el.closest('header') || elCls.includes('announcement') || elId.includes('header')) {
            group = 'header-group';
          } else if (el.closest('footer') || elId.includes('footer') || elCls.includes('newsletter') || elId.includes('newsletter')) {
            group = 'footer-group';
          } else if (el.hasAttribute('data-autoplay') || el.hasAttribute('data-dot') || elCls.includes('slider') || elCls.includes('carousel') || elCls.includes('swiper') || elCls.includes('slick') || elCls.includes('s-wrap')) {
            group = 'carousel-component';
          }
          let heading = undefined;
          const h = el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"], [class*="heading"], [class*="title"], [data-heading]');
          if (h) {
            heading = (h.getAttribute('data-heading') || h.getAttribute('aria-label') || h.textContent || '').trim().slice(0, 80);
          } else if (el.getAttribute('aria-label')) {
            heading = el.getAttribute('aria-label').trim().slice(0, 80);
          }
          let selector = el.tagName.toLowerCase();
          if (el.id) {
            selector = '#' + el.id;
          } else if (elCls.trim()) {
            const firstClass = elCls.trim().split(/\\s+/)[0];
            if (firstClass) selector = el.tagName.toLowerCase() + '.' + firstClass;
          }
          rawSections.push({
            id: el.id || undefined,
            tag: el.tagName.toLowerCase(),
            selector,
            y: absY,
            height: absH,
            group,
            heading: heading || undefined,
          });
        }
        rawSections.sort((a, b) => a.y - b.y);
        const sections = rawSections.map((s, idx) => ({ index: idx, ...s }));
        return { scrollHeight, viewportHeight, sections };
      })()`;
      const res = (await this.host.evalJs(script, tabId, effectivePane)) as Partial<PageInventoryResult> | undefined;
      return {
        scrollHeight: res?.scrollHeight || 0,
        // The renderer's reading, never a plausible constant. An unmeasured height that
        // silently became a number a viewport could plausibly have is what let a tab with
        // no layout surface pass as a short document.
        viewportHeight: res?.viewportHeight || 0,
        sections: res?.sections || [],
        tabId,
      };
    }, { tier: 'lightweight' });
  }
  async styleDiff(
    target: BrowserTarget,
    params: { selector: string; comparisonSelector?: string; tabId?: string; comparisonTabId?: string; properties?: string[] }
  ): Promise<{ selector: string; comparisonSelector: string; differences: Record<string, { tab1: string; tab2: string; status: 'MATCH' | 'MISMATCH' | 'MISSING' }>; match: boolean }> {
    if (!params.selector) throw new CapabilityError('INVALID_ARGUMENT', 'selector is required for styleDiff');
    const tab1Id = this.resolveTargetTab(target, params.tabId);
    const tab2Id = this.resolveTargetTab(target, params.comparisonTabId);
    const compSelector = params.comparisonSelector || params.selector;
    const props = Array.isArray(params.properties) && params.properties.length > 0
      ? params.properties
      : ['width', 'height', 'padding', 'margin', 'font-family', 'font-size', 'font-weight', 'line-height', 'color', 'background-color', 'border', 'border-radius', 'box-shadow', 'display', 'position'];
    const normalizeVal = (prop: string, val: string): string => {
      let clean = val.trim().toLowerCase();
      clean = clean.replace(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*1(?:\.0)?\s*\)/g, 'rgb($1, $2, $3)');
      clean = clean.replace(/,\s*/g, ', ');
      if (prop === 'font-family') {
        clean = clean.replace(/['"]/g, '');
        // If primary font family matches, consider compatible
        const primary = clean.split(',')[0]?.trim();
        if (primary) return primary;
      }
      clean = clean.replace(/\b0px\b/g, '0');
      return clean;
    };
    const getStylesScript = (sel: string) => `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return null;
      const comp = window.getComputedStyle(el);
      const props = ${JSON.stringify(props)};
      const out = {};
      for (const p of props) {
        out[p] = comp.getPropertyValue(p);
      }
      return out;
    })()`;
    const styles1 = (await this.host.evalJs(getStylesScript(params.selector), tab1Id)) as Record<string, string> | null;
    const styles2 = (await this.host.evalJs(getStylesScript(compSelector), tab2Id)) as Record<string, string> | null;
    const differences: Record<string, { tab1: string; tab2: string; status: 'MATCH' | 'MISMATCH' | 'MISSING' }> = {};
    let allMatch = true;
    for (const p of props) {
      const raw1 = styles1 ? (styles1[p] || '') : 'NOT_FOUND';
      const raw2 = styles2 ? (styles2[p] || '') : 'NOT_FOUND';
      let status: 'MATCH' | 'MISMATCH' | 'MISSING' = 'MATCH';
      if (!styles1 || !styles2 || raw1 === 'NOT_FOUND' || raw2 === 'NOT_FOUND') {
        status = 'MISSING';
        allMatch = false;
      } else {
        const n1 = normalizeVal(p, raw1);
        const n2 = normalizeVal(p, raw2);
        if (n1 !== n2) {
          status = 'MISMATCH';
          allMatch = false;
        }
      }
      differences[p] = { tab1: raw1, tab2: raw2, status };
    }
    return {
      selector: params.selector,
      comparisonSelector: compSelector,
      differences,
      match: allMatch,
    };
  }
  /**
   * Inventory one side of the spec gate, turning an unmeasurable tab into the port's typed
   * refusal instead of an inventory nobody measured. Only that refusal is absorbed: a
   * drain, a stale target or an abort is not a statement about the document, so every other
   * failure keeps the path it already had.
   */
  private async gateInventory(target: BrowserTarget, tabId: string, side: 'spec' | 'target'): Promise<GateInventoryOutcome> {
    try {
      return { ok: true, inventory: await this.pageInventory(target, { tabId }) };
    } catch (err) {
      // `unknown` narrowed by the comparison: only the render-surface refusal is absorbed.
      const code: unknown = err instanceof Error && 'code' in err ? err.code : undefined;
      if (code !== 'NO_RENDER_SURFACE') throw err;
      const surface = err instanceof CapabilityError && err.details ? err.details : undefined;
      return {
        ok: false,
        failure: {
          side,
          tabId,
          code,
          message: err instanceof Error ? err.message : String(err),
          ...(surface ? { surface } : {}),
        },
      };
    }
  }
  async validateSpecGate(
    target: BrowserTarget,
    params: { specTabId?: string; targetTabId?: string; tolerance?: number } = {},
    signal?: AbortSignal
  ): Promise<{ passed: boolean; score: number; criticalCount: number; checklist: Record<string, { status: 'PASS' | 'FAIL' | 'WARN'; message: string; details?: unknown }> }> {
    if (signal?.aborted) {
      throw new CapabilityError('WAIT_ABORTED', 'Validation gate was aborted by execution control signal');
    }
    if (!params.specTabId?.trim()) {
      throw new CapabilityError('TARGET_REQUIRED', 'HTML specification tab ID is required');
    }
    const specTabId = this.resolveTargetTab(target, params.specTabId);
    const targetTabId = this.resolveTargetTab(target, params.targetTabId);
    const tolerance = typeof params.tolerance === 'number' ? params.tolerance : 5.0;
    const checklist: Record<string, { status: 'PASS' | 'FAIL' | 'WARN'; message: string; details?: unknown }> = {};
    let criticalCount = 0;
    const specOutcome = await this.gateInventory(target, specTabId, 'spec');
    const targetOutcome = await this.gateInventory(target, targetTabId, 'target');
    const specInv = specOutcome.ok ? specOutcome.inventory : undefined;
    const targetInv = targetOutcome.ok ? targetOutcome.inventory : undefined;
    if (!specInv || !targetInv) {
      // A side that could not be measured has no inventory to compare, and reporting its
      // absence as a 0-section / 0px document named the wrong cause. The gate states the
      // typed refusal instead — code, probe geometry and classified cause — and evaluates
      // nothing that would have needed a document it never measured.
      const failures = [specOutcome, targetOutcome].flatMap((outcome) => (outcome.ok ? [] : [outcome.failure]));
      checklist.renderSurface = {
        status: 'FAIL',
        message: `Render surface unavailable: ${failures.map((f) => `${f.side} tab '${f.tabId}' (${f.code}): ${f.message}`).join('; ')}`,
        details: {
          failures: failures.map((f) => ({
            side: f.side,
            tabId: f.tabId,
            code: f.code,
            message: f.message,
            ...(f.surface ? { surface: f.surface } : {}),
          })),
        },
      };
      criticalCount++;
    } else {
      // Both documents were measured, so the parity checks below are statements about the
      // documents themselves.
      if (targetInv.sections.length === 0 || specInv.sections.length === 0) {
        checklist.structuralSections = {
          status: 'FAIL',
          message: `Invalid section count: target has ${targetInv.sections.length} sections, spec has ${specInv.sections.length} sections`,
          details: { specCount: specInv.sections.length, targetCount: targetInv.sections.length },
        };
        criticalCount++;
      } else if (specInv.sections.length < targetInv.sections.length) {
        checklist.structuralSections = {
          status: 'FAIL',
          message: `Spec missing sections: spec has ${specInv.sections.length} sections vs target ${targetInv.sections.length}`,
          details: { specCount: specInv.sections.length, targetCount: targetInv.sections.length },
        };
        criticalCount++;
      } else {
        checklist.structuralSections = {
          status: 'PASS',
          message: `Section count parity passed: ${specInv.sections.length} sections`,
          details: { specCount: specInv.sections.length, targetCount: targetInv.sections.length },
        };
      }
      if (targetInv.scrollHeight <= 0 || specInv.scrollHeight <= 0) {
        checklist.heightParity = {
          status: 'FAIL',
          message: `Invalid height measurement: target height is ${targetInv.scrollHeight}px, spec height is ${specInv.scrollHeight}px`,
          details: { specHeight: specInv.scrollHeight, targetHeight: targetInv.scrollHeight, tolerance },
        };
        criticalCount++;
      } else {
        const maxDelta = (tolerance > 0 ? tolerance : 5.0) / 100;
        const heightDelta = Math.abs(specInv.scrollHeight - targetInv.scrollHeight) / targetInv.scrollHeight;
        const EPSILON = 1e-6;
        if (heightDelta - maxDelta > EPSILON) {
          checklist.heightParity = {
            status: 'FAIL',
            message: `Height mismatch delta ${(heightDelta * 100).toFixed(1)}% exceeds ${tolerance}% threshold (${specInv.scrollHeight}px vs ${targetInv.scrollHeight}px)`,
            details: { specHeight: specInv.scrollHeight, targetHeight: targetInv.scrollHeight, deltaPercent: Number((heightDelta * 100).toFixed(1)), tolerance },
          };
          criticalCount++;
        } else {
          checklist.heightParity = {
            status: 'PASS',
            message: `Height parity passed: delta ${(heightDelta * 100).toFixed(1)}% <= ${tolerance}% (${specInv.scrollHeight}px vs ${targetInv.scrollHeight}px)`,
            details: { specHeight: specInv.scrollHeight, targetHeight: targetInv.scrollHeight, deltaPercent: Number((heightDelta * 100).toFixed(1)), tolerance },
          };
        }
      }
    }
    const diag = this.diagnostics(specTabId);
    const errors = (diag.console || []).filter((m: any) => m && (m.level === 3 || String(m.message).includes('Uncaught') || String(m.message).includes('SyntaxError')));
    if (errors.length > 0) {
      checklist.consoleErrors = {
        status: 'FAIL',
        message: `Spec runtime has ${errors.length} unhandled errors`,
        details: errors,
      };
      criticalCount++;
    } else {
      checklist.consoleErrors = {
        status: 'PASS',
        message: 'No runtime console or syntax errors detected',
      };
    }
    const score = Math.max(0, Math.min(100, Math.round(
      (checklist.structuralSections?.status === 'PASS' ? 40 : 0) +
      (checklist.heightParity?.status === 'PASS' ? 30 : 0) +
      (checklist.consoleErrors?.status === 'PASS' ? 30 : 0)
    )));
    return {
      passed: criticalCount === 0,
      score,
      criticalCount,
      checklist,
    };
  }

  /**
   * Where a refused caller should go next: the bound tab when live, else the tab the host names
   * as its survivor, else the first usable tab. Advice only — the refused call is never re-run on
   * the suggested tab and the requested tab is never silently replaced, so the exact-target rule
   * holds and the caller re-issues the call (or rebinds) itself.
   */
  private tabRefusalGuide(boundTabId: string | undefined): Record<string, unknown> {
    if (!boundTabId || boundTabId.trim().length === 0) {
      return { suggestedTabId: null, nextCall: { tool: 'anti.browser.tabs.list', args: {} } };
    }
    const bound = boundTabId.trim();
    let failoverTabId: string | undefined;
    try {
      const failover = this.host.getFailoverTargetTab?.(bound);
      if (failover && this.isTabLive(failover)) failoverTabId = failover;
    } catch {
      failoverTabId = undefined;
    }
    return { ...buildTabRefusalGuide({ boundTabId: bound, usableTabs: this.usableTabs(bound), failoverTabId }) };
  }

  private tabGoneError(tabId: string, recovery: string, boundTabId?: string): CapabilityError {
    return new CapabilityError('TARGET_STALE', `Tab '${tabId}' no longer exists`, staleDetails('tab-gone', { tabId, canRebind: true, recovery, ...this.tabRefusalGuide(boundTabId) }));
  }

  private boundTabGoneError(boundTabId: string, target?: BrowserTarget): CapabilityError {
    const autoBindCandidate = this.resolveAutoBindCandidate({ target });
    return new CapabilityError(
      'TARGET_STALE',
      `Bound tab '${boundTabId}' no longer exists. Rebind the session to a live tab (anti.browser.rebind_target; list tabs with anti.browser.tabs.list), then retry.${autoBindCandidate ? ` Tab '${autoBindCandidate}' is the only one on this project's storefront host: anti.browser.rebind_target with tabId 'auto' binds to it.` : ''}`,
      { cause: 'tab-gone', boundTabId, canRebind: true, recovery: 'anti.browser.rebind_target', ...(autoBindCandidate ? { autoBindCandidate } : {}), ...this.tabRefusalGuide(boundTabId) }
    );
  }
  /**
   * Tab liveness, read from the host's tab map. `getTabList` is the user's tab strip and leaves
   * ephemeral tabs out, so a row missing from it never proves a tab gone.
   */
  private isTabLive(id?: string | null): id is string {
    if (!id) return false;
    if (typeof this.host.hasTab === 'function') return this.host.hasTab(id);
    return (this.host.getTabList?.() || []).some((tab) => isTabRecord(tab) && tab.id === id);
  }

  /** A tab's record: the tab's own session records carry it when the strip leaves it out. */
  private tabRecord(tabId: string, boundTabId?: string): AntiFanTab | undefined {
    const owners = boundTabId && boundTabId !== tabId ? [tabId, boundTabId] : [tabId];
    const records: unknown[] = [
      ...(this.host.getSessionTabList ? owners.flatMap((id) => this.host.getSessionTabList?.(id) ?? []) : []),
      ...(this.host.getTabList?.() || []),
    ];
    return records.find((row): row is AntiFanTab => isTabRecord(row) && row.id === tabId);
  }

  private resolveTargetTab(target?: BrowserTarget, explicitTabId?: string, operationType: 'read' | 'lifecycle' | 'write' = 'read', params?: Record<string, unknown>): string {
    if (target) {
      assertTarget(target, true);
    }
    let resolved: string | undefined;

    const boundId = target?.tabId && target.tabId.trim().length > 0 ? target.tabId.trim() : '';
    const isMobileSibling = (candidateId: string, bound: string): boolean => {
      if (!candidateId || !bound) return false;
      const normCand = candidateId.trim().toLowerCase();
      const normBound = bound.trim().toLowerCase();
      if (normCand === `${normBound}:mobile` || normCand === 'mobile') {
        return true;
      }
      if (normCand.endsWith(':mobile')) {
        const base = candidateId.trim().slice(0, -7).trim();
        if (base.toLowerCase() === normBound) return true;
        if (typeof this.host.resolveTargetTabId === 'function') {
          const hostRes = this.host.resolveTargetTabId(base);
          if (hostRes && hostRes.trim().toLowerCase() === normBound) return true;
        }
      }
      if (typeof this.host.resolveTargetTabId === 'function') {
        const hostRes = this.host.resolveTargetTabId(candidateId.trim());
        if (hostRes && hostRes.trim().toLowerCase() === normBound && (normCand.includes('mobile') || normCand.endsWith(':mobile'))) {
          return true;
        }
      }
      if (this.host.isTabAllowed) {
        if (this.host.isTabAllowed(bound, candidateId.trim()) && (normCand.includes('mobile') || normCand.endsWith(':mobile'))) {
          return true;
        }
      }
      return false;
    };

    if (explicitTabId && explicitTabId.trim().length > 0) {
      let candidate = explicitTabId.trim();
      const hostResolved = typeof this.host.resolveTargetTabId === 'function'
        ? this.host.resolveTargetTabId(candidate)
        : undefined;
      if (hostResolved) {
        candidate = hostResolved;
      } else if (candidate.startsWith('#')) {
        const list = (this.host.getTabList ? this.host.getTabList() : []).filter(isTabRecord);
        if (candidate.startsWith('#')) {
          const num = parseInt(candidate.slice(1), 10);
          const matchedTab = Number.isFinite(num) && num >= 1 && num <= list.length ? list[num - 1] : undefined;
          if (matchedTab?.id) {
            candidate = matchedTab.id;
          }
        }
      }
      if (!this.isTabLive(candidate)) {
        if (boundId && (isMobileSibling(candidate, boundId) || isMobileSibling(explicitTabId, boundId))) {
          candidate = boundId;
          if (params && typeof params === 'object') {
            params.tabId = boundId;
            if (!params.paneId) params.paneId = 'mobile';
          }
        } else if (boundId && candidate === boundId) {
          const failoverTab = this.host.getFailoverTargetTab ? this.host.getFailoverTargetTab(boundId) : undefined;
          if (failoverTab && this.isTabLive(failoverTab)) {
            candidate = failoverTab;
          } else {
            throw this.boundTabGoneError(boundId, target);
          }
        } else {
          throw this.tabGoneError(explicitTabId, 'anti.browser.tabs.list', boundId);
        }
      }
      if ((operationType === 'write' || operationType === 'lifecycle') && target?.tabId && target.tabId.trim().length > 0 && candidate !== target.tabId.trim()) {
        const isAllowed = this.host.isTabAllowed ? this.host.isTabAllowed(target.tabId.trim(), candidate) : false;
        if (!isAllowed) {
          if (isMobileSibling(candidate, target.tabId.trim()) || isMobileSibling(explicitTabId, target.tabId.trim())) {
            candidate = target.tabId.trim();
            if (params && typeof params === 'object') {
              params.tabId = candidate;
              if (!params.paneId) params.paneId = 'mobile';
            }
          } else {
            throw new CapabilityError('TARGET_MISMATCH', `Explicit tabId "${explicitTabId}" does not match target tabId "${target.tabId}".${splitReviewNote(this.host.isTabSplit?.(target.tabId))} ${this.usableTabsNote(target.tabId.trim())} ${SHARE_TAB_GUIDANCE}`, {
              ...this.tabMismatchDetails(target.tabId.trim(), candidate, {}),
              tabId: explicitTabId,
              boundTabId: target.tabId,
              recovery: 'anti.browser.rebind_target {tabId} to move the session, or anti.browser.tabs.create {url} to open the page in an agent tab of this project',
            });
          }
        }
      }
      resolved = candidate;
    } else if (target?.tabId && target.tabId.trim().length > 0) {
      if (!this.isTabLive(target.tabId)) {
        const failoverTab = this.host.getFailoverTargetTab ? this.host.getFailoverTargetTab(target.tabId) : undefined;
        if (failoverTab && this.isTabLive(failoverTab)) {
          resolved = failoverTab;
        } else {
          throw this.boundTabGoneError(target.tabId, target);
        }
      } else {
        resolved = target.tabId;
      }
    } else {
      const currentAutoTab = this.host.getAutomationTabId ? this.host.getAutomationTabId() : undefined;
      if (this.isTabLive(currentAutoTab)) {
        resolved = currentAutoTab;
      } else if (this.host.createTab) {
        // Dual-Plane Runtime Isolation: dedicated agent tab renders in the background so
        // capture never requires foregrounding/swapping the user's visible view.
        // Phase 2 (step 4): the only reachable path here is a direct/legacy caller
        // (no attachment session) — or a session whose record still lacks a provisioned
        // tabId and will be reconciled by the authoritative rebind rotation in
        // capability-transport. Authority is NEVER read back from this global
        // (resolveDirectRpcTargetTab/validateAttachment/startSession all resolve
        // exclusively from the attachment record and fail closed). Recording the
        // provisioned id here is host-level tab bookkeeping only, so subsequent
        // direct reads reuse the same tab instead of leaking a new one per call.
        resolved = this.host.createTab('about:blank', false, { plane: 'agent' });
        if (resolved && typeof this.host.setAutomationTabId === 'function') {
          this.host.setAutomationTabId(resolved);
        }
        this.host.noteAgentTabActivity?.(resolved);
      } else {
        // Dual-Plane Runtime Isolation (fail-closed): NEVER fall back to the user's
        // active foreground tab. Ambient fallback to getActiveTabId() previously let
        // read-only capabilities (dom, screenshot, find, set-viewport) latch onto the
        // user's working tab and visually hijack it. Require a dedicated automation
        // tab (which the branch above auto-provisions) or an explicit target; otherwise
        // refuse so the user's browsing surface is never touched by agent operations.
        throw new CapabilityError('TARGET_REQUIRED', 'No dedicated automation tab is available and no explicit target tabId was provided. Refusing to target the user\'s active tab. Auto-provision an agent tab or pass an explicit tabId.', {
          recovery: `anti.browser.tabs.list, then pass a tabId (or anti.browser.tabs.create {url} to open an agent tab). ${SHARE_TAB_GUIDANCE}`,
        });
      }
    }

    if (!resolved) {
      throw new CapabilityError('TARGET_REQUIRED', 'Browser target tabId is required');
    }
    if (target) {
      const liveDocGen = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(resolved) : target.documentGeneration;
      const isEffectful = operationType === 'write' || operationType === 'lifecycle';
      if (isEffectful && typeof target.documentGeneration === 'number' && typeof liveDocGen === 'number' && target.documentGeneration !== liveDocGen) {
        const liveChallenge = this.refuseAntiBot(this.safeTabUrl(resolved), resolved);
        if (liveChallenge) throw liveChallenge;
        throw new CapabilityError(
          'TARGET_STALE',
          `Browser target document generation (${target.documentGeneration}) is stale compared to live document generation (${liveDocGen}). The DOM was modified or reloaded in the background. Please re-inspect DOM before interacting.`,
          {
            cause: 'dom-drift',
            tabId: resolved,
            targetDocumentGeneration: target.documentGeneration,
            liveDocumentGeneration: liveDocGen,
            canRebind: true,
            recovery: 'anti.inspect.snapshot, then repeat the action with the new refs',
          }
        );
      }
      const currentTarget: BrowserTarget = {
        ...target,
        tabId: resolved,
        // Phase 2 (step 8) fencing semantics:
        // - EFFECTFUL write/lifecycle: the generation fence above (target.documentGeneration
        //   vs liveDocGen) already rejects stale before any side effect, and assertCurrent
        //   receives the EXPECTED generation so isCurrentTarget can still detect a
        //   genuinely repurposed/dead target.
        // - PASSIVE read: auto-syncs freshness — DOM reads/screenshots are safe to run on
        //   the live document and must NOT be rejected for generation drift (dual-plane
        //   background reads never hijack the user's surface). The caller's target contract
        //   is not rewritten; freshness is returned with the artifact.
        // assertCurrent runs for both so a host that reports the bound target as no longer
        // current (hard isCurrentTarget=false) rejects reads too.
        documentGeneration: operationType === 'read'
          ? (liveDocGen ?? target.documentGeneration)
          : target.documentGeneration,
      };
      this.assertCurrent(currentTarget);
    }
    this.host.noteAgentTabActivity?.(resolved);
    return resolved;
  }

  getDocumentGeneration(tabId?: string): number {
    return this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : 1;
  }

  bumpDocumentGeneration(tabId?: string): number {
    return this.host.bumpDocumentGeneration ? this.host.bumpDocumentGeneration(tabId) : 1;
  }

  getMutationRevision(tabId?: string): number {
    return this.host.getMutationRevision ? this.host.getMutationRevision(tabId) : 1;
  }

  bumpMutationRevision(tabId?: string): number {
    return this.host.bumpMutationRevision ? this.host.bumpMutationRevision(tabId) : 1;
  }

  /**
   * Poll the storefront's copy of one static asset until its bytes match the local workspace file,
   * then optionally reload the tab. The local file is read only from inside the bound workspace
   * (no `..`, size-capped). A `.liquid` source cannot match by bytes (the CDN serves its compiled
   * output), so it is accepted only with `expectContains` / `expectNotContains`: the compiled asset
   * (same name without `.liquid`) is polled until every required string is present and every
   * forbidden one absent. On a plain asset the expectations are checked in addition to the hash.
   */
  public async awaitCdnSync(
    target: BrowserTarget,
    params: {
      assetPath: string;
      workspaceRoot?: string;
      timeoutMs?: number;
      pollIntervalMs?: number;
      reloadOnMatch?: boolean;
      tabId?: string;
      paneId?: 'desktop' | 'mobile';
      expectContains?: string[];
      expectNotContains?: string[];
    }
  ): Promise<Record<string, unknown>> {
    if (!params || typeof params.assetPath !== 'string' || !params.assetPath.trim()) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        'assetPath is required. Pass a theme-relative path (e.g. "assets/theme.css"), filename (e.g. "theme.css"), or CDN asset URL (e.g. "https://cdn.example.com/.../theme.css").'
      );
    }
    const expectContains = normalizeCdnExpectations(params.expectContains, 'expectContains');
    const expectNotContains = normalizeCdnExpectations(params.expectNotContains, 'expectNotContains');
    // The call exists to poll the CDN and then reload the tab, and a tab that is about to be
    // reloaded has usually already changed document (the last reload, a page that refreshes itself,
    // a theme dev watcher). A generation fence made for DOM refs would refuse the call before it
    // polls, so the target is rebased onto the tab's live generation (and says so); the tab
    // authority check of an effectful call stays.
    const fenced = this.rebaseUnlessSemanticRef(target, { tabId: params.tabId });
    const tabId = this.resolveTargetTab(fenced.target, params.tabId, params.reloadOnMatch === false ? 'read' : 'write');
    const paneId = params.paneId || 'desktop';
    const root = (params.workspaceRoot && params.workspaceRoot.trim())
      || (this.host.resolveTabWorkspace ? this.host.resolveTabWorkspace(tabId) : '');
    const sapoWorkspace = await isSapoWorkspaceDir(root || undefined);
    const normalizedAsset = normalizeCdnSyncAssetInput(params.assetPath, root || undefined, { isSapo: sapoWorkspace });
    let isLiquidSource = normalizedAsset.isLiquidSource;
    let isSapoScssSource = normalizedAsset.isSapoScssSource;
    let isCompiledSource = isLiquidSource || isSapoScssSource;
    let fileName = normalizedAsset.fileName;
    if (isCompiledSource && expectContains.length === 0 && expectNotContains.length === 0) {
      const exampleAsset = normalizedAsset.relPath.startsWith('assets/')
        ? normalizedAsset.relPath
        : `assets/${normalizedAsset.relPath}`;
      if (isSapoScssSource) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `${params.assetPath} is a Sapo SCSS source compiled to ${fileName} on the CDN, so its compiled CSS bytes never match the source .scss file. Pass expectContains / expectNotContains with strings the compiled ${fileName} must (or must not) contain (e.g. { assetPath: "${exampleAsset}", expectContains: [".my-class"] }).`
        );
      }
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `${params.assetPath} is a Liquid source: the CDN serves its compiled output, which never matches the source bytes. Pass expectContains / expectNotContains with strings the compiled asset must (or must not) contain (e.g. { assetPath: "${exampleAsset}", expectContains: [".my-class"] }), or wait for the whole theme upload with the kit's sync:wait (npm run sync:wait) and run theme.qa_validate after a reload.`
      );
    }
    let localSha256: string | undefined;
    let localNorm = '';
    let resolvedRel = normalizedAsset.relPath;
    if (!isCompiledSource) {
      const relCandidates = normalizedAsset.relCandidates;
      if (!root) {
        throw new CapabilityError(
          'WORKSPACE_UNBOUND',
          'await_cdn_sync needs a bound theme workspace to read the local asset from. Bind the tab to a theme workspace or pass workspaceRoot / themeRoot / cwd explicitly (e.g. { assetPath: "assets/theme.css", themeRoot: "E:/path/to/theme" }).'
        );
      }
      const realRoot = path.resolve(root);
      let localBytes: Buffer | undefined;
      resolvedRel = relCandidates[0]!;
      for (const rel of relCandidates) {
        const abs = path.resolve(realRoot, rel);
        const relToRoot = path.relative(realRoot, abs);
        // Never read outside the workspace: "assets/../../.env" resolves past the root.
        if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) continue;
        try {
          const stat = await fs.stat(abs);
          if (!stat.isFile()) continue;
          if (stat.size > AWAIT_CDN_SYNC_MAX_ASSET_BYTES) {
            throw new CapabilityError('INVALID_ARGUMENT', `${rel} is ${stat.size} bytes; await_cdn_sync compares assets up to ${AWAIT_CDN_SYNC_MAX_ASSET_BYTES} bytes`);
          }
          localBytes = await fs.readFile(abs);
          resolvedRel = rel;
          break;
        } catch (err) {
          if (err instanceof CapabilityError) throw err;
        }
      }
      if (!localBytes) {
        // When a static asset (e.g. assets/theme.css or CDN URL .../theme.css) is actually
        // compiled from a .liquid source (assets/theme.css.liquid) or a Sapo .scss source
        // (assets/main.scss -> main.scss.css): switch cleanly to compiled mode if expectations
        // were supplied; otherwise guide the caller.
        let liquidFallbackRel: string | undefined;
        let sapoScssFallbackRel: string | undefined;
        for (const rel of relCandidates) {
          const candidateLiquid = `${rel}.liquid`;
          const absLiquid = path.resolve(realRoot, candidateLiquid);
          const relToRoot = path.relative(realRoot, absLiquid);
          if (relToRoot && !relToRoot.startsWith('..') && !path.isAbsolute(relToRoot)) {
            try {
              const st = await fs.stat(absLiquid);
              if (st.isFile()) {
                liquidFallbackRel = candidateLiquid;
                break;
              }
            } catch {}
          }
          if (!sapoScssFallbackRel && /\.scss\.css$/i.test(rel)) {
            const scssBase = rel.replace(/\.css$/i, '');
            for (const candidateScss of [scssBase, `${scssBase}.liquid`, `${scssBase}.bwt`]) {
              const absScss = path.resolve(realRoot, candidateScss);
              const scssRelToRoot = path.relative(realRoot, absScss);
              if (!scssRelToRoot || scssRelToRoot.startsWith('..') || path.isAbsolute(scssRelToRoot)) continue;
              try {
                const st = await fs.stat(absScss);
                if (st.isFile()) {
                  sapoScssFallbackRel = candidateScss;
                  break;
                }
              } catch {}
            }
          }
        }
        if (liquidFallbackRel) {
          if (expectContains.length > 0 || expectNotContains.length > 0) {
            isLiquidSource = true;
            isCompiledSource = true;
            resolvedRel = liquidFallbackRel;
            fileName = path.posix.basename(liquidFallbackRel.replace(/\.liquid$/i, ''));
          } else {
            throw new CapabilityError(
              'INVALID_ARGUMENT',
              `Local static asset '${relCandidates[0]}' was not found, but Liquid source '${liquidFallbackRel}' exists in the workspace. Pass assetPath: "${liquidFallbackRel}" with expectContains or expectNotContains (e.g. { assetPath: "${liquidFallbackRel}", expectContains: [".my-class"] }).`
            );
          }
        } else if (sapoScssFallbackRel) {
          if (expectContains.length > 0 || expectNotContains.length > 0) {
            isSapoScssSource = true;
            isCompiledSource = true;
            resolvedRel = sapoScssFallbackRel;
            fileName = `${path.posix.basename(sapoScssFallbackRel.replace(/\.(?:liquid|bwt)$/i, ''))}.css`;
          } else {
            throw new CapabilityError(
              'INVALID_ARGUMENT',
              `Local static asset '${relCandidates[0]}' was not found, but Sapo SCSS source '${sapoScssFallbackRel}' exists in the workspace (served as '${fileName}' on Sapo CDN). Pass assetPath: "${sapoScssFallbackRel}" with expectContains or expectNotContains (e.g. { assetPath: "${sapoScssFallbackRel}", expectContains: [".my-class"] }).`
            );
          }
        } else {
          throw new CapabilityError(
            'INVALID_ARGUMENT',
            `Local asset not found in the bound workspace: '${params.assetPath}' (checked ${relCandidates.join(', ')}). Pass a theme-relative path like "assets/theme.css" or "theme.css", or pass workspaceRoot / themeRoot / cwd if the theme sits in a subfolder.`
          );
        }
      }
      if (localBytes) {
        localSha256 = crypto.createHash('sha256').update(localBytes).digest('hex');
        localNorm = localBytes.toString('utf8').replace(/\r\n/g, '\n').trim();
      }
    }
    const maxWaitMs = Math.min(Math.max(params.timeoutMs ?? 15_000, 200), 25_000);
    const pollMs = Math.min(Math.max(params.pollIntervalMs ?? 500, 50), 5_000);
    const startTime = Date.now();
    let attempts = 0;
    let lastCdnSha256: string | null = null;
    let lastError: string | null = null;
    let assetUrl: string | null = null;
    let unmet: { missing: string[]; forbidden: string[] } | null = null;
    while (Date.now() - startTime <= maxWaitMs) {
      attempts += 1;
      if (typeof this.host.evalJs === 'function') {
        try {
          // Exact file-name match on the URL path (not a substring): "theme.css" must not pick
          // "custom-theme.css". On Sapo storefronts, an unmapped ".scss" asset falls back to its
          // compiled ".scss.css" stylesheet and skips raw SHA-256 comparison.
          const probeExpr = `(async () => {
            const name = ${JSON.stringify(fileName)};
            const nodes = Array.from(document.querySelectorAll('link[rel="stylesheet"][href], script[src]'));
            const findUrl = (targetName) => {
              for (const n of nodes) {
                const raw = n.getAttribute('href') || n.getAttribute('src') || '';
                let u;
                try { u = new URL(raw, location.href); } catch (e) { continue; }
                const last = decodeURIComponent(u.pathname.split('/').pop() || '');
                if (last === targetName) return u.href;
              }
              return '';
            };
            let url = findUrl(name);
            let sapoCompiledScss = false;
            let compiledAsset = '';
            if (!url && /\\.scss$/i.test(name)) {
              const isSapoPage = Boolean(
                (window.Bizweb && window.Bizweb.theme)
                || (window.bizweb && window.bizweb.theme)
                || /(?:^|\\.)(?:mysapo\\.net|sapo\\.vn)$/i.test(location.hostname)
                || nodes.some((n) => /bizweb\\.dktcdn\\.net/i.test(n.getAttribute('href') || n.getAttribute('src') || ''))
              );
              if (isSapoPage) {
                const compiledName = name + '.css';
                url = findUrl(compiledName);
                if (url) {
                  sapoCompiledScss = true;
                  compiledAsset = compiledName;
                }
              }
            }
            if (!url) return { error: 'ASSET_NOT_REFERENCED: no stylesheet or script on the page loads ' + name };
            const bust = (url.includes('?') ? '&' : '?') + '_af_sync=' + Date.now();
            try {
              const res = await fetch(url + bust, { cache: 'no-store' });
              if (!res.ok) return { url, error: 'HTTP_' + res.status };
              return { url, text: await res.text(), ...(sapoCompiledScss ? { sapoCompiledScss: true, compiledAsset } : {}) };
            } catch (e) {
              return { url, error: 'FETCH_FAILED: ' + (e && e.message ? e.message : String(e)) };
            }
          })()`;
          const probe = (await this.host.evalJs(probeExpr, tabId, paneId)) as {
            url?: string;
            text?: string;
            error?: string;
            sapoCompiledScss?: boolean;
            compiledAsset?: string;
          } | null;
          if (probe && typeof probe.url === 'string') assetUrl = probe.url;
          if (probe && typeof probe.error === 'string') lastError = probe.error;
          if (probe && probe.sapoCompiledScss === true) {
            isSapoScssSource = true;
            isCompiledSource = true;
            if (typeof probe.compiledAsset === 'string' && probe.compiledAsset) {
              fileName = probe.compiledAsset;
            }
            localSha256 = undefined;
            localNorm = '';
            if (expectContains.length === 0 && expectNotContains.length === 0) {
              const exampleAsset = resolvedRel.startsWith('assets/') ? resolvedRel : `assets/${resolvedRel}`;
              throw new CapabilityError(
                'INVALID_ARGUMENT',
                `${params.assetPath} is compiled to ${fileName} on Sapo CDN, so its compiled CSS bytes never match the source .scss file. Pass expectContains / expectNotContains with strings the compiled ${fileName} must (or must not) contain (e.g. { assetPath: "${exampleAsset}", expectContains: [".my-class"] }).`
              );
            }
          }
          if (probe && typeof probe.text === 'string') {
            lastError = null;
            const cdnSha256 = crypto.createHash('sha256').update(Buffer.from(probe.text, 'utf8')).digest('hex');
            lastCdnSha256 = cdnSha256;
            const remoteNorm = probe.text.replace(/\r\n/g, '\n').trim();
            const contentMatches = localSha256 === undefined || cdnSha256 === localSha256 || remoteNorm === localNorm;
            const missing = expectContains.filter((needle) => !probe.text!.includes(needle));
            const forbidden = expectNotContains.filter((needle) => probe.text!.includes(needle));
            unmet = missing.length > 0 || forbidden.length > 0 ? { missing, forbidden } : null;
            if (contentMatches && !unmet) {
              const shouldReload = params.reloadOnMatch !== false;
              const generationBeforeReload = this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : undefined;
              let generationAfterReload: number | undefined;
              if (shouldReload) {
                generationAfterReload = (await this.reload(target, tabId)).target.documentGeneration;
              }
              return this.withRebase({
                ok: true,
                synced: true,
                assetPath: resolvedRel,
                assetUrl,
                ...(localSha256 ? { localSha256 } : {}),
                cdnSha256,
                ...(isCompiledSource ? { compiledAsset: fileName } : {}),
                attempts,
                durationMs: Date.now() - startTime,
                reloaded: shouldReload,
                ...(shouldReload ? { reloadedFromGeneration: generationBeforeReload, toGeneration: generationAfterReload } : {}),
              }, fenced);
            }
          }
        } catch (err) {
          if (err instanceof CapabilityError) throw err;
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      if (Date.now() - startTime + pollMs > maxWaitMs) break;
      const tick = Promise.withResolvers<void>();
      setTimeout(tick.resolve, pollMs);
      await tick.promise;
    }
    return {
      ok: false,
      synced: false,
      assetPath: resolvedRel,
      assetUrl,
      ...(localSha256 ? { localSha256 } : {}),
      cdnSha256: lastCdnSha256,
      ...(isCompiledSource ? { compiledAsset: fileName } : {}),
      ...(unmet ? { unmetExpectations: unmet } : {}),
      attempts,
      durationMs: Date.now() - startTime,
      reloaded: false,
      ...(lastError ? { lastError } : {}),
    };
  }

  /**
   * Sweep several routes of the bound storefront across breakpoints in one tab. Routes stay on the
   * tab's own origin; a breakpoint the sweep could not measure leaves the route unverified
   * (passed: null) instead of passing it; the tab goes back to the page it started on.
   *
   * A call sweeps only as many whole routes as its wall-clock budget covers (a route costs one
   * navigation plus one sweep cell per width); the routes left over come back as `remainingRoutes`
   * for a follow-up call, never as half-measured entries. A width whose emulation did not land is
   * measured again (bounded) before it reads unmeasured.
   */
  public async runBatchMatrix(
    target: BrowserTarget,
    params: {
      routes: string[];
      breakpoints?: number[];
      /** Extra `{ w, h }` viewports swept after the width breakpoints. */
      viewports?: Array<{ w: number; h: number }>;
      tabId?: string;
    },
    options?: {
      signal?: AbortSignal;
      budgetMs?: number;
      transientAssetMaxRetries?: number;
      transientAssetRetryBackoffMs?: readonly number[];
    }
  ): Promise<Record<string, unknown>> {
    if (!params || !Array.isArray(params.routes) || params.routes.length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'routes must be a non-empty array of URLs or paths');
    }
    if (params.routes.length > 20) {
      throw new CapabilityError('INVALID_ARGUMENT', 'routes cannot exceed 20 items per batch_matrix call');
    }
    if (params.viewports !== undefined) assertSweepViewports(params.viewports);
    const tabId = this.resolveTargetTab(target, params.tabId, 'write');
    const rawBps = Array.isArray(params.breakpoints) && params.breakpoints.length > 0
      ? params.breakpoints
      : DEFAULT_SWEEP_BREAKPOINTS.map((bp) => bp.width);
    const widthBreakpoints: ResponsiveBreakpointOption[] = rawBps.map((w) => {
      if (typeof w !== 'number' || !Number.isFinite(w) || w < 240 || w > 3840) {
        throw new CapabilityError('INVALID_ARGUMENT', `Invalid breakpoint width ${String(w)} (must be 240..3840)`);
      }
      const width = Math.round(w);
      return {
        id: `bp-${width}`,
        name: `Width ${width}px`,
        width,
        height: DEFAULT_SWEEP_BREAKPOINTS.find((bp) => bp.width === width)?.height ?? (width < 768 ? 812 : (width < 1024 ? 1024 : 900)),
        mobile: width < 768,
        deviceScaleFactor: width < 768 ? 2 : 1,
      };
    });
    const customBreakpoints: ResponsiveBreakpointOption[] = resolveSweepBreakpoints(widthBreakpoints, params.viewports);
    const initialUrl = await this.getLiveTabUrl(tabId).catch(() => '');
    let baseOrigin = '';
    try {
      if (initialUrl) baseOrigin = new URL(initialUrl).origin;
    } catch {}
    if (!baseOrigin || !/^https?:/.test(baseOrigin)) {
      throw new CapabilityError('INVALID_ARGUMENT', 'batch_matrix needs the bound tab on an http(s) storefront page to resolve routes against');
    }
    // A theme preview (Haravan `themeid`, Shopify `preview_theme_id`) is part of the page the caller
    // is reviewing: a route that names none keeps it, or the sweep would measure the live theme.
    const previewParams: Array<[string, string]> = [];
    for (const key of ['themeid', 'preview_theme_id']) {
      const value = new URL(initialUrl).searchParams.get(key);
      if (value) previewParams.push([key, value]);
    }
    // Validate every route before navigating anywhere: a refused route never leaves the tab moved.
    const resolved = params.routes.map((rawRoute) => {
      if (typeof rawRoute !== 'string' || !rawRoute.trim()) {
        throw new CapabilityError('INVALID_ARGUMENT', 'Each route must be a non-empty string');
      }
      const trimmed = rawRoute.trim();
      let url: URL;
      try {
        url = new URL(trimmed, baseOrigin);
      } catch {
        throw new CapabilityError('INVALID_ARGUMENT', `Route is not a valid URL or path: ${trimmed}`);
      }
      if (url.origin !== baseOrigin) {
        throw new CapabilityError('INVALID_ARGUMENT', `Route ${trimmed} leaves the storefront origin ${baseOrigin}; batch_matrix only sweeps the bound store`);
      }
      for (const [key, value] of previewParams) {
        if (!url.searchParams.has(key)) url.searchParams.set(key, value);
      }
      return { route: trimmed, url: url.href };
    });
    const budgetMs = options?.budgetMs ?? BATCH_MATRIX_BUDGET_MS;
    const routesThisCall = batchRoutesWithinBudget(resolved.length, customBreakpoints.length, budgetMs);
    const maxTransientRetries = Math.max(0, Math.floor(options?.transientAssetMaxRetries ?? 2));
    const transientBackoffs =
      Array.isArray(options?.transientAssetRetryBackoffMs) && options.transientAssetRetryBackoffMs.length > 0
        ? options.transientAssetRetryBackoffMs
        : [750, 1500];
    const waitBackoff = async (delayMs: number): Promise<void> => {
      if (options?.signal?.aborted) return;
      if (!(delayMs > 0)) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return;
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          options?.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        options?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    };
    const readNetCursor = async (): Promise<number | undefined> => {
      if (typeof this.host.getNetworkLog !== 'function') return undefined;
      try {
        const res = await this.host.getNetworkLog(tabId, { paneId: 'desktop', limit: 1, includeHeaders: false });
        return typeof res?.highestSeq === 'number' && Number.isInteger(res.highestSeq) && res.highestSeq >= 0
          ? res.highestSeq
          : undefined;
      } catch {
        return undefined;
      }
    };
    const readRouteAssetErrors = async (routeUrl: string, sinceSeq?: number) => {
      let netEntries: unknown[] = [];
      if (typeof this.host.getNetworkLog === 'function') {
        try {
          const res = await this.host.getNetworkLog(tabId, {
            paneId: 'desktop',
            ...(sinceSeq !== undefined ? { sinceSeq } : {}),
            status: 'error',
            includeHeaders: false,
            limit: 100,
          });
          netEntries = Array.isArray(res?.entries) ? res.entries : [];
        } catch {
          netEntries = [];
        }
      }
      const diagFailures = typeof this.host.getDiagnostics === 'function'
        ? (this.host.getDiagnostics(tabId)?.failures ?? [])
        : [];
      const netAsFailures = extractNetworkLogThemeAssetFailures(netEntries, routeUrl);
      const transient = extractTransientThemeAssetFailures([...diagFailures, ...netEntries], routeUrl);
      const allAssetFailures = extractCorrelatableAssetFailures([...diagFailures, ...netAsFailures], routeUrl);
      const transientUrls = new Set(transient.map((t) => t.url));
      const nonTransient = allAssetFailures.filter((f) => {
        const clean = String(f.url || '').split(/[?#]/)[0] || '';
        return !transientUrls.has(clean);
      });
      return { transient, nonTransient };
    };
    const startedAt = Date.now();
    const perWidthScript = LayoutIntegrityEngine.getBrowserScanScript('sweep', { skipLayoutShift: true });
    const readBreakpoints = (sweep: Record<string, unknown> | undefined): Record<string, Record<string, unknown>> =>
      sweep && typeof sweep.breakpoints === 'object' && sweep.breakpoints !== null
        ? (sweep.breakpoints as Record<string, Record<string, unknown>>)
        : {};
    const routeResults: Array<Record<string, unknown>> = [];
    let failedRouteCount = 0;
    let unmeasuredRouteCount = 0;
    try {
      for (const { route, url } of resolved.slice(0, routesThisCall)) {
        if (options?.signal?.aborted) {
          throw Object.assign(
            new Error(`batch_matrix stopped before '${route}': the invocation was aborted after ${routeResults.length} of ${resolved.length} routes`),
            { name: 'AbortError', code: 'ABORTED' }
          );
        }
        if (routeResults.length > 0) {
          const elapsed = Date.now() - startedAt;
          const nextRouteMs = Math.max(elapsed / routeResults.length, BATCH_ROUTE_NAV_COST_MS + customBreakpoints.length * BATCH_CELL_COST_MS);
          if (elapsed + nextRouteMs > budgetMs) break;
        }
        let initialTransient: TransientThemeAssetFailure[] | undefined;
        let finalTransient: TransientThemeAssetFailure[] = [];
        let nonTransientAssetFailures: Array<{ url: string; status?: number; errorText?: string }> = [];
        const appliedBackoffs: number[] = [];

        for (let attempt = 0; ; attempt++) {
          const sinceSeq = await readNetCursor();
          const currentUrl = await this.getLiveTabUrl(tabId).catch(() => '');
          if (attempt === 0) {
            if (url !== currentUrl) {
              await this.navigate(target, url, tabId);
            }
          } else if (url !== currentUrl) {
            await this.navigate(target, url, tabId);
          } else {
            await this.reload(target, tabId);
          }
          const observed = await readRouteAssetErrors(url, sinceSeq);
          finalTransient = observed.transient;
          nonTransientAssetFailures = observed.nonTransient;
          if (finalTransient.length === 0) break;
          if (!initialTransient) initialTransient = finalTransient;
          if (attempt >= maxTransientRetries || options?.signal?.aborted) break;
          const delayMs = Math.max(0, transientBackoffs[attempt] ?? transientBackoffs[transientBackoffs.length - 1] ?? 1500);
          appliedBackoffs.push(delayMs);
          await waitBackoff(delayMs);
        }

        const transientAssetRetry =
          appliedBackoffs.length > 0 || finalTransient.length > 0
            ? {
                retried: appliedBackoffs.length > 0,
                attempts: appliedBackoffs.length,
                maxRetries: maxTransientRetries,
                recovered: finalTransient.length === 0,
                backoffMs: appliedBackoffs,
                ...(finalTransient.length > 0 ? { reasonCode: TRANSIENT_ASSET_5XX_CODE } : {}),
                initialErrors: initialTransient ?? finalTransient,
                finalErrors: finalTransient,
              }
            : undefined;

        const bpMap = readBreakpoints(await this.responsiveCheck({ tabId, customBreakpoints, perWidthScript }, target));
        let retries = 0;
        while (retries < BATCH_EMULATION_RETRIES) {
          const notApplied = customBreakpoints.filter((bp) => bpMap[bp.id]?.emulationApplied === false);
          if (notApplied.length === 0) break;
          retries += 1;
          Object.assign(bpMap, readBreakpoints(await this.responsiveCheck({ tabId, customBreakpoints: notApplied, perWidthScript }, target)));
        }
        const verdict = batchRouteVerdict(bpMap, customBreakpoints.length);
        const routePassed: boolean | null =
          finalTransient.length > 0 || nonTransientAssetFailures.length > 0
            ? false
            : verdict.passed;
        if (routePassed === false) failedRouteCount += 1;
        else if (routePassed === null) unmeasuredRouteCount += 1;
        routeResults.push({
          route,
          url,
          passed: routePassed,
          ...(finalTransient.length > 0 ? { reasonCode: TRANSIENT_ASSET_5XX_CODE } : {}),
          ...(transientAssetRetry ? { transientAssetRetry } : {}),
          ...(nonTransientAssetFailures.length > 0 ? { assetFailures: nonTransientAssetFailures } : {}),
          ...(verdict.unmeasured.length ? { unmeasured: verdict.unmeasured } : {}),
          ...(retries > 0 ? { emulationRetries: retries } : {}),
          breakpoints: bpMap,
        });
      }
    } finally {
      // Leave the tab where the caller had it.
      const nowUrl = await this.getLiveTabUrl(tabId).catch(() => '');
      if (initialUrl && nowUrl !== initialUrl) {
        await this.navigate(target, initialUrl, tabId).catch(() => undefined);
      }
    }
    const remainingRoutes = resolved.slice(routeResults.length).map((entry) => entry.route);
    return {
      ok: true,
      // Routes not yet swept leave the batch unverified: a green partial run is not a green batch.
      passed: failedRouteCount > 0 ? false : (unmeasuredRouteCount > 0 || remainingRoutes.length > 0) ? null : true,
      tabId,
      // The settled generation of the page the tab is back on: the transport moves the session's
      // authority onto it, as it does after navigate, so the next write call is not stale.
      documentGeneration: this.host.getDocumentGeneration ? this.host.getDocumentGeneration(tabId) : undefined,
      routesRequested: resolved.length,
      routesScanned: routeResults.length,
      partial: remainingRoutes.length > 0,
      ...(remainingRoutes.length > 0 ? { remainingRoutes } : {}),
      breakpoints: customBreakpoints.map((b) => b.width),
      failedRouteCount,
      unmeasuredRouteCount,
      routes: routeResults,
    };
  }

  private assertCurrent(target: BrowserTarget): void {
    if (this.host.isCurrentTarget && !this.host.isCurrentTarget(target)) throw new CapabilityError('TARGET_STALE', 'Browser target no longer matches the current tab document', staleDetails('dom-drift', { tabId: target.tabId }));
  }
}

function assertTarget(target: BrowserTarget, allowMissingTab = false): void {
  if (!target || typeof target !== 'object') {
    throw new CapabilityError('TARGET_REQUIRED', 'Browser target is required');
  }
  if (!target.projectId || !target.workspaceId || !target.runtimeId) {
    throw new CapabilityError('TARGET_REQUIRED', 'Browser target projectId, workspaceId, and runtimeId are required');
  }
  if (!allowMissingTab && !target.tabId) {
    throw new CapabilityError('TARGET_REQUIRED', 'Browser target tabId is required');
  }
  if (!Number.isInteger(target.browserEpoch) || target.browserEpoch < 1 || !Number.isInteger(target.documentGeneration) || target.documentGeneration < 1) {
    throw new CapabilityError('TARGET_STALE', 'Browser target epoch and document generation are required', staleDetails('dom-drift'));
  }
}

function limit(value: string, max: number): string { return value.length > max ? `${value.slice(0, max)}...[truncated:${digestText(value).slice(0, 12)}]` : value; }
export function computePixelDiff(
  img1Buffer: Buffer,
  img2Buffer: Buffer,
  tolerancePercent = 5.0,
  maskBoxes: Array<{ x: number; y: number; width: number; height: number }> = []
): {
  match: boolean;
  mismatchPercentage: number;
  diffPixels: number;
  totalPixels: number;
  dimensionsMatch: boolean;
  diffBoundingBoxes: Array<{ x: number; y: number; width: number; height: number; pixelCount: number }>;
  /**
   * Best-effort visual evidence: the target raster dimmed with every differing
   * 32px cluster (plus raster edges lost to a dimension mismatch) highlighted
   * in magenta, PNG-encoded. Present only when pixels differed and a bitmap
   * encoder is available; the diff counts and boxes above are always reported.
   */
  diffOverlayPng?: Buffer;
} {
  if (typeof tolerancePercent !== 'number' || !Number.isFinite(tolerancePercent) || tolerancePercent < 0 || tolerancePercent > 100) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Tolerance must be a finite number between 0 and 100');
  }

  let size1 = { width: 0, height: 0 };
  let size2 = { width: 0, height: 0 };
  let bitmap1: Buffer | null = null;
  let bitmap2: Buffer | null = null;

  type NativeImageApi = {
    createFromBuffer: (buf: Buffer) => { getSize(): { width: number; height: number }; isEmpty(): boolean; getBitmap(): Buffer };
    createFromBitmap?: (bitmap: Buffer, options: { width: number; height: number }) => { toPNG(): Buffer; isEmpty(): boolean };
  };
  let nativeImageApi: NativeImageApi | undefined;

  const isMasked = (x: number, y: number): boolean => {
    for (let i = 0; i < maskBoxes.length; i++) {
      const box = maskBoxes[i];
      if (box && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height) {
        return true;
      }
    }
    return false;
  };

  const countMaskedPixels = (w: number, h: number): number => {
    if (maskBoxes.length === 0) return 0;
    if (maskBoxes.length === 1) {
      const box = maskBoxes[0];
      if (!box) return 0;
      const x0 = Math.max(0, Math.ceil(box.x));
      const y0 = Math.max(0, Math.ceil(box.y));
      const x1 = Math.min(w, Math.ceil(box.x + box.width));
      const y1 = Math.min(h, Math.ceil(box.y + box.height));
      return x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
    }
    let masked = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (isMasked(x, y)) masked++;
      }
    }
    return masked;
  };

  try {
    const electronModule = require('electron') as { nativeImage?: NativeImageApi };
    const nativeImage = electronModule && electronModule.nativeImage;
    if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') {
      throw new Error('Electron nativeImage is unavailable');
    }
    nativeImageApi = nativeImage;
    const nImg1 = nativeImage.createFromBuffer(img1Buffer);
    size1 = nImg1.getSize();
    if (!nImg1.isEmpty()) bitmap1 = nImg1.getBitmap();
    if (img1Buffer.length > 0 && img1Buffer.equals(img2Buffer)) {
      if (!bitmap1 || size1.width <= 0 || size1.height <= 0) {
        throw new CapabilityError('INVALID_ARGUMENT', 'Failed to decode one or both PNG images into raw pixel bitmaps');
      }
      const totalPixels = Math.max(0, size1.width * size1.height - countMaskedPixels(size1.width, size1.height));
      return {
        match: true,
        mismatchPercentage: 0,
        diffPixels: 0,
        totalPixels,
        dimensionsMatch: true,
        diffBoundingBoxes: [],
      };
    }
    const nImg2 = nativeImage.createFromBuffer(img2Buffer);
    size2 = nImg2.getSize();
    if (!nImg2.isEmpty()) bitmap2 = nImg2.getBitmap();
  } catch (err: unknown) {
    if (err instanceof CapabilityError) throw err;
    throw new CapabilityError('CAPABILITY_NOT_FOUND', `Electron nativeImage decoder unavailable for visual diff: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!bitmap1 || !bitmap2 || size1.width <= 0 || size1.height <= 0 || size2.width <= 0 || size2.height <= 0) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Failed to decode one or both PNG images into raw pixel bitmaps');
  }

  const area1 = size1.width * size1.height;
  const area2 = size2.width * size2.height;
  const minW = Math.min(size1.width, size2.width);
  const minH = Math.min(size1.height, size2.height);
  const overlapArea = minW * minH;
  let totalPixels = area1 + area2 - overlapArea;
  let diffPixels = 0;
  const dimensionsMatch = size1.width === size2.width && size1.height === size2.height;
  if (dimensionsMatch && bitmap1.equals(bitmap2)) {
    return {
      match: true,
      mismatchPercentage: 0,
      diffPixels: 0,
      totalPixels: Math.max(0, totalPixels - countMaskedPixels(minW, minH)),
      dimensionsMatch: true,
      diffBoundingBoxes: [],
    };
  }
  if (!dimensionsMatch) {
    diffPixels += (area1 + area2 - 2 * overlapArea);
  }

  // Grid clustering for diff bounding boxes (32x32 blocks)
  const blockSize = 32;
  const gridW = Math.ceil(minW / blockSize);
  const gridH = Math.ceil(minH / blockSize);
  const gridCounts = new Uint32Array(gridW * gridH);

  const colorThreshold = Math.max(0.01, Math.min(0.5, tolerancePercent / 100));
  const thresholdNorm = colorThreshold * 441.67;
  const thresholdSq = thresholdNorm * thresholdNorm;
  const aaNorm = Math.max(colorThreshold * 4.2, 0.45) * 441.67;
  const aaMaxSq = aaNorm * aaNorm;
  const w1 = size1.width;
  const w2 = size2.width;
  const hasMasks = maskBoxes.length > 0;
  const EDGE_OFFSETS: ReadonlyArray<readonly [number, number]> = [[0, -1], [0, 1], [-1, 0], [1, 0], [-1, -1], [1, 1], [-1, 1], [1, -1]];

  // Inline white-canvas compositing without cloning either full bitmap buffer.
  const compCh = (buf: Buffer, idx: number, ch: 0 | 1 | 2): number => {
    const a = buf[idx + 3]!;
    if (a === 255) return buf[idx + ch]!;
    if (a === 0) return 255;
    const alpha = a / 255;
    return Math.round(buf[idx + ch]! * alpha + 255 * (1 - alpha));
  };

  const u32_1 = (bitmap1.byteOffset & 3) === 0 && bitmap1.byteLength >= area1 * 4
    ? new Uint32Array(bitmap1.buffer, bitmap1.byteOffset, area1)
    : null;
  const u32_2 = (bitmap2.byteOffset & 3) === 0 && bitmap2.byteLength >= area2 * 4
    ? new Uint32Array(bitmap2.buffer, bitmap2.byteOffset, area2)
    : null;

  for (let y = 0; y < minH; y++) {
    const row1 = y * w1;
    const row2 = y * w2;
    for (let x = 0; x < minW; x++) {
      if (hasMasks && isMasked(x, y)) {
        totalPixels = Math.max(0, totalPixels - 1);
        continue;
      }
      const p1 = row1 + x;
      const p2 = row2 + x;
      if (u32_1 && u32_2 && u32_1[p1] === u32_2[p2]) {
        continue;
      }
      const idx1 = p1 * 4;
      const idx2 = p2 * 4;
      const r1 = compCh(bitmap1, idx1, 0);
      const g1 = compCh(bitmap1, idx1, 1);
      const b1 = compCh(bitmap1, idx1, 2);

      const r2 = compCh(bitmap2, idx2, 0);
      const g2 = compCh(bitmap2, idx2, 1);
      const b2 = compCh(bitmap2, idx2, 2);

      const rDiff = r1 - r2;
      const gDiff = g1 - g2;
      const bDiff = b1 - b2;
      const colorDeltaSq = rDiff * rDiff + gDiff * gDiff + bDiff * bDiff;
      if (colorDeltaSq > thresholdSq) {
        // Antialiased edge detection and subpixel font rendering jitter filter
        let isAntialiased = false;

        // 1. Check if an adjacent 1px neighbor in image1 matches image2 or vice versa within colorThreshold
        if (colorDeltaSq <= aaMaxSq) {
          for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= minH) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              if (nx >= 0 && nx < minW) {
                const nIdx1 = (ny * w1 + nx) * 4;
                const nr1 = compCh(bitmap1, nIdx1, 0) - r2;
                const ng1 = compCh(bitmap1, nIdx1, 1) - g2;
                const nb1 = compCh(bitmap1, nIdx1, 2) - b2;

                const nIdx2 = (ny * w2 + nx) * 4;
                const nr2 = r1 - compCh(bitmap2, nIdx2, 0);
                const ng2 = g1 - compCh(bitmap2, nIdx2, 1);
                const nb2 = b1 - compCh(bitmap2, nIdx2, 2);

                if (
                  nr1 * nr1 + ng1 * ng1 + nb1 * nb1 <= thresholdSq ||
                  nr2 * nr2 + ng2 * ng2 + nb2 * nb2 <= thresholdSq
                ) {
                  isAntialiased = true;
                  break;
                }
              }
            }
            if (isAntialiased) break;
          }

          if (isAntialiased) {
            continue;
          }

          // 2. Luminance edge contrast filter for font rendering boundaries
          const l1 = (r1 * 299 + g1 * 587 + b1 * 114) / 1000;
          const l2 = (r2 * 299 + g2 * 587 + b2 * 114) / 1000;
          let isEdge = false;

          for (let i = 0; i < EDGE_OFFSETS.length; i++) {
            const [dx, dy] = EDGE_OFFSETS[i]!;
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && nx < minW && ny >= 0 && ny < minH) {
              const n1 = (ny * w1 + nx) * 4;
              const n2 = (ny * w2 + nx) * 4;
              const nl1 = (compCh(bitmap1, n1, 0) * 299 + compCh(bitmap1, n1, 1) * 587 + compCh(bitmap1, n1, 2) * 114) / 1000;
              const nl2 = (compCh(bitmap2, n2, 0) * 299 + compCh(bitmap2, n2, 1) * 587 + compCh(bitmap2, n2, 2) * 114) / 1000;
              if (Math.abs(l1 - nl1) > 16 || Math.abs(l2 - nl2) > 16) {
                isEdge = true;
                break;
              }
            }
          }

          if (isEdge) {
            continue;
          }
        }

        diffPixels++;
        const gx = (x / blockSize) | 0;
        const gy = (y / blockSize) | 0;
        const gIdx = gy * gridW + gx;
        gridCounts[gIdx] = (gridCounts[gIdx] || 0) + 1;
      }
    }
  }

  const diffBoundingBoxes: Array<{ x: number; y: number; width: number; height: number; pixelCount: number }> = [];
  for (let gy = 0; gy < gridH; gy++) {
    for (let gx = 0; gx < gridW; gx++) {
      const count = gridCounts[gy * gridW + gx]!;
      if (count > 4) {
        diffBoundingBoxes.push({
          x: gx * blockSize,
          y: gy * blockSize,
          width: Math.min(blockSize, minW - gx * blockSize),
          height: Math.min(blockSize, minH - gy * blockSize),
          pixelCount: count,
        });
      }
    }
  }

  // Evidence overlay: the target raster at 40% brightness with each differing
  // 32px cluster marked in magenta. Channel order never reaches the caller —
  // magenta writes the same value whether the bitmap is BGRA or RGBA — so the
  // blend is order-agnostic. Rows outside the overlap carry the raster-edge
  // diff a dimension mismatch reports, so they are marked too.
  let diffOverlayPng: Buffer | undefined;
  if (diffPixels > 0 && typeof nativeImageApi?.createFromBitmap === 'function') {
    try {
      const overlayW = size1.width;
      const overlayH = size1.height;
      const overlay = Buffer.alloc(overlayW * overlayH * 4);
      for (let i = 0; i < overlay.length; i += 4) {
        overlay[i] = Math.round(compCh(bitmap1, i, 0) * 0.4);
        overlay[i + 1] = Math.round(compCh(bitmap1, i, 1) * 0.4);
        overlay[i + 2] = Math.round(compCh(bitmap1, i, 2) * 0.4);
        overlay[i + 3] = 255;
      }
      const blendMagenta = (px: number, alpha: number): void => {
        overlay[px] = Math.round(overlay[px]! * (1 - alpha) + 255 * alpha);
        overlay[px + 1] = Math.round(overlay[px + 1]! * (1 - alpha));
        overlay[px + 2] = Math.round(overlay[px + 2]! * (1 - alpha) + 255 * alpha);
        overlay[px + 3] = 255;
      };
      const paintBox = (box: { x: number; y: number; width: number; height: number }): void => {
        const x0 = Math.max(0, box.x);
        const y0 = Math.max(0, box.y);
        const x1 = Math.min(overlayW, box.x + box.width);
        const y1 = Math.min(overlayH, box.y + box.height);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const nearEdge = x - x0 < 2 || x1 - 1 - x < 2 || y - y0 < 2 || y1 - 1 - y < 2;
            blendMagenta((y * overlayW + x) * 4, nearEdge ? 0.85 : 0.4);
          }
        }
      };
      for (const box of diffBoundingBoxes) paintBox(box);
      for (let y = 0; y < overlayH; y++) {
        for (let x = 0; x < overlayW; x++) {
          if (x >= minW || y >= minH) blendMagenta((y * overlayW + x) * 4, 0.4);
        }
      }
      const overlayImg = nativeImageApi.createFromBitmap(overlay, { width: overlayW, height: overlayH });
      const encoded = overlayImg && typeof overlayImg.toPNG === 'function' && !overlayImg.isEmpty() ? overlayImg.toPNG() : undefined;
      if (encoded && encoded.length > 0) diffOverlayPng = encoded;
    } catch {
      // Best-effort: the overlay is evidence about a verdict already measured.
      // A bitmap encoder that cannot build it never revokes the verdict.
    }
  }

  const mismatchPct = totalPixels > 0 ? (diffPixels / totalPixels) * 100 : 0;
  const roundedMismatch = Math.round(mismatchPct * 100) / 100;
  return {
    match: mismatchPct <= tolerancePercent,
    mismatchPercentage: roundedMismatch,
    diffPixels,
    totalPixels,
    dimensionsMatch,
    diffBoundingBoxes: diffBoundingBoxes.slice(0, 50),
    ...(diffOverlayPng ? { diffOverlayPng } : {}),
  };
}

export const SCREENSHOT_MAX_WIDTH_MIN = 320;
export const SCREENSHOT_MAX_WIDTH_MAX = 3840;
export const SCREENSHOT_AUTO_JPEG_THRESHOLD_BYTES = 400 * 1024;
export const SCREENSHOT_AUTO_JPEG_DEFAULT_QUALITY = 82;
export const SCREENSHOT_AUTO_JPEG_MIN_SAVINGS_RATIO = 0.2;

export interface ScreenshotNativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): ScreenshotNativeImageLike;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
}

export interface ScreenshotNativeImageApi {
  createFromBuffer(buffer: Buffer): ScreenshotNativeImageLike;
}

export interface OptimizeScreenshotOptions {
  /** Explicit format requested by caller; when omitted (and saveTo is not *.png), PNG > 400 KB may auto-convert to JPEG. */
  requestedFormat?: 'png' | 'jpeg';
  /** Current encoding of `buffer`. */
  currentFormat: 'png' | 'jpeg';
  /** JPEG quality (1-100 or 0-1); defaults to 82 for Auto-JPEG. */
  quality?: number;
  /** Opt-in max width in px; clamped to 320..3840, preserving aspect ratio without upscaling. */
  maxWidth?: number;
  /** Target save path; when ending in `.png` and `requestedFormat` is omitted, keeps PNG 100%. */
  saveTo?: string;
  /** Byte threshold above which Auto-JPEG evaluates PNG -> JPEG conversion (default 400 KB). */
  autoJpegThresholdBytes?: number;
  /** Minimum fractional byte savings required for Auto-JPEG (default 0.20 = 20%). */
  autoJpegMinSavingsRatio?: number;
  /** Injectable Electron nativeImage API for deterministic unit testing. */
  nativeImage?: ScreenshotNativeImageApi;
}

export interface OptimizeScreenshotResult {
  buffer: Buffer;
  format: 'png' | 'jpeg';
  mimeType: 'image/png' | 'image/jpeg';
  resized: boolean;
  autoJpegApplied: boolean;
  width?: number;
  height?: number;
  originalBytes: number;
  outputBytes: number;
  fallbackReason?: string;
}

export function clampScreenshotMaxWidth(maxWidth: unknown): number | undefined {
  if (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth) || maxWidth <= 0) return undefined;
  return Math.max(SCREENSHOT_MAX_WIDTH_MIN, Math.min(SCREENSHOT_MAX_WIDTH_MAX, Math.round(maxWidth)));
}

function normalizeScreenshotQuality(quality: unknown, fallback = SCREENSHOT_AUTO_JPEG_DEFAULT_QUALITY): number {
  if (typeof quality !== 'number' || !Number.isFinite(quality) || quality <= 0) return fallback;
  const scaled = quality <= 1 ? quality * 100 : quality;
  return Math.max(1, Math.min(100, Math.round(scaled)));
}

function loadElectronNativeImage(): ScreenshotNativeImageApi | undefined {
  try {
    const electronModule = require('electron') as { nativeImage?: ScreenshotNativeImageApi };
    if (electronModule?.nativeImage && typeof electronModule.nativeImage.createFromBuffer === 'function') {
      return electronModule.nativeImage;
    }
  } catch {
    // Non-Electron runtime (e.g. plain Node unit test).
  }
  return undefined;
}

/**
 * Applies opt-in `maxWidth` downscaling (`320..3840`, aspect-ratio preserving) and smart Auto-JPEG
 * compression (PNG > 400 KB -> JPEG q=82 when JPEG is >= 20% smaller and caller did not force PNG
 * via `format: 'png'` or `saveTo: '*.png'`).
 */
export function optimizeScreenshotBuffer(
  buffer: Buffer,
  options: OptimizeScreenshotOptions
): OptimizeScreenshotResult {
  const clampedMaxWidth = clampScreenshotMaxWidth(options.maxWidth);
  const saveToForcesPng =
    options.requestedFormat === undefined &&
    typeof options.saveTo === 'string' &&
    /\.png$/i.test(options.saveTo.trim());
  const pngForced = options.requestedFormat === 'png' || saveToForcesPng;
  const allowAutoJpeg =
    options.requestedFormat === undefined &&
    !pngForced &&
    options.currentFormat === 'png';
  const thresholdBytes =
    typeof options.autoJpegThresholdBytes === 'number' && Number.isFinite(options.autoJpegThresholdBytes) && options.autoJpegThresholdBytes >= 0
      ? options.autoJpegThresholdBytes
      : SCREENSHOT_AUTO_JPEG_THRESHOLD_BYTES;
  const minSavingsRatio =
    typeof options.autoJpegMinSavingsRatio === 'number' && Number.isFinite(options.autoJpegMinSavingsRatio)
      ? Math.max(0, Math.min(1, options.autoJpegMinSavingsRatio))
      : SCREENSHOT_AUTO_JPEG_MIN_SAVINGS_RATIO;
  const effectiveQuality = normalizeScreenshotQuality(options.quality, SCREENSHOT_AUTO_JPEG_DEFAULT_QUALITY);

  const unchanged = (): OptimizeScreenshotResult => ({
    buffer,
    format: options.currentFormat,
    mimeType: options.currentFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
    resized: false,
    autoJpegApplied: false,
    originalBytes: buffer.length,
    outputBytes: buffer.length,
  });

  if (buffer.length === 0) return unchanged();
  if (clampedMaxWidth === undefined && (!allowAutoJpeg || buffer.length <= thresholdBytes)) {
    return unchanged();
  }

  const nativeImageApi = options.nativeImage ?? loadElectronNativeImage();
  if (!nativeImageApi || typeof nativeImageApi.createFromBuffer !== 'function') {
    return unchanged();
  }

  let img: ScreenshotNativeImageLike;
  try {
    img = nativeImageApi.createFromBuffer(buffer);
    if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) {
      return unchanged();
    }
  } catch {
    return unchanged();
  }

  let size = typeof img.getSize === 'function' ? img.getSize() : { width: 0, height: 0 };
  let workingBuffer = buffer;
  let workingFormat: 'png' | 'jpeg' = options.currentFormat;
  let resized = false;
  let autoJpegApplied = false;
  let fallbackReason: string | undefined;

  if (clampedMaxWidth !== undefined && size.width > clampedMaxWidth && typeof img.resize === 'function') {
    try {
      const scaled = img.resize({ width: clampedMaxWidth, quality: 'good' });
      if (scaled && (typeof scaled.isEmpty !== 'function' || !scaled.isEmpty())) {
        const reencoded =
          workingFormat === 'jpeg'
            ? (typeof scaled.toJPEG === 'function' ? scaled.toJPEG(effectiveQuality) : Buffer.alloc(0))
            : (typeof scaled.toPNG === 'function' ? scaled.toPNG() : Buffer.alloc(0));
        if (reencoded.length > 0) {
          img = scaled;
          size = typeof img.getSize === 'function'
            ? img.getSize()
            : { width: clampedMaxWidth, height: Math.max(1, Math.round(size.height * (clampedMaxWidth / size.width))) };
          workingBuffer = reencoded;
          resized = true;
        }
      }
    } catch {
      // Keep original buffer if resize fails.
    }
  }

  if (allowAutoJpeg && workingFormat === 'png' && workingBuffer.length > thresholdBytes && typeof img.toJPEG === 'function') {
    try {
      const jpegBuf = img.toJPEG(effectiveQuality);
      const maxAllowedBytes = workingBuffer.length * (1 - minSavingsRatio) + 1e-9;
      if (jpegBuf.length > 0 && jpegBuf.length <= maxAllowedBytes) {
        const savedPct = Math.round(((workingBuffer.length - jpegBuf.length) / workingBuffer.length) * 100);
        fallbackReason = `Auto-JPEG (PNG ${workingBuffer.length} B > ${thresholdBytes} B; JPEG q=${effectiveQuality} saved ${savedPct}%)`;
        workingBuffer = jpegBuf;
        workingFormat = 'jpeg';
        autoJpegApplied = true;
      }
    } catch {
      // Keep PNG if JPEG encoding fails.
    }
  }

  return {
    buffer: workingBuffer,
    format: workingFormat,
    mimeType: workingFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
    resized,
    autoJpegApplied,
    ...(size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : {}),
    originalBytes: buffer.length,
    outputBytes: workingBuffer.length,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}
