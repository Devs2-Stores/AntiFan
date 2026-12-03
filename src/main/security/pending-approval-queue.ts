import { randomUUID } from 'node:crypto';
import type { PendingApprovalPreview } from './write-approval';

/**
 * In-memory queue of production writes the central capability gate refused with
 * PROD_WRITE_CONFIRMATION_REQUIRED. The gate pushes; the desktop banner lists the
 * entries and resolves each one. Approving does not replay the refused call: the
 * banner issues a UI write approval scoped to the entry, and the agent retries.
 * Entries are deduplicated by scope so an agent retrying the same refused write
 * does not stack banners.
 */
export type PendingApprovalDecision = 'approved' | 'denied' | 'expired';

export interface PendingApprovalEntry {
  id: string;
  createdAt: number;
  expiresAt: number;
  attachmentId: string | null;
  preview: PendingApprovalPreview;
}

export interface PendingApprovalResolution {
  entry: PendingApprovalEntry;
  decision: PendingApprovalDecision;
  resolvedAt: number;
}

export type PendingApprovalListener = (entries: PendingApprovalEntry[]) => void;

export const PENDING_APPROVAL_TTL_MS = 10 * 60_000;
export const PENDING_APPROVAL_MAX_ENTRIES = 50;

function scopeKey(preview: PendingApprovalPreview): string {
  const s = preview.scope;
  return [s.projectId, s.shopId, s.environment, s.actorId, s.capability, s.targetHost, s.targetPathPrefix, s.themeId, s.sheetId]
    .map((v) => v ?? '')
    .join('\u0000');
}

export class PendingApprovalQueue {
  private readonly entries = new Map<string, PendingApprovalEntry>();
  private readonly listeners = new Set<PendingApprovalListener>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Adds (or refreshes the expiry of) the entry for this scope and returns its id. */
  push(preview: PendingApprovalPreview, attachmentId?: string | null): string {
    this.prune();
    const key = scopeKey(preview);
    const at = this.now();
    for (const entry of this.entries.values()) {
      if (scopeKey(entry.preview) === key) {
        entry.expiresAt = at + PENDING_APPROVAL_TTL_MS;
        entry.preview = preview;
        this.emit();
        return entry.id;
      }
    }
    if (this.entries.size >= PENDING_APPROVAL_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    const id = `pa_${randomUUID()}`;
    this.entries.set(id, { id, createdAt: at, expiresAt: at + PENDING_APPROVAL_TTL_MS, attachmentId: attachmentId ?? null, preview });
    this.emit();
    return id;
  }

  list(): PendingApprovalEntry[] {
    this.prune();
    return Array.from(this.entries.values()).map((e) => ({ ...e }));
  }

  get(id: string): PendingApprovalEntry | undefined {
    this.prune();
    const entry = this.entries.get(id);
    return entry ? { ...entry } : undefined;
  }

  /** Removes the entry; returns undefined when it is unknown or already expired. */
  resolve(id: string, decision: Exclude<PendingApprovalDecision, 'expired'>): PendingApprovalResolution | undefined {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    this.emit();
    return { entry, decision, resolvedAt: this.now() };
  }

  onChange(listener: PendingApprovalListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private prune(): void {
    const at = this.now();
    let removed = false;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= at) {
        this.entries.delete(id);
        removed = true;
      }
    }
    if (removed) this.emit();
  }

  private emit(): void {
    const snapshot = Array.from(this.entries.values()).map((e) => ({ ...e }));
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* a broken listener must not block the gate */ }
    }
  }
}
