import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPidAlive } from '../bridge/bridge-health';
import { RUN_STALE_MS } from '../run/run-state-service';

/**
 * Main's own view of the Leader panes, written for the opt-in autonomy ledger and nothing else.
 *
 * `scripts/leader/autonomy-host.mjs` cannot prove from a CLI which pane is a verified Leader, or that an
 * owner Leader is gone: only main sees the Manager sessions, their owner keys and the project registry.
 * So on every fleet tick, and only while the ledger opted in (a real `<ledgerDir>/autonomy` directory
 * holding the `observe-main` marker the accepted intake writes), main writes one snapshot
 * `<ledgerDir>/autonomy/main.json`. The file is evidence, not authority: it grants nothing, carries no
 * command, and its reader re-checks the run file, the registry, the process lineage and the project.
 *
 * - `live` is claimed only for a registered Leader whose Manager session is running under
 *   `project:<projectId>`, whose project has exactly one attached workspace, and whose fresh OMP run
 *   file (live pid, same terminal) runs in that workspace.
 * - `absent` requires no Manager session, plus either no run file or a valid retained run whose PID
 *   is demonstrably gone. A stale heartbeat or an ended flag alone never proves absence. Retained
 *   runs carry their OMP session ID so the reader cannot transfer another session's work.
 * - `absentSince` is the first of consecutive absent samples at most {@link OBSERVATION_MAX_GAP_MS}
 *   apart, kept in memory only. A gap, a restart, a state change, a pane no longer listed, an opt-out or
 *   a failed write starts the streak over, and a streak of one sample carries no `absentSince`, so two
 *   samples a reader builds from one file are always strictly increasing.
 */

export const MAIN_OBSERVATION_SCHEMA = 1;
/** Samples further apart than this are not consecutive. Equal to the reader's freshness bound. */
export const OBSERVATION_MAX_GAP_MS = 90_000;
export const AUTONOMY_DIR_NAME = 'autonomy';
export const OBSERVE_MARKER_NAME = 'observe-main';
export const MAIN_OBSERVATION_FILE = 'main.json';

/** Terminal ids the reader accepts both as a pane id and as an actor id; anything else is never listed. */
const PANE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The reader's id rule for OMP sessions and projects. */
const ACTOR_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const PROJECT_OWNER_PREFIX = 'project:';
const LIVE_RUN_STATES: ReadonlySet<string> = new Set(['running', 'idle', 'waiting_user']);
/** Same bound the reader applies to the run file it re-reads. */
const RUN_FILE_MAX_BYTES = 1_048_576;
/** A hook may stamp its run file between the tick's clock read and this read; later than this is wrong. */
const RUN_FUTURE_TOLERANCE_MS = 5_000;
/** A reader or a scanner holding `main.json` open makes a rename fail briefly on Windows. */
const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 3;

export type ObservedPaneState = 'live' | 'absent' | 'unknown';

export interface ObservedLeaderPane {
  terminal: string;
  state: ObservedPaneState;
  /** First sample of the current absence streak; present only once a later sample confirmed it. */
  absentSince?: number;
  projectId?: string;
  ownerKey?: string;
  /** Real path of the project's single attached workspace, equal to the real path of the run's cwd. */
  workspacePath?: string;
  ompSessionId?: string;
  /** The OMP process named by the run file, not the pane's shell. */
  pid?: number;
  /** The pane's shell: an ancestor of {@link pid} when the reader checks the lineage. */
  shellPid?: number;
}

export interface MainObservation {
  schema: typeof MAIN_OBSERVATION_SCHEMA;
  observedAt: number;
  /** Main's own pid, probed by the reader. */
  pid: number;
  leaders: ObservedLeaderPane[];
}

/** What the Manager knows about one terminal. */
export interface ObservedTerminalSession {
  ownerKey?: string;
  shellPid?: number;
  state?: string;
}

export interface LeaderPaneObservationPorts {
  /** The Manager session of a terminal, undefined when there is none. A throw reads as `unknown`. */
  session: (terminal: string) => ObservedTerminalSession | undefined;
  /** Root paths of the project's attached workspaces. A throw reads as `unknown`. */
  workspaces: (projectId: string) => readonly string[];
  /** Whether the run file's OMP pid is still running (default: a signal-0 probe). */
  isPidAlive?: (pid: number) => boolean;
}

