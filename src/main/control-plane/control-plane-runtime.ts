import * as fs from 'node:fs';
import { parseOwnerKey } from '../project/project-context';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { recordBenchmark } from '../benchmark/telemetry';
import { ChatStore } from '../chat/chat-store';
import { ProjectRegistry } from '../project/project-registry';
import { WorkspaceRegistry } from '../project/workspace-registry';
import { RunService } from '../run/run-service';
import { EventStore } from '../session/event-store';
import { ReceiptStore, type ReceiptStoreStats } from '../session/receipt-store';
import { InvocationLedger, type InvocationLedgerStats } from '../session/invocation-ledger';
import { ArtifactStore, type ArtifactStoreOptions, type ArtifactStoreStats } from '../tools/artifact-store';
import { CapabilityCatalogue } from '../tools/capability-catalogue';
import { CapabilityTransportAdapter } from '../tools/capability-transport';
import { BrowserControlPort } from '../tools/browser-control-port';
import type { CockpitPort, CockpitThemeQaOptions } from '../tools/cockpit-port';
import { registerBrowserCapabilities } from '../tools/browser-capabilities';
import { registerDeviceCapabilities } from '../tools/device-capabilities';
import type { DeviceControlPort, DeviceRegistryPort } from '../device/device-control-port';
import { WorkspaceFilePort } from '../tools/workspace-file-port';
import { registerFileCapabilities } from '../tools/file-capabilities';
import { registerArtifactCapabilities } from '../tools/artifact-capabilities';
import {
  registerDiagnosticsCapabilities,
  type BrowserDiagnosticsAggregate,
  type DiagnosticsMemoryMask,
  type DiagnosticsMemoryProviders,
  type WebContentsSummary,
} from '../tools/diagnostics-capabilities';
import {
  createForMeLockedError,
  enforceAgentCapabilityAccess,
  isPersonalOwnerPath,
  PersonalOwnerLockService,
  type TabDisplayHint,
  type TabOwnershipResolution,
} from '../security/personal-owner-lock';
import { registerAutomationCapabilities } from '../tools/automation-capabilities';
import { registerTerminalCapabilities, resolveHomeBaseTerminal, isLiveSplitOf, isLiveTerminal, type TerminalHostAuthority, type TerminalOwnershipPort } from '../tools/terminal-capabilities';
import { LeaderRegistry } from '../leader/leader-registry';
import { registerCoreCapabilities, createLazyCorePort } from '../tools/core-capabilities';
import { registerWorkflowCapabilities } from '../workflow/workflow-capabilities';
import { WorkflowRegistry } from '../workflow/workflow-registry';
import { TerminalManager, type TerminalManagerStats } from '../browser/terminal-manager';
import type { JsDialogDescription } from '../browser/js-dialog-tracker';
import type { ClosedTabInfo } from '../browser/closed-tab-record';
import type { UsableTab } from '../tools/usable-tabs';
import { WorkflowEngine } from '../workflow/workflow-engine';
import {
  assertExactBrowserTarget,
  BrowserTarget,
  buildProjectIdentityRequiredMessage,
  CapabilityError,
  CapabilityRequestContext,
  canonicalizeWorkspaceRoot,
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  type ExecutionAttachmentRecord,
  isPersonalOwnerProjectId,
  isPersonalOwnerWorkspaceId,
  issueRuntimeLease,
  McpAuditEvent,
  RuntimeFeatureSwitch,
  RuntimeLease,
  ShopEnvironment,
  WorkspaceRecord,
} from '../../shared/control-plane-contracts';
import { WorkflowDefinition, WorkflowExecutionResult, WorkflowEventListener } from '../workflow/workflow-schema';
import { ThemeQaWorkflow, ThemeQaReport } from '../qa/theme-qa-workflow';
import { ThemeTransactionRegistry } from '../qa/theme-transaction-registry';
import { registerThemeTransactionCapabilities } from '../tools/theme-transaction-capabilities';
import { getSharedSpawnQueue, type ISpawnQueue } from '../spawn/spawn-queue';

