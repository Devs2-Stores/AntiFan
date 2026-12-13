import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CapabilityError,
  ClientInvocationIntent,
  InvocationDispatchStage,
  MainResolvedAuthority,
  type McpAuditEvent,
  canonicalDigest,
  makeControlPlaneId,
} from '../../shared/control-plane-contracts';
import {
  appendMcpAuditEvent,
  enqueueMcpAuditEvent,
  flushMcpAuditEvents,
  pruneMcpAudit,
  resolveMcpAuditRetentionDays,
} from './audit-sink';
import {
  DEFAULT_MAX_INVOCATION_FRAME_BYTES,
  computeFrameChecksum,
  computePersistedFrameChecksum,
  splitFrameLines,
} from './invocation-frame-checksum';
// The persisted-format contract (hash, byte ceiling, line boundary) lives in the seam module
// so the read-only accounting reader can share it without linking this class. The ceiling is
// re-exported from its historical path on purpose: two scripts destructure it from the
// COMPILED ledger (scripts/certify-core-freeze.cjs:60, scripts/smoke-real-soak.cjs:25), and
// the constructor also uses it as the `maxFrameBytes` default — a pure `export ... from`
// binds the name for consumers but not for this module's own body.
export { DEFAULT_MAX_INVOCATION_FRAME_BYTES };


export type InvocationState = 'claiming' | 'in_progress' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export { InvocationDispatchStage };

export interface InvocationRecord {
  formatVersion: number;
  id: string; // invocationId
  attachmentId: string;
  requestId: string;
  idempotencyKey: string;
  name: string;
  paramDigest: string;
  policyDigest: string;
  policyVersion: number;
  recordedVisibility: string;
  state: InvocationState;
  dispatchStage?: InvocationDispatchStage;
  authoritySnapshot: MainResolvedAuthority;
  result?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  evidence?: Record<string, unknown>;
  replacementAuthorityRevision?: string;
  artifactIds?: string[];
  createdAt: number;
  settledAt?: number;
  checksum?: string;
}

export interface InvocationClaimResult {
  kind: 'owner' | 'join' | 'replay';
  invocationId: string;
  record?: InvocationRecord;
  promise?: Promise<InvocationRecord>;
}

export interface InvocationLedgerOptions {
  dataRoot: string;
  maxHotRecordsPerPartition?: number;
  maxFrameBytes?: number;
  auditRetentionDays?: number;
}
export interface InvocationLedgerStats {
  partitionCount: number;
  hotRecordCount: number;
  inFlightCount: number;
  queuedIoCount: number;
  frameCount: number;
  persistedBytes: number;
  quarantinedPartitionCount: number;
  poisonedPartitionCount: number;
}


export interface ClaimOwnerOptions {
  /**
   * Precomputed canonical digest of `intent.params`, avoiding redundant SHA-256 work
   * when the caller already computed it for `observe()`.
   */
  precomputedDigest?: string;
  /**
   * Read-fast-path: keep `pre_dispatch` and `dispatch_started` transitions in memory
   * (0 intermediate disk appends) and persist a single terminal settlement frame on `settle()`.
   * MUST only be enabled for pure read capabilities (`effect === 'read' && risk === 'read'`).
   * Mutating/write/eval capabilities MUST retain full 3-frame WAL durability.
   */
  deferPersistenceUntilSettle?: boolean;
}

interface InFlightClaim {
  record: InvocationRecord;
  resolve: (record: InvocationRecord) => void;
  reject: (err: unknown) => void;
  promise: Promise<InvocationRecord>;
  deferPersistenceUntilSettle?: boolean;
}

/** Outcome of terminalizing this run's in-flight invocations at shutdown. */
export interface InvocationLedgerShutdownSettlement {
  /** In-flight invocations found when shutdown began. */
  pending: number;
  /** Frames this process durably terminalized as `interrupted`. */
  settled: number;
  /** Frames already terminal, or no longer present. */
  skipped: number;
  /** Frames whose partition refused the write (poisoned or quarantined). */
  failed: number;
}

/** How long a quarantined partition is kept for forensics before startup deletes it. */
const QUARANTINE_RETENTION_MS = 14 * 24 * 3600_000;

export class InvocationLedger {
  private readonly partitionsDir: string;
  private readonly maxHotRecords: number;
  private readonly maxFrameBytes: number;
  private readonly auditRetentionDays: number;
  // attachmentId -> Map(idempotencyKey, InvocationRecord)
  private readonly hotPartitions = new Map<string, Map<string, InvocationRecord>>();
  // invocationId -> InFlightClaim
  private readonly inFlight = new Map<string, InFlightClaim>();
  // invocationId -> attachmentId
  private readonly invocationToAttachment = new Map<string, string>();
  private readonly quarantinedPartitions = new Set<string>();
  private readonly poisonedPartitions = new Set<string>();
  private readonly ioQueues = new Map<string, Promise<void>>();
  private readonly uncompactedFrameCounts = new Map<string, number>();
  private readonly persistedFrameCounts = new Map<string, number>();
  // Directories already known to exist, so the hot append path skips the
  // synchronous fs.existsSync+mkdirSync on every frame write.
  private readonly preparedDirs = new Set<string>();