export interface LeaderObservationInput {
  ledgerDir: string;
  runsDir: string;
  /** Terminals the Leader registry marks: the only panes that can be `live`. */
  registered: readonly string[];
  /** Leaders of open jobs the registry no longer marks: listed as `absent` or `unknown`, never `live`. */
  unregistered: readonly string[];
  now: number;
}

export interface LeaderObservationRecorder {
  /**
   * Observe every listed pane and write `main.json`. Null when the ledger has not opted in: then nothing
   * is read or written and every streak is forgotten. Throws when the file could not be written, after
   * forgetting every streak.
   */
  observe(input: LeaderObservationInput): MainObservation | null;
  /** Forget every absence streak. */
  reset(): void;
}

export function autonomyDirOf(ledgerDir: string): string {
  return path.join(ledgerDir, AUTONOMY_DIR_NAME);
}

/**
 * Whether the ledger opted in: `<ledgerDir>/autonomy` is a directory, not a link or junction, and holds a
 * regular `observe-main` file. Any error reads as not opted in.
 */
export function observationOptedIn(ledgerDir: string): boolean {
  const dir = autonomyDirOf(ledgerDir);
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return fs.lstatSync(path.join(dir, OBSERVE_MARKER_NAME)).isFile();
  } catch {
    return false;
  }
}

/**
 * Replace `<autonomyDir>/main.json` in one rename: a reader sees the previous sample or this one, never a
 * partial file. The temporary file is created exclusively, private, beside the target and removed on any
 * failure.
 */
