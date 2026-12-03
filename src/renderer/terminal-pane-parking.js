(function () {
'use strict';
var exports = {};
var module = { exports: exports };
"use strict";
/**
 * Which hidden terminal panes give up their xterm, after Orca's hidden-view parking
 * (terminal-hidden-view-parking.ts). A parked pane keeps its PTY and its session; only the
 * renderer-side xterm, its scrollback copy and its WebGL context go, and the pane is rebuilt from
 * the daemon's buffer the next time it is shown, exactly like a tab that was never opened.
 *
 * A pane becomes parkable once hidden `TERMINAL_PANE_PARK_DELAY_MS` (so quick switching never
 * rebuilds). Of the parkable panes the most recently hidden one always stays warm; the others stay
 * only while hidden less than `TERMINAL_PANE_HOT_RETAIN_MS` and within the first
 * `TERMINAL_PANE_HOT_RETAIN_LIMIT` by recency (the warm one counts toward the limit).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.TERMINAL_PANE_HOT_RETAIN_LIMIT = exports.TERMINAL_PANE_HOT_RETAIN_MS = exports.TERMINAL_PANE_PARK_DELAY_MS = void 0;
exports.selectParkedTerminalPanes = selectParkedTerminalPanes;
exports.TERMINAL_PANE_PARK_DELAY_MS = 30_000;
exports.TERMINAL_PANE_HOT_RETAIN_MS = 5 * 60_000;
exports.TERMINAL_PANE_HOT_RETAIN_LIMIT = 6;
// Most recent first; activation order, then id, breaks ties so the choice is stable.
function compareRecencyDesc(a, b) {
    if (a.hiddenSinceMs !== b.hiddenSinceMs)
        return b.hiddenSinceMs - a.hiddenSinceMs;
    if (a.lastActivatedSeq !== b.lastActivatedSeq)
        return b.lastActivatedSeq - a.lastActivatedSeq;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
/** Ids of the panes to park now. */
function selectParkedTerminalPanes(candidates, options) {
    const parkDelayMs = options.parkDelayMs ?? exports.TERMINAL_PANE_PARK_DELAY_MS;
    const hotRetainMs = options.hotRetainMs ?? exports.TERMINAL_PANE_HOT_RETAIN_MS;
    const hotRetainLimit = options.hotRetainLimit ?? exports.TERMINAL_PANE_HOT_RETAIN_LIMIT;
    const parkable = [];
    for (const c of candidates) {
        if (c.exempt || c.hiddenSinceMs == null)
            continue;
        if (options.nowMs - c.hiddenSinceMs < parkDelayMs)
            continue;
        parkable.push({ id: c.id, hiddenSinceMs: c.hiddenSinceMs, lastActivatedSeq: c.lastActivatedSeq ?? -1 });
    }
    parkable.sort(compareRecencyDesc);
    const parked = new Set();
    if (parkable.length === 0)
        return parked;
    // The last-hidden pane stays warm past both the TTL and the cap so switching back is instant.
    const [, ...rest] = parkable;
    const retained = [];
    for (const c of rest) {
        if (options.nowMs - c.hiddenSinceMs >= hotRetainMs)
            parked.add(c.id);
        else
            retained.push(c);
    }
    for (const c of retained.slice(Math.max(0, hotRetainLimit - 1)))
        parked.add(c.id);
    return parked;
}
//# sourceMappingURL=terminal-pane-parking.js.map
window.selectParkedTerminalPanes = exports.selectParkedTerminalPanes;
window.TERMINAL_PANE_PARK_DELAY_MS = exports.TERMINAL_PANE_PARK_DELAY_MS;
})();
