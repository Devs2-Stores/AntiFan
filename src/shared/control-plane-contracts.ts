import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { DeviceBinding, DeviceTarget } from './device-control-contracts';
export type { DeviceBinding, DeviceTarget } from './device-control-contracts';

export const CONTROL_PLANE_PROTOCOL_VERSION = 1;
export const SESSION_FORMAT_VERSION = 1;
export * from './theme-task-context';

/**
 * The control plane's process-level default lease: the project and workspace ids a runtime
 * starts with before any project window names its own, and the ids it keeps when no
 * `ANTIFAN_PROJECT_ID` / `ANTIFAN_WORKSPACE_ID` override is set. It is not a window and not a
 * tenant: no project window opens for it, no terminal is attributed to it, and no picker lists it.
 * Shared so Main and the terminal manager agree on one value.
 */
export const CONTROL_PLANE_DEFAULT_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000001';
export const CONTROL_PLANE_DEFAULT_WORKSPACE_ID = 'workspace-00000000-0000-4000-8000-000000000001';

/**
 * Owner-only personal browsing project ("For Me"): fixed identity across restarts,
 * isolated session partition (`persist:for-me-owner`), and fail-closed agent lock.
 */
export const PERSONAL_OWNER_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000002';
export const PERSONAL_OWNER_WORKSPACE_ID = 'workspace-00000000-0000-4000-8000-000000000002';
export const PERSONAL_OWNER_CAPSULE_ID = 'capsule-00000000-0000-4000-8000-000000000002';
export const PERSONAL_OWNER_PROJECT_NAME = 'For Me';
export const PERSONAL_OWNER_PARTITION = 'persist:for-me-owner';
export const PERSONAL_OWNER_PARTITION_RE = /^(?:persist:)?for-me-owner(?:-[a-z0-9_-]+)?$/i;
export const PERSONAL_OWNER_LOCK_CODE = 'FOR_ME_LOCKED';
export const PERSONAL_OWNER_DIR_ENV = 'ANTIFAN_FOR_ME_DIR';

export function derivePersonalOwnerProfilePartition(profileId?: string | null): string {
  const raw = typeof profileId === 'string' ? profileId.trim() : '';
  if (!raw || raw.toLowerCase() === 'default') return PERSONAL_OWNER_PARTITION;
  const safeKey = raw.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!safeKey || safeKey === 'default') return PERSONAL_OWNER_PARTITION;
  return `${PERSONAL_OWNER_PARTITION}-${safeKey}`;
}

export function isPersonalOwnerProjectId(projectId?: string | null): boolean {
  return typeof projectId === 'string' && projectId.trim() === PERSONAL_OWNER_PROJECT_ID;
}

export function isPersonalOwnerWorkspaceId(workspaceId?: string | null): boolean {
  return typeof workspaceId === 'string' && workspaceId.trim() === PERSONAL_OWNER_WORKSPACE_ID;
}

export function isPersonalOwnerCapsuleId(capsuleId?: string | null): boolean {
  return typeof capsuleId === 'string' && capsuleId.trim() === PERSONAL_OWNER_CAPSULE_ID;
}

export type ControlPlaneEntity = 'project' | 'workspace' | 'chat' | 'run' | 'attempt' | 'tool' | 'artifact' | 'binding' | 'invocation' | 'event' | 'message' | 'request' | 'idempotency' | 'attachment' | 'runtime' | 'session';
export type LifecycleState = 'open' | 'closed' | 'interrupted' | 'completed' | 'failed' | 'unknown';
export type RunState = 'queued' | 'starting' | 'streaming' | 'waiting-tool' | 'cancelling' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export type AttemptState = 'prepared' | 'dispatching' | 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export type CapabilityRisk = 'read' | 'write' | 'execute' | 'eval';
export type DeliveryState = 'prepared' | 'dispatching' | 'accepted-exact' | 'accepted-active-panel' | 'prompt-observed' | 'response-observed' | 'failed' | 'unknown' | 'unavailable';


/**
 * ============================================================================
 * AntiFan B-Lite v2 Loop Lifecycle & Ownership Split Contract
 * ============================================================================
 *
 * Epistemic & Architectural Boundary:
 * 1. Verification Engine Ownership:
 *    - The AntiFan verification engine owns evidence, artifact, and lifecycle state ONLY.
 *    - Adjudicates verdicts against deterministic & semantic evidence.
 *    - Has NO SOURCE-FILE ROLLBACK PATH inside the verification engine.
 *
 * 2. Workspace Mutation & Recovery Ownership (Main):
 *    - The ONLY writer to the workspace is Main's merge gate (after staging & audit).
 *    - Workspace recovery is strictly Main's path-scoped restore (restoring pre-merge bytes
 *      of named files from real disk snapshots).
 *    - Repo-wide destructive git commands (git checkout -- ., git clean -fd, git reset --hard)
 *      are forbidden by invariant.
 *
 * 3. Pre-existing Capability Exception:
 *    - `theme.qa_repair.begin` and `theme.qa_repair.verify` are pre-existing write-class
 *      capabilities in AntiFan that snapshot and can roll back the workspace to R0.
 *    - EXCEPTION STATUS: These capabilities are OUTSIDE the fixer allowlist (which admits
 *      only file.read and file.write in the staged workspace) and are NEVER invoked by
 *      this B-Lite v2 fix loop. Recorded here explicitly so this legacy capability does
 *      not silently contradict the strict ownership split.
 *
 * 4. SCOPE_DISCOVERY Contract:
 *    - SCOPE_DISCOVERY is a returned class (a fix that cannot proceed inside `allowedFiles`),
 *      consumed by Main to evaluate and issue a new FixRequest.
 *    - It must NEVER expand scope in place within the staged or real workspace.
 * ============================================================================
 */

/** Typed decision enum for fixer audit results */
export type FixDecision =
  | 'OK'
  | 'REFUSED_TOUCHED_PATH'
  | 'REFUSED_DIFF_BUDGET'
  | 'REFUSED_SCOPE_EXPANSION'
  | 'REFUSED_DRIFT'
  | 'REFUSED_TOOL_SURFACE'
  | 'REFUSED_SELF_VERIFICATION';

/** Route-refusal codes for reference identity assertions */
export type RouteRefusalCode =
  | 'URL_HOST_MISMATCH'
  | 'URL_THEME_MISMATCH'
  | 'URL_PATH_MISMATCH'
  | 'URL_EXPECTATION_MISSING'
  | 'TAB_HAS_NO_COMMITTED_URL';

/** Lifecycle states for B-Lite v2 fix loop rounds */
export type FixLifecycleState =
  | 'FIXED_VERIFIED'
  | 'REFUSED_SCOPE'
  | 'STALEMATE'
  | 'SCOPE_DISCOVERY';

/** Diff budget bounding changed files and bytes */
export interface FixDiffBudget {
  maxFiles: number;
  maxBytes: number;
}

