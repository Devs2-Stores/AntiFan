/**
 * Terminal Host spawner — owns the L1→L2→L3 start/survive chain and re-attach.
 *
 * The daemon is a detached headless Electron process (run as Node via ELECTRON_RUN_AS_NODE=1) that
 * owns every PTY, so a GUI restart cannot kill live terminal sessions. This module decides HOW the
 * host comes up and whether it can outlive the GUI at all:
 *
 *   L0  re-attach — a host is already running and healthy; reuse it (the common restart path).
 *   L1  spawn(execPath, [entry], {detached:true, stdio:'ignore'}) + unref() — the POSIX path, and
 *       the Windows fallback when WMI fails. On Windows a detached child is still the GUI's child:
 *       every `taskkill /PID <gui> /T` (dev restart, launcher teardown, probes) reaps it and every
 *       live PTY with it, so it is never the first choice there.
 *   L2  WMI Win32_Process.Create — the created process is parented to wmiprvse.exe, outside the
 *       GUI's job, so it survives even when JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE is set. This is the
 *       only mechanism here that actually escapes a job; `powershell Start-Process` does NOT (the
 *       child still inherits the caller's job), so it is deliberately not used.
 *   L3  STRICT_JOB_OBJECT_ENFORCED — the GUI is in a kill-on-close job AND the WMI escape failed.
 *       Nothing the GUI spawns can outlive it, so the caller degrades to in-process PTYs (today's
 *       working behaviour) instead of pretending.
 *
 * Job membership is detected, not inferred from spawn failure: an L1 child can report healthy yet
 * still be job-bound, which only shows up when the GUI exits — too late. IsProcessInJob is queried
 * up front so the chain picks the surviving mechanism on the first try.
 */
