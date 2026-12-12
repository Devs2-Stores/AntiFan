import {
  CapabilityDefinition,
  RegisteredCapability,
  CapabilityEffectPolicy,
  CapabilityError,
  CapabilityRequestContext,
  AuthenticatedCapabilityContext,
  RuntimeFeatureSwitch,
  assertExactBrowserTarget,
  assertExactDeviceTarget,
  assertRuntimeLease,
  RuntimeLease,
  WorkspaceRecord,
  computePolicyDigest,
  DeviceBinding,
  DeviceTarget,
  isPersonalOwnerProjectId,
  type TargetStaleCause,
} from '../../shared/control-plane-contracts';
import { WorkspaceRegistry } from '../project/workspace-registry';
import { DEVICE_ERROR_REMEDIATION } from '../../shared/device-control-contracts';
import { assertRequiredArgs } from './required-args';
import { tabShareGrants, isAllProjectsGrant, sameShareMeasurement, type TabShareGrant } from '../browser/tab-share-grants';
import { dialogOpenError, type JsDialogDescription } from '../browser/js-dialog-tracker';
import { SHARE_TAB_GUIDANCE } from '../../shared/tab-sharing';
import { AttachmentTabLedger } from './attachment-tab-ledger';
import type { ClosedTabInfo } from '../browser/closed-tab-record';
import type { UsableTab } from './usable-tabs';

/**
 * Target-bound capabilities that never reach the page, so an open JavaScript dialog does not
 * refuse them: the dialog capability itself, and showing the tab to the user.
 */
const DIALOG_EXEMPT_CAPABILITIES: Record<string, true> = { 'anti.browser.dialog': true, 'browser.switch-tab': true };


/** The mobile-pane hint only applies to a tab that really is in split review mode. */
export function splitReviewNote(isSplit: boolean | undefined): string {
  return isSplit === true
    ? ' Note: In split review mode, use the bound tabId with paneId: "mobile" to target the mobile pane.'
    : '';
}

export interface TabRefusalGuide {
  usableTabs?: UsableTab[];
  suggestedTabId: string | null;
  /** `tool` is absent when the refusal cannot name the capability to re-issue; `note` then says what to do. */
  nextCall: { tool?: string; args: Record<string, unknown>; note?: string };
}

/**
 * The tab to use after a tab refusal, and the call that gets there: the session's bound tab when
 * it is live, else the tab the host names as its survivor, else the first tab the session may
 * use. A suggestion equal to the bound tab asks for the same call again with that tabId; any other
 * suggestion asks for an explicit rebind. `usableTabs` undefined means the host could not list
 * tabs, in which case the bound tab is assumed live.
 */
export function buildTabRefusalGuide(input: {
  boundTabId: string;
  usableTabs?: readonly UsableTab[];
  failoverTabId?: string;
  /** The capability the refused caller invoked; omitted when the refusal site does not know it. */
  retryTool?: string;
}): TabRefusalGuide {
  const { boundTabId, usableTabs, failoverTabId, retryTool } = input;
  const boundLive = usableTabs ? usableTabs.some((tab) => tab.id === boundTabId) : true;
  const suggestedTabId = boundLive
    ? boundTabId
    : failoverTabId || usableTabs?.[0]?.id || null;
  const nextCall: TabRefusalGuide['nextCall'] = suggestedTabId === null
    ? { tool: 'anti.browser.tabs.list', args: {} }
    : suggestedTabId === boundTabId
      ? (retryTool
          ? { tool: retryTool, args: { tabId: suggestedTabId } }
          : { args: { tabId: suggestedTabId }, note: 're-issue the same call with this tabId' })
      : { tool: 'anti.browser.rebind_target', args: { tabId: suggestedTabId } };
  return { ...(usableTabs ? { usableTabs: [...usableTabs] } : {}), suggestedTabId, nextCall };
}

function withValidFields(err: unknown, inputSchema: Record<string, unknown> | undefined): unknown {
  if (!(err instanceof CapabilityError) || err.code !== 'INVALID_ARGUMENT' || !err.details || typeof err.details.capability !== 'string') return err;
  const properties = inputSchema && typeof inputSchema.properties === 'object' && inputSchema.properties !== null
    ? Object.keys(inputSchema.properties)
    : [];
  if (properties.length === 0) return err;
  return new CapabilityError('INVALID_ARGUMENT', `${err.message} Valid fields for '${err.details.capability}': ${properties.join(', ')}.`, {
    ...err.details,
    validFields: properties,
  });
}

export interface SessionCapabilityFilter {
  allowedCapabilityNames?: string[];
  forbiddenCapabilityNames?: string[];
}

export function matchCapabilityPattern(name: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed === '*' || trimmed === name) return true;
  if (!trimmed.includes('*') && !trimmed.includes('?')) return name === trimmed;
  const escaped = trimmed
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(name);
}

/**
 * Device counterpart to `CapabilityCatalogue.authorizeAndResolveEffectiveTarget`.
 *
 * Authority model: the LIVE BINDING is the authority, because it comes from the adapter's own
 * enumeration. A caller-supplied `deviceTarget` is never trusted — when one is present it must match
 * the live binding exactly (attachment epoch, session generation, ownership) or the call fails closed.
 * That is what makes a target captured before a re-plug or a WebDriverAgent restart refuse to run.
 *
 * A host-bound target is not required to act: the capability then runs against the live binding the
 * host itself observed, which is strictly more trustworthy than anything a caller could send.
 */
function authorizeAndResolveEffectiveDeviceTarget(
  context: CapabilityRequestContext,
  liveBinding: (DeviceBinding & { sessionId?: string }) | undefined,
  allowMissingSession: boolean,
  surfaceRegistered: boolean
): void {
  if (!surfaceRegistered) {
    // A runtime that never registered a device adapter is a configuration fact, not a caller error:
    // say so plainly instead of reporting a missing device.
    throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Device capability rejected: this runtime has no device surface registered');
  }
  if (!liveBinding) {
    // The adapter is registered but nothing is attached or selected. Failing open here is what would
    // let an operation run against a device identity the host never observed.
    throw new CapabilityError('DEVICE_NOT_CONNECTED', 'Device capability rejected: no device is currently attached or selected', {
      remediation: DEVICE_ERROR_REMEDIATION.DEVICE_NOT_CONNECTED,
      canRebind: true,
    });
  }
  if (context.deviceTarget) {
    assertExactDeviceTarget(context.deviceTarget, liveBinding, { allowMissingSession });
  }
  if (!allowMissingSession && !liveBinding.sessionId) {
    throw new CapabilityError('TARGET_REQUIRED', 'Device has no automation session; call device.open_safari first', {
      remediation: DEVICE_ERROR_REMEDIATION.DEVICE_SESSION_FAILED,
      canRebind: true,
    });
  }
  // Publish the authoritative identity for the capability body and the receipt.
  context.deviceOperation = {
    projectId: liveBinding.projectId,
    workspaceId: liveBinding.workspaceId,
    runtimeId: liveBinding.runtimeId,
    deviceId: liveBinding.deviceId,
    deviceEpoch: liveBinding.deviceEpoch,
    sessionId: liveBinding.sessionId,
    sessionGeneration: liveBinding.sessionGeneration,
  };
}

