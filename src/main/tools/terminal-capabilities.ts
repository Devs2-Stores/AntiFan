import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { canonicalFolderKey } from '../project/workspace-capsule';
import { CapabilityCatalogue } from './capability-catalogue';
import { TerminalManager, agentTerminalOwnerKey, type SessionSummary } from '../browser/terminal-manager';
import {
  CapabilityError,
  CapabilityRequestContext,
  AuthenticatedCapabilityContext,
  TerminalWaitInput,
  TerminalWaitResult,
  type TargetStaleCause,
} from '../../shared/control-plane-contracts';
import type { TerminalRunSnapshot } from '../../shared/contracts';
import { createLegacyPrivateLockedError, isLegacyPrivatePath } from '../security/legacy-private-partition-guard';
import { SHARE_TAB_GUIDANCE } from '../../shared/tab-sharing';
import { LeaderRegistry, type LeaderMintedRecord } from '../leader/leader-registry';
import { leaderJobsRoot } from '../leader/leader-jobs-board';
import {
  adoptLeaderWorkerProject,
  clearRunFilesOf,
  getLeaderPlacementPort,
  type LeaderPlacementResult,
  getLeaderProjectRemovalPort,
  installedHooksStale,
  installedRunStateHookSha256,
  isUnderLeaderScratchRoot,
  leaderAgyRunSnapshot,
  leaderHookStatus,
  leaderPushApprovalsDir,
  leaderRunSnapshot,
  waitForAnyRunSettled,
  waitForRunSettled,
  type LeaderMintOwner,
  type LeaderMintedCapsuleRemoval,
  type LeaderMintedProjectRemoval,
  type StaleHook,
} from '../leader/leader-runtime';
import { daemonVersionStatus, type DaemonVersionStatus } from '../terminal-daemon/daemon-spawner';
import { LINE_MAX_CHARS, MESSAGE_CONTROL_CHARS, MESSAGE_PASSTHROUGH_SIGIL, WorkerTerminalInputGate } from './worker-terminal-input-gate';
import { APPROVAL_SELF_CODE } from '../../omp-hooks/theme-push-approval';
import { THEME_PUSH_CODES } from '../../omp-hooks/theme-push-policy';
import { recordLifecycleEvent } from '../diagnostics/main-lifecycle-log';
import { isPidAlive } from '../bridge/bridge-health';
import { hasLiveDescendantImage, snapshotProcessPidsCached, type ProcessPidPair } from '../process/process-tree-snapshot';
import {
  HARD_RESERVE_FLOOR_MB,
  KNOWN_WORKER_KINDS,
  probeMachinePressure,
  type MachinePressureProbeOptions,
  type MachinePressureVerdict,
  type SpawnWorkerKind,
} from '../spawn/machine-pressure-probe';
import {
  getSharedSpawnQueue,
  isTicketId,
  readSpawnQueueSnapshot,
  type ISpawnQueue,
  type SpawnEnqueueResult,
  type SpawnQueueSnapshot,
  type SpawnTicket,
} from '../spawn/spawn-queue';

/**
 * Read-only lifecycle view of a terminal record.
 *
 * Terminal tabs can be put to SLEEP: a sleeping session keeps its transcript and its
 * browser-tab affinity but holds no live PTY. That lifecycle lives in
 * `terminal-manager.ts` (owned elsewhere), so this tool surface reads it through a
 * widened structural view instead of depending on the exact literal union of
 * `Session['state']`. When the probe is unavailable the tools degrade to their
 * pre-sleep behaviour (straight delegation), never to something worse.
 */
interface TerminalLifecycleProbe {
  state?: string;
  disposed?: boolean;
  lastSeq?: number;
  sessionGeneration?: number;
  /** Set on a split pane: the base terminal it is split off. */
  splitOf?: string;
}

function probeTerminalLifecycle(
  terminal: TerminalManager,
  sessionId: string
): TerminalLifecycleProbe | undefined {
  if (!sessionId || typeof sessionId !== 'string') return undefined;
  const probe = terminal as unknown as {
    getSession?: (id: string) => TerminalLifecycleProbe | undefined;
  };
  if (typeof probe.getSession !== 'function') return undefined;
  return probe.getSession(sessionId);
}

/**
 * Explicit, typed outcome of `terminal.wait` against a SLEEPING session.
 *
 * It intentionally keeps `TerminalWaitResult`'s base shape (`satisfied: false` plus the
 * live cursor) so callers that only read `satisfied` behave exactly as they do today,
 * while `sleeping`/`code`/`reason`/`wakeHint` make the cause and the next step
 * machine-readable instead of an unexplained non-satisfied wait.
 */
export interface TerminalWaitSleepingResult extends TerminalWaitResult {
  satisfied: false;
  sleeping: true;
  code: 'SESSION_SLEEPING';
  reason: 'SESSION_SLEEPING';
  sessionId: string;
  /** The capability that wakes the session. Writing input IS the wake path. */
  wakeCapability: 'terminal.write';
  message: string;
  wakeHint: string;
  /** Set when the wait named several terminals. */
  sessionIds?: string[];
  sleepingSessionIds?: string[];
}

/**
 * A `terminal.wait` whose caller asked for longer than one call may block. The session is fine and
 * nothing was lost: `lastSeq` is the cursor to continue from with `afterSeq`.
 */
export interface TerminalWaitTimedOutResult extends TerminalWaitResult {
  satisfied: false;
  timedOut: true;
  sessionId: string;
  /** The deadline this call actually ran with. */
  timeoutMs: number;
  requestedTimeoutMs: number;
  /** The largest deadline one call may use. */
  maxTimeoutMs: number;
  message: string;
  /** Set when the wait named several terminals. */
  sessionIds?: string[];
  sleepingSessionIds?: string[];
}

/** `terminal.wait` with `condition: 'run-idle'`: the OMP run in that terminal has finished its turn. */
export interface TerminalRunWaitResult extends TerminalWaitResult {
  satisfied: true;
  run: TerminalRunSnapshot;
}

/**
 * `terminal.wait` over `sessionIds[]` with `condition: 'run-idle'`: the first terminal whose run settled.
 * `sessionId` names that terminal, `run` is its snapshot; the other terminals are still running.
 */
export interface TerminalAnyRunWaitResult extends TerminalRunWaitResult {
  sessionId: string;
  sessionIds: string[];
  /** Terminals of the request that sleep and so were not polled (a wait never wakes one). */
  sleepingSessionIds?: string[];
}

/**
 * What `terminal.wait` accepts. `condition` may be left out when `pattern` (output-match), `silenceMs`
 * (silence), or `sessionIds` / `minRunSeq` / `afterEventAt` (run-idle) say which one is meant.
 * `sessionIds` waits for the first of several terminals and is only valid for run-idle.
 */
export type TerminalWaitParams = Omit<TerminalWaitInput, 'sessionId' | 'condition'> & {
  sessionId?: string;
  sessionIds?: string[];
  condition?: TerminalWaitInput['condition'];
};

/** Most terminals one `terminal.wait` may poll together. */
export const TERMINAL_WAIT_MAX_SESSIONS = 16;

/**
 * The wait condition a call means: the explicit one, or the single one its other parameters imply. Two
 * implied conditions (a pattern together with silenceMs) are ambiguous and refused rather than guessed.
 */
export function inferTerminalWaitCondition(params: TerminalWaitParams, multiSession: boolean): TerminalWaitInput['condition'] {
  if (params.condition !== undefined) return params.condition;
  const implied: Array<{ condition: TerminalWaitInput['condition']; because: string }> = [];
  if (params.pattern !== undefined) implied.push({ condition: 'output-match', because: 'pattern' });
  if (params.silenceMs !== undefined) implied.push({ condition: 'silence', because: 'silenceMs' });
  if (multiSession) implied.push({ condition: 'run-idle', because: 'sessionIds' });
  else if (params.minRunSeq !== undefined) implied.push({ condition: 'run-idle', because: 'minRunSeq' });
  else if (params.afterEventAt !== undefined) implied.push({ condition: 'run-idle', because: 'afterEventAt' });
  const [only] = implied;
  if (implied.length === 1 && only) return only.condition;
  if (implied.length === 0) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      'condition is required: one of output-match, exit, silence, run-idle. It can be left out only when pattern (output-match), silenceMs (silence), or sessionIds / minRunSeq / afterEventAt (run-idle) names it'
    );
  }
  throw new CapabilityError(
    'INVALID_ARGUMENT',
    `condition is ambiguous: ${implied.map((entry) => `${entry.because} implies ${entry.condition}`).join(' but ')}. Pass condition explicitly`
  );
}

export type TerminalWaitOutcome =
  | TerminalWaitResult
  | TerminalRunWaitResult
  | TerminalAnyRunWaitResult
  | TerminalWaitSleepingResult
  | TerminalWaitTimedOutResult;

/** What a `terminal.close { removeMintedProject: true }` did about the project its placement minted. */
export type TerminalProjectRemoval = LeaderMintedProjectRemoval | { status: 'SKIPPED'; reason: string };

export interface TerminalWriteResult {
  /** Whether the input was handed to a live shell. */
  written: boolean;
  /** True when this write was the implicit wake of a sleeping session. */
  woke: boolean;
  priorState?: string;
  state?: string;
  sessionGeneration?: number;
  /** Epoch ms taken right before the input went to the PTY: pass it to `terminal.wait` run-idle as `afterEventAt`. */
  writtenAt: number;
  /** The OMP run state the terminal showed just BEFORE this write, when a run file exists. */
  run?: TerminalRunSnapshot;
  message?: string;
  /**
   * Leader writes into an idle OMP only: `started` when a run began (runSeq grew or the state left idle) within the wait;
   * `pending` when the OMP is alive but still idle after the short wait (a worker needs 15 to 55 s to finish its old
   * turn, load context and start: that is no verdict, only `worker-status --since --min-run-seq` after 90 s is);
   * `not_running` when its OMP has ended, so the input went to the shell. Absent when the target was not an idle OMP,
   * the input had no Enter, or the wait was disabled (deliveryWaitMs 0) or aborted.
   */
  delivery?: 'started' | 'pending' | 'not_running';
  /** The run the terminal showed when `delivery` was decided. */
  deliveryRun?: TerminalRunSnapshot;
  /** Milliseconds spent waiting for a running OMP turn to reach run-idle when `waitIdleMs` was passed and the target was busy. */
  waitedIdleMs?: number;
}

const SESSION_SLEEPING_CODE = 'SESSION_SLEEPING' as const;

/** How long the platform waits for a cancelled capability to acknowledge before it gives up on it; added on top of every execution budget. */
const TERMINAL_CANCELLATION_ACK_MS = 5_000;

/**
 * Execution deadline of a `terminal.create` call, which is also how long a queued reuse create waits on a
 * stuck predecessor. The policy adds the cancellation ack on top, because the platform aborts the call at
 * `policy.timeoutMs - cancellationAckTimeoutMs`.
 */
const CREATE_POLICY_TIMEOUT_MS = 15_000;

/**
 * The most live panes one agent tab may hold under its home terminal. Every pane is a shell, a console
 * host, a PTY and an xterm in the renderer: a tab that opened one per command (9 in 8 minutes) made the
 * whole app lag. At the limit `terminal.create` hands back an idle pane or refuses with TERMINAL_LIMIT.
 */
export const MAX_AGENT_PANES_PER_TAB = 4;

/** A pane just handed out is not handed out again before its holder writes to it: two creates in a row mean two panes. */
const PANE_CLAIM_AFTER_CREATE_MS = 30_000;
/** After a write the command may not have started its process yet; the pane still reads as having no child until it does. */
const PANE_CLAIM_AFTER_WRITE_MS = 3_000;
/** Timeout for the POSIX `ps` fallback when reading `(pid, ppid)` pairs; Windows reads Toolhelp32 in-process without spawning PowerShell or WMIC. */
const IDLE_PROBE_TIMEOUT_MS = 4_000;
/** A table read this recent answers the idle check: creates arrive in bursts, and a shell that went busy in the last second is covered by the claim. */
const IDLE_PROBE_MAX_AGE_MS = 1_500;

/**
 * Leader worker mints in one burst window. A worker is a shell plus an agent CLI plus that CLI's MCP
 * servers, about 600 MB and several seconds of full CPU while it starts: a Leader that minted 11 at once
 * pinned the machine at 100% CPU with 1 GB of 16 GB free. Mints past the burst or under the 2048 MB
 * reserve floor enter the durable FIFO spawn queue (or refuse with TERMINAL_LIMIT + canQueue:true when queue:false).
 */
export const LEADER_MINT_BURST = 3;
export const LEADER_MINT_WINDOW_MS = 20_000;
/** Hard physical RAM reserve floor (2048 MB) untouched after accounting for the new worker's estimated footprint. */
export const LEADER_MINT_MIN_FREE_BYTES = HARD_RESERVE_FLOOR_MB * 1024 * 1024;

/** The clock and burst window a Leader mint is paced against; mint times are the ones still inside the window. */
interface LeaderMintPacing {
  burst: number;
  windowMs: number;
  minFreeBytes: number;
  now: () => number;
  freeMemoryBytes: () => number;
  mintTimes: number[];
}

/** Check whether the Leader burst window has room without taking a slot yet. */
function checkLeaderBurstWindow(pacing: LeaderMintPacing): { ok: true; now: number } | { ok: false; retryAfterMs: number; count: number; reason: string } {
  const now = pacing.now();
  const times = pacing.mintTimes.filter((at) => now - at < pacing.windowMs);
  pacing.mintTimes = times;
  if (times.length >= pacing.burst) {
    const retryAfterMs = Math.max(1_000, pacing.windowMs - (now - (times[0] ?? now)));
    return {
      ok: false,
      retryAfterMs,
      count: times.length,
      reason: `MINT_BURST: ${times.length} worker terminals were minted in the last ${Math.round(pacing.windowMs / 1000)}s (limit ${pacing.burst}); next slot in ${Math.ceil(retryAfterMs / 1000)}s`,
    };
  }
  return { ok: true, now };
}

function takeLeaderBurstSlot(pacing: LeaderMintPacing): number {
  const now = pacing.now();
  const times = pacing.mintTimes.filter((at) => now - at < pacing.windowMs);
  pacing.mintTimes = times;
  times.push(now);
  return now;
}

/** Result returned by `terminal.create` when a spawn is queued instead of refused. */
export interface TerminalCreateQueuedResult {
  queued: true;
  deduplicated?: boolean;
  ticketId: string;
  position: number;
  reasons: string[];
  expiresAt: number;
  createdAt: number;
  workerKind: SpawnWorkerKind;
  estimatedMb?: number;
  probe: SpawnEnqueueResult['probe'];
  message: string;
}

export type TerminalCreateResult =
  | { sessionId: string; ownerBound?: boolean; reused?: boolean; cwd?: string; workerOf?: string; ownerKey?: string; capsuleId?: string; minted?: { capsuleId: string }; warning?: string }
  | TerminalCreateQueuedResult;

/** Execution deadline of `terminal.wait`: the platform aborts the call when it is spent. The policy adds the ack to it. */
export const TERMINAL_WAIT_BUDGET_MS = 30_000;
/** Headroom so the wait's own deadline fires, and answers, before the platform aborts the call. */
const TERMINAL_WAIT_BUDGET_MARGIN_MS = 2_000;
/** The largest deadline a single `terminal.wait` call runs with. */
export const TERMINAL_WAIT_MAX_TIMEOUT_MS = TERMINAL_WAIT_BUDGET_MS - TERMINAL_WAIT_BUDGET_MARGIN_MS;

/**
 * The deadline a `terminal.wait` call runs with: the caller's own up to the per-call maximum.
 * `clamped` is set when the caller asked for more than one call may block. Either way a deadline that
 * elapses is an answer, not a failure: `{satisfied:false,timedOut:true}` with the cursor to continue from.
 */
export function planTerminalWaitTimeout(requested: number | undefined): { timeoutMs: number; clamped: boolean } {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return { timeoutMs: TERMINAL_WAIT_MAX_TIMEOUT_MS, clamped: false };
  if (requested > TERMINAL_WAIT_MAX_TIMEOUT_MS) return { timeoutMs: TERMINAL_WAIT_MAX_TIMEOUT_MS, clamped: true };
  return { timeoutMs: requested, clamped: false };
}

function waitTimedOutResult(
  sessionId: string,
  requestedTimeoutMs: number | undefined,
  plan: { timeoutMs: number; clamped: boolean },
  err: CapabilityError,
  what: string
): TerminalWaitTimedOutResult {
  const details = err.details ?? {};
  const lastSeq = typeof details.lastSeq === 'number' ? details.lastSeq : 0;
  const sessionGeneration = typeof details.sessionGeneration === 'number' ? details.sessionGeneration : 0;
  const requested = requestedTimeoutMs ?? plan.timeoutMs;
  const shortened = plan.clamped
    ? `terminal.wait runs at most ${TERMINAL_WAIT_MAX_TIMEOUT_MS}ms per call (the platform aborts a call at its ${TERMINAL_WAIT_BUDGET_MS}ms execution deadline, so the wait answers ${TERMINAL_WAIT_BUDGET_MARGIN_MS}ms ahead of it), so the requested ${requested}ms was shortened and ${what} within ${plan.timeoutMs}ms. `
    : `${what} within the requested ${plan.timeoutMs}ms. `;
  return {
    satisfied: false,
    timedOut: true,
    sessionId,
    sessionGeneration,
    lastSeq,
    ...(typeof details.outputTail === 'string' ? { outputTail: details.outputTail } : {}),
    timeoutMs: plan.timeoutMs,
    requestedTimeoutMs: requested,
    maxTimeoutMs: TERMINAL_WAIT_MAX_TIMEOUT_MS,
    message:
      shortened +
      `The session is unaffected: call terminal.wait again with afterSeq=${lastSeq} and the same condition and pattern, and repeat until it is satisfied.`,
  };
}

function sleepingWaitResult(sessionId: string, record: TerminalLifecycleProbe): TerminalWaitSleepingResult {
  const sessionGeneration = typeof record.sessionGeneration === 'number' ? record.sessionGeneration : 0;
  const lastSeq = typeof record.lastSeq === 'number' ? record.lastSeq : 0;
  return {
    satisfied: false,
    sleeping: true,
    code: SESSION_SLEEPING_CODE,
    reason: SESSION_SLEEPING_CODE,
    sessionId,
    sessionGeneration,
    lastSeq,
    wakeCapability: 'terminal.write',
    message:
      `Terminal session "${sessionId}" is sleeping: it has no live PTY, so no wait condition can be satisfied while it sleeps, and ` +
      `terminal.wait deliberately does not wake it (starting a shell would silently undo the nap and cost the CPU/RAM sleep released).`,
    wakeHint:
      `Write non-blank input to the session to wake it — terminal.write { "sessionId": "${sessionId}", "input": "echo wake\\r" } (a Leader may send key "enter" instead; whitespace-only input is refused as no usable value) — then re-issue terminal.wait. ` +
      `Its transcript stays readable while asleep (terminal.list / the session snapshot).`,
  };
}

/**
 * The live base terminal an agent runs in, from the first candidate that names one.
 *
 * A candidate that is a split resolves to its parent, because the home is always the base shell:
 * the agent's own shell is never part of what it may drive, only the panes split off it. A
 * candidate that is missing, disposed or closed is skipped, so a stale record never becomes a home.
 */
export function resolveHomeBaseTerminal(
  terminal: TerminalManager,
  candidates: ReadonlyArray<string | undefined>
): string | undefined {
  const isLive = (record: TerminalLifecycleProbe | undefined): record is TerminalLifecycleProbe =>
    record !== undefined && record.disposed !== true && record.state !== 'closed';
  for (const candidate of candidates) {
    if (!candidate) continue;
    const record = probeTerminalLifecycle(terminal, candidate);
    if (!isLive(record)) continue;
    if (!record.splitOf) return candidate;
    const parent = probeTerminalLifecycle(terminal, record.splitOf);
    if (isLive(parent) && !parent.splitOf) return record.splitOf;
  }
  return undefined;
}

/**
 * The base terminal `terminalId` is a live split pane of, or undefined when it is not a live split
 * (missing, disposed, closed, or a base terminal itself). It is the session half of the one relation
 * that decides what an agent may see and drive, so a caller checking many homes against one terminal
 * probes the terminal once.
 */
export function liveSplitParentOf(terminal: TerminalManager, terminalId: string): string | undefined {
  const record = probeTerminalLifecycle(terminal, terminalId);
  if (record === undefined || record.disposed === true || record.state === 'closed') return undefined;
  return record.splitOf || undefined;
}

/**
 * Whether `terminalId` is a live split pane of `homeId`: the one relation that decides what an
 * agent may see and drive. Everything else (the home shell itself, other base terminals, panes of
 * other terminals, other projects) is outside it.
 *
 * `homeId` must name a terminal; the signature says so because every caller resolves it through
 * `resolveHomeBaseTerminal`, which never returns an empty or undefined id. A caller that bypassed
 * that guard would get `false` here, which is the fail-closed answer.
 */
