/**
 * Pure xterm.js options builder and focus-gated cursor-blink policy shared between
 * `src/renderer/standalone.js` (shipped as a classic-script global via
 * `scripts/lib/generated-renderer-assets.cjs`) and unit tests.
 *
 * Kept environment-free (no DOM, no Electron, no Node imports) so the same module
 * compiles cleanly to both CommonJS and browser globals.
 */

/** Default scrollback rows per terminal pane, matching Orca's 5k memory budget. */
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

/** Shared monospace font stack for standalone terminal panes. */
export const TERMINAL_FONT_FAMILY = 'Cascadia Mono, Consolas, monospace';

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