export function isCapabilityNamePermitted(name: string, filter?: SessionCapabilityFilter): boolean {
  if (!filter) return true;
  const { allowedCapabilityNames, forbiddenCapabilityNames } = filter;
  if (!allowedCapabilityNames && !forbiddenCapabilityNames) return true;

  if (forbiddenCapabilityNames && forbiddenCapabilityNames.length > 0) {
    for (const pat of forbiddenCapabilityNames) {
      if (matchCapabilityPattern(name, pat)) {
        return false;
      }
    }
  }

  if (allowedCapabilityNames && allowedCapabilityNames.length > 0) {
    let hasPositiveRule = false;
    let allowedByPositiveRule = false;

    for (const rawPat of allowedCapabilityNames) {
      const pat = rawPat.trim();
      if (!pat) continue;
      if (pat.startsWith('!')) {
        if (matchCapabilityPattern(name, pat.slice(1))) {
          return false;
        }
      } else {
        hasPositiveRule = true;
        if (matchCapabilityPattern(name, pat)) {
          allowedByPositiveRule = true;
        }
      }
    }

    if (hasPositiveRule && !allowedByPositiveRule) {
      return false;
    }
  }

  return true;
}

export interface CapabilityCatalogueOptions {
  runtime: RuntimeFeatureSwitch;
  projectId: string;
  workspaceId: string;
  runtimeId: string;
  hostEpoch?: number;
  getActiveLease?: () => RuntimeLease;
  workspaceRegistry?: WorkspaceRegistry;
  allowEval?: boolean;
  isTabAllowed?: (primaryTabId: string, requestedTabId: string) => boolean;
  /**
   * Measured capsule affiliation of a tab — same probe the browser port and
   * attachment registry use. Same-project retarget/adoption checks measure both
   * tabs through this seam; a tab without a capsule measures undefined and never
   * satisfies a same-project leg.
   */
  resolveTabAffiliation?: (tabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
  /**
   * A Leader terminal drives the tabs of its workers' projects (web authority matching its terminal
   * authority over them). Answers whether `terminalSessionId` is a Leader that owns `tabId` that way.
   */
  leaderDrivesTab?: (terminalSessionId: string, tabId: string) => boolean;
  resolveTabId?: (tabIdOrIdentifier: string) => string | undefined;
  /**
   * Live user-issued share grant of a tab, consulted only by the explicit-retarget check.
   * Absent, the process-wide registry answers. It never feeds `isTabAllowed`.
   */
  resolveTabShareGrant?: (tabId: string) => TabShareGrant | undefined;
  /** Journal hook for each retarget a grant authorised; absent, the process-wide registry journals. */
  noteTabShareGrantUse?: (grant: TabShareGrant) => void;
  resolveFailoverTabId?: (staleTabId: string) => string | undefined;
  /** Who closed a recently closed tab and why; answered by the host that closed it. */
  describeClosedTab?: (tabId: string) => ClosedTabInfo | undefined;
  getDocumentGeneration?: (tabId?: string) => number;
  /**
   * Live device attachment/session binding, written by the registered device adapter. Absent when no
   * device surface is registered, in which case device capabilities fail closed (`TARGET_REQUIRED`)
   * rather than trusting a caller-supplied device identity.
   */
  getDeviceBinding?: () => (DeviceBinding & { sessionId?: string }) | undefined;
  /**
   * The JavaScript dialog a tab shows now, if any. While one is open the page's main thread is
   * parked in it, so every target-bound capability except {@link DIALOG_EXEMPT_CAPABILITIES} is
   * refused with DIALOG_OPEN at once instead of hanging until its own timeout.
   */
  getOpenJsDialog?: (tabId: string) => JsDialogDescription | undefined;
  /**
   * Whether a tab is in split review mode. Absent, the mobile-pane hint is never shown: the
   * hint is only true for a tab that really has a mobile pane.
   */
  isTabSplit?: (tabId: string) => boolean | undefined;
  /**
   * Why a tab is (not) among the tabs a session may drive: liveness, owner relation and the
   * session's managed tab ids. Diagnostic only; it never feeds an authorization decision.
   */
  describeTabOwnership?: (boundTabId: string, targetTabId: string) => Record<string, unknown> | undefined;
  /**
   * The tabs a session bound to `boundTabId` may address (live and admitted by the host's own
   * checks, bound tab first). Diagnostic only: refusals about the wrong tab list them so the caller
   * can pick a right one; it never feeds an authorization decision.
   */
  listUsableTabs?: (boundTabId: string) => UsableTab[] | undefined;
  wasWokenFromHibernation?: (tabId: string) => boolean;
  wakeHibernatedTab?: (tabId: string) => Promise<boolean> | undefined;
  clearHibernationWakeFlag?: (tabId: string) => void;
  /**
   * Central fail-closed guard for owner-only personal browsing project ("For Me").
   * Runs for every capability invocation before target/schema/handler side effects.
   */
  personalOwnerGuard?: (input: {
    name: string;
    params: Record<string, unknown>;
    context: CapabilityRequestContext | AuthenticatedCapabilityContext;
  }) => void;
}

export class CapabilityCatalogue {
  private readonly definitions = new Map<string, RegisteredCapability>();
  private readonly sessionFilters = new Map<string, SessionCapabilityFilter>();
  /** Tabs each attachment opened itself; the transport records them, the gate and close-tab consult them. */
  readonly tabLedger = new AttachmentTabLedger();
  private runtime: RuntimeFeatureSwitch;
  private revisionCounter = 1;

  constructor(private readonly options: CapabilityCatalogueOptions) {
    this.runtime = { ...options.runtime };
  }

  getDocumentGeneration(tabId?: string): number | undefined {
    if (this.options.getDocumentGeneration) {
      try {
        const liveGen = this.options.getDocumentGeneration(tabId);
        if (typeof liveGen === 'number' && Number.isFinite(liveGen) && liveGen > 0) {
          return Math.floor(liveGen);
        }
      } catch {}
    }
    return undefined;
  }

  wasWokenFromHibernation(tabId?: string): boolean {
    if (!tabId || !this.options.wasWokenFromHibernation) return false;
    try {
      return this.options.wasWokenFromHibernation(tabId) === true;
    } catch {
      return false;
    }
  }