  constructor(private readonly options: InvocationLedgerOptions) {
    this.partitionsDir = path.join(options.dataRoot, 'invocations');
    this.maxHotRecords = options.maxHotRecordsPerPartition ?? 200;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_INVOCATION_FRAME_BYTES;
    this.auditRetentionDays = resolveMcpAuditRetentionDays(options.auditRetentionDays);
  }

  /**
   * Replay every partition on disk. With `activeAttachmentIds`, partitions of attachments that
   * no longer exist are deleted first, so their frames are never read into memory only to be
   * dropped a moment later; quarantined partitions past the retention window go with them.
   */
  public async initialize(activeAttachmentIds?: Set<string>): Promise<void> {
    try {
      pruneMcpAudit(this.options.dataRoot, this.auditRetentionDays);
    } catch {}
    if (!fs.existsSync(this.partitionsDir)) {
      fs.mkdirSync(this.partitionsDir, { recursive: true });
      return;
    }
    if (activeAttachmentIds) {
      try {
        await this.pruneDeadPartitions(activeAttachmentIds);
      } catch {}
      try {
        await this.pruneExpiredQuarantine();
      } catch {}
    }
    const files = fs.readdirSync(this.partitionsDir).filter((f) => f.endsWith('.jsonl'));
    let fileIdx = 0;
    for (const file of files) {
      const attachmentId = path.basename(file, '.jsonl');
      await this.replayPartition(attachmentId);
      if (++fileIdx % 25 === 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(resolve);
        await promise;
      }
    }
  }

  /**
   * A partition that fails replay is renamed to `<partition>.jsonl.quarantine-<epoch ms>` and kept
   * for forensics, but nothing ever removed it: one such file held 33.7 MB. The age is read from
   * the stamp the ledger wrote into the name (an mtime moves when the file is copied or touched);
   * a name whose stamp cannot be parsed is left alone.
   */
  public async pruneExpiredQuarantine(maxAgeMs: number = QUARANTINE_RETENTION_MS): Promise<number> {
    if (!fs.existsSync(this.partitionsDir)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const file of fs.readdirSync(this.partitionsDir)) {
      const stamp = /\.jsonl\.quarantine-(\d{10,})$/.exec(file);
      if (!stamp || Number(stamp[1]) >= cutoff) continue;
      try {
        await fs.promises.unlink(path.join(this.partitionsDir, file));
        removed++;
      } catch {}
    }
    return removed;
  }

  public async pruneDeadPartitions(activeAttachmentIds: Set<string>): Promise<number> {
    if (!fs.existsSync(this.partitionsDir)) return 0;
    let pruned = 0;
    const files = fs.readdirSync(this.partitionsDir).filter((f) => f.endsWith('.jsonl'));
    for (const file of files) {
      const attachmentId = path.basename(file, '.jsonl');
      if (!activeAttachmentIds.has(attachmentId)) {
        try {
          const filePath = this.getPartitionPath(attachmentId);
          await fs.promises.unlink(filePath);
          this.hotPartitions.delete(attachmentId);
          this.uncompactedFrameCounts.delete(attachmentId);
          this.persistedFrameCounts.delete(attachmentId);
          pruned++;
        } catch {}
      }
    }
    return pruned;
  }

  public isQuarantined(attachmentId: string): boolean {
    return this.quarantinedPartitions.has(attachmentId);
  }

  public isPoisoned(attachmentId: string): boolean {
    return this.poisonedPartitions.has(attachmentId);
  }

  private getPartitionPath(attachmentId: string): string {
    return path.join(this.partitionsDir, `${attachmentId}.jsonl`);
  }

