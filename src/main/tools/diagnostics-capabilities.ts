import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type * as KoffiModule from 'koffi';
import { CapabilityCatalogue } from './capability-catalogue';
import { CapabilityError, isPersonalOwnerProjectId } from '../../shared/control-plane-contracts';
import { StorageLocations } from '../config/storage-locations';
import { isProcessAlive } from '../process/process-registry';
import { daemonVersionStatus, type DaemonVersionStatus } from '../terminal-daemon/daemon-spawner';
import { isPersonalOwnerPartitionName, isPersonalOwnerPath } from '../security/personal-owner-lock';

export const FOR_ME_MEMORY_MASK_LABEL = '[locked: For Me]';

export interface DiagnosticsMemoryMask {
  pids?: ReadonlySet<number>;
  protectedPaths?: readonly string[];
}

const lazyRequire = createRequire(__filename);

const DEFAULT_TOP_N = 10;
const MIN_TOP_N = 1;
const MAX_TOP_N = 50;
const DEFAULT_CPU_SAMPLE_MS = 150;
const DAEMON_PING_TIMEOUT_MS = 400;
const POSIX_PS_TIMEOUT_MS = 1_500;
const MIB = 1024 * 1024;
const KIB_PER_MIB = 1024;
const MAX_CMD_LENGTH = 64;

const TH32CS_SNAPPROCESS = 0x00000002;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const MAX_PATH_WCHARS = 260;

export interface DiagnosticsMemoryInput {
  topN?: number;
}

export interface ElectronAppMetricLike {
  pid: number;
  type: string;
  name?: string;
  serviceName?: string;
  cpu?: { percentCPUUsage?: number };
  memory?: { workingSetSize?: number; peakWorkingSetSize?: number; privateBytes?: number };
}

export interface SystemMemoryInfoLike {
  total?: number;
  free?: number;
  swapTotal?: number;
  swapFree?: number;
}

export interface DiagnosticsTerminalSessionLike {
  id: string;
  name?: string;
  state?: string;
  shellPid?: number;
  splitOf?: string;
}

/**
 * Minimal read-only projection of TerminalManager / DaemonTerminalProxy.
 * Never reads terminal transcripts or mutates session state.
 */
export interface DiagnosticsTerminalPort {
  listSessions?: () => unknown[];
  ping?: () => Promise<{ pong?: boolean; pid?: number; hostStartPid?: number }>;
}

export interface OsProcessRow {
  pid: number;
  ppid: number;
  cmd: string;
  rssBytes?: number | null;
  privateBytes?: number | null;
  cpuPercent?: number | null;
}

export interface ProcessStatSample {
  rssBytes: number | null;
  privateBytes: number | null;
  /** Cumulative kernel + user CPU time in 100-nanosecond ticks (Windows FILETIME unit). */
  cpuTime100ns: bigint | null;
}

export interface DaemonLiveRecordInfo {
  pid: number;
  version?: string;
}

export interface DiagnosticsTabProcessEntry {
  tabId: string;
  pane: 'desktop' | 'mobile';
  osPid: number;
  url?: string;
  title?: string;
  projectId?: string;
  windowOwnerKey?: string;
  attached?: boolean;
  active?: boolean;
  splitMode?: boolean;
  ephemeral?: boolean;
}

export interface BrowserDiagnosticsAggregate {
  windowCount: number;
  tabs: {
    total: number;
    awake: number;
    hibernated: number;
    attached: number;
    hidden: number;
    ephemeral: number;
    splitMode: number;
    liveMobilePanes: number;
    placeholderDefault: number;
  };
  networkBuffer: {
    tabCount: number;
    entryCount: number;
    maxEntriesPerTab: number;
    attachedTargetCount: number;
    inflightRequestCount: number;
    estimatedBytes?: number;
  };
  partitions: {
    activeTabCount: number;
    activeTabNames: string[];
    configuredCount: number;
  };
  tabProcesses: DiagnosticsTabProcessEntry[];
}

export interface WebContentsSummary {
  total: number;
  byType: Record<string, number>;
  byRole?: Record<string, number>;
}

export interface DiagnosticsMemoryProviders {
  getAppMetrics: () => readonly ElectronAppMetricLike[] | null;
  getSystemMemoryInfo: () => SystemMemoryInfoLike | null;
  readDaemonLiveRecord: () => DaemonLiveRecordInfo | null;
  getDaemonVersionStatus: () => DaemonVersionStatus;
  isProcessAlive: (pid: number) => boolean;
  snapshotOsProcesses: () => Promise<OsProcessRow[] | null>;
  sampleProcessStats: (pids: readonly number[]) => Map<number, ProcessStatSample>;
  readCpuTimes: () => readonly os.CpuInfo[];
  totalMemBytes: () => number;
  freeMemBytes: () => number;
  loadAvg: () => [number, number, number];
  platform: string;
  mainPid: number;
  cpuSampleMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  getBrowserDiagnostics?: () => BrowserDiagnosticsAggregate | null;
  getAllWebContentsSummary?: () => WebContentsSummary | null;
  getPersonalOwnerMemoryMask?: () => DiagnosticsMemoryMask;
}

export interface ElectronProcessSnapshot {
  pid: number;
  type: string;
  name?: string;
  serviceName?: string;
  cpuPercent: number;
  memory: {
    workingSetKb: number;
    rssMb: number;
    privateBytesKb?: number;
    privateMb?: number;
    peakWorkingSetKb?: number;
  };
  tabIds?: string[];
  tabs?: Array<Omit<DiagnosticsTabProcessEntry, 'osPid'>>;
}

export interface TreeChildProcessSnapshot {
  pid: number;
  ppid: number;
  cmd: string;
  rssMb: number | null;
  privateMb: number | null;
  cpuPercent: number | null;
}

export interface TerminalShellSnapshot {
  sessionId: string;
  name: string;
  state: string;
  splitOf?: string;
  shellPid: number | null;
  cmd?: string;
  rssMb: number | null;
  privateMb: number | null;
  cpuPercent: number | null;
  childCount: number;
  treeRssMb: number;
  treePrivateMb: number | null;
  children: TreeChildProcessSnapshot[];
}

export type TopProcessSource =
  | 'electron'
  | 'daemon-host'
  | 'terminal-shell'
  | 'terminal-child'
  | 'antifan-child';

export interface TopProcessSnapshot {
  pid: number;
  ppid: number | null;
  cmd: string;
  source: TopProcessSource;
  type?: string;
  sessionId?: string;
  rssMb: number | null;
  privateMb: number | null;
  cpuPercent: number | null;
}

