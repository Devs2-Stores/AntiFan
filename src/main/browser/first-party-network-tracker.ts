import { computeOrigin, THEME_ASSET_HOSTS } from '../qa/diagnostics-filter';
import { CapabilityError } from '../../shared/control-plane-contracts';
import { isPersonalOwnerPartitionName } from '../security/personal-owner-lock';
import { NetworkLogManager } from './network-log-manager';

function isPersonalOwnerWebContents(wc: Electron.WebContents | null | undefined): boolean {
  if (!wc) return false;
  const sess = (wc as unknown as { session?: Record<string, unknown> }).session;
  if (!sess) return false;
  try {
    // Lazy load so importing this module in pure Node never loads `electron` at top level.
    const { isPersonalOwnerSession } = require('./browser-session-partition') as typeof import('./browser-session-partition');
    if (isPersonalOwnerSession(sess as unknown as Electron.Session)) return true;
  } catch {}
  try {
    const rawStoragePath = typeof (sess as { getStoragePath?: () => unknown }).getStoragePath === 'function'
      ? (sess as { getStoragePath: () => unknown }).getStoragePath()
      : (sess as { storagePath?: unknown }).storagePath;
    if (typeof rawStoragePath === 'string') {
      if (/(?:^|[\\/])partitions[\\/]for-me-owner(?:-[a-z0-9_-]+)?(?:[\\/]|$)/i.test(rawStoragePath)) {
        return true;
      }
      const tail = rawStoragePath.split(/[\\/]/).filter(Boolean).pop();
      if (tail && isPersonalOwnerPartitionName(`persist:${tail}`)) return true;
    }
  } catch {}
  return false;
}

export interface NetworkTrackerOptions {
  idleWindowMs?: number; // default 500ms
  maxCeilingMs?: number; // default 2000ms
  requireAttached?: boolean;
}
export interface NetworkTrackerStats {
  attachedTargetCount: number;
  listenerCount: number;
  inflightRequestCount: number;
}

const CRITICAL_RESOURCE_TYPES = new Set([
  'mainframe',
  'document',
  'stylesheet',
  'script',
  'font',
]);

interface AttachedTargetState {
  ready: Promise<void>;
  detach: () => void;
  disableNetwork?: () => Promise<void>;
  lastActivityAt: number;
}

/** One tracked first-party request that has not completed yet. */
export interface InflightRequestSnapshot {
  type: string;
  url: string;
  ageMs: number;
}

/**
 * Renders what a `network=false` settle gate is waiting on, for messages built
 * outside the port (visual compare and the Theme QA settle gate share it so the
 * same failure reads the same way in both).
 *
 * The empty case is worth stating rather than leaving blank: a network gate that
 * is open with nothing inflight is a lost completion event or a request that
 * finished after the ceiling, which is a different problem from a slow asset.
 */
export function formatInflightNote(inflight: readonly InflightRequestSnapshot[]): string {
  if (inflight.length === 0) {
    return '; network gate open with no first-party requests in flight (completion event lost or arrived after the ceiling)';
  }
  return `; inflight first-party requests: ${inflight.map((r) => `${r.type} ${r.url} (${r.ageMs}ms)`).join(', ')}`;
}

export class FirstPartyNetworkTracker {
  private inflightByTarget = new Map<string, Map<number | string, { type: string; url: string; startedAt: number }>>();
  private listenersByTarget = new Map<string, Set<() => void>>();
  private attachedTargets = new Map<string, AttachedTargetState>();
  private pendingDisables = new Map<string, Promise<void>>();
  private lastActivityAtByTarget = new Map<string, number>();
  private readonly networkLog: NetworkLogManager;

  /**
   * The request log is fed from the same CDP listener that counts inflight requests, so it sees
   * every request of an attached target (not just the first-party critical ones the settle gate
   * cares about) and outlives navigations: only closing the target drops it.
   */
  constructor(networkLog: NetworkLogManager = new NetworkLogManager()) {
    this.networkLog = networkLog;
  }

  public getNetworkLog(): NetworkLogManager {
    return this.networkLog;
  }

  public makeKey(tabId: string, paneId: string = 'desktop'): string {
    return `${tabId}:${paneId}`;
  }