  private async replayPartition(attachmentId: string): Promise<void> {
    const filePath = this.getPartitionPath(attachmentId);
    if (!fs.existsSync(filePath)) return;

    const partitionMap = new Map<string, InvocationRecord>();
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = splitFrameLines(raw);
    if (lines.some((line) => Buffer.byteLength(line, 'utf8') + 1 > this.maxFrameBytes)) {
      this.quarantinePartition(attachmentId, filePath);
      return;
    }


    let needsCompaction = false;
    for (const line of lines) {
      try {
        const frame = JSON.parse(line) as InvocationRecord;
        if (!frame.id || !frame.idempotencyKey || !frame.attachmentId || frame.formatVersion !== 1) {
          // Corrupt or unsupported format version: quarantine partition and fail closed
          this.quarantinePartition(attachmentId, filePath);
          return;
        }
        if (!frame.checksum) {
          this.quarantinePartition(attachmentId, filePath);
          return;
        }
        const { checksum, ...rest } = frame;
        const calculated = computeFrameChecksum(rest);
        if (checksum !== calculated) {
          this.quarantinePartition(attachmentId, filePath);
          return;
        }

        // Recovery for a frame the previous run left in flight. The verdict is
        // deliberately NON-CAUSAL: this routine cannot observe how the previous process
        // ended, so it must not assert one. It records only what is knowable — that no
        // terminal frame was recorded for the dispatch — plus the owning pid and lease,
        // so a reader can correlate against the lifecycle journal
        // (diagnostics/main-lifecycle-log.ts) instead of trusting this message.
        // Replay runs from initialize() only, where this process has no in-flight frames
        // of its own, so every frame seen here belongs to a previous run.
        if (frame.state === 'claiming' || frame.state === 'in_progress') {
          const reconciledAt = Date.now();
          const owningAuthority = frame.authoritySnapshot as
            | { runtimePid?: number; leaseExpiresAt?: number }
            | undefined;
          const provenance = {
            reconciledAt,
            reconciledByPid: process.pid,
            owningPid: typeof owningAuthority?.runtimePid === 'number' ? owningAuthority.runtimePid : null,
            owningLeaseExpiresAt: typeof owningAuthority?.leaseExpiresAt === 'number' ? owningAuthority.leaseExpiresAt : null,
            dispatchAgeMs: typeof frame.createdAt === 'number' ? reconciledAt - frame.createdAt : null,
          };
          if (frame.dispatchStage === 'dispatch_started') {
            frame.state = 'unknown';
            frame.settledAt = reconciledAt;
            frame.error = {
              code: 'EXECUTION_UNKNOWN',
              message: 'No terminal frame was recorded for this dispatch; the owning process never wrote an outcome',
              details: provenance,
            };
          } else {
            frame.state = 'interrupted';
            frame.settledAt = reconciledAt;
            frame.error = {
              code: 'PROCESS_INTERRUPTED',
              message: 'No terminal frame was recorded before this run started; the owning process never wrote an outcome',
              details: provenance,
            };
          }
          needsCompaction = true;
        }

        partitionMap.set(frame.idempotencyKey, frame);
        this.invocationToAttachment.set(frame.id, frame.attachmentId);
      } catch {
        this.quarantinePartition(attachmentId, filePath);
        return;
      }
    }
    this.hotPartitions.set(attachmentId, partitionMap);
    this.uncompactedFrameCounts.set(attachmentId, Math.max(0, lines.length - partitionMap.size));
    this.persistedFrameCounts.set(attachmentId, lines.length);

    if (needsCompaction) {
      await this.compactPartitionUnlocked(attachmentId);
    }
  }

  private quarantinePartition(attachmentId: string, filePath: string): void {
    this.quarantinedPartitions.add(attachmentId);
    this.hotPartitions.delete(attachmentId);
    this.persistedFrameCounts.delete(attachmentId);

    const quarantinePath = `${filePath}.quarantine-${Date.now()}`;
    try {
      if (fs.existsSync(filePath)) {
        fs.renameSync(filePath, quarantinePath);
      }
    } catch {}
  }

  private poisonPartition(attachmentId: string, reason: string): void {
    this.poisonedPartitions.add(attachmentId);
    // Reject in-flight waiters for this partition with durability error
    for (const [invId, claim] of this.inFlight.entries()) {
      if (claim.record.attachmentId === attachmentId) {
        claim.reject(new CapabilityError('DURABILITY_FAILED', `Partition ${attachmentId} is poisoned due to append ambiguity: ${reason}`));
        this.inFlight.delete(invId);
      }
    }
  }

  private observeLoadedPartition(
    partition: Map<string, InvocationRecord>,
    intent: ClientInvocationIntent,
    authority: MainResolvedAuthority,
    paramDigest: string
  ): InvocationClaimResult | undefined {
    const attachmentId = intent.attachmentId;
    const existing = partition.get(intent.idempotencyKey);

    if (!existing) return undefined;

    // Validate lineage and binding consistency
    if (
      existing.name !== intent.name ||
      existing.paramDigest !== paramDigest ||
      existing.authoritySnapshot.projectId !== authority.projectId ||
      existing.authoritySnapshot.workspaceId !== authority.workspaceId ||
      existing.authoritySnapshot.runId !== authority.runId ||
      existing.authoritySnapshot.attemptId !== authority.attemptId
    ) {
      throw new CapabilityError('BINDING_COLLISION', 'Invocation binding collision: same idempotencyKey with different parameters or lineage');
    }

    if (existing.state === 'completed' || existing.state === 'failed' || existing.state === 'interrupted' || existing.state === 'unknown') {
      return {
        kind: 'replay',
        invocationId: existing.id,
        record: { ...existing },
      };
    }
    // If partition is poisoned due to append ambiguity, in-flight execution/JOIN cannot proceed and new claims are denied
    if (this.poisonedPartitions.has(attachmentId)) {
      throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is poisoned due to append ambiguity. In-flight execution/JOIN is denied.`);
    }

    // Existing is in-flight: join
    const inFlightClaim = this.inFlight.get(existing.id);
    if (inFlightClaim) {
      return {
        kind: 'join',
        invocationId: existing.id,
        promise: inFlightClaim.promise,
      };
    }

    return {
      kind: 'replay',
      invocationId: existing.id,
      record: { ...existing },
    };
  }

  public async observe(
    intent: ClientInvocationIntent,
    authority: MainResolvedAuthority,
    precomputedDigest?: string
  ): Promise<InvocationClaimResult | undefined> {
    const attachmentId = intent.attachmentId;
    if (this.quarantinedPartitions.has(attachmentId)) {
      throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is corrupted and quarantined. All execution on this attachment is halted.`);
    }