export interface DiagnosticsMemoryResult {
  capturedAt: string;
  durationMs: number;
  platform: string;
  mainPid: number;
  system: {
    ram: { totalMb: number; usedMb: number; freeMb: number; usedPercent: number };
    commit?: { totalMb: number; usedMb: number; freeMb: number; usedPercent: number };
    cpu: { cores: number; model: string; usedPercent: number | null; loadAvg: [number, number, number] };
  };
  electron: {
    available: boolean;
    processCount: number;
    totalRssMb: number;
    totalPrivateMb: number | null;
    totalCpuPercent: number;
    processes: ElectronProcessSnapshot[];
  };
  terminalDaemon: {
    mode: 'daemon' | 'in-process' | 'unknown';
    pid: number | null;
    alive: boolean;
    version?: string;
    outdated?: boolean;
    cmd?: string;
    rssMb: number | null;
    privateMb: number | null;
    cpuPercent: number | null;
    sessionCount: number;
    runningSessionCount: number;
    treeProcessCount: number;
    treeTotalRssMb: number;
    treeTotalPrivateMb: number | null;
    shells: TerminalShellSnapshot[];
    otherChildren: TreeChildProcessSnapshot[];
  };
  topProcesses: {
    limit: number;
    totalInAntiFanTree: number;
    totalTreeRssMb: number;
    totalTreePrivateMb: number | null;
    items: TopProcessSnapshot[];
  };
  browser?: {
    windowCount: number;
    tabs: BrowserDiagnosticsAggregate['tabs'];
    webContents?: WebContentsSummary;
    networkBuffer: BrowserDiagnosticsAggregate['networkBuffer'];
    partitions: BrowserDiagnosticsAggregate['partitions'];
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function bytesToMb(bytes: number | null | undefined): number | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  return round1(bytes / MIB);
}

function shortCmd(raw: string | undefined): string {
  if (!raw) return 'unknown';
  const trimmed = raw.trim();
  if (!trimmed) return 'unknown';
  const base = path.basename(trimmed);
  return base.length > MAX_CMD_LENGTH ? base.slice(0, MAX_CMD_LENGTH) : base;
}

export function parseDiagnosticsMemoryInput(params: unknown): { topN: number } {
  if (params === undefined || params === null) return { topN: DEFAULT_TOP_N };
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new CapabilityError('INVALID_ARGUMENT', 'anti.diagnostics.memory: params must be an object');
  }
  const rawTopN = (params as Record<string, unknown>).topN;
  if (rawTopN === undefined) return { topN: DEFAULT_TOP_N };
  if (
    typeof rawTopN !== 'number' ||
    !Number.isInteger(rawTopN) ||
    rawTopN < MIN_TOP_N ||
    rawTopN > MAX_TOP_N
  ) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `anti.diagnostics.memory: topN must be an integer between ${MIN_TOP_N} and ${MAX_TOP_N}`
    );
  }
  return { topN: rawTopN };
}

export function computeSystemCpuPercent(
  before: readonly os.CpuInfo[],
  after: readonly os.CpuInfo[]
): number | null {
  if (before.length === 0 || before.length !== after.length) return null;
  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < before.length; i++) {
    const a = before[i]?.times;
    const b = after[i]?.times;
    if (!a || !b) continue;
    const dUser = Math.max(0, b.user - a.user);
    const dNice = Math.max(0, b.nice - a.nice);
    const dSys = Math.max(0, b.sys - a.sys);
    const dIdle = Math.max(0, b.idle - a.idle);
    const dIrq = Math.max(0, b.irq - a.irq);
    idleDelta += dIdle;
    totalDelta += dUser + dNice + dSys + dIdle + dIrq;
  }
  if (totalDelta <= 0) return null;
  const pct = ((totalDelta - idleDelta) / totalDelta) * 100;
  return round1(Math.max(0, Math.min(100, pct)));
}

/**
 * Total-machine CPU percentage (0..100, Task Manager scale) from two cumulative 100ns FILETIME
 * samples separated by `wallDeltaMs`.
 */
export function computeProcessCpuPercent(
  before100ns: bigint | null | undefined,
  after100ns: bigint | null | undefined,
  wallDeltaMs: number,
  cpuCores: number
): number | null {
  if (before100ns === null || before100ns === undefined || after100ns === null || after100ns === undefined) {
    return null;
  }
  if (!Number.isFinite(wallDeltaMs) || wallDeltaMs <= 0) return null;
  const delta100ns = after100ns - before100ns;
  if (delta100ns < 0n) return null;
  const deltaCpuMs = Number(delta100ns) / 10_000;
  const cores = Math.max(1, cpuCores);
  const pct = (deltaCpuMs / (wallDeltaMs * cores)) * 100;
  if (!Number.isFinite(pct)) return null;
  return round1(Math.max(0, Math.min(100, pct)));
}

type KoffiFunction = ReturnType<KoffiModule.LibraryHandle['func']>;

interface Win32DiagnosticsApi {
  pe32Size: number;
  pe32PidOffset: number;
  pe32PpidOffset: number;
  pe32ExeOffset: number;
  pmcSize: number;
  pmcWorkingSetOffset: number;
  pmcPrivateUsageOffset: number;
  is64Bit: boolean;
  CreateToolhelp32Snapshot: KoffiFunction;
  Process32FirstW: KoffiFunction;
  Process32NextW: KoffiFunction;
  OpenProcess: KoffiFunction;
  K32GetProcessMemoryInfo: KoffiFunction;
  GetProcessTimes: KoffiFunction;
  CloseHandle: KoffiFunction;
}

let cachedWin32Api: Win32DiagnosticsApi | null | undefined;

