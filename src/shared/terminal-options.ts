/**
 * Pure xterm.js options builder and focus-gated cursor-blink policy shared between
 * `src/renderer/standalone.js` (shipped as a classic-script global via
 * `scripts/lib/generated-renderer-assets.cjs`) and unit tests.
 *
 * Kept environment-free (no DOM, no Electron, no Node imports) so the same module
 * compiles cleanly to both CommonJS and browser globals.
 */

/** Default scrollback rows per terminal pane: a 5k memory budget. */
export const DEFAULT_TERMINAL_SCROLLBACK = 5000;

/** Lower bound for caller-supplied scrollback overrides. */
export const MIN_TERMINAL_SCROLLBACK = 0;

/** Upper bound for caller-supplied scrollback overrides to avoid unbounded buffer allocation. */
export const MAX_TERMINAL_SCROLLBACK = 100000;

/** Fallback terminal columns when no valid geometry or snapshot exists yet. */
export const DEFAULT_TERMINAL_COLS = 120;

/** Fallback terminal rows when no valid geometry or snapshot exists yet. */
export const DEFAULT_TERMINAL_ROWS = 30;

/** First Windows 10 build supporting ConPTY (matches `TerminalManager.supportsConpty`). */
export const CONPTY_MIN_WINDOWS_BUILD = 18309;

/** Shared monospace font stack with symbol/emoji and Nerd Font fallbacks for crisp terminal glyphs. */
export const TERMINAL_FONT_FAMILY =
  "'Cascadia Mono', 'Cascadia Code', 'CaskaydiaMono Nerd Font', 'Symbols Nerd Font Mono', 'Segoe UI Symbol', 'Segoe UI Emoji', Consolas, monospace";

/** Shared base font size in px for standalone terminal panes. */
export const TERMINAL_FONT_SIZE = 12;

/** Opaque terminal palette so WebGL avoids transparent compositing overhead. */
export const TERMINAL_THEME: Readonly<{
  background: string;
  foreground: string;
  cursor: string;
}> = Object.freeze({
  background: '#070b11',
  foreground: '#dbe7f5',
  cursor: '#63b3ff',
});

export type WindowsPtyBackend = 'conpty' | 'winpty';

export interface HostOsInfo {
  platform?: string;
  release?: string | number | null;
}

export interface WindowsPtyOption {
  backend: WindowsPtyBackend;
  buildNumber: number;
}

export interface TerminalThemeOption {
  background: string;
  foreground: string;
  cursor: string;
}

export interface BuildTerminalOptionsInput {
  cols?: number;
  rows?: number;
  scrollback?: number;
  cursorBlink?: boolean;
  hostOs?: HostOsInfo | null;
  windowsBackend?: WindowsPtyBackend;
}

export interface BuiltTerminalOptions {
  cols: number;
  rows: number;
  cursorBlink: boolean;
  convertEol: false;
  customGlyphs: true;
  rescaleOverlappingGlyphs: true;
  fontFamily: string;
  fontSize: number;
  scrollback: number;
  scrollOnUserInput: true;
  smoothScrollDuration: 0;
  theme: TerminalThemeOption;
  windowsPty?: WindowsPtyOption;
}

export interface TerminalCursorBlinkState {
  windowFocused: boolean;
  isQuiet: boolean;
  documentHidden: boolean;
  paneVisible: boolean;
  paneFocused: boolean;
}

/**
 * Extract a positive Windows build number from `os.release()` / `process.getSystemVersion()`
 * strings such as `"10.0.26100"` or `"10.0.22631.4317"`, or accept a positive integer directly.
 */
export function parseWindowsBuildNumber(release: string | number | null | undefined): number | undefined {
  if (typeof release === 'number') {
    return Number.isInteger(release) && release > 0 ? release : undefined;
  }
  if (typeof release !== 'string') return undefined;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(release);
  if (!match || !match[3]) return undefined;
  const build = Number.parseInt(match[3], 10);
  return Number.isFinite(build) && build > 0 ? build : undefined;
}

/**
 * Resolve xterm's `windowsPty` option for the host OS.
 *
 * Invariant: never emit `{ backend: 'conpty' }` without a valid positive `buildNumber`,
 * because xterm 6 disables line reflow whenever `!(backend === 'conpty' && buildNumber >= 21376)`.
 */
export function resolveWindowsPtyOption(
  hostOs?: HostOsInfo | null,
  backendOverride?: WindowsPtyBackend,
): WindowsPtyOption | undefined {
  if (!hostOs || hostOs.platform !== 'win32') return undefined;
  const buildNumber = parseWindowsBuildNumber(hostOs.release);
  if (buildNumber === undefined) return undefined;
  const backend: WindowsPtyBackend =
    backendOverride ?? (buildNumber >= CONPTY_MIN_WINDOWS_BUILD ? 'conpty' : 'winpty');
  return { backend, buildNumber };
}

/**
 * Clamp and round a configured scrollback line count, falling back to
 * `DEFAULT_TERMINAL_SCROLLBACK` (5000) when unset or non-finite.
 */
export function resolveTerminalScrollback(scrollback?: number): number {
  if (typeof scrollback !== 'number' || !Number.isFinite(scrollback)) {
    return DEFAULT_TERMINAL_SCROLLBACK;
  }
  const rounded = Math.round(scrollback);
  return Math.max(MIN_TERMINAL_SCROLLBACK, Math.min(MAX_TERMINAL_SCROLLBACK, rounded));
}

/**
 * Build the shared xterm.js constructor options for both main panes and split panes.
 * Defaults `cursorBlink` to `false` so background/unfocused panes do not start blink timers
 * until focus reconciliation activates the focused pane.
 */