    let partition = this.hotPartitions.get(attachmentId);
    if (!partition) {
      partition = new Map<string, InvocationRecord>();
      this.hotPartitions.set(attachmentId, partition);
      if (fs.existsSync(this.getPartitionPath(attachmentId))) {
        await this.replayPartition(attachmentId);
        if (this.quarantinedPartitions.has(attachmentId)) {
          throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is corrupted and quarantined. All execution on this attachment is halted.`);
        }
        partition = this.hotPartitions.get(attachmentId)!;
      }
    }
    // Reuse a caller-computed digest (the same params object is stable for one
    // intent), skipping a redundant canonical-serialize + SHA-256 per hop.
    const paramDigest = precomputedDigest ?? canonicalDigest(intent.params || {});
    return this.observeLoadedPartition(partition, intent, authority, paramDigest);
  }

  private registerInFlightClaim(
    partition: Map<string, InvocationRecord>,
    newRecord: InvocationRecord,
    deferPersistenceUntilSettle: boolean
  ): InvocationClaimResult {
    let resolvePromise!: (record: InvocationRecord) => void;
    let rejectPromise!: (err: unknown) => void;
    const promise = new Promise<InvocationRecord>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    promise.catch(() => {});
    const inFlightEntry: InFlightClaim = {
      record: newRecord,
      resolve: resolvePromise,
      reject: rejectPromise,
      promise,
      ...(deferPersistenceUntilSettle ? { deferPersistenceUntilSettle: true } : {}),
    };

    partition.set(newRecord.idempotencyKey, newRecord);
    this.inFlight.set(newRecord.id, inFlightEntry);
    this.invocationToAttachment.set(newRecord.id, newRecord.attachmentId);

    return {
      kind: 'owner',
      invocationId: newRecord.id,
      record: { ...newRecord },
    };
  }

  public async claimOwner(
    intent: ClientInvocationIntent,
    liveAuthority: MainResolvedAuthority,
    policyDigest: string,
    policyVersion: number,
    recordedVisibility: string,
    options?: ClaimOwnerOptions
  ): Promise<InvocationClaimResult> {
    const attachmentId = intent.attachmentId;
    if (this.quarantinedPartitions.has(attachmentId)) {
      throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is corrupted and quarantined. All execution on this attachment is halted.`);
    }
    if (this.poisonedPartitions.has(attachmentId)) {
      throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is poisoned due to append ambiguity. All execution on this attachment is halted.`);
    }

    const deferPersistence = options?.deferPersistenceUntilSettle === true;
    // Compute the canonical param digest once (params are immutable for one
    // intent), reusing it for the nested idempotency observe AND the new record
    // instead of canonical-serializing + SHA-256 three times per claim.
    const precomputedDigest = options?.precomputedDigest ?? canonicalDigest(intent.params || {});

    // Read-fast-path: when the partition is already loaded and has no pending IO lock,
    // claim atomically in memory without acquiring an async lock or appending an intermediate WAL frame.
    if (deferPersistence && !this.ioQueues.has(attachmentId)) {
      const loadedPartition = this.hotPartitions.get(attachmentId);
      if (loadedPartition) {
        const existing = this.observeLoadedPartition(loadedPartition, intent, liveAuthority, precomputedDigest);
        if (existing) return existing;

        const invocationId = makeControlPlaneId('invocation');
        const newRecord: InvocationRecord = {
          formatVersion: 1,
          id: invocationId,
          attachmentId,
          requestId: intent.requestId,
          idempotencyKey: intent.idempotencyKey,
          name: intent.name,
          paramDigest: precomputedDigest,
          policyDigest,
          policyVersion,
          recordedVisibility,
          state: 'in_progress',
          dispatchStage: 'pre_dispatch',
          authoritySnapshot: liveAuthority,
          createdAt: Date.now(),
        };
        return this.registerInFlightClaim(loadedPartition, newRecord, true);
      }
    }

    let shouldCompact = false;
    const result = await this.runWithIOLock(attachmentId, async () => {
      // Idempotency check strictly under the serialization lock
      const existing = await this.observe(intent, liveAuthority, precomputedDigest);
      if (existing) return existing;

      let partition = this.hotPartitions.get(attachmentId);
      if (!partition) {
        partition = new Map<string, InvocationRecord>();
        this.hotPartitions.set(attachmentId, partition);
      }

      const paramDigest = precomputedDigest;
      const invocationId = makeControlPlaneId('invocation');
      const now = Date.now();
      const newRecord: InvocationRecord = {
        formatVersion: 1,
        id: invocationId,
        attachmentId,
        requestId: intent.requestId,
        idempotencyKey: intent.idempotencyKey,
        name: intent.name,
        paramDigest,
        policyDigest,
        policyVersion,
        recordedVisibility,
        state: 'in_progress',
        dispatchStage: 'pre_dispatch',
        authoritySnapshot: liveAuthority,
        createdAt: now,
      };

      if (deferPersistence) {
        return this.registerInFlightClaim(partition, newRecord, true);
      }

      // Durably append to disk first while holding IO lock
      try {
        await this.appendFrameUnlocked(newRecord);
      } catch (err) {
        // Reconcile append error under lock: failed initial claim evicts only if proven absent from disk.
        // If any line fails parse or checksum, or file content is uncertain, it must poison, not evict.
        const filePath = this.getPartitionPath(attachmentId);
        let isProvenAbsent = false;
        try {
          if (!fs.existsSync(filePath)) {
            isProvenAbsent = true;
          } else {
            const content = await fs.promises.readFile(filePath, 'utf8');
            const lines = splitFrameLines(content);
            let foundOnDisk = false;
            let hasInvalidFrame = false;
            for (const line of lines) {
              try {
                const parsed = JSON.parse(line) as InvocationRecord;
                if (!parsed.checksum) {
                  hasInvalidFrame = true;
                  break;
                }
                const { checksum, ...rest } = parsed;
                if (computeFrameChecksum(rest) !== checksum) {
                  hasInvalidFrame = true;
                  break;
                }
                if (parsed.id === newRecord.id) {
                  foundOnDisk = true;
                  break;
                }
              } catch {
                hasInvalidFrame = true;
                break;
              }
            }
            if (!foundOnDisk && !hasInvalidFrame) {
              isProvenAbsent = true;
            }
          }
        } catch {
          isProvenAbsent = false;
        }

        if (isProvenAbsent) {
          throw new CapabilityError('DURABILITY_FAILED', `Failed to durably persist invocation claim: ${err instanceof Error ? err.message : String(err)}`);
        } else {
          this.poisonPartition(attachmentId, err instanceof Error ? err.message : String(err));
          throw new CapabilityError('DURABILITY_FAILED', `Ambiguous append failure on claim: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Update in-memory state only after successful disk append
      const ownerResult = this.registerInFlightClaim(partition, newRecord, false);

      const currentFrames = this.uncompactedFrameCounts.get(attachmentId) || 0;
      if (currentFrames >= this.maxHotRecords) {
        shouldCompact = true;
      }

      return ownerResult;
    });