  public isFirstPartyCritical(url: string, contextUrl: string, resourceType?: string): boolean {
    if (!url || typeof url !== 'string') return false;
    if (/stats\.hstatic\.net|tracking|beacon|analytics|telemetry|pixel|collect|clarity\.ms|facebook\.net|google-analytics/i.test(url)) {
      return false;
    }
    if (resourceType) {
      const normalizedType = resourceType.toLowerCase();
      if (!CRITICAL_RESOURCE_TYPES.has(normalizedType)) {
        return false;
      }
    }
    const originInfo = computeOrigin(url, contextUrl);
    if (originInfo.isFirstParty) return true;
    return THEME_ASSET_HOSTS.some((host) => originInfo.origin === host || originInfo.origin.endsWith(`.${host}`));
  }

  public onRequestStarted(
    tabId: string,
    paneId: string,
    requestId: number | string,
    url: string,
    contextUrl: string,
    resourceType?: string
  ): boolean {
    if (!this.isFirstPartyCritical(url, contextUrl, resourceType)) {
      return false;
    }
    const key = this.makeKey(tabId, paneId);
    let targetMap = this.inflightByTarget.get(key);
    if (!targetMap) {
      targetMap = new Map();
      this.inflightByTarget.set(key, targetMap);
    }
    const normalizedType = resourceType ? resourceType.toLowerCase() : '';
    const now = Date.now();
    targetMap.set(requestId, { type: normalizedType, url, startedAt: now });
    this.lastActivityAtByTarget.set(key, now);
    this.notifyStateChange(key);
    return true;
  }

  public onRequestFinished(tabId: string, paneId: string, requestId: number | string): void {
    const key = this.makeKey(tabId, paneId);
    const targetMap = this.inflightByTarget.get(key);
    if (targetMap && targetMap.delete(requestId)) {
      this.lastActivityAtByTarget.set(key, Date.now());
      this.notifyStateChange(key);
    }
  }

  /**
   * Reconciles top-level main-frame Document requests upon Electron load completion.
   * Retires only Document/MainFrame requests while strictly preserving Stylesheet,
   * Script, and Font gating.
   */
  public retireDocumentRequests(tabId: string, paneId: string = 'desktop'): void {
    const key = this.makeKey(tabId, paneId);
    const targetMap = this.inflightByTarget.get(key);
    if (!targetMap || targetMap.size === 0) return;
    let removed = false;
    for (const [reqId, entry] of targetMap.entries()) {
      if (entry.type === 'document' || entry.type === 'mainframe') {
        targetMap.delete(reqId);
        removed = true;
      }
    }
    if (removed) {
      this.lastActivityAtByTarget.set(key, Date.now());
      this.notifyStateChange(key);
    }
  }

  public getInflightCount(tabId: string, paneId: string = 'desktop'): number {
    const key = this.makeKey(tabId, paneId);
    const targetMap = this.inflightByTarget.get(key);
    if (!targetMap || targetMap.size === 0) return 0;
    const now = Date.now();
    let expired = false;
    for (const [reqId, entry] of targetMap.entries()) {
      if (now - entry.startedAt > 4000) {
        targetMap.delete(reqId);
        expired = true;
      }
    }
    if (expired) {
      this.lastActivityAtByTarget.set(key, now);
      this.notifyStateChange(key);
    }
    return targetMap.size;
  }

  public isAttached(tabId: string, paneId: string = 'desktop'): boolean {
    return this.attachedTargets.has(this.makeKey(tabId, paneId));
  }

  public getLastActivityAt(tabId: string, paneId: string = 'desktop'): number | undefined {
    return this.lastActivityAtByTarget.get(this.makeKey(tabId, paneId));
  }