export interface ControlPlaneRuntimeOptions {
  projectId: string;
  workspaceId: string;
  dataRoot: string;
  workspaceRoot?: string;
  runtimeId?: string;
  hostEpoch?: number;
  allowEval?: boolean;
  projects?: ProjectRegistry;
  workspaces?: WorkspaceRegistry;
  getDocumentGeneration?: (tabId?: string) => number;
  /** The JavaScript dialog a tab shows now; target-bound capabilities are refused with DIALOG_OPEN while one is open. */
  getOpenJsDialog?: (tabId: string) => JsDialogDescription | undefined;
  getAutomationTabId?: () => string | null;
  isTabAllowed?: (primaryTabId: string, requestedTabId: string) => boolean;
  /** Diagnostic only: why a tab is (not) among the tabs the session bound to `primaryTabId` may drive. */
  describeTabOwnership?: (boundTabId: string, targetTabId: string) => Record<string, unknown> | undefined;
  /** Diagnostic only: the tabs the session bound to `boundTabId` may address, shown by refusals about the wrong tab. */
  listUsableTabs?: (boundTabId: string) => UsableTab[] | undefined;
  /** Whether the tab is in split review mode (has a mobile pane). */
  isTabSplit?: (tabId: string) => boolean | undefined;
  resolveTabId?: (tabIdOrIdentifier: string) => string | undefined;
  resolveFailoverTabId?: (staleTabId: string) => string | undefined;
  /** Who closed a recently closed tab and why; the catalogue folds it into stale-target refusals. */
  describeClosedTab?: (tabId: string) => ClosedTabInfo | undefined;
  releaseSessionTab?: (sessionId: string, tabId: string) => boolean;
  releaseSessionTabPool?: (sessionId: string) => boolean;
  reapIdleBlankTabIfOrphan?: (tabId: string) => boolean;
  onOwnerGoneRevoked?: (record: ExecutionAttachmentRecord) => void;
  wasWokenFromHibernation?: (tabId: string) => boolean;
  wakeHibernatedTab?: (tabId: string) => Promise<boolean> | undefined;
  clearHibernationWakeFlag?: (tabId: string) => void;
  getBrowserDiagnostics?: () => BrowserDiagnosticsAggregate | null;
  getAllWebContentsSummary?: () => WebContentsSummary | null;
  browserControlPort?: BrowserControlPort;
  /**
   * Canonical single TerminalManager owned by the composition root (src/main/index.ts).
   * Required in production so the control plane registers terminal capabilities against
   * the one instance the UI, Bridge, and NativeTabHost share. Falls back to the global
   * instance only for test helpers that don't construct a full composition root.
   */
  terminal?: TerminalManager;
  /**
   * Host-side tab authority (live browser-tab affinity of a terminal) the runtime joins to its own
   * attachment registry so an attachment-bound terminal call is scoped to the terminals its tab
   * owns. Omitted in test helpers that construct a runtime without the host; an attachment-bound
   * call is then refused rather than allowed unverified.
   */
  terminalAuthority?: TerminalHostAuthority;
  /**
   * Terminal session → owning project/workspace, measured by the composition root
   * (terminal capsule → capsule affiliation, with owner-key fallback inside the
   * runtime). A `createCliSession` carrying `terminalSessionId` is minted under
   * this scope — never under a cwd-derived or caller-claimed one — and is refused
   * when the terminal cannot be attributed.
   */
  resolveTerminalProjectScope?: (terminalSessionId: string) => { projectId: string; workspaceId: string } | undefined;
  /**
   * Gives a terminal whose scope is `unattributed` a project, once, from the folder its shell was
   * started in; see `createTerminalProjectAdopter`. It resolves after the terminal's owner key
   * names the project (so the next scope read is `measured`) and rejects with a typed
   * `TERMINAL_SCOPE_UNRESOLVED` when no project can be chosen. Omitted: an unattributed terminal
   * stays unattributed, as before.
   */
  adoptTerminalProject?: (terminalSessionId: string) => Promise<unknown>;
  /**
   * Measured capsule affiliation of a tab (same probe the browser port uses for
   * routed tab creation). Terminal-origin sessions refuse a bound/provisioned tab
   * that measures in a different project than the terminal resolved to.
   */
  resolveTabAffiliation?: (tabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
  /**
   * Full tab ownership resolution including partition / personalOwnerOnly flags for For Me lock.
   */
  resolveTabOwnership?: (tabId: string) => TabOwnershipResolution | undefined;
  /** Owner-only display hints (title/URL) for UI approval modals — never returned to agents. */
  getTabDisplayHint?: (tabId: string) => TabDisplayHint | undefined;
  /** Shared in-RAM owner lock service for "For Me". */
  personalOwnerLock?: PersonalOwnerLockService;
  /** Live renderer PIDs + protected paths to mask in anti.diagnostics.memory. */
  getPersonalOwnerMemoryMask?: () => DiagnosticsMemoryMask;
  /**
   * A Leader terminal drives the tabs of its workers' projects: true when `terminalSessionId` is a
   * Leader that owns `tabId` that way. Lifts the foreign-project refusal for that Leader's own
   * attachments and gives the catalogue the same authority, matching its terminal authority.
   */
  leaderDrivesTab?: (terminalSessionId: string, tabId: string) => boolean;
  /**
   * Artifact capacity overrides (root is always owned by the runtime). Populated ONLY by explicit
   * canary/benchmark startup configuration; production leaves it undefined so the default limits stand.
   */
  artifactStoreOptions?: Omit<ArtifactStoreOptions, 'root'>;
}

/**
 * Artifact capacity/retention options for the production runtime. Retention is enabled
 * unconditionally: the store exempts permanent report evidence, so the sweep can only prune
 * captures that exceed the age or byte ceilings. Env vars tune those ceilings and are applied
 * on top; non-numeric values are ignored so production limits stay untouched.
 */
export function resolveArtifactStoreOptionsFromEnv(env: Record<string, string | undefined> = process.env): Omit<ArtifactStoreOptions, 'root'> {
  const parsePositiveInt = (raw: string | undefined): number | undefined => {
    if (raw === undefined || raw.trim() === '') return undefined;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
    return parsed;
  };
  const maxArtifactBytes = parsePositiveInt(env.ANTIFAN_ARTIFACT_MAX_ARTIFACT_BYTES);
  const maxRunBytes = parsePositiveInt(env.ANTIFAN_ARTIFACT_MAX_RUN_BYTES);
  const overrides: Omit<ArtifactStoreOptions, 'root'> = { enableRetentionCleaner: true };
  if (maxArtifactBytes !== undefined) overrides.maxArtifactBytes = maxArtifactBytes;
  if (maxRunBytes !== undefined) overrides.maxRunBytes = maxRunBytes;
  return overrides;
}

export interface ControlPlaneResourceStats {
  artifacts: ArtifactStoreStats;
  invocations: InvocationLedgerStats;
  receipts: ReceiptStoreStats;
  terminal: TerminalManagerStats;
}


export class ControlPlaneRuntime {
  readonly projects: ProjectRegistry;
  readonly workspaces: WorkspaceRegistry;
  readonly chats = new ChatStore();
  readonly events: EventStore;
  readonly receipts: ReceiptStore;
  readonly ledger: InvocationLedger;
  readonly artifacts: ArtifactStore;
  readonly runs: RunService;
  readonly files: WorkspaceFilePort;
  readonly capabilities: CapabilityCatalogue;
  readonly transport: CapabilityTransportAdapter;
  readonly terminal: TerminalManager;
  readonly themeTransactions: ThemeTransactionRegistry;
  readonly workflowEngine: WorkflowEngine;
  readonly workflowRegistry: WorkflowRegistry;
  readonly spawnQueue: ISpawnQueue;
  readonly personalOwnerLock: PersonalOwnerLockService;
  private leaseState: RuntimeLease;
  private switchState: RuntimeFeatureSwitch = { mode: 'standalone', lifecycle: 'active' };
  private workspaceRoot: string;
  private readonly dataRoot: string;
  private readonly isDefaultWorkspaceSynthesized: boolean;
  private themeQaWorkflow: ThemeQaWorkflow | null = null;
  /**
   * Physical-device execution surface. Null until `registerDevice` runs: the adapter needs the host's
   * lease and artifact store, which only exist once the owning runtime is constructed.
   */
  private devicePort: DeviceControlPort | null = null;
  private deviceManager: DeviceRegistryPort | null = null;
  private readonly resolveTerminalProjectScopeOption?: (terminalSessionId: string) => { projectId: string; workspaceId: string } | undefined;
  private readonly adoptTerminalProjectOption?: (terminalSessionId: string) => Promise<unknown>;
  private readonly resolveTabAffiliationOption?: (tabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
  // Memoized workspace-root resolution: wether resolving from a workspace record
  // or the fallback chain, the sync fs.existsSync checks only need to run once
  // per (workspaceId, explicitRoot) pair. Invalidation is explicit below.
  private cachedWorkspaceRoot: string | null = null;
  private cachedWorkspaceKey: string = '';
  private ownerLivenessTimer: ReturnType<typeof setInterval> | null = null;
  private ownerLivenessSweepInFlight = false;
  constructor(options: ControlPlaneRuntimeOptions | (ControlPlaneRuntimeOptions & Record<string, unknown>)) {
    this.projects = options.projects || new ProjectRegistry();
    this.workspaces = options.workspaces || new WorkspaceRegistry(this.projects);
    this.dataRoot = path.resolve(options.dataRoot);
    const dataRootResolved = this.dataRoot;
    const dataParentResolved = path.resolve(dataRootResolved, '..');
    this.isDefaultWorkspaceSynthesized = !(options.workspaceRoot && typeof options.workspaceRoot === 'string' && options.workspaceRoot.trim().length > 0);

    const resolveInitialWorkspaceRoot = (): string => {
      if (options.workspaceRoot && typeof options.workspaceRoot === 'string' && options.workspaceRoot.trim().length > 0) {
        const candidate = path.resolve(options.workspaceRoot.trim());
        if (candidate !== dataRootResolved && candidate !== dataParentResolved) {
          return candidate;
        }
      }
      const envRoot = process.env.THEME_WORKSPACE_ROOT || process.env.ANTIFAN_WORKSPACE_ROOT || process.env.WORKSPACE_ROOT;
      if (envRoot && typeof envRoot === 'string' && envRoot.trim().length > 0 && fs.existsSync(envRoot)) {
        const candidate = path.resolve(envRoot.trim());
        if (candidate !== dataRootResolved && candidate !== dataParentResolved) {
          return candidate;
        }
      }
      // Underlying default fix: no dataRoot parent as workspace; unbound root remains empty.
      return '';
    };

    const initialWorkspaceRoot = resolveInitialWorkspaceRoot();
    if (options.projectId && options.workspaceId) {
      this.workspaces.ensureInitialWorkspace(
        options.projectId,
        options.workspaceId,
        initialWorkspaceRoot,
        options.dataRoot
      );
    }
    this.events = new EventStore({ filePath: path.join(options.dataRoot, 'events.jsonl'), projectId: options.projectId, workspaceId: options.workspaceId });
    this.receipts = new ReceiptStore({ filePath: path.join(options.dataRoot, 'receipts.jsonl') });
    this.ledger = new InvocationLedger({ dataRoot: options.dataRoot });
    this.artifacts = new ArtifactStore({ root: path.join(options.dataRoot, 'artifacts'), ...options.artifactStoreOptions });
    this.workspaceRoot = initialWorkspaceRoot;
    this.leaseState = issueRuntimeLease(options.projectId, options.workspaceId, 30_000, options.hostEpoch ?? 1);
    this.runs = new RunService(
      this.chats,
      this.events,
      this.receipts,
      (wsId: string, pId: string) => {
        return this.workspaces.get(wsId, pId).rootPath;
      },
      undefined,
      () => this.leaseState.hostEpoch,
      options.getDocumentGeneration,
      options.getAutomationTabId,
      options.dataRoot,
      (record: any, reqTabId: string) => {
        if (!record?.tabId) return true;
        if (record.tabId === reqTabId) return true;
        if (record.allowedTabIds && record.allowedTabIds.has(reqTabId)) return true;
        return options.isTabAllowed ? options.isTabAllowed(record.tabId, reqTabId) : false;
      },
      options.releaseSessionTab,
      options.releaseSessionTabPool,
      options.reapIdleBlankTabIfOrphan
    );
    if (options.onOwnerGoneRevoked) {
      this.runs.attachments.setOnOwnerGoneRevoked(options.onOwnerGoneRevoked);
    }
    this.runs.attachments.onAttachmentDisposed((record) => {
      this.ledger.evictPartition(record.id);
    });
    this.files = new WorkspaceFilePort();
    this.personalOwnerLock = options.personalOwnerLock ?? new PersonalOwnerLockService();
    const resolveTabOwnership = options.resolveTabOwnership ?? ((tabId: string): TabOwnershipResolution | undefined => {
      const aff = options.resolveTabAffiliation?.(tabId);
      if (!aff) return undefined;
      return {
        canonicalTabId: tabId,
        projectId: aff.projectId,
        workspaceId: aff.workspaceId,
        capsuleId: aff.capsuleId,
        personalOwnerOnly: this.projects.isPersonalOwnerProject(aff.projectId),
      };
    });
    this.capabilities = new CapabilityCatalogue({
      runtime: this.switchState,
      projectId: options.projectId,
      workspaceId: options.workspaceId,
      runtimeId: this.leaseState.runtimeId,
      hostEpoch: options.hostEpoch ?? 1,
      allowEval: options.allowEval ?? true,
      getActiveLease: () => this.getLease(),
      workspaceRegistry: this.workspaces,
      isTabAllowed: options.isTabAllowed,
      describeTabOwnership: options.describeTabOwnership,
      listUsableTabs: options.listUsableTabs,
      isTabSplit: options.isTabSplit,
      resolveTabAffiliation: options.resolveTabAffiliation,
      leaderDrivesTab: options.leaderDrivesTab,
      resolveTabId: options.resolveTabId,
      resolveFailoverTabId: options.resolveFailoverTabId,
      describeClosedTab: options.describeClosedTab,
      getDocumentGeneration: options.getDocumentGeneration,
      getOpenJsDialog: options.getOpenJsDialog,
      wasWokenFromHibernation: options.wasWokenFromHibernation,
      wakeHibernatedTab: options.wakeHibernatedTab,
      clearHibernationWakeFlag: options.clearHibernationWakeFlag,
      // Read lazily at dispatch time: the device adapter registers after this runtime is constructed,
      // so the binding must be resolved per request rather than captured here.
      getDeviceBinding: () => this.deviceManager?.getLiveBinding(),
      personalOwnerGuard: ({ name, params, context }) => {
        enforceAgentCapabilityAccess({
          capabilityName: name,
          params,
          context,
          resolveTabOwnership,
          getTabDisplayHint: options.getTabDisplayHint,
          isPersonalOwnerProject: (id) => this.projects.isPersonalOwnerProject(id),
          callerWorkspaceRoot: this.getWorkspaceRoot() || undefined,
          lockService: this.personalOwnerLock,
        });
      },
    });
    this.transport = new CapabilityTransportAdapter(this.capabilities, this.runs.attachments, this.ledger);
    this.terminal = options.terminal ?? TerminalManager.getInstance();
    this.resolveTerminalProjectScopeOption = options.resolveTerminalProjectScope;
    this.adoptTerminalProjectOption = options.adoptTerminalProject;
    this.resolveTabAffiliationOption = options.resolveTabAffiliation;
    // Terminal-origin scope gates on the attachment registry: minting records the
    // terminal id, and every later validate re-measures it through these seams. Only a
    // measured scope answers here — an unattributed terminal is never stamped with an
    // origin, so the registry never has to re-measure one.
    // A terminal whose owner key still files it under the minted project has not moved: its
    // capsule can gain a project of its own later (a worker's subfolder opened as a project),
    // and that affiliation alone must not revoke a session minted from the owner key.
    this.runs.attachments.setTerminalProjectScopeResolver((terminalSessionId, minted) => {
      if (minted) {
        const filed = this.resolveTerminalOwnerScope(terminalSessionId);
        if (filed.kind === 'measured' && filed.projectId === minted.projectId && filed.workspaceId === minted.workspaceId) {
          return { projectId: filed.projectId, workspaceId: filed.workspaceId };
        }
      }
      const scope = this.resolveTerminalScope(terminalSessionId);
      return scope.kind === 'measured' ? { projectId: scope.projectId, workspaceId: scope.workspaceId } : undefined;
    });
    this.runs.attachments.setTabAffiliationResolver(this.resolveTabAffiliationOption);
    this.runs.attachments.setLeaderTabAuthority(options.leaderDrivesTab);
    this.themeTransactions = new ThemeTransactionRegistry(
      { projectId: options.projectId, workspaceId: options.workspaceId, runtimeId: this.leaseState.runtimeId },
      this.files,
      this.terminal,
      options.browserControlPort,
      (owner) => {
        try {
          return this.workspaces.get(owner.workspaceId, owner.projectId).state === 'attached';
        } catch {
          return false;
        }
      }
    );
    const terminalOwnership = this.composeTerminalOwnership(options.terminalAuthority);
    registerFileCapabilities(this.capabilities, this.files, () => this.getWorkspaceRoot(), this.themeTransactions);
    registerThemeTransactionCapabilities(
      this.capabilities,
      this.themeTransactions,
      () => this.getWorkspaceRoot(),
      undefined,
      terminalOwnership
    );
    registerArtifactCapabilities(this.capabilities, this.artifacts);
    const diagnosticsProviders: Partial<DiagnosticsMemoryProviders> = {};
    if (options.getPersonalOwnerMemoryMask) {
      diagnosticsProviders.getPersonalOwnerMemoryMask = options.getPersonalOwnerMemoryMask;
    }
    if (options.getBrowserDiagnostics) {
      diagnosticsProviders.getBrowserDiagnostics = options.getBrowserDiagnostics;
    }
    if (options.getAllWebContentsSummary) {
      diagnosticsProviders.getAllWebContentsSummary = options.getAllWebContentsSummary;
    }
    registerDiagnosticsCapabilities(
      this.capabilities,
      this.terminal,
      Object.keys(diagnosticsProviders).length > 0 ? diagnosticsProviders : undefined,
    );
    registerAutomationCapabilities(this.capabilities);
    this.spawnQueue = getSharedSpawnQueue();
    registerTerminalCapabilities(this.capabilities, this.terminal, terminalOwnership, { spawnQueue: this.spawnQueue });
    registerCoreCapabilities(this.capabilities, createLazyCorePort());
    this.workflowRegistry = new WorkflowRegistry(path.join(options.dataRoot, 'workflows'));
    this.workflowEngine = new WorkflowEngine({
      catalogue: this.capabilities,
      artifacts: this.artifacts,
    });
    registerWorkflowCapabilities(this.capabilities, this.workflowEngine);
  }

  /**
   * Bind the host's tab authority to this runtime's attachment registry.
   *
   * Terminal scope has exactly one source of truth per plane: the attachment registry knows which
   * browser tab an attachment is bound to and which terminal it was minted from, the host knows
   * which terminal each tab is rooted in. Joining them here is what lets an agent reach only the
   * split panes of the terminal it runs in, without a second, drifting ownership record — and what
   * makes a foreign project's live shell unreachable by construction rather than by a policy
   * check somewhere else.
   */
  private composeTerminalOwnership(host?: TerminalHostAuthority): TerminalOwnershipPort | undefined {
    if (!host) return undefined;
    const tabOf = (attachmentId: string): string | undefined => {
      const record = this.runs.attachments.getRecord(attachmentId);
      return record?.tabId || record?.browserTarget?.tabId;
    };
    return {
      ownerTabId: tabOf,
      homeTerminalId: (attachmentId) => {
        const tabId = tabOf(attachmentId);
        // The tab's own terminal wins; the terminal the attachment was minted from backs it up when
        // the tab names none (or names a session that no longer lives).
        return resolveHomeBaseTerminal(this.terminal, [
          tabId ? host.tabHomeTerminal(tabId) : undefined,
          this.runs.attachments.getRecord(attachmentId)?.originTerminalSessionId,
        ]);
      },
      isHomeSplit: (homeId, terminalId) => isLiveSplitOf(this.terminal, homeId, terminalId),
      // Leader authority is read here, in Main: it belongs to the terminal the attachment was MINTED from,
      // never to whichever tab the attachment is bound to now (a tab can be re-bound; the origin cannot).
      originTerminalId: (attachmentId) =>
        resolveHomeBaseTerminal(this.terminal, [this.runs.attachments.getRecord(attachmentId)?.originTerminalSessionId]),
      isLeader: (terminalId) => LeaderRegistry.getInstance().isLeader(terminalId),
      isLiveTerminal: (terminalId) => isLiveTerminal(this.terminal, terminalId),
      tabAffiliation: host.tabAffiliation.bind(host),
    };
  }
  public async initialize(): Promise<void> {
    const t0 = performance.now();
    await this.runs.attachments.initialize(this.leaseState.runtimeId);
    const t1 = performance.now();
    // Dead partitions are pruned inside initialize(), before replay, so ledgerMs covers both.
    await this.ledger.initialize(this.runs.attachments.getActiveRecordIds());
    const t2 = performance.now();
    this.spawnQueue.recoverAndArmIfNeeded();
    recordBenchmark({ surface: 'startup', name: 'cpInitBreakdown', extra: { attachmentsMs: Math.round(t1 - t0), ledgerMs: Math.round(t2 - t1) } });
  }
  public getResourceStats(): ControlPlaneResourceStats {
    return {
      artifacts: this.artifacts.getStats(),
      invocations: this.ledger.getStats(),
      receipts: this.receipts.getStats(),
      terminal: this.terminal.getStats(),
    };
  }


  getDataRoot(): string {
    return this.dataRoot;
  }

  getWorkspaceRoot(): string {
    const workspaceId = this.leaseState.workspaceId || '';
    // Cache hit: same lease workspace and no explicit-root change => reuse the
    // previously resolved root and skip the sync fs.existsSync checks entirely.
    const key = `${workspaceId}|${this.workspaceRoot}`;
    if (this.cachedWorkspaceRoot !== null && this.cachedWorkspaceKey === key) {
      return this.cachedWorkspaceRoot;
    }

    const dataRootResolved = this.dataRoot;
    const dataParentResolved = path.resolve(dataRootResolved, '..');

    let resolved = this.workspaceRoot;
    let registryProvidedRoot = false;
    if (workspaceId) {
      try {
        const ws = this.workspaces.get(workspaceId, this.leaseState.projectId);
        // Authoritative registry tenant root is accepted by evidence, not rejected by name.
        if (ws?.rootPath && typeof ws.rootPath === 'string' && ws.rootPath.trim().length > 0 && ws.rootPath !== dataRootResolved && ws.rootPath !== dataParentResolved && fs.existsSync(ws.rootPath)) {
          resolved = ws.rootPath;
          registryProvidedRoot = true;
        }
      } catch {}
    }
    // Only fall through to env when the registry did not supply a root AND the
    // configured root is unusable (empty or pointing at the data root). A
    // registry hit equal to the configured root is a confirmation, not a miss.
    if (!registryProvidedRoot && (!resolved || resolved === dataRootResolved || resolved === dataParentResolved)) {
      const envRoot = process.env.THEME_WORKSPACE_ROOT || process.env.ANTIFAN_WORKSPACE_ROOT || process.env.WORKSPACE_ROOT;
      if (envRoot && typeof envRoot === 'string' && envRoot.trim().length > 0 && fs.existsSync(envRoot)) {
        const candidate = path.resolve(envRoot.trim());
        if (candidate !== dataRootResolved && candidate !== dataParentResolved) {
          resolved = candidate;
        } else {
          resolved = '';
        }
      } else {
        resolved = '';
      }
    }
    this.cachedWorkspaceRoot = resolved;
    this.cachedWorkspaceKey = key;
    return resolved;
  }
  setWorkspaceRoot(root: string): void {
    this.workspaceRoot = root;
    this.cachedWorkspaceRoot = null;
    this.cachedWorkspaceKey = '';
  }

  beginDrain(): void { this.stopOwnerLivenessSweep(); this.switchState = { ...this.switchState, lifecycle: 'draining' }; this.spawnQueue.stop(); this.capabilities.beginDrain(); }
  completeDrain(): void { this.stopOwnerLivenessSweep(); this.switchState = { ...this.switchState, lifecycle: 'drained' }; this.spawnQueue.stop(); this.capabilities.completeDrain(); }

  public startOwnerLivenessSweep(intervalMs = 60_000): void {
    this.stopOwnerLivenessSweep();
    const boundedMs = Math.max(1_000, Math.floor(intervalMs));
    this.ownerLivenessTimer = setInterval(() => {
      if (this.ownerLivenessSweepInFlight) return;
      this.ownerLivenessSweepInFlight = true;
      void this.runs.attachments.revokeGoneOwnerAttachments()
        .then((res) => {
          for (const id of res.revoked) this.ledger.evictPartition(id);
          for (const id of res.expired) this.ledger.evictPartition(id);
        })
        .catch(() => {})
        .finally(() => {
          this.ownerLivenessSweepInFlight = false;
        });
    }, boundedMs);
    this.ownerLivenessTimer.unref?.();
  }

  public stopOwnerLivenessSweep(): void {
    if (this.ownerLivenessTimer) {
      clearInterval(this.ownerLivenessTimer);
      this.ownerLivenessTimer = null;
    }
  }
  rollbackLegacy(): void { this.switchState = { mode: 'legacy', lifecycle: 'legacy' }; this.capabilities.switchToLegacy(); }
  registerBrowser(browser: BrowserControlPort, cockpit?: CockpitPort): void {
    this.themeTransactions.bindBrowserPort(browser);
    this.themeQaWorkflow = new ThemeQaWorkflow({
      browser,
      artifacts: this.artifacts,
      reload: (target, options) => browser.reload(target, undefined, options),
      transactionRegistry: this.themeTransactions,
      trackerIsolation: (target, active, paneId) => browser.setTrackerIsolation(target, active, paneId),
    });
    registerBrowserCapabilities(this.capabilities, browser, this.themeQaWorkflow, () => this.getWorkspaceRoot(), this.receipts, undefined, cockpit);
  }

  /**
   * Registers the physical-device surface as a PEER execution adapter.
   *
   * The phone is not a mobile pane of the browser port: it gets its own port, its own capability
   * family and its own lifecycle, while publishing evidence through the same ArtifactStore and the
   * same ledger as the Chromium fast loop. That shared evidence path is what lets a Tier-2 device
   * receipt be compared against the Tier-1 capture that preceded it.
   */
  registerDevice(device: DeviceControlPort, manager: DeviceRegistryPort): void {
    this.deviceManager = manager;
    this.devicePort = device;
    registerDeviceCapabilities(this.capabilities, device);
  }

  getDevicePort(): DeviceControlPort | null {
    return this.devicePort;
  }

  getDeviceManager(): DeviceRegistryPort | null {
    return this.deviceManager;
  }
  async validateThemeQa(target: BrowserTarget, options: CockpitThemeQaOptions & { runId?: string; attemptId?: string; signal?: AbortSignal } = {}): Promise<ThemeQaReport> {
    if (!this.themeQaWorkflow) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Browser control is not registered');
    return this.themeQaWorkflow.validate({
      runId: options.runId || `run-theme-qa-${Date.now()}`,
      attemptId: options.attemptId || `attempt-theme-qa-${Date.now()}`,
      workspaceRoot: options.workspaceRoot || this.getWorkspaceRoot(),
      multiBreakpoint: options.multiBreakpoint,
      profile: options.profile,
      thresholds: options.thresholds,
      viewports: options.viewports,
      viewportProvenance: options.viewportProvenance,
      viewportRejections: options.viewportRejections,
      waivers: options.waivers,
      signal: options.signal,
      target,
    });
  }
  getLifecycle(): RuntimeFeatureSwitch { return { ...this.switchState }; }
  getLease(): RuntimeLease {
    const now = Date.now();
    if (this.leaseState.expiresAt - now < 10_000) {
      this.leaseState = {
        ...this.leaseState,
        expiresAt: now + 30_000,
      };
    }
    return { ...this.leaseState };
  }

  public resolveWorkspaceForSession(options?: { projectId?: string; workspaceId?: string; cwd?: string; allowCwdFallback?: boolean; strictProjectResolution?: boolean }): WorkspaceRecord {
    const dataRootResolved = this.dataRoot;
    const dataParentResolved = path.resolve(dataRootResolved, '..');
    const allowCwdFallback = options?.allowCwdFallback !== false;

    // Evidence-aware migration: limited strictly to default workspace known synthesized
    // (options.workspaceRoot was absent at initialization + root matches old fallback).
    // Never clears or mutates explicitly registered tenant roots or intentional workspaceRoots.
    if (this.isDefaultWorkspaceSynthesized) {
      try {
        const defaultWs = this.workspaces.get(this.leaseState.workspaceId || '', this.leaseState.projectId);
        if (defaultWs && (defaultWs.rootPath === dataRootResolved || defaultWs.rootPath === dataParentResolved)) {
          this.workspaces.register({ ...defaultWs, rootPath: '' });
          if (this.workspaceRoot === dataRootResolved || this.workspaceRoot === dataParentResolved) {
            this.setWorkspaceRoot('');
          }
        }
      } catch {}
    }

    if (options?.workspaceId && options?.projectId) {
      const explicitWs = this.workspaces.get(options.workspaceId, options.projectId);
      const isDefault = explicitWs.projectId === this.leaseState.projectId && explicitWs.id === this.leaseState.workspaceId;
      if (allowCwdFallback && isDefault && !explicitWs.rootPath && options.cwd) {
        const candidateCwd = path.resolve(options.cwd);
        if (candidateCwd !== dataRootResolved && candidateCwd !== dataParentResolved && fs.existsSync(candidateCwd)) {
          if (this.isExplicitTerminalCwd(candidateCwd)) {
            const updated = this.workspaces.register({ ...explicitWs, rootPath: candidateCwd, updatedAt: Date.now() });
            this.setWorkspaceRoot(candidateCwd);
            return updated;
          }
        }
      }
      return explicitWs;
    }

    if (options?.projectId) {
      const openProject = this.projects.listProjects().find((p) => p.id === options.projectId && p.state === 'open');
      if (openProject) {
        const workspaces = this.projects.listWorkspaces(options.projectId).filter((w) => w.state === 'attached');
        if (workspaces.length === 1) {
          return workspaces[0]!;
        }
        if (options.strictProjectResolution) {
          throw new CapabilityError(
            'PROJECT_IDENTITY_REQUIRED',
            buildProjectIdentityRequiredMessage(
              workspaces.length === 0
                ? `Project '${options.projectId}' has no attached workspace`
                : `Project '${options.projectId}' has ${workspaces.length} attached workspaces; specify ANTIFAN_WORKSPACE_ID`,
              { projectId: options.projectId },
            ),
            { declaredProjectId: options.projectId, workspaceCount: workspaces.length },
          );
        }
      } else if (options.strictProjectResolution) {
        throw new CapabilityError(
          'PROJECT_IDENTITY_REQUIRED',
          buildProjectIdentityRequiredMessage(`Project '${options.projectId}' is not registered or not open`, { projectId: options.projectId }),
          { declaredProjectId: options.projectId },
        );
      }
    }

    if (allowCwdFallback && options?.cwd) {
      const directMatch = this.findWorkspaceByCwd(options.cwd);
      if (directMatch) return directMatch;
      const worktreeMainPath = this.resolveGitWorktreeMainPath(options.cwd);
      if (worktreeMainPath) {
        const worktreeMatch = this.findWorkspaceByCwd(worktreeMainPath);
        if (worktreeMatch) return worktreeMatch;
      }
    }

    const defaultWs = this.workspaces.get(this.leaseState.workspaceId || '', this.leaseState.projectId);
    if (allowCwdFallback && !defaultWs.rootPath && options?.cwd) {
      const candidateCwd = path.resolve(options.cwd);
      if (candidateCwd !== dataRootResolved && candidateCwd !== dataParentResolved && fs.existsSync(candidateCwd)) {
        if (this.isExplicitTerminalCwd(candidateCwd)) {
          const updated = this.workspaces.register({ ...defaultWs, rootPath: candidateCwd, updatedAt: Date.now() });
          this.setWorkspaceRoot(candidateCwd);
          return updated;
        }
      }
    }
    return defaultWs;
  }

  private normalizeSessionPath(rawPath: string): string {
    const resolved = path.resolve(rawPath);
    const missing: string[] = [];
    let current = resolved;
    for (;;) {
      try {
        const canonical = canonicalizeWorkspaceRoot(current);
        const base = /^[a-zA-Z]:$/.test(canonical) ? `${canonical}\\` : (canonical || path.parse(current).root);
        if (missing.length === 0) return base;
        const joined = path.join(base, ...missing.reverse());
        return process.platform === 'win32' ? joined.toLowerCase() : joined;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) {
          const rootPart = path.parse(resolved).root;
          const trimmed = resolved.length > rootPart.length ? resolved.replace(/[\\/]+$/, '') : resolved;
          return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
        }
        missing.push(path.basename(current));
        current = parent;
      }
    }
  }