export function buildTerminalOptions(input: BuildTerminalOptionsInput = {}): BuiltTerminalOptions {
  const cols =
    typeof input.cols === 'number' && Number.isFinite(input.cols) && input.cols > 0
      ? Math.floor(input.cols)
      : DEFAULT_TERMINAL_COLS;
  const rows =
    typeof input.rows === 'number' && Number.isFinite(input.rows) && input.rows > 0
      ? Math.floor(input.rows)
      : DEFAULT_TERMINAL_ROWS;

  const options: BuiltTerminalOptions = {
    cols,
    rows,
    cursorBlink: input.cursorBlink === true,
    convertEol: false,
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    fontFamily: TERMINAL_FONT_FAMILY,
    fontSize: TERMINAL_FONT_SIZE,
    scrollback: resolveTerminalScrollback(input.scrollback),
    scrollOnUserInput: true,
    smoothScrollDuration: 0,
    theme: { ...TERMINAL_THEME },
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
export function shouldTerminalCursorBlink(state: TerminalCursorBlinkState): boolean {
  return Boolean(
    state.windowFocused &&
      !state.isQuiet &&
      !state.documentHidden &&
      state.paneVisible &&
      state.paneFocused,
  );
}

const SYNC_OUTPUT_OPEN = '\u001b[?2026h';
const SYNC_OUTPUT_CLOSE = '\u001b[?2026l';
const TRIVIAL_BETWEEN_SYNC_RE = /^(?:\u001b\[\?2004h|\u001b\]0;[^\u0007\u001b]*(?:\u0007|\u001b\\))*$/;
const CURSOR_UP_RE = /\u001b\[(\d*)A/;
const CURSOR_DOWN_RE = /\u001b\[(\d*)B/;
const TUI_REPAINT_HINT_RE = /\u001b\[\?2026[hl]|\u001b\[\?1049h|\u001b\[\d+A/;

export interface CompactedHydrationTranscript {
  text: string;
  collapsedFrames: number;
  hadTuiSync: boolean;
}

/**
 * Returns the cursor-up row count (e.g. `'28'`) if `chunk` is a single in-place synchronized
 * spinner frame (`\x1b[?2026h ... \x1b[NA ... \x1b[NB ... \x1b[?2026l` with no newlines and
 * optional bracketed-paste / OSC title wrappers), otherwise `null`.
 */
export function isInPlaceSyncSpinnerBlock(chunk: string): string | null {
  if (!chunk || chunk.includes('\n')) return null;
  const openIdx = chunk.indexOf(SYNC_OUTPUT_OPEN);
  if (openIdx === -1) return null;
  const closeIdx = chunk.indexOf(SYNC_OUTPUT_CLOSE, openIdx + SYNC_OUTPUT_OPEN.length);
  if (closeIdx === -1) return null;
  // Must be a single synchronized block (plus optional trivial wrapper before/after).
  const prefix = chunk.slice(0, openIdx);
  const suffix = chunk.slice(closeIdx + SYNC_OUTPUT_CLOSE.length);
  if ((prefix && !TRIVIAL_BETWEEN_SYNC_RE.test(prefix)) || (suffix && !TRIVIAL_BETWEEN_SYNC_RE.test(suffix))) {
    return null;
  }
  const body = chunk.slice(openIdx + SYNC_OUTPUT_OPEN.length, closeIdx);
  if (!body || body.includes(SYNC_OUTPUT_OPEN)) return null;
  const up = CURSOR_UP_RE.exec(body);
  const dn = CURSOR_DOWN_RE.exec(body);
  if (!up || !dn) return null;
  const upCount = up[1] || '1';
  const dnCount = dn[1] || '1';
  if (upCount !== dnCount) return null;
  return upCount;
}

/**
 * Terminal query sequences (OSC 10/11/12 color queries, DA1/DA2/DA3, DSR/CPR, XTVERSION,
 * Kitty keyboard query) that make xterm.js emit automatic `onData` replies when replayed
 * from scrollback/restored transcripts into a live shell's stdin.
 */
const HYDRATION_TERMINAL_QUERY_RE =
  /\x1b\]1[0-2];(?:\?|;)+(?:\x07|\x1b\\)|\x1b\[(?:>|=)?0?c|\x1b\[\??[56]n|\x1b\[>0?q|\x1b\[\?u/g;

const RESTORE_MARKER = '── phiên trước ──';

export function stripTerminalQueriesForHydration(raw: string): string {
  if (!raw || raw.indexOf('\x1b') === -1) return raw;
  return raw.replace(HYDRATION_TERMINAL_QUERY_RE, '');
}

/**
 * Collapses consecutive in-place synchronized spinner frames (`\x1b[?2026h...\x1b[?2026l`)
 * into only the latest frame, closes any dangling unclosed `\x1b[?2026h`, and strips terminal
 * query escape sequences so xterm hydration never spends seconds replaying redundant spinner
 * ticks or writes synthetic OSC 11 / DA1 / CPR replies back into a restored shell's stdin.
 */
export function compactHydrationTranscript(raw: string): CompactedHydrationTranscript {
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

  const out: string[] = [];
  let pos = 0;
  let lastSpinner: string | null = null;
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
      if (between) out.push(between);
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
      } else {
        flushSpinner();
        if (between) out.push(between);
        lastSpinner = fullBlock;
        lastSpinnerUp = upKey;
      }
    } else {
      flushSpinner();
      if (between) out.push(between);
      out.push(fullBlock);
    }
    pos = end + SYNC_OUTPUT_CLOSE.length;
  }

  flushSpinner();
  return { text: out.join(''), collapsedFrames, hadTuiSync };
}