  /**
   * Names what the settle gate is actually waiting on.
   *
   * Only first-party-critical resources are tracked (same-origin or theme-asset
   * hosts, and only document/stylesheet/script/font types), so a `network=false`
   * gate is a first-party asset that has not finished — never a third-party
   * beacon. Without the URLs there is no way to tell a slow theme script from a
   * request that will never complete, so this snapshot is attached to every
   * settle failure.
   */
  public getInflightSnapshot(
    tabId: string,
    paneId: string = 'desktop'
  ): InflightRequestSnapshot[] {
    const key = this.makeKey(tabId, paneId);
    const targetMap = this.inflightByTarget.get(key);
    if (!targetMap || targetMap.size === 0) return [];
    const now = Date.now();
    const snapshot: InflightRequestSnapshot[] = [];
    let expired = false;
    for (const [reqId, entry] of targetMap.entries()) {
      const ageMs = now - entry.startedAt;
      if (ageMs > 4000) {
        targetMap.delete(reqId);
        expired = true;
        continue;
      }
      snapshot.push({ type: entry.type, url: entry.url, ageMs });
    }
    if (expired) {
      this.lastActivityAtByTarget.set(key, now);
      this.notifyStateChange(key);
    }
    return snapshot.sort((a, b) => b.ageMs - a.ageMs);
  }
  public getStats(): NetworkTrackerStats {
    let listenerCount = 0;
    for (const listeners of this.listenersByTarget.values()) listenerCount += listeners.size;
    let inflightRequestCount = 0;
    for (const requests of this.inflightByTarget.values()) inflightRequestCount += requests.size;
    return {
      attachedTargetCount: this.attachedTargets.size,
      listenerCount,
      inflightRequestCount,
    };
  }

  public dispose(): void {
    for (const attached of this.attachedTargets.values()) {
      try { attached.detach(); } catch {}
    }
    this.attachedTargets.clear();
    this.pendingDisables.clear();
    this.listenersByTarget.clear();
    this.inflightByTarget.clear();
    this.lastActivityAtByTarget.clear();
  }

  /**
   * Resets active inflight tracking for a navigation/reload without detaching listeners.
   */
  public resetInflight(tabId: string, paneId: string = 'desktop'): void {
    const key = this.makeKey(tabId, paneId);
    this.lastActivityAtByTarget.set(key, Date.now());
    const targetMap = this.inflightByTarget.get(key);
    if (targetMap && targetMap.size > 0) {
      targetMap.clear();
      this.notifyStateChange(key);
    }
  }

  public isIdleDetachable(tabId: string, paneId: 'desktop' | 'mobile' = 'desktop', idleMs: number, now: number = Date.now()): boolean {
    const key = this.makeKey(tabId, paneId);
    if (!this.attachedTargets.has(key)) return false;
    const inflight = this.inflightByTarget.get(key)?.size ?? 0;
    if (inflight > 0) return false;
    const lastAt = this.lastActivityAtByTarget.get(key) ?? 0;
    return now - lastAt >= idleMs;
  }

  public listAttachedTargets(): Array<{ tabId: string; paneId: 'desktop' | 'mobile'; lastActivityAt: number; inflightCount: number }> {
    const out: Array<{ tabId: string; paneId: 'desktop' | 'mobile'; lastActivityAt: number; inflightCount: number }> = [];
    for (const key of this.attachedTargets.keys()) {
      const sep = key.lastIndexOf(':');
      const tabId = sep >= 0 ? key.slice(0, sep) : key;
      const rawPane = sep >= 0 ? key.slice(sep + 1) : 'desktop';
      const paneId: 'desktop' | 'mobile' = rawPane === 'mobile' ? 'mobile' : 'desktop';
      out.push({
        tabId,
        paneId,
        lastActivityAt: this.lastActivityAtByTarget.get(key) ?? 0,
        inflightCount: this.inflightByTarget.get(key)?.size ?? 0,
      });
    }
    return out;
  }

  /**
   * Full teardown of target state and debugger listeners upon tab close / WebContents destruction.
   */
  public detachTarget(tabId: string, paneId: string = 'desktop'): void {
    this.networkLog.onTargetDetached(tabId, paneId);
    const key = this.makeKey(tabId, paneId);
    this.inflightByTarget.delete(key);
    this.listenersByTarget.delete(key);
    this.lastActivityAtByTarget.delete(key);

    const attached = this.attachedTargets.get(key);
    if (attached) {
      this.attachedTargets.delete(key);
      try {
        attached.detach();
      } catch {}
      if (attached.disableNetwork) {
        const prevDisable = this.pendingDisables.get(key);
        const disableFn = attached.disableNetwork;
        const runDisable = prevDisable
          ? prevDisable.catch(() => {}).then(() => disableFn())
          : Promise.resolve(disableFn());
        const tracked = runDisable
          .catch(() => {})
          .finally(() => {
            if (this.pendingDisables.get(key) === tracked) {
              this.pendingDisables.delete(key);
            }
          });
        this.pendingDisables.set(key, tracked);
      }
    }
  }

