import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import type * as KoffiModule from 'koffi';

/**
 * Lightweight `(pid, ppid)` snapshot of the OS process table without spawning PowerShell or WMIC.
 *
 * Used by `terminal.create` to check whether an agent's shell pane still has any child process
 * before deciding to reuse it or mint a new pane. Unlike theme-watcher detection, idle probing
 * needs no command lines — only which PIDs are alive and which PIDs currently parent a child.
 */

export interface ProcessPidPair {
  pid: number;
  ppid: number;
}

const lazyRequire = createRequire(__filename);
const TH32CS_SNAPPROCESS = 0x00000002;
const MAX_PATH_WCHARS = 260;

type KoffiFunction = ReturnType<KoffiModule.LibraryHandle['func']>;

interface Kernel32ProcessApi {
  entrySize: number;
  pidOffset: number;
  ppidOffset: number;
  exeOffset: number;
  CreateToolhelp32Snapshot: KoffiFunction;
  Process32FirstW: KoffiFunction;
  Process32NextW: KoffiFunction;
  CloseHandle: KoffiFunction;
}

let kernel32Api: Kernel32ProcessApi | null | undefined;

function loadKernel32ProcessApi(): Kernel32ProcessApi | null {
  if (kernel32Api !== undefined) return kernel32Api;
  if (process.platform !== 'win32') {
    kernel32Api = null;
    return kernel32Api;
  }
  try {
    const koffi = lazyRequire('koffi') as typeof KoffiModule;
    const kernel32 = koffi.load('kernel32.dll');
    // Anonymous struct avoids global name collisions if a harness reloads the module in-process.
    const processEntry32W = koffi.struct({
      dwSize: 'uint32',
      cntUsage: 'uint32',
      th32ProcessID: 'uint32',
      th32DefaultHeapID: 'uintptr',
      th32ModuleID: 'uint32',
      cntThreads: 'uint32',
      th32ParentProcessID: 'uint32',
      pcPriClassBase: 'int32',
      dwFlags: 'uint32',
      szExeFile: koffi.array('uint16', MAX_PATH_WCHARS),
    });
    kernel32Api = {
      entrySize: koffi.sizeof(processEntry32W),
      pidOffset: koffi.offsetof(processEntry32W, 'th32ProcessID'),
      ppidOffset: koffi.offsetof(processEntry32W, 'th32ParentProcessID'),
      exeOffset: koffi.offsetof(processEntry32W, 'szExeFile'),
      CreateToolhelp32Snapshot: kernel32.func(
        'intptr __stdcall CreateToolhelp32Snapshot(uint32 dwFlags, uint32 th32ProcessID)'
      ),
      Process32FirstW: kernel32.func('bool __stdcall Process32FirstW(intptr hSnapshot, _Inout_ void *lppe)'),
      Process32NextW: kernel32.func('bool __stdcall Process32NextW(intptr hSnapshot, _Inout_ void *lppe)'),
      CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr hObject)'),
    };
  } catch (err) {
    console.warn(`[process-tree-snapshot] kernel32 unavailable: ${err instanceof Error ? err.message : String(err)}`);
    kernel32Api = null;
  }
  return kernel32Api;
}

/**
 * Parse one `/proc/<pid>/stat` line (`pid (comm) state ppid ...`) using the first `(` and last `)`
 * so process names containing spaces or nested parentheses cannot shift `ppid`.
 */
export function parseLinuxProcStat(statText: string): ProcessPidPair | null {
  const openIdx = statText.indexOf('(');
  const closeIdx = statText.lastIndexOf(')');
  if (openIdx <= 0 || closeIdx <= openIdx) return null;
  const pidText = statText.slice(0, openIdx).trim();
  if (!/^\d+$/.test(pidText)) return null;
  const pid = Number(pidText);
  const afterComm = statText.slice(closeIdx + 1).trim();
  const fields = afterComm.split(/\s+/);
  // fields[0] is process state (R/S/D/Z/...), fields[1] is ppid.
  const ppidText = fields[1];
  if (!ppidText || !/^\d+$/.test(ppidText)) return null;
  const ppid = Number(ppidText);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) return null;
  return { pid, ppid };
}

/** Parse `ps -eo pid=,ppid=` output; headers or malformed lines are skipped. */
export function parsePosixPsOutput(output: string): ProcessPidPair[] {
  const rows: ProcessPidPair[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) {
      rows.push({ pid, ppid });
    }
  }
  return rows;
}

function snapshotWindowsToolhelp(imageName?: string): ProcessPidPair[] | null {
  const api = loadKernel32ProcessApi();
  if (!api) return null;
  const snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) as number | bigint;
  const raw = typeof snap === 'bigint' ? snap : BigInt(snap);
  // INVALID_HANDLE_VALUE is -1 on both 32-bit and 64-bit Windows; 0 is NULL.
  if (raw === -1n || raw === 0n) return null;

  const entryBuf = Buffer.alloc(api.entrySize);
  const rows: ProcessPidPair[] = [];
  const match = imageName && `${imageName.toLowerCase()}\0`;
  try {
    entryBuf.writeUInt32LE(api.entrySize, 0);
    if (!api.Process32FirstW(snap, entryBuf)) return null;
    do {
      if (match && entryBuf.toString('utf16le', api.exeOffset, api.exeOffset + match.length * 2).toLowerCase() !== match) continue;
      rows.push({
        pid: entryBuf.readUInt32LE(api.pidOffset),
        ppid: entryBuf.readUInt32LE(api.ppidOffset),
      });
    } while (api.Process32NextW(snap, entryBuf));
  } finally {
    try {
      api.CloseHandle(snap);
    } catch {
      // Best-effort handle release; failure here cannot invalidate already-read rows.
    }
  }
  return rows.length > 0 ? rows : null;
}