  clearHibernationWakeFlag(tabId?: string): void {
    if (!tabId || !this.options.clearHibernationWakeFlag) return;
    try {
      this.options.clearHibernationWakeFlag(tabId);
    } catch {}
  }

  resolveTabId(tabIdOrIdentifier: string): string | undefined {
    if (this.options.resolveTabId) {
      try {
        return this.options.resolveTabId(tabIdOrIdentifier);
      } catch {}
    }
    return undefined;
  }
  /**
   * Whether a tab still exists, as the host answers it: false when the id names no live tab,
   * undefined when no resolver is wired or it fails (the host cannot say, so nothing may be
   * concluded from it).
   */
  tabExists(tabIdOrIdentifier: string): boolean | undefined {
    if (!this.options.resolveTabId) return undefined;
    try {
      return Boolean(this.options.resolveTabId(tabIdOrIdentifier));
    } catch {
      return undefined;
    }
  }
  /** Session-ownership check delegating to the host seam, false when unwired. */
  isTabAllowed(primaryTabId: string, requestedTabId: string): boolean {
    if (this.options.isTabAllowed) {
      try {
        return this.options.isTabAllowed(primaryTabId, requestedTabId) === true;
      } catch {}
    }
    return false;
  }

  /** True when `terminalSessionId` is a Leader driving `tabId`; false when unwired or on any probe error. */
  leaderDrivesTabForOrigin(terminalSessionId: string | undefined, tabId: string): boolean {
    if (!terminalSessionId || !this.options.leaderDrivesTab) return false;
    try {
      return this.options.leaderDrivesTab(terminalSessionId, tabId) === true;
    } catch {
      return false;
    }
  }

  /**
   * Explicit-retarget authority check: the requested tab is acceptable when the
   * session owns it OR it measures into the attachment's own project/workspace.
   * The comparison is against the caller-supplied authority scope (the
   * attachment's per-call projectId/workspaceId), never against the bound
   * tab's measured affiliation — a bound tab without a capsule cannot grant
   * scope it lacks. Ordinary capability dispatch stays on the session-scoped
   * isTabAllowed.
   */
  isTabAllowedForRetarget(
    boundTabId: string,
    requestedTabId: string,
    authorityScope: { projectId?: string; workspaceId?: string; originTerminalSessionId?: string }
  ): boolean {
    if (this.isTabAllowed(boundTabId, requestedTabId)) return true;
    if (this.leaderDrivesTabForOrigin(authorityScope.originTerminalSessionId, requestedTabId)) return true;
    if (!this.options.resolveTabAffiliation || !authorityScope.projectId || !authorityScope.workspaceId) return false;
    try {
      const requested = this.options.resolveTabAffiliation(requestedTabId);
      if (
        requested?.projectId === authorityScope.projectId &&
        requested?.workspaceId === authorityScope.workspaceId
      ) {
        return true;
      }
      return this.acceptsTabShareGrant(requestedTabId, requested, {
        projectId: authorityScope.projectId,
        workspaceId: authorityScope.workspaceId,
      });
    } catch {
      return false;
    }
  }

  /**
   * A tab the user shared with the agent. Needs a live grant for the attachment's own
   * project AND a measured affiliation that does not contradict it: a user tab measures
   * no capsule (undefined) and the grant stands in for the missing measurement, but a tab
   * measured into another project or workspace is refused whatever the grant says.
   * Reached only from the retarget check — never from `isTabAllowed`.
   */
  private acceptsTabShareGrant(
    requestedTabId: string,
    measured: { projectId?: string; workspaceId?: string } | undefined,
    authorityScope: { projectId: string; workspaceId: string }
  ): boolean {
    const resolveGrant = this.options.resolveTabShareGrant ?? ((tabId: string) => tabShareGrants.get(tabId));
    const grant = resolveGrant(requestedTabId);
    if (!grant || grant.tabId !== requestedTabId) return false;
    if (!(grant.expiresAt > Date.now())) return false;
    // An all-projects grant is the user's explicit hand-over to every project's agents (a worker
    // dispatched from another project). Such a tab is usually pinned to a capsule, so the
    // session's own project cannot be the yardstick; the tab must instead still measure exactly
    // what it measured when the user shared it. Any other grant keeps the session-scope compare.
    if (isAllProjectsGrant(grant)) {
      if (!sameShareMeasurement(grant.measured, measured)) return false;
    } else {
      if (grant.projectId !== authorityScope.projectId) return false;
      if (measured?.projectId !== undefined && measured.projectId !== authorityScope.projectId) return false;
      if (measured?.workspaceId !== undefined && measured.workspaceId !== authorityScope.workspaceId) return false;
    }
    try {
      (this.options.noteTabShareGrantUse ?? ((used: TabShareGrant) => tabShareGrants.noteUse(used)))(grant);
    } catch {
      // The journal never decides authority.
    }
    return true;
  }

  /**
   * Names a live replacement tab for a bound tab that no longer exists, so a session
   * whose tab was closed keeps working instead of failing every later call as stale.
   * Only the host may answer this: it owns tab liveness and session ownership.
   */
  resolveFailoverTabId(staleTabId: string): string | undefined {
    if (this.options.resolveFailoverTabId) {
      try {
        const replacement = this.options.resolveFailoverTabId(staleTabId);
        if (typeof replacement === 'string' && replacement.trim().length > 0) {
          const clean = replacement.trim();
          const aff = this.options.resolveTabAffiliation?.(clean);
          if (aff && isPersonalOwnerProjectId(aff.projectId)) return undefined;
          return clean;
        }
      } catch {}
    }
    return undefined;
  }

  /**
   * The tabs the session bound to `boundTabId` may address, for a refusal to show. Undefined when
   * the host cannot say (no listing wired, or it failed): the refusal then carries no list rather
   * than an empty one that would read as "no tab at all".
   */
  listUsableTabs(boundTabId: string): UsableTab[] | undefined {
    if (!this.options.listUsableTabs) return undefined;
    try {
      const rows = this.options.listUsableTabs(boundTabId);
      if (!rows || !this.options.resolveTabAffiliation) return rows;
      return rows.filter((row) => !isPersonalOwnerProjectId(this.options.resolveTabAffiliation?.(row.id)?.projectId));
    } catch {
      return undefined;
    }
  }

  /**
   * The tab a refused caller should use instead, as additive refusal details. This is advice
   * only: the refused call is never re-run on the suggested tab, and the requested tab is never
   * silently replaced, so the exact-target rule holds and the caller re-issues the call itself.
   */
  tabRefusalGuide(boundTabId: string, retryTool: string): TabRefusalGuide {
    return buildTabRefusalGuide({
      boundTabId,
      usableTabs: this.listUsableTabs(boundTabId),
      failoverTabId: this.resolveFailoverTabId(boundTabId),
      retryTool,
    });
  }

