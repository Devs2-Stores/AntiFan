import * as crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { inspect } from 'node:util';
import { isBenchmarkEnabled, recordBenchmark } from '../benchmark/telemetry';
import {
  ClientInvocationIntent,
  MainResolvedAuthority,
  CapabilityExecutionControl,
  CapabilityDispatchRuntimeOptions,
  AuthenticatedCapabilityContext,
  canonicalDigest,
  makeControlPlaneId,
  CapabilityError,
  CapabilityRequestContext,
  ExecutionAttachmentRecord,
  CapabilityEffectPolicy,
  CapabilityRisk,
  ChildDispatchSpec,
  InvocationState,
  type McpAuditEvent,
  type TargetStaleCause,
} from '../../shared/control-plane-contracts';
import { CapabilityCatalogue } from './capability-catalogue';
import { SHARE_TAB_GUIDANCE } from '../../shared/tab-sharing';
import { describeUsableTabs } from './usable-tabs';
import { AttachmentRegistry, type PageCloseAdmission } from '../run/attachment-registry';
import { onceCloseAdmissionRelease, assertPageAdmitsWork, assertApplicationAdmitsWork } from './browser-control-port';
import { InvocationLedger } from '../session/invocation-ledger';
import {
  buildRedactedAuditTarget,
  extractAuditDomain,
  paramDigest,
  redactAuditTarget,
} from '../session/audit-sink';
import { IssueRegister } from '../session/issue-register';
import { safeErrorText } from './browser-capabilities';
import { carriesSemanticRef } from './sequence-fence';

/**
 * Renders a thrown value into a human-readable relay message. Order:
 *   1. a string `.message` carried by the thrown value (typed errors, including
 *      plain-object throws that still name their failure);
 *   2. `Error.message` verbatim — an interpreter error raised by the agent's own
 *      expression must reach the caller unmodified;
 *   3. `String(err)` for primitives and objects with a meaningful toString;
 *   4. `util.inspect` when the string form is the content-free '[object Object]',
 *      so a plain-object throw still relays its shape instead of nothing.
 */
function relayErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const message = err.message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  if (err instanceof Error) return typeof err.message === 'string' && err.message ? err.message : err.name;
  const text = safeErrorText(err);
  if (text === '[object Object]' || text === 'UNKNOWN_ERROR') {
    try {
      return inspect(err, { depth: 3, breakLength: 200 });
    } catch {
      return text;
    }
  }
  return text;
}

export interface RelayedFailure {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  /** True when repeating the same call (after `retryAfterMs`, when given) can succeed without a change of arguments. */
  retryable: boolean;
  retryAfterMs?: number;
}

/** Codes whose refusal is transient: the same call can succeed later without a change of arguments. */
const TRANSIENT_FAILURE_CODES: Record<string, true> = {
  TARGET_BUSY_DRAINING: true, ACTIVATION_DEFERRED_USER_INPUT: true,
  WAIT_ABORTED: true, CAPTURE_TIMEOUT: true, CAPTURE_FRAME_STARVATION: true,
};

/**
 * Retry advice for a failure code. A raising site that states `details.retryable` /
 * `details.retryAfterMs` wins; otherwise the code table decides: drain and timeout refusals are
 * transient, a stale target is retryable only when it is recoverable (the document drifted or
 * navigated, or the site flagged `canRebind`), and an anti-bot latch is retryable once its own
 * `retryAfterMs` says when.
 */
