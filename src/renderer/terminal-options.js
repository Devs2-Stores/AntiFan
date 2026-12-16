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
exports.isInPlaceSyncSpinnerBlock = isInPlaceSyncSpinnerBlock;
exports.stripTerminalQueriesForHydration = stripTerminalQueriesForHydration;
exports.compactHydrationTranscript = compactHydrationTranscript;
/** Default scrollback rows per terminal pane: a 5k memory budget. */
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
/** Shared monospace font stack with symbol/emoji and Nerd Font fallbacks for crisp terminal glyphs. */
exports.TERMINAL_FONT_FAMILY = "'Cascadia Mono', 'Cascadia Code', 'CaskaydiaMono Nerd Font', 'Symbols Nerd Font Mono', 'Segoe UI Symbol', 'Segoe UI Emoji', Consolas, monospace";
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
        customGlyphs: true,
        rescaleOverlappingGlyphs: true,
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
const SYNC_OUTPUT_OPEN = '\u001b[?2026h';
const SYNC_OUTPUT_CLOSE = '\u001b[?2026l';
const TRIVIAL_BETWEEN_SYNC_RE = /^(?:\u001b\[\?2004h|\u001b\]0;[^\u0007\u001b]*(?:\u0007|\u001b\\))*$/;
const CURSOR_UP_RE = /\u001b\[(\d*)A/;
const CURSOR_DOWN_RE = /\u001b\[(\d*)B/;
const TUI_REPAINT_HINT_RE = /\u001b\[\?2026[hl]|\u001b\[\?1049h|\u001b\[\d+A/;
/**
 * Returns the cursor-up row count (e.g. `'28'`) if `chunk` is a single in-place synchronized
 * spinner frame (`\x1b[?2026h ... \x1b[NA ... \x1b[NB ... \x1b[?2026l` with no newlines and
 * optional bracketed-paste / OSC title wrappers), otherwise `null`.
 */
function isInPlaceSyncSpinnerBlock(chunk) {
    if (!chunk || chunk.includes('\n'))
        return null;
    const openIdx = chunk.indexOf(SYNC_OUTPUT_OPEN);
    if (openIdx === -1)
        return null;
    const closeIdx = chunk.indexOf(SYNC_OUTPUT_CLOSE, openIdx + SYNC_OUTPUT_OPEN.length);
    if (closeIdx === -1)
        return null;
    // Must be a single synchronized block (plus optional trivial wrapper before/after).
    const prefix = chunk.slice(0, openIdx);
    const suffix = chunk.slice(closeIdx + SYNC_OUTPUT_CLOSE.length);
    if ((prefix && !TRIVIAL_BETWEEN_SYNC_RE.test(prefix)) || (suffix && !TRIVIAL_BETWEEN_SYNC_RE.test(suffix))) {
        return null;
    }
    const body = chunk.slice(openIdx + SYNC_OUTPUT_OPEN.length, closeIdx);
    if (!body || body.includes(SYNC_OUTPUT_OPEN))
        return null;
    const up = CURSOR_UP_RE.exec(body);
    const dn = CURSOR_DOWN_RE.exec(body);
    if (!up || !dn)
        return null;
    const upCount = up[1] || '1';
    const dnCount = dn[1] || '1';
    if (upCount !== dnCount)
        return null;
    return upCount;
}
/**
 * Terminal query sequences (OSC 10/11/12 color queries, DA1/DA2/DA3, DSR/CPR, XTVERSION,
 * Kitty keyboard query) that make xterm.js emit automatic `onData` replies when replayed
 * from scrollback/restored transcripts into a live shell's stdin.
 */
const HYDRATION_TERMINAL_QUERY_RE = /\x1b\]1[0-2];(?:\?|;)+(?:\x07|\x1b\\)|\x1b\[(?:>|=)?0?c|\x1b\[\??[56]n|\x1b\[>0?q|\x1b\[\?u/g;
const RESTORE_MARKER = '── phiên trước ──';
function stripTerminalQueriesForHydration(raw) {
    if (!raw || raw.indexOf('\x1b') === -1)
        return raw;
    return raw.replace(HYDRATION_TERMINAL_QUERY_RE, '');
}
/**
 * Collapses consecutive in-place synchronized spinner frames (`\x1b[?2026h...\x1b[?2026l`)
 * into only the latest frame, closes any dangling unclosed `\x1b[?2026h`, and strips terminal
 * query escape sequences so xterm hydration never spends seconds replaying redundant spinner
 * ticks or writes synthetic OSC 11 / DA1 / CPR replies back into a restored shell's stdin.
 */
function compactHydrationTranscript(raw) {
    if (!raw || typeof raw !== 'string') {
        return { text: '', collapsedFrames: 0, hadTuiSync: false };
    }
    const sanitized = stripTerminalQueriesForHydration(raw);
    const restoreIdx = sanitized.lastIndexOf(RESTORE_MARKER);
    const liveSlice = restoreIdx >= 0 ? sanitized.slice(restoreIdx + RESTORE_MARKER.length) : sanitized;
    const hadTuiSync = TUI_REPAINT_HINT_RE.test(liveSlice);
    if (!sanitized.includes(SYNC_OUTPUT_OPEN)) {
        return { text: sanitized, collapsedFrames: 0, hadTuiSync };
    }
    const out = [];
    let pos = 0;
    let lastSpinner = null;
    let lastSpinnerUp = '';
    let collapsedFrames = 0;
    const flushSpinner = () => {
        if (lastSpinner !== null) {
            out.push(lastSpinner);
            lastSpinner = null;
            lastSpinnerUp = '';
        }
    };
    while (pos < sanitized.length) {
        const start = sanitized.indexOf(SYNC_OUTPUT_OPEN, pos);
        if (start === -1) {
            flushSpinner();
            out.push(sanitized.slice(pos));
            break;
        }
        const between = sanitized.slice(pos, start);
        const end = sanitized.indexOf(SYNC_OUTPUT_CLOSE, start + SYNC_OUTPUT_OPEN.length);
        if (end === -1) {
            flushSpinner();
            if (between)
                out.push(between);
            // Close dangling synchronized output block so xterm never stays frozen waiting for ?2026l.
            out.push(sanitized.slice(start), SYNC_OUTPUT_CLOSE);
            break;
        }
        const fullBlock = sanitized.slice(start, end + SYNC_OUTPUT_CLOSE.length);
        const upKey = isInPlaceSyncSpinnerBlock(fullBlock);
        if (upKey !== null) {
            const trivialBetween = !between || TRIVIAL_BETWEEN_SYNC_RE.test(between);
            if (lastSpinner !== null && trivialBetween && upKey === lastSpinnerUp) {
                lastSpinner = fullBlock;
                collapsedFrames += 1;
            }
            else {
                flushSpinner();
                if (between)
                    out.push(between);
                lastSpinner = fullBlock;
                lastSpinnerUp = upKey;
            }
        }
        else {
            flushSpinner();
            if (between)
                out.push(between);
            out.push(fullBlock);
        }
        pos = end + SYNC_OUTPUT_CLOSE.length;
    }
    flushSpinner();
    return { text: out.join(''), collapsedFrames, hadTuiSync };
}
//# sourceMappingURL=terminal-options.js.map
window.DEFAULT_TERMINAL_SCROLLBACK = exports.DEFAULT_TERMINAL_SCROLLBACK;
window.parseWindowsBuildNumber = exports.parseWindowsBuildNumber;
window.resolveWindowsPtyOption = exports.resolveWindowsPtyOption;
window.resolveTerminalScrollback = exports.resolveTerminalScrollback;
window.buildTerminalOptions = exports.buildTerminalOptions;
window.shouldTerminalCursorBlink = exports.shouldTerminalCursorBlink;
window.isInPlaceSyncSpinnerBlock = exports.isInPlaceSyncSpinnerBlock;
window.compactHydrationTranscript = exports.compactHydrationTranscript;
})();
