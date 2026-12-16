import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { StorageLocations } from '../config/storage-locations';
import { spawnOwned } from '../process/spawn-owned';
import { applyOwnedPriority } from '../process/startup-priority';
import { leaderJobsRoot } from './leader-jobs-board';
import { createLeaderObservationRecorder, type LeaderPaneObservationPorts } from './leader-observations';
import { LeaderRegistry } from './leader-registry';
import { leaderRunsDir } from './leader-runtime';

/**
 * The wake side of a Leader, hosted by the app instead of by the Leader itself.
 *
 * A Leader finds out a worker needs it only when something writes its inbox and then types into its
 * idle pane. Until this host existed that something was an OMP service the Leader had to start by
 * hand (`fleet-watch --serve` + `leader-wake --watch`): one forgotten command and a worker sat at
 * NEEDS_INPUT for 25 minutes (owner report, 29/11/2026). So main keeps the watcher alive instead:
 *
 * - `leader-wake.mjs --watch --leader <id>` per Leader that has an open job. It scans the fleet itself
 *   when no `--serve` owns the ledger, so one child covers both halves, and it exits 0 once no open
 *   job remains; the next tick starts it again when a job appears.
 * - Auto-release of done workers: a worker terminal is closed about two minutes after
 *   `worker_done` (owner: "Worker nào hết việc thì đóng Terminal luôn"). The
 *   reopen risk is a Leader dispatching a follow-up round right after a worker finished, so this host
 *   closes a pane only after `reap --list` named it a candidate for {@link RELEASE_GRACE_MS}.
 *
 * Whatever the scripts decide is reaped stays their decision: this file only schedules them.
 * `ANTIFAN_KEEP_LEADER_WORKERS=1` keeps panes open (same spirit as `close --keep-workers`).
 */

/** How often the host reconciles watchers and re-reads reap candidates while active. */
const TICK_MS = 60_000;
/** Maximum idle poll interval when zero jobs/watchers/candidates are active (5x active tick). */
const MAX_IDLE_TICK_MULTIPLIER = 5;
/** Maximum cooldown multiplier between empty `reap --list` scans for an unchanged leader job set. */
const MAX_EMPTY_REAP_BACKOFF_MULTIPLIER = 15;
/** A one-shot script (`reap`) that sits this long is killed: a stuck bridge call must not pin the pass forever. */
const SCRIPT_TIMEOUT_MS = 120_000;
/** A reap candidate must be seen this long before its pane is closed, so a quick follow-up still lands. */
export const RELEASE_GRACE_MS = 2 * 60_000;

const DONE_JOB_STATES: Record<string, true> = { verified: true, closed: true, 'user-approved': true };

/** Reap passes allowed to run at once; each is a child process that can sit on a bridge call for minutes. */
const MAX_CONCURRENT_REAPS = 2;

/** Job rows the host needs: who leads it and whether it still has work. */
export interface FleetHostJob {
  job: string;
  state?: string;
  leader?: string;
}

/** Leaders with at least one job that is not done: only they get a watcher. */
export function leadersNeedingWake(leaders: readonly string[], jobs: readonly FleetHostJob[]): string[] {
  const wanted: string[] = [];
  for (const leader of leaders) {
    if (!leader) continue;
    const open = jobs.some((job) => job.leader === leader && !DONE_JOB_STATES[String(job.state ?? '')]);
    if (open) wanted.push(leader);
  }
  return wanted;
}

/** Terminal ids are the only leaders we ever build a path from; anything else is not a pane. */
const TERMINAL_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Whether a Leader's pane still exists, judged by its OMP run file: `live` when the file is there,
 * `absent` when the runs folder is readable but it is not, and `unknown` when the folder itself cannot
 * be read (a fresh machine, or a test host with no runs dir) — absence of evidence is never absence.
 */
export function leaderPaneStateOf(runsDir: string, leader: string): 'live' | 'absent' | 'unknown' {
  if (!TERMINAL_ID_RE.test(leader)) return 'unknown';
  try {
    if (!fs.existsSync(runsDir)) return 'unknown';
  } catch {
    return 'unknown';
  }
  try {
    return fs.existsSync(path.join(runsDir, `${leader}.json`)) ? 'live' : 'absent';
  } catch {
    return 'unknown';
  }
}

/**
 * The Leaders a watcher may be spawned for: those with open work **and** a pane that still exists.
 * A closed pane keeps its `leader-wake --watch` alive forever (deferred `no-run-file`), and the wake
 * can never be delivered, so the host stops that watcher and reports the job instead.
 */