function retryAdviceFor(code: string, details: Record<string, unknown> | undefined): { retryable: boolean; retryAfterMs?: number } {
  const rawRetryAfterMs = details?.retryAfterMs;
  const retryAfterMs = typeof rawRetryAfterMs === 'number' && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs >= 0 ? Math.round(rawRetryAfterMs) : undefined;
  const explicit = details?.retryable;
  const retryable = typeof explicit === 'boolean'
    ? explicit
    : TRANSIENT_FAILURE_CODES[code] === true
      || (code === 'TARGET_STALE' && (details?.canRebind === true || details?.cause === 'dom-drift' || details?.cause === 'navigated-away'))
      || (code === 'ANTI_BOT_CHALLENGE' && retryAfterMs !== undefined);
  return { retryable, ...(retryable && retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}

/**
 * The wire shape of a thrown value: its own string `code` and plain-object `details`
 * survive, whatever class carried them (a `CapabilityError`, a capture or host error
 * that only shares the `code`/`details` shape, or a plain object). Only a throw that
 * names no code of its own is labelled `CAPABILITY_ERROR`.
 */
export function describeRelayedFailure(err: unknown): RelayedFailure {
  const typed = err as { code?: unknown; details?: unknown } | null | undefined;
  const code = typed && typeof typed === 'object' && typeof typed.code === 'string' && typed.code ? typed.code : 'CAPABILITY_ERROR';
  const rawDetails = typed && typeof typed === 'object' ? typed.details : undefined;
  const plainDetails = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
    ? (rawDetails as Record<string, unknown>)
    : undefined;
  const message = relayErrorMessage(err);
  // Every stale-target refusal reaches the wire with a machine-readable cause, whichever site raised it.
  const staleCause = code === 'TARGET_STALE' ? classifyTargetStale(plainDetails, message) : undefined;
  const details = staleCause !== undefined && staleCause !== plainDetails?.cause
    ? { ...(plainDetails ?? {}), cause: staleCause }
    : plainDetails;
  return { code, message, ...(details ? { details } : {}), ...retryAdviceFor(code, details) };
}

const TARGET_STALE_CAUSES: ReadonlySet<string> = new Set<TargetStaleCause>(['dom-drift', 'tab-gone', 'poisoned', 'unowned', 'closing', 'navigated-away', 'aborted']);

/**
 * Why a `TARGET_STALE` refusal happened. An explicit `details.cause` set by the raising site
 * wins; otherwise the evidence the site attached (document generations, poison record, close
 * reservation) decides, then the wording. A refusal with no document-identity evidence means
 * the target itself is unavailable.
 */
export function classifyTargetStale(details: Record<string, unknown> | undefined, message: string): TargetStaleCause {
  const explicit = details?.cause;
  if (typeof explicit === 'string' && TARGET_STALE_CAUSES.has(explicit)) return explicit as TargetStaleCause;
  if (details?.reservedForClose === true || details?.closeReservationUnreadable === true || details?.applicationQuitting === true) return 'closing';
  if (details?.poisonedAt !== undefined) return 'poisoned';
  if (details?.targetDocumentGeneration !== undefined || details?.liveDocumentGeneration !== undefined) return 'dom-drift';
  if (/not owned by any (?:live )?window|not owned by any capsule/i.test(message)) return 'unowned';
  if (/was closed|closing|reserved for close|is quitting/i.test(message)) return 'closing';
  if (/navigat|route changed/i.test(message)) return 'navigated-away';
  if (/document (?:identity|generation)|dom mutation|no longer matches the current tab document/i.test(message)) return 'dom-drift';
  return 'tab-gone';
}

type EffectMarker = 'not-started' | 'effect-started' | 'effect-committed';
type EffectAcknowledgement = 'no-effect' | 'effect-possible' | 'effect-committed';

const CANONICAL_TAB_PATTERN = /^(tab-[a-zA-Z0-9_\-]+|[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)$/i;

const QA_VALIDATE_CAPABILITIES = new Set<string>([
  'theme.qa_validate',
  'anti.theme.qa_validate',
  'anti.theme.qa.validate',
  'antifan_theme_qa_validate',
]);

/**
 * Capabilities allowed to auto-resync an attachment's bound documentGeneration to the
 * live tab generation when dispatched without snapshot refs on the same origin/URL.
 * Lifecycle-fenced probes such as `browser.reload_zero_network` stay excluded so
 * stale-generation safety invariants remain fail-closed.
 */
export const AUTO_RESYNC_GENERATION_CAPABILITIES = new Set<string>([
  'anti.qa.state_matrix',
  'anti.qa.batch_matrix',
  ...QA_VALIDATE_CAPABILITIES,
  'anti.layout.compare_candidates',
  'anti.qa.variant_image_probe',
  'anti.qa.cart_contract',
]);

const SNAPSHOT_REF_KEY_SET = new Set(['ref', 'refId', 'fromRef', 'toRef', 'refOrSelector']);
const SNAPSHOT_SKIP_KEY_SET = new Set([
  'baselineRef',
  'baselineScreenshotRef',
  'baselineId',
  'screenshotRef',
  'domRef',
  'domArtifactId',
  'screenshotArtifactId',
  'artifactId',
]);

export function intentCarriesSnapshotRef(params: unknown): boolean {
  if (!params || typeof params !== 'object') return false;
  const seen = new Set<unknown>();
  const visit = (value: unknown, keyName: string | undefined, depth: number): boolean => {
    if (depth > 5 || value === null || value === undefined) return false;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return false;
      if (keyName === 'refId') return true;
      if (keyName === 'ref' && !trimmed.startsWith('artifact-') && !trimmed.startsWith('baseline-')) return true;
      return /^@e\d+/i.test(trimmed);
    }
    if (typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      return value.some((item) => visit(item, keyName, depth + 1));
    }
    const rec = value as Record<string, unknown>;
    if (carriesSemanticRef(rec)) return true;
    for (const [k, v] of Object.entries(rec)) {
      if (SNAPSHOT_SKIP_KEY_SET.has(k)) continue;
      if (SNAPSHOT_REF_KEY_SET.has(k) && typeof v === 'string' && v.trim().length > 0) {
        if (k !== 'refOrSelector' || /^@/.test(v.trim())) {
          return true;
        }
      }
      if (visit(v, k, depth + 1)) return true;
    }
    return false;
  };
  return visit(params, undefined, 0);
}

export function isSameDocumentOriginAndUrl(boundUrl: string | undefined, liveUrl: string | undefined): boolean {
  const trimmedBound = typeof boundUrl === 'string' ? boundUrl.trim() : '';
  const trimmedLive = typeof liveUrl === 'string' ? liveUrl.trim() : '';
  if (!trimmedBound || !trimmedLive) return false;
  try {
    const bound = new URL(trimmedBound);
    const live = new URL(trimmedLive);
    if (bound.origin === 'null' || live.origin === 'null') return false;
    return bound.origin === live.origin && bound.pathname === live.pathname && bound.search === live.search;
  } catch {
    const stripHash = (u: string): string => {
      const idx = u.indexOf('#');
      return idx >= 0 ? u.slice(0, idx) : u;
    };
    return stripHash(trimmedBound) === stripHash(trimmedLive);
  }
}

export function isSameDocumentOrigin(boundUrl: string | undefined, liveUrl: string | undefined): boolean {
  const trimmedBound = typeof boundUrl === 'string' ? boundUrl.trim() : '';
  const trimmedLive = typeof liveUrl === 'string' ? liveUrl.trim() : '';
  if (!trimmedBound || !trimmedLive) return false;
  try {
    const bound = new URL(trimmedBound);
    const live = new URL(trimmedLive);
    if (bound.origin === 'null' || live.origin === 'null') return false;
    return bound.origin === live.origin;
  } catch {
    return false;
  }
}

/** Answered by the transport itself (no catalogue entry): the registered capability names and their digest. */
const CATALOGUE_DIGEST_INTENT = 'catalogue.digest';

/** Expected, caller-visible failure classes — policy/validation/abort outcomes
 * that are part of the contract, not defects worth an issue-register row. */
const BENIGN_SETTLEMENT_CODES = new Set([
  'ANTI_BOT_CHALLENGE',
  'POLICY_DENIED',
  'UNAUTHENTICATED',
  'AUTHENTICATION_DENIED',
  'CAPABILITY_NOT_FOUND',
  'INVALID_ARGUMENTS',
  'INVALID_ARGUMENT',
  'SCHEMA_VALIDATION_FAILED',
  'VALIDATION_FAILED',
  'ABORTED',
  'CANCELLED',
  'PROCESS_INTERRUPTED',
]);

const AUDIT_DENIED_CODES = new Set([
  'POLICY_DENIED',
  'UNAUTHENTICATED',
  'AUTHENTICATION_DENIED',
  'REFUSED_TOOL_SURFACE',
  'PROJECT_MISMATCH',
  'WORKSPACE_MISMATCH',
  'WORKSPACE_UNBOUND',
  'OUTSIDE_WORKSPACE',
  'TERMINAL_FORBIDDEN',
  'TERMINAL_SCOPE_UNRESOLVED',
  'USER_VISIBLE_OPERATION_FORBIDDEN',
  'SHOP_IDENTITY_MISMATCH',
  'WORKSPACE_SHOP_UNBOUND',
  'URL_HOST_MISMATCH',
  'URL_THEME_MISMATCH',
  'URL_PATH_MISMATCH',
  'URL_EXPECTATION_MISSING',
  'SHEET_PROTECTED_RANGE',
  'SHEET_HEADER_PROTECTED',
  'REPLAY_DENIED',
  'ATTACHMENT_REQUIRED',
  'ATTACHMENT_INVALID',
  'ATTACHMENT_STALE',
  'LINEAGE_MISMATCH',
  'PROJECT_IDENTITY_REQUIRED',
  'DOMAIN_POLICY_DENIED',
  'SHEET_SCOPE_DENIED',
  'PROD_WRITE_CONFIRMATION_REQUIRED',
  'ENVIRONMENT_MISMATCH',
]);

function classifyAuditOutcome(
  state: InvocationState,
  code?: string,
  details?: Record<string, unknown>
): McpAuditEvent['outcome'] {
  if (details?.wouldDeny === true) return 'would-deny';
  if (state === 'unknown') return 'unknown';
  if (code && AUDIT_DENIED_CODES.has(code)) return 'denied';
  return 'failed';
}

function extractAuditParamUrl(params: unknown): string | undefined {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const rec = params as Record<string, unknown>;
  for (const key of ['url', 'targetUrl', 'expectUrl', 'href']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export interface CapabilityListItem {
  name: string;
  description: string;
  risk: string;
  inputSchema: Record<string, unknown>;
}
export interface CapabilityTransportResponse {
  ok: boolean;
  requestId: string;
  invocationId: string;
  data?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
    /** True when repeating the same call (after `retryAfterMs`, when given) can succeed without a change of arguments. */
    retryable?: boolean;
    retryAfterMs?: number;
  };
  evidence?: Record<string, unknown>;
  /** Present on a success that completed after its execution budget fired: the result is final and complete, the warning only explains the latency. */
  warning?: {
    code: string;
    message: string;
  };
  replacementAuthorityRevision?: string;
  /**
   * Set when this dispatch moved the attachment's bound tab: the call healed onto a failover
   * tab, rebound, opened the tab that is now its target, or named a tab other than the bound
   * one (`explicit-tabId`, which also carries the tab it left as `previousTabId`). Absent when
   * the binding is unchanged.
   */
  bindingChanged?: {
    oldTabId?: string;
    previousTabId?: string;
    newTabId: string;
    reason: 'heal-failover' | 'rebind' | 'open-tab' | 'explicit-tabId';
  };
  /** Terminal ledger state when known: 'completed' on success, classified state on failure, 'in_progress' for pending-cleanup. Lets callers (workflow retry gate) distinguish failed-clean from unknown/in-flight. */
  state?: InvocationState;
}

class ExecutionControlImpl implements CapabilityExecutionControl {
  private _effectStage: EffectMarker = 'not-started';
  private _cancellationAck?: EffectAcknowledgement;
  private readonly abortController = new AbortController();
  public readonly cancellationId: string;
  public cancellationSource?: 'owner' | 'subscriber' | 'timeout' | 'system';
  /**
   * Continuation token for this invocation. A pending-cleanup deadline
   * invalidates it so a late (stale) continuation cannot dispatch new child
   * work while owned resources are still held.
   */
  public continuationValid = true;

  constructor(cancellationId: string) {
    this.cancellationId = cancellationId;
  }

  get effectStage(): EffectMarker {
    return this._effectStage;
  }

  setEffectStage(stage: 'effect-started' | 'effect-committed'): void {
    if (this._effectStage === 'effect-committed') return;
    this._effectStage = stage;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  abort(source: 'owner' | 'subscriber' | 'timeout' | 'system' = 'system'): void {
    this.cancellationSource = source;
    this.abortController.abort(source);
  }

  acknowledgeCancellation(cancellationId: string, ack: EffectAcknowledgement): boolean {
    if (!this.signal.aborted || !cancellationId || cancellationId !== this.cancellationId) {
      return false;
    }
    if (ack === 'no-effect' && this._effectStage !== 'not-started') {
      return false;
    }
    if (this._cancellationAck === 'effect-committed') {
      return false;
    }
    if (this._cancellationAck === 'effect-possible' && ack === 'no-effect') {
      return false;
    }
    this._cancellationAck = ack;
    return true;
  }

  get cancellationAck(): EffectAcknowledgement | undefined {
    return this._cancellationAck;
  }
}

/**
 * Optional trait on a capability definition to explicitly declare whether
 * dispatch requires fresh-inspection document generation tracking.
 */
export interface FreshInspectionTrait {
  freshInspection?: boolean;
}

/**
 * Canonical capabilities and aliases that perform fresh inspection of the DOM,
 * accessibility snapshot, or element search tree on the attached browser target.
 *
 * Invariant:
 * - Policy effect: 'read'
 * - Risk: non-eval (risk !== 'eval')
 * - Surface: DOM / snapshot / find surface on the browser target
 *
 * Calls matching this invariant capture the document generation before and after
 * execution. If generation is stable (pre === post) and strictly advances the
 * recorded attachment generation, attachment authority safely acknowledges the drift.
 */
export const FRESH_INSPECTION_CAPABILITIES: ReadonlySet<string> = new Set([
  // Canonical DOM inspection
  'browser.dom',
  'anti.inspect.dom',
  'antifan_get_dom',
  // Accessibility snapshot inspection
  'anti.inspect.snapshot',
  'browser.snapshot',
  'anti.browser.snapshot',
  'browser.agent-snapshot',
  'antifan_agent_snapshot',
  // Element search in snapshot / DOM
  'browser.find',
  'anti.inspect.find',
  'antifan_find',
]);

/**
 * Pattern matching inspection capability names that operate on the DOM,
 * accessibility snapshot, or element search surfaces.
 */
export const FRESH_INSPECTION_NAME_PATTERN = /^(?:browser\.(?:dom|snapshot|agent-snapshot|find)|anti\.inspect\..+|antifan_(?:get_dom|agent_snapshot|find)|anti\.browser\.snapshot)(?:[._-].*)?$/;

/**
 * Determines whether a capability dispatch should be treated as a fresh inspection.
 *
 * Decision precedence:
 * 1. Policy check: must have effect 'read' and risk other than 'eval' (fail-closed).
 * 2. Explicit definition opt-in / opt-out (`freshInspection?: boolean`).
 * 3. Exact match against canonical/alias set `FRESH_INSPECTION_CAPABILITIES`.
 * 4. Structural match against `FRESH_INSPECTION_NAME_PATTERN`.
 */
export function isFreshInspectionCapability(
  name: string,
  policy?: CapabilityEffectPolicy,
  definition?: FreshInspectionTrait
): boolean {
  if (policy?.effect !== 'read' || policy.risk === 'eval') return false;

  if (definition && typeof definition.freshInspection === 'boolean') {
    return definition.freshInspection;
  }

  return FRESH_INSPECTION_CAPABILITIES.has(name) || FRESH_INSPECTION_NAME_PATTERN.test(name);
}

export class CapabilityTransportAdapter {
  private closeAdmission?: PageCloseAdmission;
  /** Rate-limit window (ms) for issue-register telemetry: one row per
   * (capability, code) per window — a 100x POLICY_DENIED burst stays one row. */
  private issueRecordWindow = new Map<string, number>();
  private static readonly ISSUE_RECORD_WINDOW_MS = 60_000;
  constructor(
    private readonly catalogue: CapabilityCatalogue,
    private readonly attachmentRegistry: AttachmentRegistry,
    private readonly ledger?: InvocationLedger
  ) {}

  /**
   * Injects the close-admission seam (see `PageCloseAdmission`). Optional: with nothing
   * injected, dispatch behaves exactly as it did before the seam existed.
   */
  setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
  }

  /**
   * Records a tab provisioned during session bootstrap (e.g. `antifan.cli.startSession`)
   * in the attachment's tab ledger so the session can close or clean up the tab it
   * created even after rebinding to another tab.
   */
  public recordSessionCreatedTab(
    attachmentId: string,
    tabId: string,
    ownerScope?: { projectId?: string; workspaceId?: string; originTerminalSessionId?: string },
  ): void {
    const cleanAttachment = typeof attachmentId === 'string' ? attachmentId.trim() : '';
    const cleanTab = typeof tabId === 'string' ? tabId.trim() : '';
    if (!cleanAttachment || !cleanTab) return;
    const scope = ownerScope?.projectId
      ? {
          projectId: ownerScope.projectId,
          workspaceId: ownerScope.workspaceId || '',
          originTerminalSessionId: ownerScope.originTerminalSessionId,
        }
      : undefined;
    try {
      this.catalogue.tabLedger.retainAttachments(this.attachmentRegistry.getActiveRecordIds());
      this.catalogue.tabLedger.prune((id) => this.catalogue.resolveTabId(id) !== undefined);
      if (scope) this.catalogue.tabLedger.bindAttachment(cleanAttachment, scope);
      this.catalogue.tabLedger.record(cleanAttachment, cleanTab, scope);
    } catch {}
  }

  list(context?: Pick<CapabilityRequestContext, 'grant'>): CapabilityListItem[] {
    return this.catalogue.list(context);
  }


  async dispatchIntent(
    intent: ClientInvocationIntent,
    runtimeOptions?: CapabilityDispatchRuntimeOptions
  ): Promise<CapabilityTransportResponse> {
    const benchEnabled = isBenchmarkEnabled();
    const benchStart = benchEnabled ? performance.now() : 0;
    const result = await this._dispatchIntentImpl(intent, runtimeOptions);
    if (benchEnabled) {
      recordBenchmark({
        surface: 'capability',
        name: 'dispatch',
        value: performance.now() - benchStart,
        extra: { capability: intent.name, ok: result.ok },
      });
    }
    return result;
  }

  private async _dispatchIntentImpl(
    intent: ClientInvocationIntent,
    runtimeOptions?: CapabilityDispatchRuntimeOptions
  ): Promise<CapabilityTransportResponse> {
    if (!intent || typeof intent !== 'object') {
      throw new CapabilityError('INVALID_ARGUMENT', 'Client invocation intent is required');
    }
    if (!intent.requestId || typeof intent.requestId !== 'string' || intent.requestId.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent requestId must be a non-empty string');
    }
    if (!intent.idempotencyKey || typeof intent.idempotencyKey !== 'string' || intent.idempotencyKey.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent idempotencyKey must be a non-empty string');
    }
    if (!intent.attachmentId || typeof intent.attachmentId !== 'string' || intent.attachmentId.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent attachmentId must be a non-empty string');
    }
    if (!intent.attachmentSecret || typeof intent.attachmentSecret !== 'string' || intent.attachmentSecret.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent attachmentSecret must be a non-empty string');
    }
    if (!intent.authorityRevision || typeof intent.authorityRevision !== 'string' || intent.authorityRevision.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent authorityRevision must be a non-empty string');
    }
    if (!intent.name || typeof intent.name !== 'string' || intent.name.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent capability name must be a non-empty string');
    }

    const startedAtMs = Date.now();

    // Step 1: Authenticate lineage
    let authResult: { record: ExecutionAttachmentRecord; authority: MainResolvedAuthority };
    try {
      authResult = this.attachmentRegistry.authenticateLineage(
        intent.attachmentId,
        intent.attachmentSecret,
        {
          authorityRevision: intent.authorityRevision,
          // Historical receipt replay runs before validateLiveExecution, so an expired attachment
          // must still pass lineage auth when a ledger replay is possible; new un-cached calls
          // are then refused with ATTACHMENT_STALE by validateLiveExecution.
          allowExpired: Boolean(this.ledger && intent.idempotencyKey),
        }
      );
    } catch (err) {
      const typed = err as { code?: string; message?: string; details?: unknown };
      const authErrorCode = typeof typed.code === 'string' && typed.code ? typed.code : 'AUTHENTICATION_DENIED';
      const authFailureInvocationId = makeControlPlaneId('invocation');
      if (this.ledger) {
        try {
          const def = this.catalogue.get(intent.name);
          const risk = def?.policy?.risk ?? def?.risk;
          if (def && risk && risk !== 'read') {
            const rawUrl = extractAuditParamUrl(intent.params);
            const redactedUrl = rawUrl ? redactAuditTarget(rawUrl) : undefined;
            const targetDomain = extractAuditDomain(redactedUrl);
            const redactedTarget = buildRedactedAuditTarget(intent.params);
            this.ledger.recordAuditEvent({
              ts: new Date().toISOString(),
              kind: 'invocation',
              invocationId: authFailureInvocationId,
              attachmentId: intent.attachmentId,
              actor: {},
              identity: {},
              action: {
                capability: intent.name,
                risk,
                paramDigest: paramDigest(intent.params ?? {}),
                ...(redactedUrl && redactedUrl.trim() ? { targetUrl: redactedUrl } : {}),
                ...(targetDomain ? { targetDomain } : {}),
                ...(redactedTarget ? { redactedTarget } : {}),
              },
              approvalId: null,
              outcome: 'denied',
              errorCode: authErrorCode,
              durationMs: Math.max(0, Date.now() - startedAtMs),
            });
          }
        } catch {}
      }
      return {
        ok: false,
        requestId: intent.requestId,
        invocationId: authFailureInvocationId,
        error: {
          code: authErrorCode,
          message: relayErrorMessage(err),
          details: typed.details,
        },
      };
    }
    const { record, authority } = authResult;

    // The proxy compares the names it advertises with the names this app registers. The answer
    // sits behind the same attachment authentication as every dispatch and reads no page state.
    if (intent.name === CATALOGUE_DIGEST_INTENT) {
      const names = this.catalogue.listAll().map((definition) => definition.name).sort();
      return {
        ok: true,
        requestId: intent.requestId,
        invocationId: makeControlPlaneId('invocation'),
        state: 'completed',
        data: {
          names,
          count: names.length,
          digest: crypto.createHash('sha256').update(names.join('\n')).digest('hex'),
        },
      };
    }

    // Step 2: Lookup capability definition and policy
    const definition = this.catalogue.get(intent.name);
    if (!definition) {
      return {
        ok: false,
        requestId: intent.requestId,
        invocationId: makeControlPlaneId('invocation'),
        error: {
          code: 'CAPABILITY_NOT_FOUND',
          message: `Capability '${intent.name}' not found in catalogue`,
          details: { catalogueMiss: true, capability: intent.name },
        },
      };
    }
    const policy = definition.policy;
    const policyDigest = policy?.policyDigest || 'unversioned';
    const policyVersion = policy?.policyVersion || 1;
    const recordedVisibility = policy?.recordedVisibility || 'public';
    const capabilityRisk: CapabilityRisk = policy?.risk ?? definition.risk;
    const shouldAudit = Boolean(this.ledger) && capabilityRisk !== 'read';
    // Pure read capabilities keep pre_dispatch / dispatch_started in memory and persist
    // a single terminal settlement frame on settle(); all non-read capabilities retain
    // full 3-frame WAL durability.
    const isReadFastPath = policy?.effect === 'read' && capabilityRisk === 'read';
    const intentParamDigest = this.ledger ? canonicalDigest(intent.params || {}) : undefined;

    // Step 3: Disclose / Authorize
    let invocationId = makeControlPlaneId('invocation');
    let isOwner = true;
    let auditEmitted = false;
    const emitAudit = (opts: {
      outcome: McpAuditEvent['outcome'];
      errorCode?: string | null;
      wouldDeny?: boolean;
      data?: unknown;
      tabId?: string;
      targetUrl?: string;
      resolvedAuthority?: MainResolvedAuthority;
      approvalId?: string | null;
    }): void => {
      if (!shouldAudit || !this.ledger || auditEmitted) return;
      auditEmitted = true;
      try {
        const auth = opts.resolvedAuthority ?? authority;
        const latestRecord = this.attachmentRegistry.getRecord?.(record.id) ?? record;
        const resolvedTabId =
          opts.tabId ??
          auth.browserTarget?.tabId ??
          latestRecord.browserTarget?.tabId ??
          latestRecord.tabId;
        // Read passively from result/registry/authority without calling listUsableTabs so auditing stays strictly observational.
        const rawUrl =
          opts.targetUrl ??
          this.extractResultUrl(opts.data) ??
          (resolvedTabId ? this.attachmentRegistry.getTabUrl?.(resolvedTabId) : undefined) ??
          auth.browserTarget?.url ??
          latestRecord.browserTarget?.url ??
          extractAuditParamUrl(intent.params);
        const redactedUrl = rawUrl ? redactAuditTarget(rawUrl) : undefined;
        const targetDomain = extractAuditDomain(redactedUrl);
        const redactedTarget = buildRedactedAuditTarget(intent.params);

        const actorFromRecord = latestRecord.actor ?? record.actor;
        const originTerminal =
          actorFromRecord?.originTerminalSessionId !== undefined
            ? actorFromRecord.originTerminalSessionId
            : (latestRecord.originTerminalSessionId ?? null);
        const ownerPid =
          actorFromRecord?.ownerPid ??
          latestRecord.boundPid ??
          auth.runtimePid;
        const actor: McpAuditEvent['actor'] = {
          ...(actorFromRecord ?? {}),
          clientClass: actorFromRecord?.clientClass ?? (originTerminal ? 'terminal' : 'mcp'),
          ...(typeof ownerPid === 'number' && Number.isFinite(ownerPid) ? { ownerPid } : {}),
          originTerminalSessionId: originTerminal,
        };

        const identity: McpAuditEvent['identity'] = {
          ...(auth.projectId || latestRecord.projectId ? { projectId: auth.projectId || latestRecord.projectId } : {}),
          ...(auth.workspaceId || latestRecord.workspaceId ? { workspaceId: auth.workspaceId || latestRecord.workspaceId } : {}),
          ...(latestRecord.shopId ? { shopId: latestRecord.shopId } : {}),
          ...(latestRecord.environment ? { environment: latestRecord.environment } : {}),
        };

        const grant = auth.grant ?? latestRecord.grant;
        const action: McpAuditEvent['action'] = {
          capability: intent.name,
          risk: capabilityRisk,
          ...(grant ? { grant } : {}),
          ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
          ...(redactedUrl && redactedUrl.trim() ? { targetUrl: redactedUrl } : {}),
          ...(targetDomain ? { targetDomain } : {}),
          paramDigest: paramDigest(intent.params ?? {}),
          ...(redactedTarget ? { redactedTarget } : {}),
        };

        this.ledger.recordAuditEvent({
          ts: new Date().toISOString(),
          kind: 'invocation',
          invocationId,
          attachmentId: auth.attachmentId,
          actor,
          identity,
          action,
          approvalId: opts.approvalId ?? null,
          outcome: opts.outcome,
          ...(opts.wouldDeny ? { wouldDeny: true } : {}),
          errorCode: opts.errorCode ?? null,
          durationMs: Math.max(0, Date.now() - startedAtMs),
        });
      } catch {}
    };

    if (!this.ledger) {
      // In standalone / ledger-less transport mode, replay denial is checked via attachment nonces
      if (intent.idempotencyKey) {
        let nonces = this.attachmentRegistry['invocationNonces']?.get(record.id);
        if (nonces && nonces.has(intent.idempotencyKey)) {
          return {
            ok: false,
            requestId: intent.requestId,
            invocationId,
            error: {
              code: 'REPLAY_DENIED',
              message: `Duplicate invocation detected: ${intent.idempotencyKey}`,
            },
          };
        }
      }
    }
    if (this.ledger) {
      try {
        const existing = await this.ledger.observe(intent, authority, intentParamDigest);
        if (existing) {
          const rec = existing.record;
          if (rec && policyDigest !== 'unversioned' && rec.policyDigest !== 'unversioned' && rec.policyDigest !== policyDigest) {
            throw new CapabilityError('BINDING_COLLISION', 'Recorded policy digest mismatch with current capability policy');
          }

          const canRead = this.attachmentRegistry.canReadReceipt(authority.grant, policy?.receiptReadPermission, rec?.recordedVisibility);
          if (existing.kind === 'replay' && rec) {
            if (!canRead) {
              // A redacted receipt still settles the request: the caller learns the recorded
              // state (never the payload), so an idempotent retry cannot re-send an effect
              // that already ran. Denying here hid that the call had happened at all.
              return {
                ok: rec.state === 'completed',
                requestId: intent.requestId,
                invocationId: rec.id,
                data: { state: rec.state, redacted: true },
                state: rec.state,
                evidence: rec.evidence,
                replacementAuthorityRevision: rec.replacementAuthorityRevision,
              };
            }
            return {
              ok: rec.state === 'completed',
              requestId: intent.requestId,
              invocationId: rec.id,
              data: rec.result,
              state: rec.state,
              error: rec.error,
              evidence: rec.evidence,
              replacementAuthorityRevision: rec.replacementAuthorityRevision,
            };
          }
          if (existing.kind === 'join' && existing.promise) {
            const joinedRec = await existing.promise;
            if (!this.attachmentRegistry.canReadReceipt(authority.grant, policy?.receiptReadPermission, joinedRec.recordedVisibility)) {
              return {
                ok: joinedRec.state === 'completed',
                requestId: intent.requestId,
                invocationId: joinedRec.id,
                data: { state: joinedRec.state, redacted: true },
                state: joinedRec.state,
                evidence: joinedRec.evidence,
                replacementAuthorityRevision: joinedRec.replacementAuthorityRevision,
              };
            }
            return {
              ok: joinedRec.state === 'completed',
              requestId: intent.requestId,
              invocationId: joinedRec.id,
              data: joinedRec.result,
              state: joinedRec.state,
              error: joinedRec.error,
              evidence: joinedRec.evidence,
              replacementAuthorityRevision: joinedRec.replacementAuthorityRevision,
            };
          }
        }
      } catch (err) {
        const typed = err as { code?: string; message?: string; details?: unknown };
        const observeErrCode = typeof typed.code === 'string' && typed.code ? typed.code : 'LEDGER_CLAIM_FAILED';
        const observeDetails = typed.details && typeof typed.details === 'object' && !Array.isArray(typed.details)
          ? (typed.details as Record<string, unknown>)
          : undefined;
        emitAudit({
          outcome: classifyAuditOutcome('failed', observeErrCode, observeDetails),
          errorCode: observeErrCode,
          wouldDeny: observeDetails?.wouldDeny === true,
        });
        return {
          ok: false,
          requestId: intent.requestId,
          invocationId,
          error: {
            code: observeErrCode,
            message: relayErrorMessage(err),
            details: typed.details,
          },
        };
      }
    }

    // Validate live execution authority for new OWNER
    let liveAuthority: MainResolvedAuthority;
    try {
      liveAuthority = this.attachmentRegistry.validateLiveExecution(record, intent.authorityRevision, intent.idempotencyKey);
    } catch (err) {
      const typed = err as { code?: string; message?: string; details?: unknown };
      const validateErrCode = typeof typed.code === 'string' && typed.code ? typed.code : 'UNAUTHENTICATED';
      const validateDetails = typed.details && typeof typed.details === 'object' && !Array.isArray(typed.details)
        ? (typed.details as Record<string, unknown>)
        : undefined;
      emitAudit({
        outcome: classifyAuditOutcome('failed', validateErrCode, validateDetails),
        errorCode: validateErrCode,
        wouldDeny: validateDetails?.wouldDeny === true,
      });
      return {
        ok: false,
        requestId: intent.requestId,
        invocationId,
        error: {
          code: validateErrCode,
          message: relayErrorMessage(err),
          details: typed.details,
        },
      };
    }

    const releaseActiveRpc = this.attachmentRegistry.beginActiveRpc?.(record.id);
    let rpcReleased = false;
    const ensureRpcReleased = (): void => {
      if (rpcReleased) return;
      rpcReleased = true;
      releaseActiveRpc?.();
    };

    // Step 4: Claim pre_dispatch in ledger
    if (this.ledger) {
      try {
        const claim = await this.ledger.claimOwner(
          intent,
          liveAuthority,
          policyDigest,
          policyVersion,
          recordedVisibility,
          {
            precomputedDigest: intentParamDigest,
            deferPersistenceUntilSettle: isReadFastPath,
          }
        );
        if (claim.kind === 'replay' && claim.record) {
          ensureRpcReleased();
          const rec = claim.record;
          const canRead = this.attachmentRegistry.canReadReceipt(authority.grant, policy?.receiptReadPermission, rec.recordedVisibility);
          if (!canRead) {
            return {
              ok: rec.state === 'completed',
              requestId: intent.requestId,
              invocationId: rec.id,
              data: { state: rec.state, redacted: true },
              state: rec.state,
              evidence: rec.evidence,
              replacementAuthorityRevision: rec.replacementAuthorityRevision,
            };
          }
          return {
            ok: rec.state === 'completed',
            requestId: intent.requestId,
            invocationId: rec.id,
            data: rec.result,
              state: rec.state,
            error: rec.error,
            evidence: rec.evidence,
            replacementAuthorityRevision: rec.replacementAuthorityRevision,
          };
        }
        if (claim.kind === 'join' && claim.promise) {
          ensureRpcReleased();
          const rec = await claim.promise;
          const canRead = this.attachmentRegistry.canReadReceipt(authority.grant, policy?.receiptReadPermission, rec.recordedVisibility);
          if (!canRead) {
            return {
              ok: rec.state === 'completed',
              requestId: intent.requestId,
              invocationId: rec.id,
              data: { state: rec.state, redacted: true },
              state: rec.state,
              evidence: rec.evidence,
              replacementAuthorityRevision: rec.replacementAuthorityRevision,
            };
          }
          return {
            ok: rec.state === 'completed',
            requestId: intent.requestId,
            invocationId: rec.id,
            data: rec.result,
              state: rec.state,
            error: rec.error,
            evidence: rec.evidence,
            replacementAuthorityRevision: rec.replacementAuthorityRevision,
          };
        }
        invocationId = claim.invocationId;
        isOwner = true;
      } catch (err) {
        ensureRpcReleased();
        const typed = err as { code?: string; message?: string; details?: unknown };
        const claimErrCode = typeof typed.code === 'string' && typed.code ? typed.code : 'LEDGER_CLAIM_FAILED';
        const claimDetails = typed.details && typeof typed.details === 'object' && !Array.isArray(typed.details)
          ? (typed.details as Record<string, unknown>)
          : undefined;
        emitAudit({
          outcome: classifyAuditOutcome('failed', claimErrCode, claimDetails),
          errorCode: claimErrCode,
          wouldDeny: claimDetails?.wouldDeny === true,
          resolvedAuthority: liveAuthority,
        });
        return {
          ok: false,
          requestId: intent.requestId,
          invocationId,
          error: {
            code: claimErrCode,
            message: relayErrorMessage(err),
            details: typed.details,
          },
        };
      }
    }
    // Pre-dispatch cancellation check: if caller already aborted before dispatch_started,
    // settle immediately as clean 'interrupted' without executing side effects or advancing to dispatch_started.
    if (runtimeOptions?.signal?.aborted) {
      ensureRpcReleased();
      const preDispatchErr = {
        code: 'ABORTED',
        message: 'Execution was aborted before dispatch started',
      };
      if (this.ledger && isOwner) {
        try {
          await this.ledger.settle(invocationId, 'interrupted', undefined, preDispatchErr);
        } catch {}
      }
      emitAudit({
        outcome: 'failed',
        errorCode: preDispatchErr.code,
        resolvedAuthority: liveAuthority,
      });
      return {
        ok: false,
        requestId: intent.requestId,
        invocationId,
        state: 'interrupted',
        error: preDispatchErr,
      };
    }

    // Step 5: Durably advance stage to dispatch_started
    if (this.ledger && isOwner) {
      try {
        await this.ledger.advanceStage(invocationId, 'dispatch_started');
      } catch (err) {
        ensureRpcReleased();
        const typed = err as { code?: string; message?: string; details?: unknown };
        const stageErrCode = typeof typed.code === 'string' && typed.code ? typed.code : 'DURABILITY_FAILED';
        const stageDetails = typed.details && typeof typed.details === 'object' && !Array.isArray(typed.details)
          ? (typed.details as Record<string, unknown>)
          : undefined;
        emitAudit({
          outcome: classifyAuditOutcome('failed', stageErrCode, stageDetails),
          errorCode: stageErrCode,
          wouldDeny: stageDetails?.wouldDeny === true,
          resolvedAuthority: liveAuthority,
        });
        return {
          ok: false,
          requestId: intent.requestId,
          invocationId,
          error: {
            code: stageErrCode,
            message: relayErrorMessage(err),
            details: typed.details,
          },
        };
      }
    }

    // Step 6: Execute capability
    const execControl = new ExecutionControlImpl(invocationId);
    let abortListenerCleanup: (() => void) | undefined;
    if (runtimeOptions?.signal) {
      if (runtimeOptions.signal.aborted) {
        execControl.abort('owner');
      } else {
        const onAbort = () => execControl.abort('owner');
        runtimeOptions.signal.addEventListener('abort', onAbort, { once: true });
        abortListenerCleanup = () => {
          runtimeOptions.signal?.removeEventListener('abort', onAbort);
        };
      }
    }

    let childSeq = 0;
    const dispatchChildIntent = async (spec: ChildDispatchSpec) => {
      // Admission gate: reject when the parent is dead (deadline fired or caller
      // aborted) — not only when the continuation token was invalidated by
      // pending-cleanup. A dead parent must never mint new child work.
      if (execControl.signal.aborted) {
        throw new CapabilityError(
          'TRANSACTION_CONFLICT',
          `Parent invocation ${invocationId} was aborted (${execControl.cancellationSource ?? 'system'}); refusing to dispatch child for step '${spec.stepId}'`
        );
      }
      if (!execControl.continuationValid) {
        throw new CapabilityError(
          'TRANSACTION_CONFLICT',
          `Continuation token for invocation ${invocationId} is invalidated: the invocation exceeded its execution budget and is pending cleanup`
        );
      }
      childSeq++;
      const deterministicKey = `child:${invocationId}:${spec.stepId}:${spec.attempt}:${childSeq}`;
      const childWithLineage: ClientInvocationIntent = {
        ...spec.intent,
        requestId: `${intent.requestId}:child:${childSeq}`,
        idempotencyKey: deterministicKey,
        attachmentId: liveAuthority.attachmentId,
        attachmentSecret: intent.attachmentSecret,
        authorityRevision: liveAuthority.authorityRevision,
      };
      // Execution lineage: the child aborts when the caller aborts, when the
      // parent invocation's own deadline/control fires, or when the step-scoped
      // signal (step timeout) fires — whichever comes first.
      const childSignals = [runtimeOptions?.signal, execControl.signal, spec.signal].filter(
        (s): s is AbortSignal => s !== undefined
      );
      const childRuntimeOptions: CapabilityDispatchRuntimeOptions = {
        ...runtimeOptions,
        signal: childSignals.length > 1 ? AbortSignal.any(childSignals) : childSignals[0],
      };
      return await this.dispatchIntent(childWithLineage, childRuntimeOptions);
    };

    // Budget partition: policy.timeoutMs is one total response budget. The
    // execution deadline fires first and aborts the handler with source
    // 'timeout'; the reserved cancellationAckTimeoutMs grace is spent awaiting
    // the handler's own cleanup (lock/pool/tab/DOM release) before any terminal
    // receipt is written.
    const executionBudgetMs = Math.max(1, Math.trunc(policy?.timeoutMs ?? 30_000));
    const cancellationAckMs = Math.min(executionBudgetMs, Math.max(0, Math.trunc(policy?.cancellationAckTimeoutMs ?? 0)));
    const executionDeadlineMs = Math.max(0, executionBudgetMs - cancellationAckMs);
    let executionTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const clearBudgetTimers = () => {
      if (executionTimer) {
        clearTimeout(executionTimer);
        executionTimer = undefined;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };
    if (executionDeadlineMs <= 0) {
      execControl.abort('timeout');
    } else {
      executionTimer = setTimeout(() => {
        execControl.abort('timeout');
      }, executionDeadlineMs);
    }

    const handlerPromise = (async (): Promise<CapabilityTransportResponse> => {
    let releaseAdmission: (() => void) | undefined;
    let preResyncRevision: string | undefined;
    let effectiveBoundTabId: string | undefined = liveAuthority.browserTarget?.tabId || record.tabId;
    let effectiveBoundGen: number | undefined =
      liveAuthority.browserTarget?.documentGeneration ?? record.documentGeneration;
    let effectiveBoundUrl: string | undefined = liveAuthority.browserTarget?.url ?? record.browserTarget?.url;
    try {
      const authContext: AuthenticatedCapabilityContext = {
        attachmentId: liveAuthority.attachmentId,
        runId: liveAuthority.runId,
        attemptId: liveAuthority.attemptId,
        projectId: liveAuthority.projectId,
        workspaceId: liveAuthority.workspaceId || '',
        chatId: record.chatId,
        backendId: liveAuthority.backendId,
        hostEpoch: liveAuthority.hostEpoch,
        invocationId,
        browserTarget: liveAuthority.browserTarget,
        grant: liveAuthority.grant,
        lease: record.lease!,
        leaseToken: liveAuthority.runtimeLeaseToken || '',
        signal: execControl.signal,
        control: execControl,
        progressSink: runtimeOptions?.progressSink,
        authorityRevision: liveAuthority.authorityRevision,
        originTerminalSessionId: record.originTerminalSessionId,
        dispatchChildIntent,
      };
      // Tabs an attachment minted from a terminal are filed under that terminal as well, so the
      // terminal's next attachment can re-adopt them. The registry has just re-measured the
      // terminal's current project and workspace for this dispatch; an attachment with no origin
      // terminal binds no owner scope.
      const tabOwnerScope = {
        projectId: liveAuthority.projectId,
        workspaceId: liveAuthority.workspaceId || '',
        originTerminalSessionId: record.originTerminalSessionId,
      };
      this.catalogue.tabLedger.bindAttachment(authContext.attachmentId, tabOwnerScope);
      if (execControl.signal.aborted) {
        const err = new Error('Execution was aborted before handler dispatch');
        (err as unknown as { code: string; name: string }).code = 'ABORTED';
        (err as unknown as { code: string; name: string }).name = 'AbortError';
        throw err;
      }
      // Local solo-dev self-heal: the attachment's bound tab can disappear — the user
      // closes it, or the session closes the tab it was working in. Rebind to a tab the
      // same session still owns so one closed tab does not strand every later call as
      // stale. Only a live replacement named by the host for this exact tab is accepted,
      // and the attachment is rotated below so the rebind is durable, not per-call.
      let healedBoundTabId: string | undefined;
      const isOpenTab = intent.name === 'browser.open-tab' || intent.name === 'antifan_open_tab' || intent.name === 'anti.browser.tabs.create';
      // Retarget intents are gated against the attachment's original authority
      // (record.tabId / pre-heal browserTarget) BEFORE healing rewrites it, so a
      // dead binding still refuses foreign tabs. Live-target dispatch keeps the
      // catalogue gate and switch/activate keeps its documented owner policy.
      const requestedTabParam = (intent.params as Record<string, unknown> | undefined)?.tabId;
      const isRetargetOp = intent.name === 'browser.set-automation-target' || intent.name === 'antifan_set_automation_target' || intent.name === 'anti.browser.set_automation_target'
        || intent.name === 'browser.rebind-target' || intent.name === 'antifan_rebind_target' || intent.name === 'anti.browser.rebind_target';
      const authorityTabId = authContext.browserTarget?.tabId || record.tabId;
      // 'auto' is not a tab id: the port resolves it to the single storefront-host candidate and
      // applies the same owner/project isolation to that tab, so the id gate below has nothing to read.
      const isAutoRebind = typeof requestedTabParam === 'string' && requestedTabParam.trim() === 'auto';
      if (isRetargetOp && !isAutoRebind && typeof requestedTabParam === 'string' && requestedTabParam.trim() && authorityTabId) {
        const resolvedRequested = this.catalogue.resolveTabId(requestedTabParam.trim()) || requestedTabParam.trim();
        const resolvedAuthority = this.catalogue.resolveTabId(authorityTabId) || authorityTabId;
        if (resolvedRequested !== resolvedAuthority) {
          // Managed-sibling recovery: the host only names failover targets the
          // stale session owns, so an exact failover match authorizes the retarget.
          const failoverId = this.catalogue.resolveFailoverTabId(authorityTabId);
          // A tab this attachment (or an attachment minted from the same terminal) created stays
          // within its authority after the binding left the session pool; the dispatch gate in the
          // catalogue applies the same rule. A tab recorded as created but already closed is not
          // owned: it falls through to the gone-tab refusal below.
          const createdByCaller =
            this.catalogue.tabLedger.owns(authContext.attachmentId, resolvedRequested) &&
            this.catalogue.tabExists(resolvedRequested) !== false;
          const allowed = resolvedRequested === failoverId || createdByCaller ||
            (this.catalogue.isTabAllowedForRetarget
              ? this.catalogue.isTabAllowedForRetarget(authorityTabId, resolvedRequested, {
                  projectId: authContext.projectId,
                  workspaceId: authContext.workspaceId,
                  originTerminalSessionId: authContext.originTerminalSessionId,
                }) === true
              : false);
          if (!allowed) {
            // A tab that no longer exists belongs to no project, session or window: it is gone, not
            // foreign. Calling it foreign sends the caller looking for a permission problem that
            // is not there and hides that the tab was simply closed.
            if (this.catalogue.tabExists(resolvedRequested) === false) {
              const liveTabs = this.catalogue.listUsableTabs(authorityTabId);
              throw new CapabilityError(
                'TARGET_STALE',
                `Tab '${resolvedRequested}' no longer exists, so this session cannot rebind to it. ${liveTabs ? `${describeUsableTabs(liveTabs)} ` : ''}Pick a live tab with anti.browser.tabs.list, or open one with anti.browser.tabs.create.`,
                {
                  tabId: resolvedRequested,
                  boundTabId: authorityTabId,
                  canRebind: true,
                  cause: 'tab-gone' satisfies TargetStaleCause,
                  recovery: 'anti.browser.tabs.list',
                  alternativeRecovery: 'anti.browser.tabs.create {url}',
                  ...(liveTabs ? { usableTabs: liveTabs } : {}),
                  ...(failoverId ? { candidateTabIds: [failoverId], failoverTabId: failoverId } : {}),
                }
              );
            }
            // The same list the browser port gives its own tab refusals; undefined (host cannot say) adds nothing.
            const usableTabs = this.catalogue.listUsableTabs(authorityTabId);
            const refusalDetails = {
              ...(usableTabs ? { usableTabs } : {}),
              recovery: 'anti.browser.rebind_target',
              alternativeRecovery: 'anti.browser.tabs.create {url}',
              shareRecovery: SHARE_TAB_GUIDANCE,
              boundTabId: authorityTabId,
            };
            throw new CapabilityError(
              'TARGET_MISMATCH',
              `Tab ID '${resolvedRequested}' is outside this session's authority (bound '${authorityTabId}'). It belongs to another project, session or window (for example a tab the user opened), so this session cannot take it over. Rebind only to session-managed or same-project tabs: list them with anti.browser.tabs.list (affiliated rows) or open one with anti.browser.tabs.create. ${usableTabs ? `${describeUsableTabs(usableTabs)} ` : ''}${SHARE_TAB_GUIDANCE}`,
              failoverId
                ? { candidateTabIds: [failoverId], failoverTabId: failoverId, ...refusalDetails }
                : refusalDetails
            );
          }
        }
      }
      const requestedAnchor = isOpenTab ? (intent.params as Record<string, unknown> | undefined)?.anchorTabId : undefined;
      if (requestedAnchor !== undefined) {
        if (typeof requestedAnchor !== 'string' || !requestedAnchor.trim()) {
          throw new CapabilityError('INVALID_ARGUMENT', 'anchorTabId must name a live tab');
        }
        const anchorTabId = this.catalogue.resolveTabId(requestedAnchor.trim());
        const generation = anchorTabId ? this.catalogue.getDocumentGeneration(anchorTabId) : undefined;
        if (!anchorTabId || typeof generation !== 'number' || generation <= 0) {
          throw new CapabilityError('TARGET_STALE', `Anchor tab '${requestedAnchor}' no longer exists`, {
            anchorTabId: requestedAnchor,
            canRebind: true,
            cause: 'tab-gone' satisfies TargetStaleCause,
            recovery: 'anti.browser.tabs.list',
          });
        }
        if (anchorTabId !== authorityTabId && !this.catalogue.isTabAllowedForRetarget(authorityTabId || '', anchorTabId, {
          projectId: authContext.projectId,
          workspaceId: authContext.workspaceId,
          originTerminalSessionId: authContext.originTerminalSessionId,
        })) {
          const failoverId = authorityTabId ? this.catalogue.resolveFailoverTabId(authorityTabId) : undefined;
          throw new CapabilityError(
            'TARGET_MISMATCH',
            `Anchor tab '${anchorTabId}' is outside this attachment's authority (bound '${authorityTabId ?? 'none'}'). It belongs to another project, session or window. ${SHARE_TAB_GUIDANCE}`,
            {
              ...(failoverId ? { candidateTabIds: [failoverId], failoverTabId: failoverId } : {}),
              boundTabId: authorityTabId,
              recovery: 'anti.browser.rebind_target',
              shareRecovery: SHARE_TAB_GUIDANCE,
            }
          );
        }
        const anchorTabUrl = this.resolveLiveTabUrl(anchorTabId);
        authContext.browserTarget = {
          projectId: authContext.projectId,
          workspaceId: authContext.workspaceId,
          runtimeId: authContext.lease.runtimeId,
          tabId: anchorTabId,
          browserEpoch: liveAuthority.browserTarget?.browserEpoch ?? authContext.hostEpoch,
          documentGeneration: generation,
          ...(anchorTabUrl ? { url: anchorTabUrl } : {}),
        };
      }
      const staleBoundTabId = authContext.browserTarget?.tabId;
      if (staleBoundTabId && !this.catalogue.resolveTabId(staleBoundTabId)) {
        const replacement = this.catalogue.resolveFailoverTabId(staleBoundTabId);
        const liveDocGen = replacement ? this.catalogue.getDocumentGeneration(replacement) : undefined;
        if (
          replacement &&
          replacement !== staleBoundTabId &&
          this.catalogue.resolveTabId(replacement) &&
          typeof liveDocGen === 'number' &&
          liveDocGen > 0 &&
          authContext.browserTarget
        ) {
          const healedTabUrl = this.resolveLiveTabUrl(replacement);
          authContext.browserTarget = {
            projectId: authContext.browserTarget.projectId,
            workspaceId: authContext.browserTarget.workspaceId,
            runtimeId: authContext.browserTarget.runtimeId,
            tabId: replacement,
            browserEpoch: authContext.browserTarget.browserEpoch,
            documentGeneration: liveDocGen,
            ...(healedTabUrl ? { url: healedTabUrl } : {}),
          };
          healedBoundTabId = replacement;
        } else if (isOpenTab) {
          // Opening a tab is the one recovery that needs no live anchor: the tab it
          // returns becomes this session's target, and the dispatch result is rotated
          // onto the attachment below. Handing the dead id to the port would make it
          // refuse — that refusal is for a caller asking for a tab bound to the dead
          // one, not for the recovery from it (measured: a session whose tab the user
          // closed could not open a tab again, so `anti.browser.tabs.create` returned
          // success:false and the session stayed stranded).
          authContext.browserTarget = undefined;
        } else {
          // Bound tab is gone and the host named no replacement: capabilities that
          // require a browser target will fail on the dead tab, but management
          // tools (tabs.list, rebind-target) must still reach the host so the
          // agent can pick a live tab and rebind explicitly.
          console.warn(`[capability-transport] attachment ${authority.attachmentId} bound tab '${staleBoundTabId}' is gone and no failover target exists; dispatching '${intent.name}' against the stale target`);
        }
      }
      // Close admission comes first, inside the operation body, and after healing so
      // every gate and counter sees the tab this dispatch would really reach:
      //
      // - the application gate refuses while a quit attempt holds admission closed (the
      //   services this invocation would use are on their way out, even for a bindless
      //   management call);
      // - the page gate refuses a page already reserved for close;
      // - the admitted operation is then registered against the pages it may reach, so a
      //   close measuring one of them counts real work instead of guessing from a
      //   process-wide number.
      //
      // A gate that refuses (throws) is classified and answered like any other refusal —
      // before a handler effects anything. `releaseAdmission` is cleared exactly once, in
      // the `finally` below: the single exit path this operation has, on success, throw,
      // and cancellation alike.
      const operationTargetTabId = authContext.browserTarget?.tabId;
      assertApplicationAdmitsWork(this.closeAdmission, `Capability '${intent.name}'`);
      if (operationTargetTabId) {
        assertPageAdmitsWork(this.closeAdmission, operationTargetTabId, `Capability '${intent.name}'`);
      }
      // The port resolves numbered tab references and failover targets, so both
      // the authority's tab and an explicit tab the intent asks for are attributed:
      // over-attribution can only refuse a close that would otherwise be allowed, while
      // under-attribution would let a close destroy the page the work is running on.
      // requestedTabParam declared once above, before the admission call.
      releaseAdmission = onceCloseAdmissionRelease(
        this.closeAdmission?.beginAdmittedOperation(
          [operationTargetTabId, typeof requestedTabParam === 'string' ? requestedTabParam : undefined].filter(
            (tabId): tabId is string => typeof tabId === 'string' && tabId.trim().length > 0
          )
        )
      );
      const boundTabIdForResync = authContext.browserTarget?.tabId || record.tabId;
      effectiveBoundTabId = boundTabIdForResync;
      effectiveBoundGen = authContext.browserTarget?.documentGeneration ?? record.documentGeneration;
      effectiveBoundUrl = authContext.browserTarget?.url ?? record.browserTarget?.url;
      const requestedTabRaw = (intent.params as Record<string, unknown> | undefined)?.tabId;
      const requestedTabResolved =
        typeof requestedTabRaw === 'string' && requestedTabRaw.trim().length > 0
          ? (this.catalogue.resolveTabId?.(requestedTabRaw.trim()) ?? requestedTabRaw.trim())
          : undefined;
      const wokenBeforeDispatch = Boolean(boundTabIdForResync && this.catalogue.wasWokenFromHibernation(boundTabIdForResync));
      if (
        (AUTO_RESYNC_GENERATION_CAPABILITIES.has(intent.name) || wokenBeforeDispatch) &&
        boundTabIdForResync &&
        (!requestedTabResolved || requestedTabResolved === boundTabIdForResync) &&
        !intentCarriesSnapshotRef(intent.params) &&
        this.catalogue.tabExists(boundTabIdForResync) !== false
      ) {
        const currentBoundGen = authContext.browserTarget?.documentGeneration ?? record.documentGeneration ?? 1;
        const liveGen =
          this.attachmentRegistry.getDocumentGeneration?.(boundTabIdForResync) ??
          this.catalogue.getDocumentGeneration?.(boundTabIdForResync);
        const boundUrl = authContext.browserTarget?.url ?? record.browserTarget?.url;
        const liveUrl = this.resolveLiveTabUrl(boundTabIdForResync);
        if (
          typeof liveGen === 'number' &&
          Number.isFinite(liveGen) &&
          liveGen > currentBoundGen &&
          isSameDocumentOriginAndUrl(boundUrl, liveUrl)
        ) {
          const rotated = await this.resyncBindingToLiveGeneration(
            liveAuthority.attachmentId,
            boundTabIdForResync,
            currentBoundGen,
            {
              expectedRevision: liveAuthority.authorityRevision,
              liveGeneration: liveGen,
              liveUrl,
            }
          );
          if (rotated) {
            preResyncRevision = rotated;
            const syncedGen = Math.floor(liveGen);
            const updatedTarget = authContext.browserTarget
              ? { ...authContext.browserTarget, documentGeneration: syncedGen, ...(liveUrl ? { url: liveUrl } : {}) }
              : {
                  projectId: authContext.projectId,
                  workspaceId: authContext.workspaceId,
                  runtimeId: record.lease?.runtimeId ?? '',
                  tabId: boundTabIdForResync,
                  browserEpoch: record.browserEpoch ?? 1,
                  documentGeneration: syncedGen,
                  ...(liveUrl ? { url: liveUrl } : {}),
                };
            authContext.browserTarget = updatedTarget;
            authContext.authorityRevision = rotated;
            liveAuthority = {
              ...liveAuthority,
              authorityRevision: rotated,
              browserTarget: updatedTarget,
            };
            effectiveBoundGen = syncedGen;
            if (liveUrl) effectiveBoundUrl = liveUrl;
            if (wokenBeforeDispatch) this.catalogue.clearHibernationWakeFlag(boundTabIdForResync);
          }
        }
      }

      const attachedTabIdForInspection = authContext.browserTarget?.tabId || record.tabId;
      const isInspection = this.isFreshInspection(intent.name, policy);
      const preInspectionDocGen = isInspection && attachedTabIdForInspection
        ? (this.attachmentRegistry.getDocumentGeneration?.(attachedTabIdForInspection) ??
           this.catalogue.getDocumentGeneration?.(attachedTabIdForInspection))
        : undefined;
      const data = await this.catalogue.dispatchAuthenticated(
        intent.name,
        (intent.params as Record<string, unknown>) || {},
        authContext
      );
      const postInspectionDocGen = isInspection && attachedTabIdForInspection
        ? (this.attachmentRegistry.getDocumentGeneration?.(attachedTabIdForInspection) ??
           this.catalogue.getDocumentGeneration?.(attachedTabIdForInspection))
        : undefined;
      let replacementAuthorityRevision: string | undefined = preResyncRevision;
      // The binding this dispatch ended on, when it moved. The first reason named for a tab
      // stands, so a heal that a later step confirms is still reported as a heal.
      type BindingReason = NonNullable<CapabilityTransportResponse['bindingChanged']>['reason'];
      const bindingTransition: { current?: { newTabId: string; reason: BindingReason; previousTabId?: string } } = {};
      const noteBindingTransition = (newTabId: string, reason: BindingReason, previousTabId?: string): void => {
        if (bindingTransition.current?.newTabId === newTabId) return;
        bindingTransition.current = { newTabId, reason, ...(previousTabId ? { previousTabId } : {}) };
      };
      if (healedBoundTabId) {
        const healedRev = await this.attachmentRegistry.updateAttachmentTab(
          authority.attachmentId,
          healedBoundTabId,
          undefined,
          undefined,
          this.resolveLiveTabUrl(healedBoundTabId)
        );
        if (healedRev) {
          replacementAuthorityRevision = healedRev;
          noteBindingTransition(healedBoundTabId, 'heal-failover');
        }
      }
      const p = intent.params as Record<string, unknown> | undefined;
      const isSetTarget = intent.name === 'browser.set-automation-target' || intent.name === 'antifan_set_automation_target';
      const isSwitchTab = intent.name === 'browser.switch-tab' || intent.name === 'antifan_switch_tab' || intent.name === 'anti.browser.tabs.activate';
      const isNavigate = intent.name === 'browser.navigate' || intent.name === 'antifan_navigate' || intent.name === 'anti.browser.navigate';
      const isReload = intent.name === 'browser.reload' || intent.name === 'antifan_reload' || intent.name === 'anti.browser.reload';
      // A route sweep navigates the bound tab and back: its authority moves like a navigation's.
      const isRouteSweep = intent.name === 'anti.qa.batch_matrix';
      const isCloseTab = intent.name === 'browser.close-tab' || intent.name === 'antifan_close_tab' || intent.name === 'anti.browser.tabs.close';
      const isRebind = intent.name === 'browser.rebind-target' || intent.name === 'antifan_rebind_target' || intent.name === 'anti.browser.rebind_target';
      if (isSetTarget || isOpenTab) {
        let newTabId: string | undefined;
        if (data && typeof data === 'object' && 'tabId' in data && typeof (data as { tabId: unknown }).tabId === 'string') {
          const candidate = (data as { tabId: string }).tabId.trim();
          if (candidate.length > 0) {
            newTabId = candidate;
          }
        }
        if (isOpenTab && newTabId && authContext.attachmentId) {
          // The creating attachment keeps authority over the tab it opened, even after a later rebind
          // moves its binding outside the session's tab pool.
          this.catalogue.tabLedger.retainAttachments(this.attachmentRegistry.getActiveRecordIds());
          this.catalogue.tabLedger.prune((tabId) => this.catalogue.resolveTabId(tabId) !== undefined);
          this.catalogue.tabLedger.record(authContext.attachmentId, newTabId, tabOwnerScope);
        }
        // `tabs.create {bind:false}` opens the tab without moving this session's binding.
        if (newTabId && !(isOpenTab && p?.bind === false)) {
          const newTabUrl = this.extractResultUrl(data) ?? this.resolveLiveTabUrl(newTabId);
          const newRev = await this.attachmentRegistry.updateAttachmentTab(
            authority.attachmentId,
            newTabId,
            undefined,
            undefined,
            newTabUrl
          );
          if (newRev) {
            replacementAuthorityRevision = newRev;
            noteBindingTransition(newTabId, isOpenTab ? 'open-tab' : 'rebind');
          } else if (isOpenTab) {
            throw new CapabilityError(
              'TARGET_TRANSITION_UNCOMMITTED',
              `Tab '${newTabId}' was created but attachment authority failed to rotate (CAS conflict or missing record). Call browser.rebind-target with tabId '${newTabId}' to recover authority.`,
              {
                mutationCommitted: true,
                intendedTabId: newTabId,
                attachmentId: authority.attachmentId,
                recoveryAction: 'browser.rebind-target',
              }
            );
          } else {
            // The tool reported a new target but authority did not rotate: reporting
            // success would leave the session bound to the old tab while the client
            // believes it moved — fail loud so the caller can rebind explicitly.
            throw new CapabilityError(
              'ATTACHMENT_REBIND_FAILED',
              `Target changed to '${newTabId}' but attachment authority failed to rotate (CAS conflict or missing record). Retry or call browser.rebind-target.`,
              {
                mutationCommitted: false,
                intendedTabId: newTabId,
                attachmentId: authority.attachmentId,
                recoveryAction: 'browser.rebind-target',
              }
            );
          }
        }
      } else if (isSwitchTab) {
        if (data && typeof data === 'object') {
          const resObj = data as { switched?: unknown; tabId?: unknown };
          if (resObj.switched === true) {
            const switchTarget = typeof resObj.tabId === 'string' && CANONICAL_TAB_PATTERN.test(resObj.tabId.trim())
              ? resObj.tabId.trim()
              : undefined;
            if (!switchTarget) {
              throw new CapabilityError(
                'ATTACHMENT_REBIND_FAILED',
                'Tab switched but the response carried no canonical tabId; attachment binding was not rotated. Call browser.rebind-target with the target tabId.',
                {
                  mutationCommitted: false,
                  attachmentId: authority.attachmentId,
                  recoveryAction: 'browser.rebind-target',
                }
              );
            }
            const switchTargetUrl = this.extractResultUrl(data) ?? this.resolveLiveTabUrl(switchTarget);
            const newRev = await this.attachmentRegistry.updateAttachmentTab(
              authority.attachmentId,
              switchTarget,
              undefined,
              undefined,
              switchTargetUrl
            );
            if (newRev) {
              replacementAuthorityRevision = newRev;
              noteBindingTransition(switchTarget, 'rebind');
            } else {
              throw new CapabilityError(
                'ATTACHMENT_REBIND_FAILED',
                `Tab switched to '${switchTarget}' but attachment authority failed to rotate (CAS conflict or missing record). Call browser.rebind-target to retry.`,
                {
                  mutationCommitted: false,
                  intendedTabId: switchTarget,
                  attachmentId: authority.attachmentId,
                  recoveryAction: 'browser.rebind-target',
                }
              );
            }
          }
        }
      } else if (isNavigate || isReload || isRouteSweep) {
        let targetTabId: string | undefined;
        let targetDocGen: number | undefined;
        if (data && typeof data === 'object') {
          if ('target' in data) {
            const targetObj = (data as { target?: { tabId?: string; documentGeneration?: number } }).target;
            targetTabId = targetObj?.tabId;
            targetDocGen = targetObj?.documentGeneration;
          } else if ('tabId' in data && typeof (data as Record<string, unknown>).tabId === 'string') {
            const record = data as Record<string, unknown>;
            targetTabId = record.tabId as string;
            targetDocGen = typeof record.documentGeneration === 'number'
              ? record.documentGeneration
              : undefined;
          }
        }
        if (targetTabId) {
          const targetUrl = this.extractResultUrl(data) ?? this.resolveLiveTabUrl(targetTabId);
          const blockRouteSweepCrossOrigin =
            isRouteSweep &&
            (effectiveBoundUrl !== undefined || targetUrl !== undefined) &&
            !isSameDocumentOrigin(effectiveBoundUrl, targetUrl);
          if (!blockRouteSweepCrossOrigin) {
            const newRev = await this.attachmentRegistry.updateAttachmentTab(
              authority.attachmentId,
              targetTabId,
              targetDocGen,
              undefined,
              targetUrl
            );
            if (newRev) {
              replacementAuthorityRevision = newRev;
              // A call that named another tab by id moves the binding onto it: report that as the
              // caller's own explicit choice, with the tab it left, rather than as a bare rebind.
              const namedAnotherTab = typeof requestedTabParam === 'string' && requestedTabParam.trim().length > 0
                && Boolean(authorityTabId) && targetTabId !== authorityTabId;
              if (namedAnotherTab) noteBindingTransition(targetTabId, 'explicit-tabId', authorityTabId);
              else noteBindingTransition(targetTabId, 'rebind');
            } else {
              // navigate/reload moved the live target but authority did not rotate:
              // the underlying mutation committed, but authority transition was uncommitted.
              throw new CapabilityError(
                'TARGET_TRANSITION_UNCOMMITTED',
                `${intent.name} committed mutation at '${targetTabId}' but attachment authority failed to rotate (CAS conflict or missing record). Call browser.rebind-target with tabId '${targetTabId}' to recover authority.`,
                {
                  mutationCommitted: true,
                  intendedTabId: targetTabId,
                  attachmentId: authority.attachmentId,
                  documentGeneration: targetDocGen,
                  recoveryAction: 'browser.rebind-target',
                }
              );
            }
          }
        }
      } else if (isRebind) {
        let targetTabId: string | undefined;
        let targetDocGen: number | undefined;
        if (data && typeof data === 'object') {
          if ('target' in data) {
            const targetObj = (data as { target?: { tabId?: string; documentGeneration?: number } }).target;
            targetTabId = targetObj?.tabId;
            targetDocGen = targetObj?.documentGeneration;
          } else if ('tabId' in data && typeof (data as Record<string, unknown>).tabId === 'string') {
            const record = data as Record<string, unknown>;
            targetTabId = record.tabId as string;
            targetDocGen = typeof record.documentGeneration === 'number'
              ? record.documentGeneration
              : undefined;
          }
        }
        if (targetTabId) {
          const targetUrl = this.extractResultUrl(data) ?? this.resolveLiveTabUrl(targetTabId);
          const newRev = await this.attachmentRegistry.updateAttachmentTab(
            authority.attachmentId,
            targetTabId,
            targetDocGen,
            undefined,
            targetUrl
          );
          if (newRev) {
            replacementAuthorityRevision = newRev;
            noteBindingTransition(targetTabId, 'rebind');
          } else {
            throw new CapabilityError(
              'ATTACHMENT_REBIND_FAILED',
              `${intent.name} reached '${targetTabId}' but attachment authority failed to rotate (CAS conflict or missing record). Call browser.rebind-target to retry.`,
              {
                mutationCommitted: false,
                intendedTabId: targetTabId,
                attachmentId: authority.attachmentId,
                documentGeneration: targetDocGen,
                recoveryAction: 'browser.rebind-target',
              }
            );
          }
        }
      } else if (isCloseTab) {
        if (data && typeof data === 'object') {
          const resObj = data as { closed?: unknown; tabId?: unknown; failoverTabId?: unknown };
          const closedCanonicalId = typeof resObj.tabId === 'string' && resObj.tabId.trim().length > 0
            ? resObj.tabId.trim()
            : undefined;
          // The port nominates failoverTabId against the same post-heal target it
          // was dispatched with (authContext.browserTarget); the pre-heal authority
          // snapshot would veto a rotation the record already moved past.
          const boundTabId = authContext.browserTarget?.tabId;
          const isBoundTabClosed = Boolean(closedCanonicalId && boundTabId && closedCanonicalId === boundTabId);
          const failoverCandidate = typeof resObj.failoverTabId === 'string' ? resObj.failoverTabId.trim() : '';
          if (
            resObj.closed === true &&
            isBoundTabClosed &&
            failoverCandidate.length > 0 &&
            !failoverCandidate.startsWith('#') &&
            !failoverCandidate.startsWith('@') &&
            failoverCandidate !== closedCanonicalId
          ) {
            // CAS on the closed tab: a record that rotated elsewhere since this
            // dispatch resolved its target is left alone rather than hijacked.
            // The CAS path requires a generation, so measure the failover tab
            // live and fall back to the record's last known generation.
            const failoverDocGen = this.catalogue.getDocumentGeneration?.(failoverCandidate);
            const newRev = await this.attachmentRegistry.updateAttachmentTab(
              authority.attachmentId,
              failoverCandidate,
              typeof failoverDocGen === 'number' && Number.isFinite(failoverDocGen) && failoverDocGen > 0
                ? failoverDocGen
                : (authority.browserTarget?.documentGeneration ?? record.documentGeneration ?? 1),
              { expectedTabId: closedCanonicalId },
              this.resolveLiveTabUrl(failoverCandidate)
            );
            if (newRev) {
              replacementAuthorityRevision = newRev;
              noteBindingTransition(failoverCandidate, 'rebind');
            }
          }
        }
      } else if (isInspection) {
        const attachedTabId = attachedTabIdForInspection;
        if (attachedTabId) {
          const requestedTabId = typeof p?.tabId === 'string' && p.tabId.trim().length > 0 ? p.tabId.trim() : undefined;
          const canonicalReqId = requestedTabId
            ? (this.catalogue.resolveTabId ? this.catalogue.resolveTabId(requestedTabId) : requestedTabId) ?? requestedTabId
            : undefined;

          // Only a same-target read whose generation is identical before and after
          // may acknowledge drift: a navigation during the read (pre !== post) or a
          // caller-supplied generation is never authority.
          const isSameAttachedTarget = !canonicalReqId || canonicalReqId === attachedTabId;
          if (isSameAttachedTarget) {
            if (
              typeof preInspectionDocGen === 'number' &&
              typeof postInspectionDocGen === 'number' &&
              Number.isFinite(preInspectionDocGen) &&
              preInspectionDocGen > 0 &&
              preInspectionDocGen === postInspectionDocGen
            ) {
              const observedDocGen = Math.floor(preInspectionDocGen);
              const currentAttachedDocGen = authority.browserTarget?.documentGeneration ?? record.documentGeneration ?? 1;

              // Advance only on strictly newer generation so stale or backward reads
              // cannot erase an effectful fence; CAS preserves a concurrent rebind.
              if (observedDocGen > currentAttachedDocGen) {
                const newRev = await this.attachmentRegistry.updateAttachmentTab(
                  authority.attachmentId,
                  attachedTabId,
                  observedDocGen,
                  {
                    expectedRevision: liveAuthority.authorityRevision,
                    expectedTabId: attachedTabId,
                  },
                  this.resolveLiveTabUrl(attachedTabId)
                );
                if (newRev) replacementAuthorityRevision = newRev;
              }
            }
          }
        }
      }
      let qaAutoReboundTabId: string | undefined;
      if (QA_VALIDATE_CAPABILITIES.has(intent.name) && data && typeof data === 'object' && 'target' in data) {
        const qaTargetObj = (data as { target?: { tabId?: unknown; documentGeneration?: unknown; url?: unknown } }).target;
        const qaTargetTabId =
          qaTargetObj && typeof qaTargetObj.tabId === 'string' && qaTargetObj.tabId.trim().length > 0
            ? qaTargetObj.tabId.trim()
            : undefined;
        if (qaTargetTabId && qaTargetTabId !== boundTabIdForResync && this.catalogue.tabExists(qaTargetTabId) !== false) {
          const qaTargetDocGen =
            typeof qaTargetObj?.documentGeneration === 'number' && Number.isFinite(qaTargetObj.documentGeneration) && qaTargetObj.documentGeneration > 0
              ? Math.floor(qaTargetObj.documentGeneration)
              : (this.attachmentRegistry.getDocumentGeneration?.(qaTargetTabId) ?? this.catalogue.getDocumentGeneration?.(qaTargetTabId));
          const qaTargetUrl = this.extractResultUrl(data) ?? this.resolveLiveTabUrl(qaTargetTabId);
          const rotatedRev = await this.attachmentRegistry.updateAttachmentTab(
            authority.attachmentId,
            qaTargetTabId,
            qaTargetDocGen,
            undefined,
            qaTargetUrl
          );
          if (rotatedRev) {
            replacementAuthorityRevision = rotatedRev;
            qaAutoReboundTabId = qaTargetTabId;
            noteBindingTransition(qaTargetTabId, 'heal-failover');
          }
        }
      }
      const wokenDuringDispatch = Boolean(boundTabIdForResync && this.catalogue.wasWokenFromHibernation(boundTabIdForResync));
      if (
        !qaAutoReboundTabId &&
        (AUTO_RESYNC_GENERATION_CAPABILITIES.has(intent.name) || wokenDuringDispatch) &&
        boundTabIdForResync &&
        !intentCarriesSnapshotRef(intent.params) &&
        this.catalogue.tabExists(boundTabIdForResync) !== false
      ) {
        const latestRecord = this.attachmentRegistry.getRecord?.(authority.attachmentId);
        const postBaseGen =
          latestRecord?.documentGeneration ??
          authContext.browserTarget?.documentGeneration ??
          record.documentGeneration ??
          1;
        const postLiveGen =
          this.attachmentRegistry.getDocumentGeneration?.(boundTabIdForResync) ??
          this.catalogue.getDocumentGeneration?.(boundTabIdForResync);
        const postLiveUrl = this.resolveLiveTabUrl(boundTabIdForResync);
        const postBoundUrl =
          latestRecord?.browserTarget?.url ??
          authContext.browserTarget?.url ??
          record.browserTarget?.url;
        if (
          typeof postLiveGen === 'number' &&
          Number.isFinite(postLiveGen) &&
          postLiveGen > postBaseGen &&
          (isRouteSweep
            ? isSameDocumentOrigin(postBoundUrl, postLiveUrl)
            : isSameDocumentOriginAndUrl(postBoundUrl, postLiveUrl))
        ) {
          const postResync = await this.resyncBindingToLiveGeneration(
            authority.attachmentId,
            boundTabIdForResync,
            postBaseGen,
            {
              expectedRevision: replacementAuthorityRevision ?? liveAuthority.authorityRevision,
              liveGeneration: postLiveGen,
              liveUrl: postLiveUrl,
            }
          );
          if (postResync) {
            replacementAuthorityRevision = postResync;
          }
        }
        if (wokenDuringDispatch) this.catalogue.clearHibernationWakeFlag(boundTabIdForResync);
      } else if (wokenDuringDispatch && boundTabIdForResync) {
        this.catalogue.clearHibernationWakeFlag(boundTabIdForResync);
      }
      // A completion that lands after the execution deadline carries the capability's final
      // result: every phase finished, so the effect state is exactly what the data says, not an
      // indeterminate one. Reporting it as EXECUTION_TIMEOUT would invite a retry of an effect
      // that already landed exactly once (a double submit, a duplicated write); the honest
      // receipt is the completed result with a SLOW_EXECUTION warning that explains the latency.
      // Bookkeeping for effects already performed (tab/authority revision) stays applied above.
      const completedAfterDeadline = execControl.cancellationSource === 'timeout';
      // Check if cancellation arrived during execution under abort-immediate
      if (execControl.signal.aborted && !completedAfterDeadline && policy?.ownerCancellationBehavior !== 'drain-and-persist') {
        const isInterrupted = execControl.cancellationAck === 'no-effect' && execControl.effectStage === 'not-started';
        const errObj = {
          code: 'ABORTED',
          message: isInterrupted
            ? 'Execution was aborted before effects were committed'
            : 'Execution was aborted with indeterminate effect state',
        };
        if (this.ledger && isOwner) {
          try {
            await this.ledger.settle(invocationId, isInterrupted ? 'interrupted' : 'unknown', undefined, errObj);
          } catch {}
        }
        emitAudit({
          outcome: classifyAuditOutcome(isInterrupted ? 'interrupted' : 'unknown', errObj.code),
          errorCode: errObj.code,
          tabId: effectiveBoundTabId,
          resolvedAuthority: liveAuthority,
        });
        return {
          ok: false,
          requestId: intent.requestId,
          invocationId,
          error: errObj,
        };
      }

      // Step 7: Persist terminal receipt (completed)
      if (this.ledger && isOwner) {
        await this.ledger.settle(
          invocationId,
          'completed',
          data,
          undefined,
          undefined,
          undefined,
          replacementAuthorityRevision
        );
      }
      emitAudit({
        outcome: 'completed',
        errorCode: null,
        data,
        tabId: bindingTransition.current?.newTabId ?? authContext.browserTarget?.tabId ?? effectiveBoundTabId,
        resolvedAuthority: liveAuthority,
      });

      // Step 8: Respond
      return {
        ok: true,
        requestId: intent.requestId,
        invocationId,
        state: 'completed',
        data,
        ...(completedAfterDeadline
          ? {
              warning: {
                code: 'SLOW_EXECUTION',
                message: `Execution completed after its ${executionDeadlineMs}ms budget fired. The result is final and complete: do not retry, the effect has already landed exactly once.`,
              },
            }
          : {}),
        ...(replacementAuthorityRevision ? { replacementAuthorityRevision } : {}),
        ...(bindingTransition.current && bindingTransition.current.newTabId !== authorityTabId
          ? {
              bindingChanged: {
                ...(authorityTabId ? { oldTabId: authorityTabId } : {}),
                newTabId: bindingTransition.current.newTabId,
                reason: bindingTransition.current.reason,
                ...(bindingTransition.current.previousTabId ? { previousTabId: bindingTransition.current.previousTabId } : {}),
              },
            }
          : {}),
      };
    } catch (error: unknown) {
      // Step 7: Persist terminal receipt (classified error)
      const classified = this.classifySettlement(error, policy, execControl);
      this.recordTransportIssue(intent, classified);

      const errDetails = classified.details && typeof classified.details === 'object' && !Array.isArray(classified.details)
        ? (classified.details as Record<string, unknown>)
        : undefined;
      const errObj = {
        code: classified.code,
        message: classified.message,
        details: classified.details,
        ...retryAdviceFor(classified.code, errDetails),
      };

      if (this.ledger && isOwner) {
        try {
          await this.ledger.settle(invocationId, classified.state, undefined, errObj);
        } catch {}
      }
      emitAudit({
        outcome: classifyAuditOutcome(classified.state, errObj.code, errDetails),
        errorCode: errObj.code,
        wouldDeny: errDetails?.wouldDeny === true,
        tabId: effectiveBoundTabId,
        resolvedAuthority: liveAuthority,
      });

      // Step 8: Respond
      const shouldResyncOnError =
        intent.name === 'anti.qa.batch_matrix' ||
        intent.name === 'anti.qa.state_matrix' ||
        QA_VALIDATE_CAPABILITIES.has(intent.name);
      const boundTabOnError = effectiveBoundTabId;
      const boundGenOnError = effectiveBoundGen;
      const boundUrlOnError = effectiveBoundUrl;
      let resyncedRevision: string | undefined;
      if (shouldResyncOnError && !intentCarriesSnapshotRef(intent.params)) {
        const liveUrlOnError = boundTabOnError ? this.resolveLiveTabUrl(boundTabOnError) : undefined;
        const urlMatches =
          intent.name === 'anti.qa.batch_matrix'
            ? isSameDocumentOrigin(boundUrlOnError, liveUrlOnError)
            : isSameDocumentOriginAndUrl(boundUrlOnError, liveUrlOnError);
        if (urlMatches) {
          resyncedRevision = await this.resyncBindingToLiveGeneration(
            liveAuthority.attachmentId,
            boundTabOnError,
            boundGenOnError,
            { liveUrl: liveUrlOnError }
          );
        }
      }
      const finalErrorRevision = resyncedRevision ?? preResyncRevision;
      return {
        ok: false,
        requestId: intent.requestId,
        invocationId,
        state: classified.state,
        error: errObj,
        ...(finalErrorRevision ? { replacementAuthorityRevision: finalErrorRevision } : {}),
      };
    } finally {
      abortListenerCleanup?.();
      releaseAdmission?.();
      ensureRpcReleased();
    }
    })();
    // The handler always returns a classified response; observe the same promise
    // here so a background continuation can never surface as an unhandled rejection.
    handlerPromise.catch(() => {});

    const graceOutcome = await Promise.race([
      handlerPromise.then((response) => ({ settled: true as const, response })),
      new Promise<{ settled: false }>((resolve) => {
        graceTimer = setTimeout(() => resolve({ settled: false }), executionBudgetMs);
      }),
    ]);
    if (executionTimer) clearTimeout(executionTimer);
    if (graceTimer) clearTimeout(graceTimer);

    if (graceOutcome.settled) {
      return graceOutcome.response;
    }

    // The handler is still holding resources past the total response budget.
    // Return a bounded nonterminal pending-cleanup response: the ledger record
    // stays nonterminal and joinable by the original idempotencyKey, the
    // original handler promise writes the terminal receipt only after its owned
    // cleanup completes, and the stale continuation token is invalidated so no
    // late child work is admitted from this invocation.
    execControl.continuationValid = false;
    return {
      ok: false,
      requestId: intent.requestId,
      invocationId,
      state: 'in_progress',
      error: {
        code: 'EXECUTION_TIMEOUT_PENDING_CLEANUP',
        message: `Execution exceeded the ${executionBudgetMs}ms response budget (${executionDeadlineMs}ms execution + ${cancellationAckMs}ms cleanup grace) and is still releasing owned resources`,
        details: { invocationId, cleanupPending: true },
      },
    };
  }

  private extractResultUrl(data: unknown): string | undefined {
    if (!data || typeof data !== 'object') return undefined;
    const record = data as Record<string, unknown>;
    const targetObj = record.target;
    if (targetObj && typeof targetObj === 'object') {
      const targetUrl = (targetObj as Record<string, unknown>).url;
      if (typeof targetUrl === 'string' && targetUrl.trim().length > 0) {
        return targetUrl.trim();
      }
    }
    if (typeof record.url === 'string' && record.url.trim().length > 0) {
      return record.url.trim();
    }
    return undefined;
  }

  private resolveLiveTabUrl(tabId: string): string | undefined {
    try {
      const usable = this.catalogue.listUsableTabs?.(tabId);
      const match = usable?.find((entry) => entry.id === tabId);
      if (typeof match?.url === 'string' && match.url.trim().length > 0) {
        return match.url.trim();
      }
    } catch {}
    try {
      const resolved = this.attachmentRegistry.getTabUrl?.(tabId);
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        return resolved.trim();
      }
    } catch {}
    return undefined;
  }

  /**
   * A route sweep moves the bound tab through every route and back, so a sweep that fails (or is
   * aborted) after the first navigation leaves the attachment on a document generation the tab no
   * longer has. The success path rotates onto the sweep's final generation; the failure path does
   * the same from the live measurement so no later write call is refused as stale.
   */
  private async resyncBindingToLiveGeneration(
    attachmentId: string,
    boundTabId: string | undefined,
    boundGeneration: number | undefined,
    options?: { expectedRevision?: string; liveGeneration?: number; allowSameOrBackward?: boolean; liveUrl?: string }
  ): Promise<string | undefined> {
    if (!boundTabId || this.catalogue.tabExists(boundTabId) === false) return undefined;
    const liveGeneration =
      options?.liveGeneration ??
      this.attachmentRegistry.getDocumentGeneration?.(boundTabId) ??
      this.catalogue.getDocumentGeneration?.(boundTabId);
    if (typeof liveGeneration !== 'number' || !Number.isFinite(liveGeneration) || liveGeneration < 1) return undefined;
    const normalizedLiveGen = Math.floor(liveGeneration);
    if (!options?.allowSameOrBackward && typeof boundGeneration === 'number' && normalizedLiveGen <= boundGeneration) {
      return undefined;
    }
    try {
      const liveUrl = options?.liveUrl ?? this.resolveLiveTabUrl(boundTabId);
      const rotated = await this.attachmentRegistry.updateAttachmentTab(
        attachmentId,
        boundTabId,
        normalizedLiveGen,
        {
          expectedTabId: boundTabId,
          ...(options?.expectedRevision ? { expectedRevision: options.expectedRevision } : {}),
        },
        liveUrl
      );
      return rotated ?? undefined;
    } catch {
      return undefined;
    }
  }

  private classifySettlement(
    err: unknown,
    policy: CapabilityEffectPolicy | undefined,
    control: ExecutionControlImpl
  ): { state: 'failed' | 'interrupted' | 'unknown'; code: string; message: string; details?: unknown } {
    const typed = err as { code?: string; message?: string; name?: string; details?: unknown };
    const typedCode = typeof typed?.code === 'string' && typed.code ? typed.code : undefined;
    const typedMessage = typeof typed?.message === 'string' && typed.message ? typed.message : undefined;
    const isTransportAbort = control.signal.aborted;
    const isAbort =
      isTransportAbort ||
      typed?.name === 'AbortError' ||
      (err instanceof Error && err.name === 'AbortError') ||
      typed?.code === 'ABORTED' ||
      typed?.code === 'CANCELLED';

    if (isAbort || typed?.code === 'PROCESS_INTERRUPTED') {
      const ack = control.cancellationAck;
      const effectStage = control.effectStage;
      if (control.cancellationSource === 'timeout') {
        // Budget deadline: a terminal EXECUTION_TIMEOUT. `unknown` when effects
        // started (cleanup cannot prove the page/artifact state), `interrupted`
        // when nothing was committed.
        const effectsStarted = effectStage !== 'not-started' || ack === 'effect-possible';
        return {
          state: effectsStarted ? 'unknown' : 'interrupted',
          code: 'EXECUTION_TIMEOUT',
          message: typedMessage || 'Execution exceeded its policy execution budget and was aborted',
          details: typed?.details,
        };
      }
      if (ack === 'no-effect' || (isTransportAbort && effectStage === 'not-started') || (policy?.effect === 'read' && effectStage === 'not-started')) {
        return {
          state: 'interrupted',
          code: typedCode || 'ABORTED',
          message: typedMessage || 'Execution was aborted before effects were committed',
          details: typed?.details,
        };
      }
      if (!isTransportAbort && effectStage === 'not-started') {
        return {
          state: 'failed',
          code: typedCode || 'ABORTED',
          message: typedMessage || 'Execution failed with unrequested internal abort',
          details: typed?.details,
        };
      }
      return {
        state: 'unknown',
        code: typedCode || 'ABORTED',
        message: 'Execution was aborted with indeterminate effect state',
        details: typed?.details ?? (typedMessage ? { cause: typedMessage } : undefined),
      };
    }

    if (typed?.code === 'TIMEOUT' || typed?.code === 'EXECUTION_TIMEOUT') {
      // Handler-forged timeout with no transport abort (the transport budget
      // deadline is classified above via cancellationSource === 'timeout'): a
      // timeout that never started an effect is a failure, not an interruption.
      const effectsStarted = control.effectStage !== 'not-started' || control.cancellationAck === 'effect-possible';
      return {
        state: effectsStarted ? 'unknown' : 'failed',
        code: typedCode || 'EXECUTION_TIMEOUT',
        message: typedMessage || (effectsStarted ? 'Execution timed out with indeterminate effect state' : 'Execution timed out'),
        details: typed?.details,
      };
    }

    if (typed?.code === 'EXECUTION_UNKNOWN') {
      return {
        state: 'unknown',
        code: 'EXECUTION_UNKNOWN',
        message: typedMessage || 'Execution ended in unknown state',
        details: typed?.details,
      };
    }

    const relayed = describeRelayedFailure(err);
    return {
      state: 'failed',
      code: relayed.code,
      message: relayed.message,
      details: this.withClosedTabFacts(relayed.code, relayed.details),
    };
  }

  /**
   * A stale-target refusal whose tab no longer exists carries who closed it, why and when, and the
   * live tab its session can rebind to, when the host that closed it still remembers. The facts
   * come from the host's own record keyed by the refused tab id; the raising site's details win.
   */
  private withClosedTabFacts(code: string, details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (code !== 'TARGET_STALE' || details?.cause !== 'tab-gone') return details;
    const staleTabId = [details.tabId, details.boundTabId, details.anchorTabId].find((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const closed = staleTabId ? this.catalogue.describeClosedTab(staleTabId.trim()) : undefined;
    if (!closed) return details;
    return {
      closedBy: closed.closedBy,
      closeReason: closed.closeReason,
      closedAt: closed.closedAt,
      ...(closed.replacementTabId ? { replacementTabId: closed.replacementTabId } : {}),
      ...details,
    };
  }

  /**
   * Write one rate-limited issue-register row per (capability, code) per
   * ISSUE_RECORD_WINDOW_MS for classified capability failures that would
   * otherwise reach the wire without any telemetry record. Interrupted /
   * aborted executions are expected control flow and stay out.
   */
  private recordTransportIssue(
    intent: ClientInvocationIntent,
    classified: { state: string; code: string; message: string }
  ): void {
    if (classified.state === 'interrupted') return;
    // Expected, caller-visible failure classes are policy/validation outcomes,
    // not defects — recording them would flood the register with noise.
    if (BENIGN_SETTLEMENT_CODES.has(classified.code)) return;
    const key = `${intent?.name ?? 'unknown'}|${classified.code}`;
    const now = Date.now();
    const last = this.issueRecordWindow.get(key) ?? 0;
    if (now - last < CapabilityTransportAdapter.ISSUE_RECORD_WINDOW_MS) return;
    // Bounded: tool×code cardinality is small, but a pathological capability
    // name set must not grow this map without limit — evict the stalest key.
    if (this.issueRecordWindow.size >= 256) {
      let stalest: string | undefined;
      let stalestAt = Infinity;
      for (const [k, t] of this.issueRecordWindow) {
        if (t < stalestAt) { stalest = k; stalestAt = t; }
      }
      if (stalest !== undefined) this.issueRecordWindow.delete(stalest);
    }
    this.issueRecordWindow.set(key, now);
    try {
      IssueRegister.getInstance().record({
        toolName: intent?.name ?? 'capability.dispatch',
        errorCode: classified.code,
        errorMessage: classified.message,
        severity: 'P3',
        issueClass: 'runtime',
        reasonCode: classified.code,
      });
    } catch {}
  }

  private canReadReceipt(
    grant?: string,
    requiredPermission?: string,
    recordedVisibility?: string
  ): boolean {
    return this.attachmentRegistry.canReadReceipt(
      grant as CapabilityRisk | undefined,
      requiredPermission as CapabilityRisk | undefined,
      recordedVisibility
    );
  }
  isFreshInspection(name: string, policy?: CapabilityEffectPolicy): boolean {
    const definition = this.catalogue?.get?.(name) as (FreshInspectionTrait & { policy?: CapabilityEffectPolicy }) | undefined;
    return isFreshInspectionCapability(name, policy, definition);
  }
}