/** FixRequest v2 specification passed to builder-fixer subagent */
export interface FixRequestV2 {
  runId: string;
  fixId: string;
  surfaceId: string;
  stagedRoot: string;
  baseManifestHash: string;
  allowedFiles: string[];
  forbiddenPaths: string[];
  diffBudget: FixDiffBudget;
  maxScopeExpansion: number;
  requestedTargets: string[];
  evidenceRefs: string[];
  targetCauseCode: string;
  returnShape: string;
}

/** FixResult v2 returned by builder-fixer subagent */
export interface FixResultV2 {
  decision: FixDecision;
  touchedPaths: string[];
  budgets: {
    files: number;
    bytes: number;
  };
  expandedPaths: string[];
  missingPaths: string[];
  toolSurface: string;
  selfVerificationClaimed: boolean;
  notes?: string;
}

/** Receipt payload for a SCOPE_DISCOVERY terminal outcome */
export interface ScopeDiscoveryReceipt {
  runId: string;
  fixId?: string;
  missingPaths: string[];
  requestedTargets: string[];
  notes?: string;
  evidencePath?: string;
  timestamp: number;
}
export interface ProjectRecord {
  id: string;
  name: string;
  dataRoot: string;
  state: 'open' | 'closed';
  createdAt: number;
  updatedAt: number;
  /** True only for the owner-only personal project ("For Me"); excluded from Orca sync and agent control. */
  personalOwnerOnly?: boolean;
  /** Project-level appearance shared by the picker and the Terminal Manager; absent when never set. */
  color?: string;
  starred?: boolean;
}

export interface WorkspaceRecord {
  id: string;
  projectId: string;
  rootPath: string;
  state: 'attached' | 'detached';
  createdAt: number;
  updatedAt: number;
}

export interface ChatRecord {
  id: string;
  projectId: string;
  workspaceId: string;
  title: string;
  state: 'open' | 'closed';
  createdAt: number;
  updatedAt: number;
}