export function watchableLeaders(
  leaders: readonly string[],
  jobs: readonly FleetHostJob[],
  paneStateOf: (leader: string) => 'live' | 'absent' | 'unknown',
): string[] {
  return leadersNeedingWake(leaders, jobs).filter((leader) => paneStateOf(leader) !== 'absent');
}

/**
 * Open jobs nobody can wake: no Leader field, a Leader the registry does not know, or a registered
 * Leader whose pane is gone. They used to be silent — a job could wait under a dead terminal for a
 * day (terminal-1852, 03/12/2026) with no process and no log line naming it.
 */
export function orphanOpenJobs(
  leaders: readonly string[],
  jobs: readonly FleetHostJob[],
  paneStateOf: (leader: string) => 'live' | 'absent' | 'unknown',
): FleetHostJob[] {
  const known = new Set(leaders);
  return jobs.filter((job) => {
    if (DONE_JOB_STATES[String(job.state ?? '')]) return false;
    const leader = job.leader ?? '';
    if (!leader || !known.has(leader)) return true;
    return paneStateOf(leader) === 'absent';
  });
}

/** One Leader's wake backlog as its own watcher last saw it (`<leaderDir>/wake-state.json`). */
export interface LeaderBacklog {
  leader: string;
  /** Wake events the watcher has not delivered yet: a busy or absent pane defers them here. */
  pending: number;
  action: string | null;
  reason: string | null;
  at: number;
  openJobs: number;
}

/**
 * Read `<leaderDir>/wake-state.json`, written by `leader-wake.mjs --watch` every tick. A missing or
 * half-written file is "no state" (null), never "no backlog": the caller keeps the previous reading.
 */
export function readLeaderBacklog(ledgerDir: string, leader: string): LeaderBacklog | null {
  if (!TERMINAL_ID_RE.test(leader)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(ledgerDir, leader, 'wake-state.json'), 'utf8'));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const pending = rec.pendingWake;
  if (typeof pending !== 'number' || !Number.isInteger(pending) || pending < 0) return null;
  const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  return {
    leader,
    pending,
    action: str(rec.action),
    reason: str(rec.reason),
    at: typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : 0,
    openJobs: typeof rec.openJobs === 'number' && Number.isFinite(rec.openJobs) ? rec.openJobs : 0,
  };
}

/** Backlogged Leaders with at least one undelivered wake event, leader order preserved. */
export function readBackloggedLeaders(ledgerDir: string, leaders: readonly string[]): LeaderBacklog[] {
  const rows: LeaderBacklog[] = [];
  for (const leader of leaders) {
    const row = readLeaderBacklog(ledgerDir, leader);
    if (row && row.pending > 0) rows.push(row);
  }
  return rows;
}

/**
 * The subset of `candidates` that has been a candidate since at least `graceMs` ago. `since` is the
 * host's memory of when each terminal first appeared as a candidate; it is pruned in place to the
 * candidates still present, so a pane that stops being reapable restarts its clock when it returns.
 */
export function maturedCandidates(
  since: Map<string, number>,
  candidates: readonly string[],
  now: number,
  graceMs: number = RELEASE_GRACE_MS,
): string[] {
  const present = new Set(candidates);
  for (const terminal of [...since.keys()]) if (!present.has(terminal)) since.delete(terminal);
  const matured: string[] = [];
  for (const terminal of candidates) {
    const first = since.get(terminal);
    if (first === undefined) {
      since.set(terminal, now);
      continue;
    }
    if (now - first >= graceMs) matured.push(terminal);
  }
  return matured;
}

/** `job.json` rows under the jobs root, skipping whatever cannot be read. Never throws. */
export function readFleetJobs(jobsRoot: string): FleetHostJob[] {
  let names: string[];
  try {
    names = fs.readdirSync(jobsRoot);
  } catch {
    return [];
  }
  const rows: FleetHostJob[] = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(jobsRoot, name, 'job.json'), 'utf8')) as {
        job?: unknown;
        state?: unknown;
        leader?: { terminal?: unknown };
      };
      if (typeof raw.job !== 'string') continue;
      rows.push({
        job: raw.job,
        state: typeof raw.state === 'string' ? raw.state : undefined,
        leader: typeof raw.leader?.terminal === 'string' ? raw.leader.terminal : undefined,
      });
    } catch {
      // A half-written job.json is a job the next tick reads again.
    }
  }
  return rows;
}