export function isLiveSplitOf(terminal: TerminalManager, homeId: string, terminalId: string): boolean {
  const parent = liveSplitParentOf(terminal, terminalId);
  return parent !== undefined && parent === homeId;
}

/** Whether `terminalId` names a terminal that exists and is not closed or disposed. */
export function isLiveTerminal(terminal: TerminalManager, terminalId: string): boolean {
  const record = probeTerminalLifecycle(terminal, terminalId);
  return record !== undefined && record.disposed !== true && record.state !== 'closed';
}

/**
 * Where terminal scope comes from, joined once per runtime.
 *
 * `ownerTabId` resolves the browser tab an attachment is bound to and `homeTerminalId` the base
 * terminal it runs in (the bound tab's own terminal, else the terminal the attachment was minted
 * from); both come from the runtime's attachment registry joined with the host's tab authority.
 * `isHomeSplit` is the single reach predicate. Joining them here keeps one scope record per plane
 * instead of a second, drifting one inside this tool surface.
 */
export interface TerminalOwnershipPort {
  ownerTabId(attachmentId: string): string | undefined;
  /** The live base terminal the attachment runs in, or undefined when none can be resolved. */
  homeTerminalId(attachmentId: string): string | undefined;
  /** Whether `terminalId` is a live split pane of `homeId`. */
  isHomeSplit(homeId: string, terminalId: string): boolean;
  /** Probe whether a tab is alive and what capsule it was created under. */
  tabAffiliation(tabId: string): { live: boolean; capsuleId?: string };
  /**
   * The live base terminal the attachment was MINTED from (its origin), or undefined when none
   * resolves. Leader authority belongs to this terminal alone: the bound tab can be re-bound to
   * another terminal's tab, the origin cannot. Omitted: nobody is a Leader.
   */
  originTerminalId?(attachmentId: string): string | undefined;
  /**
   * Whether `terminalId` is a terminal the user marked Leader. The host decides from its own registry,
   * but the terminal id it is asked about is the attachment's origin as the caller declared it when it
   * paired: the id is a claim the same user's tooling makes, not something this port can prove.
   */
  isLeader?(terminalId: string): boolean;
  /** Whether `terminalId` is a live terminal (any base or split, any project). A Leader reaches exactly these. */
  isLiveTerminal?(terminalId: string): boolean;
}

/**
 * The host half of {@link TerminalOwnershipPort}: live tab authority without the attachment lookup
 * the runtime owns. This is what the composition root injects.
 */
export interface TerminalHostAuthority {
  /** The terminal id the tab is rooted in as the tab records it; may name a split or a dead session. */
  tabHomeTerminal(tabId: string): string | undefined;
  tabAffiliation(tabId: string): { live: boolean; capsuleId?: string };
}

/**
 * The terminal plane a caller may touch: unbound (lease-bound internal call, no attachment) or the
 * splits of the attachment's own home terminal.
 */
export type TerminalCallerScope =
  | { bound: false }
  | { bound: true; attachmentId: string; tabId: string; homeId: string; ownership: TerminalOwnershipPort; leader: boolean };

function callingAttachmentId(
  context?: CapabilityRequestContext | AuthenticatedCapabilityContext
): string | undefined {
  if (!context || !('attachmentId' in context)) return undefined;
  const id = context.attachmentId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Resolve which terminal plane an attachment-bound caller may touch.
 *
 * Lease-bound internal calls stay exactly as they were: no attachment means no scope question.
 * An attachment must resolve to its bound tab AND to a home terminal — nothing can be attributed to
 * a caller without both, and guessing would re-open the cross-project write this gate exists to
 * stop — so an unattributable caller is refused with an explicit error instead of being handed an
 * empty (or unverified) terminal plane.
 */
export function resolveTerminalCallerScope(
  ownership: TerminalOwnershipPort | undefined,
  context?: CapabilityRequestContext | AuthenticatedCapabilityContext
): TerminalCallerScope {
  const attachmentId = callingAttachmentId(context);
  if (!attachmentId) return { bound: false };
  if (!ownership) {
    throw new CapabilityError(
      'TERMINAL_FORBIDDEN',
      `Attachment "${attachmentId}" cannot be authorised for terminal access: this runtime is wired without host tab authority, so terminal scope cannot be verified`
    );
  }
  // A Leader is decided by the terminal the attachment was MINTED from, and only by it: re-binding a
  // tab never changes the origin, so it can neither grant nor take away the role. A Leader's home is
  // that origin, whichever tab (if any) it is bound to now, so a tab rooted elsewhere (or none, for an
  // agent that never opened a page) cannot turn the Leader off.
  const originId = ownership.originTerminalId?.(attachmentId);
  if (originId !== undefined && ownership.isLeader?.(originId) === true) {
    return { bound: true, attachmentId, tabId: ownership.ownerTabId(attachmentId) ?? '', homeId: originId, ownership, leader: true };
  }
  const tabId = ownership.ownerTabId(attachmentId);
  if (!tabId) {
    throw new CapabilityError(
      'TERMINAL_FORBIDDEN',
      `Attachment "${attachmentId}" is bound to no browser tab: it owns no terminal, and no terminal can be attributed to it`
    );
  }
  const homeId = ownership.homeTerminalId(attachmentId);
  if (!homeId) {
    throw new CapabilityError(
      'TERMINAL_FORBIDDEN',
      `Attachment "${attachmentId}" (tab "${tabId}") has no home terminal: it is not rooted in a live AntiFan terminal, so it has no terminal split panes to drive. Start the agent from an AntiFan terminal, then reconnect`
    );
  }
  return { bound: true, attachmentId, tabId, homeId, ownership, leader: false };
}

export const TERMINAL_WRITE_LEADER_WAKE_PURPOSE = 'leader-wake';
export const TERMINAL_WRITE_LEADER_WAKE_PREFIX = '[fleet]';

export interface TerminalOwnershipWriteContext {
  purpose?: unknown;
  message?: unknown;
  input?: unknown;
  key?: unknown;
  keys?: unknown;
  force?: unknown;
  shell?: unknown;
}

function readAgyActivityState(sessionId: string): 'idle' | 'busy' | undefined {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return undefined;
  const runsDir =
    process.env.LEADER_RUNS_DIR?.trim() ||
    path.join(process.env.ANTIFAN_DATA_ROOT?.trim() || 'E:/Work/.antifan-data', 'runtime', 'runs');
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(runsDir, `${sessionId}.agy.json`), 'utf8')) as Record<string, unknown>;
    if (!raw || raw.schema !== 'antifan-agy-activity/1') return undefined;
    if (raw.state === 'idle') return 'idle';
    if (raw.state === 'thinking' || raw.state === 'tool') return 'busy';
  } catch {
    // missing or unreadable
  }
  return undefined;
}

function isNarrowLeaderSelfWakeRequest(writeContext?: TerminalOwnershipWriteContext): boolean {
  if (!writeContext) return false;
  if (writeContext.purpose !== TERMINAL_WRITE_LEADER_WAKE_PURPOSE) return false;
  if (typeof writeContext.message !== 'string') return false;
  if (!writeContext.message.startsWith(TERMINAL_WRITE_LEADER_WAKE_PREFIX)) return false;
  if (/[\r\n]/.test(writeContext.message)) return false;
  if (writeContext.input !== undefined || writeContext.key !== undefined || writeContext.keys !== undefined) return false;
  if (writeContext.force === true || writeContext.shell === true) return false;
  return true;
}

function assertLeaderSelfWakeIdle(terminalId: string): void {
  const run = leaderRunSnapshot(terminalId);
  if (run !== undefined) {
    if (run.state === 'idle' && run.stale !== true) return;
    if (run.state === 'running' || run.state === 'waiting_user') {
      throw new CapabilityError(
        'TERMINAL_BUSY',
        `Leader self-wake refused: Leader terminal "${terminalId}" is currently ${run.state} (not idle). Wait until it is idle before waking.`,
        { sessionId: terminalId, run, purpose: TERMINAL_WRITE_LEADER_WAKE_PURPOSE }
      );
    }
    throw new CapabilityError(
      'TERMINAL_FORBIDDEN',
      `Leader self-wake refused: Leader terminal "${terminalId}" is not live/idle (state=${run.state}${run.stale ? ', stale' : ''}).`,
      { sessionId: terminalId, run, purpose: TERMINAL_WRITE_LEADER_WAKE_PURPOSE }
    );
  }
  const agyState = readAgyActivityState(terminalId);
  if (agyState === 'idle') return;
  if (agyState === 'busy') {
    throw new CapabilityError(
      'TERMINAL_BUSY',
      `Leader self-wake refused: Leader terminal "${terminalId}" (agy) is currently busy (not idle).`,
      { sessionId: terminalId, purpose: TERMINAL_WRITE_LEADER_WAKE_PURPOSE }
    );
  }
  throw new CapabilityError(
    'TERMINAL_FORBIDDEN',
    `Leader self-wake refused: Leader terminal "${terminalId}" has no live idle run/activity file to prove it is idle.`,
    { sessionId: terminalId, purpose: TERMINAL_WRITE_LEADER_WAKE_PURPOSE }
  );
}

/**
 * Gate one terminal for the resolved caller.
 *
 * An agent sees, reads and drives ONLY the live split panes of its home terminal: the user's own
 * split, a Space pane such as a sync watcher, and a pane the agent created. The home shell itself
 * (where the agent is typing) is refused, so it can never write into its own prompt, and so is every
 * terminal of another base or project.
 *
 * A Leader (a home terminal the user marked) reaches every live terminal of every project instead,
 * still never its own home shell — with ONE narrow exception for `terminal.write` from `leader-wake.mjs`:
 * `purpose: "leader-wake"`, single-line `message` starting with `"[fleet]"` (no input/key/keys/force/shell),
 * and only while the Leader pane is provably `idle`.
 */
export function assertTerminalOwnership(scope: TerminalCallerScope, terminalId: string, writeContext?: TerminalOwnershipWriteContext): void {
  if (!scope.bound) return;
  if (scope.leader) {
    if (terminalId === scope.homeId) {
      if (isNarrowLeaderSelfWakeRequest(writeContext)) {
        if (scope.ownership.isLiveTerminal?.(terminalId) !== true) {
          throw new CapabilityError(
            'TERMINAL_FORBIDDEN',
            `Terminal "${terminalId}" is not a live terminal: leader-wake cannot write to a closed terminal`
          );
        }
        assertLeaderSelfWakeIdle(terminalId);
        return;
      }
      throw new CapabilityError(
        'TERMINAL_FORBIDDEN',
        `Terminal "${terminalId}" is the home terminal of attachment "${scope.attachmentId}" (the shell you run in): even a Leader never drives it through terminal.*. terminal.list shows the other terminals you may drive`
      );
    }
    if (scope.ownership.isLiveTerminal?.(terminalId) === true) return;
    throw new CapabilityError(
      'TERMINAL_FORBIDDEN',
      `Terminal "${terminalId}" is not a live terminal: it never existed or has been closed. terminal.list shows the terminals you may drive`
    );
  }
  if (scope.ownership.isHomeSplit(scope.homeId, terminalId)) return;
  throw new CapabilityError(
    'TERMINAL_FORBIDDEN',
    terminalId === scope.homeId
      ? `Terminal "${terminalId}" is the home terminal of attachment "${scope.attachmentId}" (the shell you run in): it is never driven through terminal.*. Use terminal.create for a new split pane, or terminal.list for the panes you may drive`
      : `Terminal "${terminalId}" is outside the terminal scope of attachment "${scope.attachmentId}": only the split panes under your own terminal "${scope.homeId}" are reachable (terminal.list shows them, terminal.create adds one)`
  );
}

/**
 * Refuse a Leader's write into a terminal whose OMP is mid-turn: the keystrokes would land inside
 * the running prompt. `waiting_user`, `idle`, an ended or stale run and a terminal with no run file
 * (a plain shell) all accept input.
 */
function assertLeaderTargetNotBusy(sessionId: string): void {
  const run = leaderRunSnapshot(sessionId);
  if (run?.state !== 'running') return;
  throw new CapabilityError(
    'TERMINAL_BUSY',
    `Terminal "${sessionId}" is running an OMP turn (run ${run.runSeq}); input typed now would land inside that prompt. ` +
      `Wait with terminal.wait { "sessionId": "${sessionId}", "condition": "run-idle" } and write again, pass waitIdleMs (up to ${TERMINAL_WRITE_WAIT_IDLE_MAX_MS}ms) to wait for run-idle before writing, or pass force:true to write anyway`,
    { sessionId, run, recovery: 'terminal.wait condition run-idle, then terminal.write (or waitIdleMs <= 30000); force:true overrides' }
  );
}

/** Longest time one `terminal.write` waits for a running OMP turn to reach run-idle when the caller opts into `waitIdleMs`. */
export const TERMINAL_WRITE_WAIT_IDLE_MAX_MS = 30_000;
const TERMINAL_WRITE_WAIT_IDLE_POLL_MS = 100;
/** Base execution budget for the write + theme-gate probe + delivery check phase (10 s). */
const TERMINAL_WRITE_BASE_BUDGET_MS = 10_000;
/** Longest time one `terminal.write` waits for an idle OMP to start a run (inside the 10 s write phase budget). */
export const TERMINAL_WRITE_DELIVERY_MAX_MS = 7_000;
export const TERMINAL_WRITE_DELIVERY_DEFAULT_MS = 5_000;
const TERMINAL_WRITE_DELIVERY_POLL_MS = 100;
/** Seconds without a new run after which worker-status / wait-workers call a prompt undelivered (their `--undelivered-sec` default). */
const TERMINAL_WRITE_UNDELIVERED_AFTER_S = 90;
/** The delivery wait ends 1.5 s ahead of the 10 s write-phase deadline, counted from the start of the write phase, so a slow write or wake only shortens it. */
const TERMINAL_WRITE_BUDGET_MS = 8_500;
/** `omp ...` typed on purpose: a Leader starting (or resuming) OMP in a terminal whose OMP has ended. */
const OMP_LAUNCH_RE = /^\s*(?:&\s*)?omp(?:\.exe)?(?:\s|$)/i;

/**
 * Refuse a Leader's write into a terminal whose OMP is gone (`ended`: it exited, crashed, or stopped
 * heartbeating): the keystrokes would go to the shell, not to the agent, and the Leader would wait for an
 * answer nobody gives. `omp ...` starts a new OMP on purpose and a sleeping terminal is
 * being woken; `shell:true` is the explicit way to type into the shell.
 */
function assertLeaderTargetRunsOmp(terminal: TerminalManager, sessionId: string, input: string): void {
  const run = leaderRunSnapshot(sessionId);
  if (run?.state !== 'ended') return;
  if (OMP_LAUNCH_RE.test(input)) return;
  if (probeTerminalLifecycle(terminal, sessionId)?.state === 'sleeping') return;
  throw new CapabilityError(
    'OMP_NOT_RUNNING',
    `Terminal "${sessionId}" has no OMP any more (run ${run.runSeq} is ended${run.stale ? ', stale: its process is gone or stopped heartbeating' : ''}): this input would go to the shell, not to an agent, and nothing would answer it. ` +
      `Start a new OMP there with an input that begins with "omp " (or recycle the worker: terminal.close it, terminal.create a new one and hand it a continuation prompt), or pass shell:true to type into the shell on purpose`,
    { sessionId, run, recovery: 'input starting with "omp ", or a new worker terminal; shell:true to type into the shell' }
  );
}

/** The run snapshot of a pane whose agent CLI is alive (not ended, not stale), or undefined when there is none or it cannot be read. */
function liveAgentRun(sessionId: string): TerminalRunSnapshot | undefined {
  let run: TerminalRunSnapshot | undefined;
  try {
    run = leaderRunSnapshot(sessionId);
  } catch {
    return undefined;
  }
  return run !== undefined && run.state !== 'ended' && run.stale !== true ? run : undefined;
}

/**
 * Refuse a `message` unless the pane holds a live agent run: a chat line typed anywhere else would go to a shell.
 * Unknown (no run file, unreadable, ended, stale, a sleeping pane that a write would wake into a shell) refuses; `running`
 * is TERMINAL_BUSY exactly as for `input`, unless the caller passed force:true.
 */
function assertMessageTargetLive(terminal: TerminalManager, sessionId: string, force: boolean): TerminalRunSnapshot {
  const run = liveAgentRun(sessionId);
  if (run === undefined || probeTerminalLifecycle(terminal, sessionId)?.state === 'sleeping') {
    throw new CapabilityError(
      'OMP_NOT_RUNNING',
      `Terminal "${sessionId}" has no live OMP: message is only for a pane running the agent CLI, and a line typed anywhere else would go to a shell. Use input to type into a shell pane`,
      { sessionId, recovery: 'input for a shell pane; for a worker whose OMP ended, an input starting with "omp " or a new worker terminal' }
    );
  }
  if (run.state === 'waiting_user') {
    throw new CapabilityError(
      'TERMINAL_BUSY',
      `Terminal "${sessionId}" is waiting on an ask dialog: a message would be typed into it. Answer the dialog with keys first (worker-status lists ask.questions[].answerKeys, e.g. keys: ["down", "enter"]), or wait with terminal.wait { "sessionId": "${sessionId}", "condition": "run-idle" }, then send the message`,
      { sessionId, run, recovery: 'terminal.write keys with answerKeys (or terminal.wait condition run-idle), then message' }
    );
  }
  if (!force) assertLeaderTargetNotBusy(sessionId);
  return run;
}

/** Keys a Leader may send with `terminal.write { key }`, as the terminal itself sends them. */
const TERMINAL_WRITE_KEY_SEQUENCES = {
  enter: '\r',
  esc: '\x1b',
  'ctrl-c': '\x03',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
} as const;
export const TERMINAL_WRITE_KEYS = Object.keys(TERMINAL_WRITE_KEY_SEQUENCES) as ReadonlyArray<keyof typeof TERMINAL_WRITE_KEY_SEQUENCES>;

/** Unambiguous spellings accepted for `key` / `keys` (trimmed, case-insensitive). */
const TERMINAL_WRITE_KEY_ALIASES: Readonly<Record<string, keyof typeof TERMINAL_WRITE_KEY_SEQUENCES>> = {
  enter: 'enter',
  return: 'enter',
  cr: 'enter',
  esc: 'esc',
  escape: 'esc',
  'ctrl-c': 'ctrl-c',
  'ctrl+c': 'ctrl-c',
  ctrl_c: 'ctrl-c',
  '^c': 'ctrl-c',
  tab: 'tab',
  up: 'up',
  arrowup: 'up',
  'arrow-up': 'up',
  arrow_up: 'up',
  down: 'down',
  arrowdown: 'down',
  'arrow-down': 'down',
  arrow_down: 'down',
  right: 'right',
  arrowright: 'right',
  'arrow-right': 'right',
  arrow_right: 'right',
  left: 'left',
  arrowleft: 'left',
  'arrow-left': 'left',
  arrow_left: 'left',
};

const TERMINAL_WRITE_SESSION_ALIASES = ['id', 'terminal', 'terminalId', 'session', 'session_id', 'terminal_id', 'paneId', 'pane_id', 'pane'] as const;
const TERMINAL_WRITE_INPUT_ALIASES = ['text', 'command', 'cmd', 'data'] as const;

const TERMINAL_WRITE_EXAMPLES =
  'Examples — OMP pane chat (Leader): {"sessionId":"<id>","message":"your instruction"}; ' +
  'shell command: {"sessionId":"<id>","input":"echo ok\\r"}; ' +
  'ask dialog (Leader): {"sessionId":"<id>","keys":["down","enter"]}.';

function canonicalTerminalWriteKey(raw: unknown): keyof typeof TERMINAL_WRITE_KEY_SEQUENCES | undefined {
  if (typeof raw !== 'string') return undefined;
  return TERMINAL_WRITE_KEY_ALIASES[raw.trim().toLowerCase()];
}

