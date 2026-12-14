import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as Koffi from 'koffi';
import { isBenchmarkEnabled } from '../benchmark/telemetry';
import { recordLifecycleEvent } from '../diagnostics/main-lifecycle-log';
import { snapshotWindowsImage } from './process-tree-snapshot';

const NORMAL = 0x20;
const ABOVE_NORMAL = 0x8000;
const BELOW_NORMAL = 0x4000;
const QUERY_LIMITED = 0x1000;
const SET_INFORMATION = 0x0200;
type Role = 'main' | 'terminal-host' | 'network' | 'leader-watcher' | 'language-server';
type Metric = Pick<Electron.ProcessMetric, 'pid' | 'creationTime' | 'type' | 'serviceName' | 'name'>;

function enabled(): boolean {
  return process.platform === 'win32' && process.env.ANTIFAN_STARTUP_PRIORITY !== '0' && !isBenchmarkEnabled();
}

type PriorityApi = Record<'open' | 'image' | 'times' | 'get' | 'set' | 'close', ReturnType<Koffi.LibraryHandle['func']>>;

function loadApi(): PriorityApi {
  const k = (createRequire(__filename)('koffi') as typeof Koffi).load('kernel32.dll');
  return {
    open: k.func('intptr __stdcall OpenProcess(uint32, bool, uint32)'),
    image: k.func('bool __stdcall QueryFullProcessImageNameW(intptr, uint32, _Out_ void *, _Inout_ uint32 *)'),
    times: k.func('bool __stdcall GetProcessTimes(intptr, _Out_ uint64 *, _Out_ uint64 *, _Out_ uint64 *, _Out_ uint64 *)'),
    get: k.func('uint32 __stdcall GetPriorityClass(intptr)'),
    set: k.func('bool __stdcall SetPriorityClass(intptr, uint32)'),
    close: k.func('bool __stdcall CloseHandle(intptr)'),
  };
}
let api: PriorityApi | undefined;

// Keep the verified handle open through the write. Reopening by PID could target a
// different process if the original service exited between discovery and promotion.
function withImage(pid: number, image: string, write: boolean,
  visit: (win: PriorityApi, handle: number | bigint, born: number) => boolean): boolean {
  const win = api ??= loadApi();
  const handle = win.open(QUERY_LIMITED | (write ? SET_INFORMATION : 0), false, pid);
  if (!handle) return false;
  try {
    const size: [number] = [image.length + 1];
    const buf = Buffer.alloc(size[0] * 2);
    if (!win.image(handle, 0, buf, size) || buf.toString('utf16le', 0, size[0] * 2).toLowerCase() !== image.toLowerCase()) return false;
    const creation: [bigint] = [0n];
    if (!win.times(handle, creation, [0n], [0n], [0n])) return false;
    return visit(win, handle, Number(BigInt(creation[0]) / 10_000n - 11_644_473_600_000n));
  } finally {
    win.close(handle);
  }
}

function adjust(role: Role, pid: number, image: string, verified?: (born: number) => boolean): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return false;
  const background = role === 'leader-watcher' || role === 'language-server';
  const priority = background ? BELOW_NORMAL : ABOVE_NORMAL;
  try {
    return withImage(pid, image, true, (win, handle, born) => {
      if (win.get(handle) !== NORMAL || (verified && !verified(born))) return false;
      const applied = win.set(handle, priority) && win.get(handle) === priority;
      recordLifecycleEvent('process.priority', { role, targetPid: pid, priority: background ? 'BelowNormal' : 'AboveNormal', applied });
      return applied;
    });
  } catch (error) {
    recordLifecycleEvent('process.priority.error', { role, targetPid: pid, detail: String(error) });
    return false;
  }
}

export function applyOwnedPriority(role: 'main' | 'leader-watcher', pid: number | undefined): boolean {
  return enabled() && pid !== undefined && adjust(role, pid, process.execPath);
}

export async function applyTerminalHostPriority(terminal: { ping(): Promise<{ pong: boolean; pid: number }> }, expectedPid: number): Promise<boolean> {
  if (!enabled()) return false;
  try {
    const { pong, pid } = await terminal.ping();
    return pong && pid === expectedPid && adjust('terminal-host', pid, process.execPath);
  } catch {
    return false; // A lost connection belongs to the proxy's reconnect path, not to scheduling.
  }
}

// One pass after the first window opens. Never start a missing service or enumerate
// terminal descendants: only the desktop app's own language server should yield.
export function applyServicePriorities(getMetrics: () => readonly Metric[], localData = process.env.LOCALAPPDATA): void {
  if (!enabled()) return;
  try {
    for (const m of getMetrics()) {
      if (m.type !== 'Utility' || (m.serviceName ? m.serviceName !== 'network.mojom.NetworkService' : m.name !== 'Network Service')) continue;
      adjust('network', m.pid, process.execPath, born => Math.abs(born - m.creationTime) < 1);
    }
  } catch (error) {
    recordLifecycleEvent('process.priority.error', { role: 'network', detail: String(error) });
  }
  if (!localData) return;
  const install = join(localData, 'Programs', 'antigravity');
  const server = join(install, 'resources', 'bin', 'language_server.exe');
  const desktop = join(install, 'Antigravity.exe');
  try {
    for (const { pid, ppid } of snapshotWindowsImage('language_server.exe')) {
      adjust('language-server', pid, server, born => withImage(ppid, desktop, false, (_win, _handle, parentBorn) => parentBorn <= born));
    }
  } catch (error) {
    recordLifecycleEvent('process.priority.error', { role: 'language-server', detail: String(error) });
  }
}
