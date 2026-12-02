import { CapabilityError } from '../../shared/control-plane-contracts';

/**
 * One QA run per physical tab at a time.
 *
 * A QA run reloads the page, emulates device sizes and scrolls the tab, so two runs on the same tab
 * corrupt each other's measurements. The key is the tab id alone: the emulation being protected
 * belongs to the tab, whichever workspace or attachment started the run.
 *
 * A lease bounds how long a crashed or hung run can hold the tab. The holder releases in a
 * `finally`, after the run has actually stopped: an aborted request does not release the lock,
 * because the run it protects may still be measuring the tab. An expired lease is taken over, and
 * the previous holder's late `release()` then does nothing because it no longer owns the entry.
 */

/** Default lease: the longest QA policy timeout plus the 30 s the capability allows for teardown. */
export const DEFAULT_QA_RUN_LEASE_MS = 330_000;
/** Default expected duration of a single QA run, used to report an estimated wait time on QA_BUSY. */
export const DEFAULT_QA_ESTIMATED_DURATION_MS = 30_000;
/** Default bounded wait when a second QA call arrives while the same tab is busy. */
export const DEFAULT_QA_BUSY_WAIT_MS = 5_000;
/** Upper bound on caller-requested busy waiting so a call cannot stall indefinitely. */
export const MAX_QA_BUSY_WAIT_MS = 30_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 15_000;

export interface QaRunLockOptions {
  leaseMs?: number;
  now?: () => number;
  /** Identifier of the QA run acquiring the lock; surfaced on QA_BUSY refusals. */
  runId?: string;
  /** Expected duration of the run in ms, used to compute estimatedRemainingMs on QA_BUSY. */
  estimatedDurationMs?: number;
}

export interface QaRunLockWaitOptions extends QaRunLockOptions {
  /** Maximum milliseconds to wait for an in-progress QA run on the same tab (0 = fail fast). */
  waitMs?: number;
  /** Optional abort signal to cancel waiting early. */
  signal?: AbortSignal;
}

export interface QaRunLockHandle {
  release(): void;
  readonly runId: string;
}

interface LockEntry {
  runId: string;
  expiresAt: number;
  startedAt: number;
  estimatedDurationMs: number;
}

const held = new Map<string, LockEntry>();
const waiters = new Map<string, Set<() => void>>();
let autoRunCounter = 0;

function notifyWaiters(tabId: string): void {
  const queue = waiters.get(tabId);
  if (!queue || queue.size === 0) return;
  const callbacks = Array.from(queue);
  queue.clear();
  waiters.delete(tabId);
  for (const wake of callbacks) {
    try {
      wake();
    } catch {}
  }
}

function buildQaBusyError(
  tabId: string,
  existing: LockEntry,
  nowMs: number,
  waitedMs = 0
): CapabilityError {
  const elapsedMs = Math.max(0, nowMs - existing.startedAt);
  const leaseRemainingMs = Math.max(0, existing.expiresAt - nowMs);
  const estimatedRemainingMs = Math.max(
    MIN_RETRY_AFTER_MS,
    Math.min(
      leaseRemainingMs || MIN_RETRY_AFTER_MS,
      existing.estimatedDurationMs > elapsedMs
        ? existing.estimatedDurationMs - elapsedMs
        : MIN_RETRY_AFTER_MS
    )
  );
  const retryAfterMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.min(leaseRemainingMs, estimatedRemainingMs)));
  const elapsedSec = Math.round(elapsedMs / 1000);
  const estRemSec = Math.max(1, Math.ceil(estimatedRemainingMs / 1000));
  const waitedNote = waitedMs > 0 ? ` after waiting ${Math.round(waitedMs / 1000)}s` : '';
  return new CapabilityError(
    'QA_BUSY',
    `A QA run (${existing.runId}) is already in progress on tab ${tabId} (started ${elapsedSec}s ago, est. ~${estRemSec}s remaining${waitedNote}); wait for it to finish and retry`,
    {
      tabId,
      activeRunId: existing.runId,
      startedAt: existing.startedAt,
      elapsedMs,
      estimatedRemainingMs,
      ...(waitedMs > 0 ? { waitedMs } : {}),
      retryable: true,
      retryAfterMs,
    }
  );
}