function resolveTerminalWriteSessionId(raw: Record<string, unknown>): string {
  if (typeof raw.sessionId === 'string' && raw.sessionId.trim().length > 0) return raw.sessionId.trim();
  if (raw.sessionId === undefined || raw.sessionId === null) {
    for (const alias of TERMINAL_WRITE_SESSION_ALIASES) {
      const value = raw[alias];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  throw new CapabilityError(
    'INVALID_ARGUMENT',
    `Field "sessionId" is required and must be a non-empty string (aliases: ${TERMINAL_WRITE_SESSION_ALIASES.join(', ')}). ${TERMINAL_WRITE_EXAMPLES}`,
    { invalidFields: ['sessionId'] }
  );
}

function describeMessageControlChar(text: string): string {
  if (/[\r\n\u0085\u2028\u2029]/.test(text)) return 'contains an embedded line break';
  if (text.includes('\t')) return 'contains a tab character';
  const match = MESSAGE_CONTROL_CHARS.exec(text);
  const codePoint = match ? match[0].codePointAt(0) : undefined;
  const hex = codePoint !== undefined ? `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}` : 'unknown';
  return `contains a disallowed control or invisible format character (${hex})`;
}

/** Most keys one `terminal.write { keys }` call sends (an ask dialog needs a handful of arrows plus Enter). */
const TERMINAL_WRITE_KEYS_MAX = 16;

/**
 * The text a `terminal.write` call types: `input`, `message`, or the sequence of `key` / `keys` (Leader only; exactly one form).
 * Whitespace-only `input` is refused as no usable value, so a bare Enter is `key: "enter"`.
 */
function resolveWriteInput(
  params: { input?: unknown; message?: unknown; key?: unknown; keys?: unknown } & Record<string, unknown>,
  isLeader: boolean
): string {
  const presentPrimary: string[] = [];
  for (const field of ['input', 'message', 'key', 'keys'] as const) {
    if (params[field] !== undefined) presentPrimary.push(field);
  }
  const presentAliases: string[] = [];
  for (const alias of TERMINAL_WRITE_INPUT_ALIASES) {
    if (params[alias] !== undefined) presentAliases.push(alias);
  }
  // Resolve unambiguous input alias only when no primary input form and only one alias is present.
  let resolvedInput: unknown = params.input;
  let inputFieldName = 'input';
  if (presentPrimary.length === 0 && presentAliases.length === 1) {
    inputFieldName = presentAliases[0]!;
    resolvedInput = params[inputFieldName];
    presentPrimary.push('input');
  } else if (presentAliases.length > 0) {
    const conflicting = [...presentPrimary, ...presentAliases];
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `Conflicting fields (${conflicting.join(', ')}): pass exactly one of input, message, key, or keys without duplicate aliases. ${TERMINAL_WRITE_EXAMPLES}`,
      { invalidFields: conflicting, conflictingFields: conflicting }
    );
  }
  if (presentPrimary.length > 1) {
    const hasKeyForm = presentPrimary.includes('key') || presentPrimary.includes('keys');
    let hint = '';
    if (presentPrimary.includes('input') && hasKeyForm) {
      hint = ' Do not combine input with key/keys: to submit a shell command, end input with "\\r" instead.';
    } else if (presentPrimary.includes('message') && hasKeyForm) {
      hint = ' Do not combine message with key/keys: message already appends Enter automatically.';
    } else if (presentPrimary.includes('input') && presentPrimary.includes('message')) {
      hint = ' Do not combine input and message: use message for a live OMP pane or input (ending in "\\r") for a shell pane.';
    } else if (presentPrimary.includes('key') && presentPrimary.includes('keys')) {
      hint = ' Do not combine key and keys: pass either one key or a keys array.';
    }
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `Conflicting fields (${presentPrimary.join(', ')}): pass exactly one of input, message, key, or keys.${hint} ${TERMINAL_WRITE_EXAMPLES}`,
      { invalidFields: presentPrimary, conflictingFields: presentPrimary }
    );
  }
  if (params.message !== undefined) {
    if (!isLeader) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "message" is only available to a Leader terminal; type plain text with "input" (ending in "\\r" to submit). ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['message'] }
      );
    }
    if (typeof params.message !== 'string') {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "message" must be a non-empty single-line string, got ${typeof params.message}. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['message'] }
      );
    }
    // Strip trailing line breaks agents add out of habit from `input`; `message` appends Enter itself.
    // Embedded line breaks, tabs, and all other control/format characters are still strictly refused below.
    const message = params.message.replace(/(?:\r\n|\r|\n)+$/, '');
    if (message.trim().length === 0) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "message" must be a non-empty single line of plain text (received empty or whitespace-only text). ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['message'] }
      );
    }
    if (message.length > LINE_MAX_CHARS) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "message" is ${message.length} characters, exceeding the ${LINE_MAX_CHARS}-character limit. Put long or multi-line instructions in a file and send a message that references its path. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['message'] }
      );
    }
    if (MESSAGE_CONTROL_CHARS.test(message)) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "message" ${describeMessageControlChar(message)}: message must be one non-empty line of plain text of at most ${LINE_MAX_CHARS} characters, with no line breaks, tabs or other control characters. Put long or multi-line instructions in a file and send a message that references its path. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['message'] }
      );
    }
    if (MESSAGE_PASSTHROUGH_SIGIL.test(message)) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "message" cannot start with a shell/code passthrough sigil (! $ & >) or a slash (/): the agent CLI would run it as a shell or code command, or as a slash command (/exit, /new, ...), outside every gate. To run a command in the worker's shell use "input" (judged as a shell line), or ask the worker in words. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['message'] }
      );
    }
    return message;
  }
  if (params.key !== undefined || params.keys !== undefined) {
    const fieldName = params.key !== undefined ? 'key' : 'keys';
    if (!isLeader) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "${fieldName}" is only available to a Leader terminal; type plain text with "input" (ending in "\\r" to submit). ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: [fieldName] }
      );
    }
    let names: unknown[];
    if (params.key !== undefined) {
      if (Array.isArray(params.key)) names = params.key;
      else if (typeof params.key === 'string') names = [params.key];
      else {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `Field "key" must be a key name (${TERMINAL_WRITE_KEYS.join(', ')}), got ${typeof params.key}. ${TERMINAL_WRITE_EXAMPLES}`,
          { invalidFields: ['key'] }
        );
      }
    } else if (Array.isArray(params.keys)) {
      names = params.keys;
    } else if (typeof params.keys === 'string') {
      names = params.keys.trim().length > 0 ? [params.keys] : [];
    } else {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "keys" must be a list of 1..${TERMINAL_WRITE_KEYS_MAX} key names (${TERMINAL_WRITE_KEYS.join(', ')}), got ${typeof params.keys}. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: ['keys'] }
      );
    }
    if (names.length === 0 || names.length > TERMINAL_WRITE_KEYS_MAX) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "${fieldName}" must be a list of 1..${TERMINAL_WRITE_KEYS_MAX} key names (${TERMINAL_WRITE_KEYS.join(', ')}), got ${names.length}. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: [fieldName] }
      );
    }
    const canonicalNames: Array<keyof typeof TERMINAL_WRITE_KEY_SEQUENCES> = [];
    for (let i = 0; i < names.length; i += 1) {
      const canonical = canonicalTerminalWriteKey(names[i]);
      if (canonical === undefined) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `Field "${fieldName}" has invalid key ${JSON.stringify(names[i])}${names.length > 1 ? ` at index ${i}` : ''}: key must be one of ${TERMINAL_WRITE_KEYS.join(', ')}. ${TERMINAL_WRITE_EXAMPLES}`,
          { invalidFields: [fieldName] }
        );
      }
      canonicalNames.push(canonical);
    }
    // An Esc followed by another key in the same write is read by the terminal input parser as Alt+that key.
    if (canonicalNames.slice(0, -1).includes('esc')) {
      throw new CapabilityError(
        'INVALID_ARGUMENT',
        `Field "${fieldName}": esc must be the last key of a write (an Esc followed by another key in the same write reads as Alt+key): send it in its own call. ${TERMINAL_WRITE_EXAMPLES}`,
        { invalidFields: [fieldName] }
      );
    }
    return canonicalNames.map((name) => TERMINAL_WRITE_KEY_SEQUENCES[name]).join('');
  }
  if (typeof resolvedInput !== 'string') {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `Field "${inputFieldName}" must be a non-empty string (or, for a Leader, pass "message", "key", or "keys"). ${TERMINAL_WRITE_EXAMPLES}`,
      { invalidFields: [inputFieldName] }
    );
  }
  if (resolvedInput.trim().length === 0) {
    throw new CapabilityError(
      'INVALID_ARGUMENT',
      `Field "${inputFieldName}" cannot be empty or whitespace-only (to press bare Enter as a Leader, pass key: "enter"). ${TERMINAL_WRITE_EXAMPLES}`,
      { invalidFields: [inputFieldName] }
    );
  }
  return resolvedInput;
}

/**
 * After a Leader typed a prompt into an idle OMP: did a run start? True once the run counter passed `before`'s or the state
 * left idle; `pending` once the wait ends with the OMP still idle (lastEventAt may have moved: the previous turn closing
 * does that); `not_running` when the run is `ended`. Undefined when the wait was aborted.
 */
async function confirmRunStarted(
  sessionId: string,
  before: TerminalRunSnapshot,
  waitMs: number,
  signal: AbortSignal | undefined
): Promise<{ delivery: 'started' | 'pending' | 'not_running'; run?: TerminalRunSnapshot } | undefined> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const run = leaderRunSnapshot(sessionId);
    if (run?.state === 'ended') return { delivery: 'not_running', run };
    if (run && (run.runSeq > before.runSeq || run.state === 'running' || run.state === 'waiting_user')) return { delivery: 'started', run };
    const left = deadline - Date.now();
    if (left <= 0) return { delivery: 'pending', ...(run ? { run } : {}) };
    if (signal?.aborted) return undefined;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(TERMINAL_WRITE_DELIVERY_POLL_MS, left)));
  }
}

/**
 * `terminal.wait` for `condition: 'run-idle'`: poll the terminal's run file until the run settled,
 * reached `minRunSeq` and, when `afterEventAt` is given, produced an event after that instant with at
 * least one completed turn. The per-call deadline applies exactly as for the other conditions.
 */
async function waitForRunIdle(
  params: TerminalWaitInput,
  lifecycle: TerminalLifecycleProbe | undefined,
  plan: { timeoutMs: number; clamped: boolean },
  signal: AbortSignal | undefined
): Promise<TerminalRunWaitResult | TerminalWaitTimedOutResult> {
  assertFiniteRunCriteria(params);
  const sessionGeneration = typeof lifecycle?.sessionGeneration === 'number' ? lifecycle.sessionGeneration : 0;
  const lastSeq = typeof lifecycle?.lastSeq === 'number' ? lifecycle.lastSeq : 0;
  try {
    const run = await waitForRunSettled(params.sessionId, {
      minRunSeq: params.minRunSeq,
      afterEventAt: params.afterEventAt,
      timeoutMs: plan.timeoutMs,
      signal,
    });
    return { satisfied: true, sessionGeneration, lastSeq, run };
  } catch (err) {
    if (!(err instanceof CapabilityError) || err.code !== 'WAIT_TIMEOUT') throw err;
    const timeout = new CapabilityError('WAIT_TIMEOUT', err.message, { ...err.details, sessionGeneration, lastSeq });
    return {
      ...waitTimedOutResult(params.sessionId, params.timeoutMs, plan, timeout, 'the run did not settle'),
      message:
        (plan.clamped
          ? `terminal.wait runs at most ${TERMINAL_WAIT_MAX_TIMEOUT_MS}ms per call, so the requested ${params.timeoutMs}ms was shortened and the run did not settle in time. `
          : `The run did not settle within the requested ${plan.timeoutMs}ms. `) +
        `The terminal is unaffected: call terminal.wait again with condition "run-idle" (same minRunSeq / afterEventAt) and repeat until it is satisfied.`,
    };
  }
}

function assertFiniteRunCriteria(params: TerminalWaitParams): void {
  for (const field of ['minRunSeq', 'afterEventAt'] as const) {
    const value = params[field];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new CapabilityError('INVALID_ARGUMENT', `${field} must be a finite number`);
    }
  }
}

/**
 * `terminal.wait` for `condition: 'run-idle'` over several terminals: one poll loop answers with the first
 * whose run settled. A sleeping terminal is never polled (its run cannot settle and a wait must not wake it);
 * when every terminal sleeps the answer is the sleeping outcome of the first. The per-call deadline applies
 * exactly as for one terminal.
 */
async function waitForAnyRunIdle(
  params: TerminalWaitParams,
  sessionIds: readonly [string, ...string[]],
  terminal: TerminalManager,
  plan: { timeoutMs: number; clamped: boolean },
  signal: AbortSignal | undefined
): Promise<TerminalAnyRunWaitResult | TerminalWaitTimedOutResult | TerminalWaitSleepingResult> {
  assertFiniteRunCriteria(params);
  const sleepingSessionIds: string[] = [];
  const awake: string[] = [];
  for (const id of sessionIds) {
    const lifecycle = probeTerminalLifecycle(terminal, id);
    if (lifecycle && lifecycle.disposed !== true && lifecycle.state === 'sleeping') sleepingSessionIds.push(id);
    else awake.push(id);
  }
  const sleepingNote = sleepingSessionIds.length > 0 ? { sleepingSessionIds } : {};
  const [firstAwake] = awake;
  if (firstAwake === undefined) {
    const first = probeTerminalLifecycle(terminal, sessionIds[0]);
    return { ...sleepingWaitResult(sessionIds[0], first ?? {}), sessionIds: [...sessionIds], ...sleepingNote };
  }
  const cursorOf = (id: string): { sessionGeneration: number; lastSeq: number } => {
    const lifecycle = probeTerminalLifecycle(terminal, id);
    return {
      sessionGeneration: typeof lifecycle?.sessionGeneration === 'number' ? lifecycle.sessionGeneration : 0,
      lastSeq: typeof lifecycle?.lastSeq === 'number' ? lifecycle.lastSeq : 0,
    };
  };
  try {
    const { sessionId, run } = await waitForAnyRunSettled(awake, {
      minRunSeq: params.minRunSeq,
      afterEventAt: params.afterEventAt,
      timeoutMs: plan.timeoutMs,
      signal,
    });
    return { satisfied: true, sessionId, sessionIds: [...sessionIds], ...sleepingNote, ...cursorOf(sessionId), run };
  } catch (err) {
    if (!(err instanceof CapabilityError) || err.code !== 'WAIT_TIMEOUT') throw err;
    return {
      satisfied: false,
      timedOut: true,
      sessionId: firstAwake,
      sessionIds: [...sessionIds],
      ...sleepingNote,
      ...cursorOf(firstAwake),
      timeoutMs: plan.timeoutMs,
      requestedTimeoutMs: params.timeoutMs ?? plan.timeoutMs,
      maxTimeoutMs: TERMINAL_WAIT_MAX_TIMEOUT_MS,
      message:
        (plan.clamped
          ? `terminal.wait runs at most ${TERMINAL_WAIT_MAX_TIMEOUT_MS}ms per call, so the requested ${params.timeoutMs}ms was shortened and none of the ${awake.length} terminals settled in time. `
          : `None of the ${awake.length} terminals settled within the requested ${plan.timeoutMs}ms. `) +
        `They are unaffected: call terminal.wait again with the same sessionIds and condition "run-idle" and repeat until one is satisfied.`,
    };
  }
}

/**
 * The result's `warning` for a placement the host filed under no project: the folder is claimed by no open
 * project (or by several), so the terminal sits under the Terminal Manager's `unassigned` owner; an OMP
 * started in it has been seen unable to attach to the AntiFan browser tools.
 */
export const NO_PROJECT_OWNER_WARNING =
  'NO_PROJECT_OWNER: the folder belongs to no open AntiFan project, so this terminal is filed under "unassigned" and an OMP started in it may not be able to reach the AntiFan browser tools (anti.*, theme.*). Open the folder as an AntiFan project first, or give that worker a task that needs no browser tool';

/**
 * Core Leader worker placement after admission gates pass (used both for immediate create and queued drain).
 */
async function executeLeaderWorkerPlacement(
  terminal: TerminalManager,
  homeId: string,
  cwd: string,
  name: string,
  pacing: LeaderMintPacing
): Promise<{ sessionId: string; cwd: string; workerOf: string; ownerKey?: string; capsuleId?: string; minted?: { capsuleId: string }; warning?: string }> {
  if (isLegacyPrivatePath(cwd)) {
    throw createLegacyPrivateLockedError('Cannot place a Leader worker terminal inside legacy private storage (AntiFan/for-me, Partitions/for-me-owner).');
  }
  const port = getLeaderPlacementPort();
  if (!port) {
    throw new CapabilityError(
      'TERMINAL_SCOPE_UNRESOLVED',
      'No Terminal Manager host is available to place a terminal in a project folder: open the Terminal Manager window, then retry'
    );
  }
  const slot = takeLeaderBurstSlot(pacing);
  // A placement that started no terminal gives its slot back.
  const releaseSlot = (): void => {
    const at = pacing.mintTimes.indexOf(slot);
    if (at >= 0) pacing.mintTimes.splice(at, 1);
  };
  // The Leader's own project keeps a worker it sends into one of its subfolders, so the worker shows as a tab there.
  const leaderOwnerKey = terminal.listSessions(true).find((row) => row.id === homeId)?.ownerKey;
  let placed: LeaderPlacementResult;
  try {
    placed = await port.placeTerminal({
      cwd,
      ...(name ? { name } : {}),
      ...(leaderOwnerKey?.startsWith('project:') ? { leaderOwnerKey } : {}),
    });
  } catch (err) {
    releaseSlot();
    throw err;
  }
  if (!placed.ok) {
    releaseSlot();
    throw new CapabilityError('EXECUTION_ERROR', `${placed.reason}: ${placed.message}`, { reason: placed.reason });
  }
  // A freshly minted id has no legitimate history: the Leader flag only comes from the user's own gesture,
  // and a live id is never reissued. Anything recorded under it belongs to a closed terminal (a daemon that
  // predates the persisted id counters can hand a closed id out again), and must not make this worker look
  // like a Leader or like a run it never had.
  const registry = LeaderRegistry.getInstance();
  registry.forget(placed.sessionId);
  clearRunFilesOf(placed.sessionId);
  // Resolve from the PTY's recorded folder, including when a previous Worker left a bare capsule.
  const adopted = !placed.ownerKey || placed.ownerKey === 'unassigned'
    ? await adoptLeaderWorkerProject(placed.sessionId)
    : undefined;
  const projectOwnerKey = placed.ownerKey?.startsWith('project:') ? placed.ownerKey : adopted?.ownerKey;
  const capsuleId = adopted?.capsuleId ?? placed.capsuleId;
  // The registry keeps what the warning below is based on, so a later dispatch can refuse a worker whose OMP cannot reach the browser tools.
  if (!registry.assignWorker(placed.sessionId, homeId, name || undefined, projectOwnerKey ?? 'unassigned')) {
    const closed = await closeUnrecordedTerminal(() => terminal.closeSession(placed.sessionId));
    throw unrecordedWorkerError('The worker terminal', placed.sessionId, closed);
  }
  // The capsule exists only because this placement created it: remember that, so closing this worker can
  // remove exactly it later. A record that cannot be saved only means the capsule is left for the user to remove.
  // A worker placed in a capsule an earlier placement minted is recorded as joined, so its close can finish a
  // removal that the earlier worker's close had to refuse while this one was still open.
  const minted = placed.minted && registry.recordMinted(placed.sessionId, {
    capsuleId: placed.minted.capsuleId,
    workspacePath: path.resolve(cwd),
    leaderId: homeId,
    ...(adopted?.mintedProjectId && adopted.capsuleId === placed.minted.capsuleId
      ? { mintedProjectId: adopted.mintedProjectId }
      : {}),
  })
    ? { capsuleId: placed.minted.capsuleId }
    : undefined;
  if (!placed.minted && placed.capsuleId) registry.recordJoined(placed.sessionId, placed.capsuleId);
  return {
    sessionId: placed.sessionId,
    cwd,
    workerOf: homeId,
    ...(projectOwnerKey ? { ownerKey: projectOwnerKey } : { warning: NO_PROJECT_OWNER_WARNING }),
    ...(capsuleId ? { capsuleId } : {}),
    ...(minted ? { minted } : {}),
  };
}

/** Close a terminal that could not be recorded as a worker. False when it is still open (the close was refused or failed). */
async function closeUnrecordedTerminal(close: () => Promise<unknown> | unknown): Promise<boolean> {
  try {
    return (await close()) !== false;
  } catch {
    return false;
  }
}

function unrecordedWorkerError(label: string, sessionId: string, closed: boolean): CapabilityError {
  return new CapabilityError(
    'EXECUTION_ERROR',
    closed
      ? `${label} "${sessionId}" was closed again: the Leader registry could not record it, and an unrecorded worker's OMP is not gated. Check that the AntiFan config directory is writable, then retry`
      : `${label} "${sessionId}" could not be closed: it is still open and ungated, because the Leader registry could not record it and an unrecorded worker's OMP is not gated. Close it with terminal.close, check that the AntiFan config directory is writable, then retry`,
    { sessionId, closed }
  );
}

/**
 * Remove what a Leader's worker placement minted, after that worker's terminal was closed.
 *
 * Only a record written by the placement itself qualifies. The host first tries the capsule on its own (a
 * capsule that never became a project carries no user data and is removed whatever folder it names); a
 * capsule that has a project goes the project way, which also requires the folder to be inside a Leader
 * scratch folder. The host repeats every check against the live stores. The caller reads the record
 * before closing, because closing a terminal drops its placement. The record itself belongs to the capsule
 * and stays until the capsule or its project is removed or is found to be gone, so a refused removal (a
 * sibling worker still open, a window the user opened) can be asked again by closing the last worker in
 * the folder.
 */