export function writeMainObservation(autonomyDir: string, observation: MainObservation): void {
  const target = path.join(autonomyDir, MAIN_OBSERVATION_FILE);
  const temp = path.join(autonomyDir, `${MAIN_OBSERVATION_FILE}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(observation)}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 1; !renamed; attempt += 1) {
      try {
        fs.renameSync(temp, target);
        renamed = true;
      } catch (err) {
        if (attempt >= RENAME_ATTEMPTS || !RENAME_RETRY_CODES.has(errorCode(err))) throw err;
      }
    }
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // A temporary file that cannot be removed is never read: the reader opens main.json only.
      }
    }
  }
}

export function createLeaderObservationRecorder(ports: LeaderPaneObservationPorts): LeaderObservationRecorder {
  const alive = ports.isPidAlive ?? isPidAlive;
  // Do not splice observations of a recycled terminal or a different retained run into one streak.
  let streaks = new Map<string, number>();
  let lastObservedAt: number | undefined;

  const reset = (): void => {
    streaks = new Map();
    lastObservedAt = undefined;
  };

  /** `runsDir` is null when the runs folder cannot be read: then no run file can be called missing. */
  const classify = (terminal: string, registered: boolean, runsDir: string | null, now: number): ObservedLeaderPane => {
    const unknown: ObservedLeaderPane = { terminal, state: 'unknown' };
    let session: ObservedTerminalSession | undefined;
    try {
      session = ports.session(terminal) ?? undefined;
    } catch {
      return unknown;
    }
    const run = readRunFile(runsDir, terminal, now, alive);
    if (!session) {
      if (run.kind === 'missing') return { terminal, state: 'absent' };
      if (run.kind === 'gone') return { terminal, state: 'absent', ompSessionId: run.ompSessionId };
      return unknown;
    }
    if (!registered || session.state !== 'running' || run.kind !== 'run') return unknown;
    const ownerKey = session.ownerKey;
    if (typeof ownerKey !== 'string' || !ownerKey.startsWith(PROJECT_OWNER_PREFIX)) return unknown;
    const projectId = ownerKey.slice(PROJECT_OWNER_PREFIX.length);
    const shellPid = session.shellPid;
    if (!ACTOR_ID_RE.test(projectId) || !isPid(shellPid)) return unknown;
    let workspacePath: string;
    try {
      const roots = new Set(ports.workspaces(projectId).map((root) => fs.realpathSync.native(root)));
      const [only] = roots;
      if (roots.size !== 1 || only === undefined || fs.realpathSync.native(run.cwd) !== only) return unknown;
      workspacePath = only;
    } catch {
      return unknown;
    }
    return {
      terminal,
      state: 'live',
      projectId,
      ownerKey,
      workspacePath,
      ompSessionId: run.ompSessionId,
      pid: run.pid,
      shellPid,
    };
  };

  const observe = (input: LeaderObservationInput): MainObservation | null => {
    if (!observationOptedIn(input.ledgerDir)) {
      reset();
      return null;
    }
    const { now } = input;
    const consecutive = lastObservedAt !== undefined && now > lastObservedAt && now - lastObservedAt <= OBSERVATION_MAX_GAP_MS;
    const previous = consecutive ? streaks : new Map<string, number>();
    const next = new Map<string, number>();
    const runsDir = isDirectory(input.runsDir) ? input.runsDir : null;
    const registered = new Set(input.registered);
    const listed = new Set<string>();
    const leaders: ObservedLeaderPane[] = [];
    for (const terminal of [...input.registered, ...input.unregistered]) {
      if (listed.has(terminal) || !PANE_ID_RE.test(terminal)) continue;
      listed.add(terminal);
      const pane = classify(terminal, registered.has(terminal), runsDir, now);
      if (pane.state === 'absent') {
        const identity = `${terminal}:${pane.ompSessionId ?? ''}`;
        const since = previous.get(identity) ?? now;
        next.set(identity, since);
        if (since < now) pane.absentSince = since;
      }
      leaders.push(pane);
    }
    const observation: MainObservation = { schema: MAIN_OBSERVATION_SCHEMA, observedAt: now, pid: process.pid, leaders };
    try {
      writeMainObservation(autonomyDirOf(input.ledgerDir), observation);
    } catch (err) {
      // A streak must stand for samples a reader could see: start over after a sample that was not written.
      reset();
      throw err;
    }
    streaks = next;
    lastObservedAt = now;
    return observation;
  };

  return { observe, reset };
}

type RunFileRead =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'gone'; ompSessionId: string }
  | { kind: 'run'; ompSessionId: string; pid: number; cwd: string };

const MISSING_RUN: RunFileRead = { kind: 'missing' };
const INVALID_RUN: RunFileRead = { kind: 'invalid' };

/**
 * The terminal's OMP run file, judged by the reader's rules and main's stale rule: a bounded regular file,
 * schema 1, this terminal, an active state, a heartbeat within {@link RUN_STALE_MS} and a live pid.
 * `missing` only when the runs folder is readable and the file is not in it.
 */
function readRunFile(runsDir: string | null, terminal: string, now: number, alive: (pid: number) => boolean): RunFileRead {
  if (runsDir === null) return INVALID_RUN;
  const file = path.join(runsDir, `${terminal}.json`);
  let text: string;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > RUN_FILE_MAX_BYTES) return INVALID_RUN;
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? MISSING_RUN : INVALID_RUN;
  }
  let run: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return INVALID_RUN;
    run = parsed as Record<string, unknown>;
  } catch {
    return INVALID_RUN;
  }
  const { ompSessionId, pid, cwd, state, updatedAt } = run;
  if (run.schema !== 1 || run.terminalSessionId !== terminal) return INVALID_RUN;
  if (typeof ompSessionId !== 'string' || !ACTOR_ID_RE.test(ompSessionId) || !isPid(pid)) return INVALID_RUN;
  if (typeof cwd !== 'string' || !cwd || typeof state !== 'string' || !(LIVE_RUN_STATES.has(state) || state === 'ended')) return INVALID_RUN;
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt <= 0 ||
      updatedAt - now > RUN_FUTURE_TOLERANCE_MS) return INVALID_RUN;
  if (!alive(pid)) return { kind: 'gone', ompSessionId };
  if (state === 'ended' || now - updatedAt > RUN_STALE_MS) return INVALID_RUN;
  return { kind: 'run', ompSessionId, pid, cwd };
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
}