function loadWin32DiagnosticsApi(): Win32DiagnosticsApi | null {
  if (cachedWin32Api !== undefined) return cachedWin32Api;
  if (process.platform !== 'win32') {
    cachedWin32Api = null;
    return null;
  }
  try {
    const koffi = lazyRequire('koffi') as typeof KoffiModule;
    const kernel32 = koffi.load('kernel32.dll');
    const pe32 = koffi.struct({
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
    const pmcEx = koffi.struct({
      cb: 'uint32',
      PageFaultCount: 'uint32',
      PeakWorkingSetSize: 'uintptr',
      WorkingSetSize: 'uintptr',
      QuotaPeakPagedPoolUsage: 'uintptr',
      QuotaPagedPoolUsage: 'uintptr',
      QuotaPeakNonPagedPoolUsage: 'uintptr',
      QuotaNonPagedPoolUsage: 'uintptr',
      PagefileUsage: 'uintptr',
      PeakPagefileUsage: 'uintptr',
      PrivateUsage: 'uintptr',
    });
    cachedWin32Api = {
      pe32Size: koffi.sizeof(pe32),
      pe32PidOffset: koffi.offsetof(pe32, 'th32ProcessID'),
      pe32PpidOffset: koffi.offsetof(pe32, 'th32ParentProcessID'),
      pe32ExeOffset: koffi.offsetof(pe32, 'szExeFile'),
      pmcSize: koffi.sizeof(pmcEx),
      pmcWorkingSetOffset: koffi.offsetof(pmcEx, 'WorkingSetSize'),
      pmcPrivateUsageOffset: koffi.offsetof(pmcEx, 'PrivateUsage'),
      is64Bit: process.arch === 'x64' || process.arch === 'arm64',
      CreateToolhelp32Snapshot: kernel32.func(
        'intptr __stdcall CreateToolhelp32Snapshot(uint32 dwFlags, uint32 th32ProcessID)'
      ),
      Process32FirstW: kernel32.func('bool __stdcall Process32FirstW(intptr hSnapshot, _Inout_ void *lppe)'),
      Process32NextW: kernel32.func('bool __stdcall Process32NextW(intptr hSnapshot, _Inout_ void *lppe)'),
      OpenProcess: kernel32.func('intptr __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'),
      K32GetProcessMemoryInfo: kernel32.func('bool __stdcall K32GetProcessMemoryInfo(intptr hProcess, _Out_ void *ppsmemCounters, uint32 cb)'),
      GetProcessTimes: kernel32.func(
        'bool __stdcall GetProcessTimes(intptr hProcess, _Out_ uint64 *lpCreationTime, _Out_ uint64 *lpExitTime, _Out_ uint64 *lpKernelTime, _Out_ uint64 *lpUserTime)'
      ),
      CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr hObject)'),
    };
  } catch {
    cachedWin32Api = null;
  }
  return cachedWin32Api;
}

function readUIntPtr(buf: Buffer, offset: number, is64Bit: boolean): number {
  return is64Bit ? Number(buf.readBigUInt64LE(offset)) : buf.readUInt32LE(offset);
}

function snapshotWindowsProcesses(): OsProcessRow[] | null {
  const api = loadWin32DiagnosticsApi();
  if (!api) return null;
  const snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) as number | bigint;
  const raw = typeof snap === 'bigint' ? snap : BigInt(snap);
  if (raw === -1n || raw === 0n) return null;

  const entryBuf = Buffer.alloc(api.pe32Size);
  const rows: OsProcessRow[] = [];
  try {
    entryBuf.writeUInt32LE(api.pe32Size, 0);
    if (!api.Process32FirstW(snap, entryBuf)) return null;
    do {
      const pid = entryBuf.readUInt32LE(api.pe32PidOffset);
      if (pid <= 0) continue;
      const ppid = entryBuf.readUInt32LE(api.pe32PpidOffset);
      const rawExe = entryBuf
        .subarray(api.pe32ExeOffset, api.pe32ExeOffset + MAX_PATH_WCHARS * 2)
        .toString('utf16le');
      const nul = rawExe.indexOf('\0');
      const exe = nul >= 0 ? rawExe.slice(0, nul) : rawExe;
      rows.push({ pid, ppid, cmd: shortCmd(exe) });
    } while (api.Process32NextW(snap, entryBuf));
  } finally {
    try {
      api.CloseHandle(snap);
    } catch {
      // Best-effort handle release.
    }
  }
  return rows.length > 0 ? rows : null;
}

function sampleWindowsProcessStats(pids: readonly number[]): Map<number, ProcessStatSample> {
  const out = new Map<number, ProcessStatSample>();
  const api = loadWin32DiagnosticsApi();
  if (!api || pids.length === 0) return out;

  const memBuf = Buffer.alloc(api.pmcSize);
  const creation: [bigint] = [0n];
  const exit: [bigint] = [0n];
  const kernel: [bigint] = [0n];
  const user: [bigint] = [0n];

  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    let handle: number | bigint = 0;
    try {
      handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) as number | bigint;
      const raw = typeof handle === 'bigint' ? handle : BigInt(handle);
      if (raw === 0n || raw === -1n) continue;

      let rssBytes: number | null = null;
      let privateBytes: number | null = null;
      memBuf.fill(0);
      memBuf.writeUInt32LE(api.pmcSize, 0);
      if (api.K32GetProcessMemoryInfo(handle, memBuf, api.pmcSize)) {
        rssBytes = readUIntPtr(memBuf, api.pmcWorkingSetOffset, api.is64Bit);
        privateBytes = readUIntPtr(memBuf, api.pmcPrivateUsageOffset, api.is64Bit);
      }

      let cpuTime100ns: bigint | null = null;
      kernel[0] = 0n;
      user[0] = 0n;
      if (api.GetProcessTimes(handle, creation, exit, kernel, user)) {
        cpuTime100ns = BigInt(kernel[0]) + BigInt(user[0]);
      }

      out.set(pid, { rssBytes, privateBytes, cpuTime100ns });
    } catch {
      // Access denied or process exited between snapshot and query.
    } finally {
      const raw = typeof handle === 'bigint' ? handle : BigInt(handle);
      if (raw !== 0n && raw !== -1n) {
        try {
          api.CloseHandle(handle);
        } catch {
          // Best-effort close.
        }
      }
    }
  }
  return out;
}

export function parseLinuxProcStatRow(statText: string, pageSizeBytes = 4096): OsProcessRow | null {
  const openIdx = statText.indexOf('(');
  const closeIdx = statText.lastIndexOf(')');
  if (openIdx <= 0 || closeIdx <= openIdx) return null;
  const pidText = statText.slice(0, openIdx).trim();
  if (!/^\d+$/.test(pidText)) return null;
  const pid = Number(pidText);
  const comm = statText.slice(openIdx + 1, closeIdx);
  const fields = statText.slice(closeIdx + 1).trim().split(/\s+/);
  const ppidText = fields[1];
  if (!ppidText || !/^\d+$/.test(ppidText)) return null;
  const ppid = Number(ppidText);
  const rssPages = fields[21] && /^\d+$/.test(fields[21]) ? Number(fields[21]) : null;
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) return null;
  return {
    pid,
    ppid,
    cmd: shortCmd(comm),
    rssBytes: rssPages !== null ? rssPages * pageSizeBytes : null,
  };
}

