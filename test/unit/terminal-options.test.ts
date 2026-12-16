/**
 * Unit tests for shared xterm.js options builder and focus-gated cursor-blink policy
 * (`src/shared/terminal-options.ts`), plus standalone HTML/preload wiring checks.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CONPTY_MIN_WINDOWS_BUILD,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  DEFAULT_TERMINAL_SCROLLBACK,
  MAX_TERMINAL_SCROLLBACK,
  MIN_TERMINAL_SCROLLBACK,
  TERMINAL_FONT_FAMILY,
  TERMINAL_FONT_SIZE,
  TERMINAL_THEME,
  buildTerminalOptions,
  compactHydrationTranscript,
  isInPlaceSyncSpinnerBlock,
  parseWindowsBuildNumber,
  resolveTerminalScrollback,
  resolveWindowsPtyOption,
  shouldTerminalCursorBlink,
} from '../../src/shared/terminal-options';

function resolveRepoRoot(): string {
  let dir = __dirname;
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      fs.existsSync(path.join(dir, 'package.json')) &&
      fs.existsSync(path.join(dir, 'src', 'renderer', 'standalone.html'))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..');
}

const ROOT = resolveRepoRoot();

describe('parseWindowsBuildNumber', () => {
  it('parses major.minor.build strings from Windows 10 and Windows 11', () => {
    assert.strictEqual(parseWindowsBuildNumber('10.0.26100'), 26100);
    assert.strictEqual(parseWindowsBuildNumber('10.0.22631.4317'), 22631);
    assert.strictEqual(parseWindowsBuildNumber('10.0.19045'), 19045);
    assert.strictEqual(parseWindowsBuildNumber('10.0.17763'), 17763);
  });

  it('accepts positive integer build numbers directly', () => {
    assert.strictEqual(parseWindowsBuildNumber(26100), 26100);
    assert.strictEqual(parseWindowsBuildNumber(19045), 19045);
  });

  it('returns undefined for invalid, zero, negative, fractional, or missing values', () => {
    assert.strictEqual(parseWindowsBuildNumber(''), undefined);
    assert.strictEqual(parseWindowsBuildNumber('10.0'), undefined);
    assert.strictEqual(parseWindowsBuildNumber('10.0.0'), undefined);
    assert.strictEqual(parseWindowsBuildNumber('not-a-version'), undefined);
    assert.strictEqual(parseWindowsBuildNumber(0), undefined);
    assert.strictEqual(parseWindowsBuildNumber(-1), undefined);
    assert.strictEqual(parseWindowsBuildNumber(26100.5), undefined);
    assert.strictEqual(parseWindowsBuildNumber(Number.NaN), undefined);
    assert.strictEqual(parseWindowsBuildNumber(Number.POSITIVE_INFINITY), undefined);
    assert.strictEqual(parseWindowsBuildNumber(null), undefined);
    assert.strictEqual(parseWindowsBuildNumber(undefined), undefined);
  });
});

describe('resolveWindowsPtyOption', () => {
  it('selects conpty with real buildNumber when win32 build >= CONPTY_MIN_WINDOWS_BUILD', () => {
    assert.deepStrictEqual(
      resolveWindowsPtyOption({ platform: 'win32', release: '10.0.26100' }),
      { backend: 'conpty', buildNumber: 26100 },
    );
    assert.deepStrictEqual(
      resolveWindowsPtyOption({ platform: 'win32', release: `10.0.${CONPTY_MIN_WINDOWS_BUILD}` }),
      { backend: 'conpty', buildNumber: CONPTY_MIN_WINDOWS_BUILD },
    );
  });

  it('selects winpty when win32 build is below ConPTY threshold', () => {
    assert.deepStrictEqual(
      resolveWindowsPtyOption({ platform: 'win32', release: '10.0.17763' }),
      { backend: 'winpty', buildNumber: 17763 },
    );
  });

  it('honors explicit backendOverride when buildNumber is valid', () => {
    assert.deepStrictEqual(
      resolveWindowsPtyOption({ platform: 'win32', release: '10.0.26100' }, 'winpty'),
      { backend: 'winpty', buildNumber: 26100 },
    );
    assert.deepStrictEqual(
      resolveWindowsPtyOption({ platform: 'win32', release: '10.0.17763' }, 'conpty'),
      { backend: 'conpty', buildNumber: 17763 },
    );
  });

  it('returns undefined when platform is not win32 or buildNumber is missing/unparseable', () => {
    assert.strictEqual(resolveWindowsPtyOption({ platform: 'darwin', release: '24.1.0' }), undefined);
    assert.strictEqual(resolveWindowsPtyOption({ platform: 'linux', release: '6.8.0' }), undefined);
    assert.strictEqual(resolveWindowsPtyOption({ platform: 'win32', release: '' }), undefined);
    assert.strictEqual(resolveWindowsPtyOption({ platform: 'win32', release: '10.0.0' }), undefined);
    assert.strictEqual(resolveWindowsPtyOption({ platform: 'win32' }), undefined);
    assert.strictEqual(resolveWindowsPtyOption(null), undefined);
    assert.strictEqual(resolveWindowsPtyOption(undefined), undefined);
  });
});

describe('resolveTerminalScrollback', () => {
  it('defaults to 5000 when unset or non-finite', () => {
    assert.strictEqual(DEFAULT_TERMINAL_SCROLLBACK, 5000);
    assert.strictEqual(resolveTerminalScrollback(undefined), 5000);
    assert.strictEqual(resolveTerminalScrollback(Number.NaN), 5000);
    assert.strictEqual(resolveTerminalScrollback(Number.POSITIVE_INFINITY), 5000);
    assert.strictEqual(resolveTerminalScrollback(Number.NEGATIVE_INFINITY), 5000);
  });

  it('rounds and clamps scrollback values into [MIN_TERMINAL_SCROLLBACK, MAX_TERMINAL_SCROLLBACK]', () => {
    assert.strictEqual(resolveTerminalScrollback(0), MIN_TERMINAL_SCROLLBACK);
    assert.strictEqual(resolveTerminalScrollback(5000), 5000);
    assert.strictEqual(resolveTerminalScrollback(10000), 10000);
    assert.strictEqual(resolveTerminalScrollback(1234.6), 1235);
    assert.strictEqual(resolveTerminalScrollback(-50), MIN_TERMINAL_SCROLLBACK);
    assert.strictEqual(resolveTerminalScrollback(999999), MAX_TERMINAL_SCROLLBACK);
  });
});

describe('buildTerminalOptions', () => {
  it('returns shared defaults (scrollback 5000, cursorBlink false, fresh theme, no windowsPty without win32)', () => {
    const opts = buildTerminalOptions();
    assert.strictEqual(opts.cols, DEFAULT_TERMINAL_COLS);
    assert.strictEqual(opts.rows, DEFAULT_TERMINAL_ROWS);
    assert.strictEqual(opts.cursorBlink, false);
    assert.strictEqual(opts.convertEol, false);
    assert.strictEqual(opts.fontFamily, TERMINAL_FONT_FAMILY);
    assert.strictEqual(opts.fontSize, TERMINAL_FONT_SIZE);
    assert.strictEqual(opts.scrollback, 5000);
    assert.strictEqual(opts.scrollOnUserInput, true);
    assert.strictEqual(opts.smoothScrollDuration, 0);
    assert.deepStrictEqual(opts.theme, TERMINAL_THEME);
    assert.notStrictEqual(opts.theme, TERMINAL_THEME, 'theme object must not alias frozen constant');
    assert.strictEqual('windowsPty' in opts, false, 'windowsPty must be omitted when hostOs is absent');
  });

  it('attaches windowsPty when hostOs is win32 with a valid build number', () => {
    const opts = buildTerminalOptions({
      cols: 140,
      rows: 40,
      hostOs: { platform: 'win32', release: '10.0.26100' },
    });
    assert.strictEqual(opts.cols, 140);
    assert.strictEqual(opts.rows, 40);
    assert.deepStrictEqual(opts.windowsPty, { backend: 'conpty', buildNumber: 26100 });
  });

  it('respects explicit overrides and falls back cleanly on invalid dimensions', () => {
    const opts = buildTerminalOptions({
      cols: 80.9,
      rows: -4,
      scrollback: 12000,
      cursorBlink: true,
      hostOs: { platform: 'darwin', release: '24.1.0' },
    });
    assert.strictEqual(opts.cols, 80);
    assert.strictEqual(opts.rows, DEFAULT_TERMINAL_ROWS);
    assert.strictEqual(opts.scrollback, 12000);
    assert.strictEqual(opts.cursorBlink, true);
    assert.strictEqual('windowsPty' in opts, false);
  });
});

describe('shouldTerminalCursorBlink', () => {
  it('returns true only when window, quiet mode, visibility, pane visibility, and pane focus all allow it', () => {
    const active = {
      windowFocused: true,
      isQuiet: false,
      documentHidden: false,
      paneVisible: true,
      paneFocused: true,
    };
    assert.strictEqual(shouldTerminalCursorBlink(active), true);
    assert.strictEqual(shouldTerminalCursorBlink({ ...active, windowFocused: false }), false);
    assert.strictEqual(shouldTerminalCursorBlink({ ...active, isQuiet: true }), false);
    assert.strictEqual(shouldTerminalCursorBlink({ ...active, documentHidden: true }), false);
    assert.strictEqual(shouldTerminalCursorBlink({ ...active, paneVisible: false }), false);
    assert.strictEqual(shouldTerminalCursorBlink({ ...active, paneFocused: false }), false);
  });
});

describe('standalone renderer & preload wiring', () => {
  it('loads terminal-options.js before standalone.js and ships the generated asset', () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'standalone.html'), 'utf8');
    const optsIdx = html.indexOf("'terminal-options.js'");
    const standaloneIdx = html.indexOf("'standalone.js'");
    assert.ok(optsIdx !== -1, 'standalone.html must load terminal-options.js');
    assert.ok(optsIdx < standaloneIdx, 'terminal-options.js must load before standalone.js');
    assert.ok(
      fs.existsSync(path.join(ROOT, 'src', 'renderer', 'terminal-options.js')),
      'src/renderer/terminal-options.js must exist',
    );
  });

  it('exposes hostOs in standalone-preload.ts', () => {
    const preload = fs.readFileSync(path.join(ROOT, 'src', 'preload', 'standalone-preload.ts'), 'utf8');
    assert.match(preload, /hostOs\s*:/);
    assert.match(preload, /getSystemVersion/);
  });
});

describe('isInPlaceSyncSpinnerBlock & compactHydrationTranscript', () => {
  it('collapses consecutive in-place synchronized spinner frames to the latest frame without dropping real output', () => {
    const mkFrame = (glyph: string) =>
      `\u001b[?2004h\u001b[?2026h\u001b[?7l\u001b[28A\r╭─── ${glyph} running task ───╮\u001b[?7h\u001b[28B\u001b[4G\u001b[?2026l`;

    assert.strictEqual(isInPlaceSyncSpinnerBlock(mkFrame('A')), '28');
    assert.strictEqual(isInPlaceSyncSpinnerBlock('\u001b[?2026hline1\r\nline2\u001b[?2026l'), null);
    assert.strictEqual(isInPlaceSyncSpinnerBlock('PS C:\\workspace> '), null);

    const header = 'Real chat output line 1\r\nReal chat output line 2\r\n';
    const flood = Array.from({ length: 500 }, (_, i) => mkFrame(i === 499 ? 'LAST' : `G${i}`)).join('');
    const tail = '\r\nPS C:\\workspace> ';
    const res = compactHydrationTranscript(header + flood + tail);

    assert.strictEqual(res.hadTuiSync, true);
    assert.strictEqual(res.collapsedFrames, 499);
    assert.ok(res.text.startsWith(header), 'preserves preceding output verbatim');
    assert.ok(res.text.includes('╭─── LAST running task ───╮'), 'keeps latest spinner frame');
    assert.ok(!res.text.includes('╭─── G0 running task ───╮'), 'drops superseded spinner frames');
    assert.ok(res.text.endsWith(tail), 'preserves trailing shell prompt verbatim');
  });

  it('closes a dangling synchronized output block (?2026h without ?2026l) and preserves multi-line TUI frames', () => {
    const multiLineFrame = '\u001b[?2026h\r\u001b[60A\r\nTitle\r\nBody\r\nFooter\u001b[?2026l';
    const resMulti = compactHydrationTranscript(multiLineFrame + multiLineFrame);
    assert.strictEqual(resMulti.collapsedFrames, 0);
    assert.strictEqual(resMulti.text, multiLineFrame + multiLineFrame);

    const dangling = 'prefix\u001b[?2026hpartial-tui-update';
    const resDangling = compactHydrationTranscript(dangling);
    assert.strictEqual(resDangling.hadTuiSync, true);
    assert.strictEqual(resDangling.text, `${dangling}\u001b[?2026l`);
  });

  it('strips terminal query sequences (OSC 10/11/12, DA1/DA2, DSR/CPR) on hydration and scopes hadTuiSync past restore separator', () => {
    const restoredWithQueries =
      '\u001b[?2026hOld agy output\u001b]11;?\u0007\u001b]10;?\u001b\\\u001b]12;?\u0007\u001b[c\u001b[0c\u001b[>c\u001b[6n\u001b[5n\u001b[?2026l' +
      '\r\n── phiên trước ──\r\n' +
      'PS E:\\Work\\themes\\Sapo> ';
    const res = compactHydrationTranscript(restoredWithQueries);
    assert.strictEqual(res.text.includes('\u001b]11;?'), false, 'OSC 11 query must be stripped before xterm replay');
    assert.strictEqual(res.text.includes('\u001b]10;?'), false, 'OSC 10 query must be stripped before xterm replay');
    assert.strictEqual(res.text.includes('\u001b]12;?'), false, 'OSC 12 query must be stripped before xterm replay');
    assert.strictEqual(res.text.includes('\u001b[c'), false, 'DA1 query must be stripped before xterm replay');
    assert.strictEqual(res.text.includes('\u001b[6n'), false, 'DSR/CPR query must be stripped before xterm replay');
    assert.ok(res.text.includes('Old agy output'), 'visible history text must be preserved');
    assert.ok(res.text.endsWith('PS E:\\Work\\themes\\Sapo> '), 'live prompt must be preserved');
    assert.strictEqual(res.hadTuiSync, false, 'pre-restart TUI sync markers before restore separator must not mark bare restored shell as TUI');
  });
});