export interface RunRecord {
  id: string;
  projectId: string;
  workspaceId: string;
  chatId: string;
  state: RunState;
  backendId: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExecutionAttempt {
  id: string;
  runId: string;
  projectId: string;
  workspaceId: string;
  chatId: string;
  state: AttemptState;
  backendId: string;
  backendSessionRef?: BackendSessionRef;
  commandId?: string;
  promptDigest?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ToolInvocation {
  id: string;
  runId: string;
  attemptId: string;
  capability: string;
  risk: CapabilityRisk;
  state: 'prepared' | 'running' | 'completed' | 'failed' | 'denied';
  startedAt?: number;
  completedAt?: number;
}

/** How long an artifact must be kept; mirrors the capability policy that staged it. */
export type ArtifactRetentionPolicy = 'ephemeral' | 'run-durable' | 'permanent';

export interface ArtifactRef {
  id: string;
  runId: string;
  attemptId: string;
  projectId: string;
  workspaceId: string;
  kind: 'dom' | 'screenshot' | 'console' | 'terminal' | 'attachment' | 'report';
  path: string;
  byteLength: number;
  sha256: string;
  mime: string;
  truncated: boolean;
  redacted: boolean;
  createdAt: number;
  /**
   * Declared by the staging caller rather than inferred from `kind`. `permanent` artifacts (staged
   * by report.generate) are exempt from the retention sweep. Absent on index entries written before
   * the field existed, where the store stays conservative.
   */
  retentionPolicy?: ArtifactRetentionPolicy;
}

export interface BrowserBinding {
  projectId: string;
  workspaceId: string;
  runtimeId: string;
  tabId: string;
  browserEpoch: number;
  documentGeneration: number;
}

export interface BrowserTarget extends BrowserBinding {
  url?: string;
}

export interface BackendSessionRef {
  backendId: string;
  providerSessionId?: string;
  opaqueRef: string;
  processPid?: number;
  createdAt: number;
}
export interface RuntimeLease {
  runtimeId: string;
  projectId: string;
  workspaceId?: string;
  token: string;
  protocolVersion: number;
  hostEpoch: number;
  ownerPid: number;
  issuedAt: number;
  expiresAt: number;
}

export interface CapabilityRequestContext {
  lease: RuntimeLease;
  leaseToken: string;
  projectId: string;
  workspaceId: string;
  runId?: string;
  attemptId?: string;
  browserTarget?: BrowserTarget;
  deviceTarget?: DeviceTarget;
  /**
   * Host-resolved device identity + session, written by the catalogue from the adapter's live binding.
   * This — not a caller-supplied `deviceTarget` — is what device operations execute against, so a
   * session can never drive a device identity the host did not itself observe.
   */
  deviceOperation?: DeviceBinding;
  grant?: 'read' | 'write' | 'execute' | 'eval';
  signal?: AbortSignal;
  control?: CapabilityExecutionControl;
}

export interface McpAttachmentLaunch {
  attachmentId: string;
  runId: string;
  attemptId: string;
  projectId: string;
  workspaceId: string;
  secret: string;
  backendId: string;
  issuedAt: number;
  expiresAt: number;
  hostEpoch: number;
  grant?: 'read' | 'write' | 'execute' | 'eval';
  tabId?: string;
  browserEpoch?: number;
  authorityRevision: AuthorityRevisionHandle;
}

export interface UntrustedCapabilityClaims {
  attachmentId?: string;
  attachmentSecret?: string;
  runId?: string;
  attemptId?: string;
  projectId?: string;
  workspaceId?: string;
  tabId?: string;
  browserEpoch?: number;
  expectedDocumentGeneration?: number;
  invocationId?: string;
  grant?: 'read' | 'write' | 'execute' | 'eval';
  ownerPid?: number;
}

export type AuthorityRevisionHandle = string;

export type InvocationState = 'claiming' | 'in_progress' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export type InvocationDispatchStage = 'pre_dispatch' | 'dispatch_started';

export type OwnerCancellationBehavior = 'abort-immediate' | 'drain-and-persist';
export type SubscriberDisconnectBehavior = 'abort-when-unobserved' | 'detach-and-continue';

export type EffectMarker = 'not-started' | 'effect-started' | 'effect-committed';
export type EffectAcknowledgement = 'no-effect' | 'effect-possible' | 'effect-committed';
export type CancellationAck = EffectAcknowledgement;

export interface CapabilityExecutionControl {
  readonly cancellationId?: string;
  readonly cancellationSource?: 'owner' | 'subscriber' | 'timeout' | 'system';
  readonly effectStage: EffectMarker;
  setEffectStage(stage: 'effect-started' | 'effect-committed'): void;
  readonly signal: AbortSignal;
  acknowledgeCancellation(cancellationId: string, ack: EffectAcknowledgement): boolean;
  readonly cancellationAck?: EffectAcknowledgement;
}
export interface ClientInvocationIntent<T = unknown> {
  requestId: string;
  idempotencyKey: string;
  attachmentId: string;
  attachmentSecret: string;
  authorityRevision: AuthorityRevisionHandle;
  name: string;
  params?: T;
}

export interface MainResolvedAuthority {
  attachmentId: string;
  authorityRevision: AuthorityRevisionHandle;
  revisionNumber: number;
  projectId: string;
  workspaceId?: string;
  runId: string;
  attemptId: string;
  backendId: string;
  grant: CapabilityRisk;
  hostEpoch: number;
  runtimePid: number;
  runtimeLeaseToken?: string;
  leaseExpiresAt: number;
  browserTarget?: BrowserTarget;
  issuedAt: number;
  /** Shop the session declared, verified against the project's binding. */
  shopId?: string;
  /** Effective environment of `shopId`; absent means unclassified (`production`). */
  environment?: ShopEnvironment;
  /** Audit actor metadata propagated from the session attachment. */
  actor?: McpAuditEvent['actor'];
}

export interface CapabilityEffectPolicy {
  effect: 'read' | 'idempotent-write' | 'destructive-mutation' | 'interactive-effect' | 'management';
  risk: CapabilityRisk;
  requiresBrowserTarget: boolean;
  /**
   * Device-scoped authority. Independent of `requiresBrowserTarget`: a physical device is a peer
   * execution surface, not a browser tab, so a capability may need one, the other, or (rarely) both.
   */
  requiresDeviceTarget: boolean;
  schedulerLane: 'short-passive' | 'event-wait' | 'viewport-gate' | 'unbounded';
  duplicateMode: 'in-process-join' | 'reject-concurrent';
  recordedVisibility: 'public' | 'tenant-scoped' | 'run-scoped' | 'redacted';
  receiptReadPermission: CapabilityRisk;
  timeoutMs: number;
  retentionPolicy: ArtifactRetentionPolicy;
  ownerCancellationBehavior: OwnerCancellationBehavior;
  subscriberDisconnectBehavior: SubscriberDisconnectBehavior;
  cancellationAckTimeoutMs: number;
  policyVersion: number;
  policyDigest: string;
}
/**
 * Policy as authored by a capability. `requiresDeviceTarget` may be omitted: capabilities written
 * before the device surface existed are host- or browser-scoped and must not be forced to state a
 * device requirement they can never have. The catalogue normalizes it to `false` while freezing, so
 * the frozen policy and its digest are never ambiguous.
 */
export type CapabilityEffectPolicyInput = Omit<CapabilityEffectPolicy, 'policyDigest' | 'requiresDeviceTarget'> & { requiresDeviceTarget?: boolean };
export interface InvocationBinding {
  attachmentId: string;
  idempotencyKey: string;
  authorityRevision: AuthorityRevisionHandle;
  canonicalCapability: string;
  parameterDigest: string;
  policyDigest: string;
}

export interface McpEvidence {
  timestamp?: number;
  tabId?: string;
  url?: string;
  title?: string;
  documentGeneration?: number;
  browserEpoch?: number;
  viewport?: { width: number; height: number };
  executionTier?: 'cdp_trusted' | 'isolated_synthetic';
  fallbackReason?: string;
  [key: string]: unknown;
}

export interface AuthoritativeInvocationReceipt<T = unknown> {
  invocationId: string;
  originRequestId: string;
  binding?: InvocationBinding;
  state: InvocationState;
  dispatchStage?: InvocationDispatchStage;
  startedAt: number;
  completedAt?: number;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  evidence?: McpEvidence;
  replacementAuthorityRevision?: AuthorityRevisionHandle;
}

export interface BrowserObserveInput {
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  components?: Array<'dom' | 'snapshot' | 'screenshot' | 'diagnostics' | 'network'>;
  timeoutMs?: number;
}

export interface BrowserObserveResult {
  browserEpoch: number;
  tabId: string;
  paneId: 'desktop' | 'mobile';
  documentGeneration: number;
  documentUrl: string;
  captureTimestamp: number;
  driftWindowMs: number;
  dom?: {
    html: string;
    artifactRef?: ArtifactRef;
    byteLength: number;
  };
  snapshot?: {
    generation: number;
    descriptorsCount: number;
    serializedBytes: number;
    rootSummary?: string;
  };
  screenshot?: {
    artifactRef: ArtifactRef;
    mime: 'image/png';
  };
  diagnostics?: unknown;
  network?: {
    inflightCount: number;
    isIdle: boolean;
  };
}

export interface BrowserWaitInput {
  tabId?: string;
  paneId?: 'desktop' | 'mobile';
  condition: 'selector' | 'ref' | 'document-loaded' | 'url' | 'network-idle' | 'dom-stable';
  selector?: string;
  ref?: string;
  urlPattern?: string;
  stabilityMs?: number;
  timeoutMs?: number;
}

export interface BrowserWaitResult {
  satisfied: boolean;
  condition: string;
  durationMs: number;
  documentGeneration: number;
}

export interface TerminalWaitInput {
  sessionId: string;
  condition: 'output-match' | 'exit' | 'silence' | 'run-idle';
  pattern?: string;
  sessionGeneration?: number;
  afterSeq?: number;
  silenceMs?: number;
  /** `run-idle` only: the run counter the OMP run must have reached before idle counts. */
  minRunSeq?: number;
  /**
   * `run-idle` only: epoch ms (the `writtenAt` a `terminal.write` returned). Idle counts only once the
   * run's `lastEventAt` is newer than this and the run has completed at least one turn.
   */
  afterEventAt?: number;
  timeoutMs?: number;
}

export interface TerminalWaitResult {
  satisfied: boolean;
  sessionGeneration: number;
  lastSeq: number;
  exitCode?: number;
  outputTail?: string;
}

export interface ArtifactReadInput {
  artifactId: string;
  offset?: number;
  limit?: number;
}

export interface ArtifactReadResult {
  artifactId: string;
  offset: number;
  limit: number;
  totalBytes: number;
  hasMore: boolean;
  mime: string;
  encoding: 'utf8' | 'base64';
  data: string;
}

export function canonicalJsonStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const record = val as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}
export function canonicalDigest(val: unknown): string {
  return crypto.createHash('sha256').update(canonicalJsonStringify(val), 'utf8').digest('hex');
}

export function computePolicyDigest(policy: CapabilityEffectPolicyInput): string {
  return canonicalDigest({
    effect: policy.effect,
    risk: policy.risk,
    requiresBrowserTarget: policy.requiresBrowserTarget,
    requiresDeviceTarget: Boolean(policy.requiresDeviceTarget),
    schedulerLane: policy.schedulerLane,
    duplicateMode: policy.duplicateMode,
    recordedVisibility: policy.recordedVisibility,
    receiptReadPermission: policy.receiptReadPermission,
    timeoutMs: policy.timeoutMs,
    retentionPolicy: policy.retentionPolicy,
    ownerCancellationBehavior: policy.ownerCancellationBehavior,
    subscriberDisconnectBehavior: policy.subscriberDisconnectBehavior,
    cancellationAckTimeoutMs: policy.cancellationAckTimeoutMs,
    policyVersion: policy.policyVersion,
  });
}

export interface InternalChildCapabilityResponse {
  ok: boolean;
  state?: InvocationState;
  data?: unknown;
  error?: { code?: string; message: string; details?: unknown };
  replacementAuthorityRevision?: string;
}

export interface CapabilityDispatchRuntimeOptions {
  signal?: AbortSignal;
  progressSink?: { onProgress: (event: unknown) => void };
}
export interface ChildDispatchSpec {
  stepId: string;
  attempt: number;
  intent: ClientInvocationIntent;
  /** Step-scoped abort signal (step timeout / caller abort union). Unioned with the parent invocation's execControl.signal inside the transport so parent deadline aborts reach in-flight children. */
  signal?: AbortSignal;
}


export interface AuthenticatedCapabilityContext {
  attachmentId: string;
  runId: string;
  attemptId: string;
  projectId: string;
  workspaceId: string;
  chatId?: string;
  backendId: string;
  hostEpoch: number;
  invocationId: string;
  lease: RuntimeLease;
  leaseToken: string;
  browserTarget?: BrowserTarget;
  deviceTarget?: DeviceTarget;
  deviceOperation?: DeviceBinding;
  grant?: 'read' | 'write' | 'execute' | 'eval';
  signal?: AbortSignal;
  control?: CapabilityExecutionControl;
  progressSink?: { onProgress: (event: unknown) => void };
  authorityRevision?: string;
  /** Terminal session that minted the attachment, when verified by the control plane. */
  originTerminalSessionId?: string;
  /** Shop the session declared, verified against the project's binding. */
  shopId?: string;
  /** Effective environment of `shopId`; absent means unclassified (`production`). */
  environment?: ShopEnvironment;
  /** Audit actor metadata propagated from the session attachment. */
  actor?: McpAuditEvent['actor'];
  dispatchChildIntent?: (spec: ChildDispatchSpec) => Promise<InternalChildCapabilityResponse>;
}
export type AttachmentState = 'issued' | 'bound' | 'active' | 'revoked' | 'expired' | 'stale' | 'suspended';

export interface ExecutionAttachmentRecord {
  id: string;
  runId: string;
  attemptId: string;
  projectId: string;
  workspaceId: string;
  chatId?: string;
  backendId: string;
  secretHash: string;
  state: AttachmentState;
  hostEpoch: number;
  issuedAt: number;
  expiresAt: number;
  revokedAt?: number;
  revocationReason?: string;
  boundPid?: number;
  connectionId?: string;
  grant?: 'read' | 'write' | 'execute' | 'eval';
  tabId?: string;
  /**
   * When the session was minted from an in-app terminal (startSession carried a
   * `terminalSessionId`), the minting terminal's id is stamped here. The registry
   * re-resolves that terminal's owning project on every validate: a terminal moved
   * to another project must refuse instead of silently retaining browser authority
   * over the project it was minted under.
   */
  originTerminalSessionId?: string;
  browserEpoch?: number;
  documentGeneration?: number;
  lease?: RuntimeLease;
  leaseToken?: string;
  browserTarget?: BrowserTarget;
  authorityRevision: AuthorityRevisionHandle;
  revisionNumber: number;
  /** Shop the session declared (`ANTIFAN_SHOP_ID`), verified against the project's binding. */
  shopId?: string;
  /** Environment of `shopId`; absent means the shop is unclassified and treated as `production`. */
  environment?: ShopEnvironment;
  /** Who drives the session (Orca session/task/dispatch, OMP, Leader worker). Audit only. */
  actor?: McpAuditEvent['actor'];
}

export interface CapabilityDefinition<TParams = Record<string, unknown>, TResult = unknown> {
  name: string;
  description: string;
  risk: CapabilityRisk;
  requiresBrowserTarget?: boolean;
  requiresDeviceTarget?: boolean;
  /**
   * Set only on the capability that establishes the device automation session (opening Safari): it
   * must run against a device that has no session yet, so a session-less target is legal for it and
   * for nothing else.
   */
  allowMissingDeviceSession?: boolean;
  inputSchema: Record<string, unknown>;
  policy: CapabilityEffectPolicyInput;
  execute: (params: TParams, context: CapabilityRequestContext) => Promise<TResult> | TResult;
}

export interface RegisteredCapability<TParams = Record<string, unknown>, TResult = unknown> extends Omit<CapabilityDefinition<TParams, TResult>, 'policy'> {
  policy: CapabilityEffectPolicy;
}
export interface ControlPlaneEvent<T = unknown> {
  formatVersion: number;
  id: string;
  sequence: number;
  type: string;
  projectId: string;
  workspaceId?: string;
  chatId?: string;
  runId?: string;
  attemptId?: string;
  createdAt: number;
  payload: T;
}

export interface ReceiptBinding {
  commandId: string;
  promptDigest: string;
  projectId: string;
  workspaceId: string;
  canonicalWorkspace: string;
  hostInstanceId: string;
  hostEpoch: number;
  attemptId: string;
  backendSessionRef: string;
}

export interface AuthoritativeReceipt {
  formatVersion: number;
  id: string;
  binding: ReceiptBinding;
  state: 'prepared' | 'accepted' | 'completed' | 'failed' | 'unknown';
  deliveryState: DeliveryState;
  createdAt: number;
  completedAt?: number;
  errorCode?: string;
  errorMessage?: string;
}

export type CapabilityErrorCode =
  | 'UNAUTHENTICATED'
  | 'LEASE_EXPIRED'
  | 'PROJECT_MISMATCH'
  | 'WORKSPACE_MISMATCH'
  | 'WORKSPACE_NOT_THEME'
  | 'WORKSPACE_UNBOUND'
  | 'FILE_LOCK_TIMEOUT'
  | 'RUNTIME_MISMATCH'
  | 'TARGET_REQUIRED'
  | 'TARGET_STALE'
  | 'TARGET_MISMATCH'
  | 'TARGET_NOT_ACTIVATABLE'
  | 'ACTIVATION_DEFERRED_USER_INPUT'
  | 'TARGET_BUSY_DRAINING'
  | 'POLICY_DENIED'
  | 'CAPABILITY_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'OUTSIDE_WORKSPACE'
  | 'ARTIFACT_TOO_LARGE'
  | 'RUNTIME_DRAINING'
  | 'ATTACHMENT_REQUIRED'
  | 'ATTACHMENT_INVALID'
  | 'ATTACHMENT_STALE'
  | 'LINEAGE_MISMATCH'
  | 'AUTHENTICATION_DENIED'
  | 'BINDING_COLLISION'
  | 'DURABILITY_FAILED'
  | 'REVISION_STALE'
  | 'ATTEMPT_INACTIVE'
  | 'HOST_EPOCH_STALE'
  | 'LEDGER_CLAIM_FAILED'
  | 'ATTEMPT_NOT_ACTIVE'
  | 'PROCESS_MISMATCH'
  | 'MCP_CONTEXT_REQUIRED'
  | 'REPLAY_DENIED'
  | 'LAUNCH_ERROR'
  | 'REF_STALE'
  | 'REF_NOT_FOUND'
  | 'REF_AMBIGUOUS'
  | 'REF_DETACHED'
  | 'REF_DOCUMENT_MUTATED'
  | 'SELECTOR_NOT_FOUND'
  | 'INVALID_SELECTOR'
  | 'ELEMENT_DISABLED'
  | 'ELEMENT_NOT_ACTIONABLE'
  | 'HOVER_NOT_ACTIVE'
  | 'CLICK_NOT_DELIVERED'
  | 'ELEMENT_NOT_VISIBLE'
  | 'TARGET_OBSCURED'
  | 'TARGET_ZERO_SIZE'
  | 'LOCATOR_NOT_FOUND'
  | 'LOCATOR_AMBIGUOUS'
  | 'EXECUTION_ERROR'
  | 'COLLECTION_ERROR'
  | 'EVAL_HARD_TIMEOUT'
  | 'FILE_NOT_FOUND'
  | 'FINGERPRINT_MISMATCH'
  | 'NODE_DETACHED'
  | 'CAPABILITY_OVERLOADED'
  | 'PREEMPTED_BY_USER'
  | 'HMR_DRIFT'
  | 'INTEGRITY_COMPROMISED'
  | 'SESSION_STALE'
  | 'SESSION_CLOSED'
  | 'WAIT_TIMEOUT'
  | 'WAIT_ABORTED'
  | 'STORE_CONTEXT_MISMATCH'
  | 'CAS_MISMATCH'
  | 'STALE_LINEAGE'
  | 'CAPTURE_BACKEND_SWITCH'
  | 'CAPTURE_LIFT_BUSY'
  | 'RESOURCE_FAILURE'
  | 'SETTLE_INCOMPLETE'
  | 'TRANSACTION_CONFLICT'
  | 'BASELINE_TAMPERED'
  | 'TERMINAL_FORBIDDEN'
  | 'TERMINAL_BUSY'
  | 'TERMINAL_LIMIT'
  | 'OMP_NOT_RUNNING'
  | 'TERMINAL_SCOPE_UNRESOLVED'
  | 'USER_VISIBLE_OPERATION_FORBIDDEN'
  | 'NO_RENDER_SURFACE'
  | 'HOST_WINDOW_HIDDEN'
  | 'QA_BUSY'
  | 'SHEET_PROTECTED_RANGE'
  | 'VIEWPORT_NOT_APPLIED'
  | 'CAPTURE_VIEWPORT_NOT_RESTORED'
  | 'REFERENCE_MATERIALIZATION_INCOMPLETE'
  | 'REFUSED_TOOL_SURFACE'
  | 'URL_HOST_MISMATCH'
  | 'URL_THEME_MISMATCH'
  | 'URL_PATH_MISMATCH'
  | 'URL_EXPECTATION_MISSING'
  | 'DEVICE_TRANSPORT_UNREACHABLE'
  | 'DEVICE_NOT_CONNECTED'
  | 'DEVICE_NOT_TRUSTED'
  | 'DEVICE_DEVELOPER_MODE_REQUIRED'
  | 'DEVICE_UI_AUTOMATION_REQUIRED'
  | 'DEVICE_WDA_NOT_READY'
  | 'DEVICE_SESSION_FAILED'
  | 'DEVICE_OPERATION_UNSUPPORTED'
  | 'DEVICE_TARGET_STALE'
  | 'ATTACHMENT_REBIND_FAILED'
  | 'TARGET_TRANSITION_UNCOMMITTED'
  | 'SCOPE_MISMATCH'
  | 'ROUTE_UNRESOLVED'
  | 'NAVIGATION_FAILED'
  | 'SUCCESS_WITH_REPLACEMENT_AUTHORITY_REQUIRED'
  | 'WORKSPACE_SHOP_UNBOUND'
  | 'TARGET_TAB_REQUIRED'
  | 'TAB_SHOP_UNVERIFIED'
  | 'SHOP_IDENTITY_MISMATCH'
  | 'EVAL_EXCEPTION'
  | 'TAB_NOT_ATTACHED'
  | 'SHEET_NOT_EDITABLE'
  | 'SHEET_SELECTION_UNCONFIRMED'
  | 'SHEET_PRECONDITION_FAILED'
  | 'SHEET_HEADER_PROTECTED'
  | 'SHEET_WRITE_UNVERIFIED'
  | 'GREENFIELD_BASELINE_EXISTS'
  | 'TAB_HAS_NO_COMMITTED_URL'
  | 'DIALOG_OPEN'
  | 'NO_DIALOG_OPEN'
  | 'ANTI_BOT_CHALLENGE'
  | 'PROJECT_IDENTITY_REQUIRED'
  | 'ENVIRONMENT_MISMATCH';

/** Why a `TARGET_STALE` refusal was raised: lets a caller choose between re-inspecting, rebinding and giving up. */
export type TargetStaleCause = 'dom-drift' | 'tab-gone' | 'poisoned' | 'unowned' | 'closing' | 'navigated-away' | 'aborted';

/**
 * Shape convention for `CapabilityError.details` on fail-closed refusals
 * (TARGET_REQUIRED, TARGET_MISMATCH, TARGET_STALE, POLICY_DENIED,
 * TERMINAL_SCOPE_UNRESOLVED, CAPTURE_NOT_READY, OUTSIDE_WORKSPACE,
 * REVISION_STALE): every refusal names the next legitimate call in
 * `recovery`, and states `cause` when the real reason differs from the
 * message. The refusal condition itself never changes because of this.
 */
export interface RefusalDetails {
  cause?: string;
  recovery?: string;
  liveState?: Record<string, unknown>;
}

export class CapabilityError extends Error {
  readonly code: CapabilityErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: CapabilityErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CapabilityError';
    this.code = code;
    this.details = details;
  }
}

