import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupStalePidTempFiles } from '../bridge/atomic-temp-cleanup';

export const DEFAULT_ATTACHMENT_QUARANTINE_MAX_FILES = 5;
export const DEFAULT_ATTACHMENT_QUARANTINE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/**
 * Prunes `attachments-v1.jsonl.quarantine-*` files older than `maxAgeMs` (measured by `stat.mtimeMs`,
 * never by filename suffix) and caps surviving files to the `maxFiles` newest.
 */
export async function pruneAttachmentQuarantines(
  filePath: string,
  options: { maxFiles?: number; maxAgeMs?: number; nowMs?: number } = {},
): Promise<{ scanned: number; deleted: number; freedBytes: number }> {
  const maxFiles = Math.max(0, options.maxFiles ?? DEFAULT_ATTACHMENT_QUARANTINE_MAX_FILES);
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_ATTACHMENT_QUARANTINE_MAX_AGE_MS);
  const nowMs = options.nowMs ?? Date.now();
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.quarantine-`;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return { scanned: 0, deleted: 0, freedBytes: 0 };
  }
  let scanned = 0;
  let deleted = 0;
  let freedBytes = 0;
  const survivors: Array<{ fullPath: string; sortTs: number; size: number }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.startsWith(prefix)) continue;
    const fullPath = path.join(dir, entry.name);
    let mtimeMs = nowMs;
    let size = 0;
    try {
      const stat = await fs.promises.lstat(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch {
      continue;
    }
    scanned += 1;
    if (nowMs - mtimeMs > maxAgeMs) {
      try {
        await fs.promises.unlink(fullPath);
        deleted += 1;
        freedBytes += size;
      } catch {}
      continue;
    }
    const parsedTs = parseInt(entry.name.slice(prefix.length), 10);
    const sortTs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : mtimeMs;
    survivors.push({ fullPath, sortTs, size });
  }
  if (survivors.length > maxFiles) {
    survivors.sort((a, b) => b.sortTs - a.sortTs);
    for (const stale of survivors.slice(maxFiles)) {
      try {
        await fs.promises.unlink(stale.fullPath);
        deleted += 1;
        freedBytes += stale.size;
      } catch {}
    }
  }
  return { scanned, deleted, freedBytes };
}
import {
  IDLE_RELEASABLE_BACKEND_IDS,
  type IdleAttachmentActivity,
  type IdleAttachmentRelease,
  type IdleAttachmentRetention,
  type IdleAttachmentSweep,
} from './idle-attachment-release';
import {
  AttemptState,
  AuthenticatedCapabilityContext,
  AuthorityRevisionHandle,
  BrowserTarget,
  CapabilityError,
  CapabilityRisk,
  ClientInvocationIntent,
  ExecutionAttachmentRecord,
  MainResolvedAuthority,
  McpAttachmentLaunch,
  McpAuditEvent,
  RuntimeLease,
  ShopEnvironment,
  UntrustedCapabilityClaims,
  hashSecret,
  makeControlPlaneId,
  normalizeAuditDataRoot,
  resolveP0IdentityMode,
  validateControlPlaneId,
  verifySecret,
} from '../../shared/control-plane-contracts';
import { enqueueMcpAuditEvent } from '../session/audit-sink';
/**
 * Re-measures where a terminal lives. `minted` is the scope the attachment was minted under, so
 * the resolver can answer it when the terminal is still filed there though a later measure differs.
 */
export type TerminalProjectScopeResolver = (
  terminalSessionId: string,
  minted?: { projectId: string; workspaceId: string },
) => { projectId: string; workspaceId: string } | undefined;

export interface AttachmentValidatorDelegate {
  getAttemptState?: (attemptId: string) => AttemptState | undefined;
  getHostEpoch?: () => number;
  getProcessPid?: (runId: string, attemptId: string) => number | undefined;
  /**
   * Liveness of a bound owner process (`boundPid`). Injected so the registry can tell
   * "this owner is gone" from "this owner is quiet" without importing a process host.
   * A pid this predicate reports dead can never dispatch again — every dispatch path
   * refuses a `boundPid` mismatch (see `validateAttachment`), so the binding is holding
   * no work and may be released. Absent, no owner is ever considered gone.
   */
  isOwnerProcessAlive?: (pid: number) => boolean;
  getBackendId?: (attemptId: string) => string | undefined;
  getDocumentGeneration?: (tabId?: string) => number;
  getTabUrl?: (tabId: string) => string | undefined;
  getAutomationTabId?: () => string | null;
  isTabAllowed?: (record: any, tabId: string) => boolean;
  releaseSessionTab?: (sessionId: string, tabId: string) => boolean;
  releaseSessionTabPool?: (sessionId: string) => boolean;
  reapIdleBlankTabIfOrphan?: (tabId: string) => boolean;
  onOwnerGoneRevoked?: (record: ExecutionAttachmentRecord) => void;
}

/**
 * Resolves the owning OS process ID recorded on an attachment, checking explicit
 * `boundPid` first and falling back to pairing-time `actor.ownerPid`.
 */
export function resolveAttachmentOwnerPid(
  record: Pick<ExecutionAttachmentRecord, 'boundPid' | 'actor'>
): number | undefined {
  if (typeof record.boundPid === 'number' && Number.isInteger(record.boundPid) && record.boundPid > 0) {
    return record.boundPid;
  }
  const actorPid = record.actor?.ownerPid;
  if (typeof actorPid === 'number' && Number.isInteger(actorPid) && actorPid > 0) {
    return actorPid;
  }
  return undefined;
}

/**
 * Close-admission seam. Injected by the composition root rather than imported, so
 * the attachment authority does not depend on the window/browser close coordinator
 * that implements it.
 *
 * A page whose close is reserved is on its way out of the process. A binding minted,
 * rebound or adopted onto it would be destroyed with it without the client ever
 * learning its authority had been lost, and an operation admitted against it would
 * either race the unload or be counted as idle work. Both halves are therefore
 * consulted at the admission points that hold a tab:
 *
 * - `isPageReserved(tabId)` gates every path that binds a tab (attachment mint,
 *   rebind, adopter rotation) and every path that admits tab-scoped work.
 * - `isApplicationAdmissionReserved()` gates every admission while a quit attempt holds
 *   application admission closed: bindings and operations admitted then would attach to
 *   services that attempt is about to dispose.
 * - `beginAdmittedOperation(tabIds?, ownerKey?)` registers in-flight work so a close
 *   measures it instead of guessing, attributing the operation to the pages it reaches
 *   and to the window that asked for it.
 *
 * Injecting nothing keeps the previous behaviour of every consumer.
 */
export interface PageCloseAdmission {
  /** True while the page's close is reserved: it accepts no new binding and no new work. */
  isPageReserved(tabId: string): boolean;
  /**
   * True while an application attempt (a quit) holds all admission closed. A binding or
   * an operation admitted during that window would be created against services that are
   * about to be torn down, so this is the broader refusal and is consulted before the
   * per-page reservation. Read synchronously and fail-closed: an implementation that
   * cannot answer must throw, and the consumer refuses rather than admitting.
   */
  isApplicationAdmissionReserved(): boolean;
  /**
   * Registers one admitted operation and returns its release, attributed to every page
   * it will reach (`tabIds`) so a close measuring that page counts real work instead of
   * guessing from a process-wide number, and to the window that asked for it (`ownerKey`)
   * so a shell-scope close counts work on pages it does not own as member pages — an
   * ephemeral or agent tab — instead of measuring that window as idle. An
   * implementation refuses admission by throwing
   * a `CapabilityError` from the shared error vocabulary; callers surface that refusal as
   * final (no retry-into-success, no silent redirect). The returned release must be safe
   * to call exactly once from every exit path, including a throw or a cancellation.
   */
  beginAdmittedOperation(tabIds?: string | readonly string[], ownerKey?: string): () => void;
}

export interface IssueAttachmentOptions {
  chatId?: string;
  backendId: string;
  lease: RuntimeLease;
  leaseToken: string;
  browserTarget?: BrowserTarget;
  grant?: 'read' | 'write' | 'execute' | 'eval';
  ttlMs?: number;
  hostEpoch?: number;
  tabId?: string;
  browserEpoch?: number;
  documentGeneration?: number;
  boundPid?: number;
  /**
   * Terminal session this attachment was minted from (`antifan.cli.startSession`
   * `terminalSessionId`). Stamped on the record so every later validate re-resolves
   * the terminal's owning project: a terminal moved to another project must lose the
   * authority minted under the old one, not retain it silently.
   */
  originTerminalSessionId?: string;
  shopId?: string;
  environment?: ShopEnvironment;
  actor?: McpAuditEvent['actor'];
}

function cloneBrowserTarget(target?: BrowserTarget): BrowserTarget | undefined {
  if (!target) return undefined;
  return Object.freeze({
    projectId: target.projectId,
    workspaceId: target.workspaceId,
    runtimeId: target.runtimeId,
    tabId: target.tabId,
    browserEpoch: target.browserEpoch,
    documentGeneration: target.documentGeneration,
    ...(target.url !== undefined ? { url: target.url } : {}),
  });
}

function cloneAuthoritySnapshot(auth: MainResolvedAuthority): MainResolvedAuthority {
  return Object.freeze({
    attachmentId: auth.attachmentId,
    authorityRevision: auth.authorityRevision,
    revisionNumber: auth.revisionNumber,
    projectId: auth.projectId,
    workspaceId: auth.workspaceId,
    runId: auth.runId,
    attemptId: auth.attemptId,
    backendId: auth.backendId,
    grant: auth.grant,
    hostEpoch: auth.hostEpoch,
    runtimePid: auth.runtimePid,
    runtimeLeaseToken: auth.runtimeLeaseToken,
    leaseExpiresAt: auth.leaseExpiresAt,
    browserTarget: cloneBrowserTarget(auth.browserTarget),
    issuedAt: auth.issuedAt,
    ...(auth.shopId !== undefined ? { shopId: auth.shopId } : {}),
    ...(auth.environment !== undefined ? { environment: auth.environment } : {}),
    ...(auth.actor !== undefined ? { actor: { ...auth.actor } } : {}),
  });
}

// Heartbeat renewals slide `expiresAt` in memory on every tick; persisting each one costs a
// durable append per heartbeat per session. Renewals are therefore written through only once
// the in-memory expiry has drifted this far past the last persisted frame, bounding both the
// write rate (~1 append per threshold per session) and how stale a reloaded record can be
// after a restart.
const RENEWAL_PERSIST_THRESHOLD_MS = 60_000;
export const ATTACHMENT_SUSPENDED_GRACE_MS = 10_000;
/**
 * Verifiers of attachment secrets this installation minted and has since retired, kept next to the
 * journal across restarts. A restart drops every attachment of the previous runtime (`initialize`)
 * and a later compaction erases their frames, yet the terminal agents holding those secrets outlive
 * the restart and present them again on their next call, possibly several restarts later. The bridge
 * refuses such a secret either way; the ledger only lets it tell that refusal (the designed re-pair
 * signal) apart from a credential it never issued. It authorizes nothing.
 */
const RETIRED_SECRET_LEDGER_FILE = 'retired-attachment-secrets-v1.json';
/** A surviving agent can stay idle for days between calls; a verifier retired longer ago is forgotten. */
const RETIRED_SECRET_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Newest retired verifiers kept when restarts retire more than this within the retention window. */
const RETIRED_SECRET_LIMIT = 4096;

export class AttachmentRegistry {
  private readonly records = new Map<string, ExecutionAttachmentRecord>();
  private readonly attemptIndex = new Map<string, Set<string>>();
  private readonly revisions = new Map<AuthorityRevisionHandle, MainResolvedAuthority>();
  private readonly activeRevisionByAttachment = new Map<string, AuthorityRevisionHandle>();
  private readonly revisionHistoryByAttachment = new Map<string, AuthorityRevisionHandle[]>();
  private readonly invocationNonces = new Map<string, Set<string>>();
  private readonly maxHistoricalRevisions: number;
  private isQuarantined = false;
  private mutationLock: Promise<void> = Promise.resolve();
  private closeAdmission?: PageCloseAdmission;
  private uncompactedFramesCount = 0;
  private nextCompactionAllowedAt = 0;
  private readonly suspendedTimers = new Map<string, NodeJS.Timeout>();
  private readonly suspendedAtMs = new Map<string, number>();
  private readonly inFlightRpcCounts = new Map<string, number>();
  private readonly lastTtlWindowMs = new Map<string, number>();
  private readonly attachmentDisposedListeners = new Set<(record: ExecutionAttachmentRecord) => void>();
  /** Wall-clock stamp of the newest dispatch start or settle per attachment (in memory only). */
  private readonly lastRpcActivityMs = new Map<string, number>();
  private disposed = false;
  public suspendedGraceMs = ATTACHMENT_SUSPENDED_GRACE_MS;
  /**
   * Wall-clock stamp of the last durable frame per attachment. Renewals reset `expiresAt`
   * to `now + extensionMs`, so the throttle needs the elapsed time since the last durable
   * write tracked directly rather than derived from deadline arithmetic.
   */
  private readonly lastPersistedAtMs = new Map<string, number>();
  /**
   * Live connections renewing each attachment (attachmentId -> connection ids the last
   * renewal arrived through). The pid half of "is the owner gone" cannot answer for a
   * client whose renewals never carried a `boundPid`, so the connection is the second
   * liveness proof: a record only connection-renewed stays held while any of its
   * connections lives and is released by `revokeForConnection` when the last one is gone.
   * In-memory on purpose — a replayed record has no live connections, so nothing here
   * survives restart; the next live renewal re-stamps it.
   */
  private readonly connectionIndex = new Map<string, Set<string>>();
  /** Retired secret verifier -> when it was first retired (see `RETIRED_SECRET_LEDGER_FILE`). */
  private readonly retiredSecretVerifiers = new Map<string, number>();
  /**
   * Project scope the composition root measures for a terminal session, used to
   * re-check an attachment minted from a terminal (`originTerminalSessionId`)
   * against where that terminal lives NOW. Absent → the check cannot verify and
   * refuses (terminal-origin authority is never trusted unmeasured).
   */
  private resolveTerminalProjectScope?: TerminalProjectScopeResolver;
  /** A Leader terminal drives the tabs of its workers' projects: such a tab is never foreign to its attachment. */
  private leaderDrivesTab?: (terminalSessionId: string, tabId: string) => boolean;
  /**
   * Measured capsule affiliation of a tab. Used to refuse a terminal-origin
   * attachment whose bound tab provably belongs to a different project than the
   * attachment was minted under (e.g. an agent tab provisioned in the wrong
   * window). Undefined answer = unmeasured, not foreign — only positive foreign
   * evidence refuses.
   */
  private resolveTabAffiliation?: (tabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
  private tabUrlResolver?: (tabId: string) => string | undefined;
  private ownerGoneRevokedListener?: (record: ExecutionAttachmentRecord) => void;
  constructor(
    private readonly delegate?: AttachmentValidatorDelegate,
    private readonly dataRoot?: string,
    maxHistoricalRevisions: number = 100,
    suspendedGraceMs?: number
  ) {
    this.maxHistoricalRevisions = Math.max(1, maxHistoricalRevisions ?? 100);
    if (typeof suspendedGraceMs === 'number' && Number.isFinite(suspendedGraceMs) && suspendedGraceMs >= 0) {
      this.suspendedGraceMs = suspendedGraceMs;
    }
  }

  private clearSuspendedTimer(attachmentId: string, clearStamp = true): void {
    clearTimeout(this.suspendedTimers.get(attachmentId));
    this.suspendedTimers.delete(attachmentId);
    if (clearStamp) {
      this.suspendedAtMs.delete(attachmentId);
    }
  }

  private slideActivityWindow(record: ExecutionAttachmentRecord, now = Date.now()): void {
    const ttlWindowMs = this.lastTtlWindowMs.get(record.id) ?? 3_600_000;
    const targetExpiresAt = now + ttlWindowMs;
    if (targetExpiresAt > record.expiresAt) {
      record.expiresAt = targetExpiresAt;
      if (record.lease) {
        record.lease = { ...record.lease, expiresAt: targetExpiresAt };
      }
    }
  }

  private triggerDurableRevoke(attachmentId: string): void {
    void this.runWithMutationLock(async () => {
      if (this.disposed) return;
      await this.revokeAttachmentUnlocked(attachmentId);
    }).catch((err) => {
      console.warn(`[AttachmentRegistry] Durable revoke failed for ${attachmentId}:`, err);
    });
  }

  private scheduleSuspendedRevoke(attachmentId: string, now = Date.now()): void {
    this.clearSuspendedTimer(attachmentId, false);
    this.suspendedAtMs.set(attachmentId, now);
    const armTimer = (delayMs: number): void => {
      const timer = setTimeout(() => {
        void this.runWithMutationLock(async () => {
          if (this.disposed) return;
          this.suspendedTimers.delete(attachmentId);
          const current = this.records.get(attachmentId);
          if (!current || current.state !== 'suspended') {
            this.suspendedAtMs.delete(attachmentId);
            return;
          }
          const currentNow = Date.now();
          if (currentNow > current.expiresAt) {
            this.clearSuspendedTimer(attachmentId);
            this.inFlightRpcCounts.delete(attachmentId);
            this.lastTtlWindowMs.delete(attachmentId);
            current.state = 'expired';
            this.lastRpcActivityMs.delete(current.id);
            this.notifyDispose(current);
            return;
          }
          const inFlight = this.inFlightRpcCounts.get(attachmentId) ?? 0;
          if (inFlight > 0) {
            this.suspendedAtMs.set(attachmentId, currentNow);
            armTimer(Math.max(50, this.suspendedGraceMs));
            return;
          }
          const suspendedAt = this.suspendedAtMs.get(attachmentId);
          if (this.suspendedGraceMs > 0 && suspendedAt !== undefined) {
            const remaining = suspendedAt + this.suspendedGraceMs - currentNow;
            if (remaining > 0) {
              armTimer(remaining);
              return;
            }
          }
          await this.revokeAttachmentUnlocked(attachmentId);
        });
      }, Math.max(0, delayMs));
      timer.unref?.();
      this.suspendedTimers.set(attachmentId, timer);
    };
    const inFlight = this.inFlightRpcCounts.get(attachmentId) ?? 0;
    armTimer(inFlight > 0 ? Math.max(50, this.suspendedGraceMs) : this.suspendedGraceMs);
  }

  isWithinSuspendedGrace(attachmentId: string, now = Date.now()): boolean {
    if (!attachmentId || typeof attachmentId !== 'string') return false;
    const record = this.records.get(attachmentId);
    if (!record || now > record.expiresAt) return false;
    if (record.state !== 'suspended') return false;
    if ((this.inFlightRpcCounts.get(attachmentId) ?? 0) > 0) return true;
    if (this.suspendedGraceMs <= 0) return false;
    const suspendedAt = this.suspendedAtMs.get(attachmentId);
    if (suspendedAt === undefined) return false;
    return now - suspendedAt <= this.suspendedGraceMs;
  }

  authorizeHttpActivity(attachmentId: string, now = Date.now()): ExecutionAttachmentRecord | null {
    if (!attachmentId || typeof attachmentId !== 'string') return null;
    const record = this.records.get(attachmentId);
    if (!record) return null;
    if (now > record.expiresAt) {
      this.lastTtlWindowMs.delete(attachmentId);
      return null;
    }
    if (record.state === 'active') {
      this.slideActivityWindow(record, now);
      return record;
    }
    if (record.state === 'suspended') {
      if (!this.isWithinSuspendedGrace(attachmentId, now)) {
        this.clearSuspendedTimer(attachmentId);
        this.inFlightRpcCounts.delete(attachmentId);
        this.connectionIndex.delete(attachmentId);
        this.lastTtlWindowMs.delete(attachmentId);
        record.state = 'revoked';
        record.revokedAt = now;
        this.notifyDispose(record);
        this.triggerDurableRevoke(attachmentId);
        return null;
      }
      // Keep record.state === 'suspended' so passive HTTP reads do not flip
      // close-live-use semantics back to active WS attachment, while refreshing
      // both grace countdown and sliding TTL for active artifact/status fetches.
      this.slideActivityWindow(record, now);
      this.scheduleSuspendedRevoke(attachmentId, now);
      return record;
    }
    return null;
  }

  touchWsActivity(attachmentId: string, now = Date.now()): boolean {
    if (!attachmentId || typeof attachmentId !== 'string') return false;
    const record = this.records.get(attachmentId);
    if (!record || now > record.expiresAt) return false;
    if (record.state === 'active') {
      this.slideActivityWindow(record, now);
      return true;
    }
    if (record.state === 'suspended') {
      if (!this.isWithinSuspendedGrace(attachmentId, now)) {
        return false;
      }
      this.slideActivityWindow(record, now);
      this.scheduleSuspendedRevoke(attachmentId, now);
      return true;
    }
    return false;
  }

  beginActiveRpc(attachmentId: string): () => void {
    if (!attachmentId || typeof attachmentId !== 'string') return () => {};
    this.inFlightRpcCounts.set(attachmentId, (this.inFlightRpcCounts.get(attachmentId) ?? 0) + 1);
    this.lastRpcActivityMs.set(attachmentId, Date.now());
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.records.has(attachmentId)) this.lastRpcActivityMs.set(attachmentId, Date.now());
      const nextCount = Math.max(0, (this.inFlightRpcCounts.get(attachmentId) ?? 0) - 1);
      if (nextCount === 0) {
        this.inFlightRpcCounts.delete(attachmentId);
        const current = this.records.get(attachmentId);
        if (current && current.state === 'suspended') {
          this.scheduleSuspendedRevoke(attachmentId, Date.now());
        }
      } else {
        this.inFlightRpcCounts.set(attachmentId, nextCount);
      }
    };
  }

  public setOnOwnerGoneRevoked(listener?: (record: ExecutionAttachmentRecord) => void): void {
    this.ownerGoneRevokedListener = listener;
  }

  public onAttachmentDisposed(listener: (record: ExecutionAttachmentRecord) => void): () => void {
    this.attachmentDisposedListeners.add(listener);
    return () => {
      this.attachmentDisposedListeners.delete(listener);
    };
  }

  public hasInFlightRpcForTab(tabId: string): boolean {
    if (!tabId) return false;
    for (const record of this.records.values()) {
      if (record.state !== 'active' && record.state !== 'suspended') continue;
      if ((this.inFlightRpcCounts.get(record.id) ?? 0) <= 0) continue;
      if ((record.tabId || record.browserTarget?.tabId) === tabId) return true;
    }
    return false;
  }

  public isRecordOwnerDead(record: ExecutionAttachmentRecord): boolean {
    if (!record || (record.state !== 'active' && record.state !== 'suspended')) return false;
    if ((this.inFlightRpcCounts.get(record.id) ?? 0) > 0) return false;
    const ownerPid = resolveAttachmentOwnerPid(record);
    const isAlive = this.delegate?.isOwnerProcessAlive;
    if (ownerPid === undefined || !isAlive) return false;
    try {
      // Fail closed on unreadable liveness so a transient read error never treats a live owner as dead.
      return isAlive(ownerPid) === false;
    } catch {
      return false;
    }
  }

  private runWithMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationLock.then(fn, fn);
    this.mutationLock = next.then(() => {}, () => {});
    return next;
  }
  public async initialize(currentRuntimeId?: string): Promise<void> {
    if (!this.dataRoot) return;
    const now = Date.now();
    const ledgerPath = path.join(this.dataRoot, RETIRED_SECRET_LEDGER_FILE);
    await this.loadRetiredSecretLedger(ledgerPath, now);
    const filePath = path.join(this.dataRoot, 'attachments-v1.jsonl');
    await pruneAttachmentQuarantines(filePath).catch(() => {});
    cleanupStalePidTempFiles([filePath, ledgerPath]);
    try {
      await fs.promises.access(filePath);
    } catch {
      return;
    }

    const raw = await fs.promises.readFile(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let processed = 0;
    let foreignRuntimeRecords = 0;
    const foreignRuntimeIds = new Set<string>();
    let retiredSecretsAdded = false;
    for (const line of lines) {
      if (++processed % 200 === 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(resolve);
        await promise;
      }
      try {
        const frame = JSON.parse(line) as {
          formatVersion: number;
          record: ExecutionAttachmentRecord;
          revisions: MainResolvedAuthority[];
          checksum?: string;
        };
        if (frame.formatVersion !== 1 || !frame.record || !frame.record.id || !frame.checksum) {
          await this.quarantineAttachmentsAsync(filePath);
          return;
        }
        const { checksum, ...rest } = frame;
        const serialized = JSON.stringify(rest);
        const calculated = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
        if (checksum !== calculated) {
          await this.quarantineAttachmentsAsync(filePath);
          return;
        }
        const rec = frame.record;
        // An attachment's authority is scoped to the runtime that minted it, and
        // the runtime id is minted per process (`binding-<uuid>`). A frame
        // replayed from a previous process can therefore never dispatch again —
        // the catalogue refuses it with RUNTIME_MISMATCH — yet without this check
        // it is restored as `active` and renewed forever, so the client never
        // learns it must re-pair. Dropping it is also what lets the compaction
        // below physically remove the frame.
        const leaseRuntimeId = rec.lease?.runtimeId;
        if (currentRuntimeId && leaseRuntimeId && leaseRuntimeId !== currentRuntimeId) {
          foreignRuntimeRecords++;
          foreignRuntimeIds.add(leaseRuntimeId);
          // Its owner still holds the secret and presents it once more after the restart; the
          // ledger is what tells that refusal apart from a stranger's once compaction erases this frame.
          if (!this.retiredSecretVerifiers.has(rec.secretHash)) {
            this.retiredSecretVerifiers.set(rec.secretHash, now);
            retiredSecretsAdded = true;
          }
          continue;
        }
        if (Array.isArray(frame.revisions)) {
          const sortedRevs = [...frame.revisions].sort((a, b) => (a.revisionNumber || 0) - (b.revisionNumber || 0));
          const revHandles: AuthorityRevisionHandle[] = [];
          for (const rev of sortedRevs) {
            if (
              rev.attachmentId !== rec.id ||
              rev.projectId !== rec.projectId ||
              rev.workspaceId !== rec.workspaceId ||
              rev.runId !== rec.runId ||
              rev.attemptId !== rec.attemptId
            ) {
              await this.quarantineAttachmentsAsync(filePath);
              return;
            }
            this.revisions.set(rev.authorityRevision, cloneAuthoritySnapshot(rev));
            revHandles.push(rev.authorityRevision);
          }
          if (revHandles.length > this.maxHistoricalRevisions) {
            const toPrune = revHandles.splice(0, revHandles.length - this.maxHistoricalRevisions);
            for (const oldRev of toPrune) {
              this.revisions.delete(oldRev);
            }
          }
          const prevHistory = this.revisionHistoryByAttachment.get(rec.id);
          if (prevHistory) {
            const activeSet = new Set(revHandles);
            for (const oldHandle of prevHistory) {
              if (!activeSet.has(oldHandle)) {
                this.revisions.delete(oldHandle);
              }
            }
          }
          this.revisionHistoryByAttachment.set(rec.id, revHandles);
        } else if (rec.authorityRevision) {
          this.revisionHistoryByAttachment.set(rec.id, [rec.authorityRevision]);
        }

        this.records.set(rec.id, rec);
        this.lastPersistedAtMs.set(rec.id, Date.now());
        this.activeRevisionByAttachment.set(rec.id, rec.authorityRevision);
        if (!this.attemptIndex.has(rec.attemptId)) {
          this.attemptIndex.set(rec.attemptId, new Set());
        }
        this.attemptIndex.get(rec.attemptId)!.add(rec.id);
      } catch (err) {
        if (err instanceof CapabilityError && err.code === 'DURABILITY_FAILED') throw err;
        await this.quarantineAttachmentsAsync(filePath);
        return;
      }
    }
    this.uncompactedFramesCount = Math.max(0, lines.length - this.records.size);
    if (foreignRuntimeRecords > 0) {
      const foreignIds = [...foreignRuntimeIds];
      const named = foreignIds.slice(0, 5).join(', ');
      console.warn(
        `[AttachmentRegistry] Dropped ${foreignRuntimeRecords} attachment record(s) bound to foreign runtime(s) ` +
          `${named}${foreignIds.length > 5 ? ` (+${foreignIds.length - 5} more)` : ''}; current runtime is ` +
          `${currentRuntimeId}. Their owners re-pair through the bridge's 4001 path.`
      );
    }
    // Persisted before compaction erases the dropped frames: the ledger is then their only trace.
    if (retiredSecretsAdded) await this.persistRetiredSecretLedger(ledgerPath);
    if (lines.length > Math.max(100, this.records.size * 1.5)) {
      await this.compactAttachmentsUnlocked();
    }
  }

  /**
   * Loads the retired-secret ledger, forgetting verifiers past retention. Absent or unreadable, it
   * starts empty: it only attributes refusals, so losing it costs one restart's worth of refusals
   * read as failures, never access.
   */
  private async loadRetiredSecretLedger(ledgerPath: string, now: number): Promise<void> {
    let ledger: { formatVersion?: unknown; retired?: unknown } | null;
    try {
      ledger = JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'));
    } catch {
      return;
    }
    if (ledger?.formatVersion !== 1 || !ledger.retired || typeof ledger.retired !== 'object') return;
    for (const [verifier, retiredAt] of Object.entries(ledger.retired)) {
      if (typeof retiredAt === 'number' && now - retiredAt < RETIRED_SECRET_RETENTION_MS) {
        this.retiredSecretVerifiers.set(verifier, retiredAt);
      }
    }
  }

  private async renameWithWindowsRetry(fromPath: string, toPath: string): Promise<void> {
    const retryDelaysMs = [25, 75, 150];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        await fs.promises.rename(fromPath, toPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!retryable || attempt >= retryDelaysMs.length) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
      }
    }
    throw lastErr;
  }

  private evictPrunedRecordFromMemory(record: ExecutionAttachmentRecord, now: number): void {
    const id = record.id;
    const wasLive = record.state === 'active' || record.state === 'suspended';
    if (record.secretHash && !this.retiredSecretVerifiers.has(record.secretHash)) {
      this.retiredSecretVerifiers.set(record.secretHash, now);
    }
    this.clearSuspendedTimer(id);
    this.inFlightRpcCounts.delete(id);
    this.lastTtlWindowMs.delete(id);
    this.lastRpcActivityMs.delete(id);
    this.lastPersistedAtMs.delete(id);
    this.invocationNonces.delete(id);
    this.connectionIndex.delete(id);
    const activeRev = this.activeRevisionByAttachment.get(id);
    if (activeRev) {
      this.revisions.delete(activeRev);
      this.activeRevisionByAttachment.delete(id);
    }
    const history = this.revisionHistoryByAttachment.get(id);
    if (history) {
      for (const handle of history) {
        this.revisions.delete(handle);
      }
      this.revisionHistoryByAttachment.delete(id);
    }
    const attemptSet = this.attemptIndex.get(record.attemptId);
    if (attemptSet) {
      attemptSet.delete(id);
      if (attemptSet.size === 0) {
        this.attemptIndex.delete(record.attemptId);
      }
    }
    this.records.delete(id);
    if (wasLive) {
      this.notifyDispose({ ...record, state: 'expired' });
    }
  }

  private async persistRetiredSecretLedger(ledgerPath: string): Promise<void> {
    const excess = this.retiredSecretVerifiers.size - RETIRED_SECRET_LIMIT;
    if (excess > 0) {
      const oldestFirst = [...this.retiredSecretVerifiers].sort((a, b) => a[1] - b[1]);
      for (const [verifier] of oldestFirst.slice(0, excess)) this.retiredSecretVerifiers.delete(verifier);
    }
    const tempFile = `${ledgerPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.promises.writeFile(
        tempFile,
        JSON.stringify({ formatVersion: 1, retired: Object.fromEntries(this.retiredSecretVerifiers) }),
        'utf8'
      );
      await this.renameWithWindowsRetry(tempFile, ledgerPath);
    } catch (err) {
      try {
        await fs.promises.unlink(tempFile);
      } catch {}
      console.warn('[AttachmentRegistry] Retired-secret ledger write failed:', err);
    }
  }

  private async quarantineAttachmentsAsync(filePath: string): Promise<void> {
    this.isQuarantined = true;
    for (const timer of this.suspendedTimers.values()) {
      clearTimeout(timer);
    }
    this.suspendedTimers.clear();
    this.suspendedAtMs.clear();
    this.inFlightRpcCounts.clear();
    this.lastTtlWindowMs.clear();
    this.lastRpcActivityMs.clear();
    this.records.clear();
    this.revisions.clear();
    this.activeRevisionByAttachment.clear();
    this.revisionHistoryByAttachment.clear();
    this.attemptIndex.clear();
    this.connectionIndex.clear();
    this.invocationNonces.clear();
    this.lastPersistedAtMs.clear();
    const quarantinePath = `${filePath}.quarantine-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    try {
      await fs.promises.rename(filePath, quarantinePath);
    } catch {}
    try {
      await this.pruneExcessAttachmentQuarantines(filePath);
    } catch {}
    throw new CapabilityError('DURABILITY_FAILED', `Attachment registry file ${filePath} is corrupted and quarantined. Startup halted.`);
  }

  private async pruneExcessAttachmentQuarantines(filePath: string): Promise<void> {
    await pruneAttachmentQuarantines(filePath);
  }
  private async compactAttachmentsUnlocked(): Promise<void> {
    if (!this.dataRoot || this.isQuarantined) return;
    const filePath = path.join(this.dataRoot, 'attachments-v1.jsonl');
    const tempFile = path.join(
      this.dataRoot,
      `attachments-v1.jsonl.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    );
    const now = Date.now();
    const MAX_EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;
    const COMPACTION_FAILURE_COOLDOWN_MS = 30_000;

    const linesToWrite: string[] = [];
    const persistedIds = new Set<string>();
    const prunedRecords: ExecutionAttachmentRecord[] = [];
    for (const record of this.records.values()) {
      const inFlight = this.inFlightRpcCounts.get(record.id) ?? 0;
      if (inFlight === 0 && record.expiresAt && now > record.expiresAt + MAX_EXPIRED_RETENTION_MS) {
        prunedRecords.push(record);
        continue;
      }
      const revHandles = this.revisionHistoryByAttachment.get(record.id) || [];
      const candidateRevisions: MainResolvedAuthority[] = [];
      for (const handle of revHandles) {
        const rev = this.revisions.get(handle);
        if (rev) candidateRevisions.push(cloneAuthoritySnapshot(rev));
      }
      const frameData = {
        formatVersion: 1,
        record: { ...record },
        revisions: candidateRevisions,
      };
      const serialized = JSON.stringify(frameData);
      const checksum = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
      linesToWrite.push(JSON.stringify({ ...frameData, checksum }) + '\n');
      persistedIds.add(record.id);
    }

    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(tempFile, linesToWrite.join(''), 'utf8');
      await this.renameWithWindowsRetry(tempFile, filePath);
      this.uncompactedFramesCount = 0;
      this.nextCompactionAllowedAt = 0;
      for (const pruned of prunedRecords) {
        this.evictPrunedRecordFromMemory(pruned, now);
      }
      if (prunedRecords.length > 0 && this.dataRoot) {
        await this.persistRetiredSecretLedger(path.join(this.dataRoot, RETIRED_SECRET_LEDGER_FILE));
      }
      this.lastPersistedAtMs.clear();
      for (const id of persistedIds) {
        this.lastPersistedAtMs.set(id, now);
      }
    } catch (err) {
      this.nextCompactionAllowedAt = Date.now() + COMPACTION_FAILURE_COOLDOWN_MS;
      try {
        if (fs.existsSync(tempFile)) await fs.promises.unlink(tempFile);
      } catch {}
      console.warn('[AttachmentRegistry] Compaction failed:', err);
    }
  }

  public async compact(): Promise<void> {
    return await this.runWithMutationLock(async () => {
      await this.compactAttachmentsUnlocked();
    });
  }

  private async appendPersistenceFrameUnlocked(record: ExecutionAttachmentRecord, candidateRevisions: MainResolvedAuthority[]): Promise<void> {
    if (!this.dataRoot) return;
    const filePath = path.join(this.dataRoot, 'attachments-v1.jsonl');
    const dir = path.dirname(filePath);

    const frameData = {
      formatVersion: 1,
      record: { ...record },
      revisions: candidateRevisions.map((r) => cloneAuthoritySnapshot(r)),
    };
    const serialized = JSON.stringify(frameData);
    const checksum = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
    const line = JSON.stringify({ ...frameData, checksum }) + '\n';

    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.appendFile(filePath, line, 'utf8');
    this.lastPersistedAtMs.set(record.id, Date.now());
    this.uncompactedFramesCount++;
  }

  /**
   * Runs bounded auto-compaction strictly AFTER the caller has committed the WAL frame
   * into in-memory maps, while still inside `mutationLock`. Running compaction inside
   * `appendPersistenceFrameUnlocked` would rebuild the JSONL file from pre-commit maps
   * and drop or revert the 500th frame on disk.
   */
  private async maybeAutoCompactUnlocked(): Promise<void> {
    if (this.uncompactedFramesCount >= 500 && Date.now() >= this.nextCompactionAllowedAt) {
      await this.compactAttachmentsUnlocked();
    }
  }

  public async flush(): Promise<void> {
    await this.mutationLock;
  }

  async issueAttachment(
    runId: string,
    attemptId: string,
    projectId: string,
    workspaceId: string,
    options: IssueAttachmentOptions
  ): Promise<{ record: ExecutionAttachmentRecord; launch: McpAttachmentLaunch }> {
    return await this.runWithMutationLock(async () => {
      if (this.isQuarantined) {
        throw new CapabilityError('DURABILITY_FAILED', 'Attachment registry is in quarantined failure state');
      }
      const validRunId = validateControlPlaneId(runId, 'run');
      const validAttemptId = validateControlPlaneId(attemptId, 'attempt');
      const validProjectId = validateControlPlaneId(projectId, 'project');
      const validWorkspaceId = validateControlPlaneId(workspaceId, 'workspace');
      const attachmentId = makeControlPlaneId('attachment');
      const plainSecret = crypto.randomBytes(32).toString('hex');
      const secretHash = hashSecret(plainSecret);
      const now = Date.now();
      const ttlMs = options.ttlMs ?? 3_600_000;
      const expiresAt = now + ttlMs;

      const initialRevision: AuthorityRevisionHandle = `rev_${crypto.randomBytes(16).toString('hex')}`;
      // Phase 2 (step 4): an attachment's browser binding must come from its OWN
      // explicit/browserTarget tab — NEVER from the process-global automation target
      // (which may belong to a different concurrent session). No delegatedAutomationTabId.
      const effectiveTabId = options.tabId ?? options.browserTarget?.tabId;
      // A reserved page is about to be destroyed with everything bound to it, so a
      // mint here would hand the caller authority that is already lost. Refused
      // before the record exists (and before any generation probe touches the page).
      this.assertPageAdmitsBinding(effectiveTabId, 'mint an attachment');

      let initialDocGen = options.documentGeneration ?? options.browserTarget?.documentGeneration;
      if (typeof initialDocGen !== 'number' && effectiveTabId && this.delegate?.getDocumentGeneration) {
        try {
          const liveGen = this.delegate.getDocumentGeneration(effectiveTabId);
          if (typeof liveGen === 'number' && liveGen > 0) {
            initialDocGen = liveGen;
          }
        } catch {}
      }
      const resolvedDocGen = initialDocGen ?? 1;

      const explicitUrl =
        typeof options.browserTarget?.url === 'string' && options.browserTarget.url.trim().length > 0
          ? options.browserTarget.url.trim()
          : undefined;
      const resolvedUrl = explicitUrl ?? this.resolveTabUrl(effectiveTabId);

      const effectiveBrowserTarget: BrowserTarget | undefined = options.browserTarget
        ? cloneBrowserTarget({
            ...options.browserTarget,
            tabId: effectiveTabId || options.browserTarget.tabId,
            documentGeneration: options.browserTarget.documentGeneration ?? resolvedDocGen,
            ...(resolvedUrl ? { url: resolvedUrl } : {}),
          })
        : (effectiveTabId ? cloneBrowserTarget({
            projectId: validProjectId,
            workspaceId: validWorkspaceId,
            runtimeId: options.lease.runtimeId,
            tabId: effectiveTabId,
            browserEpoch: options.browserEpoch ?? 1,
            documentGeneration: resolvedDocGen,
            ...(resolvedUrl ? { url: resolvedUrl } : {}),
          }) : undefined);

      const candidateRecord: ExecutionAttachmentRecord = {
        id: attachmentId,
        runId: validRunId,
        attemptId: validAttemptId,
        projectId: validProjectId,
        workspaceId: validWorkspaceId,
        chatId: options.chatId,
        secretHash,
        backendId: options.backendId,
        state: 'active',
        issuedAt: now,
        expiresAt,
        lease: options.lease,
        leaseToken: options.leaseToken,
        hostEpoch: options.hostEpoch ?? 1,
        browserTarget: effectiveBrowserTarget,
        grant: options.grant,
        tabId: effectiveTabId,
        browserEpoch: options.browserEpoch,
        documentGeneration: resolvedDocGen,
        boundPid: options.boundPid,
        ...(options.originTerminalSessionId ? { originTerminalSessionId: options.originTerminalSessionId } : {}),
        ...(options.shopId !== undefined ? { shopId: options.shopId } : {}),
        ...(options.environment !== undefined ? { environment: options.environment } : {}),
        ...(options.actor !== undefined ? { actor: { ...options.actor } } : {}),
        authorityRevision: initialRevision,
        revisionNumber: 1,
      };

      const candidateSnapshot = cloneAuthoritySnapshot({
        attachmentId,
        authorityRevision: initialRevision,
        revisionNumber: 1,
        projectId: validProjectId,
        workspaceId: validWorkspaceId,
        runId: validRunId,
        attemptId: validAttemptId,
        backendId: options.backendId,
        grant: options.grant || 'read',
        hostEpoch: options.hostEpoch ?? 1,
        runtimePid: options.lease.ownerPid,
        runtimeLeaseToken: options.leaseToken,
        leaseExpiresAt: options.lease.expiresAt,
        browserTarget: effectiveBrowserTarget,
        issuedAt: now,
        ...(options.shopId !== undefined ? { shopId: options.shopId } : {}),
        ...(options.environment !== undefined ? { environment: options.environment } : {}),
        ...(options.actor !== undefined ? { actor: { ...options.actor } } : {}),
      });

      // Durably append candidate frame before modifying in-memory state
      await this.appendPersistenceFrameUnlocked(candidateRecord, [candidateSnapshot]);

      // Now safely commit to in-memory maps
      this.records.set(attachmentId, candidateRecord);
      this.lastTtlWindowMs.set(attachmentId, Math.max(1, ttlMs));
      this.revisions.set(initialRevision, candidateSnapshot);
      this.activeRevisionByAttachment.set(attachmentId, initialRevision);
      this.revisionHistoryByAttachment.set(attachmentId, [initialRevision]);
      if (!this.attemptIndex.has(validAttemptId)) {
        this.attemptIndex.set(validAttemptId, new Set());
      }
      this.attemptIndex.get(validAttemptId)!.add(attachmentId);
      await this.maybeAutoCompactUnlocked();

      const launch: McpAttachmentLaunch = {
        attachmentId,
        runId: validRunId,
        attemptId: validAttemptId,
        projectId: validProjectId,
        workspaceId: validWorkspaceId,
        secret: plainSecret,
        backendId: options.backendId,
        issuedAt: now,
        expiresAt,
        hostEpoch: candidateRecord.hostEpoch,
        grant: options.grant,
        tabId: options.tabId,
        browserEpoch: options.browserEpoch,
        authorityRevision: initialRevision,
      };

      return { record: candidateRecord, launch };
    });
  }
  async rotateAuthorityRevision(
    attachmentId: string,
    overrides?: {
      browserTarget?: BrowserTarget;
      grant?: 'read' | 'write' | 'execute' | 'eval';
      lease?: RuntimeLease;
      leaseToken?: string;
      tabId?: string;
      documentGeneration?: number;
      expectedRevision?: string;
      expectedTabId?: string;
    }
  ): Promise<AuthorityRevisionHandle> {
    return await this.runWithMutationLock(async () => {
      if (this.isQuarantined) {
        throw new CapabilityError('DURABILITY_FAILED', 'Attachment registry is in quarantined failure state');
      }
      const record = this.records.get(attachmentId);
      if (!record) {
        throw new CapabilityError('ATTACHMENT_INVALID', `No attachment found for id: ${attachmentId}`);
      }
      const activeRev = this.activeRevisionByAttachment.get(attachmentId);
      const prevSnapshot = activeRev ? this.revisions.get(activeRev) : undefined;
      if (overrides?.expectedRevision !== undefined && activeRev !== overrides.expectedRevision) {
        throw new CapabilityError('TRANSACTION_CONFLICT', `CAS conflict: expected authority revision ${overrides.expectedRevision}, but active revision is ${activeRev ?? 'none'}`);
      }
      if (overrides?.expectedTabId !== undefined && record.tabId !== overrides.expectedTabId) {
        throw new CapabilityError('TRANSACTION_CONFLICT', `CAS conflict: expected tabId ${overrides.expectedTabId}, but current tabId is ${record.tabId ?? 'none'}`);
      }
      // Moving the binding onto a different page is a new binding even when the same
      // record is only adopting it: refusing here keeps an adopter from landing on a
      // page whose close is already reserved. A same-page rotation (a document
      // generation advance on the page this attachment already holds) is not a new
      // binding — its work was admitted before the reservation — so it is not refused.
      const rotationTabId = overrides?.tabId ?? overrides?.browserTarget?.tabId;
      if (rotationTabId !== undefined && rotationTabId !== record.tabId) {
        this.assertPageAdmitsBinding(rotationTabId, 'rotate attachment authority onto a tab');
      }
      const nextRevNumber = (prevSnapshot?.revisionNumber ?? record.revisionNumber ?? 1) + 1;
      const nextRev: AuthorityRevisionHandle = `rev_${crypto.randomBytes(16).toString('hex')}`;

      const candidateRecord: ExecutionAttachmentRecord = {
        ...record,
        revisionNumber: nextRevNumber,
        authorityRevision: nextRev,
        tabId: overrides?.tabId ?? (overrides?.browserTarget?.tabId ?? record.tabId),
        documentGeneration: overrides?.documentGeneration ?? (overrides?.browserTarget?.documentGeneration ?? record.documentGeneration),
        browserTarget: overrides?.browserTarget ? cloneBrowserTarget(overrides.browserTarget) : record.browserTarget,
        grant: overrides?.grant ?? record.grant,
        lease: overrides?.lease ?? record.lease,
        leaseToken: overrides?.leaseToken ?? record.leaseToken,
      };

      const nextSnapshot = cloneAuthoritySnapshot({
        attachmentId: record.id,
        authorityRevision: nextRev,
        revisionNumber: nextRevNumber,
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        runId: record.runId,
        attemptId: record.attemptId,
        backendId: record.backendId,
        grant: candidateRecord.grant || 'read',
        hostEpoch: candidateRecord.hostEpoch,
        runtimePid: candidateRecord.lease?.ownerPid ?? process.pid,
        runtimeLeaseToken: candidateRecord.leaseToken,
        leaseExpiresAt: candidateRecord.lease?.expiresAt ?? candidateRecord.expiresAt,
        browserTarget: cloneBrowserTarget(candidateRecord.browserTarget),
        issuedAt: Date.now(),
        ...(candidateRecord.shopId !== undefined ? { shopId: candidateRecord.shopId } : {}),
        ...(candidateRecord.environment !== undefined ? { environment: candidateRecord.environment } : {}),
        ...(candidateRecord.actor !== undefined ? { actor: { ...candidateRecord.actor } } : {}),
      });

      const existingRevisions = Array.from(this.revisions.values()).filter((r) => r.attachmentId === attachmentId);
      const candidateRevisions = [...existingRevisions, nextSnapshot];

      // Durably append before modifying in-memory state
      await this.appendPersistenceFrameUnlocked(candidateRecord, candidateRevisions);

      // Now commit in-memory changes
      this.records.set(attachmentId, candidateRecord);
      this.revisions.set(nextRev, nextSnapshot);
      this.activeRevisionByAttachment.set(attachmentId, nextRev);
      const history = this.revisionHistoryByAttachment.get(attachmentId) || [];
      history.push(nextRev);
      if (history.length > this.maxHistoricalRevisions) {
        const toPrune = history.splice(0, history.length - this.maxHistoricalRevisions);
        for (const oldRev of toPrune) {
          this.revisions.delete(oldRev);
        }
      }
      this.revisionHistoryByAttachment.set(attachmentId, history);
      await this.maybeAutoCompactUnlocked();
      return nextRev;
    });
  }

  authenticateAttachmentCredentials(
    attachmentId: string,
    secret: string,
    connectionId?: string,
    options?: { allowExpired?: boolean }
  ): ExecutionAttachmentRecord {
    if (this.isQuarantined) {
      throw new CapabilityError('DURABILITY_FAILED', 'Attachment registry is in quarantined failure state');
    }
    if (!attachmentId || typeof attachmentId !== 'string') {
      throw new CapabilityError('ATTACHMENT_INVALID', 'Attachment ID is missing or invalid');
    }
    if (!secret || typeof secret !== 'string') {
      throw new CapabilityError('ATTACHMENT_INVALID', 'Attachment secret is missing or invalid');
    }
    const record = this.records.get(attachmentId);
    if (!record) {
      throw new CapabilityError('ATTACHMENT_INVALID', `No attachment found for id: ${attachmentId}`);
    }
    if (!verifySecret(secret, record.secretHash)) {
      throw new CapabilityError('AUTHENTICATION_DENIED', 'Attachment secret verification failed');
    }
    if (record.state === 'revoked') {
      throw new CapabilityError('AUTHENTICATION_DENIED', `Attachment ${record.id} has been revoked`);
    }
    const isExpired = record.state === 'expired' || Date.now() > record.expiresAt;
    if (isExpired) {
      this.clearSuspendedTimer(attachmentId);
      this.inFlightRpcCounts.delete(attachmentId);
      this.lastTtlWindowMs.delete(attachmentId);
      record.state = 'expired';
      this.lastRpcActivityMs.delete(record.id);
      if (!options?.allowExpired) {
        throw new CapabilityError('AUTHENTICATION_DENIED', `Attachment ${record.id} has expired`);
      }
      return record;
    }
    if (record.state === 'suspended') {
      if (!this.isWithinSuspendedGrace(attachmentId)) {
        this.clearSuspendedTimer(attachmentId);
        this.inFlightRpcCounts.delete(attachmentId);
        this.connectionIndex.delete(attachmentId);
        this.lastTtlWindowMs.delete(attachmentId);
        record.state = 'revoked';
        record.revokedAt = Date.now();
        this.notifyDispose(record);
        this.triggerDurableRevoke(attachmentId);
        throw new CapabilityError('AUTHENTICATION_DENIED', `Attachment ${record.id} suspended grace window expired`);
      }
      this.clearSuspendedTimer(attachmentId);
      record.state = 'active';
      this.slideActivityWindow(record);
      if (connectionId && typeof connectionId === 'string') {
        let conns = this.connectionIndex.get(attachmentId);
        if (!conns) {
          conns = new Set<string>();
          this.connectionIndex.set(attachmentId, conns);
        }
        conns.add(connectionId);
        record.connectionId = connectionId;
      }
    }
    return record;
  }

  private resolveAuditDataRoot(): string | undefined {
    if (this.dataRoot && this.dataRoot.trim().length > 0) {
      return normalizeAuditDataRoot(this.dataRoot);
    }
    if (process.env.ANTIFAN_DATA_ROOT && process.env.ANTIFAN_DATA_ROOT.trim().length > 0) {
      return normalizeAuditDataRoot(process.env.ANTIFAN_DATA_ROOT);
    }
    if (process.env.ANTIFAN_CONFIG_DIR && process.env.ANTIFAN_CONFIG_DIR.trim().length > 0) {
      return path.dirname(path.resolve(process.env.ANTIFAN_CONFIG_DIR));
    }
    return undefined;
  }

  async setAttachmentIdentityMetadata(
    attachmentId: string,
    metadata: {
      shopId?: string;
      environment?: ShopEnvironment;
      actor?: McpAuditEvent['actor'];
    },
  ): Promise<void> {
    await this.runWithMutationLock(async () => {
      const record = this.records.get(attachmentId);
      if (!record) return;
      const nextRecord: ExecutionAttachmentRecord = {
        ...record,
        ...(metadata.shopId !== undefined ? { shopId: metadata.shopId } : {}),
        ...(metadata.environment !== undefined ? { environment: metadata.environment } : {}),
        ...(metadata.actor !== undefined ? { actor: { ...metadata.actor } } : {}),
      };
      const activeRev = this.activeRevisionByAttachment.get(attachmentId);
      const activeSnap = activeRev ? this.revisions.get(activeRev) : undefined;
      let nextSnap: MainResolvedAuthority | undefined;
      if (activeSnap) {
        nextSnap = cloneAuthoritySnapshot({
          ...activeSnap,
          ...(nextRecord.shopId !== undefined ? { shopId: nextRecord.shopId } : {}),
          ...(nextRecord.environment !== undefined ? { environment: nextRecord.environment } : {}),
          ...(nextRecord.actor !== undefined ? { actor: nextRecord.actor } : {}),
        });
      }
      const existingRevisions = Array.from(this.revisions.values())
        .filter((r) => r.attachmentId === attachmentId && r.authorityRevision !== activeRev);
      const candidateRevisions = nextSnap ? [...existingRevisions, nextSnap] : existingRevisions;
      await this.appendPersistenceFrameUnlocked(nextRecord, candidateRevisions);
      this.records.set(attachmentId, nextRecord);
      if (activeRev && nextSnap) {
        this.revisions.set(activeRev, nextSnap);
      }
    });
  }

  /**
   * Terminal-origin attachments stay bound to the project their terminal lives
   * in: re-resolve the minting terminal's scope on every dispatch/validate so a
   * terminal moved to another project loses the authority minted under the old
   * one instead of silently retaining it. An unattributable terminal fails closed.
   * One level down, the bound tab itself must measure inside the minted project —
   * a measured-foreign tab is proof it was provisioned in another project's
   * window; an unmeasured affiliation is allowed (the bootstrap default capsule
   * legitimately carries none).
   */
  private assertTerminalOriginScope(record: ExecutionAttachmentRecord, tabId: string | undefined): void {
    if (!record.originTerminalSessionId) {
      if (tabId && this.resolveTabAffiliation) {
        const affiliation = this.resolveTabAffiliation(tabId);
        if (affiliation?.projectId && affiliation.projectId !== record.projectId) {
          const mode = resolveP0IdentityMode();
          const auditRoot = this.resolveAuditDataRoot();
          if (auditRoot) {
            void enqueueMcpAuditEvent(auditRoot, {
              ts: new Date().toISOString(),
              kind: 'invocation',
              attachmentId: record.id,
              actor: record.actor ?? {
                clientClass: 'mcp',
                ...(record.boundPid !== undefined ? { ownerPid: record.boundPid } : {}),
                originTerminalSessionId: null,
              },
              identity: {
                projectId: record.projectId,
                workspaceId: record.workspaceId,
                ...(record.shopId ? { shopId: record.shopId } : {}),
                ...(record.environment ? { environment: record.environment } : {}),
              },
              action: {
                capability: 'attachment.tab_affiliation_check',
                grant: record.grant,
                tabId,
                redactedTarget: {
                  tabId,
                  boundProjectId: record.projectId,
                  measuredTabProjectId: affiliation.projectId,
                },
              },
              outcome: mode === 'enforce' ? 'denied' : 'would-deny',
              ...(mode === 'warn' ? { wouldDeny: true } : {}),
              errorCode: 'POLICY_DENIED',
            });
          }
          if (mode === 'enforce') {
            throw new CapabilityError(
              'POLICY_DENIED',
              `Attachment ${record.id} is bound to tab '${tabId}' which measures in project '${affiliation.projectId}', ` +
                `not the session's project '${record.projectId}'. Rebind to a tab owned by '${record.projectId}'.`,
              {
                attachmentId: record.id,
                boundTabId: tabId,
                attachmentProjectId: record.projectId,
                measuredTabProjectId: affiliation.projectId,
                recovery: 'anti.browser.tabs.list, then anti.browser.rebind_target {tabId} with a tab of the session project, or anti.browser.tabs.create {url} to open one.',
              }
            );
          }
        }
      }
      return;
    }
    const scope = this.resolveTerminalProjectScope?.(record.originTerminalSessionId, { projectId: record.projectId, workspaceId: record.workspaceId });
    if (!scope || scope.projectId !== record.projectId || scope.workspaceId !== record.workspaceId) {
      throw new CapabilityError(
        'PROJECT_MISMATCH',
        `Attachment ${record.id} was minted from terminal '${record.originTerminalSessionId}' under project '${record.projectId}'; ` +
          `that terminal now resolves to ${scope ? `project '${scope.projectId}'` : 'no attributable project'}, so this authority is refused. ` +
          'Re-mint the session from the terminal in its current project.',
        {
          attachmentId: record.id,
          originTerminalSessionId: record.originTerminalSessionId,
          mintedProjectId: record.projectId,
          mintedWorkspaceId: record.workspaceId,
          resolvedProjectId: scope?.projectId,
          resolvedWorkspaceId: scope?.workspaceId,
          recovery: 'Start a new session from the terminal in its current project (the terminal moved or lost its project); this attachment cannot be re-pointed.',
        }
      );
    }
    if (tabId && this.resolveTabAffiliation && !this.leaderDrivesTab?.(record.originTerminalSessionId, tabId)) {
      const affiliation = this.resolveTabAffiliation(tabId);
      if (affiliation?.projectId && affiliation.projectId !== record.projectId) {
        throw new CapabilityError(
          'POLICY_DENIED',
          `Attachment ${record.id} is bound to tab '${tabId}' which measures in project '${affiliation.projectId}', ` +
            `not the terminal's minted project '${record.projectId}'. Rebind to a tab owned by that project's window.`,
          {
            attachmentId: record.id,
            boundTabId: tabId,
            mintedProjectId: record.projectId,
            measuredTabProjectId: affiliation.projectId,
            recovery: 'anti.browser.tabs.list, then anti.browser.rebind_target {tabId} with a tab of the minted project, or anti.browser.tabs.create {url} to open one.',
          }
        );
      }
    }
  }

  authenticateLineage(
    attachmentId: string,
    secret: string,
    lineage?: {
      projectId?: string;
      workspaceId?: string;
      runId?: string;
      attemptId?: string;
      authorityRevision?: string;
      connectionId?: string;
      allowExpired?: boolean;
    }
  ): { record: ExecutionAttachmentRecord; authority: MainResolvedAuthority } {
    const record = this.authenticateAttachmentCredentials(attachmentId, secret, lineage?.connectionId, {
      allowExpired: lineage?.allowExpired,
    });

    if (lineage?.runId && lineage.runId !== record.runId) {
      throw new CapabilityError('LINEAGE_MISMATCH', `Run ID mismatch: expected ${record.runId}, got ${lineage.runId}`);
    }
    if (lineage?.attemptId && lineage.attemptId !== record.attemptId) {
      throw new CapabilityError('LINEAGE_MISMATCH', `Attempt ID mismatch: expected ${record.attemptId}, got ${lineage.attemptId}`);
    }
    if (lineage?.projectId && lineage.projectId !== record.projectId) {
      throw new CapabilityError('PROJECT_MISMATCH', `Project ID mismatch: expected ${record.projectId}, got ${lineage.projectId}`);
    }
    if (lineage?.workspaceId && lineage.workspaceId !== record.workspaceId) {
      throw new CapabilityError('WORKSPACE_MISMATCH', `Workspace ID mismatch: expected ${record.workspaceId}, got ${lineage.workspaceId}`);
    }

    const revisionToLookup = lineage?.authorityRevision || this.activeRevisionByAttachment.get(record.id);
    if (!revisionToLookup) {
      throw new CapabilityError('AUTHENTICATION_DENIED', 'Authority revision is missing');
    }

    const snapshot = this.revisions.get(revisionToLookup);
    if (!snapshot || snapshot.attachmentId !== record.id) {
      throw new CapabilityError('AUTHENTICATION_DENIED', `Authority revision is not recognized for attachment ${record.id}`);
    }

    return { record, authority: cloneAuthoritySnapshot(snapshot) };
  }

  validateLiveExecution(record: ExecutionAttachmentRecord, revision: string, invocationId?: string): MainResolvedAuthority {
    if (record.state !== 'revoked' && (record.state === 'expired' || Date.now() > record.expiresAt)) {
      this.clearSuspendedTimer(record.id);
      this.lastTtlWindowMs.delete(record.id);
      record.state = 'expired';
      this.lastRpcActivityMs.delete(record.id);
      this.notifyDispose(record);
      throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} has expired`, { cause: 'ttl-expired' });
    }

    if (record.state === 'revoked') {
      this.clearSuspendedTimer(record.id);
      this.lastTtlWindowMs.delete(record.id);
      throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} has been revoked`);
    }

    if (record.state === 'suspended') {
      if (!this.isWithinSuspendedGrace(record.id)) {
        this.clearSuspendedTimer(record.id);
        this.inFlightRpcCounts.delete(record.id);
        this.connectionIndex.delete(record.id);
        this.lastTtlWindowMs.delete(record.id);
        record.state = 'revoked';
        record.revokedAt = Date.now();
        this.notifyDispose(record);
        this.triggerDurableRevoke(record.id);
        throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} suspended grace window expired`);
      }
      this.clearSuspendedTimer(record.id);
      record.state = 'active';
      this.slideActivityWindow(record);
    }
    // Terminal-origin attachments stay bound to the project their terminal lives
    // in: re-resolve the minting terminal's scope on every dispatch so a terminal
    // moved to another project loses the authority minted under the old one.
    this.assertTerminalOriginScope(record, record.browserTarget?.tabId);

    const activeRevision = this.activeRevisionByAttachment.get(record.id);
    if (activeRevision !== revision) {
      throw new CapabilityError(
        'REVISION_STALE',
        `Authority revision is inactive for new execution: expected ${activeRevision}, got ${revision}`,
        {
          attachmentId: record.id,
          cause: 'The attachment authority rotated after this revision was issued; the request was refused before any effect or nonce.',
          recovery: 'Resend the same call with the authority revision returned by the last response or by renewing the attachment; the refusal ran before execution, so resending cannot duplicate an effect.',
        }
      );
    }

    if (invocationId) {
      let nonces = this.invocationNonces.get(record.id);
      if (!nonces) {
        nonces = new Set();
        this.invocationNonces.set(record.id, nonces);
      }
      if (nonces.has(invocationId)) {
        throw new CapabilityError('REPLAY_DENIED', `Duplicate invocation detected: ${invocationId}`);
      }
      nonces.add(invocationId);
    }

    if (!record.lease || record.lease.expiresAt <= Date.now()) {
      throw new CapabilityError('LEASE_EXPIRED', 'No active runtime lease bound to attachment');
    }

    if (this.delegate?.getAttemptState) {
      const state = this.delegate.getAttemptState(record.attemptId);
      if (state && state !== 'running' && state !== 'dispatching' && state !== 'prepared') {
        throw new CapabilityError('ATTEMPT_NOT_ACTIVE', `Attempt ${record.attemptId} is not active: state is ${state}`);
      }
    }

    const snapshot = this.revisions.get(revision);
    if (!snapshot || snapshot.attachmentId !== record.id) {
      throw new CapabilityError('TARGET_STALE', `Authority revision is not recognized for attachment ${record.id}`);
    }

    return cloneAuthoritySnapshot(snapshot);
  }

  resolveAuthority(intent: ClientInvocationIntent): MainResolvedAuthority {
    if (!intent || typeof intent !== 'object') {
      throw new CapabilityError('INVALID_ARGUMENT', 'Client invocation intent is required');
    }
    const { record } = this.authenticateLineage(intent.attachmentId, intent.attachmentSecret, {
      authorityRevision: intent.authorityRevision,
    });
    return this.validateLiveExecution(record, intent.authorityRevision);
  }

  resolveHistoricalRevision(intent: Pick<ClientInvocationIntent, 'attachmentId' | 'attachmentSecret' | 'authorityRevision'>): MainResolvedAuthority {
    if (!intent || typeof intent !== 'object') {
      throw new CapabilityError('INVALID_ARGUMENT', 'Intent is required');
    }
    const { authority } = this.authenticateLineage(intent.attachmentId, intent.attachmentSecret, {
      authorityRevision: intent.authorityRevision,
      allowExpired: true,
    });
    return authority;
  }

  canReadReceipt(
    grant?: CapabilityRisk,
    requiredPermission?: CapabilityRisk,
    recordedVisibility?: string
  ): boolean {
    if (recordedVisibility === 'redacted') return false;
    if (!requiredPermission || requiredPermission === 'read') return true;
    if (requiredPermission === 'write') {
      return grant === 'write' || grant === 'execute' || grant === 'eval';
    }
    if (requiredPermission === 'execute') {
      return grant === 'execute' || grant === 'eval';
    }
    if (requiredPermission === 'eval') {
      return grant === 'eval';
    }
    return false;
  }

  authorizeReceiptRead(
    intent: Pick<ClientInvocationIntent, 'attachmentId' | 'attachmentSecret'>,
    requiredPermission?: CapabilityRisk,
    recordedVisibility?: string
  ): { allowed: boolean; record: ExecutionAttachmentRecord; authority: MainResolvedAuthority } {
    const { record, authority } = this.authenticateLineage(intent.attachmentId, intent.attachmentSecret, {
      allowExpired: true,
    });
    const allowed = this.canReadReceipt(authority.grant, requiredPermission, recordedVisibility);
    return { allowed, record, authority };
  }
  validateAttachment(claims?: UntrustedCapabilityClaims): AuthenticatedCapabilityContext {
    if (!claims || typeof claims !== 'object') {
      throw new CapabilityError('MCP_CONTEXT_REQUIRED', 'Authoritative MCP attachment claims are required');
    }

    if (!claims.attachmentId || typeof claims.attachmentId !== 'string') {
      throw new CapabilityError('ATTACHMENT_INVALID', 'Attachment ID is missing or invalid');
    }

    if (!claims.attachmentSecret || typeof claims.attachmentSecret !== 'string') {
      throw new CapabilityError('ATTACHMENT_INVALID', 'Attachment secret is missing or invalid');
    }

    const record = this.records.get(claims.attachmentId);
    if (!record) {
      throw new CapabilityError('ATTACHMENT_INVALID', `No attachment found for id: ${claims.attachmentId}`);
    }

    if (!verifySecret(claims.attachmentSecret, record.secretHash)) {
      throw new CapabilityError('ATTACHMENT_INVALID', 'Attachment secret verification failed');
    }

    if (record.state === 'revoked') {
      this.clearSuspendedTimer(record.id);
      throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} has been revoked`);
    }

    if (record.state === 'expired' || Date.now() > record.expiresAt) {
      this.clearSuspendedTimer(record.id);
      this.lastTtlWindowMs.delete(record.id);
      this.invocationNonces.delete(record.id);
      record.state = 'expired';
      this.lastRpcActivityMs.delete(record.id);
      throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} has expired`, { cause: 'ttl-expired' });
    }

    if (record.state === 'suspended') {
      if (!this.isWithinSuspendedGrace(record.id)) {
        this.clearSuspendedTimer(record.id);
        this.inFlightRpcCounts.delete(record.id);
        this.connectionIndex.delete(record.id);
        this.lastTtlWindowMs.delete(record.id);
        this.invocationNonces.delete(record.id);
        record.state = 'revoked';
        record.revokedAt = Date.now();
        this.notifyDispose(record);
        this.triggerDurableRevoke(record.id);
        throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} suspended grace window expired`);
      }
      this.clearSuspendedTimer(record.id);
      record.state = 'active';
      this.slideActivityWindow(record);
    }

    if (claims.runId && claims.runId !== record.runId) {
      throw new CapabilityError('LINEAGE_MISMATCH', `Run ID mismatch: expected ${record.runId}, got ${claims.runId}`);
    }

    if (claims.attemptId && claims.attemptId !== record.attemptId) {
      throw new CapabilityError('LINEAGE_MISMATCH', `Attempt ID mismatch: expected ${record.attemptId}, got ${claims.attemptId}`);
    }

    if (claims.projectId && claims.projectId !== record.projectId) {
      throw new CapabilityError('LINEAGE_MISMATCH', `Project ID mismatch: expected ${record.projectId}, got ${claims.projectId}`);
    }

    if (claims.workspaceId && claims.workspaceId !== record.workspaceId) {
      throw new CapabilityError('LINEAGE_MISMATCH', `Workspace ID mismatch: expected ${record.workspaceId}, got ${claims.workspaceId}`);
    }
    if (claims.tabId && record.tabId && claims.tabId !== record.tabId) {
      const isAllowed = this.delegate?.isTabAllowed ? this.delegate.isTabAllowed(record as any, claims.tabId) : false;
      if (!isAllowed) {
        throw new CapabilityError('TARGET_MISMATCH', `Tab ID mismatch: expected ${record.tabId}, got ${claims.tabId}`);
      }
    }

    if (claims.browserEpoch !== undefined && record.browserEpoch !== undefined && claims.browserEpoch !== record.browserEpoch) {
      throw new CapabilityError('TARGET_MISMATCH', `Browser epoch mismatch: expected ${record.browserEpoch}, got ${claims.browserEpoch}`);
    }

    if (!claims.invocationId || typeof claims.invocationId !== 'string' || claims.invocationId.trim().length === 0) {
      throw new CapabilityError('INVALID_ARGUMENT', 'Authoritative invocationId is required for capability invocation replay protection');
    }

    let nonces = this.invocationNonces.get(record.id);
    if (!nonces) {
      nonces = new Set();
      this.invocationNonces.set(record.id, nonces);
    }
    if (nonces.has(claims.invocationId)) {
      throw new CapabilityError('REPLAY_DENIED', `Duplicate invocation detected: ${claims.invocationId}`);
    }
    if (this.delegate) {
      if (this.delegate.getHostEpoch) {
        const currentHostEpoch = this.delegate.getHostEpoch();
        if (record.hostEpoch !== currentHostEpoch) {
          this.clearSuspendedTimer(record.id);
          this.lastTtlWindowMs.delete(record.id);
          record.state = 'revoked';
          throw new CapabilityError('ATTACHMENT_STALE', `Attachment host epoch ${record.hostEpoch} does not match current host epoch ${currentHostEpoch}`);
        }
      }

      if (this.delegate.getAttemptState) {
        const attemptState = this.delegate.getAttemptState(record.attemptId);
        if (attemptState === undefined || (attemptState !== 'running' && attemptState !== 'prepared' && attemptState !== 'dispatching')) {
          this.clearSuspendedTimer(record.id);
          this.lastTtlWindowMs.delete(record.id);
          record.state = 'revoked';
          throw new CapabilityError('ATTEMPT_NOT_ACTIVE', `Attempt ${record.attemptId} is in terminal or inactive state: ${attemptState ?? 'unknown'}`);
        }
      }

      if (this.delegate.getBackendId) {
        const backendId = this.delegate.getBackendId(record.attemptId);
        if (!backendId || backendId !== record.backendId) {
          throw new CapabilityError('LINEAGE_MISMATCH', `Backend mismatch: expected ${record.backendId}, got ${backendId ?? 'none'}`);
        }
      }

      if (this.delegate.getProcessPid) {
        const expectedPid = this.delegate.getProcessPid(record.runId, record.attemptId);
        if (expectedPid !== undefined) {
          if (claims.ownerPid === undefined || claims.ownerPid !== expectedPid) {
            throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${expectedPid}, got ${claims.ownerPid ?? 'none'}`);
          }
        } else if (record.boundPid !== undefined) {
          if (claims.ownerPid === undefined || claims.ownerPid !== record.boundPid) {
            throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${record.boundPid}, got ${claims.ownerPid ?? 'none'}`);
          }
        }
      } else if (record.boundPid !== undefined) {
        if (claims.ownerPid === undefined || claims.ownerPid !== record.boundPid) {
          throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${record.boundPid}, got ${claims.ownerPid ?? 'none'}`);
        }
      }
    } else if (record.boundPid !== undefined) {
      if (claims.ownerPid === undefined || claims.ownerPid !== record.boundPid) {
        throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${record.boundPid}, got ${claims.ownerPid ?? 'none'}`);
      }
    }
    if (!record.lease) {
      throw new CapabilityError('UNAUTHENTICATED', 'No runtime lease bound to attachment');
    }

    nonces.add(claims.invocationId);
    const effectiveLease = {
      ...record.lease,
      expiresAt: Math.max(record.lease.expiresAt, record.expiresAt),
    };

    let targetTabId = record.tabId || '';
    // Phase 2 (step 4/6): the attachment's binding comes only from its OWN record.
    // Previously `|| this.delegate.getAutomationTabId()` let an attachment with no
    // owned tab latch onto another session's global automation target. Fail closed:
    // a bindingless attachment keeps an empty tabId → TARGET_REQUIRED.
    let docGen = record.documentGeneration || 1;
    if (targetTabId && this.delegate?.getDocumentGeneration) {
      const dynamicGen = this.delegate.getDocumentGeneration(targetTabId);
      if (typeof dynamicGen === 'number' && dynamicGen > 0) {
        docGen = dynamicGen;
      }
    }
    // Terminal-origin attachments stay bound to the project their terminal lives
    // in — enforced by the shared gate before the target snapshot is returned.
    this.assertTerminalOriginScope(record, targetTabId || record.browserTarget?.tabId);
    const effectiveBrowserTarget: BrowserTarget = record.browserTarget ? {
      ...record.browserTarget,
      tabId: targetTabId || record.browserTarget.tabId,
      documentGeneration: docGen,
    } : {
      projectId: record.projectId,
      workspaceId: record.workspaceId,
      runtimeId: record.lease.runtimeId,
      tabId: targetTabId,
      browserEpoch: record.browserEpoch || record.hostEpoch || 1,
      documentGeneration: docGen,
    };
    // No in-place mutation of lease expiry during validateAttachment (preserves immutable revision semantics)

    return {
      attachmentId: record.id,
      runId: record.runId,
      attemptId: record.attemptId,
      projectId: record.projectId,
      workspaceId: record.workspaceId,
      chatId: record.chatId,
      backendId: record.backendId,
      hostEpoch: record.hostEpoch,
      invocationId: claims.invocationId,
      lease: effectiveLease,
      leaseToken: record.leaseToken || '',
      browserTarget: effectiveBrowserTarget,
      grant: record.grant || claims.grant,
      ...(record.originTerminalSessionId ? { originTerminalSessionId: record.originTerminalSessionId } : {}),
      ...(record.shopId !== undefined ? { shopId: record.shopId } : {}),
      ...(record.environment !== undefined ? { environment: record.environment } : {}),
      ...(record.actor !== undefined ? { actor: { ...record.actor } } : {}),
    };
  }
  async updateAttachmentTab(
    attachmentId: string,
    tabId: string,
    documentGeneration?: number,
    casOptions?: { expectedRevision?: string; expectedTabId?: string },
    url?: string
  ): Promise<AuthorityRevisionHandle | null> {
    const record = this.records.get(attachmentId);
    if (!record) {
      console.warn(`[AttachmentRegistry] updateAttachmentTab: no record for attachment ${attachmentId}`);
      return null;
    }
    if (casOptions?.expectedRevision !== undefined) {
      const activeRev = this.activeRevisionByAttachment.get(attachmentId);
      if (activeRev !== casOptions.expectedRevision) {
        console.warn(`[AttachmentRegistry] updateAttachmentTab: CAS revision mismatch for ${attachmentId} (expected ${casOptions.expectedRevision}, active ${activeRev})`);
        return null;
      }
    }
    if (casOptions?.expectedTabId !== undefined && record.tabId !== casOptions.expectedTabId) {
      console.warn(`[AttachmentRegistry] updateAttachmentTab: CAS tabId mismatch for ${attachmentId} (expected ${casOptions.expectedTabId}, bound ${record.tabId})`);
      return null;
    }
    const leaderDrives = Boolean(record.originTerminalSessionId) && this.leaderDrivesTab?.(record.originTerminalSessionId as string, tabId) === true;
    const affiliation = leaderDrives ? undefined : this.resolveTabAffiliation?.(tabId);
    if (affiliation?.projectId && affiliation.projectId !== record.projectId) {
      throw new CapabilityError('PROJECT_MISMATCH', 'Rebinding cannot grant authority over a foreign project', {
        attachmentId,
        tabId,
        tabProjectId: affiliation.projectId,
        attachmentProjectId: record.projectId,
        recovery: 'anti.browser.tabs.list for tabs of this session\'s project, or anti.browser.tabs.create {url} to open the page in an agent tab of this project.',
      });
    }
    if (affiliation?.workspaceId && affiliation.workspaceId !== record.workspaceId) {
      throw new CapabilityError('WORKSPACE_MISMATCH', 'Rebinding cannot grant authority over a foreign workspace', {
        attachmentId,
        tabId,
        tabWorkspaceId: affiliation.workspaceId,
        attachmentWorkspaceId: record.workspaceId,
        recovery: 'anti.browser.tabs.list for tabs of this session\'s workspace, or anti.browser.tabs.create {url} to open the page in an agent tab of this workspace.',
      });
    }
    // Only a move onto a different page is a new binding: a same-page generation
    // refresh settles work admitted before the reservation, so a reserved page's
    // already-bound authority survives its own close long enough to be honest about
    // what it did.
    if (record.tabId !== tabId) {
      this.assertPageAdmitsBinding(tabId, 'rebind the attachment');
    }
    let docGen = documentGeneration;
    if (casOptions) {
      if (typeof docGen !== 'number' || !Number.isFinite(docGen) || docGen < 1) {
        return null;
      }
    } else if (typeof docGen !== 'number' && this.delegate?.getDocumentGeneration) {
      try {
        const liveGen = this.delegate.getDocumentGeneration(tabId);
        if (typeof liveGen === 'number' && liveGen > 0) {
          docGen = liveGen;
        }
      } catch {}
    }
    const resolvedDocGen = typeof docGen === 'number' && Number.isFinite(docGen) && docGen > 0
      ? Math.floor(docGen)
      : record.documentGeneration || record.browserTarget?.documentGeneration || 1;
    const explicitUrl = typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined;
    const sameTab = (record.tabId || record.browserTarget?.tabId) === tabId;
    const liveUrl = explicitUrl ?? this.resolveTabUrl(tabId);
    const resolvedUrl = liveUrl ?? (sameTab ? record.browserTarget?.url : undefined);
    const currentTarget: BrowserTarget = record.browserTarget ? {
      projectId: record.browserTarget.projectId,
      workspaceId: record.browserTarget.workspaceId,
      runtimeId: record.browserTarget.runtimeId,
      tabId,
      browserEpoch: record.browserTarget.browserEpoch,
      documentGeneration: resolvedDocGen,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
    } : {
      projectId: record.projectId,
      workspaceId: record.workspaceId,
      runtimeId: record.lease?.runtimeId || '',
      tabId,
      browserEpoch: record.browserEpoch || record.hostEpoch || 1,
      documentGeneration: resolvedDocGen,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
    };
    const previousTabId = record.tabId;
    // Evaluated before the rotation while the record still names the old tab: a
    // move onto a tab the old binding already manages (a sibling or a tab this
    // session opened) keeps the old tab owned by the session, so only a move
    // away from the managed set releases it.
    let coManaged = false;
    if (previousTabId && previousTabId !== tabId && this.delegate?.isTabAllowed) {
      try {
        coManaged = this.delegate.isTabAllowed(record, tabId) === true;
      } catch {
        coManaged = false;
      }
    }
    try {
      const nextRevision = await this.rotateAuthorityRevision(attachmentId, {
        browserTarget: currentTarget,
        tabId,
        documentGeneration: resolvedDocGen,
        expectedRevision: casOptions?.expectedRevision,
        expectedTabId: casOptions?.expectedTabId,
      });
      // The rotation moved the binding to a different tab: the old bound tab's
      // session slot is no longer held by this attachment. Releasing is
      // bookkeeping only — a failure must never fail the rotation — and the
      // same-tab no-op releases nothing.
      if (previousTabId && previousTabId !== tabId && !coManaged && this.delegate?.releaseSessionTab) {
        try {
          this.delegate.releaseSessionTab(previousTabId, previousTabId);
        } catch (err) {
          console.warn(`[AttachmentRegistry] Failed to release session tab ${previousTabId} after rebind:`, err);
        }
      }
      return nextRevision;
    } catch (err: unknown) {
      if (err instanceof CapabilityError && err.code === 'TRANSACTION_CONFLICT') {
        console.warn(`[AttachmentRegistry] updateAttachmentTab: TRANSACTION_CONFLICT rotating ${attachmentId} to tab ${tabId}`);
        return null;
      }
      throw err;
    }
  }
  getDocumentGeneration(tabId?: string): number | undefined {
    if (this.delegate?.getDocumentGeneration) {
      try {
        const liveGen = this.delegate.getDocumentGeneration(tabId);
        if (typeof liveGen === 'number' && Number.isFinite(liveGen) && liveGen > 0) {
          return Math.floor(liveGen);
        }
      } catch {}
    }
    return undefined;
  }
  getAttachment(attachmentId: string): ExecutionAttachmentRecord | undefined {
    return this.records.get(attachmentId);
  }

  /** Whether a socket or HTTP request presenting this record's secret is admitted now. */
  private admitsConnection(record: ExecutionAttachmentRecord, now: number): boolean {
    const allowedState =
      record.state === 'active' ||
      (record.state === 'suspended' && this.isWithinSuspendedGrace(record.id, now));
    return allowedState && now <= record.expiresAt;
  }

  verifyConnectionToken(token: string): string | null {
    if (!token || typeof token !== 'string') return null;
    const now = Date.now();
    for (const record of this.records.values()) {
      if (this.admitsConnection(record, now) && verifySecret(token, record.secretHash)) {
        return record.id;
      }
    }
    return null;
  }

  /**
   * The verifier of `token` when it is the secret of an attachment this installation minted and no
   * longer admits: retired with a previous runtime, revoked, expired, or past its suspended grace.
   * `null` for a secret still admitted or never minted here. Refusing a lapsed secret is the designed
   * re-pair signal to a client that outlived its authority (a terminal agent surviving an app
   * restart), not a stranger at the door; the bridge uses this to keep the two apart.
   */
  lapsedAttachmentVerifier(token: string): string | null {
    if (!token) return null;
    const verifier = hashSecret(token);
    if (this.retiredSecretVerifiers.has(verifier)) return verifier;
    const now = Date.now();
    for (const record of this.records.values()) {
      if (record.secretHash === verifier) return this.admitsConnection(record, now) ? null : verifier;
    }
    return null;
  }

  verifyAttachmentSecret(attachmentId: string, secret: string): boolean {
    if (!attachmentId || typeof attachmentId !== 'string' || !secret || typeof secret !== 'string') return false;
    const now = Date.now();
    const record = this.records.get(attachmentId);
    if (!record || now > record.expiresAt) return false;
    const allowedState =
      record.state === 'active' ||
      (record.state === 'suspended' && this.isWithinSuspendedGrace(record.id, now));
    if (!allowedState) return false;
    return verifySecret(secret, record.secretHash);
  }
  async renewAttachment(
    attachmentId: string,
    secret: string,
    options?: { extensionMs?: number; ownerPid?: number; connectionId?: string }
  ): Promise<{ expiresAt: number; authorityRevision?: AuthorityRevisionHandle }> {
    return await this.runWithMutationLock(async () => {
      if (this.isQuarantined) {
        throw new CapabilityError('DURABILITY_FAILED', 'Attachment registry is in quarantined failure state');
      }
      if (!attachmentId || typeof attachmentId !== 'string' || !secret || typeof secret !== 'string') {
        throw new CapabilityError('ATTACHMENT_INVALID', 'Valid attachmentId and secret are required for renewal');
      }
      const record = this.records.get(attachmentId);
      if (!record) {
        throw new CapabilityError('ATTACHMENT_INVALID', `No attachment found for id: ${attachmentId}`);
      }
      if (!verifySecret(secret, record.secretHash)) {
        throw new CapabilityError('ATTACHMENT_INVALID', 'Attachment secret verification failed');
      }
      if (Date.now() > record.expiresAt) {
        this.clearSuspendedTimer(attachmentId);
        this.inFlightRpcCounts.delete(attachmentId);
        this.lastTtlWindowMs.delete(attachmentId);
        record.state = 'expired';
        this.lastRpcActivityMs.delete(attachmentId);
        throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} has expired`);
      }
      if (record.state === 'suspended') {
        if (!this.isWithinSuspendedGrace(attachmentId)) {
          await this.revokeAttachmentUnlocked(attachmentId);
          throw new CapabilityError('ATTACHMENT_STALE', `Attachment ${record.id} suspended grace window expired`);
        }
        this.clearSuspendedTimer(attachmentId);
        record.state = 'active';
      } else {
        this.clearSuspendedTimer(attachmentId);
      }
      if (record.state !== 'active') {
        throw new CapabilityError(
          'ATTACHMENT_STALE',
          `Attachment ${record.id} is not renewable in state ${record.state}`
        );
      }

      if (this.delegate) {
        if (this.delegate.getHostEpoch) {
          const currentHostEpoch = this.delegate.getHostEpoch();
          if (record.hostEpoch !== currentHostEpoch) {
            await this.revokeAttachmentUnlocked(record.id);
            throw new CapabilityError('ATTACHMENT_STALE', `Attachment host epoch ${record.hostEpoch} does not match current host epoch ${currentHostEpoch}`);
          }
        }
        if (this.delegate.getAttemptState) {
          const attemptState = this.delegate.getAttemptState(record.attemptId);
          // `undefined` means "this registry does not track that attempt", not "that attempt is
          // dead". Pairing-exchange attachments are minted straight into the registry with a fresh
          // run/attempt pair that RunService never registers (bridge-server startSession), so an
          // unknown attempt is the NORMAL answer for them -- validateLiveExecution already reads it
          // that way (`if (state && ...)` above). Revoking on it here made every pair-minted
          // attachment a one-shot handle that the first heartbeat renewal killed, which surfaced
          // mid-session as `AUTHENTICATION_DENIED: Attachment <id> has been revoked` and forced a
          // fresh pairing exchange on nearly every tool call.
          if (attemptState !== undefined && attemptState !== 'running' && attemptState !== 'prepared' && attemptState !== 'dispatching') {
            await this.revokeAttachmentUnlocked(record.id);
            throw new CapabilityError('ATTEMPT_NOT_ACTIVE', `Attempt ${record.attemptId} is in terminal or inactive state: ${attemptState}`);
          }
        }
        if (this.delegate.getBackendId) {
          const backendId = this.delegate.getBackendId(record.attemptId);
          // `undefined` here means the same thing it means one block above: this
          // registry does not track that attempt. Pairing-exchange attachments are
          // minted straight into the registry with a run/attempt pair RunService
          // never registers, so reading `undefined` as a lineage violation made
          // renewSession fail for every one of them — which is the client's only
          // liveness proof for reusing a live attachment, so each recovery spent a
          // fresh pairing code. A backend that is *reported* and differs still fails.
          if (backendId !== undefined && backendId !== record.backendId) {
            throw new CapabilityError('LINEAGE_MISMATCH', `Backend mismatch: expected ${record.backendId}, got ${backendId ?? 'none'}`);
          }
        }
        if (this.delegate.getProcessPid) {
          const expectedPid = this.delegate.getProcessPid(record.runId, record.attemptId);
          if (expectedPid !== undefined) {
            if (options?.ownerPid === undefined || options.ownerPid !== expectedPid) {
              throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${expectedPid}, got ${options?.ownerPid ?? 'none'}`);
            }
          } else if (record.boundPid !== undefined) {
            if (options?.ownerPid === undefined || options.ownerPid !== record.boundPid) {
              throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${record.boundPid}, got ${options?.ownerPid ?? 'none'}`);
            }
          }
        } else if (record.boundPid !== undefined) {
          if (options?.ownerPid === undefined || options.ownerPid !== record.boundPid) {
            throw new CapabilityError('PROCESS_MISMATCH', `Process PID mismatch: expected ${record.boundPid}, got ${options?.ownerPid ?? 'none'}`);
          }
        }
      }

      const now = Date.now();
      const extensionMs = options?.extensionMs ?? 3_600_000;
      // A renewal restarts the window rather than extending the previous deadline: the
      // expiry is always `now + extensionMs`, so a heartbeat can never stack extensions
      // into an unbounded TTL. The embedded lease mirrors the same deadline so the
      // LEASE_EXPIRED gate in validateLiveExecution tracks the attachment's real lifetime.
      const newExpiresAt = now + extensionMs;
      const updatedLease = record.lease ? { ...record.lease, expiresAt: newExpiresAt } : record.lease;
      const candidateRecord: ExecutionAttachmentRecord = {
        ...record,
        expiresAt: newExpiresAt,
        lease: updatedLease,
        boundPid: options?.ownerPid ?? record.boundPid,
        connectionId: options?.connectionId ?? record.connectionId,
      };

      const existingRevisions = Array.from(this.revisions.values()).filter((r) => r.attachmentId === attachmentId);
      // A heartbeat renewal only slides the lease window. Persisting that on every tick costs one
      // durable append per second per session, re-serializing every revision each time and driving
      // the 500-frame compaction threshold — measured on a live bridge as a 2.3s first append and
      // 200-2500ms stalls on concurrent dispatch, scaling with heartbeat frequency. Renewals are
      // therefore written through on a throttle: once the last durable frame is
      // RENEWAL_PERSIST_THRESHOLD_MS old, and immediately whenever `boundPid` changes (an
      // authority-affecting binding). Elapsed wall-clock is the criterion because the live
      // record's deadline slides on every renewal — the registry does not retain the last
      // persisted frame's expiry, so time since the last write is tracked directly. The
      // invariant this preserves: after a restart, initialize() replays the last persisted frame,
      // so a reloaded record's expiresAt lags the live in-memory value by at most the threshold —
      // a still-live owner's next heartbeat renews from that floor instead of hitting
      // ATTACHMENT_STALE, while a dead process's extension is moot either way.
      const lastPersistedAt = this.lastPersistedAtMs.get(attachmentId);
      if (
        candidateRecord.boundPid !== record.boundPid ||
        candidateRecord.connectionId !== record.connectionId ||
        lastPersistedAt === undefined ||
        now - lastPersistedAt >= RENEWAL_PERSIST_THRESHOLD_MS
      ) {
        await this.appendPersistenceFrameUnlocked(candidateRecord, existingRevisions);
      }
      this.records.set(attachmentId, candidateRecord);
      this.lastTtlWindowMs.set(attachmentId, Math.max(1, extensionMs));
      if (options?.connectionId) {
        // Every renewal from a connection counts it among this record's live owners;
        // `revokeForConnection` removes it when the socket closes. A renewal without a
        // connection id changes nothing here — whoever renewed last keeps the release
        // reachable, and a connection-less path never steals another owner's binding.
        let conns = this.connectionIndex.get(attachmentId);
        if (!conns) {
          conns = new Set<string>();
          this.connectionIndex.set(attachmentId, conns);
        }
        conns.add(options.connectionId);
      }
      await this.maybeAutoCompactUnlocked();
      // The renewal is the holder's one authenticated read of its own attachment, so it also
      // reports the revision currently active for it: a rotation whose reply never reached the
      // holder (a lost socket, or a second process sharing the attachment) otherwise leaves it
      // resending a revision this registry refuses REVISION_STALE on every call.
      return { expiresAt: candidateRecord.expiresAt, authorityRevision: this.activeRevisionByAttachment.get(attachmentId) };
    });
  }

  private async revokeAttachmentUnlocked(attachmentId: string, options: { notify?: boolean } = {}): Promise<void> {
    this.clearSuspendedTimer(attachmentId);
    this.inFlightRpcCounts.delete(attachmentId);
    this.lastRpcActivityMs.delete(attachmentId);
    this.lastTtlWindowMs.delete(attachmentId);
    this.invocationNonces.delete(attachmentId);
    const record = this.records.get(attachmentId);
    if (record) {
      // A terminal record renews nothing, so its renewing connections stop counting it:
      // otherwise a socket that outlives the revocation would hold a dead claim here.
      this.connectionIndex.delete(attachmentId);
      const candidateRecord: ExecutionAttachmentRecord = {
        ...record,
        state: 'revoked',
        revokedAt: record.revokedAt ?? Date.now(),
      };
      const existingRevisions = Array.from(this.revisions.values()).filter((r) => r.attachmentId === attachmentId);
      await this.appendPersistenceFrameUnlocked(candidateRecord, existingRevisions);
      this.records.set(attachmentId, candidateRecord);
      if (options.notify !== false) this.notifyDispose(candidateRecord);
      await this.maybeAutoCompactUnlocked();
    }
  }

  registerConnection(attachmentId: string, connectionId: string): void {
    if (!attachmentId || !connectionId || typeof connectionId !== 'string') return;
    const record = this.records.get(attachmentId);
    if (!record || record.state !== 'active') return;
    let conns = this.connectionIndex.get(attachmentId);
    if (!conns) {
      conns = new Set<string>();
      this.connectionIndex.set(attachmentId, conns);
    }
    conns.add(connectionId);
  }

  /**
   * Releases every active binding whose only renewing connections are gone.
   *
   * The pid half of "is the owner gone" cannot answer for a client whose renewals
   * carried no `boundPid`: `revokeGoneOwnerAttachments` must retain that record and its
   * page counts as live use forever (the defect this fixes). The connection is the
   * second liveness proof — the caller reports which transport closed, every record
   * that connection renewed drops its id, and a record left with no live renewing
   * connection is released. A record another live connection still renews is NOT
   * revoked: its set stays non-empty until the last one is gone.
   *
   * Revocation is the same durable mutation as `revokeForAttempt`, so the record, its
   * persisted frame and the ownership-disposal hook stay consistent with any other end
   * of session.
   */
  async revokeForConnection(connectionId: string): Promise<void> {
    await this.runWithMutationLock(async () => {
      if (!connectionId || typeof connectionId !== 'string') return;
      const releasable: string[] = [];
      const now = Date.now();
      for (const [attachmentId, conns] of this.connectionIndex) {
        // A record this connection never renewed stays untouched: only a record it
        // renewed can be released by its close, and only when it was the last renewing
        // connection standing.
        if (!conns.delete(connectionId)) continue;
        if (conns.size === 0) {
          this.connectionIndex.delete(attachmentId);
          const record = this.records.get(attachmentId);
          if (record && record.state === 'active') {
            const hasInFlight = (this.inFlightRpcCounts.get(attachmentId) ?? 0) > 0;
            if (this.suspendedGraceMs <= 0 && !hasInFlight) {
              releasable.push(attachmentId);
            } else {
              record.state = 'suspended';
              this.scheduleSuspendedRevoke(attachmentId, now);
            }
          }
        }
      }
      for (const attachmentId of releasable) {
        await this.revokeAttachmentUnlocked(attachmentId);
      }
    });
  }

  async revokeAttachment(attachmentId: string): Promise<void> {
    await this.runWithMutationLock(async () => {
      await this.revokeAttachmentUnlocked(attachmentId);
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const [attachmentId, timer] of this.suspendedTimers) {
      clearTimeout(timer);
      const record = this.records.get(attachmentId);
      if (record && record.state === 'suspended') {
        record.state = 'revoked';
        record.revokedAt = Date.now();
        this.notifyDispose(record);
      }
    }
    this.suspendedTimers.clear();
    this.suspendedAtMs.clear();
    this.inFlightRpcCounts.clear();
    this.lastTtlWindowMs.clear();
    this.lastRpcActivityMs.clear();
  }

  /**
   * Injects the close-admission seam (see {@link PageCloseAdmission}). Optional: with
   * nothing injected every binding path keeps its previous behaviour.
   */
  setCloseAdmission(admission?: PageCloseAdmission): void {
    this.closeAdmission = admission;
  }

  /**
   * Bind the terminal project-scope resolver after construction: RunService builds
   * this registry inside its own constructor, before the runtime's resolver exists,
   * so the seam arrives here instead of through AttachmentValidatorDelegate.
   */
  setTerminalProjectScopeResolver(resolver?: TerminalProjectScopeResolver): void {
    this.resolveTerminalProjectScope = resolver;
  }

  /**
   * Bind the measured tab-affiliation resolver (same probe the browser port uses for
   * routed tab creation). Terminal-origin attachments consult it per validate so a
   * bound tab in a foreign window refuses instead of silently retaining authority.
   */
  setTabAffiliationResolver(
    resolver?: (tabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined
  ): void {
    this.resolveTabAffiliation = resolver;
  }

  /** Bind the Leader tab-authority probe; see `createLeaderTabAuthority`. */
  setLeaderTabAuthority(probe?: (terminalSessionId: string, tabId: string) => boolean): void {
    this.leaderDrivesTab = probe;
  }

  /**
   * Bind the live tab URL resolver so attachments always capture and refresh
   * `browserTarget.url` when bound, rebound, opened, or resynced.
   */
  setTabUrlResolver(resolver?: (tabId: string) => string | undefined): void {
    this.tabUrlResolver = typeof resolver === 'function' ? resolver : undefined;
  }

  hasTabUrlResolver(): boolean {
    return Boolean(this.tabUrlResolver || this.delegate?.getTabUrl);
  }

  getTabUrl(tabId?: string): string | undefined {
    return this.resolveTabUrl(tabId);
  }

  private resolveTabUrl(tabId?: string): string | undefined {
    if (!tabId) return undefined;
    try {
      const resolved = this.tabUrlResolver?.(tabId);
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        return resolved.trim();
      }
    } catch {}
    try {
      const delegated = this.delegate?.getTabUrl?.(tabId);
      if (typeof delegated === 'string' && delegated.trim().length > 0) {
        return delegated.trim();
      }
    } catch {}
    return undefined;
  }

  /**
   * Refuse a binding while the application admits no new work, or whose target page has
   * its close reserved.
   *
   * `operation` names the refused intent so the caller can act on it. The application
   * gate comes first because it is the broader one: during a quit attempt the services a
   * new binding would rely on are on their way out, whatever page it names — including a
   * bindless mint. The refusal is the existing `RUNTIME_DRAINING` failure and it is not
   * silent: nothing is bound and the caller retries once the quit finishes or is refused.
   *
   * The per-page refusal stays the existing `TARGET_STALE` failure — the page is leaving
   * — and it is final: no silent redirect to another tab, no retry that would turn into a
   * success on a page about to be destroyed. A reservation source that cannot be read is
   * not permission to bind either: the page may be mid-unload, so the same refusal carries
   * the read failure as its reason.
   */
  private assertPageAdmitsBinding(tabId: string | undefined, operation: string): void {
    const admission = this.closeAdmission;
    if (!admission) return;
    let applicationReserved: boolean;
    try {
      applicationReserved = Boolean(admission.isApplicationAdmissionReserved());
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new CapabilityError(
        'RUNTIME_DRAINING',
        `Cannot ${operation}: the application admission state could not be read (${cause}); no new work is admitted while it is unknown. Retry shortly.`,
        { tabId, applicationAdmissionUnreadable: true }
      );
    }
    if (applicationReserved) {
      throw new CapabilityError(
        'RUNTIME_DRAINING',
        `Cannot ${operation}: the application is quitting and admits no new work. Nothing was bound; retry once the quit finishes or is refused.`,
        { tabId, applicationQuitting: true }
      );
    }
    if (!tabId) return;
    let reserved: boolean;
    try {
      reserved = Boolean(admission.isPageReserved(tabId));
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new CapabilityError(
        'TARGET_STALE',
        `Cannot ${operation}: the close reservation for tab '${tabId}' could not be read (${cause}). Retry, or rebind to a live tab.`,
        { tabId, closeReservationUnreadable: true, recovery: 'Retry shortly, or anti.browser.tabs.list and anti.browser.rebind_target {tabId} to a live tab.' }
      );
    }
    if (!reserved) return;
    throw new CapabilityError(
      'TARGET_STALE',
      `Cannot ${operation}: tab '${tabId}' is reserved for close and admits no new binding. Nothing was bound; rebind to a live tab once the close is done.`,
      { tabId, reservedForClose: true, recovery: 'anti.browser.tabs.list, then anti.browser.rebind_target {tabId} to a live tab once the close is done.' }
    );
  }

  private notifyDispose(record: ExecutionAttachmentRecord): void {
    // Session-end quota release: the bound tab's session pool is freed here.
    // Releasing is bookkeeping only and must never break the mutation path
    // that fired it.
    const sessionId = record?.tabId || record?.browserTarget?.tabId;
    if (sessionId && !this.hasLiveSessionPeer(record, sessionId)) {
      if (this.delegate?.releaseSessionTabPool) {
        try {
          this.delegate.releaseSessionTabPool(sessionId);
        } catch (err) {
          console.warn(`[AttachmentRegistry] Failed to release session tab pool ${sessionId} on dispose:`, err);
        }
      }
      if (this.delegate?.reapIdleBlankTabIfOrphan) {
        try {
          this.delegate.reapIdleBlankTabIfOrphan(sessionId);
        } catch (err) {
          console.warn(`[AttachmentRegistry] Failed to reap orphan blank tab ${sessionId} on dispose:`, err);
        }
      }
    }
    for (const listener of [...this.attachmentDisposedListeners]) {
      try {
        listener(record);
      } catch {}
    }
  }

  /**
   * Whether another attachment still holds the session this record belonged to.
   *
   * A tab pool belongs to the session (the terminal and the tab it is bound to), not to one
   * attachment: a short-lived attachment minted from the same terminal (every launcher script
   * run mints one onto the terminal's tab) ends while the long-lived one keeps working in that
   * pool. Freeing the pool then strips the live session of the tabs it opened and of the
   * failover that names a live tab after one of them closes, and its next rebind to a tab it
   * owned is refused as foreign. Peers are matched on the bound tab or on the terminal the
   * attachment was minted from; only the last one to end frees the pool.
   */
  private hasLiveSessionPeer(record: ExecutionAttachmentRecord, tabId: string): boolean {
    const now = Date.now();
    for (const other of this.records.values()) {
      if (other.id === record.id) continue;
      if (other.state !== 'active' && other.state !== 'suspended') continue;
      if (typeof other.expiresAt === 'number' && other.expiresAt <= now) continue;
      if ((other.tabId || other.browserTarget?.tabId) === tabId) return true;
      if (record.originTerminalSessionId && other.originTerminalSessionId === record.originTerminalSessionId) return true;
    }
    return false;
  }

  async revokeForAttempt(attemptId: string): Promise<void> {
    await this.runWithMutationLock(async () => {
      const ids = this.attemptIndex.get(attemptId);
      if (ids) {
        for (const id of ids) {
          await this.revokeAttachmentUnlocked(id);
        }
      }
    });
  }

  /**
   * Release every active binding whose owner provably cannot come back, so a page it
   * holds does not stay busy forever (the fail-closed close gate reads liveness from
   * this registry; see `close-live-use`).
   *
   * Two facts prove an owner is gone, and only these two:
   *
   * - the lease deadline passed. `renewAttachment` refuses a renewal past
   *   `expiresAt` and `validateLiveExecution` refuses dispatch, so the record is already
   *   dead — this marks it expired and runs the same disposal a lazy read would.
   * - `boundPid` is set and the injected liveness predicate reports it dead. Every
   *   dispatch path refuses a `boundPid` mismatch, so no process can use this binding
   *   again: the authority is unreachable and releasing it destroys no work. A missing
   *   predicate or an unset `boundPid` never releases anything, and a live or
   *   unreadable pid is treated as alive — the direction that keeps a real session's
   *   binding intact.
   *
   * Revocation is the same durable mutation as `revokeForAttempt`, so the record, its
   * persisted frame and the ownership-disposal hook stay consistent with any other end
   * of session.
   */
  async revokeGoneOwnerAttachments(): Promise<{ revoked: string[]; expired: string[]; retained: number }> {
    return await this.runWithMutationLock(async () => {
      const revoked: string[] = [];
      const expired: string[] = [];
      let retained = 0;
      const now = Date.now();
      for (const record of [...this.records.values()]) {
        if (record.state !== 'active' && record.state !== 'suspended') continue;
        if (typeof record.expiresAt === 'number' && record.expiresAt <= now) {
          this.clearSuspendedTimer(record.id);
          this.inFlightRpcCounts.delete(record.id);
          this.lastTtlWindowMs.delete(record.id);
          this.invocationNonces.delete(record.id);
          const candidateRecord: ExecutionAttachmentRecord = { ...record, state: 'expired' };
          const existingRevisions = Array.from(this.revisions.values()).filter((r) => r.attachmentId === record.id);
          await this.appendPersistenceFrameUnlocked(candidateRecord, existingRevisions);
          this.records.set(record.id, candidateRecord);
          // Same cleanup as revocation: an expired record renews nothing, so no
          // connection keeps a claim on it for `revokeForConnection` to release later.
          this.connectionIndex.delete(record.id);
          this.notifyDispose(candidateRecord);
          expired.push(record.id);
          await this.maybeAutoCompactUnlocked();
          continue;
        }
        const inFlightCount = this.inFlightRpcCounts.get(record.id) ?? 0;
        if (inFlightCount > 0) {
          retained++;
          continue;
        }
        const ownerPid = resolveAttachmentOwnerPid(record);
        const isAlive = this.delegate?.isOwnerProcessAlive;
        if (ownerPid === undefined || !isAlive) {
          retained++;
          continue;
        }
        let alive: boolean;
        try {
          // A liveness read that fails is not evidence of death: keep the binding.
          alive = isAlive(ownerPid) !== false;
        } catch {
          alive = true;
        }
        if (alive) {
          retained++;
          continue;
        }
        await this.revokeAttachmentUnlocked(record.id);
        revoked.push(record.id);
        const revokedRecord = this.records.get(record.id) ?? record;
        const onOwnerGone = this.ownerGoneRevokedListener ?? this.delegate?.onOwnerGoneRevoked;
        try {
          onOwnerGone?.(revokedRecord);
        } catch {}
      }
      return { revoked, expired, retained };
    });
  }

  /**
   * Release every active binding minted from a terminal that no longer exists.
   *
   * `boundPid` and the lease deadline cannot answer for an agent whose terminal was closed:
   * the MCP proxy holding the binding can outlive its shell for seconds, may be shared, and
   * the socket-close release waits out `suspendedGraceMs`, so the binding keeps a page busy
   * exactly when the project window closes itself because its terminals stopped. The
   * terminal the session was minted from (`originTerminalSessionId`, stamped from the
   * measured terminal scope) is the second proof of a gone owner.
   *
   * Ownership is the exact id: a record without an origin terminal, or whose terminal the
   * predicate does not report gone, is never touched, and a predicate that throws keeps the
   * binding — the direction that leaves a live session intact. Revocation is the same
   * durable mutation as `revokeForAttempt`.
   */
  async revokeGoneOriginTerminalAttachments(
    isTerminalGone: (terminalSessionId: string) => boolean
  ): Promise<{ revoked: string[]; retained: number }> {
    return await this.runWithMutationLock(async () => {
      const revoked: string[] = [];
      let retained = 0;
      for (const record of [...this.records.values()]) {
        if (record.state !== 'active' && record.state !== 'suspended') continue;
        const origin = record.originTerminalSessionId;
        if (typeof origin !== 'string' || origin.length === 0) continue;
        let gone: boolean;
        try {
          gone = isTerminalGone(origin) === true;
        } catch {
          gone = false;
        }
        if (!gone) {
          retained++;
          continue;
        }
        await this.revokeAttachmentUnlocked(record.id);
        revoked.push(record.id);
      }
      return { revoked, retained };
    });
  }
  /**
   * Release every MCP attachment that is provably idle, so a session that ran nothing for
   * `idleMs` stops holding a clean quit. Only AntiFan's own record is released: no process is
   * signalled and no tab is closed (the dispose hook, which frees tab pools and reaps blank
   * tabs, is deliberately not fired). An attachment is retained, never released, when it has a
   * call in flight, any activity inside the window, or activity that cannot be read.
   */
  async revokeIdleMcpAttachments(options: {
    idleMs: number;
    activityOf: (attachmentId: string) => IdleAttachmentActivity;
    now?: number;
  }): Promise<IdleAttachmentSweep> {
    return await this.runWithMutationLock(async () => {
      const released: IdleAttachmentRelease[] = [];
      const retained: IdleAttachmentRetention[] = [];
      const now = options.now ?? Date.now();
      for (const record of [...this.records.values()]) {
        if (record.state !== 'active') continue;
        if (typeof record.expiresAt === 'number' && record.expiresAt <= now) continue;
        if (!IDLE_RELEASABLE_BACKEND_IDS.includes(record.backendId)) continue;
        const tabId = record.browserTarget?.tabId ?? record.tabId;
        const identity = {
          attachmentId: record.id,
          ...(tabId ? { tabId } : {}),
          ...(typeof record.boundPid === 'number' ? { ownerPid: record.boundPid } : {}),
        };
        let activity: IdleAttachmentActivity;
        try {
          activity = options.activityOf(record.id);
        } catch {
          retained.push({ ...identity, reason: 'activity-unreadable', idleForMs: 0 });
          continue;
        }
        const lastActivityAt = this.latestAttachmentActivityMs(record, activity.lastActivityAt);
        if (!Number.isFinite(lastActivityAt)) {
          retained.push({ ...identity, reason: 'activity-unreadable', idleForMs: 0 });
          continue;
        }
        const idleForMs = Math.max(0, now - lastActivityAt);
        if (activity.inFlight > 0 || (this.inFlightRpcCounts.get(record.id) ?? 0) > 0) {
          retained.push({ ...identity, reason: 'in-flight', idleForMs });
          continue;
        }
        if (idleForMs < options.idleMs) {
          retained.push({ ...identity, reason: 'recent-activity', idleForMs });
          continue;
        }
        await this.revokeAttachmentUnlocked(record.id, { notify: false });
        released.push({ ...identity, backendId: record.backendId, idleForMs, thresholdMs: options.idleMs });
      }
      return { released, retained };
    });
  }

  /** Newest of issue time, authority revision time, ledger activity and dispatch stamp. */
  private latestAttachmentActivityMs(record: ExecutionAttachmentRecord, ledgerLastAt: number | null): number {
    let latest = Number.isFinite(record.issuedAt) ? record.issuedAt : Number.NEGATIVE_INFINITY;
    const handles = [record.authorityRevision, this.activeRevisionByAttachment.get(record.id)];
    for (const handle of handles) {
      const issuedAt = handle ? this.revisions.get(handle)?.issuedAt : undefined;
      if (typeof issuedAt === 'number' && Number.isFinite(issuedAt) && issuedAt > latest) latest = issuedAt;
    }
    const dispatchAt = this.lastRpcActivityMs.get(record.id);
    if (typeof dispatchAt === 'number' && Number.isFinite(dispatchAt) && dispatchAt > latest) latest = dispatchAt;
    if (typeof ledgerLastAt === 'number' && Number.isFinite(ledgerLastAt) && ledgerLastAt > latest) latest = ledgerLastAt;
    return Number.isFinite(latest) ? latest : Number.NaN;
  }

  getRecord(attachmentId: string): ExecutionAttachmentRecord | undefined {
    const record = this.records.get(attachmentId);
    return record ? { ...record } : undefined;
  }
  getActiveRecordIds(): Set<string> {
    const ids = new Set<string>();
    const now = Date.now();
    const MAX_EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;
    for (const record of this.records.values()) {
      if (record.state === 'active' || record.state === 'suspended' || (record.expiresAt && now <= record.expiresAt + MAX_EXPIRED_RETENTION_MS)) {
        ids.add(record.id);
      }
    }
    return ids;
  }
}