import { spawn, execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import WebSocket from 'ws';
import { StorageLocations } from '../config/storage-locations';
import { isProcessAlive } from '../process/process-registry';
const HOST = '127.0.0.1';
const HANDSHAKE_TIMEOUT_MS = 15000;
const HEALTH_TIMEOUT_MS = 5000;
const POLL_MS = 250;
/**
 * Bound on the PowerShell that runs Win32_Process.Create. Normally ~1-2 s; on 02/11/2026, with the
 * system out of commit, it took longer than the former 15 s and the spawner fell back to a detached
 * child of the GUI. The call is asynchronous, so a long bound costs boot time, not a frozen GUI.
 */
const WMI_SPAWN_TIMEOUT_MS = 60_000;

export type SpawnMode = 'attached' | 'detached' | 'wmi' | 'in-process';

export interface DaemonHandle {
  mode: Exclude<SpawnMode, 'in-process'>;
  pid: number;
  port: number;
  token: string;
  version: string;
  /**
   * Set on a re-attached host whose version differs from the staged bundle: it keeps running (a
   * replacement would orphan every shell it holds) but its code is older than the build on disk.
   */
  outdated?: boolean;
}

export interface DaemonSpawnResult {
  mode: SpawnMode;
  handle?: DaemonHandle;
  /** Set when mode === 'in-process': why no daemon could be started/attached. */
  reason?: string;
  /** One line per spawn mechanism that failed before the result was reached, in attempt order. */
  failures?: string[];
}

interface StagedPointer {
  version: string;
  dir: string;
  entry: string;
}

interface LiveRecord {
  pid: number;
  port: number;
  token: string;
  version: string;
  handshakePath: string;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
function dataRoot(): string {
  if (process.env.ANTIFAN_DATA_ROOT) return path.resolve(process.env.ANTIFAN_DATA_ROOT);
  try {
    return StorageLocations.getDataRoot();
  } catch {
    for (const candidate of ['E:\\Work\\.antifan-data', 'E:\\.antifan-data', 'D:\\Work\\.antifan-data']) {
      if (fs.existsSync(path.dirname(candidate))) return candidate;
    }
    return path.join(process.env.LOCALAPPDATA || process.cwd(), 'antifan-data');
  }
}

function hostRoot(): string {
  return path.join(dataRoot(), 'daemon-host');
}

function liveRecordPath(): string {
  return path.join(hostRoot(), 'daemon.json');
}

/** Read the staged-version pointer published by stage-daemon-host.mjs. */
export function resolveStagedEntry(): StagedPointer | null {
  const pointerPath = path.join(hostRoot(), 'current.json');
  try {
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as StagedPointer;
    if (!pointer.entry || !fs.existsSync(pointer.entry)) return null;
    return pointer;
  } catch {
    return null;
  }
}

/** The running host's staged-versus-running comparison, for whoever wants to tell the user a restart is due. */
export interface DaemonVersionStatus {
  /** Version of the host this process last attached to or spawned; undefined while none has been. */
  running?: string;
  /** Version the staged pointer names right now; undefined when nothing is staged. */
  staged?: string;
  /** True only when both are known and differ. */
  outdated: boolean;
}

/** How long a staged-pointer read is reused: `terminal.list` can be polled, the pointer changes only on a build. */
const STAGED_VERSION_MEMO_MS = 5_000;

let lastDaemonVersion: string | undefined;
let stagedVersionMemo: { pointerPath: string; version: string | undefined; at: number } | undefined;
const reportedVersionMismatches = new Set<string>();

function readStagedVersion(): string | undefined {
  const pointerPath = path.join(hostRoot(), 'current.json');
  const now = Date.now();
  if (stagedVersionMemo && stagedVersionMemo.pointerPath === pointerPath && now - stagedVersionMemo.at < STAGED_VERSION_MEMO_MS) {
    return stagedVersionMemo.version;
  }
  const version = resolveStagedEntry()?.version;
  stagedVersionMemo = { pointerPath, version, at: now };
  return version;
}

/**
 * Whether the host this process is attached to runs an older bundle than the one staged on disk.
 * Never kills or replaces anything: it only reports, so the user can pick the moment to restart the
 * daemon (which ends every live shell).
 */
export function daemonVersionStatus(): DaemonVersionStatus {
  const running = lastDaemonVersion;
  const staged = readStagedVersion();
  return {
    ...(running !== undefined ? { running } : {}),
    ...(staged !== undefined ? { staged } : {}),
    outdated: running !== undefined && staged !== undefined && running !== staged,
  };
}

/** Test seam: forget the remembered host version, the staged-pointer memo and the once-per-pair log record. */
export function resetDaemonVersionStateForTesting(): void {
  lastDaemonVersion = undefined;
  stagedVersionMemo = undefined;
  reportedVersionMismatches.clear();
}

function readLiveRecord(): LiveRecord | null {
  try {
    const rec = JSON.parse(fs.readFileSync(liveRecordPath(), 'utf8')) as LiveRecord;
    if (!rec.pid || !rec.port || !rec.token) return null;
    return rec;
  } catch {
    return null;
  }
}

function writeLiveRecord(rec: LiveRecord): void {
  const file = liveRecordPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, file);
}

function clearLiveRecord(): void {
  try { fs.rmSync(liveRecordPath(), { force: true }); } catch { /* best effort */ }
}

/**
 * Is the GUI process inside a job object? When it is, a plain detached child inherits that job and
 * dies with the GUI under KILL_ON_JOB_CLOSE — so L1 is skipped and the chain goes straight to the
 * WMI escape. Returns 'in-job' | 'free' | 'unknown' (unknown is treated as free: L1 is tried, and
 * the post-spawn survival check still catches a hidden job).
 *
 * Asynchronous because the answer costs one PowerShell start (1-8 s on a loaded machine): run
 * synchronously it held the GUI's main thread for the whole of it at boot, and every window waits
 * on that thread. The boolean is cached, and a concurrent second call joins the first.
 */
let cachedJobMembership: 'in-job' | 'free' | 'unknown' | null = null;
let jobMembershipInFlight: Promise<'in-job' | 'free' | 'unknown'> | null = null;
export function resetJobMembershipCacheForTesting(): void {
  cachedJobMembership = null;
  jobMembershipInFlight = null;
}

async function detectJobMembership(): Promise<'in-job' | 'free' | 'unknown'> {
  if (process.platform !== 'win32') return 'free';
  if (cachedJobMembership !== null) return cachedJobMembership;
  jobMembershipInFlight ??= (async () => {
    const script = [
      '$sig = "[DllImport(\\"kernel32.dll\\")] public static extern bool IsProcessInJob(System.IntPtr h, System.IntPtr j, out bool r);"',
      '$t = Add-Type -MemberDefinition $sig -Name J -Namespace W -PassThru',
      '$r = $false',
      '$null = $t::IsProcessInJob((Get-Process -Id ' + process.pid + ').Handle, [System.IntPtr]::Zero, [ref]$r)',
      'if ($r) { "in-job" } else { "free" }',
    ].join('; ');
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
    }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())));
    try {
      const out = (await promise).trim();
      cachedJobMembership = out === 'in-job' ? 'in-job' : out === 'free' ? 'free' : 'unknown';
    } catch {
      cachedJobMembership = 'unknown';
    }
    jobMembershipInFlight = null;
    return cachedJobMembership;
  })();
  return jobMembershipInFlight;
}