async function removeMintedProjectOf(
  registry: LeaderRegistry,
  minted: LeaderMintedRecord | undefined,
  callerLeaderId: string
): Promise<TerminalProjectRemoval> {
  if (!minted) {
    return { status: 'SKIPPED', reason: 'NOT_MINTED_BY_PLACEMENT: this terminal did not create its project (it was minted in a folder that already had one, or the record is gone)' };
  }
  const port = getLeaderProjectRemovalPort();
  if (!port) return { status: 'FAILED', reason: 'REMOVAL_PORT_UNAVAILABLE: Main has not installed project removal' };
  const mintedBy: LeaderMintOwner = !minted.leaderId ? 'unknown' : minted.leaderId === callerLeaderId ? 'caller' : 'other';
  let capsuleOutcome: LeaderMintedCapsuleRemoval;
  try {
    capsuleOutcome = await port.removeMintedCapsule({ capsuleId: minted.capsuleId, mintedBy });
  } catch (err) {
    return { status: 'FAILED', reason: String(err instanceof Error ? err.message : err) };
  }
  if (capsuleOutcome.status !== 'NOT_ORPHAN') {
    if (capsuleOutcome.status === 'REMOVED_CAPSULE') registry.clearMinted(minted.capsuleId);
    return capsuleOutcome;
  }
  if (!isUnderLeaderScratchRoot(minted.workspacePath)) {
    return { status: 'REFUSED', reason: 'OUTSIDE_SCRATCH_ALLOWLIST: the folder is not under a Leader scratch folder, so its project is left for the user to remove' };
  }
  let outcome: LeaderMintedProjectRemoval;
  try {
    outcome = await port.removeMintedProject({ capsuleId: minted.capsuleId });
  } catch (err) {
    return { status: 'FAILED', reason: String(err instanceof Error ? err.message : err) };
  }
  if (outcome.status === 'REMOVED' || outcome.status === 'NO_PROJECT') registry.clearMinted(minted.capsuleId);
  return outcome;
}

/**
 * The live pane this tab already minted under its home terminal that satisfies a `terminal.create`
 * request, if any.
 *
 * Matching is on the owner key stamped at mint time and on the reach predicate, so the answer is
 * never a pane the next write is refused. A requested folder must name the same directory as the
 * pane's cwd (canonical key, so case and junctions do not matter); with none requested any live
 * pane of the tab fits.
 */
function matchesOwnOwnerKey(rowOwnerKey: string | undefined, ownerKeys: string | ReadonlySet<string>): boolean {
  if (!rowOwnerKey) return false;
  return typeof ownerKeys === 'string' ? rowOwnerKey === ownerKeys : ownerKeys.has(rowOwnerKey);
}

function ownAgentOwnerKeys(scope: Extract<TerminalCallerScope, { bound: true }>, primaryOwnerKey: string): ReadonlySet<string> {
  const keys = new Set<string>([primaryOwnerKey, agentTerminalOwnerKey(`home:${scope.homeId}`)]);
  if (scope.tabId) keys.add(agentTerminalOwnerKey(scope.tabId));
  return keys;
}

function findReusableOwnTerminal(
  terminal: TerminalManager,
  scope: Extract<TerminalCallerScope, { bound: true }>,
  agentOwnerKeys: string | ReadonlySet<string>,
  requestedCwd: string | undefined
): SessionSummary | undefined {
  const wantedFolder = typeof requestedCwd === 'string' && requestedCwd.trim()
    ? canonicalFolderKey(requestedCwd.trim())
    : undefined;
  for (const row of terminal.listSessions(true)) {
    if (!matchesOwnOwnerKey(row.ownerKey, agentOwnerKeys)) continue;
    if (row.state === 'exited' || row.state === 'closed') continue;
    if (wantedFolder !== undefined && canonicalFolderKey(row.cwd) !== wantedFolder) continue;
    if (!scope.ownership.isHomeSplit(scope.homeId, row.id)) continue;
    return row;
  }
  return undefined;
}

/** Panes the agent tab holds under its home that cost a shell: not exited, closed or parked asleep. */
function liveOwnPanes(
  terminal: TerminalManager,
  scope: Extract<TerminalCallerScope, { bound: true }>,
  agentOwnerKeys: string | ReadonlySet<string>
): SessionSummary[] {
  return terminal.listSessions(true).filter(
    (row) =>
      matchesOwnOwnerKey(row.ownerKey, agentOwnerKeys) &&
      row.state !== 'exited' &&
      row.state !== 'closed' &&
      row.state !== 'sleeping' &&
      scope.ownership.isHomeSplit(scope.homeId, row.id)
  );
}

/**
 * The agent's own pane that has finished its work, or undefined when none can be shown to have.
 *
 * The manager has no foreground signal and a ConPTY transcript is a repaint stream, so a prompt cannot be
 * read off it. The operating system can say it: an interactive shell with no child process is waiting at its
 * prompt, and one running `git`, `node` or an agent has a child. A pane is a candidate only when it is the
 * caller's, under its home, in the folder asked for (the home terminal's own when none is), not on the
 * alternate screen, not handed out and still unwritten, and its summary carries a shell pid. Anything that
 * cannot be shown idle (no pid from an older daemon, an unreadable process table) is treated as busy.
 */
async function findIdleOwnTerminal(
  terminal: TerminalManager,
  scope: Extract<TerminalCallerScope, { bound: true }>,
  agentOwnerKeys: string | ReadonlySet<string>,
  requestedCwd: string | undefined,
  claimedUntil: Map<string, number>,
  readProcesses: () => Promise<readonly ProcessPidPair[] | null>
): Promise<SessionSummary | undefined> {
  const rows = terminal.listSessions(true);
  const folder = typeof requestedCwd === 'string' && requestedCwd.trim() ? requestedCwd.trim() : rows.find((row) => row.id === scope.homeId)?.cwd;
  const wantedFolder = folder ? canonicalFolderKey(folder) : undefined;
  const now = Date.now();
  const candidates = liveOwnPanes(terminal, scope, agentOwnerKeys).filter((row) => {
    const until = claimedUntil.get(row.id);
    if (until !== undefined && until <= now) claimedUntil.delete(row.id);
    else if (until !== undefined) return false;
    if (row.state !== 'running' || row.altScreen || typeof row.shellPid !== 'number') return false;
    return wantedFolder === undefined || canonicalFolderKey(row.cwd) === wantedFolder;
  });
  if (candidates.length === 0) return undefined;
  const processes = await readProcesses();
  if (!processes) return undefined;
  const alive = new Set<number>();
  const parents = new Set<number>();
  for (const process of processes) {
    alive.add(process.pid);
    parents.add(process.ppid);
  }
  return candidates.find((row) => alive.has(row.shellPid as number) && !parents.has(row.shellPid as number));
}

/** What a test may substitute for the production wiring of {@link registerTerminalCapabilities}. */
export interface TerminalCapabilityDeps {
  /** Time a worker's `hrv theme info -j` probe may take inside `terminal.write` (default 7 s, inside the call's 10 s execution budget). */
  probeTimeoutMs?: number;
  /** Staged-versus-running daemon bundle comparison reported by `terminal.list` (default: the spawner's). */
  daemonStatus?: () => DaemonVersionStatus;
  /** Build identity of the installed run-state hook that `terminal.list` compares each run file against (default: the installer manifest's). */
  installedHookSha256?: () => string | undefined;
  /** Installed OMP hooks that drifted from their install record or source, listed by `terminal.list` for a Leader (default: read from the installer manifest). */
  installedHooksStale?: () => StaleHook[];
  /** How long `terminal.write` waits to see an idle OMP start a run after a Leader's prompt (default 5 s; a call may pass its own, up to 7 s; always cut to the call budget). */
  deliveryWaitMs?: number;
  /** Live panes one agent tab may hold (default {@link MAX_AGENT_PANES_PER_TAB}). */
  maxAgentPanes?: number;
  /** The `(pid, ppid)` table `terminal.create` reads to tell an idle pane from a busy one (default: Toolhelp32 in-process on Windows, `/proc` or `ps` on POSIX, shared within 1.5 s). */
  readProcesses?: () => Promise<readonly ProcessPidPair[] | null>;
  /** Free physical memory a mint is checked against (default `os.freemem()`). */
  freeMemoryBytes?: () => number;
  /** Clock of the Leader mint burst window (default `Date.now`). */
  now?: () => number;
  /** Full machine pressure probe override (default: shared `probeMachinePressure`). */
  probePressure?: (opts: MachinePressureProbeOptions) => Promise<MachinePressureVerdict>;
  /** Durable FIFO spawn queue override (default: lazy process-wide `getSharedSpawnQueue()`). */
  spawnQueue?: ISpawnQueue;
  /** Optional executor override for queued `leader-dispatch` tickets (default: invoke `scripts/leader/leader-job.mjs dispatch`). */
  executeQueuedLeaderDispatch?: (ticket: SpawnTicket) => Promise<Record<string, unknown>>;
}

function resolveLeaderJobScript(): string | null {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'scripts', 'leader', 'leader-job.mjs');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const DEFAULT_LEADER_MAX_LIVE_WORKERS = 8;

function resolveLeaderMaxLiveWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.LEADER_MAX_LIVE_WORKERS);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 32) return raw;
  return DEFAULT_LEADER_MAX_LIVE_WORKERS;
}

/**
 * Refuse a queued spawn for an autonomy pilot job before any pane exists. A pilot is dispatched only by a
 * live, verified Leader through `assess` then `dispatch`, and a ticket can outlive both the process and the
 * checks that queued it, so each executor re-reads the job itself instead of trusting the ticket. Same rule
 * and messages as `assertQueueable` in `scripts/lib/spawn-queue.cjs`, which the queue applies at enqueue
 * and drain: a `.pilot` entry or an `autonomy` field other than `{ mode: 'observe' }` refuses, a folder
 * without `job.json` is an event-only folder and passes, and the ticket and its payload name one folder.
 * Stricter where that rule would guess: a job path that is not a string, a marker that cannot be checked
 * and a job file that is not an object all refuse. A plain throw fails the ticket; it is never requeued.
 */
export function assertQueuedJobDispatchable(ticket: Pick<SpawnTicket, 'jobDir' | 'payload'>): void {
  const dirs = new Set<string>();
  for (const value of [ticket.jobDir, ticket.payload?.jobDir]) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') throw new Error('Unreadable job in spawn queue');
    const dir = path.resolve(value);
    if (dirs.has(dir)) continue;
    dirs.add(dir);
    let marked = true;
    try {
      fs.lstatSync(path.join(dir, '.pilot'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unreadable job in spawn queue');
      marked = false;
    }
    if (marked) throw new Error('Cannot queue a pilot job');
    let job: unknown;
    try {
      job = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error('Unreadable job in spawn queue');
    }
    if (typeof job !== 'object' || job === null || Array.isArray(job)) throw new Error('Unreadable job in spawn queue');
    if (Object.hasOwn(job, 'autonomy')) {
      const autonomy: unknown = Reflect.get(job, 'autonomy');
      const mode = typeof autonomy === 'object' && autonomy !== null ? Reflect.get(autonomy, 'mode') : undefined;
      if (mode !== 'observe') throw new Error('Cannot queue a pilot job or an unrecognized autonomy mode');
    }
  }
  if (dirs.size > 1) throw new Error('Conflicting spawn queue job paths');
}

function buildLeaderDispatchCliArgs(payload: Record<string, unknown>): string[] {
  const args: string[] = [];
  const add = (flag: string, value: unknown): void => {
    if (value === undefined || value === null || value === false || value === '') return;
    if (value === true) {
      args.push(`--${flag}`);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && String(item).length > 0) {
          args.push(`--${flag}`, String(item));
        }
      }
      return;
    }
    args.push(`--${flag}`, String(value));
  };
  add('job', payload.jobDir);
  add('worker', payload.worker);
  add('prompt', payload.promptPath);
  add('kind', payload.kind);
  add('cli', payload.explicitCli);
  add('mode', payload.explicitMode);
  add('cwd', payload.cwd);
  add('tier', payload.tier);
  add('model', payload.model);
  add('effort', payload.effort);
  add('brief', payload.brief);
  add('reason', payload.reason);
  add('resume', payload.resume === true);
  add('allow-busy', payload.allowBusy === true);
  add('allow-busy-host', payload.allowBusyHost === true);
  add('allow-low-memory', payload.allowLowMemory === true);
  add('allow-low-disk', payload.allowLowDisk === true);
  add('allow-no-owner', payload.allowNoOwner === true);
  add('allow-agent-pane', payload.allowAgentPane === true);
  add('no-send', payload.noSend === true);
  add('allow-extra-round', payload.allowExtraRound === true);
  add('ignore-deps', payload.ignoreDeps === true);
  add('skip-token-probe', payload.skipTokenProbe === true);
  add('relogin', payload.relogin === true);
  add('owner-quote', payload.ownerQuote);
  add('admin-theme-write', payload.adminThemeWrite === true);
  add('admin-preflight', payload.adminPreflight);
  add('preflight-max-age-min', payload.preflightMaxAgeMin);
  add('allow-ide-suffix-model', payload.allowIdeSuffixModel === true);
  add('files', payload.files);
  add('no-snapshot', payload.noSnapshot === true);
  add('snapshot-max-mb', payload.snapshotMaxMb);
  add('cap', payload.caps);
  add('forbid', payload.forbid);
  return args;
}

/**
 * The probe may use at most this much of `terminal.write`'s execution budget (15 s policy minus the 5 s
 * cancellation ack), so a slow `hrv` is answered with a refusal before the platform aborts the call.
 */
const WORKER_PROBE_TIMEOUT_MS = 7_000;