/** Exact basename candidates only. Callers must verify the full image on the handle they use. */
export function snapshotWindowsImage(imageName: string): ProcessPidPair[] {
  return imageName ? snapshotWindowsToolhelp(imageName) ?? [] : [];
}

function snapshotLinuxProc(): ProcessPidPair[] | null {
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  const rows: ProcessPidPair[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const statText = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const parsed = parseLinuxProcStat(statText);
      if (parsed) rows.push(parsed);
    } catch {
      // Process may exit between readdirSync and readFileSync; skip it.
    }
  }
  return rows.length > 0 ? rows : null;
}

function runPosixPs(timeoutMs: number): Promise<ProcessPidPair[] | null> {
  return new Promise((resolve) => {
    let child: cp.ChildProcess;
    try {
      child = cp.spawn('ps', ['-eo', 'pid=,ppid='], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: timeoutMs,
      });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    child.once('error', () => resolve(null));
    child.once('close', (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }
      const rows = parsePosixPsOutput(out);
      resolve(rows.length > 0 ? rows : null);
    });
  });
}

/**
 * Synchronous `(pid, ppid)` snapshot when supported directly by the OS (Windows Toolhelp32,
 * Linux `/proc`). Returns `null` on unsupported platforms or when reading fails.
 */
export function snapshotProcessPidsSync(): ProcessPidPair[] | null {
  if (process.platform === 'win32') return snapshotWindowsToolhelp();
  if (process.platform === 'linux') return snapshotLinuxProc();
  return null;
}

/**
 * One snapshot of `(pid, ppid)` pairs across the OS process table, or `null` when unavailable.
 * Never spawns PowerShell or WMIC on Windows; fail-closed callers treat `null` as busy.
 */
export async function snapshotProcessPids(timeoutMs = 4_000): Promise<ProcessPidPair[] | null> {
  if (process.platform === 'win32') return snapshotWindowsToolhelp();
  if (process.platform === 'linux') return snapshotLinuxProc();
  return runPosixPs(timeoutMs);
}

let cachedPidSnapshot: { at: number; rows: readonly ProcessPidPair[] } | null = null;
let inflightPidProbe: Promise<readonly ProcessPidPair[] | null> | null = null;

/**
 * A `(pid, ppid)` snapshot no older than `maxAgeMs`. Burst `terminal.create` calls share one
 * cached snapshot or join the single in-flight probe; failed (`null`) probes are never cached.
 */
export function snapshotProcessPidsCached(
  maxAgeMs: number,
  timeoutMs?: number,
  probe: (timeoutMs?: number) => Promise<readonly ProcessPidPair[] | null> = snapshotProcessPids
): Promise<readonly ProcessPidPair[] | null> {
  if (cachedPidSnapshot && Date.now() - cachedPidSnapshot.at <= maxAgeMs) {
    return Promise.resolve(cachedPidSnapshot.rows);
  }
  if (inflightPidProbe) return inflightPidProbe;
  const running = probe(timeoutMs)
    .then((rows) => {
      cachedPidSnapshot = rows ? { at: Date.now(), rows } : null;
      return rows;
    })
    .finally(() => {
      if (inflightPidProbe === running) inflightPidProbe = null;
    });
  inflightPidProbe = running;
  return running;
}

const descendantImageCache = new Map<string, { at: number; ppidByPid: Map<number, number>; imagePids: number[] }>();

/**
 * Synchronous, zero-subprocess check whether `rootPid` (e.g. a terminal's PowerShell `shellPid`)
 * currently has a live descendant process matching `imageName` (e.g. `'agy.exe'` on Windows).
 * Shares one cached Toolhelp32 snapshot per `cacheTtlMs` across all terminals checked in a sweep.
 */
export function hasLiveDescendantImage(rootPid: number, imageName: string, cacheTtlMs = 1_000): boolean {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || !imageName) return false;
  const key = imageName.toLowerCase();
  const now = Date.now();
  let snap = descendantImageCache.get(key);
  if (!snap || now - snap.at > cacheTtlMs) {
    const allRows = snapshotProcessPidsSync();
    if (!allRows) return false;
    const ppidByPid = new Map<number, number>();
    for (const row of allRows) {
      ppidByPid.set(row.pid, row.ppid);
    }
    const imagePids =
      process.platform === 'win32'
        ? snapshotWindowsImage(imageName).map((r) => r.pid)
        : allRows.map((r) => r.pid);
    snap = { at: now, ppidByPid, imagePids };
    descendantImageCache.set(key, snap);
  }
  for (const pid of snap.imagePids) {
    let cur: number | undefined = pid;
    let depth = 0;
    while (cur !== undefined && cur > 0 && depth < 16) {
      if (cur === rootPid && depth > 0) return true;
      const parent = snap.ppidByPid.get(cur);
      if (parent === undefined || parent === cur) break;
      cur = parent;
      depth += 1;
    }
  }
  return false;
}