  /**
   * Who closed a tab that no longer exists, why and when, plus the live tab its session can rebind
   * to. Only a host that closed the tab recently can answer; the facts go into stale-target
   * refusals so a caller can tell its own close from a user, page or application close.
   */
  describeClosedTab(tabId: string): ClosedTabInfo | undefined {
    if (!tabId || !this.options.describeClosedTab) return undefined;
    try {
      return this.options.describeClosedTab(tabId);
    } catch {
      return undefined;
    }
  }
  hasWorkspaceRegistry(): boolean {
    return Boolean(this.options.workspaceRegistry);
  }
  /** True when the tenancy is this runtime's own boot workspace. */
  isPrimaryWorkspace(projectId: string, workspaceId: string): boolean {
    return projectId === this.options.projectId && workspaceId === this.options.workspaceId;
  }

  private validateAndFreezePolicy<TParams, TResult>(definition: CapabilityDefinition<TParams, TResult>): CapabilityEffectPolicy {
    if (!definition.policy) throw new Error(`Capability ${definition.name} missing required CapabilityEffectPolicy`);

    // `requiresDeviceTarget` is optional on input (policies authored before the device surface never
    // mention it) but always present on the frozen policy, so the mirror check and the digest below
    // compare one concrete value instead of treating `undefined` and `false` as different policies.
    const p = { ...definition.policy, requiresDeviceTarget: Boolean(definition.policy.requiresDeviceTarget) };
    if (definition.risk !== p.risk) {
      throw new Error(`Capability ${definition.name} definition risk '${definition.risk}' does not match policy risk '${p.risk}'`);
    }
    if (Boolean(definition.requiresBrowserTarget) !== Boolean(p.requiresBrowserTarget)) {
      throw new Error(`Capability ${definition.name} definition requiresBrowserTarget '${Boolean(definition.requiresBrowserTarget)}' does not match policy '${Boolean(p.requiresBrowserTarget)}'`);
    }
    if (Boolean(definition.requiresDeviceTarget) !== Boolean(p.requiresDeviceTarget)) {
      throw new Error(`Capability ${definition.name} definition requiresDeviceTarget '${Boolean(definition.requiresDeviceTarget)}' does not match policy '${Boolean(p.requiresDeviceTarget)}'`);
    }
    if (!p.timeoutMs || p.timeoutMs <= 0) {
      throw new Error(`Capability ${definition.name} policy timeoutMs must be positive`);
    }
    if (!p.policyVersion || p.policyVersion <= 0) {
      throw new Error(`Capability ${definition.name} policy policyVersion must be positive`);
    }
    const validLanes = new Set(['short-passive', 'event-wait', 'viewport-gate', 'unbounded']);
    if (!p.schedulerLane || !validLanes.has(p.schedulerLane)) {
      throw new Error(`Capability ${definition.name} policy has invalid schedulerLane '${p.schedulerLane}'`);
    }
    const validDuplicateModes = new Set(['in-process-join', 'reject-concurrent']);
    if (!p.duplicateMode || !validDuplicateModes.has(p.duplicateMode)) {
      throw new Error(`Capability ${definition.name} policy has invalid duplicateMode '${p.duplicateMode}'`);
    }
    const validVisibilities = new Set(['public', 'tenant-scoped', 'run-scoped', 'redacted']);
    if (!p.recordedVisibility || !validVisibilities.has(p.recordedVisibility)) {
      throw new Error(`Capability ${definition.name} policy has invalid recordedVisibility '${p.recordedVisibility}'`);
    }
    const validReceiptPermissions = new Set(['read', 'write', 'execute', 'eval']);
    if (!p.receiptReadPermission || !validReceiptPermissions.has(p.receiptReadPermission)) {
      throw new Error(`Capability ${definition.name} policy has invalid receiptReadPermission '${p.receiptReadPermission}'`);
    }
    const validRetentions = new Set(['ephemeral', 'run-durable', 'permanent']);
    if (!p.retentionPolicy || !validRetentions.has(p.retentionPolicy)) {
      throw new Error(`Capability ${definition.name} policy has invalid retentionPolicy '${p.retentionPolicy}'`);
    }
    const validOwnerCancellations = new Set(['abort-immediate', 'drain-and-persist']);
    if (!p.ownerCancellationBehavior || !validOwnerCancellations.has(p.ownerCancellationBehavior)) {
      throw new Error(`Capability ${definition.name} policy has invalid ownerCancellationBehavior '${p.ownerCancellationBehavior}'`);
    }
    const validSubscriberDisconnects = new Set(['abort-when-unobserved', 'detach-and-continue']);
    if (!p.subscriberDisconnectBehavior || !validSubscriberDisconnects.has(p.subscriberDisconnectBehavior)) {
      throw new Error(`Capability ${definition.name} policy has invalid subscriberDisconnectBehavior '${p.subscriberDisconnectBehavior}'`);
    }
    if (!p.cancellationAckTimeoutMs || p.cancellationAckTimeoutMs <= 0 || p.cancellationAckTimeoutMs > p.timeoutMs) {
      throw new Error(`Capability ${definition.name} policy cancellationAckTimeoutMs must be positive and <= timeoutMs`);
    }
    if (p.subscriberDisconnectBehavior === 'abort-when-unobserved' && p.ownerCancellationBehavior !== 'abort-immediate') {
      throw new Error(`Capability ${definition.name} policy cannot use abort-when-unobserved with drain-and-persist`);
    }
    if (p.ownerCancellationBehavior === 'drain-and-persist' && p.subscriberDisconnectBehavior !== 'detach-and-continue') {
      throw new Error(`Capability ${definition.name} policy with drain-and-persist requires detach-and-continue`);
    }
    if (p.effect === 'read' && (p.risk === 'write' || p.risk === 'execute' || p.risk === 'eval')) {
      throw new Error(`Capability ${definition.name} has read effect but write/execute/eval risk`);
    }
    if (p.effect === 'destructive-mutation' && (p.duplicateMode !== 'reject-concurrent' || p.ownerCancellationBehavior !== 'abort-immediate')) {
      throw new Error(`Capability ${definition.name} has destructive-mutation effect and must use reject-concurrent and abortable cancellation`);
    }
    if (p.schedulerLane === 'short-passive' && p.effect !== 'read') {
      throw new Error(`Capability ${definition.name} uses short-passive lane but has non-read effect`);
    }
    // A viewport-gate operation mutates a rendering surface, and either surface qualifies: a Chromium
    // tab (browser target) or a physical device panel (device target). Requiring a browser target
    // unconditionally would make the device surface impossible to register at all.
    if (p.schedulerLane === 'viewport-gate' && !p.requiresBrowserTarget && !p.requiresDeviceTarget) {
      throw new Error(`Capability ${definition.name} uses viewport-gate lane but requires neither a browser nor a device target`);
    }
    const digest = computePolicyDigest(p);
    return Object.freeze({
      ...p,
      policyDigest: digest,
    });
  }