export function parsePosixPsRows(output: string): OsProcessRow[] {
  const rows: OsProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    const pcpu = Number(match[4]);
    const comm = match[5] ?? '';
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    rows.push({
      pid,
      ppid,
      cmd: shortCmd(comm),
      rssBytes: Number.isFinite(rssKb) ? rssKb * 1024 : null,
      cpuPercent: Number.isFinite(pcpu) ? round1(pcpu) : null,
    });
  }
  return rows;
}

function snapshotLinuxProcesses(): OsProcessRow[] | null {
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  const rows: OsProcessRow[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const statText = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const parsed = parseLinuxProcStatRow(statText);
      if (parsed) rows.push(parsed);
    } catch {
      // Process exited during scan.
    }
  }
  return rows.length > 0 ? rows : null;
}

function snapshotPosixPs(timeoutMs = POSIX_PS_TIMEOUT_MS): Promise<OsProcessRow[] | null> {
  return new Promise((resolve) => {
    let child: cp.ChildProcess;
    try {
      child = cp.spawn('ps', ['-eo', 'pid=,ppid=,rss=,pcpu=,comm='], {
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
      const rows = parsePosixPsRows(out);
      resolve(rows.length > 0 ? rows : null);
    });
  });
}

async function defaultSnapshotOsProcesses(): Promise<OsProcessRow[] | null> {
  if (process.platform === 'win32') return snapshotWindowsProcesses();
  if (process.platform === 'linux') return snapshotLinuxProcesses();
  return snapshotPosixPs();
}

function defaultSampleProcessStats(pids: readonly number[]): Map<number, ProcessStatSample> {
  if (process.platform === 'win32') return sampleWindowsProcessStats(pids);
  return new Map();
}

function defaultGetAppMetrics(): readonly ElectronAppMetricLike[] | null {
  try {
    const electron = lazyRequire('electron') as { app?: { getAppMetrics?: () => ElectronAppMetricLike[] } };
    if (electron?.app && typeof electron.app.getAppMetrics === 'function') {
      return electron.app.getAppMetrics();
    }
  } catch {
    // Plain Node environment (tests / standalone scripts).
  }
  return null;
}

function defaultGetAllWebContentsSummary(): WebContentsSummary | null {
  try {
    const electron = lazyRequire('electron') as {
      webContents?: { getAllWebContents?: () => Array<{ isDestroyed?: () => boolean; getType?: () => string }> };
    };
    if (electron?.webContents && typeof electron.webContents.getAllWebContents === 'function') {
      const list = electron.webContents.getAllWebContents();
      const byType: Record<string, number> = {};
      let total = 0;
      for (const wc of list) {
        if (!wc || wc.isDestroyed?.()) continue;
        total += 1;
        let kind = 'unknown';
        try {
          if (typeof wc.getType === 'function') kind = wc.getType() || 'unknown';
        } catch {}
        byType[kind] = (byType[kind] ?? 0) + 1;
      }
      return { total, byType };
    }
  } catch {
    // Plain Node environment (tests / standalone scripts).
  }
  return null;
}

function defaultGetSystemMemoryInfo(): SystemMemoryInfoLike | null {
  const proc = process as unknown as { getSystemMemoryInfo?: () => SystemMemoryInfoLike };
  if (typeof proc.getSystemMemoryInfo !== 'function') return null;
  try {
    return proc.getSystemMemoryInfo();
  } catch {
    return null;
  }
}

function defaultReadDaemonLiveRecord(): DaemonLiveRecordInfo | null {
  let root: string;
  if (process.env.ANTIFAN_DATA_ROOT) {
    root = path.resolve(process.env.ANTIFAN_DATA_ROOT);
  } else {
    try {
      root = StorageLocations.getDataRoot();
    } catch {
      return null;
    }
  }
  const file = path.join(root, 'daemon-host', 'daemon.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown; version?: unknown };
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    return {
      pid: parsed.pid,
      ...(typeof parsed.version === 'string' && parsed.version ? { version: parsed.version } : {}),
    };
  } catch {
    return null;
  }
}

function defaultProviders(): DiagnosticsMemoryProviders {
  return {
    getAppMetrics: defaultGetAppMetrics,
    getSystemMemoryInfo: defaultGetSystemMemoryInfo,
    readDaemonLiveRecord: defaultReadDaemonLiveRecord,
    getDaemonVersionStatus: daemonVersionStatus,
    isProcessAlive,
    snapshotOsProcesses: defaultSnapshotOsProcesses,
    sampleProcessStats: defaultSampleProcessStats,
    readCpuTimes: () => os.cpus(),
    totalMemBytes: () => os.totalmem(),
    freeMemBytes: () => os.freemem(),
    loadAvg: () => {
      const avg = os.loadavg();
      return [round1(avg[0] ?? 0), round1(avg[1] ?? 0), round1(avg[2] ?? 0)];
    },
    platform: process.platform,
    mainPid: process.pid,
    cpuSampleMs: DEFAULT_CPU_SAMPLE_MS,
    now: Date.now,
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    getAllWebContentsSummary: defaultGetAllWebContentsSummary,
  };
}

export interface ProcessTreeIndex {
  byPid: Map<number, OsProcessRow>;
  childrenByPpid: Map<number, OsProcessRow[]>;
}

export function indexOsProcesses(rows: readonly OsProcessRow[]): ProcessTreeIndex {
  const byPid = new Map<number, OsProcessRow>();
  const childrenByPpid = new Map<number, OsProcessRow[]>();
  for (const row of rows) {
    if (!Number.isInteger(row.pid) || row.pid <= 0) continue;
    byPid.set(row.pid, row);
    if (Number.isInteger(row.ppid) && row.ppid > 0) {
      const list = childrenByPpid.get(row.ppid);
      if (list) list.push(row);
      else childrenByPpid.set(row.ppid, [row]);
    }
  }
  return { byPid, childrenByPpid };
}

export function collectDescendants(
  index: ProcessTreeIndex,
  rootPid: number,
  exclude?: ReadonlySet<number>
): OsProcessRow[] {
  const visited = new Set<number>([rootPid]);
  const out: OsProcessRow[] = [];
  let frontier: number[] = [rootPid];
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const pid of frontier) {
      for (const child of index.childrenByPpid.get(pid) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        if (exclude?.has(child.pid)) continue;
        out.push(child);
        next.push(child.pid);
      }
    }
    frontier = next;
  }
  return out;
}