/**
 * The host owns every interactive PTY and runs them on ConPTY: measured keypress→echo through
 * winpty was p50 257 ms / p90 635 ms for a full-repaint agent TUI vs 68 / 308 ms on ConPTY. (The
 * host's worker already landed on ConPTY implicitly through node-pty's default; this makes it the
 * stated choice.) The GUI process keeps winpty (DEFAULT_USE_CONPTY) because its exit is what ConPTY
 * once hung; the host's shutdown has a forced-exit deadline instead. An explicit
 * ANTIFAN_USE_CONPTY in the GUI's environment (including '0' to force winpty) still wins.
 */
export function daemonEnv(token: string, version: string, extra: Record<string, string>): Record<string, string> {
  return {
    ANTIFAN_USE_CONPTY: '1',
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ANTIFAN_TERMINAL_HOST_TOKEN: token,
    ANTIFAN_TERMINAL_HOST_VERSION: version,
    ...extra,
  } as Record<string, string>;
}

export const DAEMON_MAX_SEMI_SPACE_SIZE_MB = 8;
export const DAEMON_SEMI_SPACE_FLAG = `--max-semi-space-size=${DAEMON_MAX_SEMI_SPACE_SIZE_MB}`;

const SEMI_SPACE_FLAG_RE = /(?:^|\s)--max-semi-space-size(?:=|\s|$)/;

/**
 * Builds the V8/Node execArgv for the spawned terminal daemon process.
 * Caps V8 young-gen semi-space to 8 MiB on 16 GB machines unless an explicit
 * `--max-semi-space-size` flag is already present in `baseExecArgv` or `NODE_OPTIONS`.
 */
export function buildDaemonExecArgv(
  baseExecArgv: readonly string[] = [],
  nodeOptions: string | undefined = process.env.NODE_OPTIONS,
): string[] {
  const out = [...baseExecArgv];
  const hasInArgv = out.some((arg) => arg === '--max-semi-space-size' || arg.startsWith('--max-semi-space-size='));
  const hasInNodeOptions = typeof nodeOptions === 'string' && SEMI_SPACE_FLAG_RE.test(nodeOptions);
  if (!hasInArgv && !hasInNodeOptions) {
    out.push(DAEMON_SEMI_SPACE_FLAG);
  }
  return out;
}

/** Builds the complete argv (excluding execPath) for launching the terminal daemon host. */
export function buildDaemonSpawnArgs(
  entry: string,
  handshake: string,
  logFile: string,
  cwd: string,
  options?: { execArgv?: readonly string[]; nodeOptions?: string },
): string[] {
  const execArgv = buildDaemonExecArgv(options?.execArgv, options?.nodeOptions);
  return [...execArgv, entry, '--handshake', handshake, '--log', logFile, '--cwd', cwd, '--port', '0'];
}

/** L1: detached spawn. The child still inherits the GUI's job (if any) — only used when free. */
function spawnDetached(entry: string, handshake: string, logFile: string, cwd: string, env: Record<string, string>): number {
  // The host token is kept out of the child's environment block: any same-user process can read
  // that block, and this path owns the child's stdin, so the token travels over the pipe instead.
  // L2 has no pipe and keeps the env var.
  const { ANTIFAN_TERMINAL_HOST_TOKEN: token, ...childEnv } = env;
  const args = buildDaemonSpawnArgs(entry, handshake, logFile, cwd, { nodeOptions: childEnv.NODE_OPTIONS });
  const child = spawn(process.execPath, args, {
    cwd,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
    env: childEnv,
  });
  if (child.stdin) {
    child.stdin.write(`${token}\n`);
    child.stdin.end();
  }
  child.unref();
  return child.pid ?? 0;
}

/**
 * One argv element quoted the way CommandLineToArgvW reads it back: backslashes are literal except
 * before a quote, so runs preceding a quote (or the closing quote) are doubled.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * L2: WMI Win32_Process.Create. The new process is parented to the WMI provider host, outside the
 * GUI's job object and outside its process tree, so neither KILL_ON_JOB_CLOSE nor a tree kill of the
 * GUI reaches it. The executable is launched directly - no `cmd /c` wrapper, whose quote stripping
 * and `%VAR%` expansion would mangle paths - and its whole environment block rides in
 * Win32_ProcessStartup.EnvironmentVariables. That block and the argv reach PowerShell over stdin,
 * so the host token never appears on any process command line.
 */