  register<TParams, TResult>(definition: CapabilityDefinition<TParams, TResult>): void {
    if (this.definitions.has(definition.name)) throw new Error(`Capability already registered: ${definition.name}`);
    const frozenPolicy = this.validateAndFreezePolicy(definition);

    this.definitions.set(definition.name, {
      ...definition,
      policy: frozenPolicy,
    } as RegisteredCapability);
  }

  /**
   * Hot-swap or update an existing capability definition in place without restarting the application.
   * Validates policy invariants before swapping to ensure fail-closed safety.
   */
  swapCapability<TParams, TResult>(definition: CapabilityDefinition<TParams, TResult>): { swapped: boolean; revision: number } {
    const frozenPolicy = this.validateAndFreezePolicy(definition);
    const existing = this.definitions.get(definition.name);
    this.revisionCounter++;

    this.definitions.set(definition.name, {
      ...definition,
      policy: frozenPolicy,
    } as RegisteredCapability);

    return {
      swapped: Boolean(existing),
      revision: this.revisionCounter,
    };
  }

  public getRevision(): number {
    return this.revisionCounter;
  }

  public has(name: string): boolean {
    return this.definitions.has(name);
  }

  getPolicy(name: string): CapabilityEffectPolicy | undefined {
    return this.definitions.get(name)?.policy;
  }

  get(name: string): RegisteredCapability | undefined { return this.definitions.get(name); }

  list(context?: (Pick<CapabilityRequestContext, 'grant'> & {
    attachmentId?: string;
    runId?: string;
    attemptId?: string;
    allowedCapabilityNames?: string[];
    forbiddenCapabilityNames?: string[];
  })): Array<{ name: string; description: string; risk: string; inputSchema: Record<string, unknown> }> {
    const sessionFilter = this.resolveSessionFilter(context);
    return Array.from(this.definitions.values())
      .filter((definition) => this.isVisible(definition, context?.grant, sessionFilter))
      .map((definition) => ({
        name: definition.name,
        description: definition.description,
        risk: definition.risk,
        inputSchema: definition.inputSchema
      }));
  }

  listAll(): Array<{ name: string; description: string; risk: string; inputSchema: Record<string, unknown> }> {
    return Array.from(this.definitions.values()).map((definition) => ({ name: definition.name, description: definition.description, risk: definition.risk, inputSchema: definition.inputSchema }));
  }

  public resolveAuthoritativeWorkspace(projectId: string, workspaceId: string): WorkspaceRecord {
    if (this.options.workspaceRegistry) {
      try {
        const ws = this.options.workspaceRegistry.get(workspaceId, projectId);
        if (ws && ws.state === 'attached') {
          return ws;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('Project')) {
          throw new CapabilityError('PROJECT_MISMATCH', `Workspace '${workspaceId}' does not belong to Project '${projectId}'`);
        }
        throw new CapabilityError('WORKSPACE_MISMATCH', `Workspace '${workspaceId}' is not attached to Project '${projectId}'`);
      }
      throw new CapabilityError('WORKSPACE_MISMATCH', `Workspace '${workspaceId}' is not attached`);
    }

    if (projectId !== this.options.projectId) throw new CapabilityError('PROJECT_MISMATCH', 'Capability request Project does not match runtime');
    if (workspaceId !== this.options.workspaceId) throw new CapabilityError('WORKSPACE_MISMATCH', 'Capability request Workspace does not match runtime');
    return { id: workspaceId, projectId, rootPath: '', state: 'attached', createdAt: 0, updatedAt: 0 };
  }

