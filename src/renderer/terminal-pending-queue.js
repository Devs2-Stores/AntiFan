(function () {
'use strict';
var exports = {};
var module = { exports: exports };
"use strict";
/**
 * Bounded per-pane pending output queue for hidden terminals.
 *
 * When a pooled terminal pane is hidden (not `.active`), the renderer skips
 * xterm parsing/painting while still acknowledging incoming chunks for daemon
 * backpressure. Buffering contiguous seq-ordered chunks up to a strict 1 MiB
 * character cap allows tab switches to replay only the missing delta instead
 * of resetting xterm and re-parsing up to 2 MiB from `getFullBuffer`.
 *
 * If any chunk overflows the cap, arrives truncated (e.g., throttled activity
 * envelope), lacks valid sequence metadata, or leaves a seq gap relative to
 * the pane's rendered cursor, the queue invalidates and immediately drops its
 * buffered strings so the caller falls back cleanly to `atomicHydratePane`.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.TerminalPendingQueue = exports.ACTIVITY_TRUNCATION_THRESHOLD_CHARS = exports.DEFAULT_MAX_PENDING_CHARS = void 0;
exports.DEFAULT_MAX_PENDING_CHARS = 1024 * 1024; // 1 MiB characters per hidden pane
// Main's `TERMINAL_ACTIVITY_DATA_TAIL_CHARS` is 4096 and surrogate-pair
// alignment can trim 1 leading low surrogate, so any activity envelope of
// length >= 4095 may have dropped older output from its head.
exports.ACTIVITY_TRUNCATION_THRESHOLD_CHARS = 4095;
class TerminalPendingQueue {
    maxChars;
    chunks = [];
    _totalChars = 0;
    _invalidReason = null;
    _highWaterSeq = 0;
    _isSorted = true;
    constructor(maxChars = exports.DEFAULT_MAX_PENDING_CHARS) {
        this.maxChars =
            typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 0
                ? Math.floor(maxChars)
                : exports.DEFAULT_MAX_PENDING_CHARS;
    }
    get totalChars() {
        return this._totalChars;
    }
    get size() {
        return this.chunks.length;
    }
    get overflowed() {
        return this._invalidReason === 'overflow';
    }
    get invalidReason() {
        return this._invalidReason;
    }
    get highWaterSeq() {
        return this._highWaterSeq;
    }
    get isEmpty() {
        return this.chunks.length === 0 && this._invalidReason === null;
    }
    /**
     * Mark the queue non-contiguous/unusable until the next drain or clear, and
     * immediately release buffered chunk strings so hidden tabs hold zero memory
     * once full rehydration is inevitable.
     */
    invalidate(reason = 'invalidated') {
        if (this._invalidReason === null) {
            this._invalidReason = reason;
        }
        if (reason === 'generation') {
            this._highWaterSeq = 0;
        }
        this.chunks = [];
        this._totalChars = 0;
        this._isSorted = true;
    }
    clear() {
        this.chunks = [];
        this._totalChars = 0;
        this._invalidReason = null;
        this._highWaterSeq = 0;
        this._isSorted = true;
    }
    enqueue(chunk) {
        const rawSeq = chunk && typeof chunk.seq === 'number' && Number.isFinite(chunk.seq)
            ? Math.floor(chunk.seq)
            : 0;
        const rawFrom = chunk ? chunk.fromSeq : undefined;
        const rawThrough = chunk ? chunk.throughSeq : undefined;
        const startSeq = typeof rawFrom === 'number' && Number.isFinite(rawFrom) && rawFrom > 0
            ? Math.floor(rawFrom)
            : rawSeq;
        const endSeq = typeof rawThrough === 'number' && Number.isFinite(rawThrough) && rawThrough > 0
            ? Math.floor(rawThrough)
            : rawSeq;
        const data = chunk && typeof chunk.data === 'string' ? chunk.data : '';
        if (endSeq > this._highWaterSeq) {
            this._highWaterSeq = endSeq;
        }
        if (this._invalidReason !== null) {
            return {
                accepted: false,
                overflowed: this._invalidReason === 'overflow',
                invalidReason: this._invalidReason,
                totalChars: 0,
                chunkCount: 0,
            };
        }
        if (chunk && chunk.truncated === true) {
            this.invalidate('truncated');
            return {
                accepted: false,
                overflowed: false,
                invalidReason: this._invalidReason,
                totalChars: 0,
                chunkCount: 0,
            };
        }
        if (startSeq <= 0 || endSeq <= 0 || endSeq < startSeq) {
            this.invalidate('unsequenced');
            return {
                accepted: false,
                overflowed: false,
                invalidReason: this._invalidReason,
                totalChars: 0,
                chunkCount: 0,
            };
        }
        const last = this.chunks[this.chunks.length - 1];
        if (last && last.startSeq === startSeq && last.endSeq === endSeq) {
            return {
                accepted: true,
                overflowed: false,
                invalidReason: null,
                totalChars: this._totalChars,
                chunkCount: this.chunks.length,
            };
        }
        if (this._totalChars + data.length > this.maxChars) {
            this.invalidate('overflow');
            return {
                accepted: false,
                overflowed: true,
                invalidReason: this._invalidReason,
                totalChars: 0,
                chunkCount: 0,
            };
        }
        if (data.length === 0 && last && last.endSeq + 1 === startSeq) {
            last.endSeq = endSeq;
            return {
                accepted: true,
                overflowed: false,
                invalidReason: null,
                totalChars: this._totalChars,
                chunkCount: this.chunks.length,
            };
        }
        if (last &&
            (startSeq < last.startSeq || (startSeq === last.startSeq && endSeq < last.endSeq))) {
            this._isSorted = false;
        }
        this.chunks.push({ startSeq, endSeq, data });
        this._totalChars += data.length;
        return {
            accepted: true,
            overflowed: false,
            invalidReason: null,
            totalChars: this._totalChars,
            chunkCount: this.chunks.length,
        };
    }
    drain(baseSeq) {
        const startCursor = typeof baseSeq === 'number' && Number.isFinite(baseSeq) && baseSeq > 0
            ? Math.floor(baseSeq)
            : 0;
        const invalidReason = this._invalidReason;
        const entries = this.chunks;
        const isSorted = this._isSorted;
        this.clear();
        if (invalidReason !== null) {
            return {
                ok: false,
                reason: invalidReason,
                data: '',
                throughSeq: startCursor,
                chunkCount: 0,
                charCount: 0,
            };
        }
        if (entries.length === 0) {
            return {
                ok: true,
                reason: 'contiguous',
                data: '',
                throughSeq: startCursor,
                chunkCount: 0,
                charCount: 0,
            };
        }
        if (!isSorted) {
            entries.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
        }
        let cursor = startCursor;
        const parts = [];
        let appliedChunks = 0;
        let charCount = 0;
        for (const entry of entries) {
            if (entry.endSeq <= cursor) {
                continue;
            }
            if (entry.startSeq > cursor + 1) {
                return {
                    ok: false,
                    reason: 'gap',
                    data: '',
                    throughSeq: startCursor,
                    chunkCount: 0,
                    charCount: 0,
                };
            }
            if (entry.startSeq <= cursor) {
                // Coalesced range straddles the rendered cursor; splitting the payload
                // by seq is unsafe, so let the caller fall back to full hydration.
                return {
                    ok: false,
                    reason: 'gap',
                    data: '',
                    throughSeq: startCursor,
                    chunkCount: 0,
                    charCount: 0,
                };
            }
            if (entry.data.length > 0) {
                parts.push(entry.data);
                charCount += entry.data.length;
            }
            cursor = entry.endSeq;
            appliedChunks += 1;
        }
        return {
            ok: true,
            reason: 'contiguous',
            data: parts.join(''),
            throughSeq: cursor,
            chunkCount: appliedChunks,
            charCount,
        };
    }
}
exports.TerminalPendingQueue = TerminalPendingQueue;
//# sourceMappingURL=terminal-pending-queue.js.map
window.TerminalPendingQueue = exports.TerminalPendingQueue;
window.DEFAULT_MAX_PENDING_CHARS = exports.DEFAULT_MAX_PENDING_CHARS;
window.ACTIVITY_TRUNCATION_THRESHOLD_CHARS = exports.ACTIVITY_TRUNCATION_THRESHOLD_CHARS;
})();