async function spawnViaWmi(entry: string, handshake: string, logFile: string, cwd: string, env: Record<string, string>): Promise<number> {
  const args = buildDaemonSpawnArgs(entry, handshake, logFile, cwd, { nodeOptions: env.NODE_OPTIONS });
  const commandLine = [process.execPath, ...args]
    .map(quoteWindowsArg)
    .join(' ');
  const environment = Object.entries(env)
    .filter(([key, value]) => key !== '' && !key.startsWith('=') && typeof value === 'string')
    .map(([key, value]) => `${key}=${value}`);
  const ps = [
    '$in = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ EnvironmentVariables = [string[]]$in.env; ShowWindow = [uint16]0 }',
    '$p = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = [string]$in.commandLine; CurrentDirectory = [string]$in.cwd; ProcessStartupInformation = $si }',
    'if ($p.ReturnValue -eq 0) { $p.ProcessId } else { "ERR:$($p.ReturnValue)" }',
  ].join('; ');
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: WMI_SPAWN_TIMEOUT_MS,
  }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())));
  child.stdin?.end(JSON.stringify({ commandLine, cwd, env: environment }));
  const out = await promise;
  const pid = Number(out);
  // `ERR:<n>` is Win32_Process.Create's own return code (2 access denied, 9 path not found, ...).
  if (!Number.isFinite(pid) || pid <= 0) throw new Error(`Win32_Process.Create answered ${JSON.stringify(out.slice(0, 120))}`);
  return pid;
}

/** Wait for the host to publish its handshake file (pid + port + token). */
async function waitForHandshake(handshakePath: string, spawnedPid: number): Promise<LiveRecord | null> {
  const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(handshakePath)) {
      try {
        const info = JSON.parse(fs.readFileSync(handshakePath, 'utf8')) as LiveRecord;
        if (info.pid && info.port && info.token) return { ...info, handshakePath };
      } catch { /* partial write; keep polling */ }
    }
    if (spawnedPid && !isProcessAlive(spawnedPid)) return null;
    await delay(POLL_MS);
  }
  return null;
}

/** Health probe: connect with the token and answer terminalHostPing. */
async function probeHealth(port: number, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean, ws?: WebSocket) => {
      if (settled) return;
      settled = true;
      try { ws?.close(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), HEALTH_TIMEOUT_MS);
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://${HOST}:${port}/`, { headers: { 'x-antifan-token': token } });
    } catch {
      clearTimeout(timer);
      return done(false);
    }
    const finish = (ok: boolean) => { clearTimeout(timer); done(ok, ws); };
    ws.once('open', () => {
      const id = 'health-1';
      const onMsg = (raw: WebSocket.RawData) => {
        try {
          const frame = JSON.parse(String(raw));
          if (frame.id === id) { ws.off('message', onMsg); finish(Boolean(frame.success)); }
        } catch { /* ignore */ }
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify({ id, method: 'terminalHostPing', params: {} }));
    });
    ws.once('error', () => finish(false));
    ws.once('unexpected-response', () => finish(false));
  });
}

/**
 * Bring up (or re-attach to) the terminal host.
 *
 * Order: re-attach → pick L1 or L2 by job membership → L3 degrade. A second spawn mechanism is only
 * attempted when the first fails to produce a healthy host, not merely when it was the "wrong" kind.
 *
 * `onlyIfDead` is the reconnect path's mode: a healthy recorded host is still re-attached (it may
 * have moved port), but a recorded host whose process is alive and does not answer is left alone —
 * replacing it would orphan every shell it still holds. Boot keeps the replace-on-silence default.
 */