  async dispatchAuthenticated(name: string, params: Record<string, unknown>, context: AuthenticatedCapabilityContext): Promise<unknown> {
    if (this.runtime.lifecycle !== 'active') throw new CapabilityError('RUNTIME_DRAINING', 'Runtime is draining and accepts no new capability requests');

    const authoritativeWs = this.resolveAuthoritativeWorkspace(context.projectId, context.workspaceId);

    assertRuntimeLease(context.lease, {
      projectId: authoritativeWs.projectId,
      workspaceId: authoritativeWs.id,
      hostEpoch: this.options.hostEpoch,
      token: context.leaseToken
    });

    if (context.lease.runtimeId !== this.options.runtimeId) {
      throw new CapabilityError('RUNTIME_MISMATCH', 'Capability request Runtime does not match the active control plane');
    }

    const sessionFilter = this.resolveSessionFilter(context);
    if (sessionFilter && !isCapabilityNamePermitted(name, sessionFilter)) {
      throw new CapabilityError('REFUSED_TOOL_SURFACE', `Capability '${name}' is forbidden by session tool surface policy`);
    }

    const definition = this.definitions.get(name);
    if (!definition) throw new CapabilityError('CAPABILITY_NOT_FOUND', `Unknown capability: ${name}`);
    if (!this.isVisible(definition, context.grant, sessionFilter)) {
      if (sessionFilter && !isCapabilityNamePermitted(name, sessionFilter)) {
        throw new CapabilityError('REFUSED_TOOL_SURFACE', `Capability '${name}' is forbidden by session tool surface policy`);
      }
      throw new CapabilityError(
        'POLICY_DENIED',
        `Capability ${name} is not enabled by the current policy ` +
          `(capabilityRisk=${definition.risk}, sessionGrant=${context.grant ?? 'none'}, ` +
          `allowEval=${this.options.allowEval === true}, runtimeMode=${this.runtime.mode}). ` +
          (definition.risk === 'eval' && context.grant !== 'eval'
            ? `An 'eval'-risk capability requires sessionGrant='eval'; this session holds '${context.grant ?? 'none'}'. ` +
              'The grant is fixed at pairing time, so re-pair with requestedGrant=eval.'
            : definition.risk === 'eval' && this.options.allowEval !== true
            ? 'sessionGrant is already \'eval\', but the runtime was launched without --allow-eval / ANTIFAN_ALLOW_EVAL=true.'
            : '')
      );
    }

    // Fail-closed "For Me" personal owner lock: evaluated before argument/target resolution
    // so zero metadata or target hints leak to unauthorized agents.
    this.options.personalOwnerGuard?.({ name: definition.name, params, context });

    // The advertised schema is a promise on this surface: a field it marks required is
    // never silently defaulted from ambient session state. Measured before this gate
    // existed, tabs.activate / rebind_target / set_automation_target all accepted an
    // omitted required `tabId` and acted on the session's bound tab.
    try {
      assertRequiredArgs(definition.name, definition.inputSchema, params);
    } catch (err) {
      throw withValidFields(err, definition.inputSchema);
    }

    if (definition.requiresBrowserTarget) {
      // A project-only attachment has no ambient authority. Resolve an explicit
      // target for this invocation only, after validating the lease and grant.
      if (!context.browserTarget && context.attachmentId && typeof params.tabId === 'string' && params.tabId.trim()) {
        const tabId = this.options.resolveTabId?.(params.tabId.trim());
        if (!tabId) throw new CapabilityError('TARGET_STALE', 'The requested tab is no longer available');
        const scope = this.options.resolveTabAffiliation?.(tabId);
        if (!this.tabLedger.owns(context.attachmentId, tabId) &&
            (scope?.projectId !== authoritativeWs.projectId || scope.workspaceId !== authoritativeWs.id)) {
          throw new CapabilityError('TARGET_MISMATCH', 'The requested tab is outside this attachment’s workspace');
        }
        const generation = this.options.getDocumentGeneration?.(tabId);
        if (!generation || generation < 1) throw new CapabilityError('TARGET_STALE', 'The requested document is unavailable');
        context.browserTarget = {
          projectId: authoritativeWs.projectId, workspaceId: authoritativeWs.id,
          runtimeId: context.lease.runtimeId, browserEpoch: context.hostEpoch,
          tabId, documentGeneration: generation,
        };
      }
      this.authorizeAndResolveEffectiveTarget(params, context, authoritativeWs, definition.name, definition.policy);
      this.assertNoOpenJsDialog(definition.name, context);
      const tabId = context.browserTarget?.tabId;
      if (tabId && params.tabId && !name.endsWith('close-tab') && name !== 'anti.browser.tabs.close') {
        const wake = this.options.wakeHibernatedTab?.(tabId);
        if (wake && !await wake) throw new CapabilityError('TARGET_STALE', 'Could not restore the requested tab', { tabId });
      }
    }
    if (definition.requiresDeviceTarget || context.deviceTarget) {
      // Strict on purpose, and it is the contract the tests pin rather than a loose guard:
      //   * Every capability that acts on an established session - navigate, reload, screenshot, tap,
      //     swipe, type, wait - sets `requiresDeviceTarget: true`, so its target is always validated
      //     exactly; the inner check can never skip validation for a session-bound operation. The three
      //     target-optional entries are the reads (`device.list`, `device.status`) and `device.open_safari`,
      //     which is a write but writes the session itself, so it cannot require one to already exist.
      //   * A caller that supplies a `deviceTarget` is held to it: a stale epoch or session generation is
      //     refused with `DEVICE_TARGET_STALE`, and the capability then runs on the live binding
      //     (`test/unit/device-target-authority.test.ts`, `scripts/smoke-device-surface.mjs`).
      //   * A sessionless target is accepted only where `allowMissingDeviceSession` says so, which is how
      //     `device.open_safari` establishes the very session a later capability requires.
      // The target-optional capabilities (`device.list` / `device.status` / `device.open_safari`) skip this
      // branch entirely when no target is supplied, so a phone-less host still gets a readiness answer;
      // supplying a foreign target to one of them is refused instead of silently ignored, because ignoring
      // it would act on a different device than the caller named.
      authorizeAndResolveEffectiveDeviceTarget(
        context,
        this.options.getDeviceBinding?.(),
        definition.allowMissingDeviceSession === true,
        typeof this.options.getDeviceBinding === 'function'
      );
    }
    return definition.execute(params, context);
  }

  async dispatchTrusted(name: string, params: Record<string, unknown>, context: CapabilityRequestContext): Promise<unknown> {
    if (this.runtime.lifecycle !== 'active') throw new CapabilityError('RUNTIME_DRAINING', 'Runtime is draining and accepts no new capability requests');

    const authoritativeWs = this.resolveAuthoritativeWorkspace(context.projectId, context.workspaceId);
    const isPrimaryWorkspace = this.isPrimaryWorkspace(context.projectId, context.workspaceId);
    const activeLease = isPrimaryWorkspace ? this.options.getActiveLease?.() : undefined;

    assertRuntimeLease(context.lease, {
      projectId: authoritativeWs.projectId,
      workspaceId: authoritativeWs.id,
      hostEpoch: this.options.hostEpoch,
      token: activeLease ? activeLease.token : context.leaseToken
    });

    if (activeLease && context.lease.runtimeId !== activeLease.runtimeId) {
      throw new CapabilityError('UNAUTHENTICATED', 'Runtime lease is not the active authoritative lease');
    }

    if (context.lease.runtimeId !== this.options.runtimeId) {
      throw new CapabilityError('RUNTIME_MISMATCH', 'Capability request Runtime does not match the active control plane');
    }

    const sessionFilter = this.resolveSessionFilter(context);
    if (sessionFilter && !isCapabilityNamePermitted(name, sessionFilter)) {
      throw new CapabilityError('REFUSED_TOOL_SURFACE', `Capability '${name}' is forbidden by session tool surface policy`);
    }

    const definition = this.definitions.get(name);
    if (!definition) throw new CapabilityError('CAPABILITY_NOT_FOUND', `Unknown capability: ${name}`);
    if (!this.isVisible(definition, context.grant, sessionFilter)) {
      if (sessionFilter && !isCapabilityNamePermitted(name, sessionFilter)) {
        throw new CapabilityError('REFUSED_TOOL_SURFACE', `Capability '${name}' is forbidden by session tool surface policy`);
      }
      throw new CapabilityError(
        'POLICY_DENIED',
        `Capability ${name} is not enabled by the current policy ` +
          `(capabilityRisk=${definition.risk}, sessionGrant=${context.grant ?? 'none'}, ` +
          `allowEval=${this.options.allowEval === true}, runtimeMode=${this.runtime.mode}). ` +
          (definition.risk === 'eval' && context.grant !== 'eval'
            ? `An 'eval'-risk capability requires sessionGrant='eval'; this session holds '${context.grant ?? 'none'}'. ` +
              'The grant is fixed at pairing time, so re-pair with requestedGrant=eval.'
            : definition.risk === 'eval' && this.options.allowEval !== true
            ? 'sessionGrant is already \'eval\', but the runtime was launched without --allow-eval / ANTIFAN_ALLOW_EVAL=true.'
            : '')
      );
    }

    this.options.personalOwnerGuard?.({ name: definition.name, params, context });

    if (definition.requiresBrowserTarget) {
      this.authorizeAndResolveEffectiveTarget(params, context, authoritativeWs, definition.name, definition.policy);
      this.assertNoOpenJsDialog(definition.name, context);
    }
    if (definition.requiresDeviceTarget || context.deviceTarget) {
      // Same strict contract as the authenticated path, for the same reasons (see the note there).
      authorizeAndResolveEffectiveDeviceTarget(
        context,
        this.options.getDeviceBinding?.(),
        definition.allowMissingDeviceSession === true,
        typeof this.options.getDeviceBinding === 'function'
      );
    }
    return definition.execute(params, context);
  }
  async dispatch(name: string, params: Record<string, unknown>, context: CapabilityRequestContext | AuthenticatedCapabilityContext): Promise<unknown> {
    if (!context || typeof context !== 'object' || !context.projectId || !context.workspaceId) {
      throw new CapabilityError(
        'WORKSPACE_UNBOUND',
        'Capability dispatch rejected: Request lacks authoritative projectId/workspaceId context tenancy binding'
      );
    }
    if ('attachmentId' in context && context.attachmentId && 'backendId' in context && 'invocationId' in context) {
      return this.dispatchAuthenticated(name, params, context as AuthenticatedCapabilityContext);
    }
    return this.dispatchTrusted(name, params, context);
  }

