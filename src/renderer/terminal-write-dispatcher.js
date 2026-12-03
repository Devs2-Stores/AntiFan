var exports = exports || {};
var module = { exports: exports };
"use strict";
/**
 * AntiFan Terminal High-Throughput Write Dispatcher
 *
 * Implements:
 * 1. Interactive Fast-Path: 0ms latency for small interactive chunks (<= 256 UTF-16 code units) when idle.
 * 2. In-Flight Backpressure Guard: Guarantees strict FIFO ordering with zero interleaving during async xterm parser ticks.
 * 3. 16K Bounded Slicing & Frame Budget Yielding: Drains up to 16K UTF-16 code units per xterm.write slice,
 *    schedules the next slice via MessageChannel.postMessage as soon as xterm's write callback fires, and
 *    yields to requestAnimationFrame once cumulative work within a frame reaches the frame time budget (8 ms).
 * 4. Queue Cap & Overflow Callback: Bounds queued characters per terminal (8 MiB by default) and notifies the
 *    caller to trigger authoritative resync instead of growing unboundedly.
 * 5. Paint Coalescing: a target with `coalesceMs > 0` (a visible pane the user is not driving) starts at most
 *    one drain per window, so N streaming background panes cost N paints per window instead of one per chunk.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.globalTerminalWriteDispatcher = exports.TerminalWriteDispatcher = exports.FAST_PATH_MAX_CHARS = exports.DEFAULT_MAX_QUEUE_CHARS = exports.DEFAULT_FRAME_BUDGET_MS = exports.MAX_FRAME_WRITE_BYTES = exports.MAX_SLICE_WRITE_CHARS = void 0;
exports.getUtf8ByteLength = getUtf8ByteLength;
exports.sliceUtf8Bytes = sliceUtf8Bytes;
exports.MAX_SLICE_WRITE_CHARS = 16384; // 16K UTF-16 code units per xterm.write slice
exports.MAX_FRAME_WRITE_BYTES = exports.MAX_SLICE_WRITE_CHARS; // Back-compat alias
exports.DEFAULT_FRAME_BUDGET_MS = 8; // Max cumulative write work per frame before yielding to rAF paint
exports.DEFAULT_MAX_QUEUE_CHARS = 8 * 1024 * 1024; // 8 MiB UTF-16 code units cap per terminal
exports.FAST_PATH_MAX_CHARS = 256; // 0ms fast-path threshold for small idle interactive chunks
function setPortRef(channel, active) {
    if (!channel)
        return;
    const ports = [
        channel.port1,
        channel.port2,
    ];
    for (const port of ports) {
        if (active) {
            port.ref?.();
        }
        else {
            port.unref?.();
        }
    }
}
/**
 * Accurately measures the UTF-8 byte length of a string by iterating code points.
 */
function getUtf8ByteLength(str) {
    if (!str)
        return 0;
    let bytes = 0;
    const len = str.length;
    for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        if (code <= 0x7f) {
            bytes += 1;
        }
        else if (code <= 0x7ff) {
            bytes += 2;
        }
        else if (code >= 0xd800 && code <= 0xdbff) {
            if (i + 1 < len) {
                const next = str.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4;
                    i++;
                    continue;
                }
            }
            bytes += 3;
        }
        else {
            bytes += 3;
        }
    }
    return bytes;
}
/**
 * Safely slices a string so its UTF-8 encoded byte length does not exceed maxBytes.
 * Iterates full Unicode code points, strictly guaranteeing that:
 * 1. No multibyte code points, surrogate pairs, or emoji sequences are split in half.
 * 2. head + tail === str exactly (zero data loss, no U+FFFD corruption).
 * 3. bytes <= maxBytes.
 */