export async function ensureDaemon(opts: { cwd?: string; onlyIfDead?: boolean } = {}): Promise<DaemonSpawnResult> {
  const cwd = opts.cwd || process.cwd();
  /* ---- L0: re-attach to a live host ---- */
  const existing = readLiveRecord();
  const existingAlive = Boolean(existing && isProcessAlive(existing.pid));
  if (existing && existingAlive && (await probeHealth(existing.port, existing.token))) {
    // The recorded host keeps running whatever the staged bundle says: replacing it would end every
    // shell it holds. A version gap is only reported, once per pair, so the user can choose when to restart.
    lastDaemonVersion = existing.version;
    stagedVersionMemo = undefined;
    const stagedNow = resolveStagedEntry();
    const outdated = Boolean(stagedNow && stagedNow.version !== existing.version);
    if (outdated && stagedNow) {
      const pair = `${existing.version}->${stagedNow.version}`;
      if (!reportedVersionMismatches.has(pair)) {
        reportedVersionMismatches.add(pair);
        try {
          fs.appendFileSync(
            path.join(hostRoot(), 'daemon.log'),
            `[${new Date().toISOString()}] spawner: attached to daemon pid ${existing.pid} running ${existing.version} but ${stagedNow.version} is staged; restart the daemon to load it (this ends every live shell)\n`
          );
        } catch { /* log is best-effort */ }
      }
    }
    return {
      mode: 'attached',
      handle: { mode: 'attached', pid: existing.pid, port: existing.port, token: existing.token, version: existing.version, outdated },
    };
  }
  if (existing && existingAlive && opts.onlyIfDead) {
    return { mode: 'in-process', reason: `respawn refused: daemon pid ${existing.pid} is alive but not answering` };
  }
  if (existing) clearLiveRecord(); // stale record from a dead or silent host

  const staged = resolveStagedEntry();
  if (!staged) {
    return { mode: 'in-process', reason: 'no staged daemon bundle (run scripts/stage-daemon-host.mjs)' };
  }

  const job = await detectJobMembership();
  const token = crypto.randomBytes(24).toString('hex');
  const handshakePath = path.join(hostRoot(), 'daemon-handshake.json');
  const logFile = path.join(hostRoot(), 'daemon.log');
  fs.mkdirSync(hostRoot(), { recursive: true });
  try { fs.rmSync(handshakePath, { force: true }); } catch { /* stale handshake */ }

  const env = daemonEnv(token, staged.version, { ANTIFAN_DATA_ROOT: dataRoot() });

  // On Windows the daemon must not be the GUI's descendant: a tree kill of the GUI (dev restart,
  // launcher teardown) would take every live PTY with it. WMI parents it to wmiprvse.exe. The
  // detached child is kept only as a fallback, and dropped when the GUI's job would kill it anyway.
  const wmi = { mode: 'wmi' as const, run: () => spawnViaWmi(staged.entry, handshakePath, logFile, cwd, env) };
  const detached = { mode: 'detached' as const, run: () => spawnDetached(staged.entry, handshakePath, logFile, cwd, env) };
  const mechanisms: Array<{ mode: 'detached' | 'wmi'; run: () => number | Promise<number> }> =
    process.platform !== 'win32' ? [detached] : job === 'in-job' ? [wmi] : [wmi, detached];

  // Every failed mechanism is written to the host log the moment it fails, so a fallback to the
  // detached child (which a tree kill of the GUI reaps) is never silent.
  const failures: string[] = [];
  const fail = (mode: string, why: string): void => {
    const line = `${mode}: ${why}`;
    failures.push(line);
    try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] spawner: ${line}\n`); } catch { /* log is best-effort */ }
  };

  for (const mech of mechanisms) {
    let spawnedPid = 0;
    let timedOut = false;
    try {
      spawnedPid = await mech.run();
    } catch (err) {
      // execFile marks the child it killed at the timeout bound.
      timedOut = err instanceof Error && 'killed' in err && err.killed === true;
      fail(mech.mode, timedOut
        ? `spawn timed out after ${WMI_SPAWN_TIMEOUT_MS}ms`
        : `spawn threw: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      // A PowerShell killed at the bound may already have called Win32_Process.Create: wait for
      // that host's handshake before starting a second one that would race it for the record.
      if (!timedOut) continue;
    }
    if (!spawnedPid && !timedOut) {
      fail(mech.mode, 'spawn returned no pid');
      continue;
    }

    const rec = await waitForHandshake(handshakePath, spawnedPid);
    if (!rec) {
      fail(mech.mode, spawnedPid
        ? `pid ${spawnedPid} died or published no handshake within ${HANDSHAKE_TIMEOUT_MS}ms`
        : `no host published a handshake within ${HANDSHAKE_TIMEOUT_MS}ms after the timeout`);
      continue;
    }
    if (!(await probeHealth(rec.port, rec.token))) {
      fail(mech.mode, `host pid ${rec.pid} failed the health probe on port ${rec.port}`);
      continue;
    }

    writeLiveRecord({ pid: rec.pid, port: rec.port, token: rec.token, version: rec.version, handshakePath });
    lastDaemonVersion = rec.version;
    return {
      mode: mech.mode,
      handle: { mode: mech.mode, pid: rec.pid, port: rec.port, token: rec.token, version: rec.version },
      ...(failures.length ? { failures } : {}),
    };
  }

  return {
    mode: 'in-process',
    failures,
    reason:
      job === 'in-job'
        ? 'STRICT_JOB_OBJECT_ENFORCED: GUI is in a kill-on-close job and the WMI escape failed; degrading to in-process PTYs'
        : 'daemon failed to start via detached spawn and WMI; degrading to in-process PTYs',
  };
}