/** Whether one Leader still has a job that is not done; used to keep its registry row after the pane closes. */
export function leaderHasOpenJob(jobsRoot: string, leader: string): boolean {
  return readFleetJobs(jobsRoot).some(
    (job) => job.leader === leader && !DONE_JOB_STATES[String(job.state ?? '')],
  );
}

/** Candidate terminals from one `leader-job.mjs reap --list` run. */
export function parseReapCandidates(stdout: string): string[] {
  return parseReapPlan(stdout).map((row) => row.terminal);
}

export interface ReapCandidate { terminal: string; why: string }

/** Candidate terminals with the script's own reason, so the host can tell a dead OMP from a done job. */
export function parseReapPlan(stdout: string): ReapCandidate[] {
  const candidates = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as { cmd?: string; candidates?: unknown };
      if (rec.cmd !== 'reap' || !Array.isArray(rec.candidates)) continue;
      for (const c of rec.candidates) {
        if (!c || typeof c !== 'object' || !('terminal' in c)) continue;
        const terminal = c.terminal;
        if (typeof terminal !== 'string' || !terminal) continue;
        const why = 'why' in c ? c.why : undefined;
        candidates.set(terminal, typeof why === 'string' ? why : '');
      }
    } catch {
      // Not a receipt line (a warning, a stack): ignore.
    }
  }
  return [...candidates.entries()].map(([terminal, why]) => ({ terminal, why }));
}

/**
 * Reasons `reap` gives only when the pane's OMP is provably gone: nothing is left to interrupt, so a
 * release needs no opinion about the Leader's other jobs. The "idle, every job done" reason is *not* here
 * — that one is a judgement about work, and the host keeps its stricter gate for it.
 */
const DEAD_OMP_WHY = /^(no run file|run state ended|OMP pid \d+ no longer exists)/;

/**
 * Candidates this host may release. A dead OMP never holds live work, so it is released even while other
 * jobs of the Leader are still open; before 04/12/2026 a single open job held back every worker of that
 * Leader, and the owner closed each dead pane by hand. The idle branch keeps the old bar (every job of the
 * Leader done), because there a live process is being closed on a judgement.
 */
export function releasableCandidates(candidates: readonly ReapCandidate[], leaderJobsDone: boolean): string[] {
  return candidates
    .filter((row) => DEAD_OMP_WHY.test(row.why) || (leaderJobsDone && row.why.startsWith('idle and every job')))
    .map((row) => row.terminal);
}

/** `close-worker`'s exit inside a `reap` receipt; null when the receipt did not run a close. */
export function reapExitOf(stdout: string): number | null {
  let exit: number | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as { cmd?: string; closed?: { exit?: unknown } };
      if (rec.cmd === 'reap' && typeof rec.closed?.exit === 'number') exit = rec.closed.exit;
    } catch {
      // Not a receipt line.
    }
  }
  return exit;
}

/** Whether stdout from `leader-job.mjs reap --list` contained at least one valid `cmd: 'reap'` receipt. */
function hasReapReceipt(stdout: string): boolean {
  if (!stdout) return false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as { cmd?: string };
      if (rec.cmd === 'reap') return true;
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return false;
}

const resolvedLeaderScriptCache = new Map<string, string>();