function readTerminalSessionsMetadata(terminal?: DiagnosticsTerminalPort): DiagnosticsTerminalSessionLike[] {
  if (!terminal || typeof terminal.listSessions !== 'function') return [];
  let raw: unknown;
  try {
    raw = terminal.listSessions();
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const sessions: DiagnosticsTerminalSessionLike[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const shellPid =
      typeof rec.shellPid === 'number' && Number.isInteger(rec.shellPid) && rec.shellPid > 0
        ? rec.shellPid
        : undefined;
    sessions.push({
      id: rec.id,
      name: typeof rec.name === 'string' && rec.name ? rec.name : rec.id,
      state: typeof rec.state === 'string' && rec.state ? rec.state : 'unknown',
      ...(shellPid !== undefined ? { shellPid } : {}),
      ...(typeof rec.splitOf === 'string' && rec.splitOf ? { splitOf: rec.splitOf } : {}),
    });
  }
  return sessions;
}

async function resolveDaemonPid(
  terminal: DiagnosticsTerminalPort | undefined,
  providers: DiagnosticsMemoryProviders
): Promise<{ pid: number | null; alive: boolean; version?: string; mode: 'daemon' | 'in-process' | 'unknown' }> {
  const liveFile = providers.readDaemonLiveRecord();
  const verStatus = providers.getDaemonVersionStatus();
  let pingPid: number | null = null;
  let pingAlive = false;

  if (terminal && typeof terminal.ping === 'function') {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), DAEMON_PING_TIMEOUT_MS);
        timer.unref?.();
      });
      const res = await Promise.race([terminal.ping().catch(() => null), timeout]);
      if (res && res.pong && typeof res.pid === 'number' && Number.isInteger(res.pid) && res.pid > 0) {
        pingPid = res.pid;
        pingAlive = true;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (pingPid !== null) {
    return {
      pid: pingPid,
      alive: pingAlive,
      version: verStatus.running ?? liveFile?.version,
      mode: 'daemon',
    };
  }

  if (liveFile) {
    const alive = providers.isProcessAlive(liveFile.pid);
    return {
      pid: liveFile.pid,
      alive,
      version: verStatus.running ?? liveFile.version,
      mode: alive ? 'daemon' : 'unknown',
    };
  }

  if (terminal && typeof terminal.listSessions === 'function' && typeof terminal.ping !== 'function') {
    return {
      pid: providers.mainPid,
      alive: true,
      version: verStatus.running,
      mode: 'in-process',
    };
  }

  return {
    pid: null,
    alive: false,
    version: verStatus.running,
    mode: 'unknown',
  };
}

function compareByCostDesc(
  a: { rssMb: number | null; privateMb: number | null; cpuPercent: number | null; pid: number },
  b: { rssMb: number | null; privateMb: number | null; cpuPercent: number | null; pid: number }
): number {
  const memA = a.rssMb ?? a.privateMb ?? -1;
  const memB = b.rssMb ?? b.privateMb ?? -1;
  if (memB !== memA) return memB - memA;
  const privA = a.privateMb ?? -1;
  const privB = b.privateMb ?? -1;
  if (privB !== privA) return privB - privA;
  const cpuA = a.cpuPercent ?? -1;
  const cpuB = b.cpuPercent ?? -1;
  if (cpuB !== cpuA) return cpuB - cpuA;
  return a.pid - b.pid;
}