  private findWorkspaceByCwd(cwd: string): WorkspaceRecord | undefined {
    const normalizedCwd = this.normalizeSessionPath(cwd);
    const all = this.projects.listProjects();
    const candidates: Array<{ workspace: WorkspaceRecord; rootLength: number }> = [];
    for (const proj of all) {
      if (proj.state !== 'open') continue;
      const wsList = this.projects.listWorkspaces(proj.id);
      for (const w of wsList) {
        if (w.state !== 'attached' || !w.rootPath) continue;
        const root = this.normalizeSessionPath(w.rootPath);
        const rel = path.relative(root, normalizedCwd);
        const isInsideOrEqual = rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
        if (isInsideOrEqual) {
          candidates.push({ workspace: w, rootLength: root.length });
        }
      }
    }
    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.rootLength - a.rootLength);
    return candidates[0]?.workspace;
  }

  private resolveGitWorktreeMainPath(cwd: string): string | undefined {
    const normalizedCwd = path.resolve(cwd);
    const isWin = process.platform === 'win32';
    const segmentEquals = (a: string, b: string): boolean => (isWin ? a.toLowerCase() === b : a === b);
    let current = normalizedCwd;
    for (;;) {
      const dotGitPath = path.join(current, '.git');
      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(dotGitPath);
      } catch {
        stat = undefined;
      }
      if (stat) {
        if (stat.isDirectory()) return undefined;
        if (!stat.isFile() || stat.size === 0 || stat.size > 65_536) return undefined;
        let rawContent: string;
        try {
          rawContent = fs.readFileSync(dotGitPath, 'utf8');
        } catch {
          return undefined;
        }
        const firstLine = rawContent.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
        const match = /^gitdir:\s*(.+)$/.exec(firstLine);
        const gitdirRaw = match?.[1]?.trim();
        if (!gitdirRaw || gitdirRaw.includes('\0')) return undefined;
        const gitdirPath = path.resolve(current, gitdirRaw);
        const commonGitDir = this.resolveWorktreeCommonGitDir(gitdirPath, segmentEquals);
        if (!commonGitDir || !segmentEquals(path.basename(commonGitDir), '.git')) return undefined;
        const mainRepoRoot = path.dirname(commonGitDir);
        if (!mainRepoRoot || mainRepoRoot === commonGitDir) return undefined;
        const relFromWorktree = path.relative(current, normalizedCwd);
        return relFromWorktree ? path.join(mainRepoRoot, relFromWorktree) : mainRepoRoot;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }

  private resolveWorktreeCommonGitDir(
    gitdirPath: string,
    segmentEquals: (a: string, b: string) => boolean
  ): string | undefined {
    const commondirPath = path.join(gitdirPath, 'commondir');
    let commondirStat: fs.Stats | undefined;
    try {
      commondirStat = fs.statSync(commondirPath);
    } catch {
      commondirStat = undefined;
    }
    if (commondirStat) {
      if (!commondirStat.isFile() || commondirStat.size === 0 || commondirStat.size > 4096) return undefined;
      try {
        const rawCommon = fs.readFileSync(commondirPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim();
        if (!rawCommon || rawCommon.includes('\0')) return undefined;
        return path.resolve(gitdirPath, rawCommon);
      } catch {
        return undefined;
      }
    }
    const worktreesDir = path.dirname(gitdirPath);
    const parentGitDir = path.dirname(worktreesDir);
    if (
      worktreesDir !== gitdirPath &&
      parentGitDir !== worktreesDir &&
      segmentEquals(path.basename(worktreesDir), 'worktrees') &&
      segmentEquals(path.basename(parentGitDir), '.git')
    ) {
      return parentGitDir;
    }
    return undefined;
  }

  /**
   * Where a terminal session lives, answered as one of three distinct things — never as a
   * bare `undefined`, because the gate must tell "this row belongs to no project" apart from
   * "this row belongs to a project whose workspace cannot be singled out".
   *
   * - `measured`   — the capsule seam named the terminal's own workspace, or its owner key
   *                  (`project:<id>`) has exactly one attached workspace.
   * - `unattributed` — no project claims the row at all: a legacy record written before owner
   *                  keys existed, a terminal of the workspace-less built-in project, or a daemon
   *                  boot shell. Nothing says where it lives, so it cannot be *foreign* to any
   *                  project, and terminal-origin authority is simply not minted from it.
   * - `unmeasurable` — a project window claimed the row, but its workspace cannot be resolved
   *                  (none attached, or more than one), or its project stamp is unusable. That is
   *                  ambiguity about a real claim, and it fails closed rather than guessing.
   */
  public resolveTerminalScope(terminalSessionId: string):
    | { kind: 'measured'; projectId: string; workspaceId: string }
    | { kind: 'unattributed' }
    | { kind: 'unmeasurable' } {
    if (!terminalSessionId) return { kind: 'unattributed' };
    const measured = this.resolveTerminalProjectScopeOption?.(terminalSessionId);
    if (measured && typeof measured.projectId === 'string' && typeof measured.workspaceId === 'string') {
      return { kind: 'measured', projectId: measured.projectId, workspaceId: measured.workspaceId };
    }
    return this.resolveTerminalOwnerScope(terminalSessionId);
  }

  /** The owner-key half of `resolveTerminalScope`: where the terminal is filed, ignoring its capsule. */
  private resolveTerminalOwnerScope(terminalSessionId: string):
    | { kind: 'measured'; projectId: string; workspaceId: string }
    | { kind: 'unattributed' }
    | { kind: 'unmeasurable' } {
    const owner = typeof this.terminal.sessionOwnerKey === 'function'
      ? this.terminal.sessionOwnerKey(terminalSessionId)
      : undefined;
    // No presence check belongs here. In the default daemon-owned terminal host the proxy's
    // session summaries carry neither `capsuleId` nor `ownerKey` at all (verified against the
    // live daemon: every session answers `undefined` on both reads), so "unknown id" and
    // "known row that claims nothing" are indistinguishable there. Treating an absent read as
    // unknown would refuse every terminal the daemon owns — the whole surface this gate must
    // keep working. Provenance that the proxy cannot report is the daemon's problem to expose,
    // not a reason to guess at mint time.
    const parsedOwner = parseOwnerKey(owner);
    if (parsedOwner.kind === 'malformed') {
      // A `project:`-prefixed key is a project claim even when its id is malformed: an
      // empty id is a corrupted stamp, not the absence of one, so it must not fall
      // through to the ambient path.
      return { kind: 'unmeasurable' };
    }
    if (parsedOwner.kind === 'project') {
      const claimedProjectId = parsedOwner.projectId;
      try {
        const workspaces = this.projects.listWorkspaces(claimedProjectId).filter((w) => w.state === 'attached');
        const sole = workspaces.length === 1 ? workspaces[0] : undefined;
        if (sole) return { kind: 'measured', projectId: claimedProjectId, workspaceId: sole.id };
      } catch {}
      return { kind: 'unmeasurable' };
    }
    return { kind: 'unattributed' };
  }

  /**
   * Bring a terminal that no project claims under one, before anything measures it. Acts only
   * when `resolveTerminalScope` answers `unattributed`; a measured or unmeasurable terminal is
   * left exactly as it is, so adoption can never widen or redirect a real claim. Idempotent:
   * once the terminal's owner key names its project the scope reads `measured` and this is a
   * no-op. Rejects with `TERMINAL_SCOPE_UNRESOLVED` when no project can be chosen.
   */
  public async ensureTerminalProject(terminalSessionId: string): Promise<void> {
    if (!this.adoptTerminalProjectOption || !terminalSessionId) return;
    if (this.resolveTerminalScope(terminalSessionId).kind !== 'unattributed') return;
    await this.adoptTerminalProjectOption(terminalSessionId);
  }

  public resolveTabAffiliation(tabId: string): { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined {
    return this.resolveTabAffiliationOption?.(tabId);
  }

  private isExplicitTerminalCwd(candidateCwd: string): boolean {
    if (!this.terminal) return false;
    try {
      const target = path.resolve(candidateCwd);
      const current = this.terminal.getCurrentCwd();
      if (current && path.resolve(current) === target) {
        return true;
      }
      const activeId = this.terminal.getActiveSessionId();
      if (activeId) {
        const active = this.terminal.getSession(activeId);
        if (active?.cwd && path.resolve(active.cwd) === target) {
          return true;
        }
      }
      const sessions = this.terminal.listSessions();
      if (Array.isArray(sessions)) {
        for (const s of sessions) {
          if (s.cwd && path.resolve(s.cwd) === target) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  }

  async issueAttemptAttachment(
    runId: string,
    attemptId: string,
    options: {
      projectId?: string;
      workspaceId?: string;
      cwd?: string;
      backendId?: string;
      chatId?: string;
      grant?: 'read' | 'write' | 'execute' | 'eval';
      tabId?: string;
      browserEpoch?: number;
      ttlMs?: number;
    } = {}
  ) {
    const targetWs = this.resolveWorkspaceForSession(options);
    const ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : 7_200_000;
    const isDefault = targetWs.projectId === this.leaseState.projectId && targetWs.id === this.leaseState.workspaceId;
    const baseLease = isDefault ? this.getLease() : issueRuntimeLease(targetWs.projectId, targetWs.id, ttlMs, this.leaseState.hostEpoch);
    const lease: RuntimeLease = {
      ...baseLease,
      projectId: targetWs.projectId,
      workspaceId: targetWs.id,
      expiresAt: Date.now() + ttlMs,
    };
    if (this.leaseState.runtimeId) {
      lease.runtimeId = this.leaseState.runtimeId;
    }
    return await this.runs.attachments.issueAttachment(runId, attemptId, targetWs.projectId, targetWs.id, {
      backendId: options.backendId || 'codex',
      lease,
      leaseToken: lease.token,
      hostEpoch: lease.hostEpoch,
      chatId: options.chatId,
      grant: options.grant,
      tabId: options.tabId,
      browserEpoch: options.browserEpoch,
      ttlMs,
    });
  }

  public resolveBrowserSessionWorkspace(options: {
    tabId?: string;
    originTerminalSessionId?: string;
    projectId?: string;
    workspaceId?: string;
    cwd?: string;
    requireMeasuredTerminalScope?: boolean;
    declaredProjectId?: string;
    declaredWorkspaceId?: string;
    allowCwdFallback?: boolean;
  }): WorkspaceRecord {
    if (
      this.projects.isPersonalOwnerProject(options.declaredProjectId) ||
      this.projects.isPersonalOwnerProject(options.projectId) ||
      isPersonalOwnerProjectId(options.declaredProjectId) ||
      isPersonalOwnerProjectId(options.projectId) ||
      isPersonalOwnerWorkspaceId(options.declaredWorkspaceId) ||
      isPersonalOwnerWorkspaceId(options.workspaceId) ||
      isPersonalOwnerPath(options.cwd)
    ) {
      throw createForMeLockedError('Agent sessions cannot attach to personal project "For Me".');
    }
    if (options.originTerminalSessionId) {
      const scope = this.resolveTerminalScope(options.originTerminalSessionId);
      if (options.requireMeasuredTerminalScope && scope.kind !== 'measured') {
        throw new CapabilityError('TERMINAL_SCOPE_UNRESOLVED', 'Restart recovery requires a measured terminal project');
      }
      if (scope.kind === 'unmeasurable') {
        throw new CapabilityError('TERMINAL_SCOPE_UNRESOLVED', 'Pairing terminal scope cannot be measured');
      }
      if (scope.kind === 'measured') {
        if (options.projectId && options.projectId !== scope.projectId) {
          throw new CapabilityError('PROJECT_MISMATCH', 'Requested project conflicts with the measured terminal project');
        }
        if (options.declaredProjectId && options.declaredProjectId !== scope.projectId) {
          throw new CapabilityError('PROJECT_MISMATCH', 'Declared project conflicts with the measured terminal project');
        }
        if (options.workspaceId && options.workspaceId !== scope.workspaceId) {
          throw new CapabilityError('WORKSPACE_MISMATCH', 'Requested workspace conflicts with the measured terminal workspace');
        }
        if (options.declaredWorkspaceId && options.declaredWorkspaceId !== scope.workspaceId) {
          throw new CapabilityError('WORKSPACE_MISMATCH', 'Declared workspace conflicts with the measured terminal workspace');
        }
        try {
          return this.resolveBrowserSessionWorkspace({ ...options, originTerminalSessionId: undefined, declaredProjectId: undefined, declaredWorkspaceId: undefined, projectId: scope.projectId, workspaceId: scope.workspaceId });
        } catch (error: unknown) {
          if (error instanceof CapabilityError) throw error;
          throw new CapabilityError('TERMINAL_SCOPE_UNRESOLVED', 'Measured terminal workspace cannot be resolved');
        }
      }
    }
    if (options.declaredProjectId) {
      if (options.declaredProjectId === CONTROL_PLANE_DEFAULT_PROJECT_ID || options.declaredProjectId === 'default-project') {
        throw new CapabilityError(
          'PROJECT_IDENTITY_REQUIRED',
          buildProjectIdentityRequiredMessage('Default placeholder projectId cannot be used as explicit project identity'),
          { declaredProjectId: options.declaredProjectId },
        );
      }
      const openProject = this.projects.listProjects().find((p) => p.id === options.declaredProjectId && p.state === 'open');
      if (!openProject) {
        throw new CapabilityError(
          'PROJECT_IDENTITY_REQUIRED',
          buildProjectIdentityRequiredMessage(`Declared project '${options.declaredProjectId}' does not exist in ProjectRegistry or is closed`, { projectId: options.declaredProjectId }),
          { declaredProjectId: options.declaredProjectId },
        );
      }
      const affiliation = options.tabId ? this.resolveTabAffiliationOption?.(options.tabId) : undefined;
      if (affiliation?.projectId && affiliation.projectId !== options.declaredProjectId) {
        throw new CapabilityError('PROJECT_MISMATCH', 'Declared project conflicts with the measured anchor project');
      }
      if (affiliation?.workspaceId && options.declaredWorkspaceId && options.declaredWorkspaceId !== affiliation.workspaceId) {
        throw new CapabilityError('WORKSPACE_MISMATCH', 'Declared workspace conflicts with the measured anchor workspace');
      }
      return this.resolveWorkspaceForSession({
        projectId: options.declaredProjectId,
        workspaceId: options.declaredWorkspaceId ?? options.workspaceId,
        allowCwdFallback: false,
        strictProjectResolution: true,
      });
    }
    const affiliation = options.tabId ? this.resolveTabAffiliationOption?.(options.tabId) : undefined;
    if (affiliation?.projectId && affiliation.workspaceId) {
      if (options.projectId && options.projectId !== affiliation.projectId) {
        throw new CapabilityError('PROJECT_MISMATCH', 'Requested project conflicts with the measured anchor project');
      }
      if (options.workspaceId && options.workspaceId !== affiliation.workspaceId) {
        throw new CapabilityError('WORKSPACE_MISMATCH', 'Requested workspace conflicts with the measured anchor workspace');
      }
      return this.resolveWorkspaceForSession({ projectId: affiliation.projectId, workspaceId: affiliation.workspaceId });
    }
    return this.resolveWorkspaceForSession(options);
  }

  async createCliSession(
    options: {
      projectId?: string;
      workspaceId?: string;
      cwd?: string;
      backendId?: string;
      chatId?: string;
      grant?: 'read' | 'write' | 'execute' | 'eval';
      tabId?: string;
      browserEpoch?: number;
      ttlMs?: number;
      ownerPid?: number;
      /**
       * Terminal the CLI session was started from (`antifan.cli.startSession`
       * `terminalSessionId`). When the terminal is attributed to a project the session is
       * minted under that measured scope — caller-supplied projectId/workspaceId/cwd cannot
       * widen or redirect it — and stamped onto the attachment so a terminal later moved to
       * another project loses this authority on the next validate.
       */
      originTerminalSessionId?: string;
      declaredProjectId?: string;
      declaredWorkspaceId?: string;
      allowCwdFallback?: boolean;
      shopId?: string;
      environment?: ShopEnvironment;
      actor?: McpAuditEvent['actor'];
    } = {}
  ) {
    // A terminal-origin session is scoped by WHERE THE TERMINAL LIVES, not by the
    // caller's cwd or claimed ids: resolveWorkspaceForSession's cwd containment is
    // exactly how a foreign project's terminal minted authority under this project.
    const terminalSessionId = typeof options.originTerminalSessionId === 'string' && options.originTerminalSessionId.trim()
      ? options.originTerminalSessionId.trim()
      : undefined;
    if (terminalSessionId) await this.ensureTerminalProject(terminalSessionId);
    const terminalScope = terminalSessionId ? this.resolveTerminalScope(terminalSessionId) : undefined;
    const measuredTerminalScope = terminalScope?.kind === 'measured' ? terminalScope : undefined;
    if (terminalSessionId && measuredTerminalScope) {
      if (options.projectId && options.projectId !== measuredTerminalScope.projectId) {
        throw new CapabilityError(
          'PROJECT_MISMATCH',
          `Requested project '${options.projectId}' conflicts with the origin terminal's measured project '${measuredTerminalScope.projectId}'`
        );
      }
      if (options.declaredProjectId && options.declaredProjectId !== measuredTerminalScope.projectId) {
        throw new CapabilityError(
          'PROJECT_MISMATCH',
          `Declared project '${options.declaredProjectId}' conflicts with the origin terminal's measured project '${measuredTerminalScope.projectId}'`
        );
      }
      if (options.workspaceId && options.workspaceId !== measuredTerminalScope.workspaceId) {
        throw new CapabilityError(
          'WORKSPACE_MISMATCH',
          `Requested workspace '${options.workspaceId}' conflicts with the origin terminal's measured workspace '${measuredTerminalScope.workspaceId}'`
        );
      }
      if (options.declaredWorkspaceId && options.declaredWorkspaceId !== measuredTerminalScope.workspaceId) {
        throw new CapabilityError(
          'WORKSPACE_MISMATCH',
          `Declared workspace '${options.declaredWorkspaceId}' conflicts with the origin terminal's measured workspace '${measuredTerminalScope.workspaceId}'`
        );
      }
      // The bound tab must measure inside the same project: a foreign affiliation is
      // proof the tab was provisioned in another project's window, which would keep
      // this session driving that window. An unmeasured affiliation is allowed —
      // the bootstrap default capsule legitimately carries none.
      if (options.tabId && this.resolveTabAffiliationOption) {
        const affiliation = this.resolveTabAffiliationOption(options.tabId);
        if (affiliation?.projectId && affiliation.projectId !== measuredTerminalScope.projectId) {
          throw new CapabilityError(
            'POLICY_DENIED',
            `Refusing to mint terminal-origin session: bound tab '${options.tabId}' measures in project '${affiliation.projectId}', ` +
              `not the terminal's project '${measuredTerminalScope.projectId}'. The agent tab must be provisioned in the terminal's own project window.`,
            { tabId: options.tabId, measuredProjectId: affiliation.projectId, terminalProjectId: measuredTerminalScope.projectId }
          );
        }
      }
    }
    // A window claimed this terminal but its workspace cannot be singled out (none
    // attached, or more than one). That is ambiguity about a real claim, so it fails
    // closed: minting it under the caller's cwd would hand a project's terminal to
    // whichever project that cwd resolved to.
    if (terminalSessionId && terminalScope?.kind === 'unmeasurable') {
      throw new CapabilityError(
        'TERMINAL_SCOPE_UNRESOLVED',
        `Cannot mint a session from terminal '${terminalSessionId}': a project owns it, but no single workspace could be measured for it ` +
          '(none attached, or more than one). Terminal-origin browser authority is never minted from the caller cwd. ' +
          'Attach exactly one workspace to the owning project, or start the session without terminal affinity.'
      );
    }
    // No project claims this terminal at all — the app stamps terminal affinity into every
    // PTY it mints, and a legacy row written before owner keys existed, a terminal of the
    // workspace-less built-in project, or a daemon boot shell legitimately carries neither a
    // capsule affiliation nor an owner key. Nothing says where such a terminal lives, so it
    // cannot be foreign to any project, and refusing it would make the app's own terminal
    // unable to mint at all. The caller's own resolution stands instead, and no
    // terminal-origin binding is stamped: there is no claim for a later dispatch to re-measure.
    const targetWs = measuredTerminalScope
      ? this.resolveWorkspaceForSession({ projectId: measuredTerminalScope.projectId, workspaceId: measuredTerminalScope.workspaceId })
      : this.resolveBrowserSessionWorkspace(options);
    const ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : 7_200_000;
    const isDefault = targetWs.projectId === this.leaseState.projectId && targetWs.id === this.leaseState.workspaceId;
    const baseLease = isDefault ? this.getLease() : issueRuntimeLease(targetWs.projectId, targetWs.id, ttlMs, this.leaseState.hostEpoch);
    const lease: RuntimeLease = {
      ...baseLease,
      projectId: targetWs.projectId,
      workspaceId: targetWs.id,
      expiresAt: Date.now() + ttlMs,
    };
    if (this.leaseState.runtimeId) {
      lease.runtimeId = this.leaseState.runtimeId;
    }
    const session = await this.runs.createCliSession({
      projectId: targetWs.projectId,
      workspaceId: targetWs.id,
      chatId: options.chatId,
      backendId: options.backendId || 'cli',
      grant: options.grant || 'eval',
      tabId: options.tabId,
      browserEpoch: options.browserEpoch,
      ttlMs,
      hostEpoch: lease.hostEpoch,
      ownerPid: options.ownerPid,
      lease,
      leaseToken: lease.token,
      originTerminalSessionId: measuredTerminalScope ? terminalSessionId : undefined,
    });
    if (options.shopId !== undefined || options.environment !== undefined || options.actor !== undefined) {
      await this.runs.attachments.setAttachmentIdentityMetadata(session.launch.attachmentId, {
        shopId: options.shopId,
        environment: options.environment,
        actor: options.actor,
      });
    }
    return session;
  }

  async endCliSession(
    runId: string,
    attemptId: string,
    outcome: 'completed' | 'failed' | 'cancelled' = 'completed',
    error?: string
  ): Promise<{ ok: boolean }> {
    return await this.runs.endCliSession(runId, attemptId, outcome, error);
  }

  async renewCliSession(
    attachmentId: string,
    secret: string,
    options?: { extensionMs?: number; ownerPid?: number }
  ): Promise<{ expiresAt: number; authorityRevision?: string }> {
    return await this.runs.renewCliSession(attachmentId, secret, options);
  }

  async executeWorkflow(options: {
    workflow: WorkflowDefinition;
    target: BrowserTarget;
    grant?: 'read' | 'write' | 'execute' | 'eval';
    signal?: AbortSignal;
    onEvent?: WorkflowEventListener;
  }): Promise<WorkflowExecutionResult> {
    const targetProjectId = options.target?.projectId || this.leaseState.projectId;
    const targetWorkspaceId = options.target?.workspaceId || this.leaseState.workspaceId || '';

    let targetWs: WorkspaceRecord;
    try {
      targetWs = this.resolveWorkspaceForSession({
        projectId: targetProjectId,
        workspaceId: targetWorkspaceId,
      });
    } catch {
      throw new CapabilityError('WORKSPACE_MISMATCH', `Target workspace '${targetWorkspaceId}' is not valid or not attached to project '${targetProjectId}'`);
    }

    const boundTarget = assertExactBrowserTarget(options.target, {
      projectId: targetWs.projectId,
      workspaceId: targetWs.id,
      runtimeId: this.leaseState.runtimeId || '',
      browserEpoch: this.leaseState.hostEpoch,
    }, false);

    const ttlMs = 600_000;
    const isDefault = targetWs.projectId === this.leaseState.projectId && targetWs.id === this.leaseState.workspaceId;
    const lease = isDefault ? this.getLease() : issueRuntimeLease(targetWs.projectId, targetWs.id, ttlMs, this.leaseState.hostEpoch);
    if (this.leaseState.runtimeId) {
      lease.runtimeId = this.leaseState.runtimeId;
    }

    const session = await this.runs.createWorkflowSession({
      projectId: targetWs.projectId,
      workspaceId: targetWs.id,
      workflowName: options.workflow.name,
      grant: options.grant || 'write',
      tabId: boundTarget.tabId,
      browserEpoch: boundTarget.browserEpoch,
      browserTarget: boundTarget,
      hostEpoch: lease.hostEpoch,
      ttlMs,
      lease,
      leaseToken: lease.token,
    });
    try {
      const resultEnvelope = await this.transport.dispatchIntent(
        {
          requestId: session.attempt.id,
          idempotencyKey: `wf-root-${session.attempt.id}`,
          attachmentId: session.launch.attachmentId,
          attachmentSecret: session.launch.secret,
          authorityRevision: session.launch.authorityRevision,
          name: 'workflow.execute',
          params: {
            workflow: options.workflow,
            workspaceRoot: targetWs.rootPath,
          },
        },
        {
          signal: options.signal,
          progressSink: options.onEvent ? {
            onProgress: (event: any) => options.onEvent?.(event),
          } : undefined,
        }
      );

      if (!resultEnvelope.ok) {
        const errorMsg = resultEnvelope.error?.message || 'Workflow execution failed';
        await this.runs.endWorkflowSession(session.run.id, session.attempt.id, 'failed', errorMsg);
        const code = (resultEnvelope.error?.code as any) || 'CAPABILITY_ERROR';
        const err = new CapabilityError(code, errorMsg);
        (err as any)._alreadyFinalized = true;
        throw err;
      }

      const result = resultEnvelope.data as WorkflowExecutionResult;
      await this.runs.endWorkflowSession(
        session.run.id,
        session.attempt.id,
        result.status === 'passed' ? 'completed' : result.status === 'interrupted' ? 'cancelled' : 'failed',
        result.status !== 'passed' ? result.stepResults?.find((s) => s.error)?.error : undefined
      );
      return result;
    } catch (err: unknown) {
      if (!(err && typeof err === 'object' && '_alreadyFinalized' in err)) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        await this.runs.endWorkflowSession(session.run.id, session.attempt.id, 'failed', errorMsg);
      }
      throw err;
    }
  }
}