export function acquireQaRunLock(tabId: string, opts?: QaRunLockOptions): QaRunLockHandle {
  if (typeof tabId !== 'string' || tabId.length === 0) {
    throw new CapabilityError('INVALID_ARGUMENT', 'A QA run lock needs a tab id');
  }
  const now = opts?.now ?? Date.now;
  const nowMs = now();
  const existing = held.get(tabId);
  if (existing && existing.expiresAt > nowMs) {
    throw buildQaBusyError(tabId, existing, nowMs);
  }
  const leaseMs = opts?.leaseMs !== undefined && Number.isFinite(opts.leaseMs) && opts.leaseMs > 0 ? opts.leaseMs : DEFAULT_QA_RUN_LEASE_MS;
  const estimatedDurationMs =
    opts?.estimatedDurationMs !== undefined && Number.isFinite(opts.estimatedDurationMs) && opts.estimatedDurationMs > 0
      ? opts.estimatedDurationMs
      : DEFAULT_QA_ESTIMATED_DURATION_MS;
  const runId =
    typeof opts?.runId === 'string' && opts.runId.trim().length > 0
      ? opts.runId.trim()
      : `qa-run-${nowMs}-${++autoRunCounter}`;
  const entry: LockEntry = { runId, startedAt: nowMs, expiresAt: nowMs + leaseMs, estimatedDurationMs };
  held.set(tabId, entry);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    if (held.get(tabId) === entry) {
      held.delete(tabId);
      notifyWaiters(tabId);
    }
  };
  return { release, runId };
}

/**
 * Acquires the per-tab QA run lock, optionally waiting up to `waitMs` (clamped to
 * {@link MAX_QA_BUSY_WAIT_MS}) for an in-progress run to finish. Wakes immediately
 * when the current holder releases; throws {@link CapabilityError} (`QA_BUSY`) with
 * the running QA id and estimated remaining time if the tab is still busy when the
 * wait budget expires.
 */
export async function acquireQaRunLockWithWait(
  tabId: string,
  opts?: QaRunLockWaitOptions
): Promise<QaRunLockHandle> {
  if (typeof tabId !== 'string' || tabId.length === 0) {
    throw new CapabilityError('INVALID_ARGUMENT', 'A QA run lock needs a tab id');
  }
  const now = opts?.now ?? Date.now;
  const rawWait = opts?.waitMs ?? 0;
  const maxWaitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, MAX_QA_BUSY_WAIT_MS) : 0;
  const startWaitMs = now();
  const deadline = startWaitMs + maxWaitMs;

  for (;;) {
    try {
      return acquireQaRunLock(tabId, opts);
    } catch (err) {
      if (!(err instanceof CapabilityError) || err.code !== 'QA_BUSY') {
        throw err;
      }
      const nowMs = now();
      const remainingWaitMs = deadline - nowMs;
      if (remainingWaitMs <= 0) {
        const current = held.get(tabId);
        const waitedMs = Math.max(0, nowMs - startWaitMs);
        if (current && current.expiresAt > nowMs) {
          throw buildQaBusyError(tabId, current, nowMs, waitedMs);
        }
        throw err;
      }
      if (opts?.signal?.aborted) {
        throw new CapabilityError('WAIT_ABORTED', `Aborted while waiting for QA run lock on tab ${tabId}`, {
          tabId,
          waitedMs: Math.max(0, nowMs - startWaitMs),
        });
      }

      const current = held.get(tabId);
      const leaseGapMs = current ? Math.max(1, current.expiresAt - nowMs) : remainingWaitMs;
      const sleepMs = Math.min(remainingWaitMs, leaseGapMs);

      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts?.signal?.removeEventListener('abort', onAbort);
          const q = waiters.get(tabId);
          if (q) {
            q.delete(done);
            if (q.size === 0) waiters.delete(tabId);
          }
          resolve();
        };
        const onAbort = () => done();
        const timer = setTimeout(done, sleepMs);
        timer.unref?.();
        let queue = waiters.get(tabId);
        if (!queue) {
          queue = new Set();
          waiters.set(tabId, queue);
        }
        queue.add(done);
        if (opts?.signal) {
          if (opts.signal.aborted) {
            done();
          } else {
            opts.signal.addEventListener('abort', onAbort, { once: true });
          }
        }
      });

      if (opts?.signal?.aborted) {
        throw new CapabilityError('WAIT_ABORTED', `Aborted while waiting for QA run lock on tab ${tabId}`, {
          tabId,
          waitedMs: Math.max(0, now() - startWaitMs),
        });
      }
    }
  }
}

/** Test seam: forget every held lock and wake any pending waiters. */
export function resetQaRunLocksForTests(): void {
  held.clear();
  for (const tabId of Array.from(waiters.keys())) {
    notifyWaiters(tabId);
  }
}
