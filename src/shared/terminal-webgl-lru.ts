/**
 * Pure LRU lifecycle manager for xterm WebGL renderer addons.
 *
 * Keeps up to `maxContexts` (default 8) recently used panes with live WebGL
 * contexts across tab switches so returning to a recent tab reuses its context
 * and glyph atlas instead of rebuilding them on every activation. When a live
 * context is lost while visible, it logs a `[terminal-webgl]` warning and
 * schedules bounded exponential-backoff reattach attempts before locking that
 * pane onto xterm's DOM renderer.
 */

export const DEFAULT_MAX_WEBGL_CONTEXTS = 8;
export const DEFAULT_MAX_CONTEXT_LOSS_RETRIES = 3;
export const DEFAULT_CONTEXT_LOSS_BACKOFF_MS = 250;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const WEBGL_LOG_PREFIX = '[terminal-webgl]';

export interface WebglAddonLike {
  dispose(): void;
}

export interface WebglPaneAdapter<T extends WebglAddonLike = WebglAddonLike> {
  attach(onContextLoss: (addon: T) => void): T | null;
  onAddonChange?: (addon: T | null) => void;
  isAlive?: () => boolean;
}

export interface TerminalWebglLruOptions {
  maxContexts?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  warn?: (message: string) => void;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
}

interface PendingRetry {
  handle: unknown;
}

interface PaneRecord<T extends WebglAddonLike> {
  readonly id: string;
  adapter: WebglPaneAdapter<T>;
  addon: T | null;
  visible: boolean;
  retryCount: number;
  domFallback: boolean;
  retryTimer: PendingRetry | null;
  retryToken: number;
}

interface AttachOutcome<T extends WebglAddonLike> {
  addon: T | null;
  errorMessage?: string;
}