export type RuntimeLifecycle = 'active' | 'draining' | 'drained' | 'legacy';

export interface RuntimeFeatureSwitch {
  mode: 'standalone' | 'legacy';
  lifecycle: RuntimeLifecycle;
}

export function makeControlPlaneId(entity: ControlPlaneEntity): string {
  return `${entity}-${crypto.randomUUID()}`;
}

export function isControlPlaneId(value: unknown, entity?: ControlPlaneEntity): value is string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,32}-[0-9a-f-]{20,}$/.test(value)) return false;
  return !entity || value.startsWith(`${entity}-`);
}

export function validateControlPlaneId(value: unknown, entity: ControlPlaneEntity): string {
  if (!isControlPlaneId(value, entity)) throw new CapabilityError('INVALID_ARGUMENT', `Invalid ${entity} ID`);
  return value;
}

function pathApi(value: string): typeof path {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') ? path.win32 : path;
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || process.platform === 'win32';
}

export function canonicalizeWorkspaceRoot(root: string): string {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Workspace root is required');
  }
  const api = pathApi(root);
  const resolved = api.resolve(root);
  let real: string;
  try {
    real = fs.realpathSync.native(resolved);
  } catch (err: unknown) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Workspace root cannot be resolved: ${root}`, { root, error: String(err) });
  }
  const trimmed = real.replace(/[\\/]+$/, '');
  return isWindowsPath(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function assertWorkspaceContained(root: string, candidate: string, allowRoot = false): string {
  const canonicalRoot = canonicalizeWorkspaceRoot(root);
  const api = pathApi(candidate);
  const resolved = api.resolve(candidate);
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync.native(resolved);
  } catch {
    realCandidate = resolved;
  }
  const trimmed = realCandidate.replace(/[\\/]+$/, '');
  const canonicalCandidate = isWindowsPath(trimmed) ? trimmed.toLowerCase() : trimmed;
  const isWin = isWindowsPath(canonicalRoot);
  const normApi = isWin ? path.win32 : path.posix;
  const relative = normApi.relative(canonicalRoot, canonicalCandidate);
  if (relative === '' && allowRoot) return canonicalCandidate;
  if (relative === '' || relative === '..' || relative.startsWith('..' + normApi.sep) || normApi.isAbsolute(relative)) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Path is outside the attached workspace: "${canonicalCandidate}" is not under "${canonicalRoot}"`, {
      root: canonicalRoot,
      candidate: canonicalCandidate,
      failedCheck: 'filePath',
      recovery: `pass a path inside ${canonicalRoot} (or relative to it)`,
    });
  }
  return canonicalCandidate;
}

