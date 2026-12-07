/**
 * Idle MCP session release for a clean quit.
 *
 * A long-lived MCP client (an `agy`/`omp` proxy) keeps one attachment alive for the whole of its
 * lease, so an attachment that has run nothing for hours still refuses a clean quit as "busy".
 * The attachment is only authority held on this side, so a quit may release it once it is
 * provably idle: no call in flight AND no activity of any kind inside the idle window.
 *
 * Activity is the newest of the attachment's issue time, its newest authority revision (a
 * rebind), its newest ledger invocation (start or settle) and the registry's own dispatch
 * stamp. The issue time alone is never the answer: a bot that issued its attachment hours ago
 * and runs a command every minute is the busiest session there is.
 */

/** Idle window in minutes when the caller does not choose one. */
export const DEFAULT_IDLE_ATTACHMENT_MINUTES = 10;

/** Attachment backends that are MCP transports held by an external client. */
export const IDLE_RELEASABLE_BACKEND_IDS: readonly string[] = ['mcp', 'omp'];

/** What the invocation ledger and the registry know about one attachment's calls. */
export interface IdleAttachmentActivity {
  /** Invocations in `claiming`/`in_progress` right now. */
  readonly inFlight: number;
  /** Newest invocation start or settle time, or null when it never ran one. */
  readonly lastActivityAt: number | null;
}

export interface IdleAttachmentRelease {
  readonly attachmentId: string;
  readonly idleForMs: number;
  readonly thresholdMs: number;
  readonly backendId: string;
  readonly tabId?: string;
  readonly ownerPid?: number;
}

export type IdleAttachmentRetainReason = 'in-flight' | 'recent-activity' | 'activity-unreadable';

export interface IdleAttachmentRetention {
  readonly attachmentId: string;
  readonly reason: IdleAttachmentRetainReason;
  readonly idleForMs: number;
  readonly tabId?: string;
  readonly ownerPid?: number;
}

export interface IdleAttachmentSweep {
  readonly released: IdleAttachmentRelease[];
  readonly retained: IdleAttachmentRetention[];
}

/** Minutes -> milliseconds; a non-finite or non-positive value disables the release (null). */
export function idleThresholdMs(minutes: number | null | undefined): number | null {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return null;
  return Math.round(minutes * 60_000);
}