function clampNonNegativeInt(value: number | undefined, fallback: number, minimum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function safeDispose(addon: WebglAddonLike | null): void {
  if (!addon) return;
  try {
    addon.dispose();
  } catch {
    // Disposing an already-torn-down WebGL addon must never break caller teardown.
  }
}

function safeOnAddonChange<T extends WebglAddonLike>(
  adapter: WebglPaneAdapter<T>,
  addon: T | null
): void {
  if (!adapter.onAddonChange) return;
  try {
    adapter.onAddonChange(addon);
  } catch {
    // Keep LRU bookkeeping consistent even if a pane callback fails.
  }
}

function formatErrorReason(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

export class TerminalWebglLru<T extends WebglAddonLike = WebglAddonLike> {
  public readonly maxContexts: number;
  public readonly maxRetries: number;
  public readonly baseBackoffMs: number;
  public readonly maxBackoffMs: number;

  private readonly warnFn: (message: string) => void;
  private readonly scheduleFn: (fn: () => void, delayMs: number) => unknown;
  private readonly cancelFn: (handle: unknown) => void;

  private readonly records = new Map<string, PaneRecord<T>>();
  // Oldest live context is first in Map iteration order; newest is last.
  private readonly liveOrder = new Map<string, PaneRecord<T>>();
  private lastLiveId: string | null = null;

  constructor(options: TerminalWebglLruOptions = {}) {
    this.maxContexts = clampNonNegativeInt(options.maxContexts, DEFAULT_MAX_WEBGL_CONTEXTS, 1);
    this.maxRetries = clampNonNegativeInt(options.maxRetries, DEFAULT_MAX_CONTEXT_LOSS_RETRIES, 0);
    this.baseBackoffMs = clampNonNegativeInt(options.baseBackoffMs, DEFAULT_CONTEXT_LOSS_BACKOFF_MS, 0);
    this.maxBackoffMs = clampNonNegativeInt(
      options.maxBackoffMs,
      Math.max(this.baseBackoffMs, DEFAULT_MAX_BACKOFF_MS),
      this.baseBackoffMs
    );
    this.warnFn = options.warn ?? ((message: string) => console.warn(message));
    this.scheduleFn = options.schedule ?? ((fn: () => void, delayMs: number) => globalThis.setTimeout(fn, delayMs));
    this.cancelFn = options.cancel ?? ((handle: unknown) => {
      globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  }

  public get size(): number {
    return this.liveOrder.size;
  }

  public has(id: string): boolean {
    return this.liveOrder.has(id);
  }

  public getAddon(id: string): T | null {
    return this.records.get(id)?.addon ?? null;
  }

  public getLiveIds(): string[] {
    return Array.from(this.liveOrder.keys());
  }

  public isDomFallback(id: string): boolean {
    return this.records.get(id)?.domFallback ?? false;
  }

  public getRetryCount(id: string): number {
    return this.records.get(id)?.retryCount ?? 0;
  }

  public isPendingRetry(id: string): boolean {
    return (this.records.get(id)?.retryTimer ?? null) !== null;
  }

  public backoffDelayMs(attempt: number): number {
    const exp = Math.min(Math.max(0, Math.floor(attempt) - 1), 20);
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, exp));
  }

  public acquire(id: string, adapter: WebglPaneAdapter<T>): T | null {
    if (!id) return null;
    if (adapter.isAlive?.() === false) {
      this.release(id);
      return null;
    }

    let record = this.records.get(id);
    if (!record) {
      record = {
        id,
        adapter,
        addon: null,
        visible: true,
        retryCount: 0,
        domFallback: false,
        retryTimer: null,
        retryToken: 0,
      };
      this.records.set(id, record);
    } else {
      record.adapter = adapter;
      record.visible = true;
    }

    if (record.domFallback) {
      return null;
    }

    if (record.addon !== null) {
      this.touchLive(id, record);
      return record.addon;
    }

    // Respect an already-scheduled backoff timer so repeated pool syncs never
    // bypass retry pacing.
    if (record.retryTimer !== null) {
      return null;
    }

    return this.attachInternal(record, false).addon;
  }

  public markHidden(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    record.visible = false;
    this.cancelRetry(record);
  }

  /**
   * Disposes live WebGL addons on all currently hidden panes while preserving their
   * records so the next `acquire()` on tab switch reattaches cleanly. Used when the
   * host window is minimized/occluded to free GPU memory on constrained machines.
   */
  public evictHidden(): number {
    if (this.liveOrder.size === 0) return 0;
    let victims: PaneRecord<T>[] | null = null;
    for (const record of this.liveOrder.values()) {
      if (!record.visible && record.addon !== null) {
        if (victims === null) victims = [];
        victims.push(record);
      }
    }
    if (victims === null) return 0;
    for (let i = 0; i < victims.length; i += 1) {
      this.evictRecord(victims[i]!);
    }
    return victims.length;
  }

  /**
   * Shrinks the live WebGL context count down to `maxLive` (evicting hidden panes first,
   * then oldest visible panes if still above target). Intended for 16 GB RAM pressure relief
   * without recreating the LRU or losing per-pane retry/DOM-fallback state.
   */
  public trimTo(maxLive: number): number {
    const target = clampNonNegativeInt(maxLive, this.maxContexts, 0);
    let evicted = 0;
    while (this.liveOrder.size > target) {
      const victim = this.pickEvictionCandidate('');
      if (!victim) break;
      this.evictRecord(victim);
      evicted += 1;
    }
    return evicted;
  }

  public handleContextLoss(id: string, lostAddon: T): void {
    const record = this.records.get(id);
    if (!record || record.addon !== lostAddon) {
      return;
    }

    // Clear live state before disposing so synchronous disposal callbacks cannot
    // re-enter this branch for the same addon.
    record.addon = null;
    this.deleteLive(id);
    safeOnAddonChange(record.adapter, null);
    safeDispose(lostAddon);

    if (record.adapter.isAlive?.() === false) {
      this.release(id);
      return;
    }

    if (!record.visible) {
      this.safeWarn(`${WEBGL_LOG_PREFIX} context lost on hidden pane ${id}; will reattach when shown`);
      return;
    }

    if (record.retryCount >= this.maxRetries) {
      record.domFallback = true;
      this.safeWarn(
        `${WEBGL_LOG_PREFIX} context lost on pane ${id}; exceeded ${this.maxRetries} retries, falling back to DOM renderer`
      );
      return;
    }

    record.retryCount += 1;
    const delayMs = this.backoffDelayMs(record.retryCount);
    this.safeWarn(
      `${WEBGL_LOG_PREFIX} context lost on pane ${id}; scheduling reattach ${record.retryCount}/${this.maxRetries} in ${delayMs}ms`
    );
    this.scheduleRetry(record, delayMs);
  }

  public release(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;

    this.records.delete(id);
    this.deleteLive(id);
    this.cancelRetry(record);

    const addon = record.addon;
    record.addon = null;
    if (addon !== null) {
      safeOnAddonChange(record.adapter, null);
      safeDispose(addon);
    }
    return true;
  }

  public disposeAll(): void {
    for (const id of Array.from(this.records.keys())) {
      this.release(id);
    }
  }

  private attachInternal(record: PaneRecord<T>, isRetry: boolean): AttachOutcome<T> {
    this.evictToCapacityFor(record.id);

    let syncLostFired = false;
    let syncLostAddon: T | null = null;
    let returnedAddon: T | null = null;

    const onLoss = (lostAddon: T) => {
      if (returnedAddon === null) {
        syncLostFired = true;
        syncLostAddon = lostAddon;
        return;
      }
      this.handleContextLoss(record.id, lostAddon);
    };

    try {
      returnedAddon = record.adapter.attach(onLoss);
    } catch (err) {
      if (syncLostFired && syncLostAddon) {
        safeDispose(syncLostAddon);
      }
      const reason = formatErrorReason(err);
      if (!isRetry) {
        record.domFallback = true;
        this.safeWarn(`${WEBGL_LOG_PREFIX} attach failed on pane ${record.id}: ${reason}; falling back to DOM renderer`);
      }
      return { addon: null, errorMessage: reason };
    }

    if (returnedAddon === null) {
      if (syncLostFired && syncLostAddon) {
        safeDispose(syncLostAddon);
      }
      return { addon: null };
    }

    if (this.records.get(record.id) !== record || record.adapter.isAlive?.() === false) {
      safeDispose(returnedAddon);
      if (this.records.get(record.id) === record) {
        this.release(record.id);
      }
      return { addon: null };
    }

    record.addon = returnedAddon;
    this.touchLive(record.id, record);
    safeOnAddonChange(record.adapter, returnedAddon);

    if (syncLostFired) {
      this.handleContextLoss(record.id, syncLostAddon ?? returnedAddon);
      return { addon: null };
    }

    while (this.liveOrder.size > this.maxContexts) {
      const victim = this.pickEvictionCandidate(record.id);
      if (!victim) break;
      this.evictRecord(victim);
    }

    return { addon: returnedAddon };
  }

  private runScheduledRetry(id: string, expectedToken: number): void {
    const record = this.records.get(id);
    if (!record || record.retryToken !== expectedToken) return;
    record.retryTimer = null;

    if (record.adapter.isAlive?.() === false) {
      this.release(id);
      return;
    }

    if (!record.visible || record.domFallback || record.addon !== null) {
      return;
    }

    const result = this.attachInternal(record, true);
    if (result.addon !== null) {
      return;
    }

    // Synchronous context-loss during retry already handled scheduling/DOM fallback.
    if (record.domFallback || record.retryTimer !== null || !record.visible) {
      return;
    }

    const reasonSuffix = result.errorMessage ? ` (${result.errorMessage})` : '';
    if (record.retryCount < this.maxRetries) {
      const failedAttempt = record.retryCount;
      record.retryCount += 1;
      const delayMs = this.backoffDelayMs(record.retryCount);
      this.safeWarn(
        `${WEBGL_LOG_PREFIX} reattach ${failedAttempt}/${this.maxRetries} failed on pane ${id}${reasonSuffix}; scheduling reattach ${record.retryCount}/${this.maxRetries} in ${delayMs}ms`
      );
      this.scheduleRetry(record, delayMs);
      return;
    }

    record.domFallback = true;
    this.safeWarn(
      `${WEBGL_LOG_PREFIX} reattach ${record.retryCount}/${this.maxRetries} failed on pane ${id}${reasonSuffix}; exceeded ${this.maxRetries} retries, falling back to DOM renderer`
    );
  }

  private scheduleRetry(record: PaneRecord<T>, delayMs: number): void {
    this.cancelRetry(record);
    const token = record.retryToken;
    let ranSynchronously = false;
    const handle = this.scheduleFn(() => {
      ranSynchronously = true;
      this.runScheduledRetry(record.id, token);
    }, delayMs);
    if (!ranSynchronously && this.records.get(record.id) === record && record.retryToken === token) {
      record.retryTimer = { handle };
    }
  }

  private cancelRetry(record: PaneRecord<T>): void {
    record.retryToken += 1;
    const pending = record.retryTimer;
    record.retryTimer = null;
    if (pending !== null) {
      try {
        this.cancelFn(pending.handle);
      } catch {
        // Ignore timer cancellation errors from torn-down environments.
      }
    }
  }

  private deleteLive(id: string): void {
    this.liveOrder.delete(id);
    if (this.lastLiveId === id) {
      this.lastLiveId = null;
    }
  }

  private touchLive(id: string, record: PaneRecord<T>): void {
    if (this.lastLiveId === id && this.liveOrder.has(id)) {
      return;
    }
    this.liveOrder.delete(id);
    this.liveOrder.set(id, record);
    this.lastLiveId = id;
  }

  private evictToCapacityFor(targetId: string): void {
    const reserve = this.liveOrder.has(targetId) ? 0 : 1;
    while (this.liveOrder.size + reserve > this.maxContexts) {
      const victim = this.pickEvictionCandidate(targetId);
      if (!victim) break;
      this.evictRecord(victim);
    }
  }

  private pickEvictionCandidate(excludeId: string): PaneRecord<T> | undefined {
    // Evict the oldest hidden pane first so a currently visible main/split pane
    // is never stripped of WebGL while hidden tabs exist.
    for (const candidate of this.liveOrder.values()) {
      if (!candidate.visible && candidate.id !== excludeId) {
        return candidate;
      }
    }
    for (const candidate of this.liveOrder.values()) {
      if (candidate.id !== excludeId) {
        return candidate;
      }
    }
    return undefined;
  }

  private evictRecord(victim: PaneRecord<T>): void {
    const addon = victim.addon;
    this.deleteLive(victim.id);
    victim.addon = null;
    safeOnAddonChange(victim.adapter, null);
    safeDispose(addon);
  }

  private safeWarn(message: string): void {
    try {
      this.warnFn(message);
    } catch {
      // Never let logging failures break renderer control flow.
    }
  }
}