  beginDrain(): void { this.runtime = { ...this.runtime, lifecycle: 'draining' }; }
  completeDrain(): void { this.runtime = { ...this.runtime, lifecycle: 'drained' }; }
  switchToLegacy(): void { this.runtime = { mode: 'legacy', lifecycle: 'legacy' }; }
  getLifecycle(): RuntimeFeatureSwitch { return { ...this.runtime }; }

  public isVisible(
    definition: CapabilityDefinition,
    grant?: CapabilityRequestContext['grant'],
    filter?: SessionCapabilityFilter
  ): boolean {
    if (filter && !isCapabilityNamePermitted(definition.name, filter)) return false;
    if (definition.risk === 'read') return true;
    if (this.runtime.mode !== 'standalone') return false;
    // Tiers are EXCLUSIVE, not hierarchical: each grant sees exactly its own tier. Widening `execute` to also see
    // `write` (or `eval` to see `execute`) hands every existing shell session the write-tier tools it never asked
    // for, so that stays out. Closing the shell-input gap on `terminal.write` needs a per-capability grant
    // requirement or a grants set, which is an owner decision, not a silent broadening of this rule.
    if (grant === 'write') return definition.risk === 'write';
    if (grant === 'execute') return definition.risk === 'execute';
    if (grant === 'eval') return this.options.allowEval === true && (definition.risk === 'eval' || definition.risk === 'write');
    return false;
  }

  public setSessionFilter(sessionIdOrAttachmentId: string, filter: SessionCapabilityFilter): void {
    this.sessionFilters.set(sessionIdOrAttachmentId, filter);
  }

  public removeSessionFilter(sessionIdOrAttachmentId: string): void {
    this.sessionFilters.delete(sessionIdOrAttachmentId);
  }

  public getSessionFilter(sessionIdOrAttachmentId: string): SessionCapabilityFilter | undefined {
    return this.sessionFilters.get(sessionIdOrAttachmentId);
  }

  public resolveSessionFilter(
    context?: unknown
  ): SessionCapabilityFilter | undefined {
    if (!context || typeof context !== 'object') return undefined;
    const ctx = context as Record<string, unknown>;
    if (Array.isArray(ctx.allowedCapabilityNames) || Array.isArray(ctx.forbiddenCapabilityNames)) {
      return {
        allowedCapabilityNames: Array.isArray(ctx.allowedCapabilityNames) ? ctx.allowedCapabilityNames.map(String) : undefined,
        forbiddenCapabilityNames: Array.isArray(ctx.forbiddenCapabilityNames) ? ctx.forbiddenCapabilityNames.map(String) : undefined,
      };
    }
    if (typeof ctx.attachmentId === 'string' && ctx.attachmentId) {
      const filter = this.sessionFilters.get(ctx.attachmentId);
      if (filter) return filter;
    }
    if (typeof ctx.runId === 'string' && ctx.runId) {
      const filter = this.sessionFilters.get(ctx.runId);
      if (filter) return filter;
    }
    if (typeof ctx.attemptId === 'string' && ctx.attemptId) {
      const filter = this.sessionFilters.get(ctx.attemptId);
      if (filter) return filter;
    }
    return undefined;
  }

  private assertNoOpenJsDialog(capabilityName: string, context: CapabilityRequestContext): void {
    if (DIALOG_EXEMPT_CAPABILITIES[capabilityName] === true || typeof this.options.getOpenJsDialog !== 'function') return;
    const tabId = context.browserTarget?.tabId;
    if (!tabId) return;
    const dialog = this.options.getOpenJsDialog(tabId);
    if (dialog) throw dialogOpenError(dialog, tabId);
  }

