(function () {
'use strict';
var exports = {};
var module = { exports: exports };
"use strict";
/**
 * Pure xterm.js options builder and focus-gated cursor-blink policy shared between
 * `src/renderer/standalone.js` (shipped as a classic-script global via
 * `scripts/lib/generated-renderer-assets.cjs`) and unit tests.
 *
 * Kept environment-free (no DOM, no Electron, no Node imports) so the same module
 * compiles cleanly to both CommonJS and browser globals.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.TERMINAL_THEME = exports.TERMINAL_FONT_SIZE = exports.TERMINAL_FONT_FAMILY = exports.CONPTY_MIN_WINDOWS_BUILD = exports.DEFAULT_TERMINAL_ROWS = exports.DEFAULT_TERMINAL_COLS = exports.MAX_TERMINAL_SCROLLBACK = exports.MIN_TERMINAL_SCROLLBACK = exports.DEFAULT_TERMINAL_SCROLLBACK = void 0;
exports.parseWindowsBuildNumber = parseWindowsBuildNumber;
exports.resolveWindowsPtyOption = resolveWindowsPtyOption;
exports.resolveTerminalScrollback = resolveTerminalScrollback;
exports.buildTerminalOptions = buildTerminalOptions;
exports.shouldTerminalCursorBlink = shouldTerminalCursorBlink;
/** Default scrollback rows per terminal pane, matching Orca's 5k memory budget. */
exports.DEFAULT_TERMINAL_SCROLLBACK = 5000;
/** Lower bound for caller-supplied scrollback overrides. */
exports.MIN_TERMINAL_SCROLLBACK = 0;
/** Upper bound for caller-supplied scrollback overrides to avoid unbounded buffer allocation. */
exports.MAX_TERMINAL_SCROLLBACK = 100000;
/** Fallback terminal columns when no valid geometry or snapshot exists yet. */
exports.DEFAULT_TERMINAL_COLS = 120;
/** Fallback terminal rows when no valid geometry or snapshot exists yet. */
exports.DEFAULT_TERMINAL_ROWS = 30;
/** First Windows 10 build supporting ConPTY (matches `TerminalManager.supportsConpty`). */
exports.CONPTY_MIN_WINDOWS_BUILD = 18309;
/** Shared monospace font stack for standalone terminal panes. */
exports.TERMINAL_FONT_FAMILY = 'Cascadia Mono, Consolas, monospace';
/** Shared base font size in px for standalone terminal panes. */
exports.TERMINAL_FONT_SIZE = 12;
/** Opaque terminal palette so WebGL avoids transparent compositing overhead. */
exports.TERMINAL_THEME = Object.freeze({
    background: '#070b11',
    foreground: '#dbe7f5',
    cursor: '#63b3ff',
});
/**
 * Extract a positive Windows build number from `os.release()` / `process.getSystemVersion()`
 * strings such as `"10.0.26100"` or `"10.0.22631.4317"`, or accept a positive integer directly.
 */
function parseWindowsBuildNumber(release) {
    if (typeof release === 'number') {
        return Number.isInteger(release) && release > 0 ? release : undefined;
    }
    if (typeof release !== 'string')
        return undefined;
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(release);
    if (!match || !match[3])
        return undefined;
    const build = Number.parseInt(match[3], 10);
    return Number.isFinite(build) && build > 0 ? build : undefined;
}
/**
 * Resolve xterm's `windowsPty` option for the host OS.
 *
 * Invariant: never emit `{ backend: 'conpty' }` without a valid positive `buildNumber`,
 * because xterm 6 disables line reflow whenever `!(backend === 'conpty' && buildNumber >= 21376)`.
 */
function resolveWindowsPtyOption(hostOs, backendOverride) {
    if (!hostOs || hostOs.platform !== 'win32')
        return undefined;
    const buildNumber = parseWindowsBuildNumber(hostOs.release);
    if (buildNumber === undefined)
        return undefined;
    const backend = backendOverride ?? (buildNumber >= exports.CONPTY_MIN_WINDOWS_BUILD ? 'conpty' : 'winpty');
    return { backend, buildNumber };
}
/**
 * Clamp and round a configured scrollback line count, falling back to
 * `DEFAULT_TERMINAL_SCROLLBACK` (5000) when unset or non-finite.
 */
function resolveTerminalScrollback(scrollback) {
    if (typeof scrollback !== 'number' || !Number.isFinite(scrollback)) {
        return exports.DEFAULT_TERMINAL_SCROLLBACK;
    }
    const rounded = Math.round(scrollback);
    return Math.max(exports.MIN_TERMINAL_SCROLLBACK, Math.min(exports.MAX_TERMINAL_SCROLLBACK, rounded));
}
/**
 * Build the shared xterm.js constructor options for both main panes and split panes.
 * Defaults `cursorBlink` to `false` so background/unfocused panes do not start blink timers
 * until focus reconciliation activates the focused pane.
 */
function buildTerminalOptions(input = {}) {
    const cols = typeof input.cols === 'number' && Number.isFinite(input.cols) && input.cols > 0
        ? Math.floor(input.cols)
        : exports.DEFAULT_TERMINAL_COLS;
    const rows = typeof input.rows === 'number' && Number.isFinite(input.rows) && input.rows > 0
        ? Math.floor(input.rows)
        : exports.DEFAULT_TERMINAL_ROWS;
    const options = {
        cols,
        rows,
        cursorBlink: input.cursorBlink === true,
        convertEol: false,
        fontFamily: exports.TERMINAL_FONT_FAMILY,
        fontSize: exports.TERMINAL_FONT_SIZE,
        scrollback: resolveTerminalScrollback(input.scrollback),
        scrollOnUserInput: true,
        smoothScrollDuration: 0,
        theme: { ...exports.TERMINAL_THEME },
    };
    const windowsPty = resolveWindowsPtyOption(input.hostOs, input.windowsBackend);
    if (windowsPty !== undefined) {
        options.windowsPty = windowsPty;
    }
    return options;
}
/**
 * Cursor blink runs only when the host window is focused and awake, the document is visible,
 * and this specific pane is both visible and holds terminal focus.
 */
function shouldTerminalCursorBlink(state) {
    return Boolean(state.windowFocused &&
        !state.isQuiet &&
        !state.documentHidden &&
        state.paneVisible &&
        state.paneFocused);
}
//# sourceMappingURL=terminal-options.js.map
window.DEFAULT_TERMINAL_SCROLLBACK = exports.DEFAULT_TERMINAL_SCROLLBACK;
window.parseWindowsBuildNumber = exports.parseWindowsBuildNumber;
window.resolveWindowsPtyOption = exports.resolveWindowsPtyOption;
window.resolveTerminalScrollback = exports.resolveTerminalScrollback;
window.buildTerminalOptions = exports.buildTerminalOptions;
window.shouldTerminalCursorBlink = exports.shouldTerminalCursorBlink;
})();
