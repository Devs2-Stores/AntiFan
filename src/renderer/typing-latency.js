var exports = exports || {};
var module = { exports: exports };
"use strict";
/**
 * AntiFan typing-latency probe.
 *
 * Answers "why does typing lag" with numbers instead of an impression. A keystroke is timed
 * from `keydown` to the moment the terminal write dispatcher finished parsing the next output
 * slice — the point where the echo becomes visible. Frame gaps and long tasks are sampled in
 * the same window, so a high echo latency can be attributed to either the PTY round-trip or a
 * blocked renderer.
 *
 * Usage (renderer devtools):
 *   AntifanTypingLatency.start(); type for ~20s; AntifanTypingLatency.report(); AntifanTypingLatency.stop()
 *
 * Known limit: a keystroke that produces no terminal output stays unmatched rather than being
 * guessed at, so `keys.unmatched` is reported next to the latency percentiles.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.TypingLatencyProbe = TypingLatencyProbe;
exports.summarizeLatencies = summarizeLatencies;
exports.percentile = percentile;
exports.MAX_PENDING_KEYS = 64;
exports.LONG_FRAME_MS = 50;
function percentile(sortedAsc, q) {
    if (sortedAsc.length === 0)
        return null;
    const index = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(q * sortedAsc.length) - 1));
    return sortedAsc[index];
}
function summarizeLatencies(samples) {
    if (samples.length === 0)
        return { count: 0, min: null, p50: null, p90: null, p99: null, max: null };
    const sorted = samples.slice().sort(function (a, b) { return a - b; });
    return {
        count: sorted.length,
        min: sorted[0],
        p50: percentile(sorted, 0.5),
        p90: percentile(sorted, 0.9),
        p99: percentile(sorted, 0.99),
        max: sorted[sorted.length - 1],
    };
}
function TypingLatencyProbe(options) {
    var opts = options || {};
    this.now = opts.now || function () { return typeof performance !== 'undefined' ? performance.now() : Date.now(); };
    this.maxPending = opts.maxPending || exports.MAX_PENDING_KEYS;
    this.longFrameMs = opts.longFrameMs || exports.LONG_FRAME_MS;
    this.dispatcher = opts.dispatcher || null;
    this.running = false;
    this.startedAt = 0;
    this.stoppedAt = 0;
    this.pending = [];
    this.echoSamples = [];
    this.keyCount = 0;
    this.unmatched = 0;
    this.frameGaps = [];
    this.longFrames = 0;
    this.worstFrameMs = 0;
    this.longTaskCount = 0;
    this.longTaskTotalMs = 0;
    this.longTaskWorstMs = 0;
    this.handlers = null;
}
TypingLatencyProbe.prototype.resolveDispatcher = function () {
    if (this.dispatcher)
        return this.dispatcher;
    if (typeof window !== 'undefined' && window.globalTerminalWriteDispatcher)
        return window.globalTerminalWriteDispatcher;
    return null;
};
TypingLatencyProbe.prototype.start = function () {
    if (this.running)
        return;
    this.running = true;
    this.startedAt = this.now();
    this.pending = [];
    this.echoSamples = [];
    this.keyCount = 0;
    this.unmatched = 0;
    this.frameGaps = [];
    this.longFrames = 0;
    this.worstFrameMs = 0;
    this.longTaskCount = 0;
    this.longTaskTotalMs = 0;
    this.longTaskWorstMs = 0;
    var self = this;
    var onKeyDown = function () {
        self.noteKeyDown();
    };
    var rafId = null;
    var lastFrameAt = this.now();
    var onFrame = function (ts) {
        var at = typeof ts === 'number' && ts > 0 ? ts : self.now();
        var gap = at - lastFrameAt;
        lastFrameAt = at;
        self.frameGaps.push(gap);
        if (self.frameGaps.length > 4096)
            self.frameGaps.shift();
        if (gap >= self.longFrameMs) {
            self.longFrames += 1;
            if (gap > self.worstFrameMs)
                self.worstFrameMs = gap;
        }
        rafId = requestAnimationFrame(onFrame);
    };
    var observer = null;
    if (typeof PerformanceObserver === 'function') {
        try {
            observer = new PerformanceObserver(function (list) {
                var entries = list.getEntries();
                for (var i = 0; i < entries.length; i += 1) {
                    var duration = entries[i].duration || 0;
                    self.longTaskCount += 1;
                    self.longTaskTotalMs += duration;
                    if (duration > self.longTaskWorstMs)
                        self.longTaskWorstMs = duration;
                }
            });
            observer.observe({ entryTypes: ['longtask'] });
        }
        catch (error) {
            observer = null;
        }
    }
    var dispatcher = this.resolveDispatcher();
    if (dispatcher && typeof dispatcher.setOutputArrivalObserver === 'function') {
        dispatcher.setOutputArrivalObserver(function () { self.noteOutput(); });
    }
    if (typeof document !== 'undefined')
        document.addEventListener('keydown', onKeyDown, true);
    if (typeof requestAnimationFrame === 'function')
        rafId = requestAnimationFrame(onFrame);
    this.handlers = {
        onKeyDown: onKeyDown,
        onFrame: onFrame,
        cancelFrame: function () {
            if (rafId !== null && typeof cancelAnimationFrame === 'function')
                cancelAnimationFrame(rafId);
        },
        observer: observer,
    };
};
TypingLatencyProbe.prototype.stop = function () {
    if (!this.running)
        return;
    this.running = false;
    this.stoppedAt = this.now();
    var handlers = this.handlers;
    if (!handlers)
        return;
    if (typeof document !== 'undefined')
        document.removeEventListener('keydown', handlers.onKeyDown, true);
    handlers.cancelFrame();
    if (handlers.observer) {
        try {
            handlers.observer.disconnect();
        }
        catch (error) { }
    }
    var dispatcher = this.resolveDispatcher();
    if (dispatcher && typeof dispatcher.setOutputArrivalObserver === 'function') {
        dispatcher.setOutputArrivalObserver(null);
    }
    this.handlers = null;
};
/** One keystroke: remember when it happened, bounded so a stuck queue cannot grow. */
TypingLatencyProbe.prototype.noteKeyDown = function (atMs) {
    this.keyCount += 1;
    this.pending.push(typeof atMs === 'number' ? atMs : this.now());
    if (this.pending.length > this.maxPending) {
        this.pending.shift();
        this.unmatched += 1;
    }
};
/** One parsed output slice: attribute it to the oldest still-waiting keystroke. */
TypingLatencyProbe.prototype.noteOutput = function () {
    if (!this.running || this.pending.length === 0)
        return;
    var keyAt = this.pending.shift();
    this.echoSamples.push(this.now() - keyAt);
};
TypingLatencyProbe.prototype.census = function () {
    if (typeof document === 'undefined')
        return null;
    var rows = document.querySelectorAll('.xterm-rows .xterm-row');
    var terminals = document.querySelectorAll('.xterm');
    var canvases = document.querySelectorAll('.xterm canvas');
    return {
        terminals: terminals.length,
        visibleTerminals: (function () {
            var visible = 0;
            for (var i = 0; i < terminals.length; i += 1) {
                var rect = terminals[i].getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0)
                    visible += 1;
            }
            return visible;
        })(),
        canvases: canvases.length,
        xtermRows: rows.length,
        panes: document.querySelectorAll('[data-session-id]').length,
    };
};
TypingLatencyProbe.prototype.report = function () {
    var dispatcher = this.resolveDispatcher();
    var output = dispatcher && typeof dispatcher.readOutputHealth === 'function'
        ? dispatcher.readOutputHealth()
        : null;
    var sortedGaps = this.frameGaps.slice().sort(function (a, b) { return a - b; });
    var end = this.running ? this.now() : this.stoppedAt;
    return {
        running: this.running,
        window: { startedAt: this.startedAt, durationMs: Math.max(0, end - this.startedAt) },
        keys: {
            count: this.keyCount,
            matched: this.echoSamples.length,
            unmatched: this.unmatched + this.pending.length,
        },
        echo: summarizeLatencies(this.echoSamples),
        frames: {
            count: this.frameGaps.length,
            longFrames: this.longFrames,
            longFrameMs: this.longFrameMs,
            worstMs: this.worstFrameMs,
            p90GapMs: percentile(sortedGaps, 0.9),
        },
        longTasks: {
            count: this.longTaskCount,
            totalMs: Math.round(this.longTaskTotalMs),
            worstMs: Math.round(this.longTaskWorstMs),
        },
        output: output,
        census: this.census(),
    };
};
if (typeof window !== 'undefined') {
    var probe = new TypingLatencyProbe();
    window.AntifanTypingLatency = {
        start: function () { probe.start(); return 'typing latency probe started'; },
        stop: function () { probe.stop(); return 'typing latency probe stopped'; },
        report: function () { return probe.report(); },
        probe: probe,
    };
}
