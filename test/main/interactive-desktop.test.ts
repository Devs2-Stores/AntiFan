import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  DESKTOP_RELAUNCH_ARG,
  currentDesktop,
  hiddenDesktopBootAction,
  windowsCommandLine,
} from '../../src/main/browser/interactive-desktop';

const HIDDEN = { station: 'WinSta0', desktop: 'exebox-TJBBXPXGROR6YWWC2RHF575EQX' };
const REAL = { station: 'WinSta0', desktop: 'Default' };
const ARGV = ['E:\\Work\\apps\\AntiFan\\node_modules\\electron\\dist\\electron.exe', 'E:\\Work\\apps\\AntiFan', '--allow-eval'];

describe('hiddenDesktopBootAction', () => {
  it('relaunches the live app booted on a hidden desktop', () => {
    assert.equal(hiddenDesktopBootAction({ desktop: HIDDEN, argv: ARGV, liveDataRoot: true, quitRequest: false }), 'relaunch');
  });

  it('runs on the interactive desktop, in isolated data roots, and when the desktop is unknown', () => {
    assert.equal(hiddenDesktopBootAction({ desktop: REAL, argv: ARGV, liveDataRoot: true, quitRequest: false }), 'run');
    assert.equal(hiddenDesktopBootAction({ desktop: { station: 'winsta0', desktop: 'DEFAULT' }, argv: ARGV, liveDataRoot: true, quitRequest: false }), 'run');
    assert.equal(hiddenDesktopBootAction({ desktop: HIDDEN, argv: ARGV, liveDataRoot: false, quitRequest: false }), 'run');
    assert.equal(hiddenDesktopBootAction({ desktop: null, argv: ARGV, liveDataRoot: true, quitRequest: false }), 'run');
  });

  it('exits without relaunching for a quit request or a second hidden boot', () => {
    assert.equal(hiddenDesktopBootAction({ desktop: HIDDEN, argv: ARGV, liveDataRoot: true, quitRequest: true }), 'exit');
    assert.equal(
      hiddenDesktopBootAction({ desktop: HIDDEN, argv: [...ARGV, DESKTOP_RELAUNCH_ARG], liveDataRoot: true, quitRequest: false }),
      'exit',
    );
    assert.equal(hiddenDesktopBootAction({ desktop: { station: 'Service-0x0-3e7$', desktop: 'Default' }, argv: ARGV, liveDataRoot: true, quitRequest: false }), 'relaunch');
  });
});

describe('windowsCommandLine', () => {
  it('round-trips through CommandLineToArgvW rules', { skip: process.platform !== 'win32' }, () => {
    const argv = ['C:\\Program Files\\x\\electron.exe', 'E:\\Work\\apps\\AntiFan', 'a b\\', 'q"uote', '', '--allow-eval'];
    const line = windowsCommandLine(argv);
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Add-Type -Namespace W -Name A -MemberDefinition '[DllImport(\"shell32.dll\", CharSet=CharSet.Unicode)] public static extern IntPtr CommandLineToArgvW(string l, out int n);'; " +
          '$n = 0; $p = [W.A]::CommandLineToArgvW($env:LINE, [ref]$n); ' +
          '$out = for ($i = 0; $i -lt $n; $i++) { [Runtime.InteropServices.Marshal]::PtrToStringUni([Runtime.InteropServices.Marshal]::ReadIntPtr($p, $i * [IntPtr]::Size)) }; ' +
          'ConvertTo-Json -Compress @($out)',
      ],
      { env: { ...process.env, LINE: line }, encoding: 'utf8', windowsHide: true },
    );
    assert.deepEqual(JSON.parse(ps.stdout.trim()), argv);
  });
});

describe('currentDesktop', () => {
  it('names the station and desktop of this process on Windows', { skip: process.platform !== 'win32' }, () => {
    const id = currentDesktop();
    assert.ok(id, 'Win32 desktop lookup returned null');
    assert.match(id.station, /\S/);
    assert.match(id.desktop, /\S/);
  });
});