export async function buildDiagnosticsMemorySnapshot(
  input: { topN: number },
  terminal?: DiagnosticsTerminalPort,
  overrides?: Partial<DiagnosticsMemoryProviders>
): Promise<DiagnosticsMemoryResult> {
  const providers: DiagnosticsMemoryProviders = { ...defaultProviders(), ...overrides };
  const startedAt = providers.now();

  const rawAppMetrics = providers.getAppMetrics();
  const electronAvailable = rawAppMetrics !== null;
  const appMetrics = rawAppMetrics ?? [];
  const sessions = readTerminalSessionsMetadata(terminal);
  const [daemonInfo, osRows] = await Promise.all([
    resolveDaemonPid(terminal, providers),
    providers.snapshotOsProcesses().catch(() => null),
  ]);
  const versionStatus = providers.getDaemonVersionStatus();
  const index = indexOsProcesses(osRows ?? []);

  const electronByPid = new Map<number, ElectronAppMetricLike>();
  for (const m of appMetrics) {
    if (Number.isInteger(m.pid) && m.pid > 0) electronByPid.set(m.pid, m);
  }

  const rootPids = new Set<number>();
  if (providers.mainPid > 0) rootPids.add(providers.mainPid);
  for (const pid of electronByPid.keys()) rootPids.add(pid);
  if (daemonInfo.pid && daemonInfo.pid > 0) rootPids.add(daemonInfo.pid);
  for (const s of sessions) {
    if (s.shellPid && s.shellPid > 0) rootPids.add(s.shellPid);
  }

  const antiFanPids = new Set<number>(rootPids);
  for (const rootPid of rootPids) {
    for (const desc of collectDescendants(index, rootPid)) {
      antiFanPids.add(desc.pid);
    }
  }
  const pidList = [...antiFanPids];

  const cpuBefore = providers.readCpuTimes();
  const statsBefore = providers.sampleProcessStats(pidList);
  const sampleT1 = providers.now();
  if (providers.cpuSampleMs > 0) {
    await providers.sleep(providers.cpuSampleMs);
  }
  const sampleT2 = providers.now();
  const cpuAfter = providers.readCpuTimes();
  const statsAfter = providers.cpuSampleMs > 0 ? providers.sampleProcessStats(pidList) : statsBefore;

  const cpuCores = Math.max(1, cpuAfter.length || cpuBefore.length || 1);
  const cpuModel = (cpuAfter[0]?.model ?? cpuBefore[0]?.model ?? 'unknown').trim() || 'unknown';
  const systemCpuPercent = computeSystemCpuPercent(cpuBefore, cpuAfter);
  const wallDeltaMs = Math.max(0, sampleT2 - sampleT1);

  const resolvedStats = new Map<number, { rssMb: number | null; privateMb: number | null; cpuPercent: number | null }>();
  for (const pid of pidList) {
    const osRow = index.byPid.get(pid);
    const s1 = statsBefore.get(pid);
    const s2 = statsAfter.get(pid);
    const rssBytes = s2?.rssBytes ?? s1?.rssBytes ?? osRow?.rssBytes ?? null;
    const privateBytes = s2?.privateBytes ?? s1?.privateBytes ?? osRow?.privateBytes ?? null;
    const cpuFromDelta = computeProcessCpuPercent(s1?.cpuTime100ns, s2?.cpuTime100ns, wallDeltaMs, cpuCores);
    const cpuPercent = cpuFromDelta ?? osRow?.cpuPercent ?? null;
    resolvedStats.set(pid, {
      rssMb: bytesToMb(rssBytes),
      privateMb: bytesToMb(privateBytes),
      cpuPercent,
    });
  }

  const totalBytes = providers.totalMemBytes();
  const freeBytes = providers.freeMemBytes();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const ramTotalMb = round1(totalBytes / MIB);
  const ramUsedMb = round1(usedBytes / MIB);
  const ramFreeMb = round1(freeBytes / MIB);
  const ramUsedPercent = totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0;

  const sysMemInfo = providers.getSystemMemoryInfo();
  let commitSummary: DiagnosticsMemoryResult['system']['commit'];
  if (
    sysMemInfo &&
    typeof sysMemInfo.swapTotal === 'number' &&
    typeof sysMemInfo.swapFree === 'number' &&
    sysMemInfo.swapTotal > 0
  ) {
    const commitTotalMb = round1(sysMemInfo.swapTotal / KIB_PER_MIB);
    const commitFreeMb = round1(Math.max(0, sysMemInfo.swapFree) / KIB_PER_MIB);
    const commitUsedMb = round1(Math.max(0, sysMemInfo.swapTotal - sysMemInfo.swapFree) / KIB_PER_MIB);
    commitSummary = {
      totalMb: commitTotalMb,
      usedMb: commitUsedMb,
      freeMb: commitFreeMb,
      usedPercent: round1(((sysMemInfo.swapTotal - sysMemInfo.swapFree) / sysMemInfo.swapTotal) * 100),
    };
  }

  let electronTotalRssMb = 0;
  let electronTotalPrivateMb = 0;
  let hasElectronPrivate = false;
  let electronTotalCpu = 0;
  const memoryMask = providers.getPersonalOwnerMemoryMask?.();
  const isPersonalMasked = (pid: number, text?: string): boolean => {
    if (memoryMask?.pids?.has(pid)) return true;
    if (typeof text === 'string' && text.trim()) {
      const lower = text.toLowerCase();
      if (lower.includes('for-me-owner') || lower.includes('antifan/for-me') || lower.includes('antifan\\for-me')) {
        return true;
      }
      if (isPersonalOwnerPath(text) || isPersonalOwnerPartitionName(text)) return true;
      if (memoryMask?.protectedPaths) {
        for (const protectedPath of memoryMask.protectedPaths) {
          if (protectedPath && lower.includes(protectedPath.toLowerCase())) return true;
        }
      }
    }
    return false;
  };

  let browserDiagnostics: BrowserDiagnosticsAggregate | null = null;
  if (typeof providers.getBrowserDiagnostics === 'function') {
    try {
      browserDiagnostics = providers.getBrowserDiagnostics() ?? null;
    } catch {
      browserDiagnostics = null;
    }
  }
  let webContentsSummary: WebContentsSummary | null = null;
  if (typeof providers.getAllWebContentsSummary === 'function') {
    try {
      webContentsSummary = providers.getAllWebContentsSummary() ?? null;
    } catch {
      webContentsSummary = null;
    }
  }
  const tabsByOsPid = new Map<number, DiagnosticsTabProcessEntry[]>();
  const maskedTabPids = new Set<number>();
  if (browserDiagnostics?.tabProcesses) {
    for (const entry of browserDiagnostics.tabProcesses) {
      if (!Number.isInteger(entry.osPid) || entry.osPid <= 0) continue;
      if (
        isPersonalOwnerProjectId(entry.projectId) ||
        isPersonalMasked(entry.osPid, entry.url) ||
        isPersonalMasked(entry.osPid, entry.title) ||
        isPersonalOwnerPath(entry.url)
      ) {
        maskedTabPids.add(entry.osPid);
        continue;
      }
      let bucket = tabsByOsPid.get(entry.osPid);
      if (!bucket) {
        bucket = [];
        tabsByOsPid.set(entry.osPid, bucket);
      }
      bucket.push(entry);
    }
  }
  const electronProcesses: ElectronProcessSnapshot[] = appMetrics.map((m) => {
    const wsKb = typeof m.memory?.workingSetSize === 'number' && Number.isFinite(m.memory.workingSetSize)
      ? Math.max(0, Math.round(m.memory.workingSetSize))
      : 0;
    const privKb = typeof m.memory?.privateBytes === 'number' && Number.isFinite(m.memory.privateBytes)
      ? Math.max(0, Math.round(m.memory.privateBytes))
      : undefined;
    const peakKb = typeof m.memory?.peakWorkingSetSize === 'number' && Number.isFinite(m.memory.peakWorkingSetSize)
      ? Math.max(0, Math.round(m.memory.peakWorkingSetSize))
      : undefined;
    const rssMb = round1(wsKb / KIB_PER_MIB);
    const privateMb = privKb !== undefined ? round1(privKb / KIB_PER_MIB) : undefined;
    const cpuPct = round1(Math.max(0, m.cpu?.percentCPUUsage ?? 0));
    electronTotalRssMb += rssMb;
    if (privateMb !== undefined) {
      electronTotalPrivateMb += privateMb;
      hasElectronPrivate = true;
    }
    electronTotalCpu += cpuPct;
    const masked = isPersonalMasked(m.pid, m.name) || maskedTabPids.has(m.pid);
    const safeName = masked ? FOR_ME_MEMORY_MASK_LABEL : m.name;
    const mappedEntries = masked ? undefined : tabsByOsPid.get(m.pid);
    const mappedTabIds = mappedEntries && mappedEntries.length > 0
      ? [...new Set(mappedEntries.map((item) => item.tabId))]
      : undefined;
    const mappedTabs = mappedEntries && mappedEntries.length > 0
      ? mappedEntries.map(({ osPid: _ignoredPid, ...rest }) => rest)
      : undefined;
    return {
      pid: m.pid,
      type: m.type || 'Unknown',
      ...(safeName ? { name: safeName } : {}),
      ...(!masked && m.serviceName ? { serviceName: m.serviceName } : {}),
      cpuPercent: cpuPct,
      memory: {
        workingSetKb: wsKb,
        rssMb,
        ...(privKb !== undefined ? { privateBytesKb: privKb, privateMb } : {}),
        ...(peakKb !== undefined ? { peakWorkingSetKb: peakKb } : {}),
      },
      ...(mappedTabIds ? { tabIds: mappedTabIds } : {}),
      ...(mappedTabs ? { tabs: mappedTabs } : {}),
    };
  });
  electronProcesses.sort((a, b) => b.memory.rssMb - a.memory.rssMb || b.cpuPercent - a.cpuPercent || a.pid - b.pid);

  const claimedShellPids = new Set<number>();
  const shellOwnerByPid = new Map<number, { sessionId: string; isRootShell: boolean }>();
  const shellSnapshots: TerminalShellSnapshot[] = [];

  for (const s of sessions) {
    const shellPid = s.shellPid ?? null;
    let shellCmd: string | undefined;
    let shellRssMb: number | null = null;
    let shellPrivateMb: number | null = null;
    let shellCpu: number | null = null;
    const children: TreeChildProcessSnapshot[] = [];
    let treeRssMb = 0;
    let treePrivateMb = 0;
    let hasPrivate = false;

    if (shellPid && !claimedShellPids.has(shellPid)) {
      claimedShellPids.add(shellPid);
      shellOwnerByPid.set(shellPid, { sessionId: s.id, isRootShell: true });
      const osRow = index.byPid.get(shellPid);
      const st = resolvedStats.get(shellPid);
      shellCmd = osRow?.cmd;
      shellRssMb = st?.rssMb ?? null;
      shellPrivateMb = st?.privateMb ?? null;
      shellCpu = st?.cpuPercent ?? null;
      if (shellRssMb !== null) treeRssMb += shellRssMb;
      if (shellPrivateMb !== null) {
        treePrivateMb += shellPrivateMb;
        hasPrivate = true;
      }

      const descendants = collectDescendants(index, shellPid, claimedShellPids);
      for (const d of descendants) {
        claimedShellPids.add(d.pid);
        shellOwnerByPid.set(d.pid, { sessionId: s.id, isRootShell: false });
        const dStat = resolvedStats.get(d.pid);
        const childEntry: TreeChildProcessSnapshot = {
          pid: d.pid,
          ppid: d.ppid,
          cmd: d.cmd,
          rssMb: dStat?.rssMb ?? null,
          privateMb: dStat?.privateMb ?? null,
          cpuPercent: dStat?.cpuPercent ?? null,
        };
        if (childEntry.rssMb !== null) treeRssMb += childEntry.rssMb;
        if (childEntry.privateMb !== null) {
          treePrivateMb += childEntry.privateMb;
          hasPrivate = true;
        }
        children.push(childEntry);
      }
      children.sort(compareByCostDesc);
    }

    shellSnapshots.push({
      sessionId: s.id,
      name: s.name ?? s.id,
      state: s.state ?? 'unknown',
      ...(s.splitOf ? { splitOf: s.splitOf } : {}),
      shellPid,
      ...(shellCmd ? { cmd: shellCmd } : {}),
      rssMb: shellRssMb,
      privateMb: shellPrivateMb,
      cpuPercent: shellCpu,
      childCount: children.length,
      treeRssMb: round1(treeRssMb),
      treePrivateMb: hasPrivate ? round1(treePrivateMb) : null,
      children,
    });
  }

  shellSnapshots.sort((a, b) => {
    const runA = a.state === 'running' ? 1 : 0;
    const runB = b.state === 'running' ? 1 : 0;
    if (runB !== runA) return runB - runA;
    if (b.treeRssMb !== a.treeRssMb) return b.treeRssMb - a.treeRssMb;
    return a.sessionId.localeCompare(b.sessionId);
  });

  const daemonStats = daemonInfo.pid ? resolvedStats.get(daemonInfo.pid) : undefined;
  const daemonOsRow = daemonInfo.pid ? index.byPid.get(daemonInfo.pid) : undefined;
  const otherChildren: TreeChildProcessSnapshot[] = [];
  if (daemonInfo.pid && daemonInfo.mode === 'daemon') {
    const exclude = new Set<number>([...claimedShellPids, ...electronByPid.keys()]);
    const unattributed = collectDescendants(index, daemonInfo.pid, exclude);
    for (const row of unattributed) {
      const st = resolvedStats.get(row.pid);
      otherChildren.push({
        pid: row.pid,
        ppid: row.ppid,
        cmd: row.cmd,
        rssMb: st?.rssMb ?? null,
        privateMb: st?.privateMb ?? null,
        cpuPercent: st?.cpuPercent ?? null,
      });
    }
    otherChildren.sort(compareByCostDesc);
  }

  const daemonTreePids = new Set<number>();
  if (daemonInfo.pid && daemonInfo.mode === 'daemon') daemonTreePids.add(daemonInfo.pid);
  for (const pid of claimedShellPids) daemonTreePids.add(pid);
  for (const child of otherChildren) daemonTreePids.add(child.pid);

  let daemonTreeRssMb = 0;
  let daemonTreePrivateMb = 0;
  let daemonTreeHasPrivate = false;
  for (const pid of daemonTreePids) {
    const st = resolvedStats.get(pid);
    if (st?.rssMb !== null && st?.rssMb !== undefined) daemonTreeRssMb += st.rssMb;
    if (st?.privateMb !== null && st?.privateMb !== undefined) {
      daemonTreePrivateMb += st.privateMb;
      daemonTreeHasPrivate = true;
    }
  }

  const allTreeItems: TopProcessSnapshot[] = [];
  let totalTreeRssMb = 0;
  let totalTreePrivateMb = 0;
  let totalTreeHasPrivate = false;

  for (const pid of antiFanPids) {
    const eMetric = electronByPid.get(pid);
    const osRow = index.byPid.get(pid);
    const osStat = resolvedStats.get(pid);
    const shellOwner = shellOwnerByPid.get(pid);

    let source: TopProcessSource;
    let type: string | undefined;
    let sessionId: string | undefined;

    if (eMetric) {
      source = 'electron';
      type = eMetric.type || 'Unknown';
    } else if (daemonInfo.mode === 'daemon' && daemonInfo.pid === pid) {
      source = 'daemon-host';
    } else if (shellOwner) {
      source = shellOwner.isRootShell ? 'terminal-shell' : 'terminal-child';
      sessionId = shellOwner.sessionId;
    } else {
      source = 'antifan-child';
    }

    const electronRssMb =
      eMetric && typeof eMetric.memory?.workingSetSize === 'number' && Number.isFinite(eMetric.memory.workingSetSize)
        ? round1(Math.max(0, eMetric.memory.workingSetSize) / KIB_PER_MIB)
        : null;
    const electronPrivateMb =
      eMetric && typeof eMetric.memory?.privateBytes === 'number' && Number.isFinite(eMetric.memory.privateBytes)
        ? round1(Math.max(0, eMetric.memory.privateBytes) / KIB_PER_MIB)
        : null;
    const electronCpu =
      eMetric && typeof eMetric.cpu?.percentCPUUsage === 'number' && Number.isFinite(eMetric.cpu.percentCPUUsage)
        ? round1(Math.max(0, eMetric.cpu.percentCPUUsage))
        : null;

    const rssMb = osStat?.rssMb ?? electronRssMb;
    const privateMb = osStat?.privateMb ?? electronPrivateMb;
    const cpuPercent = eMetric ? (electronCpu ?? osStat?.cpuPercent ?? null) : (osStat?.cpuPercent ?? null);

    if (!eMetric && !osRow && rssMb === null && privateMb === null) continue;

    if (rssMb !== null) totalTreeRssMb += rssMb;
    if (privateMb !== null) {
      totalTreePrivateMb += privateMb;
      totalTreeHasPrivate = true;
    }

    const rawCmdText = osRow?.cmd ?? (eMetric ? (eMetric.name || eMetric.type) : 'unknown');
    const cmdMasked = isPersonalMasked(pid, rawCmdText) || isPersonalMasked(pid, eMetric?.name);
    allTreeItems.push({
      pid,
      ppid: osRow ? osRow.ppid : null,
      cmd: cmdMasked ? FOR_ME_MEMORY_MASK_LABEL : (osRow?.cmd ?? (eMetric ? shortCmd(eMetric.name || eMetric.type) : 'unknown')),
      source,
      ...(type ? { type } : {}),
      ...(sessionId ? { sessionId } : {}),
      rssMb,
      privateMb,
      cpuPercent,
    });
  }

  allTreeItems.sort(compareByCostDesc);

  const runningSessionCount = sessions.filter((s) => s.state === 'running').length;
  const durationMs = Math.max(0, providers.now() - startedAt);

  return {
    capturedAt: new Date(startedAt).toISOString(),
    durationMs,
    platform: providers.platform,
    mainPid: providers.mainPid,
    system: {
      ram: {
        totalMb: ramTotalMb,
        usedMb: ramUsedMb,
        freeMb: ramFreeMb,
        usedPercent: ramUsedPercent,
      },
      ...(commitSummary ? { commit: commitSummary } : {}),
      cpu: {
        cores: cpuCores,
        model: cpuModel,
        usedPercent: systemCpuPercent,
        loadAvg: providers.loadAvg(),
      },
    },
    electron: {
      available: electronAvailable,
      processCount: electronProcesses.length,
      totalRssMb: round1(electronTotalRssMb),
      totalPrivateMb: hasElectronPrivate ? round1(electronTotalPrivateMb) : null,
      totalCpuPercent: round1(electronTotalCpu),
      processes: electronProcesses,
    },
    terminalDaemon: {
      mode: daemonInfo.mode,
      pid: daemonInfo.pid,
      alive: daemonInfo.alive,
      ...(daemonInfo.version ? { version: daemonInfo.version } : {}),
      ...(versionStatus.outdated ? { outdated: true } : {}),
      ...(daemonOsRow?.cmd ? { cmd: daemonOsRow.cmd } : {}),
      rssMb: daemonStats?.rssMb ?? null,
      privateMb: daemonStats?.privateMb ?? null,
      cpuPercent: daemonStats?.cpuPercent ?? null,
      sessionCount: sessions.length,
      runningSessionCount,
      treeProcessCount: daemonTreePids.size,
      treeTotalRssMb: round1(daemonTreeRssMb),
      treeTotalPrivateMb: daemonTreeHasPrivate ? round1(daemonTreePrivateMb) : null,
      shells: shellSnapshots,
      otherChildren,
    },
    topProcesses: {
      limit: input.topN,
      totalInAntiFanTree: allTreeItems.length,
      totalTreeRssMb: round1(totalTreeRssMb),
      totalTreePrivateMb: totalTreeHasPrivate ? round1(totalTreePrivateMb) : null,
      items: allTreeItems.slice(0, input.topN),
    },
    ...(browserDiagnostics || webContentsSummary ? {
      browser: {
        windowCount: browserDiagnostics?.windowCount ?? 0,
        tabs: browserDiagnostics?.tabs ?? {
          total: 0,
          awake: 0,
          hibernated: 0,
          attached: 0,
          hidden: 0,
          ephemeral: 0,
          splitMode: 0,
          liveMobilePanes: 0,
          placeholderDefault: 0,
        },
        ...(webContentsSummary ? { webContents: webContentsSummary } : {}),
        networkBuffer: browserDiagnostics?.networkBuffer ?? {
          tabCount: 0,
          entryCount: 0,
          maxEntriesPerTab: 0,
          attachedTargetCount: 0,
          inflightRequestCount: 0,
          estimatedBytes: 0,
        },
        partitions: (() => {
          const activeTabNames = (browserDiagnostics?.partitions?.activeTabNames ?? []).filter(
            (name) => !isPersonalOwnerPartitionName(name) && !isPersonalMasked(-1, name),
          );
          return {
            activeTabCount: activeTabNames.length,
            activeTabNames,
            configuredCount: browserDiagnostics?.partitions?.configuredCount ?? 0,
          };
        })(),
      },
    } : {}),
  };
}

export function registerDiagnosticsCapabilities(
  catalogue: CapabilityCatalogue,
  terminal?: DiagnosticsTerminalPort,
  providers?: Partial<DiagnosticsMemoryProviders>
): void {
  catalogue.register<DiagnosticsMemoryInput, DiagnosticsMemoryResult>({
    name: 'anti.diagnostics.memory',
    description:
      'Read-only AntiFan resource snapshot: Electron processes (with tab OS PIDs), browser webContents/network/partition counters, terminal daemon, RAM/CPU, top N.',
    risk: 'read',
    requiresBrowserTarget: false,
    policy: {
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: false,
      schedulerLane: 'unbounded',
      duplicateMode: 'in-process-join',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'read',
      timeoutMs: 10_000,
      retentionPolicy: 'ephemeral',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: 5_000,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        topN: { type: 'number', description: 'Top N processes (1-50, default 10)' },
      },
    },
    execute: (params: DiagnosticsMemoryInput) => {
      const parsed = parseDiagnosticsMemoryInput(params);
      return buildDiagnosticsMemorySnapshot(parsed, terminal, providers);
    },
  });
}