function sliceUtf8Bytes(str, maxBytes) {
    if (!str || maxBytes <= 0) {
        return { head: '', tail: str || '', bytes: 0 };
    }
    let accumulatedBytes = 0;
    let charCount = 0;
    const len = str.length;
    for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        let charBytes = 1;
        let codeUnits = 1;
        if (code <= 0x7f) {
            charBytes = 1;
            codeUnits = 1;
        }
        else if (code <= 0x7ff) {
            charBytes = 2;
            codeUnits = 1;
        }
        else if (code >= 0xd800 && code <= 0xdbff) {
            if (i + 1 < len) {
                const next = str.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    charBytes = 4;
                    codeUnits = 2;
                }
                else {
                    charBytes = 3;
                    codeUnits = 1;
                }
            }
            else {
                charBytes = 3;
                codeUnits = 1;
            }
        }
        else {
            charBytes = 3;
            codeUnits = 1;
        }
        if (accumulatedBytes + charBytes > maxBytes) {
            break;
        }
        accumulatedBytes += charBytes;
        charCount += codeUnits;
        if (codeUnits === 2) {
            i++;
        }
    }
    const head = str.slice(0, charCount);
    const tail = str.slice(charCount);
    return { head, tail, bytes: accumulatedBytes };
}
class TerminalWriteDispatcher {
    requestFrame;
    cancelFrame;
    scheduleImmediate;
    cancelImmediate;
    now;
    scheduleTimeout;
    cancelTimeout;
    activeFrames = new Map();
    pendingImmediates = new Map();
    fallbackImmediateTimers = new Map();
    immediateChannel = undefined;
    nextFrameId = 0;
    nextImmediateId = 0;
    frameWindowResetMs;
    maxSliceChars;
    maxFrameBytes;
    frameBudgetMs;
    maxQueueChars;
    constructor(options) {
        this.maxSliceChars = options?.maxSliceChars ?? options?.maxFrameBytes ?? exports.MAX_SLICE_WRITE_CHARS;
        this.maxFrameBytes = this.maxSliceChars;
        this.frameBudgetMs = options?.frameBudgetMs ?? exports.DEFAULT_FRAME_BUDGET_MS;
        this.maxQueueChars = options?.maxQueueChars ?? exports.DEFAULT_MAX_QUEUE_CHARS;
        this.frameWindowResetMs = Math.max(16, this.frameBudgetMs * 2);
        this.now =
            options?.now ??
                (() => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()));
        this.scheduleTimeout = options?.scheduleTimeout ?? ((cb, delayMs) => setTimeout(cb, delayMs));
        this.cancelTimeout = options?.cancelTimeout ?? ((id) => clearTimeout(id));
        if (options?.requestFrame) {
            this.requestFrame = options.requestFrame;
        }
        else if (typeof requestAnimationFrame === 'function') {
            this.requestFrame = (cb) => {
                const handle = ++this.nextFrameId;
                let fired = false;
                let timeoutId = null;
                const rafId = requestAnimationFrame(() => {
                    if (!fired) {
                        fired = true;
                        this.activeFrames.delete(handle);
                        if (timeoutId !== null)
                            clearTimeout(timeoutId);
                        cb();
                    }
                });
                // Skip the 16ms fallback timer when the document is hidden so an occluded/minimized
                // window never pumps synthetic 60Hz timers in the background.
                const isDocHidden = typeof document !== 'undefined' && Boolean(document.hidden);
                if (!isDocHidden) {
                    timeoutId = setTimeout(() => {
                        if (!fired) {
                            fired = true;
                            this.activeFrames.delete(handle);
                            try {
                                cancelAnimationFrame(rafId);
                            }
                            catch { }
                            cb();
                        }
                    }, 16);
                }
                this.activeFrames.set(handle, { rafId, timeoutId });
                return handle;
            };
        }
        else {
            this.requestFrame = (cb) => setTimeout(cb, 16);
        }
        if (options?.cancelFrame) {
            this.cancelFrame = options.cancelFrame;
        }
        else if (typeof cancelAnimationFrame === 'function') {
            this.cancelFrame = (id) => {
                const frame = this.activeFrames.get(id);
                if (frame) {
                    this.activeFrames.delete(id);
                    try {
                        cancelAnimationFrame(frame.rafId);
                    }
                    catch { }
                    clearTimeout(frame.timeoutId);
                }
                else {
                    try {
                        cancelAnimationFrame(id);
                    }
                    catch { }
                }
            };
        }
        else {
            this.cancelFrame = (id) => clearTimeout(id);
        }
        if (options?.scheduleImmediate) {
            this.scheduleImmediate = options.scheduleImmediate;
            this.cancelImmediate = options.cancelImmediate ?? (() => { });
        }
        else {
            this.scheduleImmediate = (cb) => {
                const channel = this.ensureImmediateChannel();
                if (channel) {
                    const id = ++this.nextImmediateId;
                    this.pendingImmediates.set(id, cb);
                    setPortRef(channel, true);
                    try {
                        channel.port2.postMessage(id);
                        return id;
                    }
                    catch {
                        this.pendingImmediates.delete(id);
                        if (this.pendingImmediates.size === 0) {
                            setPortRef(channel, false);
                        }
                    }
                }
                const id = ++this.nextImmediateId;
                const timerId = setTimeout(() => {
                    this.fallbackImmediateTimers.delete(id);
                    cb();
                }, 0);
                this.fallbackImmediateTimers.set(id, timerId);
                return id;
            };
            this.cancelImmediate = (id) => {
                if (this.pendingImmediates.delete(id) && this.pendingImmediates.size === 0) {
                    setPortRef(this.immediateChannel ?? null, false);
                }
                const timerId = this.fallbackImmediateTimers.get(id);
                if (timerId !== undefined) {
                    this.fallbackImmediateTimers.delete(id);
                    clearTimeout(timerId);
                }
            };
        }
    }
    ensureImmediateChannel() {
        if (this.immediateChannel !== undefined) {
            return this.immediateChannel;
        }
        if (typeof MessageChannel !== 'function') {
            this.immediateChannel = null;
            return null;
        }
        try {
            const channel = new MessageChannel();
            channel.port1.onmessage = (event) => {
                const id = typeof event?.data === 'number' ? event.data : -1;
                const cb = this.pendingImmediates.get(id);
                if (cb) {
                    this.pendingImmediates.delete(id);
                }
                if (this.pendingImmediates.size === 0) {
                    setPortRef(channel, false);
                }
                if (cb) {
                    cb();
                }
            };
            setPortRef(channel, false);
            this.immediateChannel = channel;
        }
        catch {
            this.immediateChannel = null;
        }
        return this.immediateChannel;
    }
    resetFrameBudgetIfIdle(target, now) {
        // Only reset after a genuine idle gap since the last slice completed, so a slow
        // single slice (> 16ms) cannot mistake its own execution time for an idle frame.
        if (target.lastWorkEndTime !== null && now - target.lastWorkEndTime >= this.frameWindowResetMs) {
            target.frameWorkMs = 0;
            target.frameBudgetAnchor = null;
            target.lastWorkEndTime = null;
        }
    }
    hasExhaustedFrameBudget(target, now) {
        if (this.frameBudgetMs <= 0) {
            return target.frameBudgetAnchor !== null;
        }
        if (target.frameBudgetAnchor === null) {
            return false;
        }
        const wallElapsed = Math.max(0, now - target.frameBudgetAnchor);
        return target.frameWorkMs >= this.frameBudgetMs || wallElapsed >= this.frameBudgetMs;
    }
    scheduleSliceFlush(target) {
        const gen = target.writeGeneration;
        let fired = false;
        const handle = this.scheduleImmediate(() => {
            fired = true;
            target.writeSliceId = null;
            if (target.writeGeneration !== gen)
                return;
            this.flushWrite(target);
        });
        if (!fired && target.writeGeneration === gen) {
            target.writeSliceId = handle;
        }
    }
    scheduleFrameFlush(target) {
        const gen = target.writeGeneration;
        let fired = false;
        const handle = this.requestFrame(() => {
            fired = true;
            target.writeRafId = null;
            if (target.writeGeneration !== gen)
                return;
            target.frameWorkMs = 0;
            target.frameBudgetAnchor = null;
            target.lastWorkEndTime = null;
            this.flushWrite(target);
        });
        if (!fired && target.writeGeneration === gen) {
            target.writeRafId = handle;
        }
    }
    scheduleCoalescedFlush(target, delayMs) {
        const gen = target.writeGeneration;
        target.coalesceTimerId = this.scheduleTimeout(() => {
            target.coalesceTimerId = null;
            if (target.writeGeneration !== gen)
                return;
            target.lastCoalescedFlushAt = this.now();
            this.flushWrite(target);
        }, delayMs);
    }
    /**
     * Sets the paint window for a target; 0 restores immediate delivery. Dropping the window
     * releases what it was holding right away, so a pane the user returns to is current.
     */
    setCoalesce(target, coalesceMs) {
        if (!target)
            return;
        const next = Number.isFinite(coalesceMs) && coalesceMs > 0 ? coalesceMs : 0;
        if (target.coalesceMs === next)
            return;
        target.coalesceMs = next;
        if (next > 0 || target.coalesceTimerId === null)
            return;
        this.cancelTimeout(target.coalesceTimerId);
        target.coalesceTimerId = null;
        if (!target.paused && !target.isWriting && target.writeQueue.length > 0 && target.writeRafId === null && target.writeSliceId === null) {
            this.scheduleSliceFlush(target);
        }
    }
    /**
     * Pauses or resumes draining writes for a target without discarding buffered chunks.
     * While paused (e.g. minimized or occluded window), incoming writes stay queued in memory
     * with zero xterm.write(), rAF, or timer wakeups; unpausing immediately flushes pending output.
     */
    setPaused(target, paused) {
        if (!target)
            return;
        const next = Boolean(paused);
        if (target.paused === next)
            return;
        target.paused = next;
        if (next) {
            if (target.writeRafId !== null) {
                this.cancelFrame(target.writeRafId);
                target.writeRafId = null;
            }
            if (target.writeSliceId !== null) {
                this.cancelImmediate(target.writeSliceId);
                target.writeSliceId = null;
            }
            if (target.coalesceTimerId !== null) {
                this.cancelTimeout(target.coalesceTimerId);
                target.coalesceTimerId = null;
            }
            return;
        }
        if (!target.isWriting && target.writeQueue.length > 0 && target.writeRafId === null && target.writeSliceId === null && target.coalesceTimerId === null) {
            this.scheduleSliceFlush(target);
        }
    }
    createTarget(term, onPostWrite, onOverflow) {
        return {
            term,
            writeQueue: [],
            queueByteLength: 0,
            isWriting: false,
            writeRafId: null,
            writeSliceId: null,
            writeGeneration: 0,
            frameWorkMs: 0,
            frameBudgetAnchor: null,
            lastWorkEndTime: null,
            coalesceMs: 0,
            coalesceTimerId: null,
            lastCoalescedFlushAt: null,
            paused: false,
            onPostWrite,
            onOverflow,
        };
    }
    queueWrite(target, chunk) {
        if (!target || !chunk)
            return;
        // Budget in UTF-16 code units (chunk.length): an O(1) measure that tracks
        // parser cost closely enough for frame budgeting without an O(n) UTF-8 scan.
        const chunkChars = chunk.length;
        if (this.maxQueueChars > 0 && target.queueByteLength + chunkChars > this.maxQueueChars) {
            outputHealth.capHits += 1;
            const info = {
                queuedChars: target.queueByteLength,
                incomingChars: chunkChars,
                maxQueueChars: this.maxQueueChars,
            };
            // Cancel pending/in-flight writes before notifying overflow so stale callbacks
            // cannot emit out-of-date acks or interleave while the caller resyncs.
            this.cancel(target);
            try {
                target.onOverflow?.(info);
            }
            catch { }
            return;
        }
        target.writeQueue.push(chunk);
        target.queueByteLength += chunkChars;
        // Hold writes while paused (minimized/occluded) with zero timers or xterm paints.
        if (target.paused) {
            return;
        }
        // If a write is currently in-flight in xterm, let the in-flight callback drain the queue to maintain strict FIFO
        if (target.isWriting) {
            return;
        }
        // A coalescing target starts at most one drain per window: the first chunk after a
        // quiet window paints at once, later ones wait for the window to reopen and drain together.
        if (target.coalesceMs > 0) {
            if (target.coalesceTimerId !== null || target.writeRafId !== null || target.writeSliceId !== null) {
                return;
            }
            const now = this.now();
            const waitMs = target.lastCoalescedFlushAt === null ? 0 : target.lastCoalescedFlushAt + target.coalesceMs - now;
            if (waitMs > 0) {
                this.scheduleCoalescedFlush(target, waitMs);
                return;
            }
            target.lastCoalescedFlushAt = now;
        }
        // Fast-path: single small interactive keystroke/chunk (<= 256 chars) when idle -> flush immediately (0ms latency)
        if (target.writeQueue.length === 1 &&
            target.queueByteLength <= exports.FAST_PATH_MAX_CHARS &&
            target.writeRafId === null &&
            target.writeSliceId === null) {
            this.flushWrite(target);
            return;
        }
        // Preserve any already-scheduled frame yield or pending slice drain
        if (target.writeRafId !== null || target.writeSliceId !== null) {
            return;
        }
        const now = this.now();
        this.resetFrameBudgetIfIdle(target, now);
        if (this.hasExhaustedFrameBudget(target, now)) {
            this.scheduleFrameFlush(target);
            return;
        }
        // Flush immediately once a full 16K slice is ready; otherwise coalesce via MessageChannel
        if (target.queueByteLength >= this.maxSliceChars) {
            this.flushWrite(target);
            return;
        }
        this.scheduleSliceFlush(target);
    }
    flushWrite(target) {
        if (target.writeRafId !== null) {
            this.cancelFrame(target.writeRafId);
            target.writeRafId = null;
        }
        if (target.writeSliceId !== null) {
            this.cancelImmediate(target.writeSliceId);
            target.writeSliceId = null;
        }
        if (target.paused || target.writeQueue.length === 0 || target.isWriting) {
            return;
        }
        const sliceStart = this.now();
        this.resetFrameBudgetIfIdle(target, sliceStart);
        if (target.frameBudgetAnchor === null) {
            target.frameBudgetAnchor = sliceStart;
        }
        // Bounded dequeue: drain at most maxSliceChars code units via a head-index
        // pointer, then join the batch once — per-element shift() is O(n) per chunk.
        const queue = target.writeQueue;
        const parts = [];
        let accumulatedBytes = 0;
        let drained = 0;
        let remainder = null;
        while (drained < queue.length && accumulatedBytes < this.maxSliceChars) {
            const head = queue[drained];
            const headBytes = head.length;
            const budget = this.maxSliceChars - accumulatedBytes;
            if (headBytes <= budget) {
                parts.push(head);
                accumulatedBytes += headBytes;
                drained++;
            }
            else {
                // Split the head chunk at the slice budget without breaking a surrogate pair.
                let sliceEnd = budget;
                if (sliceEnd > 0 && sliceEnd < headBytes) {
                    const code = head.charCodeAt(sliceEnd - 1);
                    if (code >= 0xd800 && code <= 0xdbff) {
                        sliceEnd--;
                    }
                }
                if (sliceEnd <= 0) {
                    if (accumulatedBytes > 0) {
                        // Defer the surrogate pair intact to the next slice instead of exceeding maxSliceChars.
                        break;
                    }
                    // Single slice budget < 2 code units: emit the pair whole rather than stalling the queue.
                    sliceEnd = Math.min(2, headBytes);
                }
                parts.push(head.slice(0, sliceEnd));
                accumulatedBytes += sliceEnd;
                if (sliceEnd < headBytes) {
                    remainder = head.slice(sliceEnd);
                }
                drained++;
                break;
            }
        }
        if (remainder !== null) {
            queue.splice(0, drained, remainder);
        }
        else if (drained > 0) {
            queue.splice(0, drained);
        }
        const payload = parts.join('');
        target.queueByteLength = Math.max(0, target.queueByteLength - accumulatedBytes);
        target.isWriting = true;
        const gen = target.writeGeneration;
        let writeCallbackSettled = false;
        const onComplete = () => {
            if (writeCallbackSettled)
                return;
            writeCallbackSettled = true;
            if (target.writeGeneration !== gen) {
                return;
            }
            target.isWriting = false;
            try {
                target.onPostWrite?.();
            }
            catch { }
            const sliceEnd = this.now();
            const sliceMs = Math.max(0, sliceEnd - sliceStart);
            target.frameWorkMs += sliceMs;
            target.lastWorkEndTime = sliceEnd;
            // Schedule next slice immediately via MessageChannel while frame budget remains,
            // or yield to requestAnimationFrame once the frame budget is spent.
            if (target.writeGeneration === gen &&
                !target.paused &&
                !target.isWriting &&
                target.writeQueue.length > 0 &&
                target.writeRafId === null &&
                target.writeSliceId === null) {
                if (this.hasExhaustedFrameBudget(target, sliceEnd)) {
                    this.scheduleFrameFlush(target);
                }
                else {
                    this.scheduleSliceFlush(target);
                }
            }
        };
        try {
            target.term.write(payload, onComplete);
        }
        catch {
            onComplete();
        }
    }
    cancel(target) {
        target.writeGeneration = (target.writeGeneration || 0) + 1;
        if (target.writeRafId !== null) {
            this.cancelFrame(target.writeRafId);
            target.writeRafId = null;
        }
        if (target.writeSliceId !== null) {
            this.cancelImmediate(target.writeSliceId);
            target.writeSliceId = null;
        }
        if (target.coalesceTimerId !== null) {
            this.cancelTimeout(target.coalesceTimerId);
            target.coalesceTimerId = null;
        }
        target.writeQueue = [];
        target.queueByteLength = 0;
        target.isWriting = false;
        target.frameWorkMs = 0;
        target.frameBudgetAnchor = null;
        target.lastWorkEndTime = null;
    }
}
exports.TerminalWriteDispatcher = TerminalWriteDispatcher;
exports.globalTerminalWriteDispatcher = new TerminalWriteDispatcher();
//# sourceMappingURL=terminal-write-dispatcher.js.map
window.TerminalWriteDispatcher = exports.TerminalWriteDispatcher;
window.globalTerminalWriteDispatcher = exports.globalTerminalWriteDispatcher;
