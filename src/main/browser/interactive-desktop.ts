import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import type * as KoffiModule from 'koffi';

/**
 * The live app must run on the owner's interactive desktop (`WinSta0\Default`).
 *
 * A process started from an agent sandbox inherits that sandbox's desktop: every AGY `run_command`
 * runs on its own hidden `WinSta0\exebox-*` desktop, so an app launched there opens windows nobody
 * can see, and a restart script on the real desktop cannot reach it (single-instance messages do
 * not cross desktops). At boot the app checks its desktop and, when it is not the interactive one,
 * relaunches itself through `Win32_Process.Create` (which starts processes on `WinSta0\Default`,
 * outside the caller's job object) and exits. It never keeps running hidden.
 *
 * koffi is loaded only on Windows; every other platform reports no desktop and boots normally.
 */

const lazyRequire = createRequire(__filename);
const UOI_NAME = 2;

/** Argument marking a relaunch onto the interactive desktop; a second hidden boot with it gives up. */
export const DESKTOP_RELAUNCH_ARG = '--antifan-desktop-relaunch';

export interface DesktopIdentity {
  station: string;
  desktop: string;
}

export type HiddenDesktopBootAction = 'run' | 'relaunch' | 'exit';

export function isInteractiveDesktop(id: DesktopIdentity): boolean {
  return id.station.toLowerCase() === 'winsta0' && id.desktop.toLowerCase() === 'default';
}

/** Window station and desktop of the calling thread, or null off Windows or when Win32 is unavailable. */
export function currentDesktop(): DesktopIdentity | null {
  if (process.platform !== 'win32') return null;
  try {
    const koffi = lazyRequire('koffi') as typeof KoffiModule;
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const getCurrentThreadId = kernel32.func('uint32 __stdcall GetCurrentThreadId()');
    const getThreadDesktop = user32.func('intptr __stdcall GetThreadDesktop(uint32 tid)');
    const getProcessWindowStation = user32.func('intptr __stdcall GetProcessWindowStation()');
    const getUserObjectInformation = user32.func(
      'bool __stdcall GetUserObjectInformationW(intptr h, int index, _Out_ uint16_t *buf, uint32 len, _Out_ uint32 *needed)',
    );
    const nameOf = (handle: unknown): string | null => {
      if (!handle) return null;
      const buf = new Uint16Array(256);
      const needed = [0];
      if (!getUserObjectInformation(handle, UOI_NAME, buf, buf.byteLength, needed)) return null;
      const text = Buffer.from(buf.buffer).toString('utf16le');
      const end = text.indexOf('\0');
      return end >= 0 ? text.slice(0, end) : text;
    };
    const station = nameOf(getProcessWindowStation());
    const desktop = nameOf(getThreadDesktop(getCurrentThreadId()));
    return station && desktop ? { station, desktop } : null;
  } catch {
    return null;
  }
}

/**
 * What a boot that holds the single-instance lock does about its desktop. Only the live app is
 * moved (the default data root); isolated runs such as e2e tests keep their own desktop. A quit
 * request starts nothing, and a boot that already is a relaunch exits instead of looping.
 */
export function hiddenDesktopBootAction(params: {
  desktop: DesktopIdentity | null;
  argv: readonly string[];
  liveDataRoot: boolean;
  quitRequest: boolean;
}): HiddenDesktopBootAction {
  if (!params.liveDataRoot || params.desktop === null || isInteractiveDesktop(params.desktop)) return 'run';
  if (params.quitRequest || params.argv.includes(DESKTOP_RELAUNCH_ARG)) return 'exit';
  return 'relaunch';
}

/** Joins argv into one Windows command line (CommandLineToArgvW quoting rules). */
export function windowsCommandLine(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
      let out = '"';
      let slashes = 0;
      for (const ch of arg) {
        if (ch === '\\') {
          slashes += 1;
          continue;
        }
        out += ch === '"' ? '\\'.repeat(slashes * 2 + 1) + '"' : '\\'.repeat(slashes) + ch;
        slashes = 0;
      }
      return out + '\\'.repeat(slashes * 2) + '"';
    })
    .join(' ');
}

/**
 * Starts `argv` (plus the relaunch marker) on the interactive desktop through CIM
 * `Win32_Process.Create`. Returns the Win32 return value (0 = started), or null when the call failed.
 */
export function relaunchOnInteractiveDesktop(argv: readonly string[], cwd: string): number | null {
  const commandLine = windowsCommandLine([...argv.filter((arg) => arg !== DESKTOP_RELAUNCH_ARG), DESKTOP_RELAUNCH_ARG]);
  const script =
    "$r = Invoke-CimMethod -Namespace 'root/cimv2' -ClassName 'Win32_Process' -MethodName 'Create' " +
    '-Arguments @{ CommandLine = $env:ANTIFAN_RELAUNCH_COMMAND; CurrentDirectory = $env:ANTIFAN_RELAUNCH_CWD }; ' +
    'exit [int]$r.ReturnValue';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ANTIFAN_RELAUNCH_COMMAND: commandLine, ANTIFAN_RELAUNCH_CWD: cwd },
    windowsHide: true,
    timeout: 20_000,
  });
  return typeof result.status === 'number' ? result.status : null;
}