    if (shouldCompact) {
      this.compactPartition(attachmentId).catch(() => {});
    }

    return result;
  }

  public async claimOrObserve(
    intent: ClientInvocationIntent,
    authority: MainResolvedAuthority,
    policyDigest: string,
    policyVersion: number,
    recordedVisibility: string
  ): Promise<InvocationClaimResult> {
    const existing = await this.observe(intent, authority);
    if (existing) return existing;
    return this.claimOwner(intent, authority, policyDigest, policyVersion, recordedVisibility);
  }

  private findInvocationInPartition(
    partition: Map<string, InvocationRecord>,
    invocationId: string
  ): InvocationRecord | undefined {
    const inFlightEntry = this.inFlight.get(invocationId);
    if (inFlightEntry) {
      const direct = partition.get(inFlightEntry.record.idempotencyKey);
      if (direct && direct.id === invocationId) return direct;
    }
    for (const rec of partition.values()) {
      if (rec.id === invocationId) {
        return rec;
      }
    }
    return undefined;
  }

  public async advanceStage(
    invocationId: string,
    stage: InvocationDispatchStage
  ): Promise<InvocationRecord> {
    const attachmentId = this.invocationToAttachment.get(invocationId);
    if (!attachmentId) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', `Unknown invocation ID: ${invocationId}`);
    }

    // Read-fast-path: update dispatchStage in memory without an intermediate disk append.
    const fastInFlight = this.inFlight.get(invocationId);
    if (fastInFlight?.deferPersistenceUntilSettle === true) {
      if (this.quarantinedPartitions.has(attachmentId)) {
        throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is corrupted and quarantined.`);
      }
      if (this.poisonedPartitions.has(attachmentId)) {
        throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is poisoned due to append ambiguity.`);
      }
      const partition = this.hotPartitions.get(attachmentId);
      if (!partition) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `Invocation partition not found for: ${attachmentId}`);
      }
      const existing = this.findInvocationInPartition(partition, invocationId);
      if (!existing) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `Invocation record not found for: ${invocationId}`);
      }
      if (existing.state === 'completed' || existing.state === 'failed' || existing.state === 'interrupted' || existing.state === 'unknown') {
        return { ...existing };
      }
      if (existing.dispatchStage === stage) {
        return { ...existing };
      }
      const updatedRecord: InvocationRecord = {
        ...existing,
        dispatchStage: stage,
      };
      partition.set(existing.idempotencyKey, updatedRecord);
      fastInFlight.record = updatedRecord;
      return { ...updatedRecord };
    }

    return this.runWithIOLock(attachmentId, async () => {
      if (this.quarantinedPartitions.has(attachmentId)) {
        throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is corrupted and quarantined.`);
      }
      if (this.poisonedPartitions.has(attachmentId)) {
        throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is poisoned due to append ambiguity.`);
      }

      const partition = this.hotPartitions.get(attachmentId);
      if (!partition) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `Invocation partition not found for: ${attachmentId}`);
      }

      const existing = this.findInvocationInPartition(partition, invocationId);

      if (!existing) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `Invocation record not found for: ${invocationId}`);
      }

      if (existing.state === 'completed' || existing.state === 'failed' || existing.state === 'interrupted' || existing.state === 'unknown') {
        return { ...existing };
      }

      if (existing.dispatchStage === stage) {
        return { ...existing };
      }

      const updatedRecord: InvocationRecord = {
        ...existing,
        dispatchStage: stage,
      };

      try {
        await this.appendFrameUnlocked(updatedRecord);
      } catch (err) {
        this.poisonPartition(attachmentId, `Failed to advance dispatch stage to ${stage}: ${err instanceof Error ? err.message : String(err)}`);
        throw new CapabilityError('DURABILITY_FAILED', `Failed to durably advance dispatch stage to ${stage}: ${err instanceof Error ? err.message : String(err)}`);
      }

      partition.set(existing.idempotencyKey, updatedRecord);
      const inFlightEntry = this.inFlight.get(invocationId);
      if (inFlightEntry) {
        inFlightEntry.record = updatedRecord;
      }

      return { ...updatedRecord };
    });
  }

  public async settle(
    invocationId: string,
    state: 'completed' | 'failed' | 'interrupted' | 'unknown',
    data?: unknown,
    error?: { code: string; message: string; details?: unknown },
    evidence?: Record<string, unknown>,
    artifactIds?: string[],
    replacementAuthorityRevision?: string
  ): Promise<InvocationRecord> {
    const attachmentId = this.invocationToAttachment.get(invocationId);
    if (!attachmentId) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', `Unknown invocation ID: ${invocationId}`);
    }

    let shouldCompact = false;
    const settled = await this.runWithIOLock(attachmentId, async () => {
      if (this.quarantinedPartitions.has(attachmentId)) {
        throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is corrupted and quarantined.`);
      }
      if (this.poisonedPartitions.has(attachmentId)) {
        throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is poisoned due to append ambiguity.`);
      }

      const partition = this.hotPartitions.get(attachmentId);
      if (!partition) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `Invocation partition not found for: ${attachmentId}`);
      }

      const existing = this.findInvocationInPartition(partition, invocationId);

      if (!existing) {
        throw new CapabilityError('CAPABILITY_NOT_FOUND', `Invocation record not found for: ${invocationId}`);
      }

      if (existing.state === 'completed' || existing.state === 'failed' || existing.state === 'interrupted' || existing.state === 'unknown') {
        return { ...existing };
      }

      const settledRecord: InvocationRecord = {
        ...existing,
        state,
        result: data,
        error,
        evidence,
        artifactIds,
        replacementAuthorityRevision,
        settledAt: Date.now(),
      };

      try {
        await this.appendFrameUnlocked(settledRecord);
      } catch (err) {
        this.poisonPartition(attachmentId, `Failed to settle invocation: ${err instanceof Error ? err.message : String(err)}`);
        throw new CapabilityError('DURABILITY_FAILED', `Failed to durably settle invocation: ${err instanceof Error ? err.message : String(err)}`);
      }

      partition.set(existing.idempotencyKey, settledRecord);

      const inFlightEntry = this.inFlight.get(invocationId);
      if (inFlightEntry) {
        this.inFlight.delete(invocationId);
        inFlightEntry.resolve(settledRecord);
      }

      const currentFrames = this.uncompactedFrameCounts.get(attachmentId) || 0;
      if (currentFrames >= this.maxHotRecords) {
        shouldCompact = true;
      }

      return { ...settledRecord };
    });

    if (shouldCompact) {
      this.compactPartition(attachmentId).catch(() => {});
    }

    return settled;
  }

  /**
   * Write down this run's own in-flight invocations before the process exits.
   *
   * Without this, a deliberate quit and an abrupt loss leave byte-identical evidence:
   * the frame stays `claiming|in_progress`, and the NEXT boot's `replayPartition()` is
   * the only thing that ever assigns it an outcome — while `EXECUTION_UNKNOWN` claims
   * "the owning process never wrote an outcome". That message was therefore true by
   * construction and useless as a signal. Reserving `unknown` for genuine abrupt loss
   * requires the dying process to record what it knew while it still could.
   *
   * `inFlight` — not a partition scan — is the correct source: it holds exactly the
   * invocations this process claimed and has not settled. `settle()` performs its own
   * bookkeeping (durable append, partition update, in-flight removal, claim resolution),
   * so this method never touches those structures directly.
   */
  public async settleInFlightForShutdown(reason: string): Promise<InvocationLedgerShutdownSettlement> {
    const pending = Array.from(this.inFlight.keys());
    const settlement: InvocationLedgerShutdownSettlement = {
      pending: pending.length,
      settled: 0,
      skipped: 0,
      failed: 0,
    };
    for (const invocationId of pending) {
      // Re-read per iteration: a frame may already be settled by the time we reach it.
      const inFlightEntry = this.inFlight.get(invocationId);
      if (!inFlightEntry) {
        settlement.skipped += 1;
        continue;
      }
      const record = inFlightEntry.record;
      if (
        record.state === 'completed' ||
        record.state === 'failed' ||
        record.state === 'interrupted' ||
        record.state === 'unknown'
      ) {
        // Already terminal: settle() would return it unchanged, so do not count it as
        // something this shutdown decided.
        settlement.skipped += 1;
        continue;
      }
      try {
        await this.settle(invocationId, 'interrupted', undefined, {
          code: 'PROCESS_INTERRUPTED',
          message: `Invocation was still in flight when the owning process shut down deliberately (${reason})`,
          details: {
            settledAtShutdown: true,
            shutdownReason: reason,
            settledByPid: process.pid,
            dispatchStage: record.dispatchStage ?? null,
            inFlightMs: typeof record.createdAt === 'number' ? Date.now() - record.createdAt : null,
          },
        });
        settlement.settled += 1;
      } catch {
        // A poisoned or quarantined partition refuses writes by design. Durability wins
        // over a tidy record: that frame stays for the next boot's replay to reconcile.
        settlement.failed += 1;
      }
    }
    await flushMcpAuditEvents();
    return settlement;
  }

  public getDataRoot(): string {
    return this.options.dataRoot;
  }

  public recordAuditEvent(event: McpAuditEvent): void {
    if (process.env.ANTIFAN_AUDIT_SYNC === '1') {
      appendMcpAuditEvent(this.options.dataRoot, event);
      return;
    }
    void enqueueMcpAuditEvent(this.options.dataRoot, event);
  }

  /** Waits until all queued async MCP audit events have been written to disk. */
  public async flushAudit(): Promise<void> {
    await flushMcpAuditEvents();
  }

  /**
   * Gracefully closes the ledger: terminalizes any in-flight invocations,
   * drains pending partition IO queues, and flushes all queued async audit events.
   */
  public async close(reason = 'ledger close'): Promise<InvocationLedgerShutdownSettlement> {
    const settlement = await this.settleInFlightForShutdown(reason);
    await this.drain();
    await this.flushAudit();
    return settlement;
  }

  public getRecord(invocationId: string): InvocationRecord | undefined {
    const attachmentId = this.invocationToAttachment.get(invocationId);
    if (!attachmentId) return undefined;
    const partition = this.hotPartitions.get(attachmentId);
    if (!partition) return undefined;
    const found = this.findInvocationInPartition(partition, invocationId);
    return found ? { ...found } : undefined;
  }
  /**
   * What this ledger knows about one attachment's calls: how many are in flight and when the
   * newest one started or settled. Reads the hot partition and the live claims only.
   */
  public getAttachmentActivity(attachmentId: string): { inFlight: number; lastActivityAt: number | null } {
    if (this.quarantinedPartitions.has(attachmentId) || this.poisonedPartitions.has(attachmentId)) {
      throw new CapabilityError('DURABILITY_FAILED', `Invocation partition for attachment ${attachmentId} is quarantined or poisoned; its activity cannot be read.`);
    }
    const live = new Set<string>();
    for (const [invocationId, claim] of this.inFlight) {
      if (claim.record.attachmentId === attachmentId) live.add(invocationId);
    }
    let lastActivityAt: number | null = null;
    const stamp = (value: unknown): void => {
      if (typeof value === 'number' && Number.isFinite(value) && (lastActivityAt === null || value > lastActivityAt)) lastActivityAt = value;
    };
    for (const record of this.hotPartitions.get(attachmentId)?.values() ?? []) {
      if (record.state === 'claiming' || record.state === 'in_progress') live.add(record.id);
      stamp(record.createdAt);
      stamp(record.settledAt);
    }
    return { inFlight: live.size, lastActivityAt };
  }
  public getStats(): InvocationLedgerStats {
    let hotRecordCount = 0;
    let persistedBytes = 0;
    let frameCount = 0;
    for (const [attachmentId, partition] of this.hotPartitions.entries()) {
      hotRecordCount += partition.size;
      frameCount += this.persistedFrameCounts.get(attachmentId) || 0;
      try {
        persistedBytes += fs.statSync(this.getPartitionPath(attachmentId)).size;
      } catch {}
    }
    return {
      partitionCount: this.hotPartitions.size,
      hotRecordCount,
      inFlightCount: this.inFlight.size,
      queuedIoCount: this.ioQueues.size,
      frameCount,
      persistedBytes,
      quarantinedPartitionCount: this.quarantinedPartitions.size,
      poisonedPartitionCount: this.poisonedPartitions.size,
    };
  }


  public evictPartition(attachmentId: string): boolean {
    if (!attachmentId) return false;
    for (const claim of this.inFlight.values()) {
      if (claim.record.attachmentId === attachmentId) {
        return false;
      }
    }
    let evicted = false;
    for (const [invocationId, boundAttachmentId] of this.invocationToAttachment.entries()) {
      if (boundAttachmentId === attachmentId) {
        this.invocationToAttachment.delete(invocationId);
        evicted = true;
      }
    }
    if (this.hotPartitions.delete(attachmentId)) evicted = true;
    if (this.uncompactedFrameCounts.delete(attachmentId)) evicted = true;
    if (this.persistedFrameCounts.delete(attachmentId)) evicted = true;
    return evicted;
  }

  public async drain(attachmentId?: string): Promise<void> {
    if (attachmentId) {
      await this.runWithIOLock(attachmentId, async () => {});
      return;
    }
    const activeKeys = Array.from(this.ioQueues.keys());
    await Promise.all(activeKeys.map((id) => this.runWithIOLock(id, async () => {})));
  }

  private async runWithIOLock<T>(attachmentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.ioQueues.get(attachmentId) || Promise.resolve();
    let resolveNext!: () => void;
    const next = new Promise<void>((r) => { resolveNext = r; });
    this.ioQueues.set(attachmentId, next);

    await prev;
    try {
      return await fn();
    } finally {
      resolveNext();
      if (this.ioQueues.get(attachmentId) === next) {
        this.ioQueues.delete(attachmentId);
      }
    }
  }

  private async ensurePartitionDir(dir: string): Promise<void> {
    if (this.preparedDirs.has(dir)) return;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.preparedDirs.add(dir);
  }

  private async appendFrameUnlocked(record: InvocationRecord): Promise<void> {
    const filePath = this.getPartitionPath(record.attachmentId);
    const dir = path.dirname(filePath);
    await this.ensurePartitionDir(dir);

    const { checksum, ...rest } = record;
    // Hash the shape the reader will reconstruct from the line, never the in-memory record:
    // JSON.stringify normalizes an `undefined` array slot to `null`, so hashing before
    // serialization recorded a checksum this very file could not reproduce.
    // Reuse the serialized JSON body once so we avoid stringifying large result payloads twice.
    const restJson = JSON.stringify(rest);
    const persistedShape = JSON.parse(restJson) as Omit<InvocationRecord, 'checksum'>;
    const calculatedChecksum = computeFrameChecksum(persistedShape);
    const line =
      restJson.length > 2 && restJson.startsWith('{') && restJson.endsWith('}')
        ? `${restJson.slice(0, -1)},"checksum":${JSON.stringify(calculatedChecksum)}}\n`
        : `${JSON.stringify({ ...rest, checksum: calculatedChecksum })}\n`;
    if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) {
      throw new CapabilityError('DURABILITY_FAILED', `Invocation frame exceeds ${this.maxFrameBytes} byte persistence limit`);
    }
    await fs.promises.appendFile(filePath, line, 'utf8');
    const count = (this.uncompactedFrameCounts.get(record.attachmentId) || 0) + 1;
    this.uncompactedFrameCounts.set(record.attachmentId, count);
    this.persistedFrameCounts.set(record.attachmentId, (this.persistedFrameCounts.get(record.attachmentId) || 0) + 1);

  }

  private async appendFrame(record: InvocationRecord): Promise<void> {
    return this.runWithIOLock(record.attachmentId, async () => {
      return this.appendFrameUnlocked(record);
    });
  }

  private async compactPartitionUnlocked(attachmentId: string): Promise<void> {
    const filePath = this.getPartitionPath(attachmentId);
    const partition = this.hotPartitions.get(attachmentId);
    if (!partition || partition.size === 0) return;

    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // Coalesce multi-frame history into single latest-state frame per idempotencyKey
    const records = Array.from(partition.values());
    const tempFile = `${filePath}.tmp-${process.pid}-${Date.now()}`;

    try {
      const rows = records.map((rec) => {
        const { checksum, ...rest } = rec;
        // Same rule as the append path: the rewritten row must verify against its own bytes.
        const calc = computePersistedFrameChecksum(rest);
        const row = JSON.stringify({ ...rest, checksum: calc });
        if (Buffer.byteLength(row, 'utf8') + 1 > this.maxFrameBytes) {
          throw new CapabilityError('DURABILITY_FAILED', `Invocation frame exceeds ${this.maxFrameBytes} byte persistence limit`);
        }
        return row;
      });
      const content = rows.join('\n') + (rows.length > 0 ? '\n' : '');

      await fs.promises.writeFile(tempFile, content, 'utf8');
      await fs.promises.rename(tempFile, filePath);
      this.uncompactedFrameCounts.set(attachmentId, 0);
      this.persistedFrameCounts.set(attachmentId, records.length);
    } catch (err) {
      try {
        if (fs.existsSync(tempFile)) await fs.promises.unlink(tempFile);
      } catch {}
      throw err;
    }
  }

  public async compactPartition(attachmentId: string): Promise<void> {
    return this.runWithIOLock(attachmentId, async () => {
      return this.compactPartitionUnlocked(attachmentId);
    });
  }
}
