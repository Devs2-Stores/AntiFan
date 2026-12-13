(function () {
'use strict';
var exports = {};
var module = { exports: exports };
"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.TerminalWebglLru = exports.WEBGL_LOG_PREFIX = exports.DEFAULT_MAX_BACKOFF_MS = exports.DEFAULT_CONTEXT_LOSS_BACKOFF_MS = exports.DEFAULT_MAX_CONTEXT_LOSS_RETRIES = exports.DEFAULT_MAX_WEBGL_CONTEXTS = void 0;
exports.DEFAULT_MAX_WEBGL_CONTEXTS = 8;
exports.DEFAULT_MAX_CONTEXT_LOSS_RETRIES = 3;
exports.DEFAULT_CONTEXT_LOSS_BACKOFF_MS = 250;
exports.DEFAULT_MAX_BACKOFF_MS = 30_000;
exports.WEBGL_LOG_PREFIX = '[terminal-webgl]';
function clampNonNegativeInt(value, fallback, minimum) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.max(minimum, Math.floor(value));
}
function safeDispose(addon) {
    if (!addon)
        return;
    try {
        addon.dispose();
    }
    catch {
        // Disposing an already-torn-down WebGL addon must never break caller teardown.
    }
}
function safeOnAddonChange(adapter, addon) {
    if (!adapter.onAddonChange)
        return;
    try {
        adapter.onAddonChange(addon);
    }
    catch {
        // Keep LRU bookkeeping consistent even if a pane callback fails.
    }
}
function formatErrorReason(err) {
    if (err instanceof Error && err.message)
        return err.message;
    if (typeof err === 'string' && err)
        return err;
    try {
        return String(err);
    }
    catch {
        return 'unknown error';
    }
}
class TerminalWebglLru {
    maxContexts;
    maxRetries;
    baseBackoffMs;
    maxBackoffMs;
    warnFn;
    scheduleFn;
    cancelFn;
    records = new Map();
    // Oldest live context is first in Map iteration order; newest is last.
    liveOrder = new Map();
    lastLiveId = null;
    constructor(options = {}) {
        this.maxContexts = clampNonNegativeInt(options.maxContexts, exports.DEFAULT_MAX_WEBGL_CONTEXTS, 1);
        this.maxRetries = clampNonNegativeInt(options.maxRetries, exports.DEFAULT_MAX_CONTEXT_LOSS_RETRIES, 0);
        this.baseBackoffMs = clampNonNegativeInt(options.baseBackoffMs, exports.DEFAULT_CONTEXT_LOSS_BACKOFF_MS, 0);
        this.maxBackoffMs = clampNonNegativeInt(options.maxBackoffMs, Math.max(this.baseBackoffMs, exports.DEFAULT_MAX_BACKOFF_MS), this.baseBackoffMs);
        this.warnFn = options.warn ?? ((message) => console.warn(message));
        this.scheduleFn = options.schedule ?? ((fn, delayMs) => globalThis.setTimeout(fn, delayMs));
        this.cancelFn = options.cancel ?? ((handle) => {
            globalThis.clearTimeout(handle);
        });
    }
    get size() {
        return this.liveOrder.size;
    }
    has(id) {
        return this.liveOrder.has(id);
    }
    getAddon(id) {
        return this.records.get(id)?.addon ?? null;
    }
    getLiveIds() {
        return Array.from(this.liveOrder.keys());
    }
    isDomFallback(id) {
        return this.records.get(id)?.domFallback ?? false;
    }
    getRetryCount(id) {
        return this.records.get(id)?.retryCount ?? 0;
    }
    isPendingRetry(id) {
        return (this.records.get(id)?.retryTimer ?? null) !== null;
    }
    backoffDelayMs(attempt) {
        const exp = Math.min(Math.max(0, Math.floor(attempt) - 1), 20);
        return Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, exp));
    }
    acquire(id, adapter) {
        if (!id)
            return null;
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
        }
        else {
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
    markHidden(id) {
        const record = this.records.get(id);
        if (!record)
            return;
        record.visible = false;
        this.cancelRetry(record);
    }
    /**
     * Disposes live WebGL addons on all currently hidden panes while preserving their
     * records so the next `acquire()` on tab switch reattaches cleanly. Used when the
     * host window is minimized/occluded to free GPU memory on constrained machines.
     */
    evictHidden() {
        if (this.liveOrder.size === 0)
            return 0;
        let victims = null;
        for (const record of this.liveOrder.values()) {
            if (!record.visible && record.addon !== null) {
                if (victims === null)
                    victims = [];
                victims.push(record);
            }
        }
        if (victims === null)
            return 0;
        for (let i = 0; i < victims.length; i += 1) {
            this.evictRecord(victims[i]);
        }
        return victims.length;
    }
    /**
     * Shrinks the live WebGL context count down to `maxLive` (evicting hidden panes first,
     * then oldest visible panes if still above target). Intended for 16 GB RAM pressure relief
     * without recreating the LRU or losing per-pane retry/DOM-fallback state.
     */
    trimTo(maxLive) {
        const target = clampNonNegativeInt(maxLive, this.maxContexts, 0);
        let evicted = 0;
        while (this.liveOrder.size > target) {
            const victim = this.pickEvictionCandidate('');
            if (!victim)
                break;
            this.evictRecord(victim);
            evicted += 1;
        }
        return evicted;
    }
    handleContextLoss(id, lostAddon) {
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
            this.safeWarn(`${exports.WEBGL_LOG_PREFIX} context lost on hidden pane ${id}; will reattach when shown`);
            return;
        }
        if (record.retryCount >= this.maxRetries) {
            record.domFallback = true;
            this.safeWarn(`${exports.WEBGL_LOG_PREFIX} context lost on pane ${id}; exceeded ${this.maxRetries} retries, falling back to DOM renderer`);
            return;
        }
        record.retryCount += 1;
        const delayMs = this.backoffDelayMs(record.retryCount);
        this.safeWarn(`${exports.WEBGL_LOG_PREFIX} context lost on pane ${id}; scheduling reattach ${record.retryCount}/${this.maxRetries} in ${delayMs}ms`);
        this.scheduleRetry(record, delayMs);
    }
    release(id) {
        const record = this.records.get(id);
        if (!record)
            return false;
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
    disposeAll() {
        for (const id of Array.from(this.records.keys())) {
            this.release(id);
        }
    }
    attachInternal(record, isRetry) {
        this.evictToCapacityFor(record.id);
        let syncLostFired = false;
        let syncLostAddon = null;
        let returnedAddon = null;
        const onLoss = (lostAddon) => {
            if (returnedAddon === null) {
                syncLostFired = true;
                syncLostAddon = lostAddon;
                return;
            }
            this.handleContextLoss(record.id, lostAddon);
        };
        try {
            returnedAddon = record.adapter.attach(onLoss);
        }
        catch (err) {
            if (syncLostFired && syncLostAddon) {
                safeDispose(syncLostAddon);
            }
            const reason = formatErrorReason(err);
            if (!isRetry) {
                record.domFallback = true;
                this.safeWarn(`${exports.WEBGL_LOG_PREFIX} attach failed on pane ${record.id}: ${reason}; falling back to DOM renderer`);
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
            if (!victim)
                break;
            this.evictRecord(victim);
        }
        return { addon: returnedAddon };
    }
    runScheduledRetry(id, expectedToken) {
        const record = this.records.get(id);
        if (!record || record.retryToken !== expectedToken)
            return;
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
            this.safeWarn(`${exports.WEBGL_LOG_PREFIX} reattach ${failedAttempt}/${this.maxRetries} failed on pane ${id}${reasonSuffix}; scheduling reattach ${record.retryCount}/${this.maxRetries} in ${delayMs}ms`);
            this.scheduleRetry(record, delayMs);
            return;
        }
        record.domFallback = true;
        this.safeWarn(`${exports.WEBGL_LOG_PREFIX} reattach ${record.retryCount}/${this.maxRetries} failed on pane ${id}${reasonSuffix}; exceeded ${this.maxRetries} retries, falling back to DOM renderer`);
    }
    scheduleRetry(record, delayMs) {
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
    cancelRetry(record) {
        record.retryToken += 1;
        const pending = record.retryTimer;
        record.retryTimer = null;
        if (pending !== null) {
            try {
                this.cancelFn(pending.handle);
            }
            catch {
                // Ignore timer cancellation errors from torn-down environments.
            }
        }
    }
    deleteLive(id) {
        this.liveOrder.delete(id);
        if (this.lastLiveId === id) {
            this.lastLiveId = null;
        }
    }
    touchLive(id, record) {
        if (this.lastLiveId === id && this.liveOrder.has(id)) {
            return;
        }
        this.liveOrder.delete(id);
        this.liveOrder.set(id, record);
        this.lastLiveId = id;
    }
    evictToCapacityFor(targetId) {
        const reserve = this.liveOrder.has(targetId) ? 0 : 1;
        while (this.liveOrder.size + reserve > this.maxContexts) {
            const victim = this.pickEvictionCandidate(targetId);
            if (!victim)
                break;
            this.evictRecord(victim);
        }
    }
    pickEvictionCandidate(excludeId) {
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
    evictRecord(victim) {
        const addon = victim.addon;
        this.deleteLive(victim.id);
        victim.addon = null;
        safeOnAddonChange(victim.adapter, null);
        safeDispose(addon);
    }
    safeWarn(message) {
        try {
            this.warnFn(message);
        }
        catch {
            // Never let logging failures break renderer control flow.
        }
    }
}
exports.TerminalWebglLru = TerminalWebglLru;
//# sourceMappingURL=terminal-webgl-lru.js.map
window.TerminalWebglLru = exports.TerminalWebglLru;
})();