export function assertNoReparseTraversal(root: string, candidate: string): void {
  const api = pathApi(root);
  const resolvedRoot = api.resolve(root);
  const resolvedCandidate = api.resolve(candidate);
  const isWin = isWindowsPath(resolvedRoot);
  const normApi = isWin ? path.win32 : path.posix;

  const rootNorm = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
  const candNorm = isWin ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const relative = normApi.relative(rootNorm, candNorm);
  if (relative === '..' || relative.startsWith('..' + normApi.sep) || normApi.isAbsolute(relative)) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Path is outside the attached workspace: "${resolvedCandidate}" is not under "${resolvedRoot}"`, {
      root: resolvedRoot,
      candidate: resolvedCandidate,
      failedCheck: 'filePath',
      recovery: `pass a path inside ${resolvedRoot} (or relative to it)`,
    });
  }

  // Check root segments first to ensure root is not behind a symlink/junction
  const parsedRoot = api.parse(resolvedRoot);
  let current = parsedRoot.root;
  const rootSegments = resolvedRoot.slice(parsedRoot.root.length).split(/[\\/]+/).filter(Boolean);
  for (const segment of rootSegments) {
    current = api.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new CapabilityError('OUTSIDE_WORKSPACE', `Symlink or junction traversal is not permitted: ${current}`);
      }
    } catch (error: unknown) {
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError('OUTSIDE_WORKSPACE', `Path segment inaccessible: ${current}`);
    }
  }

  // Check candidate descendant segments
  const parts = relative ? relative.split(/[\\/]+/).filter(Boolean) : [];
  current = resolvedRoot;
  for (const part of parts) {
    current = api.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new CapabilityError('OUTSIDE_WORKSPACE', `Symlink or junction traversal is not permitted: ${current}`);
      }
    } catch (error: unknown) {
      if (error instanceof CapabilityError) throw error;
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw new CapabilityError('OUTSIDE_WORKSPACE', `Path segment inaccessible: ${current}`);
    }
  }
}

export const SECRET_VERIFIER_PREFIX = 'v1:sha256:';

export function hashSecret(secret: string): string {
  const digest = crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
  return `${SECRET_VERIFIER_PREFIX}${digest}`;
}

export function verifySecret(secret: string, secretHash: string): boolean {
  if (typeof secret !== 'string' || typeof secretHash !== 'string') return false;
  if (!secretHash.startsWith(SECRET_VERIFIER_PREFIX)) return false;
  const targetHash = secretHash.slice(SECRET_VERIFIER_PREFIX.length);
  const computed = crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
  try {
    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(targetHash, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function validateLaunchPath(rootPath: string, candidatePath?: string): { canonicalRoot: string; canonicalLaunchCwd: string } {
  if (typeof rootPath !== 'string' || rootPath.trim().length === 0) {
    throw new CapabilityError('INVALID_ARGUMENT', 'Workspace rootPath is required');
  }
  const api = pathApi(rootPath);
  const resolvedRoot = api.resolve(rootPath);
  if (!fs.existsSync(resolvedRoot)) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Workspace root does not exist: ${rootPath}`);
  }
  const rootStat = fs.statSync(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Workspace root is not a directory: ${rootPath}`);
  }
  const canonicalRoot = canonicalizeWorkspaceRoot(resolvedRoot);

  const target = candidatePath && candidatePath.trim().length > 0 ? candidatePath : resolvedRoot;
  const resolvedCandidate = api.resolve(target);
  if (!fs.existsSync(resolvedCandidate)) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Launch path does not exist: ${target}`);
  }
  const candStat = fs.statSync(resolvedCandidate);
  if (!candStat.isDirectory()) {
    throw new CapabilityError('OUTSIDE_WORKSPACE', `Launch path is not a directory: ${target}`);
  }

  assertNoReparseTraversal(resolvedRoot, resolvedCandidate);
  const canonicalLaunchCwd = assertWorkspaceContained(canonicalRoot, resolvedCandidate, true);
  return { canonicalRoot, canonicalLaunchCwd };
}