  private notifyStateChange(key: string): void {
    const listeners = this.listenersByTarget.get(key);
    if (listeners) {
      for (const listener of Array.from(listeners)) {
        try {
          listener();
        } catch {}
      }
    }
  }

  public async awaitQuiescence(
    tabId: string,
    paneId: string = 'desktop',
    options: NetworkTrackerOptions = {},
    signal?: AbortSignal
  ): Promise<{ settled: boolean; durationMs: number; timedOut: boolean }> {
    const key = this.makeKey(tabId, paneId);

    if (options.requireAttached && !this.isAttached(tabId, paneId)) {
      throw new CapabilityError('TARGET_STALE', `FirstPartyNetworkTracker is not attached for target "${key}"`);
    }

    if (signal?.aborted) {
      throw new CapabilityError('WAIT_ABORTED', 'Network quiescence wait aborted');
    }

    const idleWindowMs = options.idleWindowMs ?? 500;
    const maxCeilingMs = options.maxCeilingMs ?? 2000;
    const startTime = Date.now();

    const { promise, resolve, reject } = Promise.withResolvers<{ settled: boolean; durationMs: number; timedOut: boolean }>();

    let debounceTimer: NodeJS.Timeout | null = null;
    let ceilingTimer: NodeJS.Timeout | null = null;
    let settled = false;

    const cleanup = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (ceilingTimer) {
        clearTimeout(ceilingTimer);
        ceilingTimer = null;
      }
      const listeners = this.listenersByTarget.get(key);
      if (listeners) {
        listeners.delete(onStateChange);
        if (listeners.size === 0) this.listenersByTarget.delete(key);
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ settled: true, durationMs: Date.now() - startTime, timedOut });
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CapabilityError('WAIT_ABORTED', 'Network quiescence wait aborted'));
    };

    const computeRemainingIdleMs = (): number => {
      if (idleWindowMs <= 0) return 0;
      const lastActivity = this.lastActivityAtByTarget.get(key);
      const referenceTime = lastActivity !== undefined ? lastActivity : startTime;
      const elapsed = Date.now() - referenceTime;
      return elapsed >= idleWindowMs ? 0 : idleWindowMs - elapsed;
    };

    const resetDebounce = () => {
      if (settled) return;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (this.getInflightCount(tabId, paneId) === 0) {
        const remainingMs = computeRemainingIdleMs();
        if (remainingMs <= 0) {
          finish(false);
          return;
        }
        debounceTimer = setTimeout(() => {
          if (!settled && this.getInflightCount(tabId, paneId) === 0) {
            const left = computeRemainingIdleMs();
            if (left <= 0) {
              finish(false);
            } else {
              resetDebounce();
            }
          }
        }, remainingMs);
      }
    };

    const onStateChange = () => {
      if (settled) return;
      resetDebounce();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let listeners = this.listenersByTarget.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listenersByTarget.set(key, listeners);
    }
    listeners.add(onStateChange);

    ceilingTimer = setTimeout(() => {
      finish(true);
    }, maxCeilingMs);

    resetDebounce();

    return promise;
  }

  /**
   * Ensures CDP network listeners are attached and enabled on a WebContents debugger exactly once.
   * Fails closed if debugger interface is unavailable or Network.enable rejects.
   */
  public async ensureAttached(
    tabId: string,
    paneId: string,
    wc: Electron.WebContents,
    getContextUrl: () => string
  ): Promise<void> {
    const key = this.makeKey(tabId, paneId);
    const existing = this.attachedTargets.get(key);
    if (existing) {
      return await existing.ready;
    }

    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
      throw new CapabilityError('TARGET_STALE', 'WebContents is destroyed or unavailable');
    }
    if (isPersonalOwnerWebContents(wc)) return;
    if (!wc.debugger) {
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Debugger interface is not available on WebContents');
    }

    const priorDisable = this.pendingDisables.get(key);
    let detached = false;
    let listenersBound = false;
    let networkEnableAttempted = false;

    const onMessage = (_event: unknown, method: string, params: any) => {
      if (typeof method === 'string' && method.startsWith('Network.')) {
        try { this.networkLog.onCdpEvent(tabId, paneId, method, params); } catch {}
      }
      if (method === 'Network.requestWillBeSent' && params) {
        const reqId = params.requestId;
        const url = params.request?.url || '';
        const resourceType = params.type || '';
        this.onRequestStarted(tabId, paneId, reqId, url, getContextUrl(), resourceType);
      } else if (
        (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') &&
        params
      ) {
        const reqId = params.requestId;
        this.onRequestFinished(tabId, paneId, reqId);
      }
    };

    const detach = () => {
      if (detached) return;
      detached = true;
      if (!listenersBound) return;
      listenersBound = false;
      try {
        wc.debugger.removeListener('message', onMessage);
      } catch {}
      try {
        wc.debugger.removeListener('detach', onDebuggerDetach);
      } catch {}
      try {
        wc.removeListener('destroyed', onWebContentsDestroyed);
      } catch {}
    };

    // Something else detached the debugger (an expired drain, a reset, a dispose): recording has
    // stopped. The log says so, and the target is forgotten so the next ensureAttached enables
    // Network again instead of returning the stale attachment.
    const onDebuggerDetach = (_event: unknown, reason?: unknown) => {
      if (this.attachedTargets.get(key)?.ready !== readyPromise) return;
      this.networkLog.markDetached(tabId, paneId, typeof reason === 'string' && reason ? reason : 'debugger detached');
      this.attachedTargets.delete(key);
      detach();
      this.resetInflight(tabId, paneId);
    };

    const onWebContentsDestroyed = () => {
      this.detachTarget(tabId, paneId);
    };

    const bindListeners = () => {
      if (listenersBound || detached) return;
      listenersBound = true;
      wc.debugger.on('message', onMessage);
      wc.once('destroyed', onWebContentsDestroyed);
      wc.debugger.on('detach', onDebuggerDetach);
    };

    let readyPromise!: Promise<void>;
    readyPromise = (async () => {
      if (priorDisable) {
        await priorDisable.catch(() => {});
        if (detached || this.attachedTargets.get(key)?.ready !== readyPromise) {
          return;
        }
      } else if (detached) {
        return;
      }
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) {
        throw new CapabilityError('TARGET_STALE', 'WebContents is destroyed or unavailable');
      }
      if (!wc.debugger.isAttached()) {
        try {
          wc.debugger.attach('1.3');
        } catch (err) {
          throw new CapabilityError(
            'TARGET_STALE',
            `Failed to attach debugger for first-party network tracking: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      bindListeners();

      try {
        networkEnableAttempted = true;
        await wc.debugger.sendCommand('Network.enable', {
          maxTotalBufferSize: 0,
          maxResourceBufferSize: 0,
          maxPostDataSize: 0,
        });
        if (detached || this.attachedTargets.get(key)?.ready !== readyPromise) {
          return;
        }
        this.networkLog.ensureTab(tabId, paneId);
        this.networkLog.markAttached(tabId, paneId);
        if (!this.lastActivityAtByTarget.has(key)) {
          this.lastActivityAtByTarget.set(key, Date.now());
        }
      } catch (err) {
        throw new CapabilityError(
          'TARGET_STALE',
          `Failed to enable CDP Network domain on target WebContents: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    })();

    const disableNetwork = async (): Promise<void> => {
      try {
        if (!networkEnableAttempted) return;
        if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
        if (wc.debugger && (typeof wc.debugger.isAttached !== 'function' || wc.debugger.isAttached())) {
          await wc.debugger.sendCommand('Network.disable');
        }
      } catch {}
    };

    this.attachedTargets.set(key, {
      ready: readyPromise,
      detach,
      disableNetwork,
      lastActivityAt: Date.now(),
    });

    try {
      await readyPromise;
    } catch (err) {
      detach();
      if (this.attachedTargets.get(key)?.ready === readyPromise) {
        this.attachedTargets.delete(key);
      }
      throw err;
    }
  }
}