export function registerTerminalCapabilities(
  catalogue: CapabilityCatalogue,
  terminal: TerminalManager,
  ownership?: TerminalOwnershipPort,
  deps: TerminalCapabilityDeps = {}
): void {
  const workerProbeTimeoutMs = deps.probeTimeoutMs ?? WORKER_PROBE_TIMEOUT_MS;
  const workerInputGate = new WorkerTerminalInputGate({ probeTimeoutMs: workerProbeTimeoutMs });
  const daemonStatus = deps.daemonStatus ?? daemonVersionStatus;
  const maxAgentPanes = deps.maxAgentPanes ?? MAX_AGENT_PANES_PER_TAB;
  const readProcesses = deps.readProcesses ?? (() => snapshotProcessPidsCached(IDLE_PROBE_MAX_AGE_MS, IDLE_PROBE_TIMEOUT_MS));
  // Pane id -> epoch ms before which it is not handed out as an idle pane (see the PANE_CLAIM_* constants).
  const claimedUntil = new Map<string, number>();
  const leaderMintPacing: LeaderMintPacing = {
    burst: LEADER_MINT_BURST,
    windowMs: LEADER_MINT_WINDOW_MS,
    minFreeBytes: LEADER_MINT_MIN_FREE_BYTES,
    now: deps.now ?? Date.now,
    freeMemoryBytes: deps.freeMemoryBytes ?? os.freemem,
    mintTimes: [],
  };
  const runPressureProbe = (opts: MachinePressureProbeOptions): Promise<MachinePressureVerdict> => {
    if (deps.probePressure) return deps.probePressure(opts);
    if (deps.freeMemoryBytes) {
      return probeMachinePressure({
        ...opts,
        freemem: deps.freeMemoryBytes,
        skipCpu: true,
        skipLag: true,
        readCommit: () => null,
        countLiveWorkers: () => 0,
        now: deps.now ?? Date.now,
      });
    }
    return probeMachinePressure({
      ...opts,
      countLiveWorkers: () =>
        terminal.listSessions(true).filter((r) => r.state !== 'exited' && r.state !== 'closed' && r.state !== 'sleeping').length,
      now: deps.now ?? Date.now,
    });
  };
  const normalizeFolderKey = (dir: string | undefined): string => {
    if (!dir) return '';
    const resolved = path.resolve(dir).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const normalizeNameKey = (name: string | undefined): string =>
    typeof name === 'string' ? name.trim().toLowerCase() : '';
  // Tracks panes newly minted/assigned by queued leader-dispatch in this process so a
  // second queued ticket with the same workerTitle + cwd cannot mistakenly reuse them.
  const queuedDispatchPaneOwner = new Map<string, { ticketId: string; jobDirKey: string; assignedAt: number }>();
  const collectActiveJobPanes = (
    targetJobDir?: string,
    opts: { requireTargetJobReadable?: boolean } = {}
  ): { ok: boolean; allPanes: Set<string>; panesByJobDir: Map<string, Set<string>> } => {
    const allPanes = new Set<string>();
    const panesByJobDir = new Map<string, Set<string>>();
    const roots = new Map<string, string>();
    const addRoot = (dir: string | undefined): void => {
      if (!dir || !dir.trim()) return;
      const key = normalizeFolderKey(dir);
      if (key && !roots.has(key)) roots.set(key, path.resolve(dir));
    };
    const resolvedTargetDir = typeof targetJobDir === 'string' && targetJobDir.trim() ? path.resolve(targetJobDir) : '';
    if (resolvedTargetDir) addRoot(path.dirname(resolvedTargetDir));
    try {
      addRoot(leaderJobsRoot(process.env));
    } catch {}
    const recordJobFile = (jobDirPath: string): boolean => {
      const jobFile = path.join(jobDirPath, 'job.json');
      try {
        const parsed = JSON.parse(fs.readFileSync(jobFile, 'utf8')) as {
          state?: unknown;
          rounds?: Array<{ deadAt?: unknown; worker?: { terminal?: unknown } }>;
        };
        if (!parsed || typeof parsed !== 'object') return false;
        if (parsed.state === 'closed') return true;
        const rounds = Array.isArray(parsed.rounds) ? parsed.rounds : [];
        const dirKey = normalizeFolderKey(jobDirPath);
        for (const r of rounds) {
          if (!r || typeof r !== 'object' || r.deadAt) continue;
          const termId = typeof r.worker?.terminal === 'string' ? r.worker.terminal.trim() : '';
          if (!termId) continue;
          allPanes.add(termId);
          let set = panesByJobDir.get(dirKey);
          if (!set) {
            set = new Set<string>();
            panesByJobDir.set(dirKey, set);
          }
          set.add(termId);
        }
        return true;
      } catch {
        return false;
      }
    };
    let targetReadable = true;
    if (resolvedTargetDir) {
      targetReadable = recordJobFile(resolvedTargetDir);
    }
    for (const root of roots.values()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirPath = path.join(root, entry.name);
        if (resolvedTargetDir && normalizeFolderKey(dirPath) === normalizeFolderKey(resolvedTargetDir)) continue;
        recordJobFile(dirPath);
      }
    }
    return {
      ok: opts.requireTargetJobReadable ? targetReadable : true,
      allPanes,
      panesByJobDir,
    };
  };
  const hasLiveAgentRun = (sessionId: string): boolean => {
    const omp = leaderRunSnapshot(sessionId);
    if (omp && omp.state !== 'ended' && omp.stale !== true) return true;
    const agy = leaderAgyRunSnapshot(sessionId);
    if (agy && agy.state !== 'ended' && agy.stale !== true) return true;
    return false;
  };
  const hasAnyAgentRunFile = (sessionId: string): boolean =>
    leaderRunSnapshot(sessionId) !== undefined || leaderAgyRunSnapshot(sessionId) !== undefined;
  const isCandidatePaneReusableForTicket = async (
    row: SessionSummary,
    ticket: SpawnTicket,
    homeId: string,
    nameKey: string,
    cwdKey: string,
    currentJobDirKey: string,
    activeJobs: { allPanes: Set<string>; panesByJobDir: Map<string, Set<string>> },
    registry: LeaderRegistry,
    getProcesses: () => Promise<readonly ProcessPidPair[] | null>
  ): Promise<boolean> => {
    if (!row?.id || row.state !== 'running' || row.altScreen) return false;
    const worker = registry.workerOf(row.id);
    if (!worker || worker.leaderId !== homeId) return false;
    const assignedAt = typeof worker.assignedAt === 'number' ? worker.assignedAt : 0;
    if (assignedAt < ticket.createdAt) return false;
    const rowName = normalizeNameKey(typeof row.name === 'string' ? row.name : worker.title);
    if (rowName !== nameKey || normalizeFolderKey(row.cwd) !== cwdKey) return false;
    const now = (deps.now ?? Date.now)();
    const until = claimedUntil.get(row.id);
    if (until !== undefined && until > now) return false;
    const owner = queuedDispatchPaneOwner.get(row.id);
    if (owner) {
      const sameTicket = owner.ticketId === ticket.ticketId;
      const sameJob = Boolean(currentJobDirKey) && owner.jobDirKey === currentJobDirKey;
      if (!sameTicket && !sameJob) return false;
    }
    // Never reuse a pane referenced by any active job (including a different job or an already-dispatched round).
    if (activeJobs.allPanes.has(row.id)) return false;
    if (hasLiveAgentRun(row.id)) return false;
    if (typeof row.shellPid === 'number') {
      const processes = await getProcesses();
      if (!processes) return false;
      const hasChild = processes.some((p) => p.ppid === row.shellPid);
      if (hasChild) return false;
    }
    return true;
  };
  const tryCloseLeakedDispatchPane = async (opts: {
    resolvedWorker: string;
    homeId: string;
    createdAssignedAt: number | undefined;
    ticket: SpawnTicket;
    timedOutOrKilled: boolean;
    registry: LeaderRegistry;
  }): Promise<{ closed: boolean; reason: string }> => {
    const { resolvedWorker, homeId, createdAssignedAt, ticket, timedOutOrKilled, registry } = opts;
    if (timedOutOrKilled) {
      return { closed: false, reason: 'dispatch timed out or killed (ambiguous)' };
    }
    if (registry.isLeader(resolvedWorker)) {
      return { closed: false, reason: 'pane is marked Leader' };
    }
    const workerRec = registry.workerOf(resolvedWorker);
    if (!workerRec || workerRec.leaderId !== homeId) {
      return { closed: false, reason: 'worker registry ownership missing or changed' };
    }
    if (createdAssignedAt === undefined || workerRec.assignedAt !== createdAssignedAt) {
      return { closed: false, reason: 'worker assignment timestamp changed (ambiguous)' };
    }
    const owner = queuedDispatchPaneOwner.get(resolvedWorker);
    if (!owner || owner.ticketId !== ticket.ticketId) {
      return { closed: false, reason: 'pane owner does not match failed ticket' };
    }
    const row = terminal.listSessions(true).find((r) => r.id === resolvedWorker);
    if (!row || row.state === 'exited' || row.state === 'closed') {
      queuedDispatchPaneOwner.delete(resolvedWorker);
      return { closed: true, reason: 'already closed' };
    }
    if (row.state !== 'running') {
      return { closed: false, reason: `pane state is ${row.state} (ambiguous)` };
    }
    if (row.altScreen) {
      return { closed: false, reason: 'pane is in altScreen' };
    }
    if (hasAnyAgentRunFile(resolvedWorker)) {
      return { closed: false, reason: 'agent run state already present' };
    }
    const activeJobs = collectActiveJobPanes(ticket.jobDir ?? undefined, {
      requireTargetJobReadable: Boolean(ticket.jobDir),
    });
    if (!activeJobs.ok) {
      return { closed: false, reason: 'job ledger unreadable (ambiguous)' };
    }
    if (activeJobs.allPanes.has(resolvedWorker)) {
      return { closed: false, reason: 'pane is already referenced by an active job' };
    }
    if (typeof row.shellPid === 'number') {
      const processes = await readProcesses();
      if (!processes) {
        return { closed: false, reason: 'process table unreadable (ambiguous)' };
      }
      if (processes.some((p) => p.ppid === row.shellPid)) {
        return { closed: false, reason: 'pane has a running child process' };
      }
    }
    const minted = registry.mintedOf(resolvedWorker);
    const isSplit = typeof probeTerminalLifecycle(terminal, resolvedWorker)?.splitOf === 'string';
    const closed = await closeUnrecordedTerminal(() =>
      isSplit ? terminal.closeSplitSession(resolvedWorker) : terminal.closeSession(resolvedWorker)
    );
    if (!closed) {
      return { closed: false, reason: 'terminal close returned false' };
    }
    registry.forget(resolvedWorker);
    workerInputGate.forget(resolvedWorker);
    queuedDispatchPaneOwner.delete(resolvedWorker);
    if (minted) {
      await removeMintedProjectOf(registry, minted, homeId).catch(() => {});
    }
    return { closed: true, reason: 'verified idle and owned by failed ticket' };
  };
  const findPendingNamedLeaderTicket = (q: ISpawnQueue, leaderId: string, name: string, cwd: string): SpawnTicket | undefined => {
    const nameKey = normalizeNameKey(name);
    if (!nameKey) return undefined;
    const cwdKey = normalizeFolderKey(cwd);
    const snap = q.list();
    return [...snap.spawning, ...snap.pending].find(
      (t) =>
        t.source === 'terminal.create' &&
        t.leaderId === leaderId &&
        t.payload?.mode === 'leader-worker' &&
        normalizeNameKey(typeof t.payload?.name === 'string' ? t.payload.name : '') === nameKey &&
        normalizeFolderKey(typeof t.payload?.cwd === 'string' ? t.payload.cwd : '') === cwdKey
    );
  };
  const formatDeduplicatedTicket = (existing: SpawnTicket): TerminalCreateQueuedResult => ({
    queued: true,
    deduplicated: true,
    ticketId: existing.ticketId,
    position: existing.position ?? 1,
    reasons: existing.reasons,
    expiresAt: existing.expiresAt,
    createdAt: existing.createdAt,
    workerKind: existing.kind,
    ...(existing.estimatedMb !== undefined ? { estimatedMb: existing.estimatedMb } : {}),
    probe: existing.lastProbe ?? null,
    message: `Spawn already queued for "${existing.label ?? existing.ticketId}" (ticket ${existing.ticketId}, status ${existing.status}): reuse this ticket instead of minting a duplicate pane; inspect via terminal.list or cancel with terminal.close { sessionId: "${existing.ticketId}" }.`,
  });
  let boundQueue: ISpawnQueue | null = null;
  const executeQueuedTerminalCreate = async (ticket: SpawnTicket): Promise<Record<string, unknown>> => {
    assertQueuedJobDispatchable(ticket);
    const payload = ticket.payload ?? {};
    const mode = typeof payload.mode === 'string' ? payload.mode : 'leader-worker';
    if (mode === 'leader-worker') {
      const burst = checkLeaderBurstWindow(leaderMintPacing);
      if (!burst.ok) return { requeue: true, reasons: [burst.reason] };
      const homeId = String(payload.homeId ?? ticket.leaderId ?? '');
      const cwd = String(payload.cwd ?? '');
      const name = typeof payload.name === 'string' ? payload.name : '';
      const nameKey = normalizeNameKey(name);
      if (nameKey) {
        const cwdKey = normalizeFolderKey(cwd);
        const registry = LeaderRegistry.getInstance();
        const activeJobs = collectActiveJobPanes(ticket.jobDir ?? undefined);
        let cachedProcesses: Promise<readonly ProcessPidPair[] | null> | null = null;
        const getProcesses = () => (cachedProcesses ??= readProcesses());
        const currentJobDirKey = normalizeFolderKey(ticket.jobDir ?? undefined);
        let existingRow: SessionSummary | undefined;
        for (const row of terminal.listSessions(true)) {
          if (await isCandidatePaneReusableForTicket(row, ticket, homeId, nameKey, cwdKey, currentJobDirKey, activeJobs, registry, getProcesses)) {
            existingRow = row;
            break;
          }
        }
        if (existingRow) {
          return {
            sessionId: existingRow.id,
            cwd: existingRow.cwd ?? cwd,
            workerOf: homeId,
            deduplicated: true,
            ...(existingRow.ownerKey ? { ownerKey: existingRow.ownerKey } : {}),
            ...(existingRow.capsuleId ? { capsuleId: existingRow.capsuleId } : {}),
          };
        }
      }
      return await executeLeaderWorkerPlacement(terminal, homeId, cwd, name, leaderMintPacing);
    }
    if (mode === 'agent-split') {
      const homeId = String(payload.homeId ?? '');
      const tabId = String(payload.tabId ?? '');
      const agentOwnerKey = String(payload.agentOwnerKey ?? agentTerminalOwnerKey(tabId || undefined));
      const homeRow = homeId ? terminal.listSessions(true).find((row) => row.id === homeId) : undefined;
      const homeLive = Boolean(homeRow && homeRow.state !== 'exited' && homeRow.state !== 'closed');
      if (ownership && (!tabId || !ownership.tabAffiliation(tabId).live) && !homeLive) {
        throw new Error(`Target tab "${tabId}" and home terminal "${homeId}" are no longer live`);
      }
      const ownKeys = new Set<string>([agentOwnerKey]);
      if (homeId) ownKeys.add(agentTerminalOwnerKey(`home:${homeId}`));
      if (tabId) ownKeys.add(agentTerminalOwnerKey(tabId));
      const liveHeld = terminal.listSessions(true).filter(
        (row) =>
          matchesOwnOwnerKey(row.ownerKey, ownKeys) &&
          row.state !== 'exited' &&
          row.state !== 'closed' &&
          row.state !== 'sleeping' &&
          (!ownership || ownership.isHomeSplit(homeId, row.id))
      );
      if (liveHeld.length >= maxAgentPanes) {
        return { requeue: true, reasons: [`tab still holds ${liveHeld.length}/${maxAgentPanes} live panes`] };
      }
      const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
      const initialCols = typeof payload.initialCols === 'number' ? payload.initialCols : undefined;
      const initialRows = typeof payload.initialRows === 'number' ? payload.initialRows : undefined;
      const id = await terminal.createSplitSession(homeId, cwd, initialCols, initialRows, { ownerKey: agentOwnerKey });
      if (typeof id !== 'string' || !id) {
        throw new Error(`No session id was issued for split under "${homeId}"`);
      }
      claimedUntil.set(id, Date.now() + PANE_CLAIM_AFTER_CREATE_MS);
      const registry = LeaderRegistry.getInstance();
      if (registry.workerOf(homeId)) {
        registry.forget(id);
        clearRunFilesOf(id);
        if (!registry.inheritWorker(id, homeId)) {
          await closeUnrecordedTerminal(() => terminal.closeSplitSession(id));
          throw new Error(`Split "${id}" could not be recorded in Leader registry`);
        }
      }
      return { sessionId: id, ownerBound: true };
    }
    const parentId = typeof payload.parentId === 'string' ? payload.parentId : undefined;
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
    const capsuleId = typeof payload.capsuleId === 'string' ? payload.capsuleId : undefined;
    const initialCols = typeof payload.initialCols === 'number' ? payload.initialCols : undefined;
    const initialRows = typeof payload.initialRows === 'number' ? payload.initialRows : undefined;
    const id = parentId
      ? await terminal.createSplitSession(parentId, cwd, initialCols, initialRows)
      : await terminal.createSession(cwd, capsuleId, agentTerminalOwnerKey(undefined));
    if (typeof id !== 'string' || !id) {
      throw new Error(parentId ? `No session id issued for parent "${parentId}"` : 'No session id issued');
    }
    return { sessionId: id };
  };
  const executeQueuedLeaderDispatch = async (ticket: SpawnTicket): Promise<Record<string, unknown>> => {
    assertQueuedJobDispatchable(ticket);
    if (deps.executeQueuedLeaderDispatch) {
      return await deps.executeQueuedLeaderDispatch(ticket);
    }
    const payload = ticket.payload ?? {};
    if (ticket.kind === 'headless' || payload.headless) {
      throw new Error('headless workers were removed; dispatch without --headless');
    }
    let resolvedWorker =
      typeof payload.worker === 'string' && payload.worker.trim() ? payload.worker.trim() : '';
    let workerCreated = false;
    let createdAssignedAt: number | undefined;
    const homeId = String(ticket.leaderId ?? payload.leaderId ?? '').trim();
    const currentJobDirKey = normalizeFolderKey(
      typeof ticket.jobDir === 'string' && ticket.jobDir.trim()
        ? ticket.jobDir
        : typeof payload.jobDir === 'string'
          ? payload.jobDir
          : undefined
    );
    const registry = LeaderRegistry.getInstance();
    if (!resolvedWorker && payload.autoCreateWorker === true) {
      const cwd = String(payload.cwd ?? '').trim();
      if (!homeId) {
        throw new Error('queued auto-create-worker leader-dispatch missing leaderId');
      }
      if (!cwd) {
        throw new Error('queued auto-create-worker leader-dispatch missing cwd');
      }
      const name =
        typeof payload.workerTitle === 'string' && payload.workerTitle.trim()
          ? payload.workerTitle.trim()
          : typeof ticket.jobName === 'string' && ticket.jobName.trim()
            ? ticket.jobName.trim()
            : path.basename(cwd);
      const nameKey = normalizeNameKey(name);
      const cwdKey = normalizeFolderKey(cwd);
      let existingRow: SessionSummary | undefined;
      if (nameKey) {
        const activeJobs = collectActiveJobPanes(ticket.jobDir ?? (typeof payload.jobDir === 'string' ? payload.jobDir : undefined));
        let cachedProcesses: Promise<readonly ProcessPidPair[] | null> | null = null;
        const getProcesses = () => (cachedProcesses ??= readProcesses());
        for (const row of terminal.listSessions(true)) {
          if (await isCandidatePaneReusableForTicket(row, ticket, homeId, nameKey, cwdKey, currentJobDirKey, activeJobs, registry, getProcesses)) {
            existingRow = row;
            break;
          }
        }
      }
      if (existingRow) {
        resolvedWorker = existingRow.id;
      } else {
        if (payload.allowBusyHost !== true) {
          const maxLiveWorkers = resolveLeaderMaxLiveWorkers(process.env);
          const liveWorkerCount = terminal.listSessions(true).filter((row) => {
            if (!row?.id || row.state === 'exited' || row.state === 'closed' || row.state === 'sleeping') return false;
            const worker = registry.workerOf(row.id);
            return Boolean(worker && worker.leaderId === homeId);
          }).length;
          if (liveWorkerCount >= maxLiveWorkers) {
            return {
              requeue: true,
              reasons: [`CAPACITY: ${liveWorkerCount} live workers for ${homeId} >= LEADER_MAX_LIVE_WORKERS (${maxLiveWorkers})`],
            };
          }
        }
        const burst = checkLeaderBurstWindow(leaderMintPacing);
        if (!burst.ok) {
          return { requeue: true, reasons: [burst.reason] };
        }
        try {
          const placed = await executeLeaderWorkerPlacement(terminal, homeId, cwd, name, leaderMintPacing);
          resolvedWorker = placed.sessionId;
          workerCreated = true;
          createdAssignedAt = registry.workerOf(resolvedWorker)?.assignedAt;
          queuedDispatchPaneOwner.set(resolvedWorker, {
            ticketId: ticket.ticketId,
            jobDirKey: currentJobDirKey,
            assignedAt: createdAssignedAt ?? (deps.now ?? Date.now)(),
          });
        } catch (err) {
          if (
            err instanceof CapabilityError &&
            (err.code === 'TERMINAL_LIMIT' || err.details?.canQueue === true || err.details?.reason === 'MINT_BURST')
          ) {
            return { requeue: true, reasons: [err.message] };
          }
          throw err;
        }
      }
    }
    if (!resolvedWorker) {
      throw new Error('queued leader-dispatch failed: missing required --worker');
    }
    const scriptPath = resolveLeaderJobScript();
    if (!scriptPath) {
      let paneNote = '';
      if (workerCreated) {
        const cleanup = await tryCloseLeakedDispatchPane({
          resolvedWorker,
          homeId,
          createdAssignedAt,
          ticket,
          timedOutOrKilled: false,
          registry,
        });
        paneNote = cleanup.closed
          ? ` (pane ${resolvedWorker} closed)`
          : ` (pane ${resolvedWorker} kept open: ${cleanup.reason})`;
      }
      throw new Error(`scripts/leader/leader-job.mjs not found for queued leader-dispatch execution${paneNote}`);
    }
    const effectivePayload: Record<string, unknown> = { ...payload, worker: resolvedWorker };
    const args = ['dispatch', ...buildLeaderDispatchCliArgs(effectivePayload)];
    const queueDataRoot = boundQueue ? path.resolve(boundQueue.queueDir, '..', '..') : undefined;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      LEADER_SKIP_LOAD_GATE_FOR_TICKET: ticket.ticketId,
      ...(workerCreated ? { LEADER_NEWLY_CREATED_PANE: '1' } : {}),
      ...(workerCreated && payload.noSend !== true ? { LEADER_REQUIRE_SENT: '1' } : {}),
      ...(queueDataRoot ? { ANTIFAN_DATA_ROOT: queueDataRoot } : {}),
      ...(ticket.leaderId ? { ANTIFAN_TERMINAL_SESSION_ID: ticket.leaderId } : {}),
    };
    const execRes = await new Promise<{
      ok: boolean;
      parsed: Record<string, unknown> | null;
      detail: string;
      timedOutOrKilled: boolean;
    }>((resolve) => {
      cp.execFile(
        process.execPath,
        [scriptPath, ...args],
        { env: childEnv, windowsHide: true, timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const lines = String(stdout ?? '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.startsWith('{'));
          let parsed: Record<string, unknown> | null = null;
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              parsed = JSON.parse(lines[i]!) as Record<string, unknown>;
              break;
            } catch {}
          }
          if (err || parsed?.ok === false) {
            const execErr = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
            const timedOutOrKilled = Boolean(
              execErr && (execErr.killed === true || execErr.code === 'ETIMEDOUT' || Boolean(execErr.signal))
            );
            const detail =
              (typeof parsed?.error === 'string' && parsed.error) ||
              String(stderr ?? '').trim().slice(0, 300) ||
              (err ? err.message : 'dispatch reported ok:false');
            resolve({ ok: false, parsed, detail, timedOutOrKilled });
            return;
          }
          resolve({
            ok: true,
            parsed: parsed ?? { ok: true, job: ticket.jobName ?? null, jobDir: ticket.jobDir ?? null },
            detail: '',
            timedOutOrKilled: false,
          });
        },
      );
    });
    if (!execRes.ok) {
      let paneNote = '';
      if (workerCreated) {
        const cleanup = await tryCloseLeakedDispatchPane({
          resolvedWorker,
          homeId,
          createdAssignedAt,
          ticket,
          timedOutOrKilled: execRes.timedOutOrKilled,
          registry,
        });
        paneNote = cleanup.closed
          ? ` (pane ${resolvedWorker} closed)`
          : ` (pane ${resolvedWorker} kept open: ${cleanup.reason})`;
      }
      throw new Error(`queued leader-dispatch failed${paneNote}: ${execRes.detail}`);
    }
    const dispatchOutcome = execRes.parsed ?? { ok: true, job: ticket.jobName ?? null, jobDir: ticket.jobDir ?? null };
    if (dispatchOutcome.queued === true) {
      const reasons = Array.isArray(dispatchOutcome.reasons) && dispatchOutcome.reasons.length
        ? dispatchOutcome.reasons.map(String)
        : ['queued dispatch re-queued under pressure/capacity'];
      return { requeue: true, reasons };
    }
    return {
      ...dispatchOutcome,
      worker: resolvedWorker,
      ...(workerCreated ? { workerCreated: true } : {}),
    };
  };
  const resolveSpawnQueue = (): ISpawnQueue => {
    if (boundQueue) return boundQueue;
    const q = deps.spawnQueue ?? getSharedSpawnQueue({ probe: runPressureProbe, now: deps.now });
    q.registerExecutor('terminal.create', executeQueuedTerminalCreate);
    q.registerExecutor('leader-dispatch', executeQueuedLeaderDispatch);
    boundQueue = q;
    return q;
  };
  if (deps.spawnQueue) {
    resolveSpawnQueue();
  }
  catalogue.register<{ sessionId: string; input?: string; message?: string; key?: string; keys?: string[]; force?: boolean; shell?: boolean; deliveryWaitMs?: number; waitIdleMs?: number; purpose?: string }, TerminalWriteResult>({
    name: 'terminal.write',
    description:
      'Write raw input text to one of your terminal split panes (the panes under the terminal you run in; never the terminal you run in itself). Writing to a SLEEPING pane wakes it (a fresh shell in the same cwd) and then delivers the input; the result reports woke=true. The result also carries writtenAt (epoch ms taken just before the write) and, when the terminal has an OMP run file, its run state from before the write: pass writtenAt to terminal.wait run-idle as afterEventAt to wait for the answer to THIS input. written:false means no live shell was confirmed to take the input (a dead terminal, a failed wake or a failed daemon call; a daemon call that timed out may still have delivered it): check the terminal with terminal.list before writing again, or re-create it. A Leader terminal (marked by the user) may write to any live terminal of any project except its own: a terminal whose OMP run is `running` is refused with TERMINAL_BUSY unless force:true (or pass waitIdleMs up to 30000 to wait for run-idle before writing; default 0 fails immediately). A terminal whose OMP has ended (it exited, crashed or stopped heartbeating) is refused with OMP_NOT_RUNNING, because the input would go to the shell and nothing would answer it: start a new OMP with an input that begins with `omp `, recycle the worker (terminal.close, terminal.create, a continuation prompt), or pass shell:true to type into the shell on purpose. After a prompt (input ending in Enter) typed into an idle OMP the result carries delivery: `started` (a run began: runSeq grew or the state left idle) or `pending` (alive but still idle after deliveryWaitMs, default 5000, maximum 7000, shortened to the call budget; 0 skips the check) or `not_running` (its OMP ended: the line went to the shell): pending is NOT a failure, a worker often needs 15 to 55 s to finish its old turn and start the run, so check `worker-status --since <writtenAt> --min-run-seq <pre-write runSeq + 1>` and treat the prompt as not received only after 90 s without a new run; not_running means recycle the worker. A Leader sends Enter, Esc, Ctrl-C, Tab and the arrow keys with `key` or `keys` instead of `input` (whitespace-only input is refused as no usable value), and a one-line chat message to a worker\'s OMP with `message` instead of `input` (live OMP run only, not while it waits on an ask dialog; Enter added; no leading ! $ & > or /; a line that starts with a theme command is still judged as one); `keys` answers the ask dialog of a worker with the ask.questions[].answerKeys[option] list that worker-status / wait-workers print, and Esc, left and right sent into a terminal with a live OMP never count as shell-line editing for the theme gate, while up/down count as such (they recall an unjudged history line, so the next Enter or message there is refused until ctrl-c) unless the run is waiting_user (an ask dialog is open). A terminal a Leader drives (a worker) has the theme-CLI lines it types here checked like its bash tool: each completed line that names hrv/haravan/shopify theme is judged by the same rules (read actions pass; `hrv theme push [--only <files>] --nodelete` passes against the theme id the folder is bound to, live or copy alike, once `hrv theme info -j` there succeeds and reports that same id (no `--nodelete`: REFUSED_THEME_PUSH_NODELETE; a push without `--only` must add `--ignore config/settings_data.json`: REFUSED_THEME_PUSH_SETTINGS_DATA); `hrv theme dev` additionally needs a non-live theme; `--force`, `--prune`, another theme id, publish/delete and every Shopify/Sapo write are refused) and anything refused comes back as POLICY_DENIED with a REFUSED_THEME_* refusalCode: report NEEDS_INPUT to your Leader with the exact command instead of retrying. A worker may type only plain text, Enter, Backspace, Tab, Esc and Ctrl-C: any other control key, a line that ends in a continuation (a trailing backtick, backslash, caret, pipe, ampersand or comma, or an open quote or bracket) and a line that cannot be read back (after Esc or Tab, or over 8 KiB) are refused too, so write a multi-line script to a file instead',
    risk: 'write',
    policy: {
      effect: 'interactive-effect',
      risk: 'write',
      requiresBrowserTarget: false,
      schedulerLane: 'unbounded',
      duplicateMode: 'reject-concurrent',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'write',
      timeoutMs: TERMINAL_WRITE_WAIT_IDLE_MAX_MS + TERMINAL_WRITE_BASE_BUDGET_MS + TERMINAL_CANCELLATION_ACK_MS,
      retentionPolicy: 'run-durable',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: TERMINAL_CANCELLATION_ACK_MS,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target terminal session ID' },
        input: { type: 'string', description: 'Data/commands to write into PTY stdin (plain text; for Enter, Esc, Ctrl-C or the arrow keys a Leader passes key instead)' },
        message: { type: 'string', description: 'Leader only, instead of input: one line of chat for the agent CLI (OMP) running in the pane; Enter is added. Only for a pane with a live OMP run (else OMP_NOT_RUNNING; input is for a shell pane); long or multi-line instructions go in a file the message points to' },
        key: { type: 'string', enum: [...TERMINAL_WRITE_KEYS], description: 'Leader only, instead of input: one key sent as the terminal sends it (enter, esc, ctrl-c, tab, up, down, left, right). Use it to close an OMP ask dialog (esc) or submit a prompt already sitting in the input box (enter)' },
        keys: { type: 'array', items: { type: 'string', enum: [...TERMINAL_WRITE_KEYS] }, maxItems: TERMINAL_WRITE_KEYS_MAX, description: 'Leader only, instead of input: several keys in order, sent as one write (esc only as the last key: an Esc followed by another key in the same write reads as Alt+key). worker-status / wait-workers give the list that answers a worker\'s ask dialog as ask.questions[].answerKeys[option], e.g. ["down","down","enter"]' },
        force: { type: 'boolean', description: 'Leader only: write even while the target OMP run is running (the input lands inside the running prompt)' },
        shell: { type: 'boolean', description: 'Leader only: type into the terminal shell on purpose even though its OMP has ended (otherwise OMP_NOT_RUNNING; an input that begins with "omp " is always allowed)' },
        deliveryWaitMs: { type: 'number', description: `Leader only: how long to wait, after a prompt typed into an idle OMP, for a run to start (default ${TERMINAL_WRITE_DELIVERY_DEFAULT_MS}, maximum ${TERMINAL_WRITE_DELIVERY_MAX_MS}; 0 skips the check). The result then carries delivery "started", "pending" (not a failure) or "not_running"` },
        waitIdleMs: { type: 'number', description: `Leader only: wait up to ${TERMINAL_WRITE_WAIT_IDLE_MAX_MS}ms for a running OMP turn to reach run-idle before writing, instead of failing immediately with TERMINAL_BUSY (default 0: fail immediately)` },
        purpose: { type: 'string', enum: [TERMINAL_WRITE_LEADER_WAKE_PURPOSE], description: 'Leader self-wake only (leader-wake.mjs): allows a single-line [fleet] message to the Leader\'s own idle pane' },
      },
      required: ['sessionId'],
      oneOf: [{ required: ['input'] }, { required: ['message'] }, { required: ['key'] }, { required: ['keys'] }],
    },
    execute: async (
      rawParams: { sessionId: string; input?: string; message?: string; key?: string; keys?: string[]; force?: boolean; shell?: boolean; deliveryWaitMs?: number; waitIdleMs?: number; purpose?: string },
      context?: CapabilityRequestContext | AuthenticatedCapabilityContext
    ) => {
      const sessionId = resolveTerminalWriteSessionId(rawParams as Record<string, unknown>);
      const signal = (context && 'signal' in context ? context.signal : undefined) ?? (context && 'control' in context ? context.control?.signal : undefined);
      const scope = resolveTerminalCallerScope(ownership, context);
      if (rawParams.purpose !== undefined && rawParams.purpose !== TERMINAL_WRITE_LEADER_WAKE_PURPOSE) {
        throw new CapabilityError('INVALID_ARGUMENT', `Field "purpose" must be "${TERMINAL_WRITE_LEADER_WAKE_PURPOSE}", got ${JSON.stringify(rawParams.purpose)}.`, { invalidFields: ['purpose'] });
      }
      assertTerminalOwnership(scope, sessionId, rawParams);
      const isLeaderSelfWake = scope.bound && scope.leader && sessionId === scope.homeId && rawParams.purpose === TERMINAL_WRITE_LEADER_WAKE_PURPOSE;
      const isMessage = rawParams.message !== undefined;
      if (rawParams.force !== undefined && typeof rawParams.force !== 'boolean') {
        throw new CapabilityError('INVALID_ARGUMENT', `Field "force" must be a boolean, got ${typeof rawParams.force}.`, { invalidFields: ['force'] });
      }
      if (rawParams.shell !== undefined && typeof rawParams.shell !== 'boolean') {
        throw new CapabilityError('INVALID_ARGUMENT', `Field "shell" must be a boolean, got ${typeof rawParams.shell}.`, { invalidFields: ['shell'] });
      }
      const params = { ...rawParams, sessionId, input: resolveWriteInput(rawParams as Record<string, unknown>, scope.bound && scope.leader) };
      if (params.deliveryWaitMs !== undefined && (typeof params.deliveryWaitMs !== 'number' || !Number.isFinite(params.deliveryWaitMs) || params.deliveryWaitMs < 0)) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `Field "deliveryWaitMs" must be a finite number of milliseconds, 0 or more (maximum ${TERMINAL_WRITE_DELIVERY_MAX_MS}).`,
          { invalidFields: ['deliveryWaitMs'] }
        );
      }
      if (params.waitIdleMs !== undefined && (typeof params.waitIdleMs !== 'number' || !Number.isFinite(params.waitIdleMs) || params.waitIdleMs < 0)) {
        throw new CapabilityError(
          'INVALID_ARGUMENT',
          `Field "waitIdleMs" must be a finite number of milliseconds, 0 or more (maximum ${TERMINAL_WRITE_WAIT_IDLE_MAX_MS}).`,
          { invalidFields: ['waitIdleMs'] }
        );
      }
      const deliveryWaitMs = Math.min(params.deliveryWaitMs ?? deps.deliveryWaitMs ?? TERMINAL_WRITE_DELIVERY_DEFAULT_MS, TERMINAL_WRITE_DELIVERY_MAX_MS);
      const waitIdleMs = params.waitIdleMs === undefined ? 0 : Math.min(params.waitIdleMs, TERMINAL_WRITE_WAIT_IDLE_MAX_MS);
      const abortedError = (): Error =>
        Object.assign(new Error('terminal.write was aborted before the input was written; nothing was typed'), { code: 'ABORTED', name: 'AbortError' });
      let waitedIdleMs: number | undefined;
      if (scope.bound && scope.leader && params.force !== true) {
        const initialRun = leaderRunSnapshot(params.sessionId);
        if (initialRun?.state === 'running') {
          if (waitIdleMs <= 0) {
            assertLeaderTargetNotBusy(params.sessionId);
          } else {
            const waitStartedAt = Date.now();
            try {
              await waitForRunSettled(params.sessionId, {
                timeoutMs: waitIdleMs,
                signal,
                pollMs: TERMINAL_WRITE_WAIT_IDLE_POLL_MS,
              });
            } catch (err) {
              if (err instanceof CapabilityError && err.code === 'WAIT_ABORTED') throw abortedError();
              if (err instanceof CapabilityError && err.code === 'WAIT_TIMEOUT') {
                const latestRun = leaderRunSnapshot(params.sessionId) ?? initialRun;
                const elapsed = Date.now() - waitStartedAt;
                throw new CapabilityError(
                  'TERMINAL_BUSY',
                  `Terminal "${params.sessionId}" is still running an OMP turn (run ${latestRun.runSeq}) after waiting ${elapsed}ms (waitIdleMs=${waitIdleMs}); input typed now would land inside that prompt. ` +
                    `Wait with terminal.wait { "sessionId": "${params.sessionId}", "condition": "run-idle" } and write again, or pass force:true to write anyway`,
                  {
                    sessionId: params.sessionId,
                    run: latestRun,
                    waitIdleMs,
                    waitedIdleMs: elapsed,
                    recovery: 'terminal.wait condition run-idle, then terminal.write; force:true overrides',
                  }
                );
              }
              throw err;
            }
            if (signal?.aborted) throw abortedError();
            waitedIdleMs = Date.now() - waitStartedAt;
            assertTerminalOwnership(scope, params.sessionId);
            assertLeaderTargetNotBusy(params.sessionId);
          }
        }
      }
      if (scope.bound && scope.leader && !isMessage && params.shell !== true) assertLeaderTargetRunsOmp(terminal, params.sessionId, params.input);
      if (isMessage && !isLeaderSelfWake) assertMessageTargetLive(terminal, params.sessionId, params.force === true);
      if (isLeaderSelfWake) assertLeaderSelfWakeIdle(params.sessionId);
      const writePhaseStartedAt = Date.now();
      const registry = LeaderRegistry.getInstance();
      const deliver = async (): Promise<TerminalWriteResult> => {
        const before = probeTerminalLifecycle(terminal, params.sessionId);
        const wasSleeping = before !== undefined && before.disposed !== true && before.state === 'sleeping';
        // Writing IS the wake path. `writeTo` runs the manager's own wake transition
        // (shell spawn + `session-woken` emit + affinity-tombstone cleanup) and then
        // delivers the input to the fresh shell. No explicit wakeSession() call is made
        // here on purpose: a second wake would race that transition and could spawn two
        // shells for one keystroke.
        // The singleton may be the daemon proxy, whose writeTo resolves only once the daemon
        // has delivered the input (and completed any wake it triggered). Awaiting keeps the
        // probe honest: `after` — and therefore `woke` — describes the session after the
        // input landed, not mid-RPC while the wake is still in flight.
        const run = leaderRunSnapshot(params.sessionId);
        const writtenAt = Date.now();
        // The facade's result is read as `unknown`: only an explicit `false` means the input was not
        // delivered. An in-process manager that returns nothing, or a daemon that predates the field, is delivery.
        let delivered = (await terminal.writeTo(params.sessionId, params.input)) as unknown;
        let messageNote: string | undefined;
        if (isMessage && delivered !== false) {
          // The text is in the input box; Enter goes only to a pane whose agent is still alive. If it ended in between,
          // the text sits in a shell line: erase it the way a refused line is erased, and report nothing was sent.
          const agentStillAlive = liveAgentRun(params.sessionId) !== undefined || (isLeaderSelfWake && readAgyActivityState(params.sessionId) === 'idle');
          if (agentStillAlive) {
            delivered = (await terminal.writeTo(params.sessionId, '\r')) as unknown;
          } else {
            let cleared = true;
            try {
              cleared = ((await terminal.writeTo(params.sessionId, '\x03')) as unknown) !== false;
            } catch {
              cleared = false;
            }
            if (!cleared) workerInputGate.markTainted(params.sessionId);
            delivered = false;
            messageNote =
              `The agent in terminal "${params.sessionId}" ended before the message was submitted, so Enter was NOT sent and the message was not delivered` +
              (cleared ? '; the typed text was cleared.' : '; the typed text could not be cleared (Ctrl-C was not delivered), so the next input there is refused until it is.');
          }
        }
        // A Leader's first successful write claims the terminal as one of its workers, so the Worker board
        // shows it. A write that reached no shell claims nothing.
        let registryNote = '';
        if (delivered !== false && scope.bound && scope.leader && !isLeaderSelfWake && !registry.assignWorker(params.sessionId, scope.homeId)) {
          const owner = registry.workerOf(params.sessionId);
          const refusedOnPurpose = registry.isLeader(params.sessionId) || (owner !== undefined && owner.leaderId !== scope.homeId && registry.isLeader(owner.leaderId));
          if (!refusedOnPurpose) registryNote = " Leader registry could not be saved: this terminal's OMP is not gated.";
        }
        if (delivered !== false) claimedUntil.set(params.sessionId, Date.now() + PANE_CLAIM_AFTER_WRITE_MS);
        const after = probeTerminalLifecycle(terminal, params.sessionId) || before;
        const woke = wasSleeping && after !== undefined && after.state !== 'sleeping';
        const result: TerminalWriteResult = {
          // A live session reports the write as handed to the shell unless the facade says it was not. A
          // sleeping session whose wake failed is the other case where `written: true` would be a
          // fabrication — the manager's write route returns without a shell and the input is dropped.
          written: delivered === false ? false : wasSleeping ? woke : true,
          woke,
          priorState: before?.state,
          state: after?.state,
          sessionGeneration: after?.sessionGeneration,
          writtenAt,
          ...(run ? { run } : {}),
          ...(waitedIdleMs !== undefined ? { waitedIdleMs } : {}),
        };
        if (wasSleeping && !woke) {
          result.message =
            `Session "${params.sessionId}" was sleeping and did not wake — the shell spawn failed, so the input was NOT delivered. ` +
            `Retry terminal.write, or re-create the session.${registryNote}`;
        } else if (messageNote !== undefined) {
          result.message = messageNote;
        } else if (delivered === false) {
          // A daemon call that timed out reads as `false` too, and the input may have arrived before it did.
          result.message =
            `Terminal "${params.sessionId}" did not confirm the input: no live shell was confirmed to take it (the terminal is gone, its shell could not be reached, or the daemon call timed out), so it may NOT have been delivered. ` +
            `Check the terminal with terminal.list before writing again, or re-create it.${registryNote}`;
        } else if (registryNote) {
          result.message = registryNote.trim();
        }
        // A Leader's prompt into an idle OMP: say whether a run started, so nobody has to guess from a silent worker.
        // lastEventAt is no evidence (the previous turn closing moves it); the run counter or the state is.
        if (scope.bound && scope.leader && run?.state === 'idle' && delivered !== false && !wasSleeping && (isMessage || /[\r\n]$/.test(params.input)) && deliveryWaitMs > 0) {
          const left = Math.max(0, writePhaseStartedAt + TERMINAL_WRITE_BUDGET_MS - Date.now());
          const confirmed = await confirmRunStarted(params.sessionId, run, Math.min(deliveryWaitMs, left), signal);
          if (confirmed) {
            result.delivery = confirmed.delivery;
            if (confirmed.run) result.deliveryRun = confirmed.run;
            if (confirmed.delivery !== 'started') {
              const note =
                confirmed.delivery === 'not_running'
                  ? `Terminal "${params.sessionId}" no longer has an OMP (its run ended): the input went to the shell and nothing will answer it. Recycle the worker (terminal.close, terminal.create, a continuation prompt).`
                  : `PENDING: no new run yet ${Math.min(deliveryWaitMs, left)} ms after the input (runSeq still ${confirmed.run?.runSeq ?? run.runSeq}). That is normal: a worker can need 15 to 55 s to finish its old turn, load context and start. ` +
                    `Check with worker-status.mjs --terminal ${params.sessionId} --since ${writtenAt} --min-run-seq ${run.runSeq + 1}; treat the input as not received only after ${TERMINAL_WRITE_UNDELIVERED_AFTER_S} s without a new run (worker-status then says not_started, wait-workers undelivered).`;
              result.message = result.message ? `${result.message} ${note}` : note;
            }
          }
        }
        return result;
      };
      // Every completed line typed into any pane passes the theme-push rules before it reaches the shell, whoever
      // types it. A Leader's relay and a pane that is not a worker (a Space pane can run `hrv theme dev`) get no
      // exception: with no worker there is no approval to spend, so a live push there is refused.
      const workerId = scope.bound && !scope.leader ? scope.homeId : params.sessionId;
      const worker = registry.workerOf(workerId);
      return workerInputGate.run(params.sessionId, async () => {
        // A call the platform already gave up on (its budget ran out while it queued behind another write)
        // must not type anything: the worker is told it failed and would retry, so it would run twice.
        if (signal?.aborted) throw abortedError();
        if (scope.bound && scope.leader && !isMessage && params.force !== true) {
          assertLeaderTargetNotBusy(params.sessionId);
        }
        const cwd = terminal.listSessions(true).find((row) => row.id === params.sessionId)?.cwd;
        const approval = worker === undefined ? undefined : { dir: leaderPushApprovalsDir(), worker: workerId, leader: worker.leaderId, via: 'manager:terminal.write' };
        const ompRun = leaderRunSnapshot(params.sessionId);
        const gateOptions = { deadlineAt: writePhaseStartedAt + workerProbeTimeoutMs, ...(approval === undefined ? {} : { approval }) };
        // A message is only ever typed into a live agent: the queue may have delayed this call, so look again now.
        let messageRun: TerminalRunSnapshot | undefined;
        if (isLeaderSelfWake) {
          assertLeaderSelfWakeIdle(params.sessionId);
          messageRun = leaderRunSnapshot(params.sessionId);
        } else if (isMessage) {
          messageRun = assertMessageTargetLive(terminal, params.sessionId, params.force === true);
        }
        const verdict = isMessage
          ? await workerInputGate.inspectMessage(params.sessionId, params.input, cwd, { ...gateOptions, ...(messageRun ? { runState: messageRun.state } : {}) })
          : await workerInputGate.inspect(params.sessionId, params.input, cwd, {
              ...gateOptions,
              // Left/right and Esc into a terminal with a live OMP act on the agent's screen, not on a shell line; up/down
              // do so only while an ask dialog is open (elsewhere the agent recalls an unjudged history line: that taints).
              ...(scope.bound && scope.leader && ompRun !== undefined && ompRun.state !== 'ended' && ompRun.stale !== true
                ? { agentOwnsInput: true, ...(ompRun.state === 'waiting_user' ? { askDialogOpen: true } : {}) }
                : {}),
              ...(scope.bound && scope.leader ? { leaderCaller: true } : {}),
            });
        if (verdict.decision === 'block') {
          if (verdict.code === THEME_PUSH_CODES.PUSH_LIVE || verdict.code === APPROVAL_SELF_CODE) {
            recordLifecycleEvent('leader.push-approval.refused', {
              worker: workerId,
              leader: worker?.leaderId ?? null,
              target: params.sessionId,
              code: verdict.code,
              command: verdict.command.slice(0, 200),
            });
          }
          // Half a line typed by an earlier call would otherwise stay in the shell and be completed by
          // whatever is typed next: clear it. A sleeping shell holds no line, and writing would wake it.
          let interruptDelivered = true;
          if (verdict.interruptPending && probeTerminalLifecycle(terminal, params.sessionId)?.state !== 'sleeping') {
            try {
              interruptDelivered = ((await terminal.writeTo(params.sessionId, '\x03')) as unknown) !== false;
            } catch {
              interruptDelivered = false;
            }
            // The line is still in the shell: the next Enter there must not run it unjudged.
            if (!interruptDelivered) workerInputGate.markTainted(params.sessionId);
          }
          // A Leader's own refusal goes back to the user, not to the Leader.
          const escalation = scope.bound && scope.leader ? 'Tell the user the exact command and the refusal' : 'Report NEEDS_INPUT to your Leader';
          throw new CapabilityError('POLICY_DENIED', verdict.reason, {
            refusalCode: verdict.code,
            sessionId: params.sessionId,
            command: verdict.command,
            ...(interruptDelivered ? {} : { interruptDelivered: false }),
            recovery: interruptDelivered
              ? `${escalation}; nothing of this input was written`
              : `${escalation}; nothing of this input was written, but the half-typed line in the terminal could not be cleared (Ctrl-C was not delivered), so the next input there is refused until it is`,
          });
        }
        if (signal?.aborted) {
          verdict.revert();
          throw abortedError();
        }
        for (const use of verdict.approved) {
          recordLifecycleEvent('leader.push-approval.used', {
            worker: workerId,
            leader: use.leader,
            target: params.sessionId,
            approvalId: use.id,
            command: use.command.slice(0, 200),
            quote: use.quote.slice(0, 200),
          });
        }
        let result: TerminalWriteResult;
        try {
          result = await deliver();
        } catch (err) {
          verdict.undelivered();
          throw err;
        }
        // A write that was not confirmed may still have reached the shell: the buffer keeps the stricter reading.
        if (result.written === false) verdict.undelivered();
        return result;
      });
    },
  });

  catalogue.register<{ sessionId: string; cols: number; rows: number }, { resized: boolean }>({
    name: 'terminal.resize',
    description: 'Resize terminal rows and columns for one of your terminal split panes (the panes under the terminal you run in)',
    risk: 'write',
    policy: {
      effect: 'idempotent-write',
      risk: 'write',
      requiresBrowserTarget: false,
      schedulerLane: 'unbounded',
      duplicateMode: 'reject-concurrent',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'write',
      timeoutMs: 15_000,
      retentionPolicy: 'run-durable',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: TERMINAL_CANCELLATION_ACK_MS,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target terminal session ID' },
        cols: { type: 'number', description: 'Terminal columns' },
        rows: { type: 'number', description: 'Terminal rows' },
      },
      required: ['sessionId', 'cols', 'rows'],
    },
    execute: (
      params: { sessionId: string; cols: number; rows: number },
      context?: CapabilityRequestContext | AuthenticatedCapabilityContext
    ) => {
      if (!params.sessionId || typeof params.sessionId !== 'string') {
        throw new CapabilityError('INVALID_ARGUMENT', 'sessionId is required');
      }
      assertTerminalOwnership(resolveTerminalCallerScope(ownership, context), params.sessionId);
      terminal.resizeTo(params.sessionId, params.cols, params.rows);
      return { resized: true };
    },
  });

  catalogue.register<TerminalWaitParams, TerminalWaitOutcome>({
    name: 'terminal.wait',
    description:
      'Wait for output-match pattern, process exit, silence, or run-idle on one of your terminal split panes (the panes under the terminal you run in). condition may be left out when pattern (output-match), silenceMs (silence), or sessionIds / minRunSeq / afterEventAt (run-idle) names it. run-idle waits until the OMP run in that terminal is idle, waiting for the user, or ended and returns the run snapshot; minRunSeq is the run counter the run must have reached, afterEventAt (pass the writtenAt of your terminal.write) counts only a run whose lastEventAt is newer than it and that completed at least one turn, so a leftover file or a fresh session that has not taken your prompt yet never satisfies it. run-idle also accepts sessionIds (up to 16 terminals) instead of sessionId and answers with the FIRST terminal whose run settled (sessionId, run, sessionIds); call again with the remaining ids for the next one. A SLEEPING session returns immediately with satisfied=false, sleeping=true and code=SESSION_SLEEPING instead of blocking: it is never woken here, write input to wake it',
    risk: 'read',
    policy: {
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: false,
      schedulerLane: 'event-wait',
      duplicateMode: 'in-process-join',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'read',
      timeoutMs: TERMINAL_WAIT_BUDGET_MS + TERMINAL_CANCELLATION_ACK_MS,
      retentionPolicy: 'run-durable',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: TERMINAL_CANCELLATION_ACK_MS,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Terminal session ID' },
        sessionIds: { type: 'array', items: { type: 'string' }, description: `run-idle only: wait for the first of up to ${TERMINAL_WAIT_MAX_SESSIONS} terminals whose run settles, instead of one sessionId` },
        condition: { type: 'string', enum: ['output-match', 'exit', 'silence', 'run-idle'], description: 'Optional when pattern, silenceMs, sessionIds, minRunSeq or afterEventAt implies it' },
        pattern: { type: 'string', description: 'Regex pattern for output-match' },
        sessionGeneration: { type: 'number', description: 'Expected session incarnation' },
        afterSeq: { type: 'number', description: 'Sequence cursor' },
        silenceMs: { type: 'number', description: 'Silence duration threshold in milliseconds' },
        minRunSeq: { type: 'number', description: 'run-idle only: the run counter the OMP run must have reached (runSeq from terminal.list / the run snapshot) before idle counts' },
        afterEventAt: { type: 'number', description: 'run-idle only: epoch ms (the writtenAt of your terminal.write). Idle counts only once the run lastEventAt is newer than this and the run completed at least one turn' },
        timeoutMs: { type: 'number', description: `Wait deadline in milliseconds (default and maximum ${TERMINAL_WAIT_MAX_TIMEOUT_MS} per call; a longer request is shortened and, when it elapses, answers timedOut=true with lastSeq to continue from through afterSeq)` },
      },
    },
    execute: async (
      params: TerminalWaitParams,
      context?: CapabilityRequestContext | AuthenticatedCapabilityContext
    ) => {
      const signal = context && 'signal' in context ? context.signal : undefined;
      const scope = resolveTerminalCallerScope(ownership, context);
      const rawIds = params.sessionIds;
      if (rawIds !== undefined && (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== 'string' || !id.trim()))) {
        throw new CapabilityError('INVALID_ARGUMENT', 'sessionIds must be an array of non-empty terminal session ids');
      }
      const multiSession = rawIds !== undefined;
      const named = typeof params.sessionId === 'string' && params.sessionId.trim() ? [params.sessionId.trim()] : [];
      const [firstId, ...otherIds] = [...new Set([...named, ...(rawIds ?? []).map((id) => id.trim())])];
      if (firstId === undefined) {
        throw new CapabilityError('INVALID_ARGUMENT', 'sessionId is required (or sessionIds, for condition run-idle)');
      }
      const sessionIds: [string, ...string[]] = [firstId, ...otherIds];
      if (sessionIds.length > TERMINAL_WAIT_MAX_SESSIONS) {
        throw new CapabilityError('INVALID_ARGUMENT', `terminal.wait takes at most ${TERMINAL_WAIT_MAX_SESSIONS} sessionIds, got ${sessionIds.length}`);
      }
      for (const id of sessionIds) assertTerminalOwnership(scope, id);
      const condition = inferTerminalWaitCondition(params, multiSession);
      if (multiSession && condition !== 'run-idle') {
        throw new CapabilityError('INVALID_ARGUMENT', `sessionIds is only valid with condition "run-idle", not "${condition}"`);
      }
      // The wait must end by its own deadline, inside the invocation budget: a deadline at or past
      // the budget is aborted by the platform and reads as an unexplained failure.
      const plan = planTerminalWaitTimeout(params.timeoutMs);
      if (multiSession) return waitForAnyRunIdle(params, sessionIds, terminal, plan, signal);
      const sessionId = firstId;
      // A sleeping session must never reach the wait path: materializing its shell
      // would let a read-only MCP wait (or a Haravan barrier awaitSync) silently
      // undo the nap and re-spawn a PTY. Answer with an explicit, actionable,
      // typed outcome instead of blocking until the timeout.
      const lifecycle = probeTerminalLifecycle(terminal, sessionId);
      if (lifecycle && lifecycle.disposed !== true && lifecycle.state === 'sleeping') {
        return sleepingWaitResult(sessionId, lifecycle);
      }
      const { sessionIds: _namedByList, ...singleParams } = params;
      const input: TerminalWaitInput = { ...singleParams, sessionId, condition };
      try {
        if (condition === 'run-idle') return await waitForRunIdle(input, lifecycle, plan, signal);
        return await terminal.waitTerminal({ ...input, timeoutMs: plan.timeoutMs }, signal);
      } catch (err) {
        if (err instanceof CapabilityError && err.code === 'WAIT_TIMEOUT') {
          return waitTimedOutResult(sessionId, params.timeoutMs, plan, err, 'the condition was not met');
        }
        throw err;
      }
    },
  });

  catalogue.register<
    { paged?: boolean; includeBuffer?: boolean },
    {
      sessions: unknown[];
      activeSessionId: string;
      omittedOutOfScopeTerminals?: number;
      daemonOutdated?: { running: string; staged: string; message: string };
      hooksStale?: StaleHook[];
      spawnQueue?: Pick<SpawnQueueSnapshot, 'count' | 'totalPending' | 'spawningCount' | 'inFlightReservedMb' | 'pending' | 'recent'>;
    }
  >({
    name: 'terminal.list',
    description:
      'List the terminal split panes you may drive: the panes under the terminal you run in (the Space panes such as a sync watcher, and panes you created). The terminal you run in, other terminals, and other projects\' terminals are never listed; `omittedOutOfScopeTerminals` counts them. A Leader terminal (marked by the user) instead lists every live terminal of every project except its own, each row adding `workerOf` (when it is one of your workers) and `run` (the OMP run state read from its run file: state, runSeq, ompSessionId, promptHead, lastEventAt, stale), plus `hookSha256` (the run-state hook build that terminal\'s OMP runs) and `hookOutdated` (true when that build differs from the installed one, or reports none: that OMP started before the hooks were reinstalled, so tell the user to restart it; absent when the installed build is unknown). `hooksStale` ([{ id, state, detail }], top level of a Leader result, present only when an OMP hook needs reinstalling) names each hook whose installed copy is MISSING, INSTALLED_CHANGED (differs from what the installer wrote), SOURCE_CHANGED (the source it was built from changed after install), SOURCES_UNREADABLE, or NOT_INSTALLED (the installer knows the hook but the manifest has no row for it): relay it to the user as a reinstall plus new OMP sessions, never run the installer yourself. `daemonOutdated` ({ running, staged, message }) appears for a Leader when the terminal daemon still runs an older bundle than the one staged on disk: relay it to the user as "cần khởi động lại daemon", never restart it yourself (a restart ends every live shell). Rows carry bounded wire summary and incarnation metadata; includeBuffer:false drops the raw output tail (`buffer`) from every row, for polling many terminals',
    risk: 'read',
    policy: {
      effect: 'read',
      risk: 'read',
      requiresBrowserTarget: false,
      schedulerLane: 'unbounded',
      duplicateMode: 'in-process-join',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'read',
      timeoutMs: 15_000,
      retentionPolicy: 'run-durable',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: TERMINAL_CANCELLATION_ACK_MS,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        paged: { type: 'boolean', description: 'Whether to page buffers according to wire budget' },
        includeBuffer: { type: 'boolean', description: 'false drops the raw output tail (`buffer`) from every row; default true' },
      },
    },
    execute: async (
      params: { paged?: boolean; includeBuffer?: boolean },
      context?: CapabilityRequestContext | AuthenticatedCapabilityContext
    ) => {
      const paged = params.paged ?? true;
      const dropBuffer = params.includeBuffer === false;
      const maybeLive = terminal as unknown as { listSessionsLive?: (paged?: boolean) => Promise<ReturnType<TerminalManager['listSessions']>> };
      const sessions = !dropBuffer && typeof maybeLive.listSessionsLive === 'function'
        ? await maybeLive.listSessionsLive(paged)
        : terminal.listSessions(paged);
      const scope = resolveTerminalCallerScope(ownership, context);
      const withOwned = (session: unknown, owned: boolean): unknown => {
        if (session === null || typeof session !== 'object') return session;
        const row: Record<string, unknown> = { ...(session as Record<string, unknown>), owned };
        if (dropBuffer) delete row.buffer;
        return row;
      };
      // Only a caller that may restart or relay about the daemon hears about its version: a plain
      // agent in a split pane can do nothing with it.
      const outdatedNote = (): { daemonOutdated?: { running: string; staged: string; message: string } } => {
        const status = daemonStatus();
        if (!status.outdated) return {};
        const running = status.running ?? 'unknown';
        const staged = status.staged ?? 'unknown';
        return {
          daemonOutdated: {
            running,
            staged,
            message: `The terminal daemon runs bundle ${running} but ${staged} is staged: restart the daemon to load the newer terminal code. A restart ends every live shell, so ask the user first.`,
          },
        };
      };
      const queueSummaryFor = (filter: { leaderId?: string; homeId?: string; all?: boolean }): { spawnQueue?: Pick<SpawnQueueSnapshot, 'count' | 'totalPending' | 'spawningCount' | 'inFlightReservedMb' | 'pending' | 'recent'> } => {
        try {
          const snap = boundQueue
            ? boundQueue.list({ recentLimit: 10 })
            : readSpawnQueueSnapshot({ recentLimit: 10, now: deps.now });
          const filterTicket = (t: SpawnTicket): boolean => {
            if (filter.all) return true;
            if (filter.leaderId && t.leaderId === filter.leaderId) return true;
            if (filter.homeId && String(t.payload?.homeId ?? '') === filter.homeId) return true;
            return false;
          };
          const pending = snap.pending.filter(filterTicket);
          const recent = snap.recent.filter(filterTicket);
          if (pending.length === 0 && recent.length === 0) return {};
          return {
            spawnQueue: {
              count: pending.length,
              totalPending: snap.totalPending,
              spawningCount: snap.spawningCount,
              inFlightReservedMb: snap.inFlightReservedMb,
              pending,
              recent,
            },
          };
        } catch {
          return {};
        }
      };
      if (!scope.bound) {
        // A caller with no attachment carries no ownership question: every row is its to drive.
        return {
          sessions: sessions.map((session) => withOwned(session, true)),
          activeSessionId: terminal.getActiveSessionId(),
          ...queueSummaryFor({ all: true }),
        };
      }
      if (scope.leader) {
        // A Leader sees every live terminal of every project except its own home shell, each with the
        // OMP run state its run file records (when a hook ever wrote one).
        const registry = LeaderRegistry.getInstance();
        const reachable = sessions.filter((session) => Boolean(session?.id) && session.id !== scope.homeId && scope.ownership.isLiveTerminal?.(session.id) === true);
        const installedHook = (deps.installedHookSha256 ?? installedRunStateHookSha256)();
        const staleHooks = (deps.installedHooksStale ?? installedHooksStale)();
        const rows = reachable.map((session): Record<string, unknown> & { id: string } => {
          const worker = registry.workerOf(session.id);
          const ompRun = leaderRunSnapshot(session.id);
          const shellPid = typeof session.shellPid === 'number' ? session.shellPid : undefined;
          const agyRun = leaderAgyRunSnapshot(session.id, {
            isAgyAlive: (pid) =>
              (pid > 0 && isPidAlive(pid)) ||
              (shellPid !== undefined && shellPid > 0 && hasLiveDescendantImage(shellPid, 'agy.exe')),
          });
          const pickRun = (): { run?: TerminalRunSnapshot; isOmp: boolean } => {
            if (!ompRun && !agyRun) return { isOmp: false };
            if (ompRun && !agyRun) return { run: ompRun, isOmp: true };
            if (!ompRun && agyRun) return { run: agyRun, isOmp: false };
            const ompLive = ompRun!.state !== 'ended' && !ompRun!.stale;
            const agyLive = agyRun!.state !== 'ended' && !agyRun!.stale;
            if (agyLive && !ompLive) return { run: agyRun, isOmp: false };
            if (ompLive && !agyLive) return { run: ompRun, isOmp: true };
            return (agyRun!.lastEventAt ?? 0) > (ompRun!.lastEventAt ?? 0)
              ? { run: agyRun, isOmp: false }
              : { run: ompRun, isOmp: true };
          };
          const picked = pickRun();
          return {
            ...(withOwned(session, true) as Record<string, unknown>),
            id: session.id,
            ...(worker?.leaderId === scope.homeId ? { workerOf: worker.leaderId } : {}),
            ...(picked.run ? { run: picked.run, ...(picked.isOmp ? leaderHookStatus(session.id, installedHook) : {}) } : {}),
          };
        });
        const activeId = terminal.getActiveSessionId();
        return {
          sessions: rows,
          activeSessionId: rows.some((row) => row.id === activeId) ? activeId : (rows[0]?.id ?? ''),
          ...(sessions.length - rows.length > 0 ? { omittedOutOfScopeTerminals: sessions.length - rows.length } : {}),
          ...outdatedNote(),
          ...(staleHooks.length > 0 ? { hooksStale: staleHooks } : {}),
          ...queueSummaryFor({ all: true }),
        };
      }
      // An attachment sees the panes of its own terminal and nothing else: listing is how a caller
      // discovers what to address, so a terminal it may not drive is not advertised to it at all.
      const visible = sessions.filter((session) => Boolean(session?.id) && scope.ownership.isHomeSplit(scope.homeId, session.id));
      const omitted = sessions.length - visible.length;
      // The process-wide active id may name a terminal this caller cannot see: never echo it.
      const activeId = terminal.getActiveSessionId();
      return {
        sessions: visible.map((session) => withOwned(session, true)),
        activeSessionId: visible.some((session) => session.id === activeId) ? activeId : (visible[0]?.id ?? ''),
        ...(omitted > 0 ? { omittedOutOfScopeTerminals: omitted } : {}),
        ...queueSummaryFor({ homeId: scope.homeId }),
      };
    },
  });

  // Creates from one tab run one at a time. Each looks at the tab's panes (an idle one to hand back, the
  // count against the limit) and then mints one, so two racing on a tab would both see the same idle pane
  // or both pass the limit.
  // A predecessor is waited for at most the create policy timeout: a createSession that never settles
  // (a stalled daemon socket) fails its own caller at that deadline, and must not hold the tab's later
  // creates hostage. The queue tail never rejects, so a failure cannot wedge a tab either.
  const createQueues = new Map<string, Promise<void>>();
  const settleWithin = (pending: Promise<void>, ms: number): Promise<void> => {
    const { promise: deadline, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
  };
  const serializeCreatePerTab = async <T>(
    context: CapabilityRequestContext | AuthenticatedCapabilityContext | undefined,
    work: () => Promise<T>
  ): Promise<T> => {
    const scope = resolveTerminalCallerScope(ownership, context);
    if (!scope.bound) return work();
    const queueKey = scope.tabId || scope.homeId;
    const prior = createQueues.get(queueKey);
    const run = prior ? settleWithin(prior, CREATE_POLICY_TIMEOUT_MS).then(work) : work();
    const tail = run.then(() => undefined, () => undefined);
    createQueues.set(queueKey, tail);
    try {
      return await run;
    } finally {
      if (createQueues.get(queueKey) === tail) createQueues.delete(queueKey);
    }
  };

  catalogue.register<
    {
      cwd?: string;
      name?: string;
      capsuleId?: string;
      parentId?: string;
      initialCols?: number;
      initialRows?: number;
      reuse?: boolean;
      workerKind?: SpawnWorkerKind;
      queue?: boolean;
    },
    TerminalCreateResult
  >({
    name: 'terminal.create',
    description:
      'Create a new terminal split pane under the terminal you run in (never the user\'s own split). Panes are limited per tab (default 4 live shells): an idle pane of yours for the same folder is handed back with reused:true; at the limit with no idle pane pass queue:true to enqueue into the durable FIFO spawn queue (otherwise refused with TERMINAL_LIMIT + canQueue:true). A Leader terminal passing cwd without parentId mints a BASE worker terminal in that folder. Every new spawn measures host pressure first and always leaves >= 2048 MB physical RAM untouched after the worker\'s estimated footprint (agy/omp 600 MB, headless 450 MB, subagent 300 MB, automation 256 MB, shell 128 MB) plus CPU/lag/commit and burst pacing (3/20s): when the machine is short of room, terminal.create queues a durable FIFO ticket by default and returns {queued:true, ticketId, position, reasons} immediately, auto-spawning and notifying the Leader inbox once resources recover (pass queue:false to get TERMINAL_LIMIT with canQueue:true instead). Inspect queued tickets with terminal.list and cancel one with terminal.close {sessionId: ticketId}.',
    risk: 'write',
    policy: {
      effect: 'management',
      risk: 'write',
      requiresBrowserTarget: false,
      schedulerLane: 'unbounded',
      duplicateMode: 'reject-concurrent',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'write',
      timeoutMs: CREATE_POLICY_TIMEOUT_MS + TERMINAL_CANCELLATION_ACK_MS,
      retentionPolicy: 'run-durable',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: TERMINAL_CANCELLATION_ACK_MS,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory of the new pane (defaults to your terminal\'s). A Leader: the project folder to mint the worker terminal in' },
        name: { type: 'string', description: 'Leader only: the worker terminal\'s name, shown in the Worker board' },
        capsuleId: { type: 'string', description: 'Ignored for an agent: a pane always inherits the workspace of the terminal it splits' },
        parentId: { type: 'string', description: 'Omit. An agent always splits its own terminal; any other value is refused' },
        initialCols: { type: 'number' },
        initialRows: { type: 'number' },
        reuse: { type: 'boolean', description: 'Omit: a finished pane of yours for the same folder is handed back (reused:true), otherwise a new one is created. false: always a new pane. true: any live pane of yours for the folder, even a busy one' },
        workerKind: { type: 'string', enum: [...KNOWN_WORKER_KINDS], description: 'Worker kind for RAM estimate (default agy for Leader mint, shell for split pane)' },
        queue: { type: 'boolean', description: 'Default true for RAM/pressure/burst limits (returns {queued:true, ticketId, position, reasons}); false refuses with TERMINAL_LIMIT + canQueue:true. For per-tab pane cap, pass true to enqueue' },
      },
    },
    execute: (
      params: { cwd?: string; name?: string; capsuleId?: string; parentId?: string; initialCols?: number; initialRows?: number; reuse?: boolean; workerKind?: SpawnWorkerKind; queue?: boolean },
      context?: CapabilityRequestContext | AuthenticatedCapabilityContext
    ) => serializeCreatePerTab(context, async () => {
      if (isLegacyPrivatePath(params.cwd)) {
        throw createLegacyPrivateLockedError('Agent terminals cannot be created inside legacy private storage (AntiFan/for-me, Partitions/for-me-owner).');
      }
      if (params.queue !== undefined && typeof params.queue !== 'boolean') {
        throw new CapabilityError('INVALID_ARGUMENT', 'queue must be a boolean');
      }
      if (params.workerKind !== undefined && (typeof params.workerKind !== 'string' || !KNOWN_WORKER_KINDS.includes(params.workerKind))) {
        throw new CapabilityError('INVALID_ARGUMENT', `workerKind must be one of ${KNOWN_WORKER_KINDS.join(', ')}`);
      }
      // Scope is resolved BEFORE a shell exists: a pane minted for a caller that cannot be attributed
      // to a home terminal would be an ownerless terminal inside the shared namespace.
      const scope = resolveTerminalCallerScope(ownership, context);
      const enqueueTicket = (req: {
        kind: SpawnWorkerKind;
        leaderId?: string | null;
        label?: string | null;
        reasons: string[];
        probe?: MachinePressureVerdict | null;
        payload: Record<string, unknown>;
      }): TerminalCreateQueuedResult => {
        const q = resolveSpawnQueue();
        const enq = q.enqueue({
          source: 'terminal.create',
          kind: req.kind,
          leaderId: req.leaderId ?? null,
          label: req.label ?? null,
          reasons: req.reasons,
          probe: req.probe ?? null,
          payload: req.payload,
        });
        return {
          queued: true,
          ticketId: enq.ticketId,
          position: enq.position,
          reasons: enq.reasons,
          expiresAt: enq.expiresAt,
          createdAt: enq.createdAt,
          workerKind: enq.kind,
          ...(enq.estimatedMb !== undefined ? { estimatedMb: enq.estimatedMb } : {}),
          probe: enq.probe,
          message: `Spawn queued (ticket ${enq.ticketId}, position ${enq.position}): ${enq.reasons.join('; ')}. It will auto-spawn once >= ${HARD_RESERVE_FLOOR_MB} MB RAM stays free; inspect via terminal.list or cancel with terminal.close { sessionId: "${enq.ticketId}" }.`,
        };
      };
      const inFlightMb = (): number => {
        try {
          return boundQueue ? boundQueue.getInFlightReservedMb() : readSpawnQueueSnapshot({ now: deps.now }).inFlightReservedMb;
        } catch {
          return 0;
        }
      };
      const reuseHint = 'Prefer giving the next task to a worker that has finished (terminal.write), close idle workers with terminal.close, or omit queue:false (pass queue:true) to enqueue into the durable FIFO spawn queue';

      // ASYNC/SYNC SEAM CONVENTION:
      // TerminalManager declares a synchronous contract (`createSession(cwd?, capsuleId?): string`),
      // but the daemon-backed facade installed as the process singleton (DaemonTerminalProxy)
      // implements `createSession(cwd?, capsuleId?): Promise<string>`.
      // Callers holding a reference to the singleton MUST await `terminal.createSession(...)` (or
      // `terminal.createSplitSession(...)`).
      if (!scope.bound) {
        const workerKind: SpawnWorkerKind = params.workerKind ?? 'shell';
        const probe = await runPressureProbe({ workerKind, inFlightReservedMb: inFlightMb() });
        if (!probe.ok) {
          if (params.queue !== false) {
            return enqueueTicket({
              kind: workerKind,
              label: params.name ?? params.cwd ?? 'unbound-terminal',
              reasons: probe.reasons,
              probe,
              payload: {
                mode: 'unbound',
                parentId: params.parentId,
                cwd: params.cwd,
                capsuleId: params.capsuleId,
                initialCols: params.initialCols,
                initialRows: params.initialRows,
              },
            });
          }
          throw new CapabilityError(
            'TERMINAL_LIMIT',
            `TERMINAL_LIMIT: ${probe.reasons.join('; ')}. ${reuseHint}`,
            { reason: probe.ramLow ? 'LOW_MEMORY' : 'HOST_PRESSURE', probe, reasons: probe.reasons, retryAfterMs: 30_000, retryable: true, canQueue: true, queueOption: { queue: true } }
          );
        }
        // A lease-bound internal caller carries no attachment and keeps its unscoped reach.
        const id = params.parentId
          ? await terminal.createSplitSession(params.parentId, params.cwd, params.initialCols, params.initialRows)
          : await terminal.createSession(params.cwd, params.capsuleId, agentTerminalOwnerKey(undefined));
        if (typeof id !== 'string' || !id) {
          throw new CapabilityError(
            'EXECUTION_ERROR',
            params.parentId
              ? `No session id was issued: parent "${params.parentId}" is missing, disposed, or already a split`
              : 'No session id was issued for the new terminal session'
          );
        }
        return { sessionId: id };
      }
      if (scope.leader && !(typeof params.parentId === 'string' && params.parentId.trim()) && typeof params.cwd === 'string' && params.cwd.trim()) {
        const cwd = params.cwd.trim();
        if (!path.isAbsolute(cwd)) {
          throw new CapabilityError('INVALID_ARGUMENT', `cwd "${cwd}" must be an absolute path: a Leader mints a terminal in the project folder it names, and a relative path names no project`);
        }
        const name = typeof params.name === 'string' ? params.name.trim().slice(0, 80) : '';
        if (!getLeaderPlacementPort()) {
          throw new CapabilityError(
            'TERMINAL_SCOPE_UNRESOLVED',
            'No Terminal Manager host is available to place a terminal in a project folder: open the Terminal Manager window, then retry'
          );
        }
        const workerKind: SpawnWorkerKind = params.workerKind ?? 'agy';
        const existingPending = name ? findPendingNamedLeaderTicket(resolveSpawnQueue(), scope.homeId, name, cwd) : undefined;
        const burst = checkLeaderBurstWindow(leaderMintPacing);
        const probe = await runPressureProbe({ workerKind, inFlightReservedMb: inFlightMb() });
        const reasons: string[] = [];
        if (!burst.ok) reasons.push(burst.reason);
        if (!probe.ok) reasons.push(...probe.reasons);
        if (reasons.length > 0) {
          if (params.queue !== false) {
            if (existingPending) {
              return formatDeduplicatedTicket(existingPending);
            }
            return enqueueTicket({
              kind: workerKind,
              leaderId: scope.homeId,
              label: name || path.basename(cwd),
              reasons,
              probe,
              payload: { mode: 'leader-worker', homeId: scope.homeId, cwd, name, workerKind },
            });
          }
          const primaryReason = !burst.ok ? 'MINT_BURST' : probe.ramLow ? 'LOW_MEMORY' : 'HOST_PRESSURE';
          const retryAfterMs = !burst.ok ? burst.retryAfterMs : 30_000;
          throw new CapabilityError(
            'TERMINAL_LIMIT',
            `TERMINAL_LIMIT: ${reasons.join('; ')}. ${reuseHint}`,
            {
              reason: primaryReason,
              reasons,
              probe,
              ...(probe.freeBytes !== null ? { freeBytes: probe.freeBytes } : {}),
              minFreeBytes: probe.thresholds.requiredFreeBytes,
              limit: leaderMintPacing.burst,
              windowMs: leaderMintPacing.windowMs,
              retryAfterMs,
              retryable: true,
              canQueue: true,
              queueOption: { queue: true },
            }
          );
        }
        if (existingPending) {
          if (existingPending.status === 'spawning') {
            return formatDeduplicatedTicket(existingPending);
          }
          resolveSpawnQueue().cancel(existingPending.ticketId, 'superseded by immediate terminal.create with same name');
        }
        const placed = await executeLeaderWorkerPlacement(terminal, scope.homeId, cwd, name, leaderMintPacing);
        if (boundQueue) {
          boundQueue.recordImmediateSpawn(workerKind, probe.estimatedMb, placed.sessionId);
        }
        return placed;
      }
      if (typeof params.parentId === 'string' && params.parentId.trim() && params.parentId.trim() !== scope.homeId) {
        throw new CapabilityError(
          'TERMINAL_FORBIDDEN',
          `terminal.create always adds a split under your own terminal "${scope.homeId}"; parent "${params.parentId}" is not it. Omit parentId`
        );
      }
      // Split panes live under the caller's home terminal (torn down with it).
      // When the bound browser tab is live, file the pane under its tab owner key;
      // when the browser tab was closed, anchor to the still-live home terminal so
      // `requiresBrowserTarget: false` holds without ever minting an orphan PTY.
      const affiliation = scope.ownership.tabAffiliation(scope.tabId);
      const homeRow = terminal.listSessions(true).find((row) => row.id === scope.homeId);
      const homeLive = Boolean(homeRow && homeRow.state !== 'closed' && homeRow.state !== 'exited');
      if (!affiliation.live && !homeLive) {
        throw new CapabilityError(
          'TARGET_STALE',
          `Target tab "${scope.tabId}" is not owned by any live window and home terminal "${scope.homeId}" is no longer live. Call anti.browser.tabs.list, then anti.browser.rebind_target with a live tabId. ${SHARE_TAB_GUIDANCE}`,
          {
            tabId: scope.tabId,
            cause: 'unowned' satisfies TargetStaleCause,
            canRebind: true,
            retryable: false,
            recovery: 'anti.browser.tabs.list then anti.browser.rebind_target',
            shareRecovery: SHARE_TAB_GUIDANCE,
          }
        );
      }
      // The pane is filed under the caller's own agent key, never the user's or a project window's.
      const agentOwnerKey = affiliation.live
        ? agentTerminalOwnerKey(scope.tabId)
        : agentTerminalOwnerKey(`home:${scope.homeId}`);
      const ownKeys = ownAgentOwnerKeys(scope, agentOwnerKey);
      // A pane handed out waits for its holder's first write before it can be handed out again.
      const claim = (paneId: string): void => {
        claimedUntil.set(paneId, Date.now() + PANE_CLAIM_AFTER_CREATE_MS);
      };
      if (params.reuse === true) {
        // Explicit and unverified: the caller vouches that the pane is idle. A different folder or a pane
        // that has exited still mints a fresh one.
        const reusable = findReusableOwnTerminal(terminal, scope, ownKeys, params.cwd);
        if (reusable) {
          claim(reusable.id);
          return { sessionId: reusable.id, ownerBound: true, reused: true, cwd: reusable.cwd };
        }
      } else if (params.reuse !== false) {
        const idle = await findIdleOwnTerminal(terminal, scope, ownKeys, params.cwd, claimedUntil, readProcesses);
        if (idle) {
          claim(idle.id);
          // `cwd` is the folder the pane was minted in: a `cd` typed since then is not in the record.
          return {
            sessionId: idle.id,
            ownerBound: true,
            reused: true,
            cwd: idle.cwd,
            warning: `Pane "${idle.id}" was reused: it keeps its shell state, and its directory is the folder it was created in (${idle.cwd}) unless a command since changed it. Start the next command with an explicit cd, or use absolute paths; pass reuse:false for a fresh shell.`,
          };
        }
      }
      const held = liveOwnPanes(terminal, scope, ownKeys);
      const splitKind: SpawnWorkerKind = params.workerKind ?? 'shell';
      if (held.length >= maxAgentPanes) {
        const heldIds = held.map((row) => row.id);
        const limitReason = `this tab already holds ${held.length} live panes (limit ${maxAgentPanes}): ${heldIds.join(', ')}`;
        if (params.queue === true) {
          return enqueueTicket({
            kind: splitKind,
            leaderId: scope.leader ? scope.homeId : null,
            label: params.name ?? params.cwd ?? `split:${scope.homeId}`,
            reasons: [limitReason],
            payload: {
              mode: 'agent-split',
              homeId: scope.homeId,
              tabId: scope.tabId,
              agentOwnerKey,
              cwd: params.cwd,
              initialCols: params.initialCols,
              initialRows: params.initialRows,
            },
          });
        }
        throw new CapabilityError(
          'TERMINAL_LIMIT',
          `TERMINAL_LIMIT: ${limitReason}, and none of them could be shown to have finished its command. ` +
            'Run the next command in one of them with terminal.write once it is done (terminal.wait shows when), close a pane with terminal.close, or pass queue:true to enqueue into the FIFO spawn queue',
          { limit: maxAgentPanes, held: heldIds, retryable: true, canQueue: true, queueOption: { queue: true } }
        );
      }
      const splitProbe = await runPressureProbe({ workerKind: splitKind, inFlightReservedMb: inFlightMb() });
      if (!splitProbe.ok) {
        if (params.queue !== false) {
          return enqueueTicket({
            kind: splitKind,
            leaderId: scope.leader ? scope.homeId : null,
            label: params.name ?? params.cwd ?? `split:${scope.homeId}`,
            reasons: splitProbe.reasons,
            probe: splitProbe,
            payload: {
              mode: 'agent-split',
              homeId: scope.homeId,
              tabId: scope.tabId,
              agentOwnerKey,
              cwd: params.cwd,
              initialCols: params.initialCols,
              initialRows: params.initialRows,
            },
          });
        }
        throw new CapabilityError(
          'TERMINAL_LIMIT',
          `TERMINAL_LIMIT: ${splitProbe.reasons.join('; ')}. ${reuseHint}`,
          {
            reason: splitProbe.ramLow ? 'LOW_MEMORY' : 'HOST_PRESSURE',
            reasons: splitProbe.reasons,
            probe: splitProbe,
            retryAfterMs: 30_000,
            retryable: true,
            canQueue: true,
            queueOption: { queue: true },
          }
        );
      }
      const id = await terminal.createSplitSession(scope.homeId, params.cwd, params.initialCols, params.initialRows, { ownerKey: agentOwnerKey });
      if (typeof id !== 'string' || !id) {
        throw new CapabilityError(
          'EXECUTION_ERROR',
          `No session id was issued: your terminal "${scope.homeId}" is missing, disposed, or already a split`
        );
      }
      claim(id);
      // A split of a Leader's worker is the same worker: an OMP started in it must find a record and be gated,
      // even when the Leader that drove the parent is gone. A split that cannot be recorded is closed again.
      const registry = LeaderRegistry.getInstance();
      if (registry.workerOf(scope.homeId)) {
        registry.forget(id);
        clearRunFilesOf(id);
        if (!registry.inheritWorker(id, scope.homeId)) {
          const closed = await closeUnrecordedTerminal(() => terminal.closeSplitSession(id));
          throw unrecordedWorkerError('The split', id, closed);
        }
      }
      return { sessionId: id, ownerBound: true };
    }),
  });

  catalogue.register<
    { sessionId: string; isSplit?: boolean; removeMintedProject?: boolean },
    { closed: boolean; projectRemoval?: TerminalProjectRemoval; cancelled?: boolean; cancelledTicket?: boolean; ticketId?: string; status?: string; reason?: string }
  >({
    name: 'terminal.close',
    description:
      'Close one of YOUR terminal split panes (a pane under the terminal you run in) and safely terminate its process tree, or cancel a queued spawn ticket by passing its ticketId (`sq-...`) as sessionId. The terminal you run in and every terminal outside it are refused. A Leader terminal (marked by the user) may close any live terminal of any project except its own, and with removeMintedProject:true also removes the manager project that THIS worker\'s terminal.create minted (the result carries `minted`), but only when the folder is under a Leader scratch folder and no other terminal still lives in that project; a project that existed before the placement is never touched. A capsule that placement minted and no project ever claimed is removed as itself (the folder on disk is untouched) once nothing else uses it, whatever folder it names. The outcome is `projectRemoval` { status: REMOVED | REMOVED_CAPSULE | NO_PROJECT | REFUSED | FAILED | SKIPPED, reason }',
    risk: 'write',
    policy: {
      effect: 'management',
      risk: 'write',
      requiresBrowserTarget: false,
      schedulerLane: 'unbounded',
      duplicateMode: 'reject-concurrent',
      recordedVisibility: 'tenant-scoped',
      receiptReadPermission: 'write',
      timeoutMs: 15_000,
      retentionPolicy: 'run-durable',
      ownerCancellationBehavior: 'abort-immediate',
      subscriberDisconnectBehavior: 'abort-when-unobserved',
      cancellationAckTimeoutMs: TERMINAL_CANCELLATION_ACK_MS,
      policyVersion: 1,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to close, or queued spawn ticketId (`sq-...`) to cancel' },
        isSplit: { type: 'boolean', description: 'Ignored for an agent: a pane is always closed as a split' },
        removeMintedProject: { type: 'boolean', description: 'Leader only: after closing, also remove the manager project this worker\'s terminal.create minted (result `minted`). Refused unless the folder is under a Leader scratch folder; never removes a project that existed before the placement' },
      },
      required: ['sessionId'],
    },
    execute: async (
      params: { sessionId: string; isSplit?: boolean; removeMintedProject?: boolean },
      context?: CapabilityRequestContext | AuthenticatedCapabilityContext
    ) => {
      if (!params.sessionId || typeof params.sessionId !== 'string') {
        throw new CapabilityError('INVALID_ARGUMENT', 'sessionId is required');
      }
      if (params.removeMintedProject !== undefined && typeof params.removeMintedProject !== 'boolean') {
        throw new CapabilityError('INVALID_ARGUMENT', 'removeMintedProject must be a boolean');
      }
      const scope = resolveTerminalCallerScope(ownership, context);
      if (isTicketId(params.sessionId)) {
        const q = resolveSpawnQueue();
        const ticket = q.get(params.sessionId);
        if (ticket && scope.bound && !scope.leader) {
          const ticketHome = String(ticket.payload?.homeId ?? ticket.leaderId ?? '');
          if (ticketHome !== scope.homeId) {
            throw new CapabilityError('TERMINAL_FORBIDDEN', `Spawn ticket "${params.sessionId}" belongs to another terminal`);
          }
        }
        const cancelRes = q.cancel(params.sessionId, 'cancelled via terminal.close');
        return {
          closed: cancelRes.cancelled,
          cancelled: cancelRes.cancelled,
          cancelledTicket: cancelRes.cancelled,
          ticketId: params.sessionId,
          ...(cancelRes.status ? { status: cancelRes.status } : {}),
          ...(cancelRes.reason ? { reason: cancelRes.reason } : {}),
        };
      }
      assertTerminalOwnership(scope, params.sessionId);
      const removeMinted = params.removeMintedProject === true;
      if (removeMinted && !(scope.bound && scope.leader)) {
        throw new CapabilityError('TERMINAL_FORBIDDEN', 'removeMintedProject is available to a Leader terminal only: a pane you split is not a placement that minted a project');
      }
      // Read before closing: the host forgets a closed terminal's registry records as soon as it is closed.
      const registry = LeaderRegistry.getInstance();
      const minted = removeMinted ? registry.mintedOf(params.sessionId) : undefined;
      // A bound caller can only reach a split pane, and a split id closes exactly that pane.
      const isSplit = scope.bound && scope.leader
        ? typeof probeTerminalLifecycle(terminal, params.sessionId)?.splitOf === 'string'
        : params.isSplit || scope.bound;
      const closed = isSplit
        ? await terminal.closeSplitSession(params.sessionId)
        : await terminal.closeSession(params.sessionId);
      if (closed !== false) {
        workerInputGate.forget(params.sessionId);
        queuedDispatchPaneOwner.delete(params.sessionId);
        // Closing a terminal frees memory: kick the spawn queue immediately if anything is queued.
        if (boundQueue && boundQueue.list().count > 0) {
          void boundQueue.kick().catch(() => {});
        }
      }
      if (!removeMinted) return { closed };
      if (closed === false) {
        return { closed, projectRemoval: { status: 'SKIPPED', reason: 'TERMINAL_NOT_CLOSED: the terminal is still open, so its project was not touched' } };
      }
      return { closed, projectRemoval: await removeMintedProjectOf(registry, minted, scope.bound ? scope.homeId : '') };
    },
  });
}