  private authorizeAndResolveEffectiveTarget(
    params: Record<string, unknown>,
    context: CapabilityRequestContext,
    authoritativeWs: WorkspaceRecord,
    capabilityName: string,
    policy?: CapabilityEffectPolicy
  ): void {
    assertExactBrowserTarget(context.browserTarget, {
      projectId: authoritativeWs.projectId,
      workspaceId: authoritativeWs.id,
      runtimeId: this.options.runtimeId
    }, true);

    if (params && typeof params === 'object' && typeof (params as Record<string, unknown>).tabId === 'string') {
      const reqTabId = ((params as Record<string, unknown>).tabId as string).trim();
      if (!reqTabId) return;

      if (!context.browserTarget?.tabId) {
        throw new CapabilityError('TARGET_MISMATCH', 'Cannot target tab: context has no bound browser target.');
      }

      const boundTabId = context.browserTarget.tabId;

      // Short-circuit exact bound-ID equality: caller explicitly passed the currently bound tabId
      if (reqTabId === boundTabId) {
        return;
      }

      const isMobileSibling = (candidate: string, bound: string): boolean => {
        if (!candidate || !bound) return false;
        const normCand = candidate.trim().toLowerCase();
        const normBound = bound.trim().toLowerCase();
        if (normCand === `${normBound}:mobile` || normCand === 'mobile') {
          return true;
        }
        if (normCand.endsWith(':mobile')) {
          const base = candidate.trim().slice(0, -7).trim();
          if (base.toLowerCase() === normBound) return true;
          if (this.options.resolveTabId) {
            const resolved = this.options.resolveTabId(base);
            if (resolved && resolved.trim().toLowerCase() === normBound) return true;
          }
        }
        if (this.options.resolveTabId) {
          const resolved = this.options.resolveTabId(candidate.trim());
          if (resolved && resolved.trim().toLowerCase() === normBound && (normCand.includes('mobile') || normCand.endsWith(':mobile'))) {
            return true;
          }
        }
        if (this.options.isTabAllowed) {
          if (this.options.isTabAllowed(bound, candidate.trim()) && (normCand.includes('mobile') || normCand.endsWith(':mobile'))) {
            return true;
          }
        }
        return false;
      };

      if (isMobileSibling(reqTabId, boundTabId)) {
        (params as Record<string, unknown>).tabId = boundTabId;
        if (!(params as Record<string, unknown>).paneId) {
          (params as Record<string, unknown>).paneId = 'mobile';
        }
        return;
      }

      const canonicalTargetId = this.options.resolveTabId ? this.options.resolveTabId(reqTabId) : reqTabId;

      if (!canonicalTargetId || typeof canonicalTargetId !== 'string' || canonicalTargetId.trim().length === 0) {
        // The id names no live tab. A caller that defaulted to an id the desktop handed
        // it (the MCP proxy mirrors the authority's tab) holds a stale default, so the
        // refusal names the live target it can retarget onto; the code stays the
        // fail-closed mismatch the explicit-foreign-id contract pins.
        const closedTab = this.describeClosedTab(reqTabId);
        const unknownGuide = this.tabRefusalGuide(context.browserTarget.tabId, capabilityName);
        throw new CapabilityError(
          'TARGET_MISMATCH',
          `Unknown browser target: ${reqTabId}. This session's live target is '${context.browserTarget.tabId}'; rebind with anti.browser.rebind_target.`,
          {
            requestedTabId: reqTabId,
            liveTabId: context.browserTarget.tabId,
            rebindTool: 'anti.browser.rebind_target',
            ...(closedTab ?? {}),
            ...unknownGuide,
            recovery: `Retry with tabId '${context.browserTarget.tabId}' (this session's live target), or list live tabs with anti.browser.tabs.list and call anti.browser.rebind_target {tabId} with one of them.`,
          }
        );
      }
      const canonicalId = canonicalTargetId.trim();

      if (canonicalId !== context.browserTarget.tabId) {
        // Owner decision (local single-user app): an agent session may activate any
        // live tab in this window. Switch/activate is the lease-rebinding operation,
        // so the session allowlist does not gate it; the id must still canonicalize
        // and be live (checked below), and every other capability keeps the gate.
        const agentTabSwitch =
          Boolean((context as Partial<AuthenticatedCapabilityContext>).attachmentId) &&
          (capabilityName === 'browser.switch-tab' ||
            capabilityName === 'antifan_switch_tab' ||
            capabilityName === 'anti.browser.tabs.activate');
        if (!agentTabSwitch) {
          // A tab this attachment created stays within its authority after a rebind moved the
          // binding outside the session pool; every other tab still needs the pool relation.
          const callerAttachmentId = (context as Partial<AuthenticatedCapabilityContext>).attachmentId;
          const callerOrigin = (context as Partial<AuthenticatedCapabilityContext>).originTerminalSessionId;
          const createdByCaller = (Boolean(callerAttachmentId) && this.tabLedger.owns(callerAttachmentId as string, canonicalId))
            || this.leaderDrivesTabForOrigin(callerOrigin, canonicalId);
          const isAllowed = createdByCaller || (this.options.isTabAllowed
            ? this.options.isTabAllowed(context.browserTarget.tabId, canonicalId) === true
            : false);

          if (!isAllowed) {
            // Check if tab is allowed for terminal session or if canonicalId exists in live tabs
            const isResolvedAllowed = this.options.isTabAllowed
              ? this.options.isTabAllowed(canonicalId, context.browserTarget.tabId) === true
              : false;
            if (!isResolvedAllowed) {
              // Read-only capabilities degrade to the wider project-scope gate the
              // rebind path uses: a tab that measures into this attachment's own
              // project/workspace is inside its authority even when another session
              // owns it. Effectful capabilities keep the session-pool gate — a
              // foreign-but-affiliated tab can be observed but never driven without
              // an explicit rebind. `eval` risk is excluded: script execution on a
              // tab this session does not own is a mutation vector, not a read.
              const readOnlyEscalation =
                policy?.effect === 'read' &&
                policy.risk !== 'eval' &&
                this.isTabAllowedForRetarget(context.browserTarget.tabId, canonicalId, {
                  projectId: authoritativeWs.projectId,
                  workspaceId: authoritativeWs.id,
                  originTerminalSessionId: callerOrigin,
                });
              if (!readOnlyEscalation) {
                if (isMobileSibling(reqTabId, boundTabId) || isMobileSibling(canonicalId, boundTabId)) {
                  (params as Record<string, unknown>).tabId = boundTabId;
                  if (!(params as Record<string, unknown>).paneId) {
                    (params as Record<string, unknown>).paneId = 'mobile';
                  }
                  return;
                }
                let ownership: Record<string, unknown> | undefined;
                try {
                  ownership = this.options.describeTabOwnership?.(context.browserTarget.tabId, canonicalId);
                } catch {
                  ownership = undefined;
                }
                const mismatchGuide = this.tabRefusalGuide(context.browserTarget.tabId, capabilityName);
                throw new CapabilityError(
                  'TARGET_MISMATCH',
                  `Tab ID mismatch: expected ${context.browserTarget.tabId}, got ${reqTabId}.${splitReviewNote(this.options.isTabSplit?.(context.browserTarget.tabId))} ${SHARE_TAB_GUIDANCE}`,
                  {
                    boundTabId: context.browserTarget.tabId,
                    requestedTabId: reqTabId,
                    candidateTabIds: [context.browserTarget.tabId],
                    cause: 'not-in-session-pool',
                    ...(ownership ? { ownership } : {}),
                    ...mismatchGuide,
                    recovery: `Retry with tabId '${context.browserTarget.tabId}' (this session's bound tab), or call anti.browser.rebind_target {tabId} with a tab this session manages, or anti.browser.tabs.create {url} to reopen the page in an agent tab. ${SHARE_TAB_GUIDANCE}`,
                  }
                );
              }
            }
          }
        }

        const liveDocGen = this.options.getDocumentGeneration
          ? this.options.getDocumentGeneration(canonicalId)
          : context.browserTarget.documentGeneration;
        if (typeof liveDocGen !== 'number' || liveDocGen < 1) {
          throw new CapabilityError('TARGET_STALE', `Cannot target tab '${reqTabId}': live document generation is unavailable.`, {
            tabId: canonicalId,
            cause: 'tab-gone' satisfies TargetStaleCause,
            canRebind: true,
            recovery: 'anti.browser.tabs.list, then anti.browser.rebind_target to a live tab',
          });
        }

        context.browserTarget = {
          projectId: context.browserTarget.projectId,
          workspaceId: context.browserTarget.workspaceId,
          runtimeId: context.browserTarget.runtimeId,
          tabId: canonicalId,
          browserEpoch: context.browserTarget.browserEpoch,
          documentGeneration: liveDocGen,
        };
      }
    }
  }
}