export function issueRuntimeLease(projectId: string, workspaceId?: string, ttlMs = 30_000, hostEpoch = 1): RuntimeLease {
  const now = Date.now();
  return {
    runtimeId: makeControlPlaneId('binding'),
    projectId: validateControlPlaneId(projectId, 'project'),
    workspaceId: workspaceId ? validateControlPlaneId(workspaceId, 'workspace') : undefined,
    token: crypto.randomBytes(32).toString('hex'),
    protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    hostEpoch,
    ownerPid: process.pid,
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
}

export function assertRuntimeLease(lease: RuntimeLease, expected: { projectId: string; workspaceId?: string; hostEpoch?: number; token?: string }, now = Date.now()): void {
  if (!lease || typeof lease.token !== 'string') throw new CapabilityError('UNAUTHENTICATED', 'Runtime lease is required');
  if (lease.expiresAt <= now) throw new CapabilityError('LEASE_EXPIRED', 'Runtime lease has expired');
  if (expected.token !== undefined) {
    const actual = Buffer.from(lease.token);
    const supplied = Buffer.from(expected.token);
    if (actual.length !== supplied.length || !crypto.timingSafeEqual(actual, supplied)) throw new CapabilityError('UNAUTHENTICATED', 'Runtime lease token is invalid');
  }
  if (lease.projectId !== expected.projectId) throw new CapabilityError('PROJECT_MISMATCH', 'Runtime lease Project does not match request');
  if (expected.workspaceId !== undefined && lease.workspaceId !== expected.workspaceId) throw new CapabilityError('WORKSPACE_MISMATCH', 'Runtime lease Workspace does not match request');
  if (expected.hostEpoch !== undefined && lease.hostEpoch !== expected.hostEpoch) throw new CapabilityError('TARGET_STALE', 'Runtime lease host epoch is stale');
}

export function assertExactBrowserTarget(
  target: BrowserTarget | undefined,
  expected: Pick<BrowserBinding, 'projectId' | 'workspaceId' | 'runtimeId'> & Partial<Pick<BrowserBinding, 'browserEpoch' | 'documentGeneration'>>,
  allowMissingTab = false
): BrowserTarget {
  if (!target) throw new CapabilityError('TARGET_REQUIRED', 'An explicit BrowserTarget is required');
  if (target.projectId !== expected.projectId || target.workspaceId !== expected.workspaceId || target.runtimeId !== expected.runtimeId) throw new CapabilityError('WORKSPACE_MISMATCH', 'Browser target ownership does not match request');
  if (expected.browserEpoch !== undefined && target.browserEpoch !== expected.browserEpoch) throw new CapabilityError('TARGET_STALE', 'Browser target epoch is stale');
  if (expected.documentGeneration !== undefined && target.documentGeneration !== expected.documentGeneration) throw new CapabilityError('TARGET_STALE', 'Browser target document generation is stale');
  if (!allowMissingTab && !target.tabId) throw new CapabilityError('TARGET_REQUIRED', 'Browser target tabId is required');
  return target;
}

/**
 * Device counterpart to `assertExactBrowserTarget`.
 *
 * Two independent staleness dimensions are reported separately because recovery differs:
 *   - `deviceEpoch` — the physical attachment changed; the caller must re-discover the device.
 *   - `sessionGeneration` — the automation session was recreated on the same attached device; the
 *     caller may rebind without re-discovering. A phone still plugged in after WebDriverAgent crashed
 *     must never be reported as a removed device.
 * Ownership mismatch stays `WORKSPACE_MISMATCH`: cross-tenant targeting is not recoverable by retry.
 */
export function assertExactDeviceTarget(
  target: DeviceTarget | undefined,
  expected: Pick<DeviceBinding, 'projectId' | 'workspaceId' | 'runtimeId' | 'deviceId'> & Partial<Pick<DeviceBinding, 'deviceEpoch' | 'sessionGeneration'>> & { sessionId?: string },
  options: { allowMissingSession?: boolean } = {}
): DeviceTarget {
  if (!target) throw new CapabilityError('TARGET_REQUIRED', 'An explicit DeviceTarget is required');
  if (target.projectId !== expected.projectId || target.workspaceId !== expected.workspaceId || target.runtimeId !== expected.runtimeId) {
    throw new CapabilityError('WORKSPACE_MISMATCH', 'Device target ownership does not match request');
  }
  if (target.deviceId !== expected.deviceId) {
    // Multi-device host: two phones can be attached at once, so an otherwise fresh target can still
    // name the wrong one. Epoch equality alone would accept it, because epochs are per-device.
    throw new CapabilityError(
      'DEVICE_TARGET_STALE',
      `Device target names '${target.deviceId}' but the live device is '${expected.deviceId}'`,
      { expectedDeviceId: expected.deviceId, actualDeviceId: target.deviceId, canRebind: true }
    );
  }
  if (expected.deviceEpoch !== undefined && target.deviceEpoch !== expected.deviceEpoch) {
    throw new CapabilityError(
      'DEVICE_TARGET_STALE',
      `Device attachment changed: target epoch ${target.deviceEpoch} does not match live epoch ${expected.deviceEpoch}`,
      { expectedDeviceEpoch: expected.deviceEpoch, actualDeviceEpoch: target.deviceEpoch, canRebind: true }
    );
  }
  if (expected.sessionGeneration !== undefined && target.sessionGeneration !== expected.sessionGeneration) {
    throw new CapabilityError(
      'DEVICE_TARGET_STALE',
      `Device automation session was recreated: target session generation ${target.sessionGeneration} does not match live generation ${expected.sessionGeneration}`,
      { expectedSessionGeneration: expected.sessionGeneration, actualSessionGeneration: target.sessionGeneration, canRebind: true }
    );
  }
  if (!options.allowMissingSession && !target.sessionId) {
    throw new CapabilityError('TARGET_REQUIRED', 'Device target sessionId is required');
  }
  return target;
}

export function createEvent<T>(input: Omit<ControlPlaneEvent<T>, 'formatVersion' | 'id'>): ControlPlaneEvent<T> {
  return { ...input, formatVersion: SESSION_FORMAT_VERSION, id: makeControlPlaneId('event') };
}

export function digestText(value: string): string {
  return crypto.createHash('sha256').update(value.replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex');
}

/** How the project/shop identity gate treats a call it would refuse: `warn` only audits it. */
export type P0IdentityMode = 'warn' | 'enforce';

/** Environment of a shop binding. A shop without an explicit environment is treated as `production`. */
export type ShopEnvironment = 'dev' | 'staging' | 'production';

/**
 * One append-only line of the durable MCP audit log
 * (`<dataRoot>/control-plane-v2/audit/mcp-audit-YYYY-MM-DD.jsonl`). Carries no secrets, cookies,
 * typed text or raw params: only `paramDigest` and a redacted target.
 */
export interface McpAuditEvent {
  ts: string;
  kind: 'pairing' | 'invocation' | 'core-write';
  invocationId?: string;
  attachmentId?: string;
  actor: {
    clientClass?: string;
    actorId?: string;
    taskId?: string;
    dispatchId?: string;
    role?: string;
    ownerPid?: number;
    originTerminalSessionId?: string | null;
  };
  identity: {
    projectId?: string;
    workspaceId?: string;
    shopId?: string;
    environment?: ShopEnvironment;
  };
  action: {
    capability?: string;
    risk?: string;
    grant?: string;
    tabId?: string;
    targetUrl?: string;
    targetDomain?: string;
    paramDigest?: string;
    redactedTarget?: Record<string, unknown>;
  };
  approvalId?: string | null;
  outcome: 'completed' | 'failed' | 'denied' | 'would-deny' | 'unknown';
  /** Set when the identity gate ran in `warn` mode and let a call through that `enforce` refuses. */
  wouldDeny?: boolean;
  errorCode?: string | null;
  durationMs?: number;
}

export type ShopPlatform = 'haravan' | 'sapo' | 'shopify' | 'non-shop';
export type ShopWritePolicy = 'read-only' | 'dev-write' | 'prod-approval-required';

export interface ProjectShopBinding {
  shopId: string;
  platform: ShopPlatform;
  environment?: ShopEnvironment;
  workspaceId?: string;
  storefrontDomains?: string[];
  adminOrigins?: string[];
  liveThemeId?: string;
  draftThemeIds?: string[];
  allowedSheetIds?: string[];
  allowedExternalDomains?: string[];
  writePolicy?: ShopWritePolicy;
  updatedAt?: number;
  updatedBy?: 'owner' | 'migration';
}

const SHOP_ID_PATTERN = /^(haravan|sapo|shopify|non-shop):([a-z0-9][a-z0-9._-]{0,252})$/;
const BINDING_THEME_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
const SHOP_PLATFORMS: ReadonlySet<string> = new Set(['haravan', 'sapo', 'shopify', 'non-shop']);
const SHOP_ENVIRONMENTS: ReadonlySet<string> = new Set(['dev', 'staging', 'production']);
const SHOP_WRITE_POLICIES: ReadonlySet<string> = new Set(['read-only', 'dev-write', 'prod-approval-required']);

export function resolveP0IdentityMode(env: Record<string, string | undefined> = process.env): P0IdentityMode {
  const raw = typeof env?.ANTIFAN_P0_IDENTITY_MODE === 'string'
    ? env.ANTIFAN_P0_IDENTITY_MODE.trim().toLowerCase()
    : '';
  return raw === 'enforce' ? 'enforce' : 'warn';
}

export function parseShopId(
  raw: unknown,
): { shopId: string; platform: ShopPlatform; identifier: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  const match = SHOP_ID_PATTERN.exec(normalized);
  if (!match) return undefined;
  const platform = match[1] as ShopPlatform;
  const identifier = match[2]!;
  return {
    shopId: `${platform}:${identifier}`,
    platform,
    identifier,
  };
}

export function effectiveShopEnvironment(
  binding?: Pick<ProjectShopBinding, 'environment'> | null,
): ShopEnvironment {
  if (binding?.environment === 'dev' || binding?.environment === 'staging') {
    return binding.environment;
  }
  return 'production';
}

function sanitizeStringList(raw: unknown, lowercase = false): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 256) continue;
    const normalized = lowercase ? trimmed.toLowerCase() : trimmed;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 64) break;
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizeProjectShopBinding(input: unknown): ProjectShopBinding | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  const parsedShop = parseShopId(raw.shopId);
  if (!parsedShop) return undefined;

  if (raw.platform !== undefined) {
    if (typeof raw.platform !== 'string' || !SHOP_PLATFORMS.has(raw.platform)) return undefined;
    if (raw.platform !== parsedShop.platform) return undefined;
  }

  let environment: ShopEnvironment | undefined;
  if (raw.environment !== undefined && raw.environment !== null && raw.environment !== '') {
    if (typeof raw.environment !== 'string') return undefined;
    const envNorm = raw.environment.trim().toLowerCase();
    if (!SHOP_ENVIRONMENTS.has(envNorm)) return undefined;
    environment = envNorm as ShopEnvironment;
  }

  let workspaceId: string | undefined;
  if (raw.workspaceId !== undefined && raw.workspaceId !== null && raw.workspaceId !== '') {
    if (!isControlPlaneId(raw.workspaceId, 'workspace')) return undefined;
    workspaceId = raw.workspaceId;
  }

  let liveThemeId: string | undefined;
  if (raw.liveThemeId !== undefined && raw.liveThemeId !== null && raw.liveThemeId !== '') {
    if (typeof raw.liveThemeId !== 'string') return undefined;
    const trimmed = raw.liveThemeId.trim();
    if (!BINDING_THEME_ID_PATTERN.test(trimmed)) return undefined;
    liveThemeId = trimmed;
  }

  let draftThemeIds: string[] | undefined;
  if (Array.isArray(raw.draftThemeIds)) {
    const cleaned = sanitizeStringList(raw.draftThemeIds, false)?.filter((id) => BINDING_THEME_ID_PATTERN.test(id));
    if (cleaned && cleaned.length > 0) draftThemeIds = cleaned;
  }

  let writePolicy: ShopWritePolicy | undefined;
  if (raw.writePolicy !== undefined && raw.writePolicy !== null && raw.writePolicy !== '') {
    if (typeof raw.writePolicy !== 'string' || !SHOP_WRITE_POLICIES.has(raw.writePolicy)) return undefined;
    writePolicy = raw.writePolicy as ShopWritePolicy;
  }

  const storefrontDomains = sanitizeStringList(raw.storefrontDomains, true);
  const adminOrigins = sanitizeStringList(raw.adminOrigins, false);
  const allowedSheetIds = sanitizeStringList(raw.allowedSheetIds, false);
  const allowedExternalDomains = sanitizeStringList(raw.allowedExternalDomains, true);

  const binding: ProjectShopBinding = {
    shopId: parsedShop.shopId,
    platform: parsedShop.platform,
    ...(environment ? { environment } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(storefrontDomains ? { storefrontDomains } : {}),
    ...(adminOrigins ? { adminOrigins } : {}),
    ...(liveThemeId ? { liveThemeId } : {}),
    ...(draftThemeIds ? { draftThemeIds } : {}),
    ...(allowedSheetIds ? { allowedSheetIds } : {}),
    ...(allowedExternalDomains ? { allowedExternalDomains } : {}),
    ...(writePolicy ? { writePolicy } : {}),
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
    ...(raw.updatedBy === 'owner' || raw.updatedBy === 'migration' ? { updatedBy: raw.updatedBy } : {}),
  };

  return binding;
}

export function buildProjectIdentityRequiredMessage(
  reason: string,
  extra?: { projectId?: string },
): string {
  const projectHint = extra?.projectId || '<projectId>';
  return (
    `${reason}. ` +
    'Cách sửa: (1) Đặt biến môi trường ANTIFAN_PROJECT_ID=<projectId> và ANTIFAN_SHOP_ID=<haravan|sapo|shopify|non-shop>:<domain> ' +
    '(tùy chọn ANTIFAN_WORKSPACE_ID=<workspaceId>, ANTIFAN_SESSION_GRANT=read|write|eval); ' +
    `(2) Khai báo binding shop cho project bằng lệnh: node scripts/antifan-project-binding.mjs set --project ${projectHint} --shop <haravan|sapo|shopify|non-shop>:<domain> [--env dev|staging|production].`
  );
}

export function normalizeAuditDataRoot(rawRoot: string): string {
  const resolved = path.resolve(rawRoot);
  return path.basename(resolved).toLowerCase() === 'control-plane-v2'
    ? path.dirname(resolved)
    : resolved;
}