/** Walk up from the compiled module to the repo's `scripts/leader` folder; null when this build has none. */
export function resolveLeaderScript(name: string): string | null {
  const cached = resolvedLeaderScriptCache.get(name);
  if (cached !== undefined) return cached;
  let dir = __dirname;
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, 'scripts', 'leader', name);
    if (fs.existsSync(candidate)) {
      resolvedLeaderScriptCache.set(name, candidate);
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

interface Child { proc: ChildProcess; startedAt: number; }

export interface LeaderFleetHostOptions {
  /** Override the registry (tests); defaults to the app's singleton. */
  leaders?: () => string[];
  /** Missing from the Manager means no terminal identity for close-worker. Never prune from this cache. */
  hasLeaderSession?: (leader: string) => boolean;
  jobsRoot?: () => string;
  configDir?: () => string;
  runsDir?: () => string;
  now?: () => number;
  /** One-shot scripts (`reap`); the default is a plain spawn. */
  spawnFn?: typeof spawn;
  /** Long-lived watchers; the default is {@link spawnOwned} so a hard-killed app leaves a sweepable marker. */
  spawnWatcher?: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;
  tickMs?: number;
  graceMs?: number;
  /** Kill a one-shot script after this long (tests drive it small); default {@link SCRIPT_TIMEOUT_MS}. */
  scriptTimeoutMs?: number;
  /** Skip auto-release entirely (owner asked to keep panes). */
  keepWorkers?: () => boolean;
  /** Open jobs nothing can wake; called only when that set changes (main records it as an event). */
  onOrphanJobs?: (jobs: FleetHostJob[]) => void;
  /** `<dataRoot>/leader`: one directory per Leader with its inbox, cursor and wake state. */
  ledgerDir?: () => string;
  /** Leaders whose watcher sees undelivered wake events; called only when that set changes. */
  onBacklog?: (rows: LeaderBacklog[]) => void;
  /**
   * Main's own view of each Leader pane for the opt-in autonomy ledger. Without it the host never writes
   * `<ledgerDir>/autonomy/main.json`; with it, only while that ledger holds its `observe-main` marker.
   */
  paneObservation?: LeaderPaneObservationPorts;
  log?: (message: string) => void;
}

export interface LeaderFleetHost {
  start(): void;
  stop(): void;
  /** One reconciliation pass; exported so a test can drive the clock instead of waiting. */
  tick(): void;
}

/**
 * Build the host without starting it. Every side effect is injectable so the schedule (start, respawn
 * floor, grace, stop) is testable without spawning node.
 */
export function createLeaderFleetHost(options: LeaderFleetHostOptions = {}): LeaderFleetHost {
  const now = options.now ?? (() => Date.now());
  const spawnFn = options.spawnFn ?? spawn;
  const tickMs = options.tickMs ?? TICK_MS;
  const graceMs = options.graceMs ?? RELEASE_GRACE_MS;
  const leadersOf = options.leaders ?? (() => LeaderRegistry.getInstance().leaders());
  const jobsRootOf = options.jobsRoot ?? (() => leaderJobsRoot(process.env));
  const configDirOf = options.configDir ?? (() => StorageLocations.getConfigDir());
  const runsDirOf = options.runsDir ?? (() => leaderRunsDir());
  const ledgerDirOf = options.ledgerDir ?? (() => path.join(path.dirname(configDirOf()), 'leader'));
  const keepWorkers = options.keepWorkers ?? (() => process.env.ANTIFAN_KEEP_LEADER_WORKERS === '1');
  const log = options.log ?? ((message: string) => console.log(`[leader-fleet-host] ${message}`));
  const observer = options.paneObservation ? createLeaderObservationRecorder(options.paneObservation) : undefined;
  let observationError = '';

  const watchers = new Map<string, Child>();
  const releasing = new Set<string>();
  /** When each Leader last started a reap pass (a counter, not a clock); the longest-waiting goes first. */
  const lastReapPass = new Map<string, number>();
  let reapPassSeq = 0;
  const failedAt = new Map<string, number>();
  const emptyReapState = new Map<string, { at: number; jobsSig: string; streak: number }>();
  const jobFileCache = new Map<string, { mtimeMs: number; size: number; row: FleetHostJob | null }>();
  let orphanSignature = '';
  let backlogSignature = '';
  const reapRoot = new Map<string, Map<string, number>>();
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let idleStreak = 0;
  let lastTickWasActive = false;

  const wakeScript = () => resolveLeaderScript('leader-wake.mjs');
  const jobScript = () => resolveLeaderScript('leader-job.mjs');

  /** Stat-cached fleet jobs reader: avoids re-reading and re-parsing unchanged `job.json` files every tick. */
  const readFleetJobsCached = (jobsRoot: string): FleetHostJob[] => {
    let names: string[];
    try {
      names = fs.readdirSync(jobsRoot);
    } catch {
      jobFileCache.clear();
      return [];
    }
    const activeKeys = new Set<string>();
    const rows: FleetHostJob[] = [];
    for (const name of names) {
      const filePath = path.join(jobsRoot, name, 'job.json');
      activeKeys.add(filePath);
      try {
        const st = fs.statSync(filePath);
        const cached = jobFileCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          if (cached.row) rows.push(cached.row);
          continue;
        }
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
          job?: unknown;
          state?: unknown;
          leader?: { terminal?: unknown };
        };
        const row: FleetHostJob | null = typeof raw.job === 'string'
          ? {
            job: raw.job,
            state: typeof raw.state === 'string' ? raw.state : undefined,
            leader: typeof raw.leader?.terminal === 'string' ? raw.leader.terminal : undefined,
          }
          : null;
        jobFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, row });
        if (row) rows.push(row);
      } catch {
        jobFileCache.delete(filePath);
      }
    }
    if (jobFileCache.size > activeKeys.size) {
      for (const key of [...jobFileCache.keys()]) {
        if (!activeKeys.has(key)) jobFileCache.delete(key);
      }
    }
    return rows;
  };

  const leaderJobsSignature = (leader: string, jobs: readonly FleetHostJob[]): string => {
    const parts: string[] = [];
    for (const job of jobs) {
      if (job.leader === leader) parts.push(`${job.job}:${job.state ?? ''}`);
    }
    return parts.join(',');
  };

  const baseArgs = (): string[] => [
    '--config-dir', configDirOf(),
    '--runs-dir', runsDirOf(),
    '--jobs-root', jobsRootOf(),
  ];

  /**
   * A child runs as node under Electron, and — for anything that closes a pane — as the Leader whose
   * worker it is: `close-worker.mjs` refuses to act unless `ANTIFAN_TERMINAL_SESSION_ID` is a marked
   * Leader equal to `--leader`, because the stdio proxy acts as whatever terminal that variable names.
   * Main is the host that marked the Leader, so it may speak for it; a second env is never invented.
   */
  const childEnv = (leader?: string): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(leader ? { ANTIFAN_TERMINAL_SESSION_ID: leader } : {}),
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  });

  const spawnQuiet = (script: string, args: string[], leader?: string): Child | null => {
    try {
      const cwd = path.dirname(script);
      // Pass the Leader's terminal ID just like `runOnce`: `leader-wake.mjs` uses the narrow
      // Leader self-wake gate (`ANTIFAN_TERMINAL_SESSION_ID === --leader`). Without it every wake
      // connects as an unbound MCP client, mints a blank tab, fails TERMINAL_FORBIDDEN, and loops.
      const env = childEnv(leader);
      // `spawnOwned` and not a bare spawn: this child lives as long as the Leader has work, and the app has
      // been hard-killed six times in one day — the registry marker is what lets the next boot sweep it.
      const proc = options.spawnWatcher
        ? options.spawnWatcher(process.execPath, [script, ...args], { cwd, env })
        : spawnOwned(process.execPath, [script, ...args], {
          cwd,
          env,
          owner: 'leader-fleet-host',
          name: path.basename(script),
          windowsHide: true,
          stdio: 'ignore',
        });
      proc.on?.('error', () => {});
      return { proc, startedAt: now() };
    } catch (err) {
      log(`spawn failed for ${path.basename(script)}: ${String(err)}`);
      return null;
    }
  };

  /** One-shot script whose stdout we need; resolves to its text ('' on any failure, timeout included). */
  const runOnce = (script: string, args: string[], leader?: string): Promise<string> =>
    new Promise((resolve) => {
      let out = '';
      let err = '';
      const timeoutMs = options.scriptTimeoutMs ?? SCRIPT_TIMEOUT_MS;
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const settle = (text: string): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(text);
      };
      try {
        const proc = spawnFn(process.execPath, [script, ...args], {
          cwd: path.dirname(script),
          env: childEnv(leader),
          windowsHide: true,
        });
        // `reap` talks to the bridge; a call that never answers used to keep the pass (and, before the
        // in-flight guard, one more child every tick) alive for as long as the app ran.
        timer = setTimeout(() => {
          log(`${path.basename(script)} timed out after ${Math.round(timeoutMs / 1000)}s; killing it`);
          try { proc.kill(); } catch {}
          // A child that ignores the kill must not pin the pass: the next tick starts a clean one.
          settle(out);
        }, timeoutMs);
        timer.unref?.();
        proc.stdout?.on('data', (chunk: Buffer | string) => {
          if (out.length < 256 * 1024) out += String(chunk);
        });
        proc.stderr?.on('data', (chunk: Buffer | string) => {
          if (err.length < 8 * 1024) err += String(chunk);
        });
        proc.on?.('error', (e: Error) => {
          log(`${path.basename(script)} failed to start: ${e.message}`);
          settle('');
        });
        // A refused reap (`close-worker` turning a Leader away, the bridge not answering) writes its reason
        // to stderr and nothing to stdout; without this line that failure would read as "no candidates".
        proc.on?.('close', (code?: number | null) => {
          if (code !== 0) log(`${path.basename(script)} exited ${code ?? 'null'}${err.trim() ? `: ${err.trim().split(/\r?\n/).slice(-3).join(' | ')}` : ''}`);
          settle(out);
        });
      } catch (e) {
        log(`${path.basename(script)} spawn threw: ${String(e)}`);
        settle('');
      }
    });

  const stopWatcher = (leader: string): void => {
    const child = watchers.get(leader);
    if (!child) return;
    watchers.delete(leader);
    try { child.proc.kill(); } catch {}
  };

  const ensureWatcher = (leader: string): void => {
    if (watchers.has(leader)) return;
    const script = wakeScript();
    if (!script) return;
    const retryAt = failedAt.get(leader);
    if (retryAt !== undefined && now() - retryAt < tickMs) return;
    const child = spawnQuiet(script, ['--watch', '--leader', leader, ...baseArgs()], leader);
    if (!child) {
      failedAt.set(leader, now());
      return;
    }
    applyOwnedPriority('leader-watcher', child.proc.pid);
    watchers.set(leader, child);
    child.proc.on?.('close', (code: number | null) => {
      if (watchers.get(leader)?.proc !== child.proc) return;
      watchers.delete(leader);
      // 0 is the script's own "no open job remains"; anything else is worth a retry floor.
      if (code !== 0) failedAt.set(leader, now());
    });
  };

  const hasReapScope = (leader: string): boolean => {
    if (options.hasLeaderSession?.(leader) !== false) return true;
    // A registry mark can outlive the pane. Its workers remain gated, but a returning
    // session must earn a fresh grace period, not inherit a pending close.
    reapRoot.delete(leader);
    emptyReapState.delete(leader);
    return false;
  };

  /**
   * A Leader whose last `reap --list` found nothing, with an unchanged job set, waits out a growing backoff.
   * It is checked before a slot is taken: a waiting Leader used to hold a slot for its no-op pass, so the
   * first two Leaders in the registry filled both slots on every tick and a third never got a pass.
   */
  const reapBackoffActive = (leader: string, jobs: readonly FleetHostJob[]): boolean => {
    const prevEmpty = emptyReapState.get(leader);
    if (!prevEmpty || (reapRoot.get(leader)?.size ?? 0) > 0 || prevEmpty.jobsSig !== leaderJobsSignature(leader, jobs)) {
      return false;
    }
    const backoffMs = Math.min(
      tickMs * MAX_EMPTY_REAP_BACKOFF_MULTIPLIER,
      tickMs * Math.pow(2, Math.min(prevEmpty.streak, 4)),
    );
    return now() - prevEmpty.at < backoffMs;
  };

  const autoRelease = async (leader: string, jobs: readonly FleetHostJob[]): Promise<void> => {
    // `reap` can sit on a bridge call for minutes; without this guard every 60 s tick started another one
    // (main 19568, 03/12/2026: five `leader-job.mjs reap` for terminal-1232, one per minute, all alive).
    if (releasing.has(leader) || !hasReapScope(leader) || reapBackoffActive(leader, jobs)) return;
    // The departed-Leader sweep can name a dozen Leaders at once; each pass is a ~140 MB child, so the
    // rest wait for a later tick rather than starting together.
    if (releasing.size >= MAX_CONCURRENT_REAPS) return;
    releasing.add(leader);
    lastReapPass.set(leader, ++reapPassSeq);
    try {
      await releaseOnce(leader, jobs);
    } finally {
      releasing.delete(leader);
    }
  };

  const releaseOnce = async (leader: string, jobs: readonly FleetHostJob[]): Promise<void> => {
    if (keepWorkers()) return;
    // A worker is closed when its task is done, never mid-job. Two lanes, both decided by `reap`:
    // a candidate whose OMP is provably gone is always released (there is no work left inside that pane
    // to interrupt), and an idle candidate is released only once every job of this Leader reached a done
    // state — a job knows better than a run file. Gating both lanes on the Leader's jobs left every dead
    // pane of a Leader with one open job in place until the owner closed it by hand (04/12/2026).
    const leaderJobsDone = jobs.every((job) => job.leader !== leader || DONE_JOB_STATES[String(job.state ?? '')]);
    const reap = jobScript();
    if (!reap) return;
    const root = reapRootFor(leader);
    const jobsSig = leaderJobsSignature(leader, jobs);
    const prevEmpty = emptyReapState.get(leader);
    const out = await runOnce(reap, ['reap', '--list', '--leader', leader, ...baseArgs()], leader);
    if (!hasReapScope(leader)) return;
    const validReceipt = hasReapReceipt(out);
    const wanted = releasableCandidates(parseReapPlan(out), leaderJobsDone);
    const matured = maturedCandidates(root, wanted, now(), graceMs);
    if (wanted.length === 0 && root.size === 0) {
      if (validReceipt) {
        const nextStreak = prevEmpty && prevEmpty.jobsSig === jobsSig ? Math.min(prevEmpty.streak + 1, 6) : 1;
        emptyReapState.set(leader, { at: now(), jobsSig, streak: nextStreak });
      } else {
        // Timeout or failed script must not enter idle cooldown so the next tick retries cleanly.
        emptyReapState.delete(leader);
      }
    } else {
      emptyReapState.delete(leader);
    }
    if (matured.length === 0) return;
    // `reap` itself proves each pane is gone and asks the host to remove a project the placement minted;
    // calling `close-worker.mjs` from here would skip the project half and the ledger write.
    const receipt = await runOnce(reap, ['reap', '--leader', leader, ...baseArgs()], leader);
    const exit = reapExitOf(receipt);
    if (exit === null) return; // The second plan may have deferred every candidate.
    if (exit !== 0) log(`close exited ${exit} for ${leader}, the plan is retried next tick`);
    else log(`released ${matured.join(', ')} (grace ${Math.round(graceMs / 1000)}s)`);
  };

  const reapRootFor = (leader: string): Map<string, number> => {
    let map = reapRoot.get(leader);
    if (!map) {
      map = new Map();
      reapRoot.set(leader, map);
    }
    return map;
  };

  /**
   * Name the jobs nothing can wake, once per distinct set so a 60 s tick does not repeat the warning.
   * `terminal-1852` (03/12/2026) is the case this exists for: two open jobs, no pane, and not one line
   * anywhere saying so — the owner read the silence as "the Leader is idle".
   */
  const reportOrphanJobs = (
    leaders: readonly string[],
    jobs: readonly FleetHostJob[],
    paneStateOf: (leader: string) => 'live' | 'absent' | 'unknown',
  ): void => {
    const orphans = orphanOpenJobs(leaders, jobs, paneStateOf);
    const signature = orphans.map((job) => job.job).sort().join(',');
    if (signature === orphanSignature) return;
    orphanSignature = signature;
    if (orphans.length === 0) {
      options.onOrphanJobs?.(orphans);
      return;
    }
    const detailed = orphans.slice(0, 12).map((job) => `${job.job}@${job.leader ?? '?'}:${job.state ?? 'open'}`);
    options.onOrphanJobs?.(orphans);
    log(`orphan open jobs (no live Leader pane): ${detailed.join(', ')}${orphans.length > detailed.length ? ` … +${orphans.length - detailed.length}` : ''}`);
  };

  /**
   * Name the Leaders whose watcher is holding undelivered wake events (a busy pane defers them). The
   * watcher already knows this; before the state file the deferral looked exactly like an empty inbox,
   * so a Leader could sit behind 12 finished rounds and nothing said so. Emitted once per distinct set.
   */
  const reportBacklog = (leaders: readonly string[]): void => {
    const rows = readBackloggedLeaders(ledgerDirOf(), leaders);
    const signature = rows.map((row) => `${row.leader}:${row.pending}`).sort().join(',');
    if (signature === backlogSignature) return;
    backlogSignature = signature;
    options.onBacklog?.(rows);
    if (rows.length === 0) return;
    log(`wake backlog: ${rows.map((row) => `${row.leader} ${row.pending} pending${row.reason ? ` (${row.reason})` : ''}`).join(', ')}`);
  };

  /**
   * Write Main's pane sample for the autonomy ledger. Every tick, not only when the orphan set changes:
   * the reader needs a fresh `observedAt` and absence samples that keep coming, not a change notice.
   * True while the ledger opted in, so the host keeps its active cadence: each sample then stays inside
   * the reader's 90 s freshness bound and the 90 s gap that keeps an absence streak going.
   */
  const observePanes = (
    leaders: readonly string[],
    leaderSet: ReadonlySet<string>,
    jobs: readonly FleetHostJob[],
    runsDir: string,
  ): boolean => {
    if (!observer) return false;
    // A Leader the registry dropped while its jobs stay open still owns them: listed, never as live.
    const unregistered = jobs.flatMap((job) =>
      job.leader && !leaderSet.has(job.leader) && !DONE_JOB_STATES[String(job.state ?? '')] ? [job.leader] : []);
    try {
      const written = observer.observe({ ledgerDir: ledgerDirOf(), runsDir, registered: leaders, unregistered, now: now() });
      observationError = '';
      return written !== null;
    } catch (err) {
      // Opted in but not written: the reader's freshness bound turns the old file into "no observation".
      // Keyed by error code where there is one: the message names a new temporary file on every attempt.
      const message = err instanceof Error ? err.message : String(err);
      const key = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : message;
      if (key !== observationError) log(`autonomy pane observation not written: ${message}`);
      observationError = key;
      return true;
    }
  };

  const tick = (): void => {
    const leaders = leadersOf();
    const leaderSet = new Set(leaders);
    const jobs = readFleetJobsCached(jobsRootOf());
    const runsDir = runsDirOf();
    const paneCache = new Map<string, 'live' | 'absent' | 'unknown'>();
    const paneStateOf = (leader: string): 'live' | 'absent' | 'unknown' => {
      let state = paneCache.get(leader);
      if (state === undefined) {
        state = leaderPaneStateOf(runsDir, leader);
        paneCache.set(leader, state);
      }
      return state;
    };
    const wanted = new Set(watchableLeaders(leaders, jobs, paneStateOf));
    for (const leader of [...watchers.keys()]) if (!wanted.has(leader)) stopWatcher(leader);
    for (const leader of wanted) ensureWatcher(leader);
    reportOrphanJobs(leaders, jobs, paneStateOf);
    reportBacklog(leaders);
    const observing = observePanes(leaders, leaderSet, jobs, runsDir);
    let hasPendingReapCandidates = false;
    for (const map of reapRoot.values()) {
      if (map.size > 0) {
        hasPendingReapCandidates = true;
        break;
      }
    }
    const hasOpenJobs = jobs.some((job) => !DONE_JOB_STATES[String(job.state ?? '')]);
    lastTickWasActive =
      observing ||
      wanted.size > 0 ||
      watchers.size > 0 ||
      releasing.size > 0 ||
      hasPendingReapCandidates ||
      hasOpenJobs;
    if (!keepWorkers()) {
      // A missing OMP run alone does not mean the terminal closed. Keep the departed
      // sweep, but only the Manager can tell us whether the caller still has a pane.
      const departed = new Set<string>();
      for (const job of jobs) {
        if (job.leader && !leaderSet.has(job.leader) && paneStateOf(job.leader) === 'absent') departed.add(job.leader);
      }
      // Longest-waiting Leader first: in registry order the same two Leaders took both slots on every tick.
      const queue = [...leaders, ...departed].sort((a, b) => (lastReapPass.get(a) ?? 0) - (lastReapPass.get(b) ?? 0));
      for (const leader of queue) void autoRelease(leader, jobs).catch(() => {
        // A failed reap pass is retried on the next tick; the ledger is the authority, not this host.
      });
    }
  };

  const scheduleNextTick = (): void => {
    if (!running) return;
    if (lastTickWasActive) {
      idleStreak = 0;
    } else {
      idleStreak = Math.min(idleStreak + 1, MAX_IDLE_TICK_MULTIPLIER - 1);
    }
    const delayMs = lastTickWasActive ? tickMs : tickMs * Math.min(MAX_IDLE_TICK_MULTIPLIER, idleStreak + 1);
    timer = setTimeout(() => {
      timer = undefined;
      if (!running) return;
      tick();
      scheduleNextTick();
    }, delayMs);
    timer.unref?.();
  };

  return {
    start(): void {
      if (running) return;
      running = true;
      idleStreak = 0;
      tick();
      scheduleNextTick();
    },
    stop(): void {
      running = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      for (const leader of [...watchers.keys()]) stopWatcher(leader);
      reapRoot.clear();
      emptyReapState.clear();
      lastReapPass.clear();
      jobFileCache.clear();
      observer?.reset();
    },
    tick,
  };
}

let host: LeaderFleetHost | undefined;

/** Start the app-hosted Leader watcher and auto-release loop (idempotent). */
export function startLeaderFleetHost(options: LeaderFleetHostOptions = {}): LeaderFleetHost {
  host ??= createLeaderFleetHost(options);
  host.start();
  return host;
}

/** Stop the host and every watcher it started (safe when it never started). */
export function stopLeaderFleetHost(): void {
  host?.stop();
  host = undefined;
}
